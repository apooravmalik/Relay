#!/usr/bin/env python3
"""Resilience run on one real guest: rate limit, killed PWA, concurrent writer during a pull, disk full,
kill/restart persistence, release upgrade and rollback, backup and restore, and a secret scan of every log.
Runs on the operator desktop (prerequisites as in cycle.py)."""
import argparse
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parent))
import cycle
from cycle import Cycle, host, curl, run, TS, SSH_CONFIG


def main():
    p = argparse.ArgumentParser(); p.add_argument('--sha', required=True); p.add_argument('--out', required=True); p.add_argument('--tag', default=time.strftime('r%d%H%M'))
    args = p.parse_args()
    c = Cycle(args.tag, 'releases/' + args.sha, args.sha, TS / 'work')
    admin = 'cd ~/relay-fleet && ./relay-admin '
    second = 'upg' + args.sha[:4]  # the second release is a real, separate copy (see the copy step below)
    results = []

    def record(label, ok, detail=''):
        results.append({'check': label, 'ok': bool(ok), 'detail': str(detail)[:300]}); print('%-5s %-52s %s' % ('pass' if ok else 'FAIL', label, str(detail)[:100]), flush=True)

    def gssh(command, timeout=120):
        return run(['ssh', *c.ssh_opts(), 'relay@' + c.ctx['dns'], command], timeout=timeout)

    def lcurl(path, data=None):
        """HTTP status from inside the guest (loopback): no tailnet HTTPS request, so no certificate order."""
        extra = " -H 'Content-Type: application/json' --data-binary @-" if data else ''
        done = run(['ssh', *c.ssh_opts(), 'relay@' + c.ctx['dns'], "curl -s -o /dev/null -m 8 -w %%{http_code}%s http://127.0.0.1:4388%s" % (extra, path)], timeout=40, input=json.dumps(data) if data else None)
        return done.stdout.strip()[-3:]

    def wait_health(seconds=180):
        t = time.time()
        while time.time() - t < seconds:
            try:
                if lcurl('/api/health') == '401': return round(time.time() - t, 1)
            except subprocess.TimeoutExpired: pass
            time.sleep(3)
        return None

    def restart(extra=''):
        host(admin + 'stop --name %s' % c.name)
        done = host(admin + 'start --name %s %s' % (c.name, extra)); assert done.returncode == 0, done.stderr[-200:]

    def sums(base='~/.relay-test/workspaces/plain-sample'):
        """Exact content hashes; a missing or changed file changes the string (filenames alone prove nothing)."""
        out = gssh('cd %s && for f in .env README.md hello.txt; do sha256sum "$f" 2>&1 || echo "MISSING $f"; done' % base).stdout
        return out.strip() if 'MISSING' not in out and 'No such' not in out and out.count('  ') >= 3 else 'UNREADABLE: ' + out

    try:
        for label, fn in (('build', c.build), ('start', c.start), ('join', c.join), ('ssh', c.ssh)):
            try: fn(); record('setup: ' + label, True)
            except AssertionError as exc: record('setup: ' + label, False, exc); raise SystemExit(1)
        record('setup: PWA healthy (checked inside the guest)', wait_health(180) is not None)
        golden = sums()

        # 1. brute-force limit
        codes = [lcurl('/api/auth/login', {'key': 'wrong-%d-wrong-wrong' % i}) for i in range(7)]
        record('wrong keys: 401s, then 429', '429' in codes and codes[0] == '401', codes)
        time.sleep(65)
        record('correct key works after the window', lcurl('/api/auth/login', {'key': c.key}) == '200')

        # 2. PWA killed
        gssh('pkill -9 -u relay -f [p]wa/server.mjs; true'); t = time.time(); back = wait_health(90)  # SIGKILL = a crash/OOM kill; SIGTERM is a clean stop and is not restarted
        record('crashed (SIGKILL) PWA restarts on its own', back is not None, '%ss' % back)

        # 3. concurrent writer during a pull
        gssh("nohup sh -c 'i=0; while [ $i -lt 600 ]; do echo $i >> ~/.relay-test/workspaces/plain-sample/hello.txt; i=$((i+1)); sleep 0.05; done' >/dev/null 2>&1 &", timeout=30)
        c.add_alias()
        try:
            assert c.relay('workspaces', '--vm', c.name).returncode == 0
            ws = {w['name']: w['id'] for w in json.loads(c.relay('workspaces', '--vm', c.name).stdout)['workspaces']}
            dest = c.work / 'fence'; dest.mkdir(exist_ok=True)
            done = c.relay('pull', '--workspace', ws['plain-sample'], '--into', str(dest), '--vm', c.name, '--include-secrets', '--json')
            if done.returncode == 0:
                manifest_ok = (dest / 'plain-sample' / 'hello.txt').read_text().endswith('\n')
                record('pull during concurrent writes', manifest_ok, 'succeeded; copy ends cleanly (no manifest comparison made)')
            else:
                refused = 'writer_conflict' in done.stdout or 'source_changed' in done.stdout
                record('pull during concurrent writes', refused and not (dest / 'plain-sample').exists(), 'refused cleanly: ' + done.stdout[-120:])
            time.sleep(35)

            # 4. disk full
            gssh('rm -f ~/.relay-test/workspaces/plain-sample/hello.txt; printf "hello from the guest\\n" > ~/.relay-test/workspaces/plain-sample/hello.txt', timeout=30)
            fill = gssh('fallocate -l 5400M ~/fill.bin 2>&1; df -P / | tail -1 | tr -s " " | cut -d" " -f5')
            pct = int(re.findall(r'(\d+)%', fill.stdout)[-1]) if re.findall(r'(\d+)%', fill.stdout) else -1
            record('disk filled', pct >= 90, '%s%% used' % pct)
            record('PWA stays up with a full disk', lcurl('/api/health') == '401')
            local = c.work / 'full'; local.mkdir(exist_ok=True)
            pulled = c.relay('pull', '--workspace', ws['git-sample'], '--into', str(local), '--vm', c.name, '--include-secrets', '--json')
            pushed = None
            if pulled.returncode == 0:
                (local / 'git-sample' / 'app.txt').write_text('edited while the guest disk is full\n')
            gssh('dd if=/dev/zero of=~/fill2.bin bs=1M count=99999 2>&1 | tail -1; true', timeout=120)
            rest = gssh('df -P / | tail -1 | tr -s " " | cut -d" " -f4').stdout.strip()
            record('guest disk really full', rest.isdigit() and int(rest) < 50000, '%s KiB free' % rest)
            if pulled.returncode == 0:
                pushed = c.relay('push', '--workspace', ws['git-sample'], '--project', str(local / 'git-sample'), '--vm', c.name, '--json', '--include-secrets')
                record('push to a full guest fails clearly', pushed.returncode != 0, (pushed.stdout + pushed.stderr)[-140:])
            intact = gssh('cd ~/.relay-test/workspaces/git-sample && git fsck 2>&1 | tail -1; git status --short | head -3; cat app.txt').stdout
            record('guest workspace intact after failed write', 'edited while' not in intact and 'error' not in intact.lower(), intact.strip().replace('\n', ' | ')[:120])
            gssh('rm -f ~/fill.bin ~/fill2.bin', timeout=60)
            record('recovers after space is freed', wait_health(60) is not None and gssh('df -P / | tail -1').returncode == 0)
            if pushed is not None and pushed.returncode != 0:
                blocked = c.relay('push', '--workspace', ws['git-sample'], '--project', str(local / 'git-sample'), '--vm', c.name, '--json', '--include-secrets')
                record('new push is held until the failed one is resumed', blocked.returncode != 0 and 'RECOVERY_REQUIRED' in blocked.stdout, blocked.stdout[-100:])
                retry = c.relay('push', '--workspace', ws['git-sample'], '--project', str(local / 'git-sample'), '--vm', c.name, '--json', '--resume')
                record('--resume completes the interrupted push', retry.returncode == 0, (retry.stdout + retry.stderr)[-120:])
                now = gssh('cat ~/.relay-test/workspaces/git-sample/app.txt').stdout
                record('guest has the pushed content after resume', 'edited while' in now, now.strip()[:60])
        finally:
            SSH_CONFIG.write_text(c.ctx['config_backup']); os.chmod(SSH_CONFIG, 0o600)

        # 5. kill + restart persistence
        before_kill = sums()
        t = time.time(); restart(); up = wait_health(240)
        record('restart after a kill: healthy again', up is not None, '%ss after start' % round(time.time() - t, 1))
        record('data identical after the kill (exact hashes)', before_kill.startswith('UNREADABLE') is False and sums() == before_kill, before_kill[:40])
        record('login works after the restart', lcurl('/api/auth/login', {'key': c.key}) == '200')

        # 6. upgrade and rollback
        host(admin + 'stop --name %s' % c.name)
        # The copy is a deliberately modified release: drop any copied manifest (it would no longer match) and pin the copy's tree digest instead.
        host('rm -rf ~/relay-fleet/releases/%s && cp -a ~/relay-fleet/releases/%s ~/relay-fleet/releases/%s && echo "// second release marker" >> ~/relay-fleet/releases/%s/pwa/server.mjs && rm -f ~/relay-fleet/releases/%s/release-manifest.json' % (second, args.sha, second, second, second))
        digest = json.loads(host(admin + 'release-digest --release releases/%s' % second).stdout.strip().splitlines()[-1])['tree_sha256']
        pre_upgrade = sums()
        done = host(admin + 'upgrade --name %s --release releases/%s --sha %s --tree-sha256 %s --yes --no-backup' % (c.name, second, second, digest)); record('upgrade installs a second release', done.returncode == 0, done.stderr[-100:])
        host(admin + 'start --name %s' % c.name); wait_health(240)
        record('service runs from the new release', second in gssh('systemctl show relay-test-pwa -p ExecStart --value').stdout)
        record('login works on the upgraded release', lcurl('/api/auth/login', {'key': c.key}) == '200')
        host(admin + 'stop --name %s' % c.name)
        done = host(admin + 'rollback --name %s --yes' % c.name); record('rollback to the first release', done.returncode == 0)
        host(admin + 'start --name %s' % c.name); wait_health(240)
        record('service back on the original release', args.sha in gssh('systemctl show relay-test-pwa -p ExecStart --value').stdout and second not in gssh('systemctl show relay-test-pwa -p ExecStart --value').stdout)
        record('data unchanged by upgrade and rollback (exact hashes)', not pre_upgrade.startswith('UNREADABLE') and sums() == pre_upgrade, pre_upgrade[:40])
        host('rm -rf ~/relay-fleet/releases/%s' % second)

        # 7. backup and restore
        gssh('echo marker-before-backup > ~/.relay-test/workspaces/plain-sample/backup-marker.txt; sync', timeout=30)
        host(admin + 'stop --name %s' % c.name)
        done = host(admin + 'backup --name %s' % c.name); record('backup verified', done.returncode == 0 and '"verified": true' in done.stdout, done.stdout[-110:])
        backup = json.loads(done.stdout.strip().splitlines()[-1])['backup']
        host(admin + 'start --name %s' % c.name); wait_health(240)
        gssh('rm -f ~/.relay-test/workspaces/plain-sample/backup-marker.txt; echo only-after-backup > ~/.relay-test/workspaces/plain-sample/later.txt; sync', timeout=30)
        host(admin + 'stop --name %s' % c.name)
        done = host(admin + 'restore --name %s --backup %s' % (c.name, backup)); record('restore from backup', done.returncode == 0, done.stderr[-100:])
        host(admin + 'start --name %s' % c.name); up = wait_health(240)
        after = gssh('cd ~/.relay-test/workspaces/plain-sample; cat backup-marker.txt 2>&1; ls later.txt 2>&1').stdout
        record('restored guest has the backed-up state', up is not None and 'marker-before-backup' in after and 'only-after-backup' not in after and 'No such file' in after, after.strip().replace('\n', ' | ')[:100])
        ident = gssh('tailscale status --json 2>/dev/null | jq -r .Self.DNSName').stdout.strip().rstrip('.')
        record('restored guest kept its tailnet identity', up is not None and ident == c.ctx['dns'], ident)

        # 8. nothing secret in any log
        host(admin + 'stop --name %s' % c.name)
        leak = TS / 'leak.txt'
        leak.write_text('\n'.join([c.key, 'tskey-auth-', 'scrypt$', 'PRIVATE KEY', (TS / 'access-key2.txt').read_text().strip()]) + '\n'); os.chmod(leak, 0o600)
        run(['scp', '-q', str(leak), 'relay-do-v0:relay-fleet/.in/leak.txt']); leak.unlink()
        g = '~/relay-fleet/guests/%s' % c.name
        scan = host('cd %s && for f in serial.log fc.log; do [ -f $f ] && echo "$f $(grep -c -F -f ~/relay-fleet/.in/leak.txt $f)"; done; mkdir -p /tmp/rs.$$ && cd /tmp/rs.$$ && for f in heartbeat.log journal-export.txt boot.log; do debugfs -R "dump /$f $f" %s/results.img >/dev/null 2>&1; echo "$f $(grep -c -F -f ~/relay-fleet/.in/leak.txt $f 2>/dev/null)"; done; cd; rm -rf /tmp/rs.$$; shred -u ~/relay-fleet/.in/leak.txt' % (g, g)).stdout
        counts = {l.split()[0]: int(l.split()[1]) for l in scan.strip().splitlines() if len(l.split()) == 2}
        needed = {'serial.log', 'fc.log', 'heartbeat.log', 'journal-export.txt', 'boot.log'}
        record('no key, record or private key in any guest log (all 5 scanned)', set(counts) == needed and all(v == 0 for v in counts.values()), counts)
    except SystemExit:
        pass
    finally:
        host(admin + 'destroy --name %s' % c.name)
        c.cleanup_local()
        left = host('ls ~/relay-fleet/guests ~/relay-fleet/backups 2>/dev/null; pgrep -c "[f]irecracker" || true').stdout.split()
        record('teardown removed guest, backups and processes', c.name not in left and left[-1:] == ['0'], left)
    out = {'guest': c.name, 'sha': args.sha, 'ok': all(r['ok'] for r in results), 'checks': results}
    Path(args.out).write_text(json.dumps(out, indent=2) + '\n')
    print('RESILIENCE %s: %d/%d' % ('OK' if out['ok'] else 'FAILED', sum(r['ok'] for r in results), len(results)))
    return 0 if out['ok'] else 1


if __name__ == '__main__':
    sys.exit(main())
