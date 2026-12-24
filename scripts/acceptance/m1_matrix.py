#!/usr/bin/env python3
"""M1.2 handoff acceptance matrix against a real disposable SSH peer.

What it proves, with the PACKED CLI (npm pack tarball installed into a temp
prefix, as scripts/check-cli-package.sh does) and the packed helper installed
on the peer as a release:

* the full Git and plain handoff flow (first pull, repeat pull, push, pull
  back) with byte, size, mode, index, unstaged-diff, refs and history checks
  and before/after inventories that catch silently omitted sources;
* the six regressions of the 2026-12-13 push-friction incident;
* recovery (interrupted transfer + resume, repeated resume, abort, concurrent
  writer, disk full, changed host key, wrong workspace ID, no stale locks);
* RELAY_PROGRESS phases and heartbeat; benchmarks against the baseline CLI
  (d917532) where it can run; the opt-in real-SSH unittest suites.

The peer is a rootless podman container (scripts/acceptance/peer.py). The
desktop side runs with HOME set to a scratch directory; an ``ssh`` shim on
PATH passes ``-F $HOME/.ssh/config`` because OpenSSH reads ~/.ssh/config from
the passwd home, not $HOME. The user's real SSH configuration, agent and keys
are never used (SSH_AUTH_SOCK is not passed through).

Usage:

  python3 scripts/acceptance/m1_matrix.py [--scratch DIR] [--evidence DIR]
      [--ref HEAD] [--baseline d917532] [--cases ID,ID,...] [--keep-peer]
      [--worktree-head DIR --worktree-base DIR]

Requires podman (rootless), npm, ssh, rsync, age/age-keygen, git, python3.
Evidence per case: <evidence>/<case-id>/{timeline.jsonl, commands.log,
before.json, after.json, test-results.json}; the run summary is
<evidence>/summary.json. Synthetic data only.
"""
import argparse
import datetime
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time

HERE = Path(__file__).resolve().parent
REPO = HERE.parent.parent
sys.path.insert(0, str(HERE))
import fixtures  # noqa: E402
from peer import Peer  # noqa: E402

ALIAS = 'relay-m12-peer'
PEER_HOME = '/home/relay'
WS_ROOT = PEER_HOME + '/workspaces'
WS_GIT = WS_ROOT + '/acme-app'
WS_PLAIN = WS_ROOT + '/plain-site'
WS_BENCH = WS_ROOT + '/bench-app'        # benchmarks (current and baseline CLI)
WS_REC = WS_ROOT + '/recovery-site'      # interrupted transfers, abort, disk full
WS_WRITER = WS_ROOT + '/writer-app'      # concurrent writer
WS_DB = WS_ROOT + '/db-site'             # live SQLite policy
WS_PROGRESS = WS_ROOT + '/progress-site'  # heartbeat on a slow peer
ALL_WS = [WS_GIT, WS_PLAIN, WS_BENCH, WS_REC, WS_WRITER, WS_DB, WS_PROGRESS]
DEPS = 24000
LABEL = 'disposable SSH peer (local container)'
SECRET_MARKER = 'dummy-synthetic-value'


def wsid(path):
    return hashlib.sha256(os.fsencode(path)).hexdigest()[:16]


def now():
    return datetime.datetime.now(datetime.timezone.utc).isoformat(timespec='milliseconds')


class Result:
    def __init__(self, argv, rc, out, err, wall):
        self.argv, self.rc, self.out, self.err, self.wall = argv, rc, out, err, wall
        self.json = None
        text = (out or '').strip()
        for candidate in (text, *reversed(text.splitlines())):
            try:
                value = json.loads(candidate)
                if isinstance(value, dict):
                    self.json = value
                    break
            except ValueError:
                continue
        self.progress = []
        for line in (err or '').splitlines():
            if line.startswith('RELAY_PROGRESS '):
                try:
                    self.progress.append(json.loads(line[len('RELAY_PROGRESS '):]))
                except ValueError:
                    pass

    def get(self, key, default=None):
        return (self.json or {}).get(key, default)

    def __getitem__(self, key):
        return (self.json or {})[key]

    def text(self):
        return (self.out or '') + (self.err or '')


class Case:
    def __init__(self, harness, case_id, title):
        self.h, self.id, self.title = harness, case_id, title
        self.dir = harness.evidence / case_id
        if self.dir.exists():
            shutil.rmtree(self.dir)
        self.dir.mkdir(parents=True)
        self.checks, self.notes, self.blocked_reason = [], [], None
        self.started = time.monotonic()
        self.event('case_start', title=title, environment=LABEL)

    def event(self, kind, **data):
        with (self.dir / 'timeline.jsonl').open('a') as f:
            f.write(json.dumps({'t': now(), 'elapsed': round(time.monotonic() - self.started, 3), 'event': kind, **data},
                               sort_keys=True, default=str) + '\n')

    def log(self, result, env_extra=None):
        def clip(text, limit=6000):
            text = text or ''
            return text if len(text) <= limit else text[:limit] + '\n...[%d more bytes]' % (len(text) - limit)
        with (self.dir / 'commands.log').open('a') as f:
            f.write('[%s] $ %s%s\n' % (now(), ' '.join(shlex.quote(str(a)) for a in result.argv),
                                       ('  # env ' + ' '.join('%s=%s' % kv for kv in sorted(env_extra.items()))) if env_extra else ''))
            f.write('exit=%s wall=%.3fs\n--- stdout\n%s\n--- stderr\n%s\n\n' % (result.rc, result.wall, clip(result.out), clip(result.err)))
        self.event('command', argv=[str(a) for a in result.argv][:12], rc=result.rc, wall=round(result.wall, 3),
                   error=result.get('error'))

    def check(self, name, ok, detail=None):
        ok = bool(ok)
        self.checks.append({'check': name, 'ok': ok, 'detail': detail})
        self.event('check', check=name, ok=ok, detail=detail)
        print('    [%s] %s%s' % ('ok' if ok else 'FAIL', name, '' if ok or detail is None else ' :: ' + str(detail)[:400]), flush=True)
        return ok

    def note(self, text):
        self.notes.append(text)
        self.event('note', text=text)

    def blocked(self, reason):
        self.blocked_reason = reason
        self.event('blocked', reason=reason)

    def write(self, name, data):
        (self.dir / name).write_text(json.dumps(data, indent=2, sort_keys=True, default=str) + '\n')

    def finish(self):
        if self.blocked_reason:
            status = 'BLOCKED'
        elif self.checks and all(c['ok'] for c in self.checks):
            status = 'PASS'
        else:
            status = 'FAIL'
        result = {'case': self.id, 'title': self.title, 'status': status, 'environment': LABEL,
                  'blocked_reason': self.blocked_reason, 'checks': self.checks, 'notes': self.notes,
                  'duration_s': round(time.monotonic() - self.started, 2)}
        self.write('test-results.json', result)
        self.event('case_end', status=status)
        return result


