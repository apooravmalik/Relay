"""Opt-in real SSH/rsync acceptance; only disposable loopback endpoints.

RELAY_TEST_LOCAL_SSH=1 python3 -m unittest -v relay_lib.test_incremental_ssh
Requires sshd, ssh-keygen, rsync and age tools; never uses the live controller.
"""
import getpass
import hashlib
import json
import os
from pathlib import Path
import shlex
import signal
import socket
import subprocess
import tempfile
import time
import unittest

REPO = Path(__file__).resolve().parents[1]


@unittest.skipUnless(os.environ.get('RELAY_TEST_LOCAL_SSH') == '1', 'opt-in disposable loopback SSH acceptance')
class IncrementalSSHTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix='relay-incremental-ssh-')
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.pc, self.vm, self.source = [self.root / name for name in ('pc', 'vm', 'source')]
        for path in (self.pc, self.vm, self.source): path.mkdir(mode=0o700)
        self.destination = self.pc / 'projects'; self.destination.mkdir()
        self.workspace = hashlib.sha256(os.fsencode(str(self.source))).hexdigest()[:16]
        registry = self.vm / 'registry.json'
        registry.write_text(json.dumps({'roots': [str(self.source)]}))
        for name in ('host', 'client'):
            subprocess.run(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-f', str(self.root / name)], check=True)
        (self.root / 'authorized_keys').write_text((self.root / 'client.pub').read_text())
        with socket.socket() as sock:
            sock.bind(('127.0.0.1', 0)); self.port = sock.getsockname()[1]
        config = self.root / 'sshd.conf'
        config.write_text(f'Port {self.port}\nListenAddress 127.0.0.1\nHostKey {self.root}/host\n'
                          f'PidFile {self.root}/pid\nAuthorizedKeysFile {self.root}/authorized_keys\n'
                          f'StrictModes no\nPasswordAuthentication no\nKbdInteractiveAuthentication no\n'
                          f'UsePAM no\nAllowUsers {getpass.getuser()}\nLogLevel ERROR\n')
        self.log = (self.root / 'sshd.log').open('w+')
        self.addCleanup(self.log.close)
        self.daemon = subprocess.Popen(['/usr/sbin/sshd', '-D', '-e', '-f', str(config)], stdout=self.log, stderr=self.log)
        self.addCleanup(self.stop_daemon)
        for _ in range(100):
            if self.daemon.poll() is not None:
                self.log.seek(0); self.fail('Disposable sshd failed: ' + self.log.read())
            try:
                with socket.create_connection(('127.0.0.1', self.port), timeout=.1): break
            except OSError: time.sleep(.02)
        listeners = subprocess.check_output(['ss', '-ltnH', f'sport = :{self.port}'], text=True)
        self.assertIn(f'127.0.0.1:{self.port}', listeners)
        known = self.root / 'known_hosts'
        known.write_text(f'[127.0.0.1]:{self.port} ' + (self.root / 'host.pub').read_text())
        client_config = self.pc / '.lima/fixture/ssh.config'
        client_config.parent.mkdir(parents=True)
        client_config.write_text(f'Host relay-fixture\n HostName 127.0.0.1\n Port {self.port}\n'
                                 f' User {getpass.getuser()}\n IdentityFile {self.root}/client\n IdentitiesOnly yes\n'
                                 f' StrictHostKeyChecking yes\n UserKnownHostsFile {known}\n')
        self.ssh = ['ssh', '-F', str(client_config), 'relay-fixture']
        self.assertEqual(subprocess.check_output([*self.ssh, 'printf ready'], text=True), 'ready')
        helper = self.vm / 'helper'
        helper.write_text('#!/bin/sh\nexport HOME=' + shlex.quote(str(self.vm)) + '\n'
                          'export PATH=' + shlex.quote(os.environ['PATH']) + '\n'
                          'export RELAY_WORKSPACE_REGISTRY_FILE=' + shlex.quote(str(registry)) + '\n'
                          'export RELAY_CONTROLLER_STATE_DIR=' + shlex.quote(str(self.vm / 'controller')) + '\n'
                          'exec python3 ' + shlex.quote(str(REPO / 'relay_lib/export_workspace.py')) + ' "$@"\n')
        helper.chmod(0o700)
        binary = self.pc / 'bin'; binary.mkdir()
        rsync = binary / 'rsync'
        rsync.write_text('#!/bin/sh\nif [ -n "${RELAY_RSYNC_INTERRUPT:-}" ]; then\n'
                         ' exec /usr/bin/timeout --signal=INT 2 /usr/bin/rsync --bwlimit=512 "$@"\n'
                         'fi\nif [ -n "${RELAY_RSYNC_SLOW:-}" ]; then\n'
                         ' exec /usr/bin/rsync --bwlimit=512 "$@"\nfi\nexec /usr/bin/rsync "$@"\n')
        rsync.chmod(0o700)
        self.env = {key: value for key, value in os.environ.items() if not key.startswith('RELAY_')}
        self.env.update(HOME=str(self.pc), PATH=str(binary) + ':' + os.environ['PATH'], RELAY_REMOTE_HELPER=str(helper))

    def stop_daemon(self):
        if self.daemon.poll() is None:
            self.daemon.terminate(); self.daemon.wait(timeout=5)

    def run_relay(self, *args, expected=0, interrupt=False):
        env = dict(self.env)
        if interrupt: env['RELAY_RSYNC_INTERRUPT'] = '1'
        result = subprocess.run([str(REPO / 'relay'), 'pull', '--vm', 'fixture', '--json', *args],
                                env=env, capture_output=True, text=True, timeout=120)
        if expected == 0: self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        else: self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        return json.loads(result.stdout)

    def git(self, *args):
        return subprocess.check_output(['git', '-C', str(self.source), *args]).decode().strip()

    def exercise(self, git=False):
        (self.source / 'unchanged.db').write_bytes(os.urandom(8 * 1024**2))
        (self.source / '.env').write_text('DUMMY=not-a-secret\n')
        for name in ('one', 'two', 'three'): (self.source / name).write_text('old\n')
        if git:
            self.git('init', '-q')
            (self.source / '.gitignore').write_text('unchanged.db\n.env\n')
            self.git('add', '.')
            self.git('-c', 'user.name=Relay Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base')
        self.run_relay('--workspace', self.workspace, '--into', str(self.destination))
        project = self.destination / 'source'
        for name in ('one', 'two', 'three'): (self.source / name).write_text('new\n')
        first = self.run_relay('--workspace', self.workspace, '--into', str(project), '--update')
        report = first['transfer']
        self.assertLess(report['archive_bytes'], 100000)
        self.assertLess(report['attempts'][-1]['received_bytes'], 150000)
        self.assertEqual((project / '.env').read_text(), 'DUMMY=not-a-secret\n')
        self.assertEqual(hashlib.sha256((project / 'unchanged.db').read_bytes()).digest(),
                         hashlib.sha256((self.source / 'unchanged.db').read_bytes()).digest())
        if git:
            (self.source / 'one').write_text('staged\n'); self.git('add', 'one')
        changed = os.urandom(4 * 1024**2)
        (self.source / 'one').write_bytes(changed)
        if git:
            self.run_relay('--workspace', self.workspace, '--into', str(project), '--update', expected=1, interrupt=True)
        else:
            # Kill the CLI as well as its client-side transport children. The
            # durable journal/partial must survive without a graceful handler.
            with (self.root / 'cli.log').open('w+') as log:
                child = subprocess.Popen([str(REPO / 'relay'), 'pull', '--vm', 'fixture', '--json',
                    '--workspace', self.workspace, '--into', str(project), '--update'],
                    env=dict(self.env, RELAY_RSYNC_SLOW='1'), stdout=log, stderr=log, start_new_session=True)
                try:
                    ready = False
                    for _ in range(600):
                        pending = list((self.pc / '.relay-v0/pairings').glob('*.pending.json'))
                        if pending:
                            op = json.loads(pending[0].read_text())
                            partial = Path(op['staging']) / 'snapshot.age'
                            if partial.exists() and partial.stat().st_size > 262144:
                                ready = True; break
                        if child.poll() is not None: break
                        time.sleep(.025)
                    log.seek(0)
                    self.assertTrue(ready, 'CLI download barrier failed: ' + log.read())
                finally:
                    if child.poll() is None: os.killpg(child.pid, signal.SIGKILL)
                    child.wait(timeout=5)
        journal = next((self.pc / '.relay-v0/pairings').glob('*.pending.json'))
        op = json.loads(journal.read_text())
        stage = Path(op['staging']); partial = stage / 'snapshot.age'
        count = partial.stat().st_size
        binding = json.loads((stage / 'download.json').read_text())['binding']
        self.assertGreater(count, 0); self.assertLess(count, binding['archive_bytes'])
        self.assertEqual((project / 'one').read_text(), 'new\n')
        # Repair corrupted partial blocks while retaining the rest of the prefix.
        with partial.open('r+b') as stream: stream.write(b'corrupt')
        result = self.run_relay('--resume-update', str(project))
        resumed = result['transfer']
        self.assertEqual(resumed['archive_sha256'], binding['archive_sha256'])
        self.assertEqual(resumed['transfer_id'], op['manifest']['transfer_id'])
        self.assertGreater(resumed['attempts'][-1]['matched_bytes'], count // 2)
        self.assertLess(resumed['attempts'][-1]['literal_bytes'], binding['archive_bytes'])
        self.assertEqual((project / 'one').read_bytes(), changed)
        self.assertFalse(stage.exists())
        if git:
            self.assertEqual(subprocess.check_output(['git', '-C', str(project), 'show', ':one']), b'staged\n')
            self.assertEqual(subprocess.check_output(['git', '-C', str(project), 'rev-parse', 'HEAD']).decode().strip(), self.git('rev-parse', 'HEAD'))
        print(json.dumps({'fixture': 'git' if git else 'plain', 'unchanged_bytes': 8 * 1024**2,
                          'small_delta_archive_bytes': report['archive_bytes'],
                          'small_delta_received_bytes': report['attempts'][-1]['received_bytes'],
                          'partial_bytes': count, 'resume': resumed['attempts'][-1]}))

    def test_plain_small_delta_and_real_partial_resume(self):
        self.exercise()

    def test_git_small_delta_and_real_partial_resume(self):
        self.exercise(git=True)
