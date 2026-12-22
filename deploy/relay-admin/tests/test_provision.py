"""Unit tests for relay-admin plan / provision / abandon / upgrade / rollback. Run without the host:

    python3 -m unittest discover -s deploy/relay-admin/tests -v

Every host interaction goes through a fake `sh()` and temp paths; the stage commands that would touch
images or systemd (net-up, build, start, stop, backup, switch_release) are replaced by fakes that model
their observable effects. No sudo, no network, no real fleet dir.
"""
import contextlib
import hashlib
import importlib.machinery
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import socket
import stat
import subprocess
import tempfile
import time
import unittest

HERE = Path(__file__).resolve().parent
SCRIPT = HERE.parent / 'relay-admin'
REPO_ALLOWLIST = HERE.parent.parent / 'guest-egress' / 'allowlist.txt'
AUTHKEY = 'tskey-auth-kUNITTESTSECRET0123456789'
RECORD = 'scrypt$16384$8$1$c2FsdHNhbHQ$UNITTESTRECORDHASHVALUE'
MIB = 2 ** 20


def load_module():
    loader = importlib.machinery.SourceFileLoader('relay_admin_under_test', str(SCRIPT))
    spec = importlib.util.spec_from_loader(loader.name, loader)
    module = importlib.util.module_from_spec(spec)
    loader.exec_module(module)
    return module


class FakeHost:
    """Answers the read-only probes and records every command (sudo flag included)."""

    def __init__(self, mod):
        self.mod = mod
        self.calls = []
        self.active_units = set()
        self.unit_mem = {}
        self.taps, self.nft_taps = set(), set()
        self.sudo_ok = True
        self.dpkg = 'Package: tailscale\nStatus: install ok installed\nPriority: optional\nVersion: 1.104.6\n\n'
        self.egress = {}  # `systemctl show relay-egress-core` properties

    def egress_running(self, allowlist, sha, managed=True):
        self.egress = {'LoadState': 'loaded', 'ActiveState': 'active', 'SubState': 'running', 'NRestarts': '0', 'User': 'relay-egress', 'Group': 'relaylab',
                       'Description': 'relay-egress-core (relay-admin egress-up v1)' if managed else '/usr/local/bin/node /usr/local/lib/relay-egress/core-proxy.mjs',
                       'DynamicUser': 'yes' if managed else 'no',
                       'Environment': 'PROXY_SOCKET=/run/relay-egress/core.sock PROXY_ALLOWLIST=%s%s' % (allowlist, ' RELAY_ALLOWLIST_SHA256=' + sha if managed else '')}

    def sh(self, *cmd, check=True, sudo=False, capture=True, **kw):
        cmd = list(cmd)
        self.calls.append((sudo, tuple(cmd)))
        out, rc = self.answer(cmd)
        if check and rc: self.mod.die('%s failed' % cmd[0])
        return subprocess.CompletedProcess(cmd, rc, out, '')

    def answer(self, c):
        if c[:3] == ['systemctl', 'show', 'relay-egress-core']: return ''.join('%s=%s\n' % kv for kv in self.egress.items()), 0
        if c[:2] == ['systemctl', 'is-active']: return ('active\n', 0) if c[2] in self.active_units else ('inactive\n', 3)
        if c[:2] == ['systemctl', 'list-units']: return ''.join('%s.service loaded active running x\n' % u for u in sorted(self.active_units) if u.startswith('rlab-')), 0
        if c[:2] == ['systemctl', 'show']:
            current, ceiling = self.unit_mem.get(c[2], (800 * MIB, 1450 * MIB)); return 'MemoryCurrent=%d\nMemoryMax=%d\n' % (current, ceiling), 0
        if c == ['systemctl', '--version']: return 'systemd 255 (255.4-1ubuntu8.18)\n+PAM +AUDIT\n', 0
        if c[0] == 'debugfs' and c[1] == '-R' and c[2] == 'cat /var/lib/dpkg/status': return self.dpkg, 0
        if c[0].endswith('/node'): return 'v22.18.0\n', 0
        if c[:2] == ['tailscale', 'version']: return '1.104.6\n  tailscale commit: abc\n', 0
        if c == ['true']: return '', 0 if self.sudo_ok else 1
        if c[:4] == ['ip', 'netns', 'exec', 'relaylab'] and c[4:] == ['ip', '-br', 'link']: return ''.join('%s UP\n' % t for t in sorted(self.taps)) + 'lo UNKNOWN\n', 0
        if c[:4] == ['ip', 'netns', 'exec', 'relaylab'] and 'list' in c:
            return 'table inet relaylab {\n' + ''.join('  iifname "%s" ip daddr != 192.168.253.1 drop # handle %d\n' % (t, i + 3) for i, t in enumerate(sorted(self.nft_taps))) + '}\n', 0
        if c[0] == 'test': return '', 0
        return '', 0  # anything else "succeeds" and stays in self.calls for assertions

    def mutating(self):
        """Commands that would change the host if run for real."""
        verbs = ('systemd-run', 'add', 'del', 'delete', 'stop', 'start', 'tuntap', 'set', 'rm', 'cp')
        return [(s, c) for s, c in self.calls if any(v in c for v in verbs) and c[:2] not in (('systemctl', 'is-active'), ('systemctl', 'show'), ('systemctl', 'list-units'))]


