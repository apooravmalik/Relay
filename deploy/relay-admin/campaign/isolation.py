#!/usr/bin/env python3
"""Two guests at once: independent credentials, no guest-to-guest / guest-to-operator / guest-to-host path,
restart persistence and resource use. Runs on the operator desktop (see cycle.py for prerequisites)."""
import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parent))
import cycle
from cycle import host, curl, run, TS

SOCKS = cycle.SOCKS


def wait_join(name, timeout=240):
    serial = '~/relay-fleet/guests/%s/serial.log' % name
    done = host('for i in $(seq 1 %d); do grep -aq "RTS|serve tcp" %s && break; sleep 2; done; grep -a "RTS|" %s' % (timeout // 2, serial, serial), timeout=timeout + 60)
    me = re.findall(r'RTS\|SELF: (\{.*\})', done.stdout)
    assert me, '%s never reported SELF' % name
    me = json.loads(me[-1])
    return {'dns': me['dns'].rstrip('.'), 'ip': me['ips'][0], 'fp': re.findall(r'SSHFP: \d+ (SHA256:\S+)', done.stdout)[-1], 'tags': me['tags']}


def login(dns, key, jar=None):
    hdr = ['-H', 'Content-Type: application/json']
    return curl('https://%s/api/auth/login' % dns, *hdr, '-d', json.dumps({'key': key}), save=jar)


def main():
    p = argparse.ArgumentParser(); p.add_argument('--sha', required=True); p.add_argument('--out', required=True)
    p.add_argument('--tag', default=time.strftime('%d%H%M')); p.add_argument('--no-https', action='store_true', help='skip checks that open HTTPS (no certificate is ordered)')
    args = p.parse_args()
    names = {'A': 'relay-beta-i%sa' % args.tag, 'B': 'relay-beta-i%sb' % args.tag}
    keys = {'A': (TS / 'access-key.txt').read_text().strip(), 'B': (TS / 'access-key2.txt').read_text().strip()}
    out = {'names': names, 'checks': []}

    def check(label, ok, detail=''):
        out['checks'].append({'check': label, 'ok': bool(ok), 'detail': str(detail)[:300]}); print('%-5s %-46s %s' % ('pass' if ok else 'FAIL', label, str(detail)[:100]), flush=True)

    admin = 'cd ~/relay-fleet && ./relay-admin '
    specs = {'A': ('0', '.in/access-key.record', '.in/ssh.pub'), 'B': ('1', '.in/access-key2.record', '.in/ssh2.pub')}
    try:
        for tag in 'AB':
            slot, rec, pub = specs[tag]
            done = host(admin + 'build --name %s --slot %s --release releases/%s --sha %s --key-record %s --ssh-pubkey %s --authkey .in/relay-tailscale-authkey.txt' % (names[tag], slot, args.sha, args.sha, rec, pub))
            check('build ' + names[tag], done.returncode == 0, (done.stderr or done.stdout)[-120:])
        t0 = time.time()
        for tag in 'AB':
            done = host(admin + 'start --name %s --authkey .in/relay-tailscale-authkey.txt' % names[tag])
            check('start ' + names[tag], done.returncode == 0 and '"active": true' in done.stdout, (done.stderr or done.stdout)[-120:])
        info = {tag: wait_join(names[tag]) for tag in 'AB'}
        check('both guests joined with their own identity', len({i['ip'] for i in info.values()}) == 2 and all(i['tags'] == ['tag:relay-beta'] for i in info.values()),
              {t: (i['dns'], i['ip']) for t, i in info.items()})
        check('two guests up at once in %.0fs' % (time.time() - t0), True)
        time.sleep(45)
        mem = host('free -m | sed -n 2p; for n in %s %s; do echo $n $(( $(cat /sys/fs/cgroup/system.slice/rlab-$n.service/memory.current) / 1048576 ))MiB; done; uptime' % (names['A'], names['B'])).stdout
        out['host_resources_two_guests'] = mem.strip(); print(mem.strip())
        prod = host('systemctl show relay-pwa -p MainPID --value; curl -s -o /dev/null -w %{http_code} http://127.0.0.1:4388/api/health').stdout.split()
        check('production unchanged with two guests running', prod == ['580301', '401'], prod)

        # ---- restart with probes: also proves identity and certificate persistence across a kill ----
        op_ip = run(['tailscale', '--socket=%s' % (TS / 'ts.sock'), 'ip', '-4']).stdout.strip()
        for tag, other in (('A', 'B'), ('B', 'A')):
            lines = ['ts %s 443 other-guest-pwa' % info[other]['ip'], 'ts %s 2222 other-guest-ssh' % info[other]['ip'], 'ts %s 22 operator-ssh' % op_ip, 'ts %s 443 operator-https' % op_ip,
                     'ip %s 3128 other-guest-local-proxy' % specs_ip(specs[other][0], 'guest'), 'ip %s 3128 other-slot-front' % specs_ip(specs[other][0], 'host'),
                     'ip %s 22 host-gateway-ssh' % specs_ip(specs[tag][0], 'host'), 'ip %s 3128 own-front-CONTROL' % specs_ip(specs[tag][0], 'host'), 'ip 1.1.1.1 443 direct-internet']
            probe = TS / ('probe-%s.txt' % tag); probe.write_text('\n'.join(lines) + '\n')
            run(['scp', '-q', str(probe), 'relay-do-v0:relay-fleet/.in/probe-%s.txt' % tag]); probe.unlink()
        for tag in 'AB': host(admin + 'stop --name %s' % names[tag])
        for tag in 'AB':
            done = host(admin + 'start --name %s --probe-file .in/probe-%s.txt' % (names[tag], tag))  # no auth key: the saved identity must carry the restart
            check('restart %s from saved identity' % names[tag], done.returncode == 0, (done.stderr or done.stdout)[-100:])
        after = {}
        for tag in 'AB':
            serial = '~/relay-fleet/guests/%s/serial.log' % names[tag]
            text = host('for i in $(seq 1 110); do grep -aq "RTS|PROBE done" %s && break; sleep 3; done; grep -a "RTS|" %s' % (serial, serial), timeout=500).stdout
            me = re.findall(r'RTS\|SELF: (\{.*\})', text)
            after[tag] = json.loads(me[-1]) if me else {}
            check('%s kept its identity across a kill' % tag, after[tag].get('dns', '').rstrip('.') == info[tag]['dns'] and after[tag].get('ips', [''])[0] == info[tag]['ip'], after[tag].get('dns'))
            probes = {m[0]: (int(m[1]), float(m[2])) for m in re.findall(r'RTS\|PROBE (\S+) \S+ \S+ rc=(\d+) secs=([\d.]+)', text)}
            out['probe_errors_' + tag] = dict(re.findall(r'RTS\|PROBE (\S+) ts \S+ rc=\d+ secs=[\d.]+ err=\[(.*?)\]', text))
            peers = re.findall(r'RTS\|PROBE peers=(\d+)', text)
            check('%s sees no other tailnet device' % tag, peers and int(peers[-1]) == 0, 'peers=%s' % (peers[-1] if peers else '?'))
            out['probes_' + tag] = probes
            for label, (rc, secs) in probes.items():
                if label.endswith('CONTROL'): check('%s probe %s (must connect)' % (tag, label), rc == 0, 'rc=%d' % rc)
                else: check('%s cannot reach %s' % (tag, label), rc != 0, 'rc=%d %.1fs' % (rc, secs))
            check('%s probes completed' % tag, 'RTS|PROBE done' in text)

        # ---- operator reaches each; credentials are independent ----
        if args.no_https:
            out['note'] = 'credential checks skipped (--no-https)'
            raise SystemExit_(0)
        jars = {}
        for tag in 'AB':
            dns = info[tag]['dns']
            for _ in range(24):
                if curl('https://%s/api/health' % dns) == '401': break
                time.sleep(5)
            jars[tag] = str(TS / ('jar-' + tag))
            check('%s: own access key signs in' % tag, login(dns, keys[tag], jars[tag]) == '200')
        other = {'A': 'B', 'B': 'A'}
        for tag in 'AB':
            check('%s refuses the other guest\'s access key' % tag, login(info[tag]['dns'], keys[other[tag]]) == '401')
            code = curl('https://%s/api/workspaces' % info[tag]['dns'], '-b', jars[other[tag]])
            check('%s refuses the other guest\'s session cookie' % tag, code in ('401', '403'), code)
        keyfile = {'A': TS / 'id_ed25519', 'B': TS / 'id2_ed25519'}
        for tag in 'AB':
            def ssh(identity, strict='accept-new', kh=None):
                return run(['ssh', '-i', str(identity), '-o', 'IdentitiesOnly=yes', '-o', 'UserKnownHostsFile=%s' % (kh or '/dev/null'), '-o', 'StrictHostKeyChecking=' + ('no' if kh is None else strict),
                            '-o', 'LogLevel=ERROR', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=20', '-o', 'ProxyCommand=tailscale --socket=%s nc %%h %%p' % (TS / 'ts.sock'), '-p', '2222',
                            'relay@' + info[tag]['dns'], 'hostname'], timeout=60)
            good = ssh(keyfile[tag]); bad = ssh(keyfile[other[tag]])
            check('%s accepts its own SSH key' % tag, good.returncode == 0 and good.stdout.strip() == names[tag], good.stdout.strip() or good.stderr[-80:])
            check('%s refuses the other guest\'s SSH key' % tag, bad.returncode != 0, bad.stderr.strip()[-80:])
        check('guests have different host keys', info['A']['fp'] != info['B']['fp'])
        out['host_resources_after_restart'] = host('free -m | sed -n 2p; for n in %s %s; do echo $n $(( $(cat /sys/fs/cgroup/system.slice/rlab-$n.service/memory.current) / 1048576 ))MiB; done' % (names['A'], names['B'])).stdout.strip()
        print(out['host_resources_after_restart'])
    except SystemExit_:
        pass
    finally:
        for tag in 'AB':
            host(admin + 'destroy --name %s' % names[tag])
            host(admin + 'net-up --slot 0 >/dev/null; true')
        host('sudo -n systemctl stop relay-egress-front-s1 2>/dev/null; true')
        left = host('ls ~/relay-fleet/guests; pgrep -c "[f]irecracker" || true').stdout.split()
        check('teardown left no guest or firecracker process', not any(n in left for n in names.values()) and left[-1:] == ['0'], left)
    out['ok'] = all(c['ok'] for c in out['checks'])
    Path(args.out).write_text(json.dumps(out, indent=2) + '\n')
    print('ISOLATION %s: %d/%d checks' % ('OK' if out['ok'] else 'FAILED', sum(c['ok'] for c in out['checks']), len(out['checks'])))
    return 0 if out['ok'] else 1


class SystemExit_(Exception):
    pass


def specs_ip(slot, which):
    base = 4 * int(slot)
    return '192.168.253.%d' % (base + (1 if which == 'host' else 2))


if __name__ == '__main__':
    sys.exit(main())