class Harness:
    def __init__(self, args):
        self.args = args
        self.scratch = Path(args.scratch).resolve()
        self.evidence = Path(args.evidence).resolve()
        self.evidence.mkdir(parents=True, exist_ok=True)
        self.peer = Peer(self.scratch, args.peer_name)
        self.sshlog = None  # set only while a benchmark step is measured (net_start/net_delta)
        self.desk = self.scratch / 'desktop'
        self.home = self.desk / 'home'
        self.bin = self.desk / 'bin'
        self.projects = self.desk / 'projects'
        self.results, self.bench, self.state = [], [], {}
        self.state_file = self.scratch / 'harness-state.json'
        if self.state_file.exists():
            self.state = json.loads(self.state_file.read_text())

    def save(self):
        self.state_file.write_text(json.dumps(self.state, indent=2))

    # ------------------------------------------------------------ environment
    def env(self, home=None, extra=None):
        env = {'HOME': str(home or self.home), 'PATH': '%s:%s:%s' % (self.bin, self.state['prefix_bin'], os.environ['PATH']),
               'LANG': 'C.UTF-8', 'TERM': 'dumb', 'TMPDIR': str(self.scratch / 'tmp'), 'USER': os.environ.get('USER', 'user'),
               'RELAY_PROGRESS': 'json'}
        if self.sshlog:
            env['RELAY_M12_SSHLOG'] = str(self.sshlog)
        env.update(extra or {})
        return env

    def relay(self, case, *args, home=None, env=None, cli=None, timeout=900, on_stderr=None, cwd=None, input=None):
        argv = [cli or self.state['cli'], *map(str, args)]
        full = self.env(home, env)
        start = time.monotonic()
        if on_stderr is None:
            try:
                done = subprocess.run(argv, env=full, capture_output=True, text=True, timeout=timeout,
                                      stdin=subprocess.DEVNULL if input is None else None, input=input, cwd=cwd or str(self.scratch / 'tmp'))
                result = Result(argv, done.returncode, done.stdout, done.stderr, time.monotonic() - start)
            except subprocess.TimeoutExpired as exc:
                result = Result(argv, 'timeout', exc.stdout if isinstance(exc.stdout, str) else '', exc.stderr if isinstance(exc.stderr, str) else '',
                                time.monotonic() - start)
        else:
            process = subprocess.Popen(argv, env=full, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
                                       stdin=subprocess.DEVNULL, cwd=cwd or str(self.scratch / 'tmp'))
            errors = []

            def pump():
                for line in process.stderr:
                    errors.append(line)
                    try:
                        on_stderr(line, process)
                    except Exception as exc:  # keep pumping; record the callback failure
                        errors.append('harness callback error: %r\n' % exc)
            reader = threading.Thread(target=pump, daemon=True)
            reader.start()
            try:
                out = process.stdout.read()
                process.wait(timeout=timeout)
            except subprocess.TimeoutExpired:
                process.kill()
                out = ''
            reader.join(timeout=10)
            result = Result(argv, process.returncode, out, ''.join(errors), time.monotonic() - start)
        case.log(result, {k: v for k, v in (env or {}).items()})
        return result

    def local(self, case, argv, cwd=None, check=True, env=None, timeout=600):
        start = time.monotonic()
        done = subprocess.run(argv, capture_output=True, text=True, cwd=cwd, env=env, timeout=timeout)
        result = Result(argv, done.returncode, done.stdout, done.stderr, time.monotonic() - start)
        case.log(result)
        if check and done.returncode:
            raise RuntimeError('local command failed: %s\n%s' % (argv, done.stdout + done.stderr))
        return result

    def py_local(self, code, *args):
        return subprocess.run([sys.executable, '-I', '-c', code, *map(str, args)], capture_output=True, text=True, check=True).stdout

    def inventory_peer(self, root, home=None):
        return json.loads(self.peer.user_py(fixtures.INVENTORY, root, home=home).stdout)

    def inventory_local(self, root):
        return json.loads(self.py_local(fixtures.INVENTORY, root))

    def git_state_peer(self, root):
        return json.loads(self.peer.user_py(fixtures.GIT_STATE, root).stdout)

    def git_state_local(self, root):
        return json.loads(self.py_local(fixtures.GIT_STATE, root))

    def peer_state(self, home=PEER_HOME):
        code = r'''
import fcntl, json, os, sys, subprocess
home = sys.argv[1]; base = os.path.join(home, '.relay-v0')
def ls(*p):
    try: return sorted(os.listdir(os.path.join(base, *p)))
    except OSError: return []
locks = [os.path.join(base, 'exports', n) for n in ls('exports') if n.endswith('.lock')]
locks += [os.path.join(base, 'controller', 'handoff-locks', n) for n in ls('controller', 'handoff-locks') if n.endswith('.lock')]
held = []
for path in locks:
    fd = os.open(path, os.O_RDONLY)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB); fcntl.flock(fd, fcntl.LOCK_UN)
    except BlockingIOError:
        held.append(os.path.basename(path))
    finally:
        os.close(fd)
ps = subprocess.run(['ps', '-eo', 'pid=,user=,args='], capture_output=True, text=True).stdout.splitlines()
helpers = [l.strip()[:120] for l in ps if ('export_workspace' in l or 'relay-handoff' in l or 'python3 -c import base64' in l) and 'ps -eo' not in l]
print(json.dumps({'exports': [n for n in ls('exports') if not n.endswith('.lock')], 'capture_temps': [n for n in ls('exports') if n.startswith('.capture-')],
                  'locks': [os.path.basename(p) for p in locks], 'locks_held': held, 'checkpoints': ls('checkpoints'),
                  'batch_pushes': ls('batch-pushes'), 'pushes': ls('pushes'), 'helper_processes': helpers,
                  'processes': len(ps)}))
'''
        return json.loads(self.peer.user_py(code, home).stdout)

    def desktop_state(self, home=None):
        home = Path(home or self.home)
        base = home / '.relay-v0'

        def ls(*parts):
            try:
                return sorted(os.listdir(base.joinpath(*parts)))
            except OSError:
                return []
        stagings = sorted(str(p) for p in self.projects.rglob('.relay-import-*')) + sorted(str(p) for p in self.projects.rglob('.relay-update-*'))
        held = []
        for directory in ('imports', 'pairings'):
            for name in ls(directory):
                if name.endswith('.lock'):
                    import fcntl
                    fd = os.open(base / directory / name, os.O_RDONLY)
                    try:
                        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                        fcntl.flock(fd, fcntl.LOCK_UN)
                    except BlockingIOError:
                        held.append(name)
                    finally:
                        os.close(fd)
        return {'imports': ls('imports'), 'pairings': ls('pairings'), 'pending': [n for n in ls('imports') + ls('pairings') if n.endswith('pending.json')],
                'lock_files': len([n for n in ls('imports') + ls('pairings') if n.endswith('.lock')]),
                'stagings': stagings, 'locks_held': held}

    # ------------------------------------------------------------ setup
    def pack(self, case, worktree, label):
        """Stage, manifest, npm pack and install exactly like scripts/check-cli-package.sh."""
        out = self.scratch / ('pack-' + label)
        if out.exists():
            shutil.rmtree(out)
        stage = out / 'stage'
        package = json.loads((worktree / 'package.json').read_text())
        for name in ['package.json', 'README.md'] + [n for n in package['files'] if n != 'release-manifest.json']:
            (stage / name).parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(worktree / name, stage / name)
        self.local(case, [sys.executable, str(stage / 'relay_lib/helper_release.py'), 'manifest', '--root', str(stage),
                          '--source', str(worktree), '--out', str(stage / 'release-manifest.json')])
        packed = self.local(case, ['npm', 'pack', str(stage), '--offline', '--ignore-scripts', '--cache', str(out / 'cache'),
                                   '--pack-destination', str(out), '--json'])
        archive = out / json.loads(packed.out)[0]['filename']
        import tarfile
        allowed = {'package/package.json', 'package/README.md'} | {'package/' + p for p in package['files']}
        with tarfile.open(archive) as tar:
            names = set(tar.getnames())
        case.check('%s: tarball contents equal package.json files' % label, names == allowed, sorted(names ^ allowed))
        prefix = out / 'prefix'
        self.local(case, ['npm', 'install', '--global', '--offline', '--ignore-scripts', '--cache', str(out / 'cache'),
                          '--prefix', str(prefix), str(archive)])
        cli = prefix / 'bin' / 'relay'
        root = Path(os.path.realpath(cli)).parent
        return {'archive': str(archive), 'prefix_bin': str(prefix / 'bin'), 'cli': str(cli), 'package_root': str(root),
                'archive_sha256': hashlib.sha256(archive.read_bytes()).hexdigest()}

    def write_shims(self):
        self.bin.mkdir(parents=True, exist_ok=True)
        ssh = self.bin / 'ssh'
        ssh.write_text('#!/bin/sh\n# Use the scratch HOME\'s SSH config, never the passwd home\'s.\n'
                       '# During a measured benchmark step, append debug logs (incl. "Transferred: sent N, received M bytes")\n'
                       '# to a file; -E moves every ssh diagnostic there, so this is never on for error-path cases.\n'
                       'if [ -n "${RELAY_M12_SSHLOG:-}" ]; then exec /usr/bin/ssh -F "$HOME/.ssh/config" -v -E "$RELAY_M12_SSHLOG" "$@"; fi\n'
                       'exec /usr/bin/ssh -F "$HOME/.ssh/config" "$@"\n')
        rsync = self.bin / 'rsync'
        rsync.write_text('#!/bin/sh\n# Optional throttle so a transfer can be interrupted mid-flight.\n'
                         'if [ -n "${RELAY_M12_BWLIMIT:-}" ]; then exec /usr/bin/rsync --bwlimit="$RELAY_M12_BWLIMIT" "$@"; fi\n'
                         'exec /usr/bin/rsync "$@"\n')
        for path in (ssh, rsync):
            path.chmod(0o755)

    def setup(self):
        case = Case(self, 'S0-setup', 'Pack the CLI, start the peer, install the packed helper release, pair the alias')
        try:
            self._setup(case)
        except Exception as exc:
            case.check('setup completed', False, repr(exc))
            raise
        finally:
            self.results.append(case.finish())

    def _setup(self, case):
        (self.scratch / 'tmp').mkdir(parents=True, exist_ok=True)
        head_wt = Path(self.args.worktree_head)
        base_wt = Path(self.args.worktree_base)
        head_sha = subprocess.run(['git', '-C', str(head_wt), 'rev-parse', 'HEAD'], capture_output=True, text=True, check=True).stdout.strip()
        base_sha = subprocess.run(['git', '-C', str(base_wt), 'rev-parse', 'HEAD'], capture_output=True, text=True, check=True).stdout.strip()
        case.event('sources', head=head_sha, baseline=base_sha)
        packed = self.pack(case, head_wt, 'head')
        self.state.update(packed, head_sha=head_sha, base_sha=base_sha, base_cli=str(base_wt / 'relay'))
        self.save()
        identity = json.loads(subprocess.run([str(Path(packed['package_root']) / 'deploy/relay-handoff'), '_', 'version'],
                                             capture_output=True, text=True, check=True).stdout)
        case.write('packed-helper-identity.json', identity)
        case.check('packed helper: protocol >= 2, integrity verified, git_sha = HEAD',
                   identity.get('helper_protocol', 0) >= 2 and identity['release']['integrity'] == 'verified'
                   and identity['release']['git_sha'] == head_sha, identity.get('release'))
        version = subprocess.run([packed['cli'], '--version'], capture_output=True, text=True).stdout.strip()
        case.check('packed CLI --version matches package.json', version == json.loads((head_wt / 'package.json').read_text())['version'], version)

        # Peer
        if subprocess.run(['podman', 'container', 'exists', self.peer.name]).returncode == 0:
            info = self.peer.info()
            case.note('reusing running peer container %s' % self.peer.name)
        else:
            info = self.peer.up()
        self.state['peer'] = info
        self.save()
        case.write('peer.json', info)
        self.peer.session()  # defaults: container limits soft 1024 / hard 524288
        # Releases on the peer: the packed package (current) and the protocol-less baseline helper (stale).
        release = '/opt/relay/releases/' + head_sha
        stale = '/opt/relay/releases/' + base_sha
        self.peer.root_sh('rm -rf %s %s' % (shlex.quote(release), shlex.quote(stale)))
        subprocess.run(['podman', 'cp', packed['package_root'] + '/.', '%s:%s' % (self.peer.name, release)], check=True)
        stage = self.scratch / 'stale-release'
        if stage.exists():
            shutil.rmtree(stage)
        for name in ('deploy/relay-handoff', 'relay_lib/export_workspace.py', 'relay_lib/artifacts.py'):
            (stage / name).parent.mkdir(parents=True, exist_ok=True)
            (stage / name).write_bytes(subprocess.run(['git', '-C', str(REPO), 'show', '%s:%s' % (base_sha, name)],
                                                      capture_output=True, check=True).stdout)
        (stage / 'deploy/relay-handoff').chmod(0o755)
        subprocess.run(['podman', 'cp', str(stage) + '/.', '%s:%s' % (self.peer.name, stale)], check=True)
        self.peer.root_sh('chown -R root:root /opt/relay/releases && chmod -R go-w /opt/relay/releases')
        self.state.update(release=release, stale_release=stale)
        self.save()

        # Desktop HOME, shims, alias through the real setup-host flow.
        if self.desk.exists():
            shutil.rmtree(self.desk)
        self.home.mkdir(parents=True)
        self.projects.mkdir()
        self.write_shims()
        r = self.relay(case, 'setup-host', '--vm', ALIAS, '--host', info['host'], '--port', info['port'], '--user', info['user'],
                       '--identity', info['identity'], '--fingerprint', info['fingerprint'], '--yes')
        case.check('setup-host pins the operator fingerprint and writes the alias', r.rc == 0 and 'Verified' in r.out, r.text()[-600:])
        config = (self.home / '.ssh' / 'config').read_text()
        case.check('alias uses absolute IdentityFile/UserKnownHostsFile under the scratch HOME',
                   str(self.home) in config and 'StrictHostKeyChecking yes' in config, config)
        r = self.relay(case, 'vm', 'show', '--json')
        case.check('setup-host saved the alias as the default VM', r.get('vm') == ALIAS, r.json)
        # Workspaces on the peer.
        self.peer.user_sh('rm -rf %s ~/.relay-v0 && mkdir -p %s' % (WS_ROOT, WS_ROOT))
        for kind, path in (('git', WS_GIT), ('plain', WS_PLAIN)):
            self.peer.user_py(fixtures.BUILD, kind, path, DEPS, 48 if kind == 'git' else 32, timeout=900)
        self.register(ALL_WS)
        self.init_controller(case, head_wt)
        r = self.relay(case, 'setup-host', '--vm', ALIAS, '--upgrade-helper', release, '--yes', '--json')
        case.check('setup-host --upgrade-helper installs the packed release as the peer helper', r.get('status') == 'UPGRADED', r.json or r.text()[-800:])
        r = self.relay(case, 'preflight', '--vm', ALIAS, '--json')
        case.write('preflight.json', r.json)
        checks = {c.get('id'): c.get('status') for c in (r.json or {}).get('checks', [])}
        case.check('preflight: ssh.connect, remote.helper_version pass', checks.get('ssh.connect') == 'pass'
                   and checks.get('remote.helper_version') == 'pass', checks)
        r = self.relay(case, 'workspaces', '--json')
        ids = {w['id'] for w in (r.json or {}).get('workspaces', [])}
        case.check('workspaces lists both fixtures', {wsid(WS_GIT), wsid(WS_PLAIN)} <= ids, r.json)
        self.state['setup_done'] = True
        self.save()

    def init_controller(self, case, worktree):
        """A managed VM's installed helper requires the PWA controller's session store.

        Create it with the real pwa/lib/session-store.mjs of the packed ref (Node's
        built-in SQLite), close it cleanly, and install it on the peer as the relay user.
        """
        store = self.scratch / 'controller-store'
        if store.exists():
            shutil.rmtree(store)
        script = ("import { SessionStore } from %s; const s = new SessionStore(%s); s.close();"
                  % (json.dumps(str(worktree / 'pwa/lib/session-store.mjs')), json.dumps(str(store / 'sessions'))))
        self.local(case, ['node', '--no-warnings', '--input-type=module', '-e', script])
        target = PEER_HOME + '/.relay-v0/controller/sessions'
        self.peer.user_sh('mkdir -p %s && chmod 700 %s' % (target, target))
        for name in ('sessions.sqlite', 'initialized'):
            subprocess.run(['podman', 'cp', str(store / 'sessions' / name), '%s:%s/%s' % (self.peer.name, target, name)], check=True)
        self.peer.root_sh('chown -R relay:relay %s/.relay-v0 && chmod 600 %s/*' % (PEER_HOME, target))
        case.note('controller session store created by the packed ref\'s pwa/lib/session-store.mjs (user_version 3) and installed on the peer')

    def fresh_workspace(self, case, kind, path, large_mib, dest=None):
        """Rebuild a peer fixture and forget both sides' Relay state for it (re-runnable cases)."""
        ws = wsid(path)
        self.peer.user_sh('rm -rf %s "$HOME/.relay-v0/checkpoints/%s"' % (shlex.quote(path), ws))
        self.peer.user_py(fixtures.BUILD, kind, path, DEPS, large_mib, timeout=900)
        if dest is not None:
            dest = Path(dest)
            if dest.exists():
                shutil.rmtree(dest)
            pairing = self.home / '.relay-v0' / 'pairings'
            key = hashlib.sha256(os.fsencode(str(dest))).hexdigest()
            for item in pairing.glob(key + '*') if pairing.is_dir() else []:
                shutil.rmtree(item) if item.is_dir() else item.unlink()
            imports = self.home / '.relay-v0' / 'imports'
            for item in imports.glob('*.json') if imports.is_dir() else []:
                try:
                    data = json.loads(item.read_text())
                except ValueError:
                    continue
                if data.get('destination') == str(dest):
                    item.unlink()
            for staging in dest.parent.glob('.relay-import-*') if dest.parent.is_dir() else []:
                shutil.rmtree(staging)
        case.event('fresh_workspace', path=path, workspace_id=ws)

    def register(self, roots, home=PEER_HOME):
        data = json.dumps({'roots': roots})
        self.peer.user_sh('mkdir -p "$HOME/.relay-v0/controller" && cat > "$HOME/.relay-v0/controller/workspaces.json"',
                          input=data, home=home)

    # ------------------------------------------------------------ helpers for cases
    def bench_record(self, label, cli, result, net, extra=None):
        phases = {}
        for record in result.progress:
            if record.get('event') == 'phase':
                phases.setdefault(record['phase'], record)
        last = {}
        for record in result.progress:
            last[record['phase']] = record
        entry = {'label': label, 'cli': cli, 'rc': result.rc, 'wall_s': round(result.wall, 2),
                 'fenced_files': (phases.get('fence') or {}).get('total'),
                 'inventoried_files': (phases.get('verify') or {}).get('total'),
                 'captured_files': (phases.get('capture') or {}).get('total'),
                 'captured_bytes': (phases.get('capture') or {}).get('total_bytes'),
                 'peer_rx_bytes': net and net['rx'], 'peer_tx_bytes': net and net['tx'],
                 'ssh_connections': net and net.get('connections'), 'error': result.get('error')}
        entry.update(extra or {})
        self.bench.append(entry)
        return entry

    def net_start(self):
        """Begin measuring SSH bytes for the next relay command(s); returns the log path."""
        (self.scratch / 'sshlog').mkdir(exist_ok=True)
        self.sshlog = self.scratch / 'sshlog' / ('%d.log' % time.monotonic_ns())
        return self.sshlog

    def net_delta(self, log):
        """Peer rx/tx = bytes every ssh client (helper calls and rsync) sent/received on its TCP connection.

        Counted by OpenSSH itself ("Transferred: sent N, received M bytes" at exit), so it includes SSH framing
        and encryption overhead and every connection the command opened. (Container interface counters cannot
        be used: rootless podman's pasta splices loopback-published ports onto the container's lo.)"""
        self.sshlog = None
        text = log.read_text(errors='replace') if log.exists() else ''
        found = re.findall(r'Transferred: sent (\d+), received (\d+) bytes', text)
        connections = len(re.findall(r'Authenticated to ', text))
        if connections != len(found):
            return {'rx': None, 'tx': None, 'connections': connections, 'unaccounted': connections - len(found)}
        return {'rx': sum(int(a) for a, _ in found), 'tx': sum(int(b) for _, b in found), 'connections': connections}

    def checkpoint_peer(self, path, home=PEER_HOME):
        code = r'''
import glob, json, os, sys
out = []
for f in sorted(glob.glob(os.path.join(sys.argv[1], '.relay-v0', 'checkpoints', sys.argv[2], '*.json'))):
    d = json.load(open(f))
    cp, pend = d.get('checkpoint') or {}, d.get('pending') or {}
    out.append({'endpoint': os.path.basename(f)[:-5], 'checkpoint': cp.get('transfer_id'), 'generation': cp.get('generation'),
                'parent': cp.get('parent_id'), 'pending': pend.get('transfer_id')})
print(json.dumps(out))
'''
        return json.loads(self.peer.user_py(code, home, wsid(path)).stdout)

    def pairing(self, dest, home=None):
        path = Path(home or self.home) / '.relay-v0' / 'pairings' / (hashlib.sha256(os.fsencode(str(dest))).hexdigest() + '.json')
        return json.loads(path.read_text()) if path.exists() else None

    def peer_py(self, code, *args):
        return self.peer.user_py(code, *args).stdout

    def sync_check(self, c, label, ws_path, dest, git=True, direction='pull', local_only=(), include_secrets=True):
        """Both endpoints hold the same transferable state and the same checkpoint."""
        peer_inv = self.inventory_peer(ws_path)
        desk_inv = self.inventory_local(str(dest))
        source, target = (peer_inv, desk_inv) if direction == 'pull' else (desk_inv, peer_inv)
        report = fixtures.compare(source, target, include_secrets=include_secrets, dest_only_allowed=set(local_only))
        c.write('compare-%s.json' % re.sub(r'[^a-z0-9]+', '-', label.lower()), {'report': report, 'peer': peer_inv, 'desktop': desk_inv})
        c.check('%s: inventories equal (nothing omitted, bytes/sizes/modes equal, no excluded leak)' % label, report['ok'],
                {k: v for k, v in report.items() if v and k not in ('ok', 'expected_files', 'dest_files')})
        if git:
            check_git_equal(c, self.git_state_peer(ws_path), self.git_state_local(str(dest)), label + ': ')
        pair = self.pairing(dest)
        points = self.checkpoint_peer(ws_path)
        mine = [p for p in points if pair and p['checkpoint'] == pair.get('checkpoint_id')]
        c.check('%s: desktop and peer checkpoint identity agree, nothing pending' % label,
                pair is not None and len(mine) == 1 and mine[0]['pending'] is None and mine[0]['generation'] == pair.get('generation', 0)
                and pair.get('acknowledgment') == 'acknowledged',
                {'pairing': pair and {k: pair.get(k) for k in ('checkpoint_id', 'parent_id', 'generation', 'acknowledgment')}, 'peer': points})
        return pair

    def start_sentinels(self):
        """Unrelated long-running processes that recovery must never kill."""
        desk = subprocess.Popen(['sleep', '86400'], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, start_new_session=True)
        peer_pid = self.peer.user_sh('nohup sleep 86399 >/dev/null 2>&1 & echo $!').stdout.strip()
        self.sentinels = {'desktop': desk, 'peer_pid': int(peer_pid)}

    def stop_sentinels(self):
        sentinels = getattr(self, 'sentinels', None)
        if not sentinels:
            return
        sentinels['desktop'].kill()
        sentinels['desktop'].wait()
        self.peer.root_sh('kill %d 2>/dev/null || true' % sentinels['peer_pid'], check=False)

    def interrupted(self, c, args, delay=3.0, bwlimit=1500, home=None):
        """Run a transfer throttled, SIGKILL its rsync's ssh after `delay` seconds of transfer."""
        state = {'seen': None, 'killed': []}
        stop = threading.Event()
        home = home or self.home

        def watch():
            while not stop.is_set():
                if state['seen'] is None:
                    if self._rsync_ssh(home):
                        state['seen'] = time.monotonic()
                elif time.monotonic() - state['seen'] >= delay:
                    state['killed'] = self.kill_rsync_ssh(home)
                    if state['killed']:
                        c.event('network_cut', pids=state['killed'], after_s=delay)
                        return
                time.sleep(0.1)
        watcher = threading.Thread(target=watch, daemon=True)
        watcher.start()
        try:
            r = self.relay(c, *args, env={'RELAY_M12_BWLIMIT': str(bwlimit)}, home=home)
        finally:
            stop.set()
            watcher.join(timeout=5)
        return r, state['killed']

    def _rsync_ssh(self, home):
        marker = (str(Path(home) / '.ssh' / 'config')).encode()
        for pid in os.listdir('/proc'):
            if pid.isdigit():
                try:
                    cmd = Path('/proc', pid, 'cmdline').read_bytes()
                except OSError:
                    continue
                if cmd.startswith(b'/usr/bin/ssh\0') and marker in cmd and b'rsync' in cmd:
                    return True
        return False

    def kill_rsync_ssh(self, home):
        """SIGKILL the ssh child of rsync (our shim exec's /usr/bin/ssh -F <home>/.ssh/config)."""
        killed = []
        marker = str(Path(home) / '.ssh' / 'config')
        for pid in os.listdir('/proc'):
            if not pid.isdigit():
                continue
            try:
                cmd = Path('/proc', pid, 'cmdline').read_bytes().split(b'\0')
                ppid = int(Path('/proc', pid, 'stat').read_text().rsplit(')', 1)[1].split()[1])
                parent = Path('/proc', str(ppid), 'cmdline').read_bytes().split(b'\0')[0]
            except (OSError, ValueError, IndexError):
                continue
            if cmd and cmd[0] == b'/usr/bin/ssh' and marker.encode() in cmd and parent.endswith(b'rsync'):
                os.kill(int(pid), signal.SIGKILL)
                killed.append(int(pid))
        return killed