class Harness(unittest.TestCase):
    def setUp(self):
        self.mod = load_module()
        self.tmp = Path(tempfile.mkdtemp(prefix='ra'))
        self.addCleanup(shutil.rmtree, self.tmp, True)
        m, t = self.mod, self.tmp
        self.fake = FakeHost(m)
        m.sh = self.fake.sh
        m.FLEET = t / 'fleet'
        m.BASE = t / 'base'; m.BASE.mkdir()
        for name, size in ((m.BASE_ROOT, 8192 * MIB), ('inject.img', 128 * MIB), ('results.img', 512 * MIB)):
            with open(m.BASE / name, 'wb') as handle: handle.truncate(size)  # sparse
        m.ASSETS = t / 'assets'; m.ASSETS.mkdir()
        self.pins = {}
        for key, name in (('firecracker_sha256', m.FIRECRACKER), ('jailer_sha256', m.JAILER), ('kernel_sha256', m.KERNEL)):
            (m.ASSETS / name).write_bytes(name.encode()); self.pins[key] = hashlib.sha256(name.encode()).hexdigest()
        m.JAIL = t / 'jail'
        m.PROC_MEMINFO = t / 'meminfo'; self.set_mem(2509)
        m.PROC_LOADAVG = t / 'loadavg'; m.PROC_LOADAVG.write_text('0.34 0.15 0.09 1/476 1\n')
        m.OS_RELEASE = t / 'os-release'; m.OS_RELEASE.write_text('ID=ubuntu\nVERSION_ID="24.04"\n')
        m.CGROUP_ROOT = t / 'cgroup'; m.CGROUP_ROOT.mkdir(); (m.CGROUP_ROOT / 'cgroup.controllers').write_text('cpuset cpu io memory pids\n')
        m.NETNS_DIR = t / 'netns'; m.NETNS_DIR.mkdir()
        m.DEV_KVM = Path('/dev/null')  # a character device the test user can stat
        m.FC_GID = os.stat('/dev/null').st_gid; m.FC_UID = os.getuid()
        node = t / 'node'; node.write_text('#!/bin/sh\n'); node.chmod(0o755); m.NODE_BIN = str(node)
        m.EGRESS_LIB = t / 'egress'; m.EGRESS_LIB.mkdir(); (m.EGRESS_LIB / 'front-relay.mjs').write_text('//\n')
        self.sock_path = str(t / 'core.sock')
        self.sock = socket.socket(socket.AF_UNIX); self.sock.bind(self.sock_path); self.addCleanup(self.sock.close)
        m.which = lambda tool: '/usr/bin/' + tool
        m.disk_free_mib = lambda path: 24669
        m.host_cpu_count = lambda: 2
        m.host_uname = lambda: ('6.8.0-155-generic', 'x86_64')
        self.clock = [0.0]
        m._clock = lambda: self.clock[0]
        m._sleep = lambda s: self.clock.__setitem__(0, self.clock[0] + s)
        # release
        self.release = t / 'releases' / 'd26db2e'
        for rel, body in (('pwa/server.mjs', 'server'), ('relay', '#!/bin/sh\n'), ('deploy/relay-handoff', '#!/bin/sh\n'), ('package.json', '{}'), ('pwa/test/skip.mjs', 'x')):
            (self.release / rel).parent.mkdir(parents=True, exist_ok=True); (self.release / rel).write_text(body)
        # secrets in a private dir
        secrets_dir = t / '.in'; secrets_dir.mkdir(mode=0o700); os.chmod(secrets_dir, 0o700)
        (secrets_dir / 'access-key.record').write_text(RECORD + '\n')
        (secrets_dir / 'ssh.pub').write_text('ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIUNITTEST tester\n')
        (secrets_dir / 'authkey').write_text(AUTHKEY + '\n')
        allow = t / 'allowlist.txt'; shutil.copy(REPO_ALLOWLIST, allow)
        self.config = {
            'slot': 1,
            'release': {'dir': 'releases/d26db2e', 'label': 'd26db2e', 'tree_sha256': m.tree_digest(self.release)},
            'limits': {'vcpu': 1, 'guest_mem_mib': 1024, 'unit_mem_max_mib': 1450, 'cpu_quota_pct': 100, 'tasks_max': 256, 'disk_mib': 8192, 'runtime_sec': 3600},
            'reserve': {'host_mem_mib': 700, 'host_disk_mib': 8192, 'max_guests': 2, 'max_load1': 1.5},
            'egress': {'allowlist': 'allowlist.txt', 'allowlist_sha256': hashlib.sha256(allow.read_bytes()).hexdigest(), 'core_socket': self.sock_path},
            'host': dict(self.pins),
            'secrets': {'key_record': '.in/access-key.record', 'ssh_pubkey': '.in/ssh.pub', 'authkey': '.in/authkey'},
            'health_timeout_sec': 30,
        }
        self.cfg_path = t / 'beta.json'; self.write_config()
        self.fake.egress_running(str(allow), self.config['egress']['allowlist_sha256'])
        self.healthy = True
        self.install_stage_fakes()

    # ---- helpers ----
    def set_mem(self, mib): self.mod.PROC_MEMINFO.write_text('MemTotal: 4009000 kB\nMemAvailable: %d kB\n' % (mib * 1024))

    def write_config(self): self.cfg_path.write_text(json.dumps(self.config, indent=2))

    def install_stage_fakes(self):
        m, fake, test = self.mod, self.fake, self

        def net_up(args):
            n = m.slot_net(args.slot)
            (m.NETNS_DIR / m.NETNS).touch(); fake.taps.add(n['tap']); fake.nft_taps.add(n['tap']); fake.active_units.add(n['front_unit'])
            fake.calls.append((True, ('ip', 'tuntap', 'add', n['tap']))); print(json.dumps({'slot': args.slot, 'tap': n['tap']})); return 0

        def build(args):
            gdir = m.guest_dir(args.name)
            if gdir.exists(): m.die('guest exists: %s' % args.name)
            m.create_guest_dir(gdir, getattr(args, 'owner', None))
            if getattr(test, 'kill_during_build', False):
                test.kill_during_build = False; raise KeyboardInterrupt  # simulates the operator's process dying mid-build
            (gdir / 'root.img').write_bytes(b'\0' * 16)
            spec = {'schema_version': 1, 'name': args.name, 'slot': args.slot, 'sha': args.sha, 'net': {k: m.slot_net(args.slot)[k] for k in ('tap', 'host_ip', 'guest_ip', 'mac')},
                    'limits': args.limits, 'installed': [args.sha], 'known_good': [args.sha], 'provisioned_by': args.owner, 'release_meta': args.release_meta}
            m.save_spec(gdir, spec); print(json.dumps({'built': args.name, 'root_used': '1G'})); return 0

        def start(args):
            spec = m.load_spec(args.name); fake.active_units.add(m.unit(args.name))
            fake.calls.append((True, ('systemd-run', '--unit=' + m.unit(args.name))))
            health = 'RTS|HEALTH pwa=active code=200 ts=Running rel=%s work=0\n' % spec['sha'] if test.healthy else 'RTS|HEALTH pwa=failed code=000 ts=Running rel=%s work=0\n' % spec['sha']
            (m.guest_dir(args.name) / 'serial.log').write_text(
                'RTS|boot host=%s\nRTS|SSHFP: 256 SHA256:UnitTestFingerprintAbc123+/= root@%s (ED25519)\n'
                'RTS|SELF: {"host":"%s","dns":"%s.example-tailnet.ts.net.","tags":["tag:relay-beta"],"ips":["100.64.0.9"]}\n%s' % (args.name, args.name, args.name, args.name, health))
            print(json.dumps({'started': args.name, 'active': getattr(test, 'vmm_starts', True)})); return 0

        def stop(args):
            fake.active_units.discard(m.unit(args.name)); fake.calls.append((True, ('systemctl', 'stop', m.unit(args.name))))
            print(json.dumps({'stopped': args.name})); return 0

        m.cmd_net_up, m.cmd_build, m.cmd_start, m.cmd_stop = net_up, build, start, stop

    def run_cli(self, *argv, stdin=None):
        out, err = io.StringIO(), io.StringIO()
        self.mod.sys.stdin = stdin or io.StringIO('')
        code = None
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            try: code = self.mod.main(list(argv))
            except SystemExit as exit_: code = exit_.code
        return code, out.getvalue(), err.getvalue()

    def events(self, text): return [json.loads(line) for line in text.splitlines() if line.startswith('{')]

    def checks(self, text): return {e['id']: e for e in self.events(text) if e['event'] == 'check'}

    def provision(self, *extra): return self.run_cli('provision', '--config', str(self.cfg_path), '--name', 'relay-t1', '--json', *extra)

    def plan(self, *extra): return self.run_cli('plan', '--config', str(self.cfg_path), '--name', 'relay-t1', '--json', *extra)

    def ledger(self): return json.loads(self.mod.ledger_path('relay-t1').read_text())

    def tree(self): return sorted(str(p.relative_to(self.tmp)) for p in self.tmp.rglob('*'))


