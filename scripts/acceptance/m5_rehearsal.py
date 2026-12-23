#!/usr/bin/env python3
"""M5 external-user dress rehearsal: local rehearsal (disposable peer + local controller).

This is NOT a live guest. Live Firecracker/Tailscale provisioning needs owner credentials. This builds
the closest honest stand-in on one host and runs the tester journey end to end with recorded evidence:

* VM side: this host user, with every piece of Relay VM state (controller session store, handoff locks,
  checkpoints, workspace registry, helper link) in a scratch HOME (``vm/home``). The real PWA controller
  (``scripts/acceptance/m5_controller.mjs`` -> ``pwa/server.mjs`` of a clean clone of the commit under
  test) runs in a transient systemd user unit with ``Delegate=yes`` (real cgroup task scopes) and
  ``HOME=vm/home``. The SSH helper runs through a user-mode ``/usr/sbin/sshd`` on a loopback port with its
  own host key and ``authorized_keys``; a ForceCommand wrapper sets ``HOME=vm/home`` before running the
  original command. Controller and helper therefore share one VM user state, including the session
  guards. The Claude provider's child processes keep the owner's real HOME, so the owner's normal Claude
  Code installation and login are used; credential files are never read, copied or moved and
  CLAUDE_CONFIG_DIR is never set. Codex uses ``CODEX_HOME=<owner home>/.codex`` (its default location).
* Desktop side: a fresh scratch HOME with the packed CLI (``npm pack`` of the clean clone, installed into a
  scratch prefix outside the checkout) and its own ssh config / pinned known_hosts written by the real
  ``relay setup-host``. An ``ssh`` shim adds ``-F $HOME/.ssh/config`` (OpenSSH reads the passwd home).
* Tester phone: headless Chromium at 390x844 with mobile emulation, video and trace on
  (``scripts/acceptance/m5_browser.mjs``).

Usage:
  python3 scripts/acceptance/m5_rehearsal.py [--scratch DIR] [--evidence DIR] [--ref HEAD]
      [--keep-scratch] [--no-codex]

Never touches the production VM, the live PWA service, ~/.ssh/config, ~/.bashrc, ~/.relay-v0 or
~/.config/relay. Teardown stops only the unit and PIDs this run started.
"""
import argparse
import base64
import datetime
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import shlex
import shutil
import signal
import socket
import subprocess
import sys
import tarfile
import threading
import time
import urllib.error
import urllib.request

HERE = Path(__file__).resolve().parent
REPO = HERE.parent.parent
sys.path.insert(0, str(HERE))
import fixtures  # noqa: E402

LABEL = 'local rehearsal (disposable peer + local controller)'
ALIAS = 'relay-m5-guest'
WS_NAME = 'm5-acme'
WS_DISPLAY = 'm5 acme'  # pwa/lib/workspaces.mjs displayName() turns - and _ into spaces
DEPS = 1500
SECRET_MARKER = 'dummy-synthetic-value'
BASELINE_STALE = 'd917532'
OWNER_HOME = Path(os.path.expanduser('~')).resolve()
COOKIE = '__Host-relay_test'

PROMPT_1 = ('In this workspace, use the Write tool to overwrite the file m5/target.txt so that its entire content is the single line '
            '`status: claude-1` followed by a newline. Do not read, create or change any other file and do not run commands. '
            'When finished, reply with just: done')
PROMPT_2 = ('Same file again: use the Write tool to overwrite m5/target.txt so that its entire content is the single line '
            '`status: claude-2` followed by a newline. Change nothing else and do not run commands. Reply with just: done')
PROMPT_STOP = ('Without using any tools and without changing any file, reply with a numbered list from 1 to 600, one line per number, '
               'each line formatted exactly as `N: lighthouse`.')
PROMPT_CODEX = ('Create or overwrite the file m5/codex.txt so that its entire content is the single line `codex: ok` followed by a '
                'newline. Do not change any other file. Reply with just: done')


def wsid(path):
    return hashlib.sha256(os.fsencode(str(path))).hexdigest()[:16]


def now():
    return datetime.datetime.now(datetime.timezone.utc).isoformat(timespec='milliseconds')


