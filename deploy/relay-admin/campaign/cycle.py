#!/usr/bin/env python3
"""One full onboarding cycle against a real guest, timed step by step. Runs on the operator desktop.

build -> start -> join tailnet -> serve -> reach over the tailnet -> login -> SSH (pinned) -> preflight
-> transfers (consent, plain pull/push, conflict, Git pull) -> destroy -> cleanup.

Needs: the beta tailnet client in userspace mode (SOCKS5 on localhost:1055, socket in ~/.relay-beta-ts),
the host alias `relay-do-v0`, and ~/relay-fleet/.in/* on the host (see relay-admin).
Writes a JSON report; secrets are only read from files and never printed.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import time

HOME = Path.home()
TS = HOME / '.relay-beta-ts'
ROOT = Path(__file__).resolve().parents[3]
RELAY = ROOT / 'relay'
SSH_CONFIG = HOME / '.ssh' / 'config'
MARK = '# relay-campaign'
SOCKS = 'localhost:1055'


def run(cmd, **kw):
    kw.setdefault('capture_output', True); kw.setdefault('text', True)
    return subprocess.run(cmd, **kw)


def host(command, timeout=600):
    return run(['ssh', '-o', 'ConnectTimeout=15', 'relay-do-v0', command], timeout=timeout)


def curl(url, *extra, save=None, timeout=30):
    """HTTP status code of url through the tailnet SOCKS proxy ('ERR' if curl itself failed)."""
    cmd = ['curl', '-sS', '--socks5-hostname', SOCKS, '-m', str(timeout), '-o', '/dev/null', '-w', '%{http_code}', *extra]
    if save: cmd += ['-c', save]
    done = run(cmd + [url], timeout=timeout + 5)
    return done.stdout.strip()[-3:] if done.returncode == 0 else 'ERR'


class Cycle:
    def __init__(self, tag, release, sha, workdir):
        self.name = 'relay-beta-' + tag
        self.release, self.sha = release, sha
        self.work = Path(workdir) / self.name
        self.work.mkdir(parents=True, exist_ok=True)
        self.steps = []; self.ctx = {}
        self.key = (TS / 'access-key.txt').read_text().strip()
        self.known = self.work / 'known_hosts'

    def step(self, name, fn):
        start = time.time(); status, detail = 'pass', ''
        try:
            detail = fn() or ''
        except AssertionError as exc:
            status, detail = 'fail', str(exc)
        except Exception as exc:  # a crashed step is a failed step, not a crashed cycle
            status, detail = 'error', '%s: %s' % (type(exc).__name__, exc)
        self.steps.append({'step': name, 'status': status, 'seconds': round(time.time() - start, 1), 'detail': str(detail)[:400]})
        print('%-6s %-28s %6.1fs  %s' % (status, name, time.time() - start, str(detail)[:110]), flush=True)
        return status == 'pass'

    # ---- steps ----
    def build(self):
        done = host('cd ~/relay-fleet && ./relay-admin build --name %s --slot 0 --release releases/%s --sha %s --key-record .in/access-key.record --ssh-pubkey .in/ssh.pub --authkey .in/relay-tailscale-authkey.txt' % (self.name, self.sha, self.sha))
        assert done.returncode == 0, (done.stderr or done.stdout)[-300:]
        return json.loads(done.stdout.strip().splitlines()[-1]).get('root_used')

    def start(self):
        done = host('cd ~/relay-fleet && ./relay-admin start --name %s --authkey .in/relay-tailscale-authkey.txt' % self.name)
        assert done.returncode == 0 and '"active": true' in done.stdout, (done.stderr or done.stdout)[-300:]

    def join(self):
        serial = '~/relay-fleet/guests/%s/serial.log' % self.name
        done = host('for i in $(seq 1 90); do grep -aq "RTS|serve tcp" %s && break; sleep 2; done; grep -a "RTS|" %s' % (serial, serial), timeout=300)
        text = done.stdout
        self_line = re.findall(r'RTS\|SELF: (\{.*\})', text)
        assert self_line, 'guest never reported SELF; last lines: ' + text[-300:]
        me = json.loads(self_line[-1])
        assert me.get('tags') == ['tag:relay-beta'], me
        self.ctx['dns'] = me['dns'].rstrip('.')
        assert self.ctx['dns'].startswith(self.name + '.'), 'hostname collision: got %s' % self.ctx['dns']
        sshfp = re.findall(r'RTS\|SSHFP: \d+ (SHA256:\S+)', text)
        assert sshfp, 'no host key fingerprint printed'
        self.ctx['fp'] = sshfp[-1]
        assert re.search(r'RTS\|serve https rc=0', text) and re.search(r'RTS\|serve tcp rc=0', text), 'serve failed'
        return self.ctx['dns']

    def reach(self):
        url = 'https://%s/api/health' % self.ctx['dns']
        for i in range(30):
            code = curl(url)
            if code == '401': return 'attempt %d' % (i + 1)
            time.sleep(5)
        raise AssertionError('health over the tailnet never returned 401 (last %s)' % code)

    def login(self):
        base = 'https://%s' % self.ctx['dns']
        hdr = ['-H', 'Content-Type: application/json']
        assert curl(base + '/api/auth/login', *hdr, '-d', json.dumps({'key': 'wrong' * 5})) == '401', 'wrong key not refused'
        jar = str(self.work / 'cookies')
        assert curl(base + '/api/auth/login', *hdr, '-d', json.dumps({'key': self.key}), save=jar) == '200', 'right key refused'
        done = run(['curl', '-sS', '--socks5-hostname', SOCKS, '-m', '30', '-b', jar, base + '/api/workspaces'])
        names = sorted(w['name'] for w in json.loads(done.stdout)['workspaces'])
        assert {'git sample', 'plain sample'} <= set(names), names  # the PWA also lists the workspace root itself
        return ','.join(names)

    def ssh_opts(self):
        return ['-i', str(TS / 'id_ed25519'), '-o', 'IdentitiesOnly=yes', '-o', 'UserKnownHostsFile=%s' % self.known, '-o', 'LogLevel=ERROR', '-o', 'ConnectTimeout=20',
                '-o', 'ProxyCommand=tailscale --socket=%s nc %%h %%p' % (TS / 'ts.sock'), '-p', '2222']

    def ssh(self):
        done = run(['ssh', *self.ssh_opts(), '-o', 'StrictHostKeyChecking=accept-new', 'relay@' + self.ctx['dns'], 'id -un'], timeout=60)
        assert done.returncode == 0 and done.stdout.strip() == 'relay', (done.stderr or done.stdout)[-200:]
        shown = run(['ssh-keygen', '-lf', str(self.known)]).stdout
        assert self.ctx['fp'] in shown, 'host key differs from the console fingerprint'
        return 'host key matches console'

    def add_alias(self):
        original = SSH_CONFIG.read_text() if SSH_CONFIG.exists() else ''
        self.ctx['config_backup'] = original
        block = '\n%s %s\nHost %s\n  HostName %s\n  Port 2222\n  User relay\n  IdentityFile %s\n  IdentitiesOnly yes\n  StrictHostKeyChecking yes\n  UserKnownHostsFile %s\n  ProxyCommand tailscale --socket=%s nc %%h %%p\n' % (
            MARK, self.name, self.name, self.ctx['dns'], TS / 'id_ed25519', self.known, TS / 'ts.sock')
        SSH_CONFIG.write_text(original.rstrip('\n') + '\n' + block if original else block.lstrip('\n'))
        os.chmod(SSH_CONFIG, 0o600)

    def relay(self, *args, **kw):
        return run([str(RELAY), *args], timeout=kw.pop('timeout', 180), **kw)

    def preflight(self):
        done = self.relay('preflight', '--vm', self.name, '--json')
        data = json.loads(done.stdout)
        bad = [(c['id'], c['code']) for c in data['checks'] if c['status'] in ('fail',)]
        warn = [(c['id'], c['code']) for c in data['checks'] if c['status'] == 'warn']
        assert done.returncode in (0, 2) and not bad, 'preflight rc=%s fail=%s' % (done.returncode, bad)
        return 'rc=%d warn=%s' % (done.returncode, warn)

    def workspaces(self):
        done = self.relay('workspaces', '--vm', self.name)
        assert done.returncode == 0, done.stderr[-200:]
        self.ctx['ws'] = {w['name']: w['id'] for w in json.loads(done.stdout)['workspaces']}
        assert set(self.ctx['ws']) == {'plain-sample', 'git-sample'}, self.ctx['ws']

    def consent_and_pull(self):
        dest = self.work / 'local'; dest.mkdir(exist_ok=True)
        pid = self.ctx['ws']['plain-sample']
        refused = self.relay('pull', '--workspace', pid, '--into', str(dest), '--vm', self.name, '--json', stdin=subprocess.DEVNULL)
        assert refused.returncode == 1 and 'secrets_consent_required' in refused.stdout, 'secret pull was not gated: ' + refused.stdout[-200:]
        assert not (dest / 'plain-sample').exists(), 'files appeared despite refusal'
        done = self.relay('pull', '--workspace', pid, '--into', str(dest), '--vm', self.name, '--include-secrets', '--json')
        assert done.returncode == 0, (done.stderr or done.stdout)[-300:]
        guest = run(['ssh', *self.ssh_opts(), 'relay@' + self.ctx['dns'], 'cd ~/.relay-test/workspaces/plain-sample && sha256sum .env README.md hello.txt'], timeout=60).stdout
        local = run(['sha256sum', '.env', 'README.md', 'hello.txt'], cwd=dest / 'plain-sample').stdout
        assert guest == local and guest, 'hash mismatch after pull'
        self.ctx['plain'] = dest / 'plain-sample'
        return 'gated, then 3 files match by SHA-256'

    def push_and_conflict(self):
        pid, plain = self.ctx['ws']['plain-sample'], self.ctx['plain']
        (plain / 'README.md').write_text((plain / 'README.md').read_text() + 'edited on desktop\n'); (plain / 'desk.txt').write_text('added locally\n')
        pushed = self.relay('push', '--workspace', pid, '--project', str(plain), '--vm', self.name, '--json', '--include-secrets')
        assert pushed.returncode == 0 and 'SUCCESS' in pushed.stdout, (pushed.stdout + pushed.stderr)[-300:]
        guest = run(['ssh', *self.ssh_opts(), 'relay@' + self.ctx['dns'], 'cd ~/.relay-test/workspaces/plain-sample && sha256sum desk.txt README.md'], timeout=60).stdout
        local = run(['sha256sum', 'desk.txt', 'README.md'], cwd=plain).stdout
        assert guest == local, 'push hash mismatch'
        (plain / 'hello.txt').write_text('local version\n')
        run(['ssh', *self.ssh_opts(), 'relay@' + self.ctx['dns'], "printf 'guest version\\n' > ~/.relay-test/workspaces/plain-sample/hello.txt"], timeout=60)
        before = (plain / 'hello.txt').read_bytes()
        dry = self.relay('push', '--workspace', pid, '--project', str(plain), '--vm', self.name, '--dry-run', '--json')
        assert json.loads(dry.stdout).get('status') == 'CONFLICT', 'conflict not detected: ' + dry.stdout[-200:]
        real = self.relay('push', '--workspace', pid, '--project', str(plain), '--vm', self.name, '--json', '--include-secrets')
        assert real.returncode != 0 and 'CONFLICT' in real.stdout, 'conflicting push was not refused'
        assert (plain / 'hello.txt').read_bytes() == before, 'local file changed'
        guest_after = run(['ssh', *self.ssh_opts(), 'relay@' + self.ctx['dns'], 'cat ~/.relay-test/workspaces/plain-sample/hello.txt'], timeout=60).stdout
        assert guest_after == 'guest version\n', 'guest file changed'
        return 'push ok, conflict refused, both sides intact'

    def git_pull(self):
        gid = self.ctx['ws']['git-sample']
        dest = self.work / 'local'
        done = self.relay('pull', '--workspace', gid, '--into', str(dest), '--vm', self.name, '--include-secrets', '--json')
        assert done.returncode == 0, (done.stderr or done.stdout)[-300:]
        cmd = 'git rev-parse HEAD; git status --short; git diff --cached --stat | tail -1; git diff --stat | tail -1'
        local = run(['sh', '-c', cmd], cwd=dest / 'git-sample').stdout
        guest = run(['ssh', *self.ssh_opts(), 'relay@' + self.ctx['dns'], 'cd ~/.relay-test/workspaces/git-sample && ' + cmd], timeout=60).stdout
        assert local == guest and local, 'git state differs:\n%s\n---\n%s' % (local, guest)
        return 'HEAD, staged, worktree, untracked match'

    def teardown(self):
        done = host('cd ~/relay-fleet && ./relay-admin destroy --name %s' % self.name)
        assert done.returncode == 0, (done.stderr or done.stdout)[-200:]
        left = host('ls ~/relay-fleet/guests').stdout.split()
        assert self.name not in left, 'guest directory still present'
        procs = host('pgrep -fc "[f]irecracker.*--id %s" || true' % self.name).stdout.strip()
        assert procs in ('0', ''), 'firecracker still running'
        return 'destroyed'

    def cleanup_local(self):
        if 'config_backup' in self.ctx:
            SSH_CONFIG.write_text(self.ctx['config_backup'])
            os.chmod(SSH_CONFIG, 0o600)
        shutil.rmtree(self.work, ignore_errors=True)

    def run(self):
        t0 = time.time()
        ok = self.step('build image', self.build) and self.step('start guest', self.start) and self.step('join tailnet + serve', self.join) \
            and self.step('reachable over tailnet', self.reach)
        if ok:
            self.step('login + workspaces', self.login)
            if self.step('ssh pinned to console key', self.ssh):
                self.add_alias()
                try:
                    if self.step('relay preflight', self.preflight) and self.step('relay workspaces', self.workspaces):
                        self.step('consent gate + plain pull', self.consent_and_pull)
                        if 'plain' in self.ctx:
                            self.step('plain push + conflict', self.push_and_conflict)
                        self.step('git pull', self.git_pull)
                finally:
                    SSH_CONFIG.write_text(self.ctx['config_backup']); os.chmod(SSH_CONFIG, 0o600)
        self.step('teardown', self.teardown)
        self.cleanup_local()
        total = round(time.time() - t0, 1)
        failed = [s['step'] for s in self.steps if s['status'] != 'pass']
        return {'guest': self.name, 'sha': self.sha, 'total_seconds': total, 'ok': not failed, 'failed': failed, 'steps': self.steps}


def main():
    p = argparse.ArgumentParser()
    p.add_argument('--tag', required=True); p.add_argument('--sha', required=True); p.add_argument('--out', required=True)
    p.add_argument('--workdir', default=str(TS / 'work'))
    args = p.parse_args()
    report = Cycle(args.tag, 'releases/' + args.sha, args.sha, args.workdir).run()
    Path(args.out).parent.mkdir(parents=True, exist_ok=True)
    Path(args.out).write_text(json.dumps(report, indent=2) + '\n')
    print('CYCLE %s in %.0fs: %s' % ('OK' if report['ok'] else 'FAILED %s' % report['failed'], report['total_seconds'], args.out))
    return 0 if report['ok'] else 1


if __name__ == '__main__':
    sys.exit(main())