class PlanTests(Harness):
    def test_plan_lists_checks_and_exact_actions_without_mutation(self):
        before = self.tree()
        code, out, err = self.plan()
        self.assertEqual(code, 0, err + out)
        events = self.events(out)
        plan = [e for e in events if e['event'] == 'plan'][-1]
        self.assertTrue(plan['ok']); self.assertFalse(plan['mutating'])
        self.assertEqual(plan['stages'], ['validate', 'net-up', 'build', 'start', 'health', 'enroll-info'])
        self.assertEqual(plan['actions'], ['netns:create:relaylab', 'tap:create:rlab1', 'nft:add:rlab1', 'unit:start:relay-egress-front-s1', 'guest:create:relay-t1', 'unit:start:rlab-relay-t1'])
        checks = self.checks(out)
        for cid in ('name.format', 'name.collision', 'slot.collision', 'slot.stale', 'secrets.files', 'release.integrity', 'host.os', 'host.arch', 'host.kernel', 'host.python',
                    'host.node', 'host.tools', 'host.systemd', 'host.cgroup2', 'host.kvm', 'host.firecracker', 'host.jailer', 'host.kernel_image', 'host.base_image',
                    'tailscale.guest_version', 'egress.allowlist', 'egress.core', 'egress.unit', 'reserve.memory', 'reserve.disk', 'reserve.cpu'):
            self.assertEqual(checks[cid]['status'], 'pass', (cid, checks[cid]))
        self.assertEqual(checks['host.sudo']['status'], 'deferred')
        self.assertEqual(self.tree(), before, 'plan must not create files (no ledger, no lock, no fleet dir)')
        self.assertFalse([c for c in self.fake.calls if c[0]], 'plan must not use sudo')
        self.assertFalse(self.fake.mutating())
        self.assertNotIn(AUTHKEY, out + err)

    def test_plan_defers_root_only_checks(self):
        os.chmod(self.mod.ASSETS, 0)
        self.addCleanup(os.chmod, self.mod.ASSETS, 0o755)
        if os.access(self.mod.ASSETS / self.mod.FIRECRACKER, os.R_OK): self.skipTest('running as root')
        (self.mod.NETNS_DIR / 'relaylab').touch()
        code, out, _ = self.plan()
        checks = self.checks(out)
        self.assertEqual(code, 0)
        self.assertEqual(checks['host.firecracker']['status'], 'deferred')
        self.assertEqual(checks['slot.stale']['status'], 'deferred')
        plan = [e for e in self.events(out) if e['event'] == 'plan'][-1]
        self.assertIn('host.firecracker', plan['deferred'])
        self.assertIn('tap:create:rlab1', plan['actions'])  # unknown tap state is listed as a possible change
        self.assertFalse([c for c in self.fake.calls if c[0]])

    def test_human_output(self):
        code, out, _ = self.run_cli('plan', '--config', str(self.cfg_path), '--name', 'relay-t1')
        self.assertEqual(code, 0)
        self.assertIn('[pass]', out); self.assertIn('will change: create tap rlab1', out)


class ConfigTests(Harness):
    def expect_config_error(self, fragment):
        code, out, _ = self.plan()
        self.assertEqual(code, 2)
        errors = [e['detail'] for e in self.events(out) if e['event'] == 'check' and e['id'] == 'config.schema']
        self.assertTrue(any(fragment in e for e in errors), errors)
        self.assertNotIn(AUTHKEY, out)

    def test_unknown_key(self):
        self.config['limits']['gpu'] = 1; self.write_config(); self.expect_config_error('unknown config key: limits.gpu')

    def test_inline_secret_refused(self):
        self.config['secrets']['authkey'] = AUTHKEY; self.write_config(); self.expect_config_error('inline secret')

    def test_missing_binary_pin(self):
        del self.config['host']['jailer_sha256']; self.write_config(); self.expect_config_error('host.jailer_sha256')

    def test_slot_zero_and_bool_and_overhead(self):
        self.config['slot'] = 0; self.write_config(); self.expect_config_error('slot must be between 1')
        self.config['slot'] = True; self.write_config(); self.expect_config_error('slot must be an integer')
        self.config['slot'] = 1; self.config['limits']['unit_mem_max_mib'] = 1100; self.write_config(); self.expect_config_error('VMM overhead')

    def test_not_json(self):
        self.cfg_path.write_text('slot = 1'); self.expect_config_error('not valid JSON')

    def test_example_config_fails_closed_until_pins_are_filled(self):
        _, _, errors = self.mod.load_config(HERE.parent / 'provision.example.json')
        self.assertTrue(errors)
        self.assertTrue(all('sha256 hex digest' in e for e in errors), errors)  # only the placeholder pins are wrong

    def test_bad_name(self):
        code, _, err = self.run_cli('plan', '--config', str(self.cfg_path), '--name', 'Bad_Name', '--json')
        self.assertNotEqual(code, 0); self.assertIn('invalid guest name', err)