def sha256(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def free_port():
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


# ---------------------------------------------------------------- redaction
class Redactor:
    """Session ids -> first 8 chars; access keys -> placeholder. Applied to everything written."""

    def __init__(self):
        self.ids, self.keys = set(), set()
        self.uuid = re.compile(r'[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}')

    def learn(self, value):
        if isinstance(value, dict):
            for key, item in value.items():
                if key in ('id', 'providerSessionId', 'threadId', 'sessionId', 'turnId', 'requestKey') and isinstance(item, str) and self.uuid.fullmatch(item):
                    self.ids.add(item)  # Relay session ids and provider conversation ids are UUIDs
                else:
                    self.learn(item)
        elif isinstance(value, list):
            for item in value:
                self.learn(item)

    def text(self, text):
        if not isinstance(text, str):
            return text
        for key in self.keys:
            text = text.replace(key, '<access-key>')
        for ident in self.ids:
            if ident in text:
                text = text.replace(ident, ident[:8] + '…')
        return text

    def data(self, value):
        return json.loads(self.text(json.dumps(value, default=str)))


RED = Redactor()

TRACE_PATTERNS = [
    (re.compile(rb'm5-(?:tester|rotated)-[A-Za-z0-9_-]{20,}'), b'<access-key>'),
    (re.compile(rb'__Host-relay_test=[A-Za-z0-9_-]{43}'), b'__Host-relay_test=<redacted>'),
    (re.compile(rb'("name":\s*"__Host-relay_test",\s*"value":\s*")[A-Za-z0-9_-]{43}'), rb'\1<redacted>'),
    (re.compile(rb'([0-9a-f]{8})-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'), rb'\1-redacted'),
]


def sanitize_trace(path):
    """Rewrite a Playwright trace.zip without access keys, session cookies or full UUIDs (session ids)."""
    import zipfile
    path = Path(path)
    if not path.is_file():
        return None
    temporary = path.with_suffix('.sanitizing')
    replaced = 0
    with zipfile.ZipFile(path) as source, zipfile.ZipFile(temporary, 'w', zipfile.ZIP_DEFLATED) as target:
        for info in source.infolist():
            data = source.read(info.filename)
            for key in RED.keys:
                replaced += data.count(key.encode())
                data = data.replace(key.encode(), b'<access-key>')
            for pattern, replacement in TRACE_PATTERNS:
                data, count = pattern.subn(replacement, data)
                replaced += count
            target.writestr(info, data)
    os.replace(temporary, path)
    return replaced


class Result:
    def __init__(self, argv, rc, out, err, wall):
        self.argv, self.rc, self.out, self.err, self.wall = argv, rc, out or '', err or '', wall
        self.json = None
        text = self.out.strip()
        for candidate in (text, *reversed(text.splitlines())):
            try:
                value = json.loads(candidate)
            except ValueError:
                continue
            if isinstance(value, dict):
                self.json = value
                break
        self.progress = []
        for line in self.err.splitlines():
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
        return self.out + self.err


class Case:
    def __init__(self, harness, case_id, title):
        self.h, self.id, self.title = harness, case_id, title
        self.dir = harness.evidence / case_id
        if self.dir.exists():
            shutil.rmtree(self.dir)
        self.dir.mkdir(parents=True)
        self.checks, self.notes, self.blocked, self.manual = [], [], [], []
        self.started = time.monotonic()
        self.started_at = now()
        self.timings = {}
        self.event('case_start', title=title, environment=LABEL)
        print('\n== %s: %s' % (case_id, title), flush=True)

    def event(self, kind, **data):
        record = {'t': now(), 'elapsed': round(time.monotonic() - self.started, 3), 'event': kind, **data}
        with (self.dir / 'timeline.jsonl').open('a') as f:
            f.write(RED.text(json.dumps(record, sort_keys=True, default=str)) + '\n')

    def log(self, result, env_extra=None):
        def clip(text, limit=8000):
            return text if len(text) <= limit else text[:limit] + '\n...[%d more bytes]' % (len(text) - limit)
        with (self.dir / 'commands.log').open('a') as f:
            f.write(RED.text('[%s] $ %s%s\n' % (now(), ' '.join(shlex.quote(str(a)) for a in result.argv),
                                                ('  # env ' + ' '.join('%s=%s' % kv for kv in sorted(env_extra.items()))) if env_extra else '')))
            f.write(RED.text('exit=%s wall=%.3fs\n--- stdout\n%s\n--- stderr\n%s\n\n' % (result.rc, result.wall, clip(result.out), clip(result.err))))
        self.event('command', argv=[str(a) for a in result.argv][:14], rc=result.rc, wall=round(result.wall, 3), error=result.get('error'))

    def check(self, name, ok, detail=None):
        ok = bool(ok)
        detail = RED.data(detail) if detail is not None else None
        self.checks.append({'check': name, 'ok': ok, 'detail': detail, 't': now()})
        self.event('check', check=name, ok=ok, detail=detail)
        print('    [%s] %s%s' % ('ok' if ok else 'FAIL', name, '' if ok or detail is None else ' :: ' + str(detail)[:500]), flush=True)
        return ok

    def note(self, text):
        self.notes.append(RED.text(text))
        self.event('note', text=text)

    def block(self, what, reason):
        self.blocked.append({'what': what, 'reason': RED.text(reason)})
        self.event('blocked', what=what, reason=reason)
        print('    [BLOCKED] %s :: %s' % (what, reason), flush=True)

    def step(self, actor, what):
        """A manual step a real person performs (tester or operator)."""
        self.manual.append({'actor': actor, 'what': what, 't': now()})
        self.event('manual_step', actor=actor, what=what)

    def time(self, label, seconds):
        self.timings[label] = round(seconds, 2)
        self.event('timing', label=label, seconds=round(seconds, 2))

    def write(self, name, data):
        (self.dir / name).write_text(RED.text(json.dumps(data, indent=2, sort_keys=True, default=str)) + '\n')

    def finish(self):
        failed = [c for c in self.checks if not c['ok']]
        if failed:
            status = 'FAIL'
        elif self.blocked and not self.checks:
            status = 'BLOCKED'
        elif self.blocked:
            status = 'PASS_WITH_BLOCKED'
        else:
            status = 'PASS' if self.checks else 'FAIL'
        result = {'case': self.id, 'title': self.title, 'status': status, 'environment': LABEL, 'started_at': self.started_at,
                  'duration_s': round(time.monotonic() - self.started, 2), 'timings_s': self.timings,
                  'manual_steps': {'tester': sum(1 for m in self.manual if m['actor'] == 'tester'),
                                   'operator': sum(1 for m in self.manual if m['actor'] == 'operator'), 'list': self.manual},
                  'blocked': self.blocked, 'checks_total': len(self.checks), 'checks_failed': len(failed),
                  'checks': self.checks, 'notes': self.notes}
        self.write('test-results.json', result)
        self.event('case_end', status=status)
        print('== %s: %s (%d checks, %d failed, %d blocked, %.1fs)' % (self.id, status, len(self.checks), len(failed), len(self.blocked),
                                                                      result['duration_s']), flush=True)
        return result


# ---------------------------------------------------------------- browser RPC
class Browser:
    def __init__(self, harness):
        self.h = harness
        env = {k: v for k, v in os.environ.items() if not k.startswith(('CLAUDE', 'ANTHROPIC'))}
        self.proc = subprocess.Popen(['node', '--no-warnings', str(HERE / 'm5_browser.mjs')], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                     stderr=open(harness.scratch / 'browser-driver.stderr', 'a'), text=True, env=env, cwd=str(harness.scratch))
        harness.pids['browser-driver'] = self.proc.pid
        self.seq = 0

    def __call__(self, case, op, quiet=False, **args):
        self.seq += 1
        shown = {k: ('<access-key>' if k == 'key' else v) for k, v in args.items()}
        start = time.monotonic()
        self.proc.stdin.write(json.dumps({'id': self.seq, 'op': op, 'args': args}) + '\n')
        self.proc.stdin.flush()
        line = self.proc.stdout.readline()
        if not line:
            raise RuntimeError('browser driver exited')
        reply = json.loads(line)
        RED.learn(reply.get('result'))
        if op == 'closeContext' and reply.get('ok'):
            reply['result']['trace_redactions'] = sanitize_trace(reply['result']['trace'])
            reply['result']['sizes']['trace'] = Path(reply['result']['trace']).stat().st_size
        if case is not None and not quiet:
            case.event('browser', op=op, args=shown, ok=reply.get('ok'), wall=round(time.monotonic() - start, 3),
                       result=reply.get('result') if op not in ('api',) else {'status': (reply.get('result') or {}).get('status')},
                       error=reply.get('error'))
        if not reply.get('ok'):
            raise BrowserError(op, reply.get('error'), reply.get('screenshot'))
        return reply['result']

    def close(self):
        try:
            self.proc.stdin.write(json.dumps({'id': 0, 'op': 'quit', 'args': {}}) + '\n')
            self.proc.stdin.flush()
            self.proc.wait(timeout=20)
        except Exception:
            self.proc.kill()
            self.proc.wait()


class BrowserError(RuntimeError):
    def __init__(self, op, error, screenshot):
        super().__init__('%s: %s' % (op, error))
        self.op, self.error, self.screenshot = op, error, screenshot


# ---------------------------------------------------------------- harness
class Rehearsal:
    def __init__(self, args):
        self.args = args
        stamp = datetime.datetime.now().strftime('%Y%m%d-%H%M%S')
        self.run_id = stamp
        default_scratch = Path(os.environ.get('TMPDIR', '/tmp')) / ('relay-m5-' + stamp)
        self.scratch = Path(args.scratch or default_scratch).resolve()
        self.evidence = Path(args.evidence).resolve()
        self.evidence.mkdir(parents=True, exist_ok=True)
        self.src = self.scratch / 'src'
        self.vm = self.scratch / 'vm'
        self.vm_home = self.vm / 'home'
        self.vm_bin = self.vm / 'bin'
        self.projects = self.vm_home / 'projects'
        self.ws_path = self.projects / WS_NAME
        self.ws = wsid(self.ws_path)
        self.sshd_dir = self.vm / 'sshd'
        self.ctl_dir = self.vm / 'controller'
        self.desk = self.scratch / 'desktop'
        self.desk_home = self.desk / 'home'
        self.desk_bin = self.desk / 'bin'
        self.pair_parent = self.desk_home / '.local/share/relay/relay-repo'
        self.dest = self.pair_parent / WS_NAME
        self.identity = self.desk_home / '.ssh' / 'relay_m5_tester_ed25519'
        self.pids, self.units, self.results, self.state = {}, [], [], {}
        self.access_key = None
        self.ctl_port = None
        self.unit = None
        self.browser = None
        self.unit_seq = 0

    # ------------------------------------------------------------ process helpers
    def run(self, case, argv, env=None, cwd=None, timeout=600, input=None, log_env=None, check=False):
        start = time.monotonic()
        try:
            done = subprocess.run([str(a) for a in argv], env=env, cwd=str(cwd) if cwd else None, capture_output=True, text=True,
                                  timeout=timeout, input=input, stdin=None if input is not None else subprocess.DEVNULL)
            result = Result(argv, done.returncode, done.stdout, done.stderr, time.monotonic() - start)
        except subprocess.TimeoutExpired as exc:
            result = Result(argv, 'timeout', exc.stdout if isinstance(exc.stdout, str) else '', exc.stderr if isinstance(exc.stderr, str) else '',
                            time.monotonic() - start)
        if case is not None:
            case.log(result, log_env)
        if check and result.rc != 0:
            raise RuntimeError('command failed: %s\n%s' % (argv, result.text()[-2000:]))
        return result

    def desk_env(self, extra=None):
        env = {'HOME': str(self.desk_home), 'PATH': '%s:%s:/usr/local/bin:/usr/bin:/bin' % (self.desk_bin, self.state['prefix_bin']),
               'XDG_CONFIG_HOME': str(self.desk_home / '.config'), 'LANG': 'C.UTF-8', 'TERM': 'dumb',
               'TMPDIR': str(self.scratch / 'tmp'), 'USER': os.environ.get('USER', 'user'), 'RELAY_PROGRESS': 'json'}
        env.update(extra or {})
        return env

    def vm_env(self):
        return {'HOME': str(self.vm_home), 'PATH': '%s:/usr/local/bin:/usr/bin:/bin' % self.vm_bin, 'LANG': 'C.UTF-8',
                'USER': os.environ.get('USER', 'user'), 'TMPDIR': str(self.scratch / 'tmp')}

    def relay(self, case, *args, timeout=900, extra_env=None):
        return self.run(case, [self.state['cli'], *args], env=self.desk_env(extra_env), cwd=self.scratch / 'tmp', timeout=timeout,
                        log_env=extra_env)

    def relay_pty(self, case, *args, answer='yes', timeout=900):
        """Run the CLI with a terminal on stdin and type `answer` at the consent prompt (stdout/stderr captured)."""
        argv = [self.state['cli'], *args]
        master, slave = os.openpty()
        start = time.monotonic()
        proc = subprocess.Popen(argv, env=self.desk_env(), cwd=str(self.scratch / 'tmp'), stdin=slave, stdout=subprocess.PIPE,
                                stderr=subprocess.PIPE)
        os.close(slave)
        out, err, answered = [], [], {'at': None, 'prompt': None}

        def pump_err():
            buffer = b''
            while True:
                chunk = os.read(proc.stderr.fileno(), 4096)
                if not chunk:
                    break
                buffer += chunk
                err.append(chunk)
                if answered['at'] is None and b'Type "yes"' in buffer:
                    answered['at'] = round(time.monotonic() - start, 3)
                    answered['prompt'] = buffer.decode(errors='replace')[-3000:]
                    os.write(master, (answer + '\n').encode())

        def pump_out():
            for chunk in iter(lambda: proc.stdout.read(4096), b''):
                out.append(chunk)
        threads = [threading.Thread(target=pump_err, daemon=True), threading.Thread(target=pump_out, daemon=True)]
        for t in threads:
            t.start()
        try:
            proc.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()
        for t in threads:
            t.join(timeout=10)
        os.close(master)
        result = Result(argv, proc.returncode, b''.join(out).decode(errors='replace'), b''.join(err).decode(errors='replace'),
                        time.monotonic() - start)
        case.log(result, {'stdin': 'pty (typed %r at the consent prompt)' % answer})
        return result, answered

    def http(self, method, path, body=None, headers=None, cookie=None):
        """Plain HTTP probe of the controller (no browser): returns (status, json-or-text, headers)."""
        data = json.dumps(body).encode() if body is not None else None
        request = urllib.request.Request('http://127.0.0.1:%d%s' % (self.ctl_port, path), data=data, method=method)
        request.add_header('Accept', 'application/json')
        if data is not None:
            request.add_header('Content-Type', 'application/json')
        for key, value in (headers or {}).items():
            request.add_header(key, value)
        if cookie:
            request.add_header('Cookie', '%s=%s' % (COOKIE, cookie))

        class NoRedirect(urllib.request.HTTPRedirectHandler):
            def redirect_request(self, *a, **k):
                return None
        opener = urllib.request.build_opener(NoRedirect)
        try:
            with opener.open(request, timeout=20) as response:
                raw, status, hdrs = response.read(), response.status, dict(response.headers)
        except urllib.error.HTTPError as exc:
            raw, status, hdrs = exc.read(), exc.code, dict(exc.headers)
        try:
            payload = json.loads(raw)
        except ValueError:
            payload = raw.decode(errors='replace')[:300]
        return status, payload, hdrs

    def py(self, code, *args):
        return subprocess.run([sys.executable, '-I', '-c', code, *map(str, args)], capture_output=True, text=True, check=True).stdout

    def inventory(self, root):
        return json.loads(self.py(fixtures.INVENTORY, root))

    def git_state(self, root):
        return json.loads(self.py(fixtures.GIT_STATE, root))

    # ------------------------------------------------------------ inventories of the host
    def host_inventory(self):
        ports = subprocess.run(['ss', '-ltnH'], capture_output=True, text=True).stdout.splitlines()
        listening = sorted({line.split()[3] for line in ports if len(line.split()) > 3})
        podman = subprocess.run(['podman', 'ps', '-a', '--format', '{{.Names}}'], capture_output=True, text=True)
        units = subprocess.run(['systemctl', '--user', 'list-units', '--all', '--plain', '--no-legend', 'relay-m5*'], capture_output=True, text=True).stdout
        mine = []
        marker = str(self.scratch).encode()
        ancestors, pid, ancestor_cmds = set(), os.getpid(), set()
        while pid > 1:
            ancestors.add(pid)
            try:
                ancestor_cmds.add(Path('/proc', str(pid), 'cmdline').read_bytes())
            except OSError:
                pass
            try:
                pid = int(Path('/proc', str(pid), 'stat').read_text().rsplit(')', 1)[1].split()[1])
            except (OSError, ValueError, IndexError):
                break
        for pid in os.listdir('/proc'):
            if not pid.isdigit() or int(pid) in ancestors:
                continue
            try:
                cmd = Path('/proc', pid, 'cmdline').read_bytes()
            except OSError:
                continue
            if marker in cmd and cmd not in ancestor_cmds:  # forked copies of the invoking shell are not ours
                mine.append({'pid': int(pid), 'cmd': cmd.replace(b'\0', b' ').decode(errors='replace')[:160]})
        names = sorted(podman.stdout.split()) if podman.returncode == 0 else None
        # Other projects' container names are not recorded: only their count and a digest of the sorted list.
        containers = None if names is None else {'count': len(names), 'sha256': hashlib.sha256('\n'.join(names).encode()).hexdigest()[:16],
                                                  'relay_m5': [n for n in names if 'relay-m5' in n]}
        return {'t': now(), 'listening_count': len(listening), 'listening': [a for a in listening if a.startswith(('127.0.0.1:', '[::1]:'))],
                'podman_containers': containers,
                'relay_m5_units': [line.split()[0] for line in units.splitlines() if line.strip()],
                'processes_with_scratch_path': mine, 'scratch_exists': self.scratch.exists()}

    # ------------------------------------------------------------ controller
    def write_access_key(self, key):
        record = subprocess.run(['node', str(self.src / 'tools/hash-access-key.mjs')], input=key, capture_output=True, text=True, check=True).stdout
        target = self.ctl_dir / 'access-key.record'
        temporary = self.ctl_dir / 'access-key.record.tmp'
        fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, 'w') as f:
            f.write(record if record.endswith('\n') else record + '\n')
        os.replace(temporary, target)
        RED.keys.add(key)
        return target

    def controller_env(self, path=None):
        env = {'HOME': str(self.vm_home), 'PATH': path or os.environ['PATH'], 'LANG': 'C.UTF-8',
               'RELAY_M5_SOURCE': str(self.src), 'RELAY_M5_OWNER_HOME': str(OWNER_HOME),
               'RELAY_AUTH_MODE': 'access-key', 'RELAY_ACCESS_KEY_FILE': str(self.ctl_dir / 'access-key.record'),
               'RELAY_TEST_PARTITION_FILE': str(self.ctl_dir / 'partition.json'), 'RELAY_PWA_HOST': '127.0.0.1',
               'RELAY_PWA_PORT': str(self.ctl_port), 'RELAY_PROJECT_ROOTS': str(self.projects),
               'CODEX_HOME': str(OWNER_HOME / '.codex'), 'RELAY_CLAUDE_MAX_TURNS': '8'}
        for name in ('XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS'):
            if os.environ.get(name):
                env[name] = os.environ[name]
        return env

    def start_controller(self, case, path=None, label='controller'):
        self.unit_seq += 1
        self.unit = 'relay-m5-ctl-%s-%d' % (self.run_id, self.unit_seq)
        log = self.ctl_dir / ('%s-%d.log' % (label, self.unit_seq))
        argv = ['systemd-run', '--user', '--unit=' + self.unit, '--collect', '-p', 'Delegate=yes', '-p', 'KillMode=control-group',
                '-p', 'StandardOutput=append:%s' % log, '-p', 'StandardError=append:%s' % log, '--working-directory=%s' % self.src]
        env = self.controller_env(path)
        for key, value in sorted(env.items()):
            argv += ['--setenv=%s=%s' % (key, value)]
        argv += [shutil.which('node'), '--no-warnings', str(HERE / 'm5_controller.mjs')]
        start = time.monotonic()
        result = self.run(case, argv, log_env={'note': 'controller env includes HOME=vm/home, RELAY_AUTH_MODE=access-key, CODEX_HOME=<owner>/.codex'})
        self.units.append(self.unit)
        ready = None
        for _ in range(150):
            text = log.read_text(errors='replace') if log.exists() else ''
            if 'relay_m5_controller_ready' in text:
                ready = json.loads([line for line in text.splitlines() if 'relay_m5_controller_ready' in line][-1])
                break
            if 'startup failed' in text or 'refused to start' in text:
                break
            time.sleep(0.2)
        pid = subprocess.run(['systemctl', '--user', 'show', '-p', 'MainPID', '--value', self.unit], capture_output=True, text=True).stdout.strip()
        case.event('controller_started', unit=self.unit, pid=pid, port=self.ctl_port, ready=bool(ready), wall=round(time.monotonic() - start, 2))
        self.pids['controller'] = int(pid) if pid.isdigit() else None
        return result.rc == 0 and ready is not None, log

    def stop_controller(self, case):
        if not self.unit:
            return
        start = time.monotonic()
        self.run(case, ['systemctl', '--user', 'stop', self.unit], timeout=60)
        case.event('controller_stopped', unit=self.unit, wall=round(time.monotonic() - start, 2))
        self.unit = None

    def controller_cgroup(self):
        if not self.unit:
            return None
        group = subprocess.run(['systemctl', '--user', 'show', '-p', 'ControlGroup', '--value', self.unit], capture_output=True, text=True).stdout.strip()
        return Path('/sys/fs/cgroup' + group) if group else None

    def task_scopes(self):
        group = self.controller_cgroup()
        return sorted(p.name for p in group.iterdir() if p.is_dir() and p.name.startswith('relay-task-')) if group and group.exists() else []

    # ------------------------------------------------------------ VM-side state
    def vm_state(self):
        base = self.vm_home / '.relay-v0'

        def ls(*parts):
            try:
                return sorted(os.listdir(base.joinpath(*parts)))
            except OSError:
                return []
        import fcntl
        held = []
        for directory in (base / 'exports', base / 'controller' / 'handoff-locks'):
            for name in ls(*directory.relative_to(base).parts):
                if not name.endswith('.lock'):
                    continue
                fd = os.open(directory / name, os.O_RDONLY)
                try:
                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    fcntl.flock(fd, fcntl.LOCK_UN)
                except BlockingIOError:
                    held.append(name)
                finally:
                    os.close(fd)
        checkpoints = []
        for f in sorted((base / 'checkpoints' / self.ws).glob('*.json')) if (base / 'checkpoints' / self.ws).is_dir() else []:
            d = json.loads(f.read_text())
            cp, pend = d.get('checkpoint') or {}, d.get('pending') or {}
            checkpoints.append({'endpoint': f.stem, 'checkpoint': cp.get('transfer_id'), 'generation': cp.get('generation'), 'pending': pend.get('transfer_id')})
        return {'locks_held': held, 'capture_temps': [n for n in ls('exports') if n.startswith('.capture-')], 'checkpoints': checkpoints}

    def pairing(self):
        path = self.desk_home / '.relay-v0' / 'pairings' / (hashlib.sha256(os.fsencode(str(self.dest))).hexdigest() + '.json')
        return json.loads(path.read_text()) if path.exists() else None

    def sync_check(self, c, label, direction='pull', local_only=()):
        vm_inv, desk_inv = self.inventory(self.ws_path), self.inventory(self.dest)
        source, target = (vm_inv, desk_inv) if direction == 'pull' else (desk_inv, vm_inv)
        report = fixtures.compare(source, target, include_secrets=True, dest_only_allowed=set(local_only))
        slug = re.sub(r'[^a-z0-9]+', '-', label.lower()).strip('-')
        c.write('compare-%s.json' % slug, {'report': report, 'vm': vm_inv, 'desktop': desk_inv})
        c.check('%s: VM and desktop inventories equal (no omission, bytes/sizes/modes equal, no excluded or secret leak)' % label, report['ok'],
                {k: v for k, v in report.items() if v and k not in ('ok', 'expected_files', 'dest_files')})
        src_git, dst_git = self.git_state(self.ws_path), self.git_state(self.dest)
        if direction != 'pull':
            src_git, dst_git = dst_git, src_git
        keys = ('head', 'branch', 'index', 'staged_raw', 'staged_patch_sha256', 'unstaged_raw', 'unstaged_patch_sha256', 'untracked')
        diff = {k: {'vm': src_git[k], 'desktop': dst_git[k]} for k in keys if src_git[k] != dst_git[k]}
        c.check('%s: Git HEAD, index, staged/unstaged raw diffs and patches, untracked list equal' % label, not diff, diff or None)
        pair = self.pairing()
        points = self.vm_state()['checkpoints']
        mine = [p for p in points if pair and p['checkpoint'] == pair.get('checkpoint_id')]
        c.check('%s: desktop pairing and VM checkpoint agree, acknowledged, nothing pending' % label,
                pair is not None and len(mine) == 1 and mine[0]['pending'] is None and pair.get('acknowledgment') == 'acknowledged',
                {'pairing': pair and {k: pair.get(k) for k in ('checkpoint_id', 'generation', 'acknowledgment')}, 'vm': points})
        return vm_inv, desk_inv, pair

    # ------------------------------------------------------------ session helpers (through the tester's browser cookie)
    def sessions(self, case):
        reply = self.browser(case, 'api', url='/api/workspaces/%s/sessions' % self.ws, quiet=True)
        RED.learn(reply.get('json'))
        return (reply.get('json') or {}).get('sessions', []) if reply['status'] == 200 else None

    def wait_new_session(self, case, known, timeout=30):
        end = time.monotonic() + timeout
        while time.monotonic() < end:
            for s in self.sessions(case) or []:
                if s['id'] not in known:
                    return s
            time.sleep(0.3)
        return None

    def wait_terminal(self, case, sid, timeout=240):
        end = time.monotonic() + timeout
        while time.monotonic() < end:
            for s in self.sessions(case) or []:
                if s['id'] == sid and s['state'] in ('COMPLETED', 'FAILED', 'INTERRUPTED', 'UNCERTAIN'):
                    return s
            time.sleep(0.5)
        return None

    def events(self, case, sid):
        return self.browser(case, 'sessionEvents', workspaceId=self.ws, sessionId=sid)

    def probe_start(self, provider, model=None, text='Reply with: probe'):
        body = {'text': text, 'idempotencyKey': 'm5-guard-' + secrets.token_hex(8), 'createdAt': int(time.time() * 1000),
                'provider': provider, 'threadId': None}
        if model:
            body['model'] = model
        return body

    # ------------------------------------------------------------ pack
    def pack(self, case):
        out = self.scratch / 'pack'
        stage = out / 'stage'
        package = json.loads((self.src / 'package.json').read_text())
        for name in ['package.json', 'README.md'] + [n for n in package['files'] if n != 'release-manifest.json']:
            (stage / name).parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(self.src / name, stage / name)
        self.run(case, [sys.executable, stage / 'relay_lib/helper_release.py', 'manifest', '--root', stage, '--source', self.src,
                        '--out', stage / 'release-manifest.json'], check=True)
        packed = self.run(case, ['npm', 'pack', stage, '--offline', '--ignore-scripts', '--cache', out / 'cache', '--pack-destination', out, '--json'], check=True)
        archive = out / json.loads(packed.out)[0]['filename']
        allowed = {'package/package.json', 'package/README.md'} | {'package/' + p for p in package['files']}
        with tarfile.open(archive) as tar:
            names = set(tar.getnames())
        case.check('npm pack tarball holds exactly the package.json files list', names == allowed, sorted(names ^ allowed))
        prefix = out / 'prefix'
        self.run(case, ['npm', 'install', '--global', '--offline', '--ignore-scripts', '--cache', out / 'cache', '--prefix', prefix, archive], check=True)
        cli = prefix / 'bin' / 'relay'
        return {'archive': str(archive), 'archive_sha256': sha256(archive), 'prefix_bin': str(prefix / 'bin'), 'cli': str(cli),
                'package_root': str(Path(os.path.realpath(cli)).parent), 'version': package['version']}