# ================================================================== cases
CASES = {}
GIT_KEYS = ('head', 'branch', 'history', 'index', 'staged_raw', 'staged_patch_sha256', 'unstaged_raw',
            'unstaged_patch_sha256', 'untracked')


def check_git_equal(c, src, dst, label=''):
    for key in GIT_KEYS:
        c.check('%sgit %s equal' % (label, key), src[key] == dst[key],
                {'source': src[key], 'dest': dst[key]} if src[key] != dst[key] else None)
    # Documented (docs/reference/VM_WORKSPACE_DATA_POLICY.md): other branches are not copied.
    expected = {src['branch']: src['head']} if src['branch'] else {}
    c.check('%sHEAD branch ref equal; other branches and tags deliberately not copied' % label,
            dst['refs'] == expected, {'source': src['refs'], 'dest': dst['refs']})


def case(case_id, title):
    def register(function):
        CASES[case_id] = (title, function)
        return function
    return register


@case('R1-missing-alias', 'Missing alias: vm_not_configured with candidates (incident blocker 1)')
def r1_missing_alias(h, c):
    home = h.desk / 'home-r1'
    if home.exists():
        shutil.rmtree(home)
    (home / '.ssh').mkdir(parents=True, mode=0o700)
    # Same alias as the real pairing but no default profile and no relay-v0 block (the incident's shape).
    shutil.copy2(h.home / '.ssh' / 'config', home / '.ssh' / 'config')
    r = h.relay(c, 'workspaces', '--json', home=home)
    c.check('no --vm, no default: exit 1 with typed vm_not_configured', r.rc == 1 and r.get('error') == 'vm_not_configured', r.json or r.text())
    c.check('candidates list the configured alias', r.get('candidates') == [ALIAS], r.get('candidates'))
    c.check('message names the exact `relay vm use ALIAS` command', ('relay vm use ' + ALIAS) in (r.get('message') or ''), r.get('message'))
    r = h.relay(c, 'pull', '--workspace', wsid(WS_GIT), '--into', str(h.projects), '--json', home=home)
    c.check('pull without a VM also stops with vm_not_configured before any SSH', r.get('error') == 'vm_not_configured', r.json)
    r = h.relay(c, 'vm', 'use', 'relay-v0', '--json', home=home)
    c.check('`relay vm use relay-v0` (no Host block) refuses with candidates', r.get('error') == 'vm_not_configured' and ALIAS in (r.get('candidates') or []), r.json)
    (home / '.ssh' / 'config').write_text((home / '.ssh' / 'config').read_text() + '\nHost relay-m12-other\n    HostName 127.0.0.1\n    Port 9\n')
    r = h.relay(c, 'workspaces', '--json', home=home)
    c.check('two aliases and no default: vm_ambiguous, never guesses', r.get('error') == 'vm_ambiguous' and len(r.get('candidates') or []) == 2, r.json)
    r = h.relay(c, 'vm', 'use', ALIAS, '--check', '--json', home=home)
    c.check('`relay vm use ALIAS --check` saves it after one real SSH connection', r.rc == 0 and r.get('check') == 'connection ok', r.json)
    r = h.relay(c, 'workspaces', '--json', home=home)
    c.check('after vm use, workspaces works without --vm', r.rc == 0 and wsid(WS_GIT) in {w['id'] for w in r.get('workspaces', [])}, r.json)


@case('R3-secrets-consent', 'Non-interactive secrets: secrets_consent_required, then success with --include-secrets (blocker 3)')
def r3_secrets(h, c):
    into = h.projects / 'r3'
    h.fresh_workspace(c, 'plain', WS_PLAIN, 32, dest=into / 'plain-site')
    into.mkdir(exist_ok=True)
    before = h.peer_state()
    r = h.relay(c, 'pull', '--workspace', wsid(WS_PLAIN), '--into', str(into), '--vm', ALIAS, '--json')
    c.check('non-interactive pull without --include-secrets: secrets_consent_required', r.rc != 0 and r.get('error') == 'secrets_consent_required', r.json or r.text()[-500:])
    names = {item.get('path') for item in (r.get('file_details') or [])}
    c.check('lists the env files and the protect-marked file by name', {'.env', '.env.local', '.env.example', 'config/credentials.json'} <= names, sorted(names))
    c.check('never prints secret values', SECRET_MARKER not in r.text(), None)
    c.check('rerun_command adds --include-secrets', '--include-secrets' in (r.get('rerun_command') or ''), r.get('rerun_command'))
    c.check('nothing created locally', not any(into.iterdir()), sorted(map(str, into.iterdir())))
    c.check('nothing captured on the peer', h.peer_state()['exports'] == before['exports'], None)
    r = h.relay(c, 'pull', '--workspace', wsid(WS_PLAIN), '--into', str(into), '--vm', ALIAS, '--include-secrets', '--json')
    c.check('with --include-secrets the import succeeds', r.rc == 0 and r.get('transfer_id'), r.json or r.text()[-800:])
    dest = into / 'plain-site'
    c.check('env files arrived with their exact bytes', (dest / '.env').exists() and
            hashlib.sha256((dest / '.env').read_bytes()).hexdigest() ==
            h.inventory_peer(WS_PLAIN)['files']['.env']['sha256'], None)
    c.check('no secret values printed on success either', SECRET_MARKER not in r.text(), None)
    h.state['plain_dest'] = str(dest)
    h.state['plain_import'] = r.json
    h.save()