class ValidationTests(Harness):
    def test_name_collision_with_unowned_guest(self):
        gdir = self.mod.guest_dir('relay-t1'); gdir.mkdir(parents=True)
        code, out, _ = self.plan()
        self.assertEqual(code, 2)
        self.assertEqual(self.checks(out)['name.collision']['status'], 'fail')

    def test_name_with_retained_backups_is_refused(self):
        (self.mod.FLEET / 'backups' / 'relay-t1').mkdir(parents=True)
        code, out, _ = self.plan()
        self.assertEqual(code, 2); self.assertIn('retained backups', self.checks(out)['name.collision']['detail'])

    def test_slot_collision(self):
        other = self.mod.guest_dir('relay-other'); other.mkdir(parents=True)
        (other / 'spec.json').write_text(json.dumps({'name': 'relay-other', 'slot': 1}))
        code, out, _ = self.plan()
        self.assertEqual(code, 2); self.assertIn('relay-other', self.checks(out)['slot.collision']['detail'])

    def test_stale_slot_refused_unless_adopted(self):
        self.fake.active_units.add('relay-egress-front-s1')
        code, out, _ = self.plan()
        self.assertEqual(code, 2); self.assertEqual(self.checks(out)['slot.stale']['status'], 'fail')
        code, out, _ = self.plan('--adopt-stale-slot')
        self.assertEqual(code, 0); self.assertEqual(self.checks(out)['slot.stale']['status'], 'warn')

    def test_missing_kvm(self):
        self.mod.DEV_KVM = self.tmp / 'no-kvm'
        code, out, _ = self.plan()
        self.assertEqual(code, 2)
        self.assertEqual(self.checks(out)['host.kvm']['status'], 'fail'); self.assertIn('no fallback', self.checks(out)['host.kvm']['detail'])

    def test_kvm_wrong_group(self):
        self.mod.FC_GID = self.mod.FC_GID + 1
        code, out, _ = self.plan()
        self.assertEqual(code, 2); self.assertEqual(self.checks(out)['host.kvm']['status'], 'fail')

    def test_insufficient_memory_reserve_refuses_admission(self):
        self.set_mem(1800)  # 1800 - 1450 = 350 < 700
        code, out, _ = self.provision('--yes')
        self.assertEqual(code, 2)
        self.assertIn('admission refused', self.checks(out)['reserve.memory']['detail'])
        self.assertFalse(self.mod.ledger_path('relay-t1').exists(), 'a refused provision leaves no ledger')
        self.assertFalse(self.fake.mutating())

    def test_running_guests_count_against_reserve(self):
        self.fake.active_units |= {'rlab-relay-a', 'rlab-relay-b'}
        self.fake.unit_mem = {'rlab-relay-a': (700 * MIB, 1450 * MIB), 'rlab-relay-b': (700 * MIB, 1450 * MIB)}
        code, out, _ = self.plan()
        checks = self.checks(out)
        self.assertEqual(code, 2)
        self.assertEqual(checks['reserve.cpu']['status'], 'fail')     # 3 guests > max_guests 2
        self.assertEqual(checks['reserve.memory']['status'], 'fail')  # 2509 - 2*750 - 1450 < 700

    def test_insufficient_disk_reserve(self):
        self.mod.disk_free_mib = lambda path: 12000
        code, out, _ = self.plan()
        self.assertEqual(code, 2); self.assertEqual(self.checks(out)['reserve.disk']['status'], 'fail')

    def test_bad_tree_checksum(self):
        (self.release / 'pwa' / 'server.mjs').write_text('tampered')
        code, out, _ = self.plan()
        self.assertEqual(code, 2); self.assertIn('does not match the pinned', self.checks(out)['release.integrity']['detail'])

    def test_unpinned_release_without_manifest_fails_closed(self):
        del self.config['release']['tree_sha256']; self.write_config()
        code, out, _ = self.plan()
        detail = self.checks(out)['release.integrity']['detail']
        self.assertEqual(code, 2); self.assertIn('verify this release out of band', detail); self.assertIn(self.mod.tree_digest(self.release), detail)

    def test_firecracker_hash_mismatch(self):
        (self.mod.ASSETS / self.mod.FIRECRACKER).write_bytes(b'other build')
        code, out, _ = self.plan()
        self.assertEqual(code, 2); self.assertEqual(self.checks(out)['host.firecracker']['status'], 'fail')

    def test_old_guest_tailscale(self):
        self.fake.dpkg = 'Package: tailscale\nStatus: install ok installed\nVersion: 1.60.0\n'
        code, out, _ = self.plan()
        self.assertEqual(code, 2); self.assertEqual(self.checks(out)['tailscale.guest_version']['status'], 'fail')

    def test_egress_core_not_running_and_allowlist_drift(self):
        os.unlink(self.sock_path)
        (self.tmp / 'allowlist.txt').write_text('[x]\nexample.com\n')
        code, out, _ = self.plan()
        checks = self.checks(out)
        self.assertEqual(code, 2)
        self.assertIn('not running', checks['egress.core']['detail'])
        self.assertIn('relay-admin egress-up', checks['egress.core']['detail'])
        self.assertIn('pinned egress.allowlist_sha256', checks['egress.allowlist']['detail'])

    def test_running_core_with_another_allowlist_fails(self):
        self.fake.egress_running('/usr/local/lib/relay-egress/allowlist.txt', 'f' * 64)
        code, out, _ = self.plan()
        self.assertEqual(code, 2)
        self.assertEqual(self.checks(out)['egress.unit']['status'], 'fail'); self.assertIn('--restart', self.checks(out)['egress.unit']['detail'])

    def test_unmanaged_core_is_a_warning(self):
        self.fake.egress_running('/usr/local/lib/relay-egress/allowlist.txt', None, managed=False)
        code, out, _ = self.plan()
        self.assertEqual(code, 0)
        self.assertEqual(self.checks(out)['egress.unit']['status'], 'warn')
        self.assertIn('egress.unit', [e for e in self.events(out) if e['event'] == 'plan'][-1]['warnings'])

    def test_core_code_pin(self):
        (self.mod.EGRESS_LIB / 'core-proxy.mjs').write_text('// core\n')
        self.config['egress']['core_proxy_sha256'] = hashlib.sha256(b'// core\n').hexdigest(); self.write_config()
        self.assertEqual(self.checks(self.plan()[1])['egress.core_code']['status'], 'pass')
        self.config['egress']['core_proxy_sha256'] = '0' * 64; self.write_config()
        code, out, _ = self.plan()
        self.assertEqual(code, 2); self.assertEqual(self.checks(out)['egress.core_code']['status'], 'fail')

    def test_world_readable_authkey_refused(self):
        os.chmod(self.tmp / '.in', 0o755); os.chmod(self.tmp / '.in' / 'authkey', 0o644)
        code, out, _ = self.plan()
        self.assertEqual(code, 2); self.assertIn('authkey: readable by group/other', self.checks(out)['secrets.files']['detail'])
        self.assertNotIn(AUTHKEY, out)

    def test_wrong_os_and_cgroup_v1(self):
        self.mod.OS_RELEASE.write_text('ID=debian\nVERSION_ID="12"\n')
        os.unlink(self.mod.CGROUP_ROOT / 'cgroup.controllers')
        code, out, _ = self.plan()
        checks = self.checks(out)
        self.assertEqual(code, 2); self.assertEqual(checks['host.os']['status'], 'fail'); self.assertEqual(checks['host.cgroup2']['status'], 'fail')