# ================================================================== steps
def step0_setup(h):
    c = Case(h, 'M5-S0-setup', 'Clean clone, packed CLI, VM side (user-mode sshd, helper release), desktop HOME')
    try:
        h.before = h.host_inventory()
        c.write('before.json', h.before)
        if h.scratch.exists():
            raise RuntimeError('scratch %s already exists; pass a fresh --scratch' % h.scratch)
        for d in (h.scratch / 'tmp', h.vm_bin, h.projects, h.sshd_dir, h.ctl_dir, h.desk_bin, h.desk_home / '.ssh'):
            d.mkdir(parents=True, exist_ok=True)
        os.chmod(h.sshd_dir, 0o700)
        os.chmod(h.desk_home / '.ssh', 0o700)
        os.chmod(h.ctl_dir, 0o700)
        sha = subprocess.run(['git', '-C', str(REPO), 'rev-parse', h.args.ref], capture_output=True, text=True, check=True).stdout.strip()
        # A clean clone of the commit under test: never run from a working tree other agents are editing.
        h.run(c, ['git', 'clone', '-q', '--no-hardlinks', '--no-checkout', REPO, h.src], check=True)
        h.run(c, ['git', '-C', h.src, 'checkout', '-q', '--detach', sha], check=True)
        dirty = h.run(c, ['git', '-C', h.src, 'status', '--porcelain']).out.strip()
        c.check('source is a clean clone of %s' % sha[:12], not dirty, dirty[:300])
        h.state.update(h.pack(c), sha=sha)
        identity = json.loads(subprocess.run([str(Path(h.state['package_root']) / 'deploy/relay-handoff'), '_', 'version'],
                                             capture_output=True, text=True, check=True).stdout)
        c.write('packed-helper-identity.json', identity)
        c.check('packed helper: protocol >= 2, integrity verified, git_sha = commit under test',
                identity.get('helper_protocol', 0) >= 2 and identity['release']['integrity'] == 'verified' and identity['release']['git_sha'] == sha,
                identity.get('release'))
        # Tool links: VM and desktop PATHs are explicit (no ~/.local/bin, so no owner launchers leak in).
        for tool in ('age', 'age-keygen'):
            where = shutil.which(tool)
            for d in (h.vm_bin, h.desk_bin):
                os.symlink(where, d / tool)
        shim = h.desk_bin / 'ssh'
        shim.write_text('#!/bin/sh\n# Use the scratch HOME\'s SSH config, never the passwd home\'s.\nexec /usr/bin/ssh -F "$HOME/.ssh/config" "$@"\n')
        shim.chmod(0o755)
        # Keys: the tester's SSH key (desktop) and the VM host key (operator side).
        h.run(c, ['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-C', 'relay-m5-tester', '-f', h.identity], check=True)
        h.run(c, ['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-C', 'relay-m5-host', '-f', h.sshd_dir / 'host_key'], check=True)
        fp = h.run(c, ['ssh-keygen', '-lf', h.sshd_dir / 'host_key.pub'], check=True).out.split()[1]
        h.state['fingerprint'] = fp
        shutil.copy2(str(h.identity) + '.pub', h.sshd_dir / 'authorized_keys')
        os.chmod(h.sshd_dir / 'authorized_keys', 0o600)
        force = h.sshd_dir / 'force.sh'
        force.write_text('#!/bin/sh\n# M5 VM side: every SSH session runs with the shared VM-side Relay HOME.\n'
                         'export HOME=%s\nexport PATH=%s:/usr/local/bin:/usr/bin:/bin\ncd "$HOME" || exit 1\n'
                         'printf "%%s session pid=%%s cmd_len=%%s\\n" "$(date -Is)" "$$" "${#SSH_ORIGINAL_COMMAND}" >> %s\n'
                         'exec /bin/bash -c "$SSH_ORIGINAL_COMMAND"\n' % (shlex.quote(str(h.vm_home)), shlex.quote(str(h.vm_bin)),
                                                                        shlex.quote(str(h.sshd_dir / 'sessions.log'))))
        force.chmod(0o700)
        h.sshd_port = free_port()
        (h.sshd_dir / 'sshd_config').write_text('\n'.join([
            'Port %d' % h.sshd_port, 'ListenAddress 127.0.0.1', 'HostKey %s' % (h.sshd_dir / 'host_key'),
            'PidFile %s' % (h.sshd_dir / 'sshd.pid'), 'AuthorizedKeysFile %s' % (h.sshd_dir / 'authorized_keys'),
            'StrictModes no', 'UsePAM no', 'PasswordAuthentication no', 'KbdInteractiveAuthentication no', 'PubkeyAuthentication yes',
            'AllowUsers %s' % os.environ.get('USER'), 'ForceCommand %s' % force, 'PermitTTY no', 'AllowTcpForwarding no',
            'X11Forwarding no', 'AllowAgentForwarding no', 'PermitUserEnvironment no', 'LogLevel VERBOSE', '']))
        h.run(c, ['/usr/sbin/sshd', '-t', '-f', h.sshd_dir / 'sshd_config'], check=True)
        h.run(c, ['/usr/sbin/sshd', '-f', h.sshd_dir / 'sshd_config', '-E', h.sshd_dir / 'sshd.log'], check=True)
        for _ in range(50):
            if (h.sshd_dir / 'sshd.pid').exists():
                break
            time.sleep(0.1)
        h.pids['sshd'] = int((h.sshd_dir / 'sshd.pid').read_text().strip())
        c.check('user-mode sshd listening on 127.0.0.1:%d (pid %d) with its own host key %s' % (h.sshd_port, h.pids['sshd'], fp),
                h.pids['sshd'] > 0, None)
        # Helper release on the VM side (owned by this user, not group/world-writable, as helper_release requires).
        release = h.vm / 'releases' / h.state['sha']
        shutil.copytree(h.state['package_root'], release, symlinks=True)
        subprocess.run(['chmod', '-R', 'go-w', str(release.parent)], check=True)
        h.state['release'] = str(release)
        c.step('operator', 'provision the guest (stand-in here: user-mode sshd, host key, tester authorized_keys, release dir)')
        c.note('Environment label: %s. VM side = this host user with HOME=%s for the controller and the SSH helper.' % (LABEL, h.vm_home))
        h.state['setup_done'] = True
    except Exception as exc:
        c.check('setup completed', False, repr(exc))
    h.results.append(c.finish())