@case('F1-git-first-pull', 'Git workspace: first pull (import) at soft nofile 1024 with 24k excluded files (blocker 4a)')
def f1_git_first_pull(h, c):
    into = h.projects / 'git'
    h.fresh_workspace(c, 'git', WS_GIT, 48, dest=into / 'acme-app')
    into.mkdir(exist_ok=True)
    src_inv = h.inventory_peer(WS_GIT)
    src_git = h.git_state_peer(WS_GIT)
    c.write('before.json', {'inventory': src_inv, 'git': src_git})
    c.check('fixture: >= 24,000 excluded dependency files in node_modules',
            src_inv['builtin_excluded'].get('node_modules', {}).get('files', 0) >= DEPS, src_inv['builtin_excluded'])
    c.check('fixture: staged blob, staged+unstaged, rename, staged and unstaged deletion, mode change, untracked',
            any(l.startswith('A\tbin/blob.dat') for l in src_git['staged_files'])
            and any(l.startswith('R') and 'src/helpers.py' in l for l in src_git['staged_files'])
            and any(l.startswith('D\tdocs/old.md') for l in src_git['staged_files'])
            and any(l.startswith('D\tdocs/unstaged-gone.md') for l in src_git['unstaged_files'])
            and any(l.endswith('src/app.py') for l in src_git['unstaged_files'])
            and any(l.endswith('scripts/build.sh') for l in src_git['unstaged_files'])
            and 'notes/todo.txt' in src_git['untracked'], {'staged': src_git['staged_files'], 'unstaged': src_git['unstaged_files']})
    dry = h.relay(c, 'pull', '--workspace', wsid(WS_GIT), '--into', str(into), '--vm', ALIAS, '--dry-run', '--json')
    res = dry.get('resources') or {}
    c.write('dry-run.json', dry.json)
    c.check('dry run resources: soft 1024 < required <= hard, verdict raise (no blocker)',
            res.get('soft_limit') == 1024 and res.get('verdict') == 'raise' and 'writer_fence_limits' not in dry.get('blockers', []), res)
    net = h.net_start()
    h.peer.root_sh(': > /var/log/relay-peer/sessions.log')
    r = h.relay(c, 'pull', '--workspace', wsid(WS_GIT), '--into', str(into), '--vm', ALIAS, '--include-secrets', '--json')
    delta = h.net_delta(net)
    sessions = h.peer.root_sh('cat /var/log/relay-peer/sessions.log').stdout
    c.write('peer-sessions.log.json', sessions.splitlines())
    c.check('import succeeds through the helper soft-limit self-raise', r.rc == 0 and r.get('transfer_id'), r.json or r.text()[-1500:])
    c.check('every helper SSH session ran with soft nofile 1024', sessions and all('soft=1024 ' in l for l in sessions.splitlines()), sessions[-500:])
    dest = into / 'acme-app'
    if not dest.is_dir():
        return
    dst_inv = h.inventory_local(str(dest))
    dst_git = h.git_state_local(str(dest))
    c.write('after.json', {'inventory': dst_inv, 'git': dst_git, 'receipt': r.json})
    cmp = fixtures.compare(src_inv, dst_inv, include_secrets=True)
    c.write('comparison.json', cmp)
    c.check('inventory: no source silently omitted; bytes, sizes, modes equal; no excluded leak', cmp['ok'],
            {k: v for k, v in cmp.items() if v and k not in ('ok', 'expected_files', 'dest_files')})
    c.check('nested git-ignored assets transferred (60 frames)', sum(p.startswith('assets/generated/') for p in dst_inv['files']) == 60, None)
    c.check('relay-excluded local-only.db and cache-local/ not transferred', 'local-only.db' not in dst_inv['files']
            and not any(p.startswith('cache-local/') for p in dst_inv['files']), None)
    c.check('node_modules not transferred', 'node_modules' not in dst_inv['builtin_excluded'], dst_inv['builtin_excluded'].keys())
    check_git_equal(c, src_git, dst_git)
    receipt = h.home / '.relay-v0' / 'imports' / (r.get('transfer_id', 'x') + '.json')
    c.check('receipt written with the transfer, workspace, VM, destination and HEAD',
            receipt.is_file() and json.loads(receipt.read_text()).get('head') == src_git['head']
            and r.get('workspace_id') == wsid(WS_GIT) and r.get('vm') == ALIAS, r.json)
    pair = json.loads((h.home / '.relay-v0' / 'pairings' / (hashlib.sha256(os.fsencode(str(dest))).hexdigest() + '.json')).read_text())
    c.check('pairing checkpoint identity = transfer ID, acknowledged', pair.get('checkpoint_id') == r.get('transfer_id')
            and pair.get('acknowledgment') == 'acknowledged', {k: pair.get(k) for k in ('checkpoint_id', 'acknowledgment', 'parent_id')})
    state = h.peer_state()
    c.check('peer: no held locks, no capture temps, no helper processes left', not state['locks_held'] and not state['capture_temps']
            and not state['helper_processes'], state)
    h.bench_record('first pull (git, 24k excluded, 48 MiB)', 'current', r, delta, {'source_files': len(src_inv['files']),
                   'source_bytes': sum(f.get('size', 0) for f in src_inv['files'].values())})
    h.state['git_dest'] = str(dest)
    h.state['git_import'] = r.json
    h.save()


PEER_EDIT_1 = r'''
import os, subprocess, sys
from pathlib import Path
root = Path(sys.argv[1])
def git(*a): subprocess.run(['git', '-C', str(root), *a], check=True, stdout=subprocess.DEVNULL)
(root / 'src/pkg/mod_05.py').write_text('VALUE = 505  # phone edit\n')          # tracked, unstaged
(root / 'phone.txt').write_text('phone staged\n'); git('add', 'phone.txt')
(root / 'phone.txt').write_text('phone working\n')                                 # staged + unstaged (new path)
(root / 'notes/phone-untracked.md').write_text('from the phone\n')                # untracked
os.unlink(root / 'notes/ideas.md')                                                 # untracked file removed
os.chmod(root / 'src/pkg/mod_06.py', 0o755)                                        # mode change
(root / 'assets/generated/scene-0/shot-0/frame-000.png').write_bytes(b'\x89PNG\r\n\x1a\nphone-regenerated')
(root / 'local-only.db').write_bytes(b'peer-only synthetic bytes, edited on the peer\n')  # excluded: stays here
'''

DESK_EDIT_PUSH = r'''
import os, subprocess, sys
from pathlib import Path
root = Path(sys.argv[1])
def git(*a): subprocess.run(['git', '-C', str(root), *a], check=True, stdout=subprocess.DEVNULL)
(root / 'src/app.py').write_text('def main():\n    return "desk-staged"\n'); git('add', 'src/app.py')
(root / 'src/app.py').write_text('def main():\n    return "desk-working"\n')
(root / 'bin/desk.bin').parent.mkdir(exist_ok=True)
(root / 'bin/desk.bin').write_bytes(bytes(range(256)) * 4096 + b'\0\1\2'); git('add', 'bin/desk.bin')  # staged binary
git('mv', 'src/pkg/mod_10.py', 'src/pkg/mod_ten.py')                              # staged rename
git('rm', '-q', 'src/pkg/mod_11.py')                                               # staged deletion
os.unlink(root / 'src/pkg/mod_12.py')                                              # unstaged deletion
os.chmod(root / 'src/pkg/mod_13.py', 0o755)                                        # mode change
(root / 'notes/desk-untracked.txt').write_text('desk untracked\n')
(root / '.env').write_text('API_TOKEN=dummy-synthetic-value-0099\n')               # secret change
(root / 'assets/generated/scene-2/shot-3/frame-004.png').unlink()                   # ignored asset deletion
(root / 'local-only.db').write_bytes(b'desktop-only synthetic bytes\n')            # excluded: stays here
(root / 'cache-local').mkdir(exist_ok=True); (root / 'cache-local/desk.tmp').write_bytes(b'desk cache\n')
'''

PEER_EDIT_2 = r'''
import subprocess, sys
from pathlib import Path
root = Path(sys.argv[1])
def git(*a): subprocess.run(['git', '-C', str(root), *a], check=True, stdout=subprocess.DEVNULL)
(root / 'README.md').write_text('# acme-app\n\nedited on the peer after the push\n'); git('add', 'README.md')
(root / 'notes/peer-round-two.txt').write_text('round two\n')
'''

LOCAL_ONLY = ('local-only.db', 'cache-local/blob.tmp', 'cache-local/desk.tmp')


@case('F2-git-roundtrip', 'Git workspace: repeat pull, push, pull back with full state equality, receipts and checkpoints')
def f2_git_roundtrip(h, c):
    dest = Path(h.state['git_dest'])
    ws = wsid(WS_GIT)
    base = h.pairing(dest)
    c.write('before.json', {'pairing': base, 'peer_checkpoints': h.checkpoint_peer(WS_GIT)})
    # 1. Repeat pull with nothing changed.
    dry = h.relay(c, 'pull', '--workspace', ws, '--into', dest, '--update', '--dry-run', '--json')
    c.check('repeat pull dry run: IN_SYNC, no files', dry.get('status') == 'IN_SYNC' and dry.get('files') == [], dry.get('status'))
    net = h.net_start()
    noop = h.relay(c, 'pull', '--workspace', ws, '--into', dest, '--update', '--json')
    h.bench_record('repeat pull, nothing changed (git)', 'current', noop, h.net_delta(net))
    c.check('repeat pull with nothing changed succeeds without a new checkpoint', noop.rc == 0
            and h.pairing(dest)['checkpoint_id'] == base['checkpoint_id'], noop.json or noop.text()[-600:])
    # 2. Peer edits, desktop keeps its own excluded files.
    (dest / 'local-only.db').write_bytes(b'desktop-only synthetic bytes\n')
    h.peer_py(PEER_EDIT_1, WS_GIT)
    dry = h.relay(c, 'pull', '--workspace', ws, '--into', dest, '--update', '--dry-run', '--json')
    c.check('pull dry run after peer edits: CLOUD_AHEAD listing the changed paths', dry.get('status') == 'CLOUD_AHEAD'
            and {'phone.txt', 'src/pkg/mod_05.py', 'notes/phone-untracked.md'} <= set(dry.get('cloud_changes', {})), dry.get('cloud_changes'))
    c.check('dry run does not plan to touch excluded local-only.db', 'local-only.db' not in json.dumps(dry.get('cloud_changes', {})), None)
    net = h.net_start()
    pulled = h.relay(c, 'pull', '--workspace', ws, '--into', dest, '--update', '--include-secrets', '--json', *(['--expect', dry['plan_id']] if dry.get('plan_id') else []))
    h.bench_record('repeat pull, incremental (git, 7 paths)', 'current', pulled, h.net_delta(net))
    c.check('incremental pull succeeds', pulled.rc == 0, pulled.json or pulled.text()[-800:])
    c.check('pull receipt chains to the import checkpoint', pulled.get('parent_id') == base['checkpoint_id'], {k: pulled.get(k) for k in ('parent_id', 'transfer_id')})
    h.sync_check(c, 'after repeat pull', WS_GIT, dest, local_only=LOCAL_ONLY)
    c.check('preserved exception: desktop local-only.db untouched by the pull', (dest / 'local-only.db').read_bytes() == b'desktop-only synthetic bytes\n', None)
    # 3. Push desktop edits.
    h.py_local(DESK_EDIT_PUSH, dest)
    before_push = h.pairing(dest)
    dry = h.relay(c, 'push', '--workspace', ws, '--project', dest, '--dry-run', '--json')
    c.write('push-plan.json', dry.json)
    c.check('push dry run: LOCAL_AHEAD with a plan ID and next_command, no commit approval needed (HEAD unchanged)',
            dry.get('status') == 'LOCAL_AHEAD' and dry.get('plan_id') and not (dry.get('approval') or {}).get('commit_required')
            and '--expect ' + str(dry.get('plan_id')) in (dry.get('next_command') or ''), {k: dry.get(k) for k in ('status', 'blockers', 'next_command')})
    c.check('push plan never contains secret values', SECRET_MARKER not in dry.text(), None)
    refused = h.relay(c, 'push', '--workspace', ws, '--project', dest, '--expect', dry.get('plan_id', ''), '--json')
    c.check('push carrying a changed .env without a terminal stops with secrets_consent_required', refused.get('error') == 'secrets_consent_required'
            and '.env' in {f.get('path') for f in refused.get('file_details') or []}, refused.json)
    net = h.net_start()
    pushed = h.relay(c, 'push', '--workspace', ws, '--project', dest, '--expect', dry.get('plan_id', ''), '--include-secrets', '--json')
    h.bench_record('push (git, 13 paths incl. 1 MiB binary)', 'current', pushed, h.net_delta(net))
    c.check('push succeeds', pushed.rc == 0, pushed.json or pushed.text()[-800:])
    c.check('push receipt chains to the previous checkpoint', pushed.get('parent_id') == before_push['checkpoint_id'], {k: pushed.get(k) for k in ('parent_id', 'transfer_id', 'checkpoint_id')})
    h.sync_check(c, 'after push', WS_GIT, dest, direction='push', local_only=LOCAL_ONLY)
    peer_local = h.peer_py("import sys; print(open(sys.argv[1] + '/local-only.db', 'rb').read().decode(), end='')", WS_GIT)
    c.check('preserved exception: peer local-only.db untouched by the push', peer_local == 'peer-only synthetic bytes, edited on the peer\n', peer_local)
    c.check('push carried the new .env to the peer', 'dummy-synthetic-value-0099' in h.peer_py("import sys; print(open(sys.argv[1] + '/.env').read())", WS_GIT), None)
    # 4. Pull back.
    h.peer_py(PEER_EDIT_2, WS_GIT)
    prev = h.pairing(dest)
    pulled = h.relay(c, 'pull', '--workspace', ws, '--into', dest, '--update', '--json')
    c.check('pull back succeeds', pulled.rc == 0, pulled.json or pulled.text()[-800:])
    c.check('pull-back receipt chains to the push checkpoint', pulled.get('parent_id') == prev['checkpoint_id'], {k: pulled.get(k) for k in ('parent_id', 'transfer_id')})
    pair = h.sync_check(c, 'after pull back', WS_GIT, dest, local_only=LOCAL_ONLY)
    c.write('after.json', {'pairing': pair, 'peer_checkpoints': h.checkpoint_peer(WS_GIT)})
    c.check('generations advanced 0 -> 1 -> 2 -> 3 across pull, push, pull', pair and pair.get('generation') == base.get('generation', 0) + 3,
            {'before': base.get('generation'), 'after': pair and pair.get('generation')})
    state = h.peer_state()
    c.check('peer: no held locks, capture temps or helper processes', not state['locks_held'] and not state['capture_temps'] and not state['helper_processes'], state)
    c.check('desktop: no pending operations or staging left', not h.desktop_state()['pending'] and not h.desktop_state()['stagings'], h.desktop_state())