class ManifestTests(Harness):
    def write_manifest(self, commit='d26db2e0123456789abcdef0123456789abcdef0', drop=None):
        files = {rel: self.mod.file_sha256(self.release / rel) for rel in self.mod.installable_files(self.release) if rel != drop}
        doc = {'version': '0.14.0-beta.1', 'git_sha': commit, 'protocol_version': 3, 'handoff_schema': 2, 'files': files}
        path = self.release / 'release-manifest.json'; path.write_text(json.dumps(doc)); return path

    def test_valid_manifest_is_consumed_and_recorded(self):
        self.write_manifest()
        v = self.mod.verify_release(self.release, 'd26db2e')
        self.assertEqual(v['status'], 'pass', v); self.assertEqual(v['integrity'], 'manifest')
        self.assertEqual(v['meta']['protocol_version'], 3); self.assertNotIn('files', v['meta'])

    def test_manifest_checksum_mismatch(self):
        self.write_manifest(); (self.release / 'relay').write_text('changed')
        v = self.mod.verify_release(self.release, 'd26db2e')
        self.assertEqual(v['status'], 'fail'); self.assertIn('checksum mismatch relay', v['detail'])

    def test_uncovered_files_need_a_matching_tree_pin(self):
        self.write_manifest(drop='package.json')
        v = self.mod.verify_release(self.release, 'd26db2e')
        self.assertEqual(v['status'], 'fail'); self.assertIn('not covered by the manifest: package.json', v['detail'])
        self.assertEqual(self.mod.verify_release(self.release, 'd26db2e', tree_pin='0' * 64)['status'], 'fail')
        v = self.mod.verify_release(self.release, 'd26db2e', tree_pin=self.mod.tree_digest(self.release))
        self.assertEqual((v['status'], v['integrity']), ('pass', 'manifest+tree-pin'), v)

    def test_handoff_pack_manifest_shape(self):
        """Shape written by relay_lib/helper_release.py build_manifest: CLI/helper files only, git_dirty, state_schema dict."""
        files = {rel: self.mod.file_sha256(self.release / rel) for rel in ('relay', 'deploy/relay-handoff')}
        doc = {'schema_version': 1, 'name': '@x/relay-cli', 'version': '0.14.0', 'git_sha': 'd26db2e0123456789abcdef0123456789abcdef0', 'git_dirty': False,
               'helper_protocol': 2, 'helper_version': '2.1', 'state_schema': {'controller': 3, 'transfer': 2}, 'files': files}
        (self.release / 'release-manifest.json').write_text(json.dumps(doc))
        v = self.mod.verify_release(self.release, 'd26db2e', tree_pin=self.mod.tree_digest(self.release))
        self.assertEqual(v['status'], 'pass', v)
        self.assertEqual((v['meta']['helper_protocol'], v['meta']['state_schema']), (2, {'controller': 3, 'transfer': 2}))
        doc['git_dirty'] = True; (self.release / 'release-manifest.json').write_text(json.dumps(doc))
        self.assertIn('uncommitted changes', self.mod.verify_release(self.release, 'd26db2e', tree_pin=self.mod.tree_digest(self.release))['detail'])

    def test_manifest_commit_must_match_label(self):
        self.write_manifest(commit='abcdef0123456789abcdef0123456789abcdef01')
        self.assertIn('does not match release label', self.mod.verify_release(self.release, 'd26db2e')['detail'])

    def test_manifest_pin(self):
        path = self.write_manifest()
        good = hashlib.sha256(path.read_bytes()).hexdigest()
        self.assertEqual(self.mod.verify_release(self.release, 'd26db2e', manifest_pin=good)['integrity'], 'manifest+pin')
        self.assertEqual(self.mod.verify_release(self.release, 'd26db2e', manifest_pin='0' * 64)['status'], 'fail')

    def test_manifest_wins_over_tree_pin(self):
        self.write_manifest(); (self.release / 'relay').write_text('changed')
        tree = self.mod.tree_digest(self.release)
        self.assertEqual(self.mod.verify_release(self.release, 'd26db2e', tree_pin=tree)['status'], 'fail')

    def test_tree_digest_definition(self):
        lines = ''.join('%s  %s\n' % (hashlib.sha256((self.release / r).read_bytes()).hexdigest(), r) for r in ('deploy/relay-handoff', 'package.json', 'pwa/server.mjs', 'relay'))
        self.assertEqual(self.mod.tree_digest(self.release), hashlib.sha256(lines.encode()).hexdigest())  # pwa/test is skipped like add_tree