def step1_operator(h):
    c = Case(h, 'M5-1-operator', 'Operator: helper install, access key for a disposable tester, controller start, unauthorized requests refused')
    try:
        t0 = time.monotonic()
        # Helper link on the VM side, installed with the release's own tool (the same tool `relay setup-host --upgrade-helper` runs over SSH).
        r = h.run(c, [sys.executable, Path(h.state['release']) / 'relay_lib/helper_release.py', 'upgrade', h.state['release'], '--json'],
                  env=h.vm_env(), cwd=h.vm_home)
        c.step('operator', 'install the release helper on the guest (helper_release.py upgrade)')
        c.check('operator installs the packed release as the VM helper', r.get('status') in ('UPGRADED', 'INSTALLED'), r.json or r.text()[-800:])
        # Disposable tester identity: a random access key, its scrypt record (mode 0600) and a partition file bound to /etc/machine-id.
        h.access_key = 'm5-tester-' + secrets.token_urlsafe(24)
        record = h.write_access_key(h.access_key)
        c.step('operator', 'generate the tester access key and record (tools/hash-access-key.mjs)')
        salt = secrets.token_hex(16)
        machine_id = Path('/etc/machine-id').read_text()
        partition = h.ctl_dir / 'partition.json'
        partition.write_text(json.dumps({'partition_id': hashlib.sha256((machine_id.strip() + salt).encode()).hexdigest(), 'salt': salt}))
        os.chmod(partition, 0o644)
        c.check('key record is mode 0600 and holds no plaintext', (record.stat().st_mode & 0o777) == 0o600 and h.access_key not in record.read_text(), None)
        h.ctl_port = free_port()
        ok, log = h.start_controller(c)
        c.step('operator', 'start the controller in access-key mode')
        c.step('operator', 'send the tester the PWA URL, the access key (separate message) and the SSH host fingerprint out of band')
        c.time('operator: helper install + key + controller start', time.monotonic() - t0)
        c.check('controller started in access-key mode (real pwa/server.mjs, delegated cgroup unit %s)' % h.unit, ok, log.read_text(errors='replace')[-800:])
        startup = [json.loads(l) for l in log.read_text().splitlines() if '"relay_auth"' in l]
        c.check('controller logged the access-key startup event (no key material)', any(e.get('outcome') == 'startup' for e in startup), startup[:2])
        c.check('controller cgroup is delegated and writable (task scopes possible)', os.access(h.controller_cgroup(), os.W_OK), str(h.controller_cgroup()))
        # Unauthorized requests.
        s, body, _ = h.http('GET', '/api/workspaces')
        c.check('no cookie: GET /api/workspaces -> 401', s == 401, [s, body])
        s, _, hdr = h.http('GET', '/')
        c.check('no cookie: GET / -> 302 to /login', s == 302 and hdr.get('Location') == '/login', [s, hdr.get('Location')])
        s, body, _ = h.http('POST', '/api/auth/login', {'key': 'm5-wrong-key-' + secrets.token_hex(8)})
        c.check('wrong key: POST /api/auth/login -> 401', s == 401, [s, body])
        s, body, _ = h.http('GET', '/api/workspaces', cookie=secrets.token_urlsafe(32))
        c.check('forged session cookie -> 401', s == 401, [s, body])
        s, body, _ = h.http('POST', '/api/auth/login', {'key': h.access_key}, headers={'Origin': 'http://evil.example'})
        c.check('cross-origin login with the RIGHT key -> 403 (mutation guard runs before auth)', s == 403, [s, body])
        s, body, _ = h.http('POST', '/api/workspaces/%s/sessions' % h.ws, {'text': 'x'}, headers={'Origin': 'http://evil.example', 'Sec-Fetch-Site': 'cross-site'})
        c.check('cross-origin session start -> 403', s == 403, [s, body])
        s, body, _ = h.http('GET', '/api/providers')
        c.check('no cookie: GET /api/providers -> 401', s == 401, [s, body])
        logtext = log.read_text(errors='replace')
        c.check('controller log contains no access key', h.access_key not in logtext, None)
    except Exception as exc:
        c.check('operator step completed', False, repr(exc))
    h.results.append(c.finish())