PLAIN_PEER_EDIT = r'''
import os, sys
from pathlib import Path
root = Path(sys.argv[1])
(root / 'index.html').write_text('<h1>edited on the peer</h1>\n')
(root / 'pages/new.html').write_text('<p>new</p>\n')
os.unlink(root / 'docs/b.md')
os.chmod(root / 'docs/a.md', 0o640)
'''

PLAIN_DESK_EDIT = r'''
import os, sys
from pathlib import Path
root = Path(sys.argv[1])
(root / 'pages/p01.html').write_text('<p>desk</p>\n')
(root / 'media/desk.bin').write_bytes(os.urandom(3 * 1024 * 1024))
os.unlink(root / 'pages/p02.html')
os.chmod(root / 'run.sh', 0o700)
(root / 'local-only.db').write_bytes(b'desk only\n')
'''


@case('F3-plain-roundtrip', 'Plain workspace: repeat pull, batch push, pull back with modes and preserved exceptions')
def f3_plain_roundtrip(h, c):
    dest = Path(h.state['plain_dest'])
    ws = wsid(WS_PLAIN)
    h.sync_check(c, 'after import', WS_PLAIN, dest, git=False)
    c.check('mode bits preserved on import (run.sh 755, private/notes.txt 600)',
            oct((dest / 'run.sh').stat().st_mode & 0o777) == '0o755' and oct((dest / 'private/notes.txt').stat().st_mode & 0o777) == '0o600', None)
    h.peer_py(PLAIN_PEER_EDIT, WS_PLAIN)
    dry = h.relay(c, 'pull', '--workspace', ws, '--into', dest, '--update', '--dry-run', '--json')
    c.check('plain pull dry run: CLOUD_AHEAD', dry.get('status') == 'CLOUD_AHEAD', dry.get('status'))
    r = h.relay(c, 'pull', '--workspace', ws, '--into', dest, '--update', '--json')
    c.check('plain repeat pull succeeds', r.rc == 0, r.json or r.text()[-600:])
    h.sync_check(c, 'after plain repeat pull', WS_PLAIN, dest, git=False)
    h.py_local(PLAIN_DESK_EDIT, dest)
    dry = h.relay(c, 'push', '--workspace', ws, '--project', dest, '--dry-run', '--json')
    c.check('plain push dry run: LOCAL_AHEAD (local-only.db excluded)', dry.get('status') == 'LOCAL_AHEAD'
            and 'local-only.db' not in (dry.get('local_changes') or {}), dry.get('local_changes'))
    r = h.relay(c, 'push', '--workspace', ws, '--project', dest, '--json')
    c.check('plain batch push succeeds', r.rc == 0 and r.get('status') == 'SUCCESS', r.json or r.text()[-600:])
    h.sync_check(c, 'after plain push', WS_PLAIN, dest, git=False, direction='push', local_only=('local-only.db',))
    peer_local = h.peer_py("import sys; print(open(sys.argv[1] + '/local-only.db', 'rb').read().decode(), end='')", WS_PLAIN)
    c.check('preserved exception: peer local-only.db untouched by the push', peer_local == 'peer-only synthetic bytes\n', peer_local)
    c.check('mode change pushed (run.sh 700 on the peer)', h.peer_py("import os,sys; print(oct(os.stat(sys.argv[1]+'/run.sh').st_mode & 0o777))", WS_PLAIN).strip() == '0o700', None)
    h.peer_py("import sys; open(sys.argv[1] + '/pages/back.html', 'w').write('<p>back</p>\\n')", WS_PLAIN)
    r = h.relay(c, 'pull', '--workspace', ws, '--into', dest, '--update', '--json')
    c.check('plain pull back succeeds', r.rc == 0, r.json or r.text()[-600:])
    h.sync_check(c, 'after plain pull back', WS_PLAIN, dest, git=False, local_only=('local-only.db',))


@case('R4-fd-limits', 'Peer nofile: soft 1024 succeeds via self-raise (see F1); hard 1024 gives typed fd_limit before any lease (blocker 4b)')
def r4_fd_limits(h, c):
    ws = wsid(WS_PLAIN)
    into = h.projects / 'r4'
    if into.exists():
        shutil.rmtree(into)
    into.mkdir()
    h.peer.session(soft=1024, hard=1024)
    h.peer.root_sh(': > /var/log/relay-peer/sessions.log')
    before = h.peer_state()
    pre = h.relay(c, 'preflight', '--vm', ALIAS, '--workspace', ws, '--json')
    checks = {x['id']: x for x in (pre.json or {}).get('checks', [])}
    c.write('preflight.json', pre.json)
    c.check('preflight --workspace: workspace.fence_descriptors fails at hard 1024', (checks.get('workspace.fence_descriptors') or {}).get('status') == 'fail',
            checks.get('workspace.fence_descriptors'))
    dry = h.relay(c, 'pull', '--workspace', ws, '--into', into, '--vm', ALIAS, '--dry-run', '--json')
    c.check('pull dry run reports blocker writer_fence_limits with verdict insufficient',
            'writer_fence_limits' in (dry.get('blockers') or []) and (dry.get('resources') or {}).get('verdict') == 'insufficient', dry.get('resources'))
    r = h.relay(c, 'pull', '--workspace', ws, '--into', into, '--vm', ALIAS, '--include-secrets', '--json')
    c.write('error.json', r.json)
    details = r.get('details') or {}
    c.check('pull fails with writer_unverified / reason fd_limit', r.rc != 0 and r.get('error') == 'writer_unverified' and r.get('reason') == 'fd_limit', r.json)
    c.check('details carry counts and limits (files >= 24,000, hard 1024, required > hard)', details.get('files', 0) >= DEPS
            and details.get('hard_limit') == 1024 and details.get('required_descriptors', 0) > 1024, details)
    c.check('fail-fast before any lease: message says no lease was taken; no pinned count', 'No lease was taken' in (r.get('message') or '')
            and 'pinned' not in details, r.get('message'))
    c.check('message names node_modules as the heaviest directory', 'node_modules' in (r.get('message') or ''), r.get('message'))
    sessions = h.peer.root_sh('cat /var/log/relay-peer/sessions.log').stdout
    c.check('the helper session really ran with soft=hard=1024', sessions and all('soft=1024 hard=1024' in l for l in sessions.splitlines()), sessions[-400:])
    after = h.peer_state()
    c.check('peer: no capture, no export, no held lock, no helper left', after['exports'] == before['exports'] and not after['capture_temps']
            and not after['locks_held'] and not after['helper_processes'], after)
    c.check('desktop: nothing created, no pending import', not any(into.iterdir()) and not h.desktop_state()['pending'], h.desktop_state())


@case('R2-unpaired-push', 'Unpaired push gives the exact pairing command (blocker 2)')
def r2_unpaired(h, c):
    project = h.projects / 'unpaired' / 'acme-app'
    if project.parent.exists():
        shutil.rmtree(project.parent)
    project.mkdir(parents=True)
    git = ['git', '-C', str(project), '-c', 'user.name=Fixture', '-c', 'user.email=f@example.invalid']
    h.local(c, git + ['init', '-q'])
    (project / 'README.md').write_text('local only\n')
    h.local(c, git + ['add', '-A'])
    h.local(c, git + ['commit', '-qm', 'local'])
    before = h.peer_state()
    # The guidance uses a dedicated pairing parent so the import cannot collide with this folder's name.
    expected = 'relay pull --workspace %s --into ~/.local/share/relay/relay-repo --name acme-app --vm %s --dry-run' % (wsid(WS_GIT), ALIAS)
    for extra in (['--dry-run'], []):
        r = h.relay(c, 'push', '--workspace', wsid(WS_GIT), '--project', project, '--json', *extra)
        label = 'push %s' % ('dry run' if extra else 'apply')
        c.check('%s: typed UNPAIRED (code) with exit 1' % label, r.rc == 1 and r.get('code') == 'UNPAIRED', r.json or r.text()[-400:])
        c.check('%s: next_command is the pairing dry run with ID, name and VM filled in' % label, r.get('next_command') == expected, r.get('next_command'))
    c.check('no transfer started on the peer', h.peer_state()['exports'] == before['exports'], None)
    c.check('no receipt or pairing forged locally', h.pairing(project) is None, None)
    # Run the printed "safe next step" exactly as a user would (the shell expands ~ to HOME).
    pair_parent = h.home / '.local' / 'share' / 'relay' / 'relay-repo'
    if pair_parent.exists():
        shutil.rmtree(pair_parent)
    argv = [a.replace('~', str(h.home), 1) if a.startswith('~/') else a for a in shlex.split(expected)[1:]] + ['--json']
    r = h.relay(c, *argv)
    c.check('the printed safe next step runs as-is on a desktop without the pairing parent', r.rc == 0 and not r.get('blockers'), r.json)
    pair_parent.mkdir(parents=True, mode=0o700)
    r = h.relay(c, *argv)
    c.check('after creating the pairing parent, the safe next step is a clean dry run (no blockers)', r.rc == 0 and r.get('blockers') == [], r.get('blockers'))
    shutil.rmtree(pair_parent)


@case('R5-commit-approval', 'Commit approval: next_command, COMMIT_APPROVAL_REQUIRED, stale-plan diagnostic after a HEAD change (blocker 5)')
def r5_commit_approval(h, c):
    dest = Path(h.state['git_dest'])
    ws = wsid(WS_GIT)
    git = ['git', '-C', str(dest), '-c', 'user.name=Fixture', '-c', 'user.email=f@example.invalid']
    (dest / 'CHANGELOG.md').write_text('approved change\n')
    h.local(c, git + ['add', 'CHANGELOG.md'])
    h.local(c, git + ['commit', '-qm', 'r5: first commit', '--', 'CHANGELOG.md'])
    first = h.git_state_local(str(dest))['head']
    dry = h.relay(c, 'push', '--workspace', ws, '--project', dest, '--dry-run', '--json')
    approval = dry.get('approval') or {}
    c.write('plan-1.json', dry.json)
    c.check('dry run requires the commit and names it', approval.get('commit_required') is True and approval.get('commit') == first
            and approval.get('commit_approved') is False, approval)
    c.check('approval summary names destination VM, workspace and path', approval.get('destination') == {'vm': ALIAS, 'workspace_id': ws, 'path': WS_GIT}, approval.get('destination'))
    nxt = dry.get('next_command') or ''
    c.check('next_command has --commit FULLSHA and --expect PLAN_ID', ('--commit ' + first) in nxt and ('--expect ' + str(dry.get('plan_id'))) in nxt, nxt)
    r = h.relay(c, 'push', '--workspace', ws, '--project', dest, '--json')
    c.check('apply without --commit: COMMIT_APPROVAL_REQUIRED', r.rc != 0 and 'COMMIT_APPROVAL_REQUIRED' in json.dumps(r.json or {}), r.json)
    (dest / 'CHANGELOG.md').write_text('approved change\nsecond\n')
    h.local(c, git + ['commit', '-qam', 'r5: HEAD moved after the dry run'])
    second = h.git_state_local(str(dest))['head']
    r = h.relay(c, 'push', '--workspace', ws, '--project', dest, '--commit', first, '--expect', dry.get('plan_id', ''), '--json')
    msg = json.dumps(r.json or {})
    c.write('stale.json', r.json)
    c.check('reusing the old approval after HEAD moved: STALE_PREVIEW naming HEAD on this computer', r.rc != 0 and 'STALE_PREVIEW' in msg
            and 'HEAD on this computer' in msg, r.json)
    peer_head = h.git_state_peer(WS_GIT)['head']
    c.check('nothing published on the peer by the refused pushes', peer_head not in (first, second), peer_head)
    dry = h.relay(c, 'push', '--workspace', ws, '--project', dest, '--dry-run', '--json')
    nxt = dry.get('next_command') or ''
    c.check('fresh dry run names the new HEAD', ('--commit ' + second) in nxt, nxt)
    argv = shlex.split(nxt)[1:] + ['--json']
    r = h.relay(c, *argv)
    c.check('running next_command exactly as printed succeeds', r.rc == 0, r.json or r.text()[-600:])
    after = h.git_state_peer(WS_GIT)
    c.check('peer HEAD = approved commit, history includes both commits', after['head'] == second and any(x.startswith(first) for x in after['history']), after['head'])
    h.sync_check(c, 'after approved push', WS_GIT, dest, direction='push', local_only=LOCAL_ONLY)


