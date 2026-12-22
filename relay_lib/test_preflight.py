import base64
import hashlib
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
import unittest.mock

from relay_lib import preflight, setup_host

ROOT = Path(__file__).resolve().parents[1]
PREFLIGHT = ROOT / 'relay_lib/preflight.py'
RELAY = ROOT / 'relay'
VERSION = json.loads((ROOT / 'package.json').read_text())['version']
SECRETS = ['-----BEGIN OPENSSH PRIVATE KEY-----', 'b3BlbnNzaC1rZXktdjEAAAAA', 'AKIAIOSFODNN7EXAMPLE', 'hunter2secret']

# Fake ssh: behaviour is chosen by FAKE_* environment variables.
SSH_SHIM = r'''#!%(py)s
import json, os, re, sys
args = sys.argv[1:]
with open(os.environ['FAKE_LOG'], 'a') as log: log.write(json.dumps(args) + '\n')
env = os.environ.get
if '-G' in args:
    host = args[-1]
    values = {'hostname': host, 'userknownhostsfile': '~/.ssh/known_hosts ~/.ssh/known_hosts2'}
    config = os.path.join(os.environ['HOME'], '.ssh', 'config')
    import fnmatch
    if os.path.exists(config):
        current, seen = None, {}
        for line in open(config):
            parts = line.split()
            if len(parts) >= 2 and parts[0].lower() == 'host': current = parts[1:]
            elif len(parts) >= 2 and (current is None or any(fnmatch.fnmatchcase(host, p) for p in current)):
                seen.setdefault(parts[0].lower(), ' '.join(parts[1:]))  # ssh keeps the first value
        values.update(seen)
    for key, value in values.items(): print(key, value)
    sys.exit(0)
command = args[-1]
connect = env('FAKE_CONNECT', 'ok')
messages = {
    'unknown': ('Host key verification failed.', 255),
    'changed': ('@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@\nHost key verification failed.', 255),
    'denied': ('relay@host: Permission denied (publickey).', 255),
    'timeout': ('ssh: connect to host x port 22: Connection timed out', 255),
    'nologin': ('This account is currently not available.', 1),
    'weird': ('-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\n-----END OPENSSH PRIVATE KEY-----\nAKIAIOSFODNN7EXAMPLE password=hunter2secret', 255),
}
if connect in messages:
    sys.stderr.write(messages[connect][0] + '\n'); sys.exit(messages[connect][1])
if command == 'true': sys.exit(0)
if re.search(r' _ list', command):
    mode = env('FAKE_LIST', 'ok')
    if mode == 'badjson': sys.stdout.write('not json at all'); sys.stderr.write('traceback AKIAIOSFODNN7EXAMPLE'); sys.exit(1)
    if mode == 'badschema': print(json.dumps({'schema_version': 2, 'workspaces': []})); sys.exit(0)
    print(json.dumps({'schema_version': 1, 'workspaces': [] if mode == 'empty' else [{'id': 'a' * 16, 'name': 'demo'}]})); sys.exit(0)
if re.search(r' _ version', command):
    mode = env('FAKE_VERSION', 'match')
    if mode == 'none': print(json.dumps({'error': 'workspace_not_found', 'message': 'x'})); sys.exit(1)
    reply = {'schema_version': 1, 'helper_version': %(version)r if mode in ('match', 'stale', 'tampered') else '9.9.9'}
    if mode != 'stale': reply.update(helper_protocol=2, release={'integrity': 'mismatch' if mode == 'tampered' else 'verified'})
    print(json.dumps(reply)); sys.exit(0)
if re.search(r' resources', command):
    mode = env('FAKE_RESOURCES', 'ok')
    if mode == 'error': print(json.dumps({'error': 'workspace_not_found', 'message': 'x'})); sys.exit(1)
    fence = {'files': 24013, 'directories': 3100, 'soft_limit': 1024, 'hard_limit': 1048576, 'open_descriptors': 5, 'headroom': 512,
             'required_descriptors': 24530, 'verdict': 'raise', 'max_user_watches': 125592, 'watch_verdict': 'ok',
             'publication_required_descriptors': 48543, 'publication_verdict': 'raise', 'truncated': False,
             'heaviest': [{'path': 'node_modules', 'files': 24000}]}
    if mode == 'ok': fence.update(soft_limit=1048576, verdict='ok', publication_verdict='ok')
    if mode == 'insufficient': fence.update(hard_limit=4096, verdict='insufficient', publication_verdict='insufficient')
    if mode == 'watches': fence.update(max_user_watches=1000, watch_verdict='insufficient')
    print(json.dumps({'schema_version': 1, 'workspace_id': 'a' * 16, 'fence': fence})); sys.exit(0)
if command.startswith('df '): print(env('FAKE_DISK_KIB', '52428800')); sys.exit(0)
if 'command -v python3' in command: sys.exit(1 if env('FAKE_PY') == 'missing' else 0)
if 'command -v git' in command: sys.exit(0)
if 'relay-handoff' in command: print('installed'); sys.exit(0)
sys.exit(0)
'''