def step2_onboarding(h):
    c = Case(h, 'M5-2-tester-onboarding', 'Tester: phone login, empty state, agent availability, add workspace, desktop pairing + preflight')
    h.onboarding_case = c
    b = h.browser
    try:
        b(c, 'setBase', url='http://127.0.0.1:%d' % h.ctl_port)
        b(c, 'newContext', label='onboarding', dir=str(c.dir / 'browser'))
        t0 = time.monotonic()
        rejected = b(c, 'loginRejected', key='m5-not-the-key')
        c.check('phone: a wrong access key is rejected on the login page', 'not accepted' in rejected['error'], rejected)
        login = b(c, 'login', key=h.access_key)
        c.step('tester', 'open the PWA URL and enter the access key')
        c.check('phone: login sets an HttpOnly, Secure, SameSite=Strict __Host- cookie unreadable by scripts',
                login['cookie'] and login['cookie']['httpOnly'] and login['cookie']['secure'] and login['cookie']['sameSite'] == 'Strict'
                and not login['readableByScript'], login)
        c.time('tester: open URL -> signed in', time.monotonic() - t0)
        empty = b(c, 'expectEmpty')
        c.check('phone: empty state "Welcome to Relay" / no workspaces registered', 'No workspaces are registered' in empty['text'], empty)
        providers = b(c, 'api', url='/api/providers')
        plist = {p['id']: p for p in (providers.get('json') or {}).get('providers', [])}
        claude, codex = plist.get('claude', {}), plist.get('codex', {})
        c.write('providers.json', {k: {'installed': v.get('installed'), 'version': v.get('version'), 'compatible': v.get('compatible'),
                                       'auth': v.get('auth'), 'models': [m['id'] for m in (v.get('capabilities') or {}).get('models', [])]}
                                   for k, v in plist.items()})
        c.check('/api/providers: real Claude Code installed, compatible and signed in',
                claude.get('installed') and claude.get('compatible') and (claude.get('auth') or {}).get('state') == 'signed_in',
                {k: claude.get(k) for k in ('installed', 'version', 'compatible', 'auth')})
        c.note('Codex real status: installed=%s version=%s auth=%s models=%d' % (codex.get('installed'), codex.get('version'),
               (codex.get('auth') or {}).get('state'), len((codex.get('capabilities') or {}).get('models', []))))
        h.codex_status = codex
        c.check('/api/providers: Codex status reported (installed + auth state)', codex.get('installed') is not None and (codex.get('auth') or {}).get('state'),
                {k: codex.get(k) for k in ('installed', 'version', 'auth')})
        ui = b(c, 'settingsProviders')
        c.step('tester', 'open Settings and check agent availability')
        c.check('phone: Settings shows Claude Code as ready (not "Not installed"/"Sign in")', re.search(r'Ready', ui['claude']) and 'Not installed' not in ui['claude'], ui['claude'][:300])
        # The tester's project on the guest. There is no supported way to create a managed-guest workspace from a desktop-only
        # repository (`relay push --project` is legacy and refused on a managed controller; see step 3), so it is placed on the VM
        # side out of band, like an operator-seeded repo.
        t1 = time.monotonic()
        built = h.py(fixtures.BUILD, 'git', h.ws_path, DEPS, 2)
        target = h.ws_path / 'm5' / 'target.txt'
        target.parent.mkdir()
        target.write_text('status: initial\n')
        subprocess.run(['git', '-C', str(h.ws_path), 'add', 'm5/target.txt'], check=True)
        c.step('tester', 'place the project on the guest (out of band: no supported desktop-first path)')
        c.event('workspace_built', path=str(h.ws_path), workspace_id=h.ws, build=json.loads(built), seconds=round(time.monotonic() - t1, 2))
        b(c, 'addWorkspace', name=WS_NAME, display=WS_DISPLAY)
        c.step('tester', 'Add workspace -> pick the folder -> Open')
        reg = json.loads((h.vm_home / '.relay-v0/controller/workspaces.json').read_text())
        c.check('PWA "Add workspace" registered the folder in the shared VM registry', str(h.ws_path) in reg.get('roots', []), reg)
        # Desktop pairing: refused fingerprint first, then the operator's fingerprint.
        t2 = time.monotonic()
        bad = 'SHA256:' + base64.b64encode(os.urandom(32)).decode().rstrip('=')
        r = h.relay(c, 'setup-host', '--vm', ALIAS, '--host', '127.0.0.1', '--port', str(h.sshd_port), '--user', os.environ['USER'],
                    '--identity', str(h.identity), '--fingerprint', bad, '--yes')
        c.check('setup-host with a wrong fingerprint refuses and writes nothing', r.rc != 0 and not (h.desk_home / '.ssh/config').exists(), r.text()[-500:])
        r = h.relay(c, 'setup-host', '--vm', ALIAS, '--host', '127.0.0.1', '--port', str(h.sshd_port), '--user', os.environ['USER'],
                    '--identity', str(h.identity), '--fingerprint', h.state['fingerprint'], '--yes')
        c.step('tester', 'relay setup-host with the operator fingerprint')
        config = (h.desk_home / '.ssh/config').read_text() if (h.desk_home / '.ssh/config').exists() else ''
        c.check('setup-host pins the operator fingerprint and writes the alias (StrictHostKeyChecking yes)',
                r.rc == 0 and 'Verified' in r.out and 'StrictHostKeyChecking yes' in config, r.text()[-600:])
        r = h.relay(c, 'preflight', '--vm', ALIAS, '--json')
        c.step('tester', 'relay preflight')
        c.write('preflight.json', r.json)
        checks = {x.get('id'): x.get('status') for x in (r.json or {}).get('checks', [])}
        c.check('preflight: ssh.connect, ssh.pinned, remote.helper, remote.helper_version, workspaces.registered pass',
                all(checks.get(k) == 'pass' for k in ('ssh.connect', 'ssh.pinned', 'remote.helper_version', 'workspaces.registered')), checks)
        st = h.relay(c, 'setup-host', '--vm', ALIAS, '--helper-status', '--json')
        c.write('helper-status.json', st.json)
        ident = (st.get('identity') or {})
        h.state['release_id'] = ident.get('git_sha')
        c.check('helper release ID = commit under test, integrity verified (%s)' % (ident.get('git_sha') or '?')[:12],
                ident.get('git_sha') == h.state['sha'] and ident.get('integrity') == 'verified', ident)
        r = h.relay(c, 'workspaces', '--json')
        c.check('relay workspaces lists the PWA-registered workspace %s' % h.ws, h.ws in {w.get('id') for w in r.get('workspaces', [])}, r.json)
        c.time('tester: desktop pairing (setup-host + preflight)', time.monotonic() - t2)
    except BrowserError as exc:
        c.check('onboarding browser step %s' % exc.op, False, {'error': exc.error, 'screenshot': exc.screenshot})
    except Exception as exc:
        c.check('onboarding step completed', False, repr(exc))
    h.results.append(c.finish())


def step3_import(h):
    c = Case(h, 'M5-3-first-import', 'First import into a paired desktop copy: preview, typed consent, exact transfer, release ID')
    try:
        src_inv, src_git = h.inventory(h.ws_path), h.git_state(h.ws_path)
        c.write('before.json', {'inventory': src_inv, 'git': src_git})
        c.check('fixture: excluded node_modules tree, ignored assets, .env dummies, staged/unstaged/untracked changes',
                src_inv['builtin_excluded'].get('node_modules', {}).get('files', 0) >= DEPS
                and sum(p.startswith('assets/generated/') for p in src_inv['files']) == 60
                and '.env' in src_inv['files'] and src_git['staged_files'] and src_git['unstaged_files'] and src_git['untracked'],
                {'staged': src_git['staged_files'][:6], 'unstaged': src_git['unstaged_files'][:6], 'untracked': src_git['untracked'][:6]})
        # Gap probe: a desktop-only repository cannot be sent to a managed guest as a new workspace.
        desk_repo = h.desk / 'desk-only-repo'
        desk_repo.mkdir(parents=True)
        subprocess.run(['git', '-C', str(desk_repo), 'init', '-q'], check=True)
        (desk_repo / 'a.txt').write_text('a\n')
        subprocess.run(['git', '-C', str(desk_repo), '-c', 'user.name=m5', '-c', 'user.email=m5@example.invalid', 'commit', '-qam', 'x', '--allow-empty'], check=True)
        r = h.relay(c, 'push', '--project', str(desk_repo), '--vm', ALIAS)
        c.check('gap recorded: `relay push --project` (desktop-first) is refused on a managed guest',
                r.rc != 0 and re.search(r'legacy --project handoff (is unavailable with a managed controller|requires an unmanaged VM)', r.text()), r.text()[-400:])
        c.note('Onboarding gap: a tester whose code exists only on the desktop has no supported first-upload path to a managed guest '
               '(legacy push --project is refused; github.com is not on the guest egress allowlist).')
        h.pair_parent.mkdir(parents=True, exist_ok=True)
        os.chmod(h.pair_parent, 0o700)
        c.step('tester', 'install -d -m 700 the pairing parent (docs/relay-setup.md)')
        t0 = time.monotonic()
        dry = h.relay(c, 'pull', '--workspace', h.ws, '--into', str(h.pair_parent), '--name', WS_NAME, '--vm', ALIAS, '--dry-run', '--json')
        c.step('tester', 'relay pull --dry-run (preview)')
        c.write('preview.json', dry.json)
        c.check('preview (dry run) succeeds and names the workspace', dry.rc == 0 and dry.json is not None, dry.json or dry.text()[-600:])
        r = h.relay(c, 'pull', '--workspace', h.ws, '--into', str(h.pair_parent), '--name', WS_NAME, '--vm', ALIAS, '--json')
        names = {d.get('path') for d in r.get('file_details') or []}
        c.check('without a terminal: secrets_consent_required listing .env/.env.local/.env.example/config/credentials.json by name only',
                r.get('error') == 'secrets_consent_required' and {'.env', '.env.local', '.env.example', 'config/credentials.json'} <= names
                and SECRET_MARKER not in r.text(), sorted(names))
        c.check('nothing created locally before consent', not h.dest.exists(), None)
        r, answered = h.relay_pty(c, 'pull', '--workspace', h.ws, '--into', str(h.pair_parent), '--name', WS_NAME, '--vm', ALIAS, '--json')
        c.step('tester', 'relay pull (import) and type "yes" at the secrets consent prompt')
        c.write('consent-prompt.txt.json', {'prompt_tail': [l for l in (answered['prompt'] or '').splitlines() if not l.startswith('RELAY_PROGRESS')],
                                             'answered_after_s': answered['at']})
        c.check('consent prompt shown on the terminal and answered "yes"', answered['at'] is not None and SECRET_MARKER not in (answered['prompt'] or ''), answered['at'])
        c.time('first import (preview + consent + transfer)', time.monotonic() - t0)
        c.check('import succeeds with a transfer ID', r.rc == 0 and r.get('transfer_id'), r.json or r.text()[-1500:])
        capture = {}
        for p in r.progress:
            if p.get('phase') == 'capture':
                capture = p
        transfer = {'transfer_id': r.get('transfer_id'), 'workspace_id': r.get('workspace_id'), 'vm': r.get('vm'), 'destination': str(h.dest),
                    'head': src_git['head'], 'captured_files': capture.get('total'), 'captured_bytes': capture.get('total_bytes'),
                    'release_id': h.state.get('release_id'), 'wall_s': round(r.wall, 2)}
        c.write('transfer.json', {'transfer': transfer, 'receipt': r.json})
        c.note('Transfer %s: %s files / %s bytes captured; helper release %s.' % (transfer['transfer_id'], transfer['captured_files'],
               transfer['captured_bytes'], (transfer['release_id'] or '?')[:12]))
        if h.dest.is_dir():
            dst_inv = h.inventory(h.dest)
            c.write('after.json', {'inventory': dst_inv, 'git': h.git_state(h.dest)})
            h.sync_check(c, 'after first import')
            c.check('node_modules not transferred; 60 git-ignored assets transferred; relay-excluded local-only.db/cache-local not transferred',
                    'node_modules' not in dst_inv['builtin_excluded'] and sum(p.startswith('assets/generated/') for p in dst_inv['files']) == 60
                    and 'local-only.db' not in dst_inv['files'] and not any(p.startswith('cache-local/') for p in dst_inv['files']), None)
            c.check('.env arrived with exact bytes (consented)', sha256(h.dest / '.env') == src_inv['files']['.env']['sha256'], None)
        st = h.vm_state()
        c.check('VM side: no held locks or capture temps after import', not st['locks_held'] and not st['capture_temps'], st)
    except Exception as exc:
        c.check('import step completed', False, repr(exc))
    h.results.append(c.finish())