@case('R6-stale-helper', 'Stale (protocol-less) helper refused before capture; upgrade, pull, rollback, refused again (blocker 6)')
def r6_stale_helper(h, c):
    dest = Path(h.state['plain_dest'])
    ws = wsid(WS_PLAIN)
    stale, release = h.state['stale_release'], h.state['release']
    link = PEER_HOME + '/.relay-v0/bin/relay-handoff'
    # The incident's shape: the installed link points at an old release that reports the same version but no protocol.
    h.peer.user_sh('ln -sfn %s/deploy/relay-handoff %s && rm -f %s.previous' % (stale, link, link))
    ident = json.loads(h.peer.user_sh(link + ' _ version').stdout)
    c.write('stale-identity.json', ident)
    c.check('stale helper reports the same helper_version and no protocol', ident.get('helper_version') == '0.1.0-alpha.0' and 'helper_protocol' not in ident, ident)
    h.peer_py("import sys; open(sys.argv[1] + '/pages/r6.html', 'w').write('<p>r6</p>\\n')", WS_PLAIN)
    snap = lambda: {'state': h.peer_state(), 'checkpoints': h.checkpoint_peer(WS_PLAIN)}
    before = snap()
    c.write('before.json', before)
    r = h.relay(c, 'pull', '--workspace', ws, '--into', dest, '--update', '--json')
    c.write('refusal.json', r.json)
    details = r.get('details') or {}
    expected_repair = 'relay setup-host --vm %s --upgrade-helper %s --yes' % (ALIAS, release)
    c.check('pull refused with helper_upgrade_required / stale_helper', r.rc != 0 and 'helper_upgrade_required' in json.dumps(r.json or {}), r.json)
    c.check('refusal names the matching release and the exact repair command', expected_repair in json.dumps(r.json or {}), r.json)
    r2 = h.relay(c, 'push', '--workspace', ws, '--project', dest, '--dry-run', '--json')
    c.check('push dry run refused the same way', r2.rc != 0 and 'helper_upgrade_required' in json.dumps(r2.json or {}), r2.json)
    after = snap()
    c.write('after-refusal.json', after)
    c.check('refused before capture: no export, checkpoint, lock or helper process changed on the peer',
            after['state']['exports'] == before['state']['exports'] and after['checkpoints'] == before['checkpoints']
            and not after['state']['locks_held'] and not after['state']['helper_processes'], {'before': before, 'after': after})
    lst = h.relay(c, 'workspaces', '--json')
    c.check('read-only `relay workspaces` still works with the stale helper', lst.rc == 0 and ws in {w['id'] for w in lst.get('workspaces', [])}, lst.json)
    up = h.relay(c, 'setup-host', '--vm', ALIAS, '--upgrade-helper', release, '--yes', '--json')
    c.write('upgrade.json', up.json)
    c.check('upgrade: UPGRADED from the stale target, selftest ok, integrity verified', up.get('status') == 'UPGRADED'
            and stale in str(up.get('from')) and (up.get('selftest') or {}).get('hash_staged_blob') == 'ok'
            and (up.get('identity') or {}).get('integrity') == 'verified', up.json)
    r = h.relay(c, 'pull', '--workspace', ws, '--into', dest, '--update', '--json')
    c.check('pull succeeds after the upgrade', r.rc == 0, r.json or r.text()[-600:])
    c.check('the r6 page arrived', (dest / 'pages/r6.html').exists(), None)
    rb = h.relay(c, 'setup-host', '--vm', ALIAS, '--rollback-helper', '--yes', '--json')
    c.write('rollback.json', rb.json)
    c.check('rollback: ROLLED_BACK to the stale helper with a warning', rb.get('status') == 'ROLLED_BACK' and stale in str(rb.get('to'))
            and any('older' in w for w in rb.get('warnings') or []), rb.json)
    r = h.relay(c, 'pull', '--workspace', ws, '--into', dest, '--update', '--dry-run', '--json')
    c.check('after rollback, transfers are refused again', r.rc != 0 and 'helper_upgrade_required' in json.dumps(r.json or {}), r.json)
    hist = h.peer.user_sh('cat %s.history' % link).stdout.splitlines()
    c.check('upgrade and rollback recorded in relay-handoff.history', [json.loads(x)['action'] for x in hist][-2:] == ['upgrade', 'rollback'], hist)
    up = h.relay(c, 'setup-host', '--vm', ALIAS, '--upgrade-helper', release, '--yes', '--json')
    c.check('restore: upgrade again to the packed release', up.get('status') == 'UPGRADED', up.json)
    h.sync_check(c, 'after restore', WS_PLAIN, dest, git=False, local_only=('local-only.db',))


@case('X1-interrupt-resume', 'Interrupted import (ssh killed mid-transfer), resume, repeated resume')
def x1_interrupt(h, c):
    into = h.projects / 'x1'
    dest = into / 'recovery-site'
    h.fresh_workspace(c, 'plain', WS_REC, 32, dest=dest)
    into.mkdir(exist_ok=True)
    ws = wsid(WS_REC)
    net = h.net_start()
    r, killed = h.interrupted(c, ['pull', '--workspace', ws, '--into', into, '--include-secrets', '--json'])
    first_net = h.net_delta(net)
    c.write('interrupted.json', {'result': r.json, 'killed': killed})
    c.check('ssh under rsync was killed mid-transfer', bool(killed), killed)
    transfer = r.get('transfer_id')
    c.check('interrupted import fails with a transfer ID and the exact resume command', r.rc != 0 and transfer
            and r.get('resume') == 'relay pull --resume %s --vm %s' % (transfer, ALIAS), r.json)
    c.check('destination not published; pending import recorded', not dest.exists()
            and (h.home / '.relay-v0' / 'imports' / ('%s.pending.json' % transfer)).exists(), h.desktop_state())
    state = h.peer_state()
    c.check('peer: locks free, no helper process after the cut', not state['locks_held'] and not state['helper_processes'], state)
    net = h.net_start()
    resumed = h.relay(c, 'pull', '--resume', transfer or 'x', '--json')
    resume_net = h.net_delta(net)
    c.check('resume (VM taken from the transfer record) succeeds', resumed.rc == 0 and resumed.get('transfer_id') == transfer, resumed.json or resumed.text()[-600:])
    h.sync_check(c, 'after resume', WS_REC, dest, git=False)
    net = h.net_start()
    again = h.relay(c, 'pull', '--resume', transfer or 'x', '--json')
    again_net = h.net_delta(net)
    c.check('repeated resume is idempotent: same receipt, exit 0', again.rc == 0 and again.json == resumed.json, again.json)
    c.check('repeated resume moves no snapshot bytes (< 64 KiB on the wire)', again_net['tx'] + again_net['rx'] < 65536, again_net)
    h.bench_record('first pull, interrupted (plain, 32 MiB, 1.5 MB/s throttle)', 'current', r, first_net, {'killed_after_s': 3.0})
    h.bench_record('resume after interruption (plain, 32 MiB)', 'current', resumed, resume_net)
    h.bench_record('repeated resume (no-op)', 'current', again, again_net)


@case('X2-abort', 'Interrupted import, then --abort-import; nothing published, checkpoint clean, re-import works')
def x2_abort(h, c):
    into = h.projects / 'x2'
    dest = into / 'recovery-site'
    if into.exists():
        shutil.rmtree(into)
    into.mkdir()
    ws = wsid(WS_REC)
    r, killed = h.interrupted(c, ['pull', '--workspace', ws, '--into', into, '--include-secrets', '--json'])
    transfer = r.get('transfer_id')
    c.check('interrupted import recorded a transfer', r.rc != 0 and transfer and killed, r.json)
    ab = h.relay(c, 'pull', '--abort-import', transfer or 'x', '--json')
    c.check('abort: ABORTED', ab.rc == 0 and ab.get('status') == 'ABORTED', ab.json or ab.text()[-400:])
    c.check('nothing published; pending state archived', not dest.exists() and
            not (h.home / '.relay-v0' / 'imports' / ('%s.pending.json' % transfer)).exists(), h.desktop_state())
    staging = ab.get('staging')
    c.note('abort reports staging %s; exists afterwards: %s' % (staging, bool(staging and os.path.exists(staging))))
    again = h.relay(c, 'pull', '--abort-import', transfer or 'x', '--json')
    c.check('repeated abort is idempotent', again.rc == 0 and again.get('status') == 'ABORTED', again.json)
    rs = h.relay(c, 'pull', '--resume', transfer or 'x', '--json')
    c.check('resume after abort is refused', rs.rc != 0, rs.json)
    state = h.peer_state()
    c.check('peer: locks free, no helper process', not state['locks_held'] and not state['helper_processes'], state)
    if staging and os.path.exists(staging):
        shutil.rmtree(staging)
    fresh = h.relay(c, 'pull', '--workspace', ws, '--into', into, '--include-secrets', '--json')
    c.check('a new import into the same destination works after the abort', fresh.rc == 0, fresh.json or fresh.text()[-600:])


@case('X3-push-interrupt', 'Interrupted push (ssh killed during upload), peer unchanged, resume, repeated resume')
def x3_push_interrupt(h, c):
    dest = h.projects / 'x1' / 'recovery-site'
    ws = wsid(WS_REC)
    (dest / 'media/upload.bin').write_bytes(os.urandom(24 * 1024 * 1024))
    (dest / 'index.html').write_text('<h1>desk push</h1>\n')
    before = h.inventory_peer(WS_REC)
    r, killed = h.interrupted(c, ['push', '--workspace', ws, '--project', dest, '--json'], delay=3.0, bwlimit=1500)
    c.write('interrupted.json', {'result': r.json, 'killed': killed})
    c.check('push interrupted mid-upload', r.rc != 0 and killed, r.json or r.text()[-500:])
    c.check('error offers resume', 'resume' in json.dumps(r.json or {}).lower(), r.json)
    after = h.inventory_peer(WS_REC)
    c.check('peer workspace unchanged by the interrupted push', after['files'] == before['files'], None)
    net = h.net_start()
    res = h.relay(c, 'push', '--workspace', ws, '--project', dest, '--resume', '--json')
    h.bench_record('push resume after interruption (plain, 24 MiB)', 'current', res, h.net_delta(net))
    c.check('push --resume succeeds', res.rc == 0 and res.get('status') == 'SUCCESS', res.json or res.text()[-600:])
    h.sync_check(c, 'after push resume', WS_REC, dest, git=False, direction='push')
    again = h.relay(c, 'push', '--workspace', ws, '--project', dest, '--resume', '--json')
    c.check('repeated push --resume does not republish (exit 0 with the same transfer, or a clear nothing-pending error)',
            (again.rc == 0 and again.get('transfer_id') == res.get('transfer_id')) or (again.rc != 0 and 'pending' in json.dumps(again.json or {}).lower()), again.json)
    h.sync_check(c, 'after repeated push resume', WS_REC, dest, git=False, direction='push')


@case('X4-writer-conflict', 'Concurrent peer writer during capture: writer_conflict, nothing partial')
def x4_writer(h, c):
    into = h.projects / 'x4'
    dest = into / 'writer-app'
    h.fresh_workspace(c, 'git', WS_WRITER, 16, dest=dest)
    into.mkdir(exist_ok=True)
    before = h.peer_state()
    fired = {}

    def on_line(line, _process):
        # Fire once the fence is held (capture phase starts after the fence and scan).
        if 'writer' not in fired and line.startswith('RELAY_PROGRESS') and '"phase":"capture"' in line:
            fired['writer'] = h.peer.user_popen('printf "concurrent write\\n" >> %s/README.md; echo wrote' % WS_WRITER)
            c.event('writer_started')
    r = h.relay(c, 'pull', '--workspace', wsid(WS_WRITER), '--into', into, '--include-secrets', '--json', on_stderr=on_line)
    writer = fired.get('writer')
    out = writer.communicate(timeout=120)[0] if writer else ''
    c.write('result.json', {'result': r.json, 'writer_output': out})
    c.check('writer was started while the fence was held', writer is not None, None)
    c.check('capture fails with writer_conflict', r.rc != 0 and r.get('error') == 'writer_conflict', r.json or r.text()[-600:])
    c.check('the writer itself completed (blocked only until the fence released)', 'wrote' in out, out)
    c.check('nothing partial on the desktop: no destination, staging or pending import', not dest.exists()
            and not list(into.glob('.relay-import-*')) and not h.desktop_state()['pending'], h.desktop_state())
    after = h.peer_state()
    c.check('nothing partial on the peer: no new export, no capture temp, locks free, no helper', after['exports'] == before['exports']
            and not after['capture_temps'] and not after['locks_held'] and not after['helper_processes'], {'before': before, 'after': after})
    c.check('no checkpoint created for the failed import', h.checkpoint_peer(WS_WRITER) == [], h.checkpoint_peer(WS_WRITER))