class AllowlistTests(Harness):
    def test_repo_allowlist_passes(self):
        entries, problems = self.mod.check_allowlist(REPO_ALLOWLIST.read_text())
        self.assertEqual(problems, []); self.assertGreater(entries, 3)

    def test_broad_entries_refused(self):
        for line in ('re:^.*$', 're:^a|b$', 're:derp\\.tailscale\\.com', 're:^[a-z]+$', '10.0.0.1', 'Example.COM'):
            _, problems = self.mod.check_allowlist('[g]\n%s\n' % line)
            self.assertTrue(problems, line)


class ProvisionTests(Harness):
    def test_authorization_required_without_yes(self):
        code, out, _ = self.provision()
        self.assertEqual(code, 3)
        result = self.events(out)[-1]
        self.assertTrue(result['authorization_required']); self.assertIn('unit:start:rlab-relay-t1', result['actions'])
        self.assertFalse(self.mod.ledger_path('relay-t1').exists())
        self.assertFalse(self.fake.mutating())

    def test_full_provision_then_idempotent_rerun(self):
        code, out, err = self.provision('--yes')
        self.assertEqual(code, 0, err + out)
        events = self.events(out)
        stages = [(e['stage'], e['state']) for e in events if e['event'] == 'stage' and e['state'] != 'start']
        self.assertEqual(stages, [('validate', 'done'), ('net-up', 'done'), ('build', 'done'), ('start', 'done'), ('health', 'done'), ('enroll-info', 'done')])
        enroll = [e for e in events if e['event'] == 'enroll-info'][0]
        self.assertEqual(enroll['ssh']['host_key_fingerprint'], 'SHA256:UnitTestFingerprintAbc123+/=')
        self.assertEqual(enroll['pwa_url'], 'https://relay-t1.example-tailnet.ts.net/')
        self.assertIn('the Tailscale auth key', enroll['never_send'])
        self.assertNotIn('100.64.0.9', out, 'enroll-info must not print tailnet IPs')
        ledger = self.ledger()
        self.assertTrue(ledger['complete'])
        self.assertEqual({k: v['created'] for k, v in ledger['resources'].items()}, {'netns': True, 'tap': True, 'nft': True, 'front': True, 'guest_dir': True, 'unit': True})
        self.assertEqual(self.mod.read_marker(self.mod.guest_dir('relay-t1')), ledger['ledger_id'])
        # second invocation: nothing to authorize, nothing to change
        calls = len(self.fake.mutating())
        code, out, err = self.provision()
        self.assertEqual(code, 0, err + out)
        states = {e['stage']: e['state'] for e in self.events(out) if e['event'] == 'stage' and e['state'] != 'start'}
        self.assertEqual(states['net-up'], 'skip'); self.assertEqual(states['build'], 'skip'); self.assertEqual(states['start'], 'skip')
        self.assertEqual(len(self.fake.mutating()), calls)
        self.assertEqual(len(self.ledger()['invocations']), 2)

    def test_interrupted_build_resumes(self):
        self.kill_during_build = True
        with self.assertRaises(KeyboardInterrupt): self.provision('--yes')
        ledger = self.ledger()
        self.assertEqual(ledger['stages']['build']['state'], 'interrupted')
        self.assertEqual(ledger['resources']['guest_dir']['created'], 'pending')
        self.assertTrue(self.mod.guest_dir('relay-t1').exists())  # the partial dir with our marker
        code, out, _ = self.plan()
        plan = [e for e in self.events(out) if e['event'] == 'plan'][-1]
        # plan cannot see the tap or firewall without root, so it lists them as possible changes
        self.assertEqual(plan['actions'], ['tap:create:rlab1', 'nft:add:rlab1', 'guest:rebuild:relay-t1', 'guest:create:relay-t1', 'unit:start:rlab-relay-t1'])
        resume = [e for e in self.events(out) if e['event'] == 'resume'][0]
        self.assertEqual(resume['interrupted'], ['build'])
        code, out, err = self.provision('--yes')
        self.assertEqual(code, 0, err + out)
        self.assertTrue(self.ledger()['complete'])
        self.assertTrue((self.mod.guest_dir('relay-t1') / 'spec.json').is_file())

    def test_mismatched_config_on_resume_is_refused(self):
        self.healthy = False
        code, out, _ = self.provision('--yes')
        self.assertEqual(code, 1)
        self.assertEqual(self.events(out)[-1]['failed_stage'], 'health')
        before = self.mod.ledger_path('relay-t1').read_text()
        self.config['limits']['tasks_max'] = 512; self.write_config()
        code, out, _ = self.provision('--yes')
        self.assertEqual(code, 2)
        self.assertEqual(self.checks(out)['config.resume']['status'], 'fail')
        self.assertEqual(self.mod.ledger_path('relay-t1').read_text(), before, 'a refused resume must not touch the ledger')

    def test_failed_health_resumes_with_same_config(self):
        self.healthy = False
        self.assertEqual(self.provision('--yes')[0], 1)
        self.assertEqual(self.ledger()['stages']['health']['state'], 'failed')
        # the guest recovers (e.g. tailnet join finished); rerun re-checks health without rebuilding or restarting
        serial = self.mod.guest_dir('relay-t1') / 'serial.log'
        serial.write_text(serial.read_text() + 'RTS|HEALTH pwa=active code=200 ts=Running rel=d26db2e work=0\n')
        code, out, err = self.provision()
        self.assertEqual(code, 0, err + out)
        self.assertTrue(self.ledger()['complete'])

    def test_vmm_failure_stops_only_its_own_unit(self):
        self.vmm_starts = False
        self.fake.active_units.add('rlab-relay-other'); self.fake.unit_mem['rlab-relay-other'] = (1450 * MIB, 1450 * MIB)
        self.set_mem(3500)
        code, out, _ = self.provision('--yes')
        self.assertEqual(code, 1)
        self.assertEqual(self.events(out)[-1]['failed_stage'], 'start')
        stops = [c for s, c in self.fake.calls if c[:2] == ('systemctl', 'stop')]
        self.assertEqual(stops, [('systemctl', 'stop', 'rlab-relay-t1')])
        self.assertIn('rlab-relay-other', self.fake.active_units)
        self.assertTrue((self.mod.guest_dir('relay-t1') / 'root.img').exists(), 'disks are kept for diagnosis')

    def test_unauthorized_change_aborts_stage(self):
        ledger = {'name': 'relay-t1', 'ledger_id': 'x', 'stages': {}, 'resources': {}, 'invocations': []}
        cfg, _, errors = self.mod.load_config(self.cfg_path)
        self.assertEqual(errors, [])
        self.mod.FLEET.mkdir(parents=True)
        with self.assertRaises(self.mod.StageError) as caught:
            self.mod.stage_net_up(cfg, 'relay-t1', ledger, {'tap:create:rlab1'}, {})
        self.assertIn('not authorized', str(caught.exception))
        self.assertNotIn(('ip', 'tuntap', 'add', 'rlab1'), [c for _, c in self.fake.calls])

    def test_lock_held_by_another_operation(self):
        import fcntl
        self.mod.FLEET.mkdir(parents=True)
        fd = os.open(str(self.mod.FLEET / '.lock'), os.O_RDWR | os.O_CREAT, 0o600)
        self.addCleanup(os.close, fd)
        fcntl.flock(fd, fcntl.LOCK_EX)
        code, _, err = self.provision('--yes')
        self.assertEqual(code, 4); self.assertIn('holds', err)

    def test_no_secrets_in_ledger_stdout_or_stderr(self):
        for mode in ('--json', None):
            args = ['provision', '--config', str(self.cfg_path), '--name', 'relay-t1', '--yes'] + ([mode] if mode else [])
            code, out, err = self.run_cli(*args)
            self.assertEqual(code, 0, err + out)
            for blob in (out, err, self.mod.ledger_path('relay-t1').read_text()):
                self.assertNotIn(AUTHKEY, blob); self.assertNotIn(RECORD, blob); self.assertNotIn('tskey-', blob); self.assertNotIn('scrypt$', blob)
        self.assertEqual(stat.S_IMODE(os.stat(self.mod.ledger_path('relay-t1')).st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(os.stat(self.mod.ledger_dir()).st_mode), 0o700)

    def test_redaction_of_die_messages(self):
        def leaky(args): self.mod.die('debugfs said tskey-auth-LEAKED123 scrypt$abc')
        self.mod.cmd_net_up = leaky
        code, out, _ = self.provision('--yes')
        self.assertEqual(code, 1)
        self.assertNotIn('LEAKED123', out); self.assertNotIn('LEAKED123', self.mod.ledger_path('relay-t1').read_text())


class AbandonTests(Harness):
    def test_cleanup_removes_only_resources_this_provision_created(self):
        # a pre-existing (adopted) tap and an unrelated guest on another slot
        (self.mod.NETNS_DIR / 'relaylab').touch(); self.fake.taps.add('rlab1')
        other = self.mod.guest_dir('relay-other'); other.mkdir(parents=True)
        (other / 'spec.json').write_text(json.dumps({'name': 'relay-other', 'slot': 2})); (other / 'root.img').write_bytes(b'tenant data')
        self.fake.active_units.add('rlab-relay-other'); self.fake.unit_mem['rlab-relay-other'] = (1450 * MIB, 1450 * MIB)
        self.set_mem(3500)
        self.healthy = False
        code, out, err = self.provision('--yes', '--adopt-stale-slot')
        self.assertEqual(code, 1, err + out)
        res = self.ledger()['resources']
        self.assertEqual(res['tap'], {'name': 'rlab1', 'created': False, 'adopted': True})
        self.assertEqual(res['netns']['created'], False)
        code, out, err = self.run_cli('abandon', '--name', 'relay-t1', '--json')
        self.assertEqual(code, 3, 'abandon needs authorization too')
        code, out, err = self.run_cli('abandon', '--name', 'relay-t1', '--json', '--yes')
        self.assertEqual(code, 0, err + out)
        result = self.events(out)[-1]
        self.assertEqual(result['removed'], ['unit:stop:rlab-relay-t1', 'guest:remove:relay-t1', 'unit:stop:relay-egress-front-s1', 'nft:delete:rlab1'])
        self.assertTrue(any('rlab1 (adopted)' in k for k in result['kept']))
        cmds = [c for _, c in self.fake.calls]
        self.assertNotIn(('ip', 'netns', 'exec', 'relaylab', 'ip', 'link', 'del', 'rlab1'), cmds)
        self.assertIn(('ip', 'netns', 'exec', 'relaylab', 'nft', 'delete', 'rule', 'inet', 'relaylab', 'input', 'handle', '3'), cmds)
        self.assertFalse(any(c[:2] == ('ip', 'netns') and 'del' in c and c[-1] == 'relaylab' for c in cmds), 'the shared netns is never removed')
        self.assertFalse(self.mod.guest_dir('relay-t1').exists())
        self.assertEqual((other / 'root.img').read_bytes(), b'tenant data')
        self.assertIn('rlab-relay-other', self.fake.active_units)
        self.assertFalse(self.mod.ledger_path('relay-t1').exists())
        self.assertEqual(len(list((self.mod.ledger_dir() / 'archive').glob('relay-t1.abandoned.*.json'))), 1)

    def test_abandon_refuses_handed_over_guest(self):
        self.assertEqual(self.provision('--yes')[0], 0)
        code, _, err = self.run_cli('abandon', '--name', 'relay-t1', '--yes')
        self.assertEqual(code, 2); self.assertIn('handed over', err)
        self.assertTrue(self.mod.guest_dir('relay-t1').exists())

    def test_abandon_keeps_guest_dir_it_does_not_own(self):
        self.healthy = False
        self.assertEqual(self.provision('--yes')[0], 1)
        (self.mod.guest_dir('relay-t1') / self.mod.OWNER_MARKER).write_text('someone-else\n')
        code, out, _ = self.run_cli('abandon', '--name', 'relay-t1', '--yes', '--json')
        self.assertEqual(code, 0)
        self.assertTrue(self.mod.guest_dir('relay-t1').exists())
        self.assertTrue(any('not created by this provision' in k for k in self.events(out)[-1]['kept']))

    def test_abandon_without_ledger(self):
        code, _, err = self.run_cli('abandon', '--name', 'relay-t1', '--yes')
        self.assertEqual(code, 2); self.assertIn('no provision ledger', err)


class UpgradeTests(Harness):
    def setUp(self):
        super().setUp()
        self.assertEqual(self.provision('--yes')[0], 0)
        self.switched = []
        self.mod.switch_release = lambda spec, gdir, label, release=None: self.switched.append((label, release is not None))
        self.mod.require_stopped = lambda name: self.mod.guest_dir(name)
        self.mod.cmd_backup = lambda args: print(json.dumps({'backup': str(self.mod.FLEET / 'backups' / args.name / 'T'), 'verified': True})) or 0
        self.next_rel = self.tmp / 'releases' / 'e4f5a6b'
        shutil.copytree(self.release, self.next_rel)
        (self.next_rel / 'pwa' / 'server.mjs').write_text('server v2')
        self.pin = self.mod.tree_digest(self.next_rel)
        start = self.mod.cmd_start

        def start_on_unit_release(args):  # the fake guest reports whatever release the spec now points at
            start(args)
            if not self.new_release_healthy and self.mod.load_spec(args.name)['sha'] == 'e4f5a6b':
                serial = self.mod.guest_dir(args.name) / 'serial.log'
                serial.write_text(serial.read_text().replace('pwa=active code=200', 'pwa=failed code=000'))
            return 0
        self.mod.cmd_start = start_on_unit_release
        self.new_release_healthy = True

    def upgrade(self, *extra):
        return self.run_cli('upgrade', '--name', 'relay-t1', '--release', str(self.next_rel), '--sha', 'e4f5a6b', '--tree-sha256', self.pin, '--json', *extra)

    def test_distinct_release_upgrade_with_drain_backup_and_health(self):
        code, out, err = self.upgrade('--yes')
        self.assertEqual(code, 0, err + out)
        result = self.events(out)[-1]
        self.assertTrue(result['ok']); self.assertTrue(result['health']['release_verified'])
        self.assertTrue(result['backup'].endswith('/T'))
        drain = [e for e in self.events(out) if e['event'] == 'drain'][0]
        self.assertTrue(drain['drained'])
        spec = self.mod.load_spec('relay-t1')
        self.assertEqual((spec['sha'], spec['previous']), ('e4f5a6b', 'd26db2e'))
        self.assertEqual(spec['known_good'], ['d26db2e', 'e4f5a6b'])
        self.assertEqual(self.switched, [('e4f5a6b', True)])

    def test_same_release_is_refused(self):
        code, _, err = self.run_cli('upgrade', '--name', 'relay-t1', '--release', str(self.release), '--sha', 'd26db2e', '--tree-sha256', self.mod.tree_digest(self.release), '--yes')
        self.assertNotEqual(code, 0); self.assertIn('distinct release', err)

    def test_unverified_release_is_refused(self):
        code, _, err = self.run_cli('upgrade', '--name', 'relay-t1', '--release', str(self.next_rel), '--sha', 'e4f5a6b', '--yes')
        self.assertEqual(code, 2); self.assertIn('out of band', err)
        self.assertEqual(self.switched, [])

    def test_busy_guest_is_not_drained(self):
        serial = self.mod.guest_dir('relay-t1') / 'serial.log'
        serial.write_text(serial.read_text() + 'RTS|HEALTH pwa=active code=200 ts=Running rel=d26db2e work=2\n')
        code, _, err = self.upgrade('--yes')
        self.assertEqual(code, 2); self.assertIn('not verifiably drained', err)
        self.assertEqual(self.switched, []); self.assertIn('rlab-relay-t1', self.fake.active_units)

    def test_stale_health_stream_is_not_drained(self):
        serial = self.mod.guest_dir('relay-t1') / 'serial.log'
        old = time.time() - 600; os.utime(serial, (old, old))
        code, _, err = self.upgrade('--yes')
        self.assertEqual(code, 2); self.assertIn('stale', err)

    def test_upgrade_needs_authorization(self):
        code, out, _ = self.upgrade()
        self.assertEqual(code, 3); self.assertEqual(self.switched, [])
        self.assertIn('rlab-relay-t1', self.fake.active_units)

    def test_unhealthy_upgrade_rolls_back_to_previous_release(self):
        self.new_release_healthy = False
        code, out, err = self.upgrade('--yes', '--health-timeout', '30')
        self.assertEqual(code, 1, err + out)
        result = self.events(out)[-1]
        self.assertTrue(result['rolled_back']); self.assertEqual(result['failed_release'], 'e4f5a6b')
        self.assertTrue(result['health_after_rollback']['healthy'])
        self.assertIn('not automatic', result['data_restore'])
        self.assertEqual(self.switched, [('e4f5a6b', True), ('d26db2e', False)])
        spec = self.mod.load_spec('relay-t1')
        self.assertEqual(spec['sha'], 'd26db2e'); self.assertNotIn('e4f5a6b', spec['known_good'])

    def test_explicit_rollback(self):
        self.assertEqual(self.upgrade('--yes')[0], 0)
        code, out, err = self.run_cli('rollback', '--name', 'relay-t1', '--yes', '--json')
        self.assertEqual(code, 0, err + out)
        self.assertEqual(self.mod.load_spec('relay-t1')['sha'], 'd26db2e')
        self.assertEqual(self.switched[-1], ('d26db2e', False))
        code, _, err = self.run_cli('rollback', '--name', 'relay-t1', '--to', 'cafebabe', '--yes')
        self.assertEqual(code, 2); self.assertIn('not recorded as known good', err)


class CompatibilityTests(Harness):
    def test_legacy_spec_uses_historical_defaults(self):
        spec = {'net': {'tap': 'rlab0', 'mac': 'AA:FC:00:00:00:02'}}
        machine = self.mod.firecracker_config(spec)['machine-config']
        self.assertEqual((machine['vcpu_count'], machine['mem_size_mib']), (1, 1024))
        self.assertEqual(self.mod.spec_limits(spec)['unit_mem_max_mib'], 1450)

    def test_provisioned_limits_reach_firecracker(self):
        spec = {'net': {'tap': 'rlab1', 'mac': 'x'}, 'limits': {'vcpu': 2, 'guest_mem_mib': 768}}
        machine = self.mod.firecracker_config(spec)['machine-config']
        self.assertEqual((machine['vcpu_count'], machine['mem_size_mib']), (2, 768))

    def test_health_line_carries_release_and_work(self):
        script = self.mod.boot_script('relay-x', 'd26db2e')
        self.assertIn('rel=$(basename', script); self.assertIn("work=$(pgrep -u relay -c -f 'app-server|relay-handoff')", script)


if __name__ == '__main__':
    unittest.main()