def step4_claude(h):
    c = Case(h, 'M5-4-claude', 'Real Claude via the PWA: edit, offline mid-run, resume + reload mid-run, Stop, guards, pull --update')
    b = h.browser
    target = h.ws_path / 'm5' / 'target.txt'
    try:
        b(c, 'openWorkspace', name=WS_DISPLAY)
        c.step('tester', 'open the workspace')
        known = {s['id'] for s in h.sessions(c) or []}
        t0 = time.monotonic()
        chat = b(c, 'newChat', provider='claude', model='haiku', text=PROMPT_1)
        c.step('tester', 'New chat -> agent Claude Code, model Haiku -> type the prompt -> Send')
        c.check('agent picker offered Claude models incl. Haiku', 'Haiku' in chat['models'], chat)
        s1 = h.wait_new_session(c, known)
        c.check('run 1 session created (provider claude, model haiku)', s1 and s1['provider'] == 'claude' and s1['model'] == 'haiku', RED.data(s1))
        b(c, 'waitStatus', pattern='Working on VM|Starting|Finishing|Completed', timeout=60)
        offline_from = int(time.time() * 1000)
        b(c, 'offline', value=True)
        offline_status = b(c, 'waitStatus', pattern='Offline|Reconnecting|Completed', timeout=20)
        b(c, 'shot', name='run1-offline')
        time.sleep(4)
        offline_to = int(time.time() * 1000)
        b(c, 'offline', value=False)
        done = b(c, 'waitStatus', pattern='^Completed$|Failed|Stopped|uncertain', timeout=240)
        c.time('run 1 (send -> Completed, incl. 4 s offline)', time.monotonic() - t0)
        b(c, 'shot', name='run1-completed')
        c.check('run 1: phone showed the disconnect (%s) and reconnected to Completed' % offline_status['status'], done['status'] == 'Completed', done)
        s1 = h.wait_terminal(c, s1['id'])
        ev1 = h.events(c, s1['id'])
        c.write('run1-events.json', ev1)
        c.note('Run 1: offline from %+d ms to %+d ms after the session was created; the session finished (%s) at %+d ms, i.e. %s.' % (
            offline_from - s1['createdAt'], offline_to - s1['createdAt'], s1['state'], s1['updatedAt'] - s1['createdAt'],
            'while the phone was offline' if s1['updatedAt'] < offline_to else 'after the phone reconnected'))
        posts = b(c, 'requests', method='POST', pathPattern=r'/sessions$')['requests']
        um = b(c, 'userMessages', contains='status: claude-1')
        c.check('no duplicate prompt after reconnect: 1 session POST, 1 input event, 1 user message',
                len(posts) == 1 and ev1['counts'].get('input') == 1 and um['matching'] == 1 and len(h.sessions(c)) == 1,
                {'posts': len(posts), 'input_events': ev1['counts'].get('input'), 'user_messages': um, 'sessions': len(h.sessions(c))})
        c.check('run 1: Claude wrote m5/target.txt = "status: claude-1"', target.read_text().strip() == 'status: claude-1',
                {'content': target.read_text()[:80], 'tools': ev1.get('tools')})
        h.state['target_after_run1'] = sha256(target)
        # Resume the same conversation, reload mid-run.
        known = {s['id'] for s in h.sessions(c)}
        t1 = time.monotonic()
        b(c, 'send', text=PROMPT_2)
        c.step('tester', 'type the follow-up in the same chat -> Send')
        s2 = h.wait_new_session(c, known)
        b(c, 'waitStatus', pattern='Working on VM|Starting|Finishing|Completed', timeout=60)
        b(c, 'reload')
        after_reload = b(c, 'waitStatus', pattern='Working on VM|Starting|Finishing|Completed|Reconnecting', timeout=30)
        done = b(c, 'waitStatus', pattern='^Completed$|Failed|Stopped|uncertain', timeout=240)
        c.time('run 2 resume (send -> Completed, incl. reload)', time.monotonic() - t1)
        b(c, 'shot', name='run2-completed')
        s2 = h.wait_terminal(c, s2['id'])
        ev2 = h.events(c, s2['id'])
        c.write('run2-events.json', ev2)
        c.check('run 2 resumed the SAME Claude conversation (providerSessionId equal)', s2['providerSessionId'] and s2['providerSessionId'] == s1['providerSessionId'],
                {'run1': (s1['providerSessionId'] or '')[:8], 'run2': (s2['providerSessionId'] or '')[:8]})
        posts = b(c, 'requests', method='POST', pathPattern=r'/sessions$')['requests']
        um = b(c, 'userMessages', contains='status: claude-2')
        c.check('reload mid-run (%s after reload) did not duplicate: 2 session POSTs total, 1 input event, 1 user message' % after_reload['status'],
                done['status'] == 'Completed' and len(posts) == 2 and ev2['counts'].get('input') == 1 and um['matching'] == 1,
                {'posts': len(posts), 'input_events': ev2['counts'].get('input'), 'user_messages': um})
        c.check('run 2: m5/target.txt = "status: claude-2"', target.read_text().strip() == 'status: claude-2', target.read_text()[:80])
        # Stop, with guard probes while it runs.
        known = {s['id'] for s in h.sessions(c)}
        b(c, 'send', text=PROMPT_STOP)
        c.step('tester', 'send a long request')
        s3 = h.wait_new_session(c, known)
        b(c, 'waitStatus', pattern='Working on VM', timeout=60)
        before_files = h.inventory(h.ws_path)
        probe = b(c, 'api', method='POST', url='/api/workspaces/%s/sessions' % h.ws, body=h.probe_start('codex'))
        c.check('single-writer guard: Codex start while Claude runs -> 409 (%s)' % (probe.get('json') or {}).get('code'),
                probe['status'] == 409 and (probe.get('json') or {}).get('code') in ('WORKSPACE_BUSY', 'SESSION_CONFLICT'), probe)
        busy = h.relay(c, 'pull', '--workspace', h.ws, '--into', str(h.dest), '--update', '--json')
        c.check('helper sees the controller guard: desktop pull --update while Claude runs -> source_busy', busy.rc != 0 and busy.get('error') in ('source_busy', 'update_failed')
                and re.search(r'active|busy|chat turn', busy.get('message') or '', re.I), {k: busy.get(k) for k in ('error', 'reason', 'message')})
        state_now = [s for s in h.sessions(c) if s['id'] == s3['id']][0]['state']
        if state_now not in ('RUNNING', 'STARTING'):
            c.note('Run 3 had already left RUNNING (%s) before Stop.' % state_now)
        b(c, 'shot', name='run3-running')
        stop = b(c, 'stop')
        c.step('tester', 'tap Stop')
        stopped = b(c, 'waitStatus', pattern='Stopped|Interrupted|Completed|Failed', timeout=60)
        b(c, 'shot', name='run3-stopped')
        s3 = h.wait_terminal(c, s3['id'])
        ev3 = h.events(c, s3['id'])
        c.write('run3-events.json', ev3)
        c.check('Stop: session INTERRUPTED, phone shows "%s"' % stopped['status'], s3['state'] == 'INTERRUPTED', {'state': s3['state'], 'result': ev3.get('result')})
        c.check('Stop: composer usable again, Stop hidden, no task scope left', b(c, 'composerEnabled')['enabled'] and not h.task_scopes(), h.task_scopes())
        after_files = h.inventory(h.ws_path)
        c.check('Stop run changed no workspace file', before_files['files'] == after_files['files'], None)
        c.event('stop_timing', clicked_at=stop['clickedAt'])
        # Pull --update to the desktop.
        t2 = time.monotonic()
        dry = h.relay(c, 'pull', '--workspace', h.ws, '--into', str(h.dest), '--update', '--dry-run', '--json')
        c.step('tester', 'relay pull --update --dry-run')
        c.write('update-plan.json', dry.json)
        changes = json.dumps(dry.get('cloud_changes') or dry.get('files') or {})
        c.check('update preview: CLOUD_AHEAD listing m5/target.txt', dry.get('status') == 'CLOUD_AHEAD' and 'm5/target.txt' in changes, {k: dry.get(k) for k in ('status', 'cloud_changes', 'blockers')})
        args = ['--expect', dry['plan_id']] if dry.get('plan_id') else []
        up = h.relay(c, 'pull', '--workspace', h.ws, '--into', str(h.dest), '--update', *args, '--json')
        c.step('tester', 'relay pull --update --expect PLAN')
        c.time('pull --update (preview + apply)', time.monotonic() - t2)
        c.check('pull --update succeeds', up.rc == 0, up.json or up.text()[-800:])
        c.check('desktop m5/target.txt hash == VM hash (status: claude-2)', (h.dest / 'm5/target.txt').exists() and sha256(h.dest / 'm5/target.txt') == sha256(target),
                {'desktop': (h.dest / 'm5/target.txt').read_text()[:40] if (h.dest / 'm5/target.txt').exists() else None})
        h.sync_check(c, 'after Claude + pull --update')
        all_s = h.sessions(c)
        c.check('session state: 3 sessions, all terminal, none active/uncertain; no task scopes; VM locks free',
                len(all_s) == 3 and all(s['state'] in ('COMPLETED', 'INTERRUPTED') for s in all_s) and not h.task_scopes() and not h.vm_state()['locks_held'],
                [{'id': s['id'][:8], 'state': s['state']} for s in all_s])
        c.write('sessions.json', [{'id': s['id'][:8], 'provider': s['provider'], 'state': s['state'], 'model': s['model'],
                                   'conversation': (s.get('providerSessionId') or '')[:8]} for s in all_s])
    except BrowserError as exc:
        c.check('Claude browser step %s' % exc.op, False, {'error': exc.error, 'screenshot': exc.screenshot})
    except Exception as exc:
        c.check('Claude step completed', False, repr(exc))
    # The onboarding context (steps 2-4) ends here: its video is the onboarding demo.
    try:
        closed = b(c, 'closeContext')
        h.onboarding_case.write('browser-artifacts.json', closed)
        c.check('onboarding video and trace (steps 2-4) are non-empty', closed['sizes']['video'] > 0 and closed['sizes']['trace'] > 0, closed['sizes'])
        c.check('no unexpected page errors in the onboarding session', not [e for e in closed['consoleErrors'] if not re.search(r'401|ERR_INTERNET_DISCONNECTED|Failed to fetch|NetworkError|ERR_NETWORK', e)],
                closed['consoleErrors'])
        if closed['video']:
            demo = h.evidence / 'onboarding-demo.webm'
            shutil.copy2(closed['video'], demo)
            h.state['demo_video'] = str(demo)
    except Exception as exc:
        c.check('onboarding context closed with artifacts', False, repr(exc))
    h.results.append(c.finish())


DESK_EDIT = r'''
import subprocess, sys
from pathlib import Path
root = Path(sys.argv[1])
(root / 'm5/desk.txt').write_text('edited on the desktop\n')
(root / 'README.md').write_text('# acme-app\n\nedited on the desktop after the Claude run\n')
subprocess.run(['git', '-C', str(root), 'add', 'm5/desk.txt'], check=True)
(root / 'assets/generated/scene-1/shot-1/frame-001.png').write_bytes(b'\x89PNG\r\n\x1a\ndesktop-regenerated')
(root / 'local-only.db').write_bytes(b'desktop-only synthetic bytes\n')
'''