@case('X5-disk-full', 'Peer disk full during capture (24 MiB tmpfs HOME): typed failure, nothing partial, space returned')
def x5_disk_full(h, c):
    small = '/srv/small/home'
    h.peer.root_sh('rm -rf %s && mkdir -p %s && chown relay:relay %s && chmod 700 %s' % (small, small, small, small))
    h.fresh_workspace(c, 'plain', WS_REC + '-big', 40)
    h.register([WS_REC + '-big'], home=small)
    h.peer.session(home=small)
    into = h.projects / 'x5'
    if into.exists():
        shutil.rmtree(into)
    into.mkdir()
    df_before = h.peer.root_sh('df -k /srv/small | tail -1').stdout.split()
    r = h.relay(c, 'pull', '--workspace', wsid(WS_REC + '-big'), '--into', into, '--include-secrets', '--json')
    df_after = h.peer.root_sh('df -k /srv/small | tail -1').stdout.split()
    c.write('result.json', {'result': r.json, 'df_before': df_before, 'df_after': df_after})
    c.check('capture fails (disk full) with a non-zero exit', r.rc != 0, r.json or r.text()[-600:])
    msg = json.dumps(r.json or {})
    c.check('the error is typed: reason disk_full (errno ENOSPC), message names disk space',
            r.get('reason') == 'disk_full' and (r.get('details') or {}).get('errno') == 'ENOSPC' and 'disk space' in msg, r.json)
    c.check('the summary does not offer to resume a transfer this computer never recorded',
            'Resume with' not in (r.get('next') or '') and 'Retry with' in (r.get('next') or ''), r.get('next'))
    state = h.peer_state(home=small)
    c.check('peer: no capture temp or export left, locks free, no helper', not state['capture_temps'] and not state['exports']
            and not state['locks_held'] and not state['helper_processes'], state)
    c.check('peer: tmpfs space returned (used <= 1 MiB after the failure)', int(df_after[2]) <= 1024, df_after)
    c.check('desktop: nothing created, no pending import', not any(into.iterdir()) and not h.desktop_state()['pending'], h.desktop_state())
    h.peer.session()
    h.peer.user_sh('rm -rf %s' % shlex.quote(WS_REC + '-big'))


@case('X6-host-key', 'Changed SSH host key is refused (no transfer, pin untouched), works again after restore')
def x6_host_key(h, c):
    known = h.home / '.ssh' / 'relay_known_hosts'
    pin = known.read_bytes()
    dest = Path(h.state['plain_dest'])
    h.peer.rotate_host_key()
    try:
        r = h.relay(c, 'workspaces', '--json')
        c.check('workspaces refused', r.rc != 0, r.json or r.text()[-400:])
        c.check('workspaces names the cause (host_key_changed) and the out-of-band fix', 'host_key_changed' in (r.get('message') or '')
                and 'out of band' in (r.get('message') or ''), r.json)
        p = h.relay(c, 'pull', '--workspace', wsid(WS_PLAIN), '--into', dest, '--update', '--json')
        c.check('pull refused and names host_key_changed', p.rc != 0 and 'host_key_changed' in (p.get('message') or ''), p.json)
        p = h.relay(c, 'push', '--workspace', wsid(WS_PLAIN), '--project', dest, '--dry-run', '--json')
        c.check('push refused and names host_key_changed', p.rc != 0 and 'host_key_changed' in (p.get('message') or ''), p.json)
        pre = h.relay(c, 'preflight', '--json')
        checks = {x['id']: x for x in (pre.json or {}).get('checks', [])}
        c.check('preflight: ssh.connect fails with host_key_changed', (checks.get('ssh.connect') or {}).get('code') == 'host_key_changed', checks.get('ssh.connect'))
        c.check('the pinned key file was not modified', known.read_bytes() == pin, None)
    finally:
        h.peer.restore_host_key()
    r = h.relay(c, 'workspaces', '--json')
    c.check('after restoring the original key, connections work again', r.rc == 0, r.json)


@case('X7-wrong-workspace', 'Wrong workspace IDs are refused without side effects')
def x7_wrong_ws(h, c):
    dest = Path(h.state['git_dest'])
    pair_before = h.pairing(dest)
    into = h.projects / 'x7'
    into.mkdir(exist_ok=True)
    r = h.relay(c, 'pull', '--workspace', '0123456789abcdef', '--into', into, '--include-secrets', '--json')
    c.check('unknown workspace: workspace_not_found', r.rc != 0 and r.get('error') == 'workspace_not_found', r.json)
    r = h.relay(c, 'pull', '--workspace', 'NOT-A-WORKSPACE', '--into', into, '--json')
    c.check('malformed workspace ID rejected by the parser', r.rc == 2, r.err[-200:])
    r = h.relay(c, 'push', '--workspace', wsid(WS_PLAIN), '--project', dest, '--dry-run', '--json')
    c.check('push of a paired Git folder to another workspace: refused (pairing identity)', r.rc != 0, r.json)
    r = h.relay(c, 'pull', '--workspace', wsid(WS_PLAIN), '--into', dest, '--update', '--dry-run', '--json')
    c.check('pull --update into a folder paired with another workspace: refused', r.rc != 0, r.json)
    c.check('pairing unchanged', h.pairing(dest) == pair_before, None)
    c.check('nothing created', not any(into.iterdir()), None)


DB_WRITER = r'''
import sqlite3, sys, time
c = sqlite3.connect(sys.argv[1]); c.execute('PRAGMA journal_mode=WAL'); c.execute('PRAGMA wal_autocheckpoint=0')
c.execute('CREATE TABLE IF NOT EXISTS t (i INTEGER PRIMARY KEY, v TEXT)')
for i in range(int(sys.argv[2])):
    c.execute('INSERT INTO t (v) VALUES (?)', ('row-%d' % i,)); c.commit()
print('committed', flush=True)
if sys.argv[3] == 'hold':
    time.sleep(600)
'''


@case('D1-sqlite-policy', 'Live SQLite: what the code actually does (open writer refused; quiescent WAL copied raw)')
def d1_sqlite(h, c):
    into = h.projects / 'd1'
    dest = into / 'db-site'
    h.peer.user_sh('rm -rf %s "$HOME/.relay-v0/checkpoints/%s" && mkdir -p %s && echo site > %s/index.html' % (WS_DB, wsid(WS_DB), WS_DB, WS_DB))
    if into.exists():
        shutil.rmtree(into)
    into.mkdir()
    db = WS_DB + '/app.sqlite'
    holder = h.peer.user_popen('python3 -c %s %s 500 hold' % (shlex.quote(DB_WRITER), db))
    assert holder.stdout.readline().strip() == 'committed'
    try:
        r = h.relay(c, 'pull', '--workspace', wsid(WS_DB), '--into', into, '--json')
        c.write('open-writer.json', r.json)
        c.check('a connection holding the DB open for writing makes capture refuse (source_busy), nothing partial',
                r.rc != 0 and r.get('error') == 'source_busy' and not dest.exists(), r.json)
    finally:
        holder.kill()
        h.peer.user_sh("pkill -KILL -f '[a]pp.sqlite 500 hold'", check=False)
        holder.wait()
    # The killed writer left committed frames in the WAL (autocheckpoint off): db, -wal, -shm on disk.
    files = h.peer.user_sh('ls -l %s/' % WS_DB).stdout
    c.write('peer-db-files.txt', files.splitlines())
    c.check('fixture: WAL file with uncheckpointed frames exists', 'app.sqlite-wal' in files, files)
    r = h.relay(c, 'pull', '--workspace', wsid(WS_DB), '--into', into, '--json')
    c.check('with no writer, capture copies the DB files raw and succeeds', r.rc == 0, r.json or r.text()[-600:])
    src = h.inventory_peer(WS_DB)
    dst = h.inventory_local(str(dest)) if dest.exists() else {'files': {}}
    for name in ('app.sqlite', 'app.sqlite-wal', 'app.sqlite-shm'):
        if name in src['files']:
            c.check('%s transferred byte-identical (hash equality only)' % name, dst['files'].get(name, {}).get('sha256') == src['files'][name]['sha256'], None)
    if dest.exists():
        import sqlite3
        conn = sqlite3.connect(dest / 'app.sqlite')
        integrity = conn.execute('PRAGMA integrity_check').fetchone()[0]
        rows = conn.execute('SELECT count(*) FROM t').fetchone()[0]
        conn.close()
        c.check('separately verified: SQLite integrity_check ok and all 500 committed rows visible (WAL replayed on open)',
                integrity == 'ok' and rows == 500, {'integrity': integrity, 'rows': rows})
    c.note('Relay treats *.sqlite, -wal and -shm as ordinary files: sha256 inventory, raw copy, re-hash; no SQLite backup API, '
           'no checkpoint. Consistency comes only from the writer fence (an open writer is refused; a writer that starts during '
           'capture breaks a lease and aborts) and from capturing db+wal at one quiescent point.')


@case('P1-progress', 'RELAY_PROGRESS phases and heartbeat on a large transfer from a slow (CPU-throttled) peer')
def p1_progress(h, c):
    into = h.projects / 'p1'
    dest = into / 'progress-site'
    h.fresh_workspace(c, 'plain', WS_PROGRESS, 160, dest=dest)
    into.mkdir(exist_ok=True)
    throttled = subprocess.run(['podman', 'update', '--cpus', '0.3', h.peer.name], capture_output=True, text=True)
    c.event('cpu_throttle', rc=throttled.returncode, stderr=throttled.stderr[-300:])
    if throttled.returncode:
        c.note('podman update --cpus unavailable (%s); relying on the large file alone' % throttled.stderr.strip()[-200:])
    try:
        r = h.relay(c, 'pull', '--workspace', wsid(WS_PROGRESS), '--into', into, '--include-secrets', '--json', timeout=1800)
    finally:
        # Rootless podman 5.8 accepts `--cpus 0` (and --cpu-quota=-1) with exit 0 but leaves cpu.max unchanged;
        # a quota of every host CPU lifts the limit. Verified below, so later cases are never silently throttled.
        reset = subprocess.run(['podman', 'update', '--cpus', str(os.cpu_count()), h.peer.name], capture_output=True, text=True)
        c.event('cpu_throttle_removed', rc=reset.returncode, stderr=reset.stderr[-300:], cpu_max=h.peer.cpu_max())
    quota, period = h.peer.cpu_max()
    c.check('CPU throttle really removed after the case (cpu.max quota covers every host CPU)',
            quota == 'max' or int(quota) >= os.cpu_count() * int(period), (quota, period))
    c.write('progress-records.json', r.progress)
    c.check('transfer succeeds', r.rc == 0, r.json or r.text()[-600:])
    phases = [p['phase'] for p in r.progress if p.get('event') == 'phase']
    c.check('helper phases seen in order: fence, scan, capture, verify, stage', all(x in phases for x in ('fence', 'scan', 'capture', 'verify', 'stage')), phases)
    beats = [p for p in r.progress if p.get('event') == 'heartbeat']
    c.check('at least one heartbeat during a long step', len(beats) >= 1, len(beats))
    ids = {p.get('transfer_id') for p in r.progress if p.get('transfer_id')}
    c.check('records carry the transfer ID of the result', ids == {r.get('transfer_id')}, ids)
    allowed = {'v', 'event', 'phase', 'done', 'total', 'bytes', 'total_bytes', 'elapsed', 'transfer_id'}
    c.check('records carry only schema keys (no paths, contents or secrets)', all(set(p) <= allowed for p in r.progress)
            and SECRET_MARKER not in r.err and 'node_modules' not in r.err, None)
    c.check('stdout is a single JSON result (progress only on stderr)', r.json is not None and 'RELAY_PROGRESS' not in r.out, None)
    h.bench_record('first pull with progress (plain, 160 MiB, peer at 0.3 CPU)', 'current', r, None)


@case('B1-benchmarks', 'Benchmarks: current vs baseline CLI (d917532) on the same peer workspace')
def b1_bench(h, c):
    base_home_peer = PEER_HOME + '/baseline-home'
    h.fresh_workspace(c, 'git', WS_BENCH, 48, dest=h.projects / 'b1-current' / 'bench-app')
    ws = wsid(WS_BENCH)
    h.peer.user_sh('rm -rf %s && mkdir -p %s' % (base_home_peer, base_home_peer))
    h.register([WS_BENCH], home=base_home_peer)
    # Current CLI, packed helper (installed release).
    into = h.projects / 'b1-current'
    if into.exists():
        shutil.rmtree(into)
    into.mkdir()
    net = h.net_start()
    r = h.relay(c, 'pull', '--workspace', ws, '--into', into, '--include-secrets', '--json')
    h.bench_record('B1 first pull (git, 24k excluded, 48 MiB)', 'current', r, h.net_delta(net))
    c.check('current: first pull at soft 1024 succeeds', r.rc == 0, r.json or r.text()[-400:])
    dest = into / 'bench-app'
    net = h.net_start()
    r = h.relay(c, 'pull', '--workspace', ws, '--into', dest, '--update', '--json')
    h.bench_record('B1 repeat pull, nothing changed', 'current', r, h.net_delta(net))
    h.peer_py("import sys; open(sys.argv[1] + '/src/pkg/mod_01.py', 'w').write('VALUE = 1001\\n')", WS_BENCH)
    net = h.net_start()
    r = h.relay(c, 'pull', '--workspace', ws, '--into', dest, '--update', '--json')
    h.bench_record('B1 repeat pull, 1 file changed', 'current', r, h.net_delta(net))
    c.check('current: incremental pull succeeds', r.rc == 0, r.json or r.text()[-400:])
    # Baseline CLI from the d917532 worktree; it has no installed helper on the peer (separate HOME), so it runs
    # its own embedded helper, as a pre-M1 desktop would on an unmanaged VM.
    base_home = h.desk / 'home-baseline'
    if base_home.exists():
        shutil.rmtree(base_home)
    shutil.copytree(h.home / '.ssh', base_home / '.ssh')
    binto = h.projects / 'b1-baseline'
    if binto.exists():
        shutil.rmtree(binto)
    binto.mkdir()
    h.peer.session(home=base_home_peer)
    net = h.net_start()
    r = h.relay(c, 'pull', '--workspace', ws, '--into', binto, '--vm', ALIAS, '--include-secrets', '--json', home=base_home, cli=h.state['base_cli'])
    h.bench_record('B1 first pull (git, 24k excluded, 48 MiB)', 'baseline soft 1024', r, h.net_delta(net))
    c.write('baseline-soft1024.json', r.json)
    c.check('baseline at soft 1024: generic writer_unverified (the incident error, no reason field)', r.rc != 0 and r.get('error') == 'writer_unverified'
            and 'reason' not in (r.json or {}), r.json)
    h.peer.session(soft=65536, home=base_home_peer)
    net = h.net_start()
    r = h.relay(c, 'pull', '--workspace', ws, '--into', binto, '--vm', ALIAS, '--include-secrets', '--json', home=base_home, cli=h.state['base_cli'])
    h.bench_record('B1 first pull (git, 24k excluded, 48 MiB)', 'baseline soft 65536', r, h.net_delta(net))
    c.check('baseline with the soft limit raised by the operator (the incident workaround) succeeds', r.rc == 0, r.json or r.text()[-400:])
    bdest = binto / 'bench-app'
    net = h.net_start()
    r = h.relay(c, 'pull', '--workspace', ws, '--into', bdest, '--update', '--vm', ALIAS, '--json', home=base_home, cli=h.state['base_cli'])
    h.bench_record('B1 repeat pull, nothing changed', 'baseline soft 65536', r, h.net_delta(net))
    h.peer_py("import sys; open(sys.argv[1] + '/src/pkg/mod_02.py', 'w').write('VALUE = 1002\\n')", WS_BENCH)
    net = h.net_start()
    r = h.relay(c, 'pull', '--workspace', ws, '--into', bdest, '--update', '--vm', ALIAS, '--json', home=base_home, cli=h.state['base_cli'])
    h.bench_record('B1 repeat pull, 1 file changed', 'baseline soft 65536', r, h.net_delta(net))
    c.check('baseline incremental pull succeeds', r.rc == 0, r.json or r.text()[-400:])
    h.peer.session()
    c.write('bench.json', [b for b in h.bench if b['label'].startswith('B1')])