KEYSCAN_SHIM = r'''#!%(py)s
import sys
print('# scan')
print('guest.example ssh-ed25519 ' + %(blob)r)
'''


def ed25519_blob(seed=b'x'):
    body = b'\x00\x00\x00\x0bssh-ed25519\x00\x00\x00\x20' + hashlib.sha256(seed).digest()
    return base64.b64encode(body).decode()


def print_fingerprint(blob):
    return setup_host.fingerprint(blob)


class PreflightBase(unittest.TestCase):
    local_tools = ('ssh', 'python3', 'git', 'age', 'age-keygen', 'rsync')

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.home = Path(self.tmp.name) / 'home'
        self.home.mkdir()
        self.bin = Path(self.tmp.name) / 'bin'
        self.bin.mkdir()
        self.log = Path(self.tmp.name) / 'ssh.log'
        self.write_shim('ssh', SSH_SHIM % {'py': sys.executable, 'version': VERSION})
        for name in self.local_tools:
            if name != 'ssh': self.write_shim(name, '#!/bin/sh\nexit 0\n')
        self.env = {'HOME': str(self.home), 'PATH': str(self.bin), 'FAKE_LOG': str(self.log)}

    def write_shim(self, name, text):
        path = self.bin / name
        path.write_text(text)
        path.chmod(0o755)

    def remove_tool(self, name): (self.bin / name).unlink()

    def run_preflight(self, *extra, vm='guest', **env):
        done = subprocess.run([sys.executable, str(PREFLIGHT), '--vm', vm, '--json', *extra], env={**self.env, **env}, capture_output=True, text=True)
        return done, json.loads(done.stdout)

    def add_alias(self, alias='guest'):
        ssh = self.home / '.ssh'
        ssh.mkdir(exist_ok=True)
        with open(ssh / 'config', 'a') as handle:
            handle.write('Host %s\n    HostName guest.example\n    UserKnownHostsFile %s/.ssh/relay_known_hosts\n    StrictHostKeyChecking yes\n' % (alias, self.home))

    def check(self, data, check_id):
        return next(c for c in data['checks'] if c['id'] == check_id)

    def assert_check(self, data, check_id, status, code=None):
        found = self.check(data, check_id)
        self.assertEqual(found['status'], status, found)
        if code: self.assertEqual(found['code'], code, found)
        return found