def step5_roundtrip_codex(h):
    c = Case(h, 'M5-5-push-codex', 'Desktop edit + paired push; real Codex turn via the PWA; single-writer guard; pull back')
    b = h.browser
    try:
        vm_local_before = (h.ws_path / 'local-only.db').read_bytes()
        h.py(DESK_EDIT, h.dest)
        c.step('tester', 'edit files in the paired desktop copy')
        t0 = time.monotonic()
        dry = h.relay(c, 'push', '--workspace', h.ws, '--project', str(h.dest), '--dry-run', '--json')
        c.step('tester', 'relay push --dry-run')
        c.write('push-plan.json', dry.json)
        c.check('push preview: LOCAL_AHEAD with plan ID; local-only.db not planned', dry.get('status') == 'LOCAL_AHEAD' and dry.get('plan_id')
                and 'local-only.db' not in json.dumps(dry.get('local_changes') or {}), {k: dry.get(k) for k in ('status', 'local_changes', 'blockers', 'next_command')})
        pushed = h.relay(c, 'push', '--workspace', h.ws, '--project', str(h.dest), '--expect', dry.get('plan_id') or '', '--json')
        c.step('tester', 'relay push --expect PLAN')
        c.time('paired push (preview + apply)', time.monotonic() - t0)
        c.check('push succeeds', pushed.rc == 0, pushed.json or pushed.text()[-800:])
        h.sync_check(c, 'after push', direction='push', local_only=('local-only.db',))
        c.check('VM: desktop edits present; VM local-only.db preserved; regenerated ignored asset pushed',
                (h.ws_path / 'm5/desk.txt').read_text() == 'edited on the desktop\n' and (h.ws_path / 'local-only.db').read_bytes() == vm_local_before
                and (h.ws_path / 'assets/generated/scene-1/shot-1/frame-001.png').read_bytes().endswith(b'desktop-regenerated'), None)
        c.check('VM: Claude edit survived the push (target.txt still claude-2)', (h.ws_path / 'm5/target.txt').read_text().strip() == 'status: claude-2', None)
        # Codex through the PWA (only after the Claude writer finished: all sessions are terminal here).
        b(c, 'newContext', label='codex', dir=str(c.dir / 'browser'))
        b(c, 'login', key=h.access_key)
        b(c, 'openWorkspace', name=WS_DISPLAY)
        codex = h.codex_status or {}
        models = (codex.get('capabilities') or {}).get('models', [])
        auth = (codex.get('auth') or {}).get('state')
        if not codex.get('installed') or auth != 'signed_in' or not models:
            c.block('Codex turn', 'Codex not usable: installed=%s auth=%s models=%d detail=%s' % (codex.get('installed'), auth, len(models), (codex.get('auth') or {}).get('detail')))
        else:
            pick = next((m for m in models if 'mini' in m['id']), models[-1])
            effort = 'low' if 'low' in (pick.get('efforts') or []) else None
            c.note('Codex model chosen: %s, effort %s (no "-mini" model in the live catalog, so the last-listed model was used; its price was not checked)' % (pick['id'], effort))
            known = {s['id'] for s in h.sessions(c)}
            t1 = time.monotonic()
            b(c, 'newChat', provider='codex', model=pick['id'], **({'effort': effort} if effort else {}), text=PROMPT_CODEX)
            c.step('tester', 'New chat -> agent Codex -> Send')
            s = h.wait_new_session(c, known)
            probe = b(c, 'api', method='POST', url='/api/workspaces/%s/sessions' % h.ws, body=h.probe_start('claude', 'haiku'))
            live = [x for x in h.sessions(c) if x['id'] == s['id']][0]['state'] if s else None
            if live in ('STARTING', 'RUNNING', 'CANCEL_REQUESTED'):
                c.check('single-writer guard: Claude start while Codex runs -> 409 (%s)' % (probe.get('json') or {}).get('code'),
                        probe['status'] == 409 and (probe.get('json') or {}).get('code') in ('WORKSPACE_BUSY', 'SESSION_CONFLICT'), probe)
            else:
                c.note('Codex run left RUNNING (%s) before the guard probe; probe answered %s. The Claude->Codex direction is proven in M5-4.' % (live, probe['status']))
                if probe['status'] in (200, 202):
                    sid = ((probe.get('json') or {}).get('session') or {}).get('id')
                    RED.learn(probe.get('json'))
                    if sid:
                        h.wait_terminal(c, sid, timeout=120)
            done = b(c, 'waitStatus', pattern='^Completed$|Failed|Stopped|uncertain|needs attention', timeout=300)
            c.time('Codex run (send -> terminal)', time.monotonic() - t1)
            b(c, 'shot', name='codex-terminal')
            s = h.wait_terminal(c, s['id'], timeout=120)
            ev = h.events(c, s['id'])
            c.write('codex-events.json', ev)
            reason = (s.get('reason') or '')[:200]
            account = re.search(r'entitle|plan|billing|quota|usage limit|rate limit|sign in|auth|subscription|account', reason + ' ' + ' '.join(ev.get('errors') or []), re.I)
            if s['state'] == 'COMPLETED':
                content = (h.ws_path / 'm5/codex.txt').read_text() if (h.ws_path / 'm5/codex.txt').exists() else None
                c.check('Codex turn COMPLETED and wrote m5/codex.txt = "codex: ok"', content is not None and content.strip() == 'codex: ok', {'content': content, 'events': ev.get('counts')})
                c.check('Codex run: exactly one input event', ev['counts'].get('input') == 1, ev.get('counts'))
            elif account:
                c.block('Codex turn', 'account/entitlement: state=%s reason=%s' % (s['state'], reason))
            else:
                c.check('Codex turn completed', False, {'state': s['state'], 'reason': reason, 'errors': ev.get('errors'), 'ui': done})
        # Pull back and final hashes.
        t2 = time.monotonic()
        dry = h.relay(c, 'pull', '--workspace', h.ws, '--into', str(h.dest), '--update', '--dry-run', '--json')
        args = ['--expect', dry['plan_id']] if dry.get('plan_id') else []
        c.step('tester', 'relay pull --update (preview + apply)')
        up = h.relay(c, 'pull', '--workspace', h.ws, '--into', str(h.dest), '--update', *args, '--json')
        c.time('pull back (preview + apply)', time.monotonic() - t2)
        c.check('pull back succeeds (status %s)' % dry.get('status'), up.rc == 0 or (dry.get('status') == 'IN_SYNC' and up.rc == 0), up.json or up.text()[-800:])
        vm_inv, desk_inv, pair = h.sync_check(c, 'final', local_only=('local-only.db',))
        final = {p: r.get('sha256') for p, r in desk_inv['files'].items() if p.startswith('m5/') or p in ('README.md', '.env')}
        c.write('final-hashes.json', {'desktop': final, 'vm': {p: r.get('sha256') for p, r in vm_inv['files'].items() if p in final}, 'pairing': pair})
        c.check('final: desktop local-only.db is still the desktop copy (preserved exception)', (h.dest / 'local-only.db').read_bytes() == b'desktop-only synthetic bytes\n', None)
        closed = b(c, 'closeContext')
        c.write('browser-artifacts.json', closed)
        c.check('codex-session video and trace non-empty', closed['sizes']['video'] > 0 and closed['sizes']['trace'] > 0, closed['sizes'])
    except BrowserError as exc:
        c.check('browser step %s' % exc.op, False, {'error': exc.error, 'screenshot': exc.screenshot})
    except Exception as exc:
        c.check('push/Codex step completed', False, repr(exc))
    h.results.append(c.finish())


def step6_recovery(h):
    c = Case(h, 'M5-6-recovery', 'Recovery spot checks: controller restart while idle, provider unavailable, stale helper refused')
    b = h.browser
    try:
        b(c, 'newContext', label='recovery', dir=str(c.dir / 'browser'))
        b(c, 'login', key=h.access_key)
        for s in h.sessions(c) or []:  # mid-IDLE: every session must be terminal before the restart
            h.wait_terminal(c, s['id'], timeout=180)
        before = h.sessions(c)
        c.check('controller is idle before the restart (all sessions terminal)', all(s['state'] in ('COMPLETED', 'FAILED', 'INTERRUPTED') for s in before),
                [s['state'] for s in before])
        before_events = {s['id']: h.events(c, s['id']).get('counts') for s in before}
        t0 = time.monotonic()
        h.stop_controller(c)
        c.step('operator', 'restart the controller')
        ok, _ = h.start_controller(c, label='restart')
        c.time('controller restart (stop + start + ready)', time.monotonic() - t0)
        c.check('controller restarted with the same VM-side state', ok, None)
        stale = b(c, 'api', url='/api/workspaces')
        c.check('restart ends in-memory access-key sessions: old cookie -> 401 (tester must sign in again)', stale['status'] == 401, stale)
        b(c, 'login', key=h.access_key)
        c.step('tester', 'sign in again after the controller restart')
        c.note('Finding: every controller restart signs the tester out (access-key sessions are in memory only).')
        time.sleep(3)
        after = h.sessions(c)
        after_events = {s['id']: h.events(c, s['id']).get('counts') for s in after}
        c.check('state survives: same sessions, same states, same lastEventId',
                [(s['id'], s['state'], s['lastEventId']) for s in before] == [(s['id'], s['state'], s['lastEventId']) for s in after],
                {'before': len(before), 'after': len(after)})
        c.check('no prompt replay: per-session event counts unchanged (input stays 1), no task scope started',
                before_events == after_events and not h.task_scopes(), {'scopes': h.task_scopes()})
        b(c, 'openWorkspace', name=WS_DISPLAY)
        b(c, 'shot', name='after-restart-workspace')
        # Provider unavailable: PATH without the directory that holds claude (codex kept through a link).
        claude_dir = str(Path(shutil.which('claude')).parent)
        noclaude = h.scratch / 'bin-noclaude'
        noclaude.mkdir(exist_ok=True)
        if shutil.which('codex') and not (noclaude / 'codex').exists():
            os.symlink(shutil.which('codex'), noclaude / 'codex')
        path = ':'.join([str(noclaude)] + [p for p in os.environ['PATH'].split(':') if p and os.path.realpath(p) != os.path.realpath(claude_dir)])
        h.stop_controller(c)
        ok, _ = h.start_controller(c, path=path, label='noclaude')
        c.step('operator', 'restart the controller (claude removed from PATH)')
        c.check('controller started with claude absent from PATH', ok, None)
        b(c, 'login', key=h.access_key)
        c.step('tester', 'sign in again')
        prov = b(c, 'api', url='/api/providers')
        claude = {p['id']: p for p in (prov.get('json') or {}).get('providers', [])}.get('claude', {})
        c.check('/api/providers: claude installed=false, auth unknown, no models', claude.get('installed') is False and (claude.get('auth') or {}).get('state') == 'unknown'
                and not (claude.get('capabilities') or {}).get('models'), {k: claude.get(k) for k in ('installed', 'auth')})
        ui = b(c, 'settingsProviders')
        c.check('phone Settings shows Claude Code "Not installed"', 'Not installed' in ui['claude'], ui['claude'][:200])
        r = b(c, 'api', method='POST', url='/api/workspaces/%s/sessions' % h.ws, body=h.probe_start('claude', 'haiku'))
        c.check('Claude start -> 503 PROVIDER_UNAVAILABLE, no session row written', r['status'] == 503 and (r.get('json') or {}).get('code') == 'PROVIDER_UNAVAILABLE'
                and len(h.sessions(c)) == len(after), r)
        h.stop_controller(c)
        ok, _ = h.start_controller(c, label='restored')
        c.step('operator', 'restart the controller (normal PATH)')
        c.check('controller restored with the normal PATH', ok, None)
        b(c, 'login', key=h.access_key)
        c.step('tester', 'sign in again')
        # Stale helper: the protocol-less baseline helper (same helper_version), as M1.2 R6.
        stale_rel = h.vm / 'releases' / BASELINE_STALE
        for name in ('deploy/relay-handoff', 'relay_lib/export_workspace.py', 'relay_lib/artifacts.py'):
            (stale_rel / name).parent.mkdir(parents=True, exist_ok=True)
            (stale_rel / name).write_bytes(subprocess.run(['git', '-C', str(REPO), 'show', '%s:%s' % (BASELINE_STALE, name)], capture_output=True, check=True).stdout)
        (stale_rel / 'deploy/relay-handoff').chmod(0o755)
        link = h.vm_home / '.relay-v0/bin/relay-handoff'
        good = os.readlink(link)
        tmp = link.with_name('relay-handoff.m5tmp')
        os.symlink(str(stale_rel / 'deploy/relay-handoff'), tmp)
        os.replace(tmp, link)
        c.event('helper_link_swapped', to='baseline %s (stale)' % BASELINE_STALE)
        r = h.relay(c, 'pull', '--workspace', h.ws, '--into', str(h.dest), '--update', '--dry-run', '--json')
        c.check('stale helper refused before capture (typed, with a repair command)', r.rc != 0 and re.search(r'stale|protocol|helper', json.dumps(r.json or {}) + r.err, re.I)
                and 'setup-host' in json.dumps(r.json or {}), {k: (r.json or {}).get(k) for k in ('error', 'reason', 'message', 'details')})
        pre = h.relay(c, 'preflight', '--vm', ALIAS, '--json')
        checks = {x.get('id'): x.get('status') for x in (pre.json or {}).get('checks', [])}
        c.check('preflight flags the stale helper (remote.helper_version not pass)', checks.get('remote.helper_version') != 'pass', checks)
        os.symlink(good, tmp)
        os.replace(tmp, link)
        c.event('helper_link_restored', to=good)
        pre = h.relay(c, 'preflight', '--vm', ALIAS, '--json')
        checks = {x.get('id'): x.get('status') for x in (pre.json or {}).get('checks', [])}
        c.check('helper restored: preflight remote.helper_version pass again', checks.get('remote.helper_version') == 'pass', checks)
        c.note('Cited, not redone: M1.2 R6-stale-helper (upgrade/rollback history), X1-X3 (interrupted transfer resume), X6 (host key change) '
               'in docs/sprint/M1_ACCEPTANCE.md and .relay-sprint-artifacts/run-20261223/M1.2/.')
        closed = b(c, 'closeContext')
        c.write('browser-artifacts.json', closed)
    except BrowserError as exc:
        c.check('browser step %s' % exc.op, False, {'error': exc.error, 'screenshot': exc.screenshot})
    except Exception as exc:
        c.check('recovery step completed', False, repr(exc))
    h.results.append(c.finish())