@case('O1-optin-suites', 'Existing opt-in suites (test_vm_git_handoff, test_vm_plain_push) against the peer')
def o1_optin(h, c):
    home = h.desk / 'home-optin'
    if home.exists():
        shutil.rmtree(home)
    shutil.copytree(h.home / '.ssh', home / '.ssh')
    wt = Path(h.args.worktree_head)
    env = {'HOME': str(home), 'PATH': os.environ['PATH'], 'LANG': 'C.UTF-8', 'TERM': 'dumb', 'TMPDIR': str(h.scratch / 'tmp'),
           'RELAY_DISPOSABLE_TEST_VM': ALIAS, 'RELAY_PROGRESS': 'off', 'PYTHONDONTWRITEBYTECODE': '1'}
    results = {}
    for module in ('relay_lib.test_vm_plain_push', 'relay_lib.test_vm_git_handoff'):
        r = h.local(c, [sys.executable, '-m', 'unittest', '-v', module], cwd=str(wt), check=False, env=env, timeout=1800)
        results[module] = {'rc': r.rc, 'tail': r.err[-3000:]}
        c.check('%s passes against the peer (checkout %s)' % (module, h.state['head_sha'][:7]), r.rc == 0 and 'skipped' not in r.err.lower(),
                r.err[-1500:])
    c.write('test-output.json', results)
    if any(r['rc'] for r in results.values()):
        c.note('Root cause (pre-existing, test-side): the suites prefix `env HOME=... RELAY_WORKSPACE_ROOTS=...` to the remote '
               'command, but import_workspace.remote_command has emitted a shell compound (`if test -x "$HOME/.relay-v0/bin/'
               'relay-handoff"; then ...; fi`) since f4281b7 (2026-11-27); `env` cannot run `if`, so bash exits 2 on the first '
               'remote call. See O2 for the same suites with only that wrapper line fixed.')


def patch_optin_suites(worktree):
    """Scratch copies of the opt-in suites with one change: the ssh wrapper runs the remote command through sh -c."""
    rl = Path(worktree) / 'relay_lib'
    git = (rl / 'test_vm_git_handoff.py').read_text()
    replacements = [
        ("command = prefix + ' ' + (command[0] if len(command) == 1 else shlex.join(command))",
         "inner = command[0] if len(command) == 1 else shlex.join(command)\n"
         "command = prefix + ' /bin/sh -c ' + shlex.quote(inner)  # M1.2 patch: env cannot run a shell compound"),
        # The compound command ends in '; fi', so the original endswith never matched and the ack was never dropped.
        ("command.endswith(' git_ack_push')", "(' git_ack_push' in inner)"),
        ('from relay_lib.test_vm_plain_push import RELAY, VM', 'from relay_lib.test_vm_plain_push_m12patched import RELAY, VM'),
        # The suites predate the non-interactive secrets gate; --include-secrets is the documented opt-in
        # (the CLI strips it where it does not apply).
        ("invocation = [str(RELAY), command, '--vm', VM, '--workspace', workspace, '--json', *options]",
         "invocation = [str(RELAY), command, '--vm', VM, '--workspace', workspace, '--json', *options, "
         "*(['--include-secrets'] if command in ('pull', 'push') else [])]  # M1.2 patch"),
    ]
    for old, new in replacements:
        if old not in git:
            return None
        git = git.replace(old, new, 1)
    plain = (rl / 'test_vm_plain_push.py').read_text()
    old = "+ ' '+ (args[0] if len(args)==1 else ' '.join(shlex.quote(x) for x in args))\\n\""
    if old not in plain:
        return None
    plain = plain.replace(old, "+ ' /bin/sh -c '+ shlex.quote(args[0] if len(args)==1 else ' '.join(shlex.quote(x) for x in args))\\n\"", 1)
    old = "r = subprocess.run([str(RELAY), *args], env=env, capture_output=True, text=True, timeout=120)"
    if old not in plain:
        return None
    plain = plain.replace(old, "r = subprocess.run([str(RELAY), *args, *(['--include-secrets'] if args[0] in ('pull', 'push') else [])], "
                               "env=env, capture_output=True, text=True, timeout=120)  # M1.2 patch", 1)
    (rl / 'test_vm_git_handoff_m12patched.py').write_text(git)
    (rl / 'test_vm_plain_push_m12patched.py').write_text(plain)
    return ['relay_lib.test_vm_plain_push_m12patched', 'relay_lib.test_vm_git_handoff_m12patched']


@case('O2-optin-suites-patched', 'The same opt-in suites with only their ssh wrapper fixed (sh -c), against the peer')
def o2_optin_patched(h, c):
    home = h.desk / 'home-optin'
    if home.exists():
        shutil.rmtree(home)
    shutil.copytree(h.home / '.ssh', home / '.ssh')
    wt = Path(h.args.worktree_head)
    modules = patch_optin_suites(wt)
    if modules is None:
        c.blocked('the suites changed; the wrapper patch no longer applies')
        return
    c.note('Scratch copies in the packed worktree; three plumbing changes only: the remote command wrapper (`env VARS /bin/sh -c CMD`), --include-secrets on pull/push, and the RELAY_DROP_ACK match. '
           'Assertions are untouched. They run the worktree CLI (./relay), as the suites always do, not the packed tarball.')
    env = {'HOME': str(home), 'PATH': os.environ['PATH'], 'LANG': 'C.UTF-8', 'TERM': 'dumb', 'TMPDIR': str(h.scratch / 'tmp'),
           'RELAY_DISPOSABLE_TEST_VM': ALIAS, 'RELAY_PROGRESS': 'off', 'PYTHONDONTWRITEBYTECODE': '1'}
    results = {}
    for module in modules:
        r = h.local(c, [sys.executable, '-m', 'unittest', '-v', module], cwd=str(wt), check=False, env=env, timeout=1800)
        results[module] = {'rc': r.rc, 'tail': r.err[-4000:]}
        c.check('%s passes against the peer' % module, r.rc == 0 and 'skipped' not in r.err.lower(), r.err[-1500:])
    c.write('test-output.json', results)
    if results.get('relay_lib.test_vm_plain_push_m12patched', {}).get('rc'):
        c.note('test_vm_plain_push asserts a plaintext recovery directory (reads <recovery>/file), but VM recovery copies are '
               'now age-encrypted artifacts (remote_recovery_path ends in .age): a stale assertion about intended behaviour, '
               'not patched here.')


@case('X8-no-stale-state', 'After everything: no stale locks, no stray helper processes, unrelated processes alive')
def x8_sweep(h, c):
    sentinels = getattr(h, 'sentinels', None)
    if sentinels:
        c.check('desktop sentinel process still alive', sentinels['desktop'].poll() is None, None)
        alive = h.peer.root_sh('kill -0 %d && echo alive' % sentinels['peer_pid'], check=False).stdout.strip()
        c.check('peer sentinel process still alive', alive == 'alive', alive)
    state = h.peer_state()
    c.write('peer-state.json', state)
    c.check('peer: every export/handoff lock is free', not state['locks_held'], state['locks_held'])
    c.check('peer: no helper processes left', not state['helper_processes'], state['helper_processes'])
    c.check('peer: no capture temp directories left', not state['capture_temps'], state['capture_temps'])
    ds = h.desktop_state()
    c.write('desktop-state.json', ds)
    c.check('desktop: import/pairing locks free', not ds['locks_held'], ds['locks_held'])
    c.check('desktop: no pending imports, pulls or pushes', not ds['pending'], ds['pending'])
    strays = subprocess.run(['pgrep', '-af', str(h.home / '.ssh' / 'config')], capture_output=True, text=True).stdout.strip()
    c.check('desktop: no ssh processes left from the harness', not strays, strays)


def main(argv=None):
    parser = argparse.ArgumentParser(description='M1.2 handoff acceptance matrix (disposable SSH peer)')
    default_scratch = os.environ.get('RELAY_M12_SCRATCH') or os.path.join(tempfile.gettempdir(), 'relay-m12')
    parser.add_argument('--scratch', default=default_scratch)
    parser.add_argument('--evidence', default=str(REPO / '.relay-sprint-artifacts' / ('run-' + time.strftime('%Y%m%d')) / 'M1.2'))
    parser.add_argument('--worktree-head', help='checkout of the ref to pack (default: <scratch>/wt-head)')
    parser.add_argument('--worktree-base', help='checkout of the baseline CLI (default: <scratch>/wt-base)')
    parser.add_argument('--peer-name', default='relay-m12-peer')
    parser.add_argument('--cases', help='comma-separated case IDs (default: all)')
    parser.add_argument('--skip-setup', action='store_true', help='reuse the packed CLI, peer and desktop from a previous run')
    parser.add_argument('--keep-peer', action='store_true')
    parser.add_argument('--list', action='store_true')
    args = parser.parse_args(argv)
    if args.list:
        for key, (title, _) in CASES.items():
            print('%-24s %s' % (key, title))
        return 0
    args.worktree_head = args.worktree_head or os.path.join(args.scratch, 'wt-head')
    args.worktree_base = args.worktree_base or os.path.join(args.scratch, 'wt-base')
    h = Harness(args)
    selected = [c.strip() for c in args.cases.split(',')] if args.cases else list(CASES)
    unknown = [c for c in selected if c not in CASES]
    if unknown:
        parser.error('unknown cases: %s' % unknown)
    try:
        if not (args.skip_setup and h.state.get('setup_done')):
            h.setup()
        h.register(ALL_WS)  # idempotent: every run sees every case workspace
        h.start_sentinels()
        for key in selected:
            title, function = CASES[key]
            print('== %s: %s' % (key, title), flush=True)
            c = Case(h, key, title)
            try:
                function(h, c)
            except Exception as exc:
                import traceback
                c.check('case ran to completion', False, traceback.format_exc()[-2000:])
            finally:
                h.peer.session()  # reset per-session knobs after every case
                h.results.append(c.finish())
                print('   -> %s' % h.results[-1]['status'], flush=True)
    finally:
        h.stop_sentinels()
        summary_path = h.evidence / 'summary.json'
        previous = json.loads(summary_path.read_text()) if summary_path.exists() else {'cases': {}, 'bench': []}
        for result in h.results:
            previous['cases'][result['case']] = {'status': result['status'], 'title': result['title'],
                                                 'failed': [c['check'] for c in result['checks'] if not c['ok']],
                                                 'blocked_reason': result['blocked_reason']}
        bench_labels = {b['label'] + '|' + b['cli'] for b in h.bench}
        previous['bench'] = [b for b in previous.get('bench', []) if b['label'] + '|' + b['cli'] not in bench_labels] + h.bench
        previous.update(environment=LABEL, updated=now(), head=h.state.get('head_sha'), baseline=h.state.get('base_sha'),
                        archive_sha256=h.state.get('archive_sha256'), peer=h.state.get('peer'))
        summary_path.write_text(json.dumps(previous, indent=2, sort_keys=True) + '\n')
        if not args.keep_peer and not args.cases:
            h.peer.down()
    return 0 if all(r['status'] != 'FAIL' for r in h.results) else 1


if __name__ == '__main__':
    sys.exit(main())