class PreflightTests(PreflightBase):
    def setUp(self):
        super().setUp()
        self.add_alias()

    def test_all_checks_pass_exit_0(self):
        done, data = self.run_preflight()
        self.assertEqual(done.returncode, 0, done.stdout)
        self.assertEqual(data['status'], 'ok')
        self.assertTrue(all(c['status'] == 'pass' for c in data['checks']), data)
        self.assertEqual(data['cli_version'], VERSION)

    def test_rsync_missing_is_warning_exit_2(self):
        self.remove_tool('rsync')
        done, data = self.run_preflight()
        self.assertEqual(done.returncode, 2)
        self.assertEqual(data['status'], 'warn')
        self.assert_check(data, 'local.rsync', 'warn', 'missing')

    def test_age_missing_blocks_exit_1(self):
        self.remove_tool('age')
        done, data = self.run_preflight()
        self.assertEqual(done.returncode, 1)
        self.assert_check(data, 'local.age', 'fail')
        self.assert_check(data, 'ssh.connect', 'pass')

    def test_age_keygen_missing_blocks(self):
        self.remove_tool('age-keygen')
        done, data = self.run_preflight()
        self.assertEqual(done.returncode, 1)
        self.assert_check(data, 'local.age_keygen', 'fail')

    def test_no_alias(self):
        # A name with no Host block is tried as a plain host: warning, and the connection decides.
        done, data = self.run_preflight(vm='does-not-exist')
        found = self.assert_check(data, 'ssh.alias', 'warn', 'no_alias')
        self.assertIn('setup-host', found['fix'])
        done, data = self.run_preflight(vm='does-not-exist', FAKE_CONNECT='timeout')
        self.assertEqual(done.returncode, 1)
        self.assert_check(data, 'ssh.connect', 'fail', 'unreachable')

    def test_host_block_without_hostname_is_not_flagged(self):
        with open(self.home / '.ssh' / 'config', 'a') as handle:
            handle.write('Host box.example.com\n    User dev\n    StrictHostKeyChecking yes\n')
        done, data = self.run_preflight(vm='box.example.com')
        self.assert_check(data, 'ssh.alias', 'pass', 'host_block')

    def test_host_block_in_included_file_is_found(self):
        (self.home / '.ssh' / 'conf.d').mkdir()
        (self.home / '.ssh' / 'conf.d' / 'beta').write_text('Host incl\n    User dev\n    StrictHostKeyChecking yes\n')
        with open(self.home / '.ssh' / 'config', 'a') as handle: handle.write('Include conf.d/*\n')
        done, data = self.run_preflight(vm='incl')
        self.assert_check(data, 'ssh.alias', 'pass', 'host_block')

    def test_earlier_wildcard_override_fails_pinned(self):
        config = self.home / '.ssh' / 'config'
        config.write_text('Host *\n    StrictHostKeyChecking no\n\n' + config.read_text())
        done, data = self.run_preflight()
        self.assertEqual(done.returncode, 1)
        found = self.assert_check(data, 'ssh.pinned', 'fail', 'strict_off')
        self.assertIn('Host *', found['fix'])

    def test_default_ask_policy_warns(self):
        config = self.home / '.ssh' / 'config'
        config.write_text(config.read_text().replace('    StrictHostKeyChecking yes\n', ''))
        done, data = self.run_preflight()
        self.assertEqual(done.returncode, 2)
        self.assert_check(data, 'ssh.pinned', 'warn', 'not_strict')

    def test_lima_config_resolves(self):
        lima = self.home / '.lima' / 'box'
        lima.mkdir(parents=True)
        (lima / 'ssh.config').write_text('Host lima-box\n    HostName 127.0.0.1\n')
        done, data = self.run_preflight(vm='box')
        self.assertEqual(done.returncode, 0, done.stdout)
        self.assert_check(data, 'ssh.alias', 'pass', 'lima_config')
        self.assertIn('-F', json.loads(self.log.read_text().splitlines()[0]))

    def assert_connect_failure(self, scenario, code):
        done, data = self.run_preflight(FAKE_CONNECT=scenario)
        self.assertEqual(done.returncode, 1)
        found = self.assert_check(data, 'ssh.connect', 'fail', code)
        self.assertTrue(found['fix'])
        return data, found

    def test_host_key_unknown(self):
        _, found = self.assert_connect_failure('unknown', 'host_key_unknown')
        self.assertIn('setup-host', found['fix'])

    def test_host_key_changed(self):
        _, found = self.assert_connect_failure('changed', 'host_key_changed')
        self.assertIn('out of band', found['fix'])
        self.assertIn('Do not delete', found['fix'])

    def test_auth_refused(self): self.assert_connect_failure('denied', 'auth_refused')
    def test_unreachable_timeout(self): self.assert_connect_failure('timeout', 'unreachable')

    def test_account_unavailable_nologin(self):
        _, found = self.assert_connect_failure('nologin', 'account_unavailable')
        self.assertIn('Operator', found['fix'])

    def test_dependent_checks_skipped_after_connect_failure(self):
        _, data = self.run_preflight(FAKE_CONNECT='timeout')
        for check_id in ('remote.python3', 'remote.git', 'remote.helper', 'remote.helper_list', 'remote.helper_version', 'remote.disk_free', 'workspaces.registered'):
            self.assert_check(data, check_id, 'skipped')
        self.assertEqual(len(self.log.read_text().splitlines()), 2)  # -G and one connect probe only

    def test_remote_python_missing(self):
        done, data = self.run_preflight(FAKE_PY='missing')
        self.assertEqual(done.returncode, 1)
        self.assert_check(data, 'remote.python3', 'fail', 'missing')
        self.assert_check(data, 'remote.helper_list', 'skipped')

    def test_helper_list_invalid_json(self):
        done, data = self.run_preflight(FAKE_LIST='badjson')
        self.assertEqual(done.returncode, 1)
        self.assert_check(data, 'remote.helper_list', 'fail', 'invalid_json')
        self.assert_check(data, 'workspaces.registered', 'skipped')

    def test_helper_list_wrong_schema(self):
        done, data = self.run_preflight(FAKE_LIST='badschema')
        self.assertEqual(done.returncode, 1)
        self.assert_check(data, 'remote.helper_list', 'fail', 'wrong_schema')

    def test_helper_version_mismatch_warns(self):
        done, data = self.run_preflight(FAKE_VERSION='mismatch')
        self.assertEqual(done.returncode, 2)
        self.assert_check(data, 'remote.helper_version', 'warn', 'version_mismatch')

    def test_helper_without_version_action_fails(self):
        # Transfers refuse such a helper (handshake), so preflight must not pass it.
        done, data = self.run_preflight(FAKE_VERSION='none')
        self.assertEqual(done.returncode, 1)
        found = self.assert_check(data, 'remote.helper_version', 'fail', 'helper_stale')
        self.assertIn('--upgrade-helper', found['fix'])

    def test_helper_without_protocol_fails(self):
        done, data = self.run_preflight(FAKE_VERSION='stale')
        self.assertEqual(done.returncode, 1)
        found = self.assert_check(data, 'remote.helper_version', 'fail', 'helper_stale')
        self.assertIn('protocol none', found['message'])

    def test_tampered_helper_fails(self):
        done, data = self.run_preflight(FAKE_VERSION='tampered')
        self.assertEqual(done.returncode, 1)
        self.assert_check(data, 'remote.helper_version', 'fail', 'helper_integrity')

    def test_workspace_resources_within_limits(self):
        done, data = self.run_preflight('--workspace', 'a' * 16, FAKE_RESOURCES='ok')
        self.assertEqual(done.returncode, 0, done.stdout)
        self.assert_check(data, 'workspace.fence_descriptors', 'pass', 'ok')
        self.assert_check(data, 'workspace.fence_watches', 'pass', 'ok')
        self.assertEqual(data['resources']['files'], 24013)
        self.assertEqual(data['workspace'], 'a' * 16)

    def test_workspace_resources_raise_soft_limit_passes(self):
        done, data = self.run_preflight('--workspace', 'a' * 16, FAKE_RESOURCES='raise')
        self.assertEqual(done.returncode, 0, done.stdout)
        found = self.assert_check(data, 'workspace.fence_descriptors', 'pass', 'raise')
        self.assertIn('24,013 files', found['message'])
        self.assertIn('soft 1,024', found['message'])

    def test_workspace_resources_over_hard_limit_fails(self):
        done, data = self.run_preflight('--workspace', 'a' * 16, FAKE_RESOURCES='insufficient')
        self.assertEqual(done.returncode, 1)
        found = self.assert_check(data, 'workspace.fence_descriptors', 'fail', 'fd_limit')
        self.assertIn('node_modules', found['message'])
        self.assertIn('24,530', found['fix'])
        self.assertNotIn('bashrc', found['fix'].replace('no ~/.bashrc change', ''))
        self.assert_check(data, 'workspace.publication_descriptors', 'warn', 'fd_limit')

    def test_workspace_watch_limit_fails(self):
        done, data = self.run_preflight('--workspace', 'a' * 16, FAKE_RESOURCES='watches')
        self.assertEqual(done.returncode, 1)
        self.assert_check(data, 'workspace.fence_watches', 'fail', 'inotify_watch_limit')

    def test_workspace_checks_skipped_for_stale_helper(self):
        done, data = self.run_preflight('--workspace', 'a' * 16, FAKE_VERSION='stale')
        self.assert_check(data, 'workspace.fence_descriptors', 'skipped')
        self.assertFalse(any(' resources' in line for line in self.log.read_text().splitlines()))

    def test_workspace_resources_error_fails(self):
        done, data = self.run_preflight('--workspace', 'a' * 16, FAKE_RESOURCES='error')
        self.assertEqual(done.returncode, 1)
        self.assert_check(data, 'workspace.fence_descriptors', 'fail', 'resources_failed')

    def test_invalid_workspace_id_is_a_usage_error(self):
        done = subprocess.run([sys.executable, str(PREFLIGHT), '--vm', 'guest', '--workspace', '../x'], env=self.env, capture_output=True, text=True)
        self.assertEqual(done.returncode, 2)
        self.assertFalse(self.log.exists())

    def test_unresolved_vm_is_a_typed_error(self):
        (self.home / '.ssh' / 'config').unlink()
        done = subprocess.run([sys.executable, str(PREFLIGHT), '--json'], env=self.env, capture_output=True, text=True)
        self.assertEqual(done.returncode, 1)
        data = json.loads(done.stdout)
        self.assertEqual(data['error'], 'vm_not_configured')
        self.assertIn('relay', data['message'])
        self.assertFalse(self.log.exists())

    def test_default_vm_comes_from_the_profile(self):
        config = self.home / '.config' / 'relay'
        config.mkdir(parents=True)
        (config / 'profile.json').write_text(json.dumps({'schema_version': 1, 'vm': 'guest'}))
        done = subprocess.run([sys.executable, str(PREFLIGHT), '--json'], env=self.env, capture_output=True, text=True)
        self.assertEqual(json.loads(done.stdout)['vm'], 'guest')

    def test_low_disk_warns(self):
        done, data = self.run_preflight(FAKE_DISK_KIB='1000')
        self.assertEqual(done.returncode, 2)
        self.assert_check(data, 'remote.disk_free', 'warn', 'low_disk')

    def test_no_workspaces_registered_warns(self):
        done, data = self.run_preflight(FAKE_LIST='empty')
        self.assertEqual(done.returncode, 2)
        found = self.assert_check(data, 'workspaces.registered', 'warn', 'none_registered')
        self.assertTrue(found['fix'])

    def test_json_schema_stable_keys(self):
        done, data = self.run_preflight()
        self.assertEqual(done.stdout.count('\n'), 1)
        self.assertLessEqual({'schema_version', 'vm', 'cli_version', 'status', 'checks'}, set(data))
        self.assertEqual(data['schema_version'], 1)
        for item in data['checks']:
            self.assertLessEqual({'id', 'status', 'code', 'message', 'fix'}, set(item))
            self.assertIn(item['status'], ('pass', 'warn', 'fail', 'skipped'))
        ids = [c['id'] for c in data['checks']]
        for expected in ('local.ssh', 'local.python3', 'local.git', 'local.age', 'local.age_keygen', 'local.rsync', 'ssh.alias', 'ssh.connect',
                         'remote.python3', 'remote.git', 'remote.helper', 'remote.helper_list', 'remote.helper_version', 'remote.disk_free', 'workspaces.registered'):
            self.assertIn(expected, ids)

    def test_output_never_contains_secret_markers(self):
        for scenario in ({'FAKE_CONNECT': 'weird'}, {'FAKE_LIST': 'badjson'}):
            for extra in ([], ['--json']):
                done = subprocess.run([sys.executable, str(PREFLIGHT), '--vm', 'guest', *extra], env={**self.env, **scenario}, capture_output=True, text=True)
                self.assertTrue(done.stdout)
                for secret in SECRETS:
                    self.assertNotIn(secret, done.stdout + done.stderr)
        done, data = self.run_preflight(FAKE_CONNECT='weird')
        self.assert_check(data, 'ssh.connect', 'fail', 'ssh_failed')

    def test_ssh_invoked_with_batchmode_strict_timeout(self):
        self.run_preflight()
        calls = [json.loads(line) for line in self.log.read_text().splitlines()]
        probe = next(c for c in calls if c[-1] == 'true')
        for option in ('BatchMode=yes', 'StrictHostKeyChecking=yes', 'ConnectTimeout=5'):
            self.assertIn(option, probe)
        self.assertFalse(any('UserKnownHostsFile' in word for word in probe))

    def test_help_needs_no_ssh(self):
        self.remove_tool('ssh')
        for command in ([sys.executable, str(PREFLIGHT), '--help'], [sys.executable, str(ROOT / 'relay_lib/setup_host.py'), '--help']):
            done = subprocess.run(command, env=self.env, capture_output=True, text=True)
            self.assertEqual(done.returncode, 0)
            self.assertIn('usage', done.stdout.lower())

    def test_human_output_and_dispatcher(self):
        self.remove_tool('python3')  # the dispatcher needs the real interpreter
        env = {**self.env, 'PATH': str(self.bin) + os.pathsep + os.environ['PATH']}
        done = subprocess.run([str(RELAY), 'preflight', '--vm', 'guest'], env=env, capture_output=True, text=True)
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
        self.assertIn('Preflight OK', done.stdout)

    def test_helper_version_matches_package(self):
        from relay_lib import export_workspace
        self.assertEqual(export_workspace.HELPER_VERSION, VERSION)

    def test_helper_version_action_output(self):
        from relay_lib import export_workspace
        done = subprocess.run([sys.executable, str(ROOT / 'relay_lib/export_workspace.py'), '_', 'version'], capture_output=True, text=True,
                              env={**os.environ, 'HOME': str(self.home)})
        reply = json.loads(done.stdout)
        # Older CLIs read only these two keys; the rest is additive.
        self.assertEqual((reply['schema_version'], reply['helper_version']), (1, VERSION))
        self.assertEqual(reply['helper_protocol'], export_workspace.HELPER_PROTOCOL)
        self.assertEqual(set(reply['files_sha256']), set(export_workspace.HELPER_FILES))
        self.assertIn(reply['release']['integrity'], ('verified', 'unverified'))