def step7_revoke_teardown(h):
    c = Case(h, 'M5-7-revoke-teardown', 'Revoke: rotate the access key (old cookie and key denied), remove SSH key; teardown and leftovers sweep')
    b = h.browser
    try:
        b(c, 'newContext', label='revoke', dir=str(c.dir / 'browser'))
        b(c, 'login', key=h.access_key)
        ok_before = b(c, 'api', url='/api/workspaces')
        c.check('tester signed in with the current key: /api/workspaces 200', ok_before['status'] == 200, ok_before['status'])
        old_key = h.access_key
        t0 = time.monotonic()
        new_key = 'm5-rotated-' + secrets.token_urlsafe(24)
        h.write_access_key(new_key)
        h.stop_controller(c)
        ok, _ = h.start_controller(c, label='rotated')
        c.step('operator', 'replace the access-key record and restart the controller')
        c.time('access-key rotation (record + restart)', time.monotonic() - t0)
        c.check('controller restarted with the rotated record', ok, None)
        denied = b(c, 'api', url='/api/workspaces')
        c.check('old cookie denied after rotation -> 401', denied['status'] == 401, denied['status'])
        b(c, 'goto', url='/')
        b(c, 'shot', name='old-cookie-redirected')
        rejected = b(c, 'loginRejected', key=old_key)
        c.check('old access key rejected on the login page', 'not accepted' in rejected['error'], rejected)
        s, _, _ = h.http('POST', '/api/auth/login', {'key': old_key})
        c.check('old access key rejected by the API -> 401', s == 401, s)
        h.access_key = new_key
        b(c, 'login', key=new_key)
        c.step('tester', 'sign in with the re-issued key')
        ok_after = b(c, 'api', url='/api/workspaces')
        c.check('rotated key works (operator re-issues it to a still-authorized tester)', ok_after['status'] == 200, ok_after['status'])
        # SSH revocation (local equivalent of removing the tester key from the guest).
        (h.sshd_dir / 'authorized_keys').write_text('')
        c.step('operator', 'remove the tester SSH key from authorized_keys')
        pre = h.relay(c, 'preflight', '--vm', ALIAS, '--json')
        checks = {x.get('id'): x for x in (pre.json or {}).get('checks', [])}
        conn = checks.get('ssh.connect') or {}
        c.check('after SSH key removal: preflight ssh.connect fails with auth_refused', conn.get('status') == 'fail' and 'auth_refused' in json.dumps(conn), conn)
        r = h.relay(c, 'workspaces', '--json')
        c.check('after SSH key removal: relay workspaces fails', r.rc != 0, r.get('error'))
        c.note('Preview revocation is not applicable locally: previews publish through Tailscale Serve on a live guest. The controller '
               'restart ends every in-memory session, and no preview was published in this run.')
        closed = b(c, 'closeContext')
        c.write('browser-artifacts.json', closed)
    except BrowserError as exc:
        c.check('browser step %s' % exc.op, False, {'error': exc.error, 'screenshot': exc.screenshot})
    except Exception as exc:
        c.check('revoke step completed', False, repr(exc))
    teardown(h, c)
    h.results.append(c.finish())


def teardown(h, c):
    """Stop only what this run started, then sweep for leftovers."""
    try:
        if h.browser:
            h.browser.close()
            c.event('browser_closed')
        ctl_port = h.ctl_port
        if h.unit:
            h.stop_controller(c)
        for unit in h.units:
            subprocess.run(['systemctl', '--user', 'stop', unit], capture_output=True)
        pid = h.pids.get('sshd')
        if pid:
            try:
                os.kill(pid, signal.SIGTERM)
                c.event('killed', pid=pid, what='sshd')
            except ProcessLookupError:
                pass
        time.sleep(1.5)
        # Copy the controller logs into evidence (redacted) before removing scratch.
        logs = c.dir / 'controller-logs'
        logs.mkdir(exist_ok=True)
        for log in sorted(h.ctl_dir.glob('*.log')):
            (logs / log.name).write_text(RED.text(log.read_text(errors='replace')))
        if (h.sshd_dir / 'sessions.log').exists():
            (logs / 'sshd-sessions.log').write_text((h.sshd_dir / 'sessions.log').read_text())
        mid = h.host_inventory()
        listening = set(subprocess.run(['ss', '-ltnH'], capture_output=True, text=True).stdout.split())
        c.check('no leftover processes with the scratch path', not mid['processes_with_scratch_path'], mid['processes_with_scratch_path'])
        c.check('controller port %s and sshd port %s no longer listening' % (ctl_port, getattr(h, 'sshd_port', None)),
                not any(addr.endswith(':%s' % p) for addr in listening for p in (ctl_port, getattr(h, 'sshd_port', None)) if p), None)
        c.check('no relay-m5 systemd user units left', not mid['relay_m5_units'], mid['relay_m5_units'])
        before = getattr(h, 'before', {})
        c.check('podman containers unchanged (this rehearsal creates none)', mid['podman_containers'] == before.get('podman_containers'),
                {'before': before.get('podman_containers'), 'after': mid['podman_containers']})
        c.check('no relay-task cgroups left under any relay-m5 unit', not list(Path('/sys/fs/cgroup').glob('user.slice/user-%d.slice/user@%d.service/app.slice/relay-m5-*' % (os.getuid(), os.getuid()))), None)
        if not h.args.keep_scratch and h.scratch.exists() and str(h.scratch).startswith(('/tmp/', str(Path(os.environ.get('TMPDIR', '/tmp'))))):
            shutil.rmtree(h.scratch)
            c.event('scratch_removed', path=str(h.scratch))
        after = h.host_inventory()
        c.write('after.json', after)
        c.write('before.json', before)
        c.check('scratch state removed' if not h.args.keep_scratch else 'scratch kept (--keep-scratch)', (not after['scratch_exists']) != bool(h.args.keep_scratch), None)
    except Exception as exc:
        c.check('teardown completed', False, repr(exc))


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--scratch', help='fresh scratch directory (default $TMPDIR/relay-m5-<stamp>)')
    parser.add_argument('--evidence', default=str(REPO / '.relay-sprint-artifacts/run-20261223/M5'))
    parser.add_argument('--ref', default='HEAD')
    parser.add_argument('--keep-scratch', action='store_true')
    parser.add_argument('--until', type=int, default=7, help='debug: run steps up to N, then tear down')
    parser.add_argument('--sanitize-traces', metavar='DIR', help='only re-sanitize every trace.zip under DIR, then exit')
    args = parser.parse_args(argv)
    if args.sanitize_traces:
        for trace in sorted(Path(args.sanitize_traces).rglob('trace.zip')):
            print(trace, sanitize_trace(trace))
        return 0
    h = Rehearsal(args)
    started = time.monotonic()
    print('M5 %s\n scratch  %s\n evidence %s' % (LABEL, h.scratch, h.evidence), flush=True)
    try:
        step0_setup(h)
        if h.state.get('setup_done'):
            step1_operator(h)
            h.browser = Browser(h)
            steps = [step2_onboarding, step3_import, step4_claude, step5_roundtrip_codex, step6_recovery]
            for number, step in enumerate(steps, start=2):
                if number <= args.until:
                    step(h)
            if args.until >= 7:
                step7_revoke_teardown(h)
            else:
                c = Case(h, 'M5-7-revoke-teardown', 'Teardown (partial debug run, --until %d)' % args.until)
                teardown(h, c)
                h.results.append(c.finish())
        else:
            c = Case(h, 'M5-7-revoke-teardown', 'Teardown after failed setup')
            teardown(h, c)
            h.results.append(c.finish())
    except KeyboardInterrupt:
        c = Case(h, 'M5-7-revoke-teardown', 'Teardown after interrupt')
        teardown(h, c)
        h.results.append(c.finish())
    summary = {'environment': LABEL, 'generated_at': now(), 'source_sha': h.state.get('sha'), 'release_id': h.state.get('release_id'),
               'tarball_sha256': h.state.get('archive_sha256'), 'cli_version': h.state.get('version'), 'demo_video': h.state.get('demo_video'),
               'wall_s': round(time.monotonic() - started, 1),
               'manual_steps': {'tester': sum(r['manual_steps']['tester'] for r in h.results), 'operator': sum(r['manual_steps']['operator'] for r in h.results)},
               'cases': [{k: r[k] for k in ('case', 'title', 'status', 'duration_s', 'timings_s', 'checks_total', 'checks_failed', 'blocked')}
                         | {'manual_steps': {'tester': r['manual_steps']['tester'], 'operator': r['manual_steps']['operator']}} for r in h.results]}
    (h.evidence / 'test-results.json').write_text(RED.text(json.dumps(summary, indent=2, default=str)) + '\n')
    print('\nSummary: ' + ', '.join('%s=%s' % (r['case'], r['status']) for r in h.results), flush=True)
    return 0 if all(r['status'] in ('PASS', 'PASS_WITH_BLOCKED') for r in h.results) else 1


if __name__ == '__main__':
    sys.exit(main())