class SetupHostTests(PreflightBase):
    def setUp(self):
        super().setUp()
        self.blob = ed25519_blob()
        self.fingerprint = print_fingerprint(self.blob)
        self.write_shim('ssh-keyscan', KEYSCAN_SHIM % {'py': sys.executable, 'blob': self.blob})
        self.identity = self.home / 'id_test'
        self.identity.write_text('PRIVATE-PLACEHOLDER')
        self.old_home = os.environ.get('HOME')
        os.environ['HOME'] = str(self.home)
        self.addCleanup(self.restore_home)
        os.environ['RELAY_SSH_KEYSCAN'] = str(self.bin / 'ssh-keyscan')
        self.addCleanup(os.environ.pop, 'RELAY_SSH_KEYSCAN', None)
        # The default-VM profile must land in the temporary home, never the real one.
        self.old_xdg = os.environ.get('XDG_CONFIG_HOME')
        os.environ['XDG_CONFIG_HOME'] = str(self.home / '.config')
        self.addCleanup(lambda: os.environ.__setitem__('XDG_CONFIG_HOME', self.old_xdg) if self.old_xdg is not None
                        else os.environ.pop('XDG_CONFIG_HOME', None))

    def restore_home(self):
        if self.old_home is None: os.environ.pop('HOME', None)
        else: os.environ['HOME'] = self.old_home

    class Tty(io.StringIO):
        def isatty(self): return True

    def args(self, *extra, fingerprint=None, vm='newguest'):
        return ['--vm', vm, '--host', 'guest.example', '--port', '2222', '--user', 'relay', '--identity', str(self.identity),
                '--fingerprint', fingerprint or self.fingerprint, *extra]

    def run_setup(self, *argv, stdin=None):
        out = io.StringIO()
        code = setup_host.main(list(argv), stdin=stdin or io.StringIO(), stdout=out)
        return code, out.getvalue()

    def test_dry_run_writes_nothing(self):
        code, text = self.run_setup(*self.args())
        self.assertEqual(code, 0)
        self.assertIn('Host newguest', text)
        self.assertIn('relay_known_hosts', text)
        self.assertFalse((self.home / '.ssh').exists())

    def test_requires_confirmation(self):
        code, _ = self.run_setup(*self.args(), stdin=self.Tty('no\n'))
        self.assertEqual(code, 1)
        self.assertFalse((self.home / '.ssh').exists())
        code, _ = self.run_setup(*self.args(), stdin=self.Tty('yes\n'))
        self.assertEqual(code, 0)
        self.assertTrue((self.home / '.ssh/config').exists())

    def test_fingerprint_mismatch_refuses(self):
        other = print_fingerprint(ed25519_blob(b'other'))
        code, text = self.run_setup(*self.args('--yes', fingerprint=other))
        self.assertEqual(code, 1)
        self.assertIn('mismatch', text)
        self.assertFalse((self.home / '.ssh').exists())

    def test_existing_alias_refuses(self):
        ssh = self.home / '.ssh'
        ssh.mkdir()
        original = 'Host newguest\n    HostName elsewhere\n'
        (ssh / 'config').write_text(original)
        code, text = self.run_setup(*self.args('--yes'))
        self.assertEqual(code, 1)
        self.assertEqual((ssh / 'config').read_text(), original)
        self.assertFalse((ssh / 'relay_known_hosts').exists())

    def test_writes_block_and_separate_known_hosts_0600(self):
        code, _ = self.run_setup(*self.args('--yes'))
        self.assertEqual(code, 0)
        ssh = self.home / '.ssh'
        config = (ssh / 'config').read_text()
        for expected in ('# relay setup-host', 'Host newguest', 'HostName guest.example', 'Port 2222', 'User relay', 'StrictHostKeyChecking yes',
                         'UserKnownHostsFile ' + str(ssh / 'relay_known_hosts'), 'IdentityFile ' + str(self.identity)):
            self.assertIn(expected, config)
        known = (ssh / 'relay_known_hosts').read_text()
        self.assertIn('[guest.example]:2222 ssh-ed25519 ' + self.blob, known)
        self.assertEqual((ssh / 'relay_known_hosts').stat().st_mode & 0o777, 0o600)
        self.assertEqual((ssh / 'config').stat().st_mode & 0o777, 0o600)
        self.assertEqual(ssh.stat().st_mode & 0o777, 0o700)
        self.assertNotIn('PRIVATE-PLACEHOLDER', config + known)

    def test_backup_created_and_other_lines_untouched(self):
        ssh = self.home / '.ssh'
        ssh.mkdir(mode=0o700)
        original = '# my notes\nHost other\n    HostName example.org\n  ForwardAgent no'
        (ssh / 'config').write_text(original)
        code, _ = self.run_setup(*self.args('--yes'))
        self.assertEqual(code, 0)
        self.assertTrue((ssh / 'config').read_text().startswith(original))
        backups = list(ssh.glob('config.relay-backup-*'))
        self.assertEqual(len(backups), 1)
        self.assertEqual(backups[0].read_text(), original)

    def test_preflight_passes_alias_after_setup(self):
        code, _ = self.run_setup(*self.args('--yes'))
        self.assertEqual(code, 0)
        done, data = self.run_preflight(vm='newguest')
        self.assertEqual(done.returncode, 0, done.stdout)
        self.assert_check(data, 'ssh.alias', 'pass', 'host_block')

    def test_symlinked_config_is_edited_in_place(self):
        ssh = self.home / '.ssh'; ssh.mkdir(exist_ok=True)
        real = self.home / 'dotfiles-config'
        real.write_text('Host other\n    User x\n')
        (ssh / 'config').symlink_to(real)
        code, _ = self.run_setup(*self.args('--yes'))
        self.assertEqual(code, 0)
        self.assertTrue((ssh / 'config').is_symlink())
        self.assertIn('Host newguest', real.read_text())
        self.assertIn('Host other', real.read_text())

    def test_verified_setup_saves_the_default_vm(self):
        from relay_lib import vm_profile
        with unittest.mock.patch.object(vm_profile, 'check_host_key', return_value=None):
            code, out = self.run_setup(*self.args('--yes'))
        self.assertEqual(code, 0)
        self.assertIn('Saved newguest as the default VM', out)
        profile = json.loads((self.home / '.config' / 'relay' / 'profile.json').read_text())
        self.assertEqual(profile['vm'], 'newguest')

    def test_setup_keeps_an_existing_working_default(self):
        from relay_lib import vm_profile
        ssh = self.home / '.ssh'; ssh.mkdir(exist_ok=True)
        (ssh / 'config').write_text('Host older\n    HostName old.example\n')
        (self.home / '.config' / 'relay').mkdir(parents=True)
        (self.home / '.config' / 'relay' / 'profile.json').write_text(json.dumps({'schema_version': 1, 'vm': 'older'}))
        with unittest.mock.patch.object(vm_profile, 'check_host_key', return_value=None):
            code, out = self.run_setup(*self.args('--yes'))
        self.assertEqual(code, 0)
        self.assertIn('Default VM stays older', out)
        self.assertIn('relay vm use newguest', out)

    def test_dry_run_saves_no_default(self):
        code, _ = self.run_setup(*self.args())
        self.assertEqual(code, 0)
        self.assertFalse((self.home / '.config' / 'relay' / 'profile.json').exists())

    def test_helper_flags_use_their_own_parser(self):
        with self.assertRaises(SystemExit) as caught:
            setup_host.main(['--upgrade-helper', '/opt/relay/releases/x', '--rollback-helper'], stdin=io.StringIO(), stdout=io.StringIO())
        self.assertEqual(caught.exception.code, 2)  # mutually exclusive
        out = io.StringIO()
        with unittest.mock.patch.dict(os.environ, {'RELAY_VM': 'guest'}), \
                unittest.mock.patch.object(setup_host, '_run_release_tool',
                                           return_value={'schema_version': 1, 'status': 'PLANNED', 'link': '/h/.relay-v0/bin/relay-handoff',
                                                         'from': '/old/deploy/relay-handoff', 'to': '/new/deploy/relay-handoff'}) as tool:
            code = setup_host.main(['--upgrade-helper', '/new'], stdin=io.StringIO(), stdout=out)
        self.assertEqual(code, 0)
        tool.assert_called_once_with('guest', 'upgrade', '/new', '--dry-run')  # no --yes: plan only
        self.assertIn('Dry run: nothing was changed', out.getvalue())

    def test_alias_in_included_file_refuses(self):
        ssh = self.home / '.ssh'; (ssh / 'conf.d').mkdir(parents=True)
        (ssh / 'conf.d' / 'one').write_text('Host newguest\n    User x\n')
        (ssh / 'config').write_text('Include conf.d/*\n')
        code, out = self.run_setup(*self.args('--yes'))
        self.assertEqual(code, 1)
        self.assertIn('already has a Host block', out)

    def test_earlier_override_puts_block_first_and_pin_is_effective(self):
        ssh = self.home / '.ssh'; ssh.mkdir(exist_ok=True)
        (ssh / 'config').write_text('Host *\n    StrictHostKeyChecking no\n    User someone\n')
        code, out = self.run_setup(*self.args('--yes'))
        self.assertEqual(code, 0)
        self.assertIn('placed', out)
        text = (ssh / 'config').read_text()
        self.assertLess(text.index('Host newguest'), text.index('Host *'))
        self.assertIn('StrictHostKeyChecking no', text)  # other lines untouched
        # the first applicable value for the alias is now ours
        first = {}
        for section, key, value in setup_host.config_directives(ssh / 'config'):
            if setup_host.section_applies(section, 'newguest'): first.setdefault(key, value)
        self.assertEqual(first['stricthostkeychecking'], 'yes')
        self.assertEqual(first['user'], 'relay')


if __name__ == '__main__':
    unittest.main()
