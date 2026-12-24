"""Unit tests for relay-admin egress-up / egress-status and stage-release. Run without the host:

    python3 -m unittest discover -s deploy/relay-admin/tests -v

egress: every host command goes through the fake sh() from test_provision (systemd-run, systemctl, sudo probes are
modelled, never executed). stage-release: a real throwaway Git repository and the real relay_lib/helper_release.py.
"""
import hashlib
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import unittest

from test_provision import AUTHKEY, Harness, FakeHost, REPO_ALLOWLIST

REPO = Path(__file__).resolve().parents[3]
CORE = REPO / 'deploy' / 'guest-egress' / 'core-proxy.mjs'


class EgressFake(FakeHost):
    """Adds the egress unit lifecycle: systemd-run creates the socket and the unit, stop removes them."""

    def __init__(self, mod, socket_path):
        super().__init__(mod)
        self.socket_path = socket_path
        self.listener = None
        self.comes_up, self.probe_ok, self.run_fails = True, True, False
        self.started = []
        self.log = ''

    def bind(self):
        Path(self.socket_path).parent.mkdir(exist_ok=True)
        self.listener = socket.socket(socket.AF_UNIX); self.listener.bind(self.socket_path)

    def unbind(self):
        if self.listener: self.listener.close(); self.listener = None
        if os.path.exists(self.socket_path): os.unlink(self.socket_path)

    def answer(self, c):
        if c[:1] == ['systemd-run'] and '--unit=relay-egress-core' in c:
            if self.run_fails: return '', 1
            props = [c[i + 1] for i, a in enumerate(c) if a == '-p']
            self.started.append(c)
            if self.comes_up:
                self.egress = {'LoadState': 'loaded', 'ActiveState': 'active', 'SubState': 'running', 'NRestarts': '0', 'User': 'relay-egress', 'Group': 'relaylab',
                               'Description': next(p.split('=', 1)[1] for p in props if p.startswith('Description=')),
                               'DynamicUser': 'yes', 'Environment': ' '.join(p.split('=', 1)[1] for p in props if p.startswith('Environment='))}
                self.bind()
            else:
                self.egress = {'LoadState': 'loaded', 'ActiveState': 'failed', 'SubState': 'failed'}
            return '', 0
        if c[:3] == ['systemctl', 'stop', 'relay-egress-core']:
            self.egress = {'LoadState': 'loaded', 'ActiveState': 'inactive'}; self.unbind(); self.stopped_polls = 2; return '', 0
        if c[:3] == ['systemctl', 'show', 'relay-egress-core'] and getattr(self, 'stopped_polls', 0):
            self.stopped_polls -= 1  # stays loaded for two polls after the stop, then is garbage-collected
            if not self.stopped_polls: self.egress = {'LoadState': 'not-found', 'ActiveState': 'inactive'}
        if c[:2] == ['-u', 'relaylab']: return ('HTTP/1.1 403 Forbidden\n' if self.probe_ok else ''), 0
        if c[:1] == ['journalctl']: return '{"event":"core_proxy_refused","message":"bad %s"}\n' % AUTHKEY, 0
        if c[:1] == ['tail']: return self.log, 0
        return super().answer(c)


class EgressHarness(Harness):
    def setUp(self):
        super().setUp()
        m, t = self.mod, self.tmp
        self.fake = EgressFake(m, str(t / 'run' / 'core.sock'))
        self.addCleanup(self.fake.unbind)
        m.sh = self.fake.sh
        self.install_stage_fakes()
        m.EGRESS_SOCKET = self.fake.socket_path
        m.TRUSTED_CODE_UIDS = (os.getuid(),)
        shutil.copy(CORE, m.EGRESS_LIB / 'core-proxy.mjs')
        shutil.copy(REPO_ALLOWLIST, m.EGRESS_LIB / 'allowlist.txt')
        for p in (m.EGRESS_LIB, m.EGRESS_LIB / 'core-proxy.mjs', m.EGRESS_LIB / 'allowlist.txt'): os.chmod(p, 0o755 if p.is_dir() else 0o644)
        self.pin = hashlib.sha256((m.EGRESS_LIB / 'allowlist.txt').read_bytes()).hexdigest()
        m.RESOLV_CONF = t / 'resolv.conf'; m.RESOLV_CONF.write_text('# generated\nnameserver 127.0.0.53\nnameserver 1.1.1.1\noptions edns0\n')
        gid = os.getgid()
        m.group_entry = lambda name: type('G', (), {'gr_gid': gid, 'gr_mem': []})()
        m.user_entry = lambda name: type('U', (), {'pw_gid': gid})()
        self.config['egress'].update(allowlist=str(m.EGRESS_LIB / 'allowlist.txt'), allowlist_sha256=self.pin, core_socket=m.EGRESS_SOCKET)
        self.write_config()
        self.fake.egress = {}  # nothing running yet

    def up(self, *extra): return self.run_cli('egress-up', '--config', str(self.cfg_path), '--json', *extra)

    def status(self, *extra): return self.run_cli('egress-status', '--config', str(self.cfg_path), '--json', *extra)

    def systemd_runs(self): return [(s, c) for s, c in self.fake.calls if c[:1] == ('systemd-run',)]

    def props(self):
        cmd = self.fake.started[-1]
        return [cmd[i + 1] for i, a in enumerate(cmd) if a == '-p']


class EgressUpTests(EgressHarness):
    def test_starts_hardened_unit_then_probes_as_the_front_user(self):
        code, out, err = self.up('--yes')
        self.assertEqual(code, 0, err + out)
        result = self.events(out)[-1]
        self.assertTrue(result['ok']); self.assertTrue(result['changed']); self.assertTrue(result['probe']['ok'])
        self.assertEqual(result['resolver_allow'], ['127.0.0.53/32'])
        props = self.props()
        for want in ('DynamicUser=yes', 'User=relay-egress', 'Group=relaylab', 'RuntimeDirectory=relay-egress', 'RuntimeDirectoryMode=0750', 'LogsDirectory=relay-egress',
                     'NoNewPrivileges=yes', 'CapabilityBoundingSet=', 'AmbientCapabilities=', 'ProtectSystem=strict', 'ProtectHome=yes', 'PrivateDevices=yes',
                     'SystemCallFilter=@system-service', 'RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK', 'MemoryMax=256M', 'TasksMax=64',
                     'Restart=on-failure', 'Environment=PROXY_SOCKET=' + self.mod.EGRESS_SOCKET, 'Environment=PROXY_LOG=/var/log/relay-egress/proxy.jsonl',
                     'Environment=PROXY_ALLOWLIST=%s' % (self.mod.EGRESS_LIB / 'allowlist.txt'), 'Environment=RELAY_ALLOWLIST_SHA256=' + self.pin, 'IPAddressAllow=127.0.0.53/32'):
            self.assertIn(want, props)
        deny = next(p for p in props if p.startswith('IPAddressDeny='))
        for cidr in ('127.0.0.0/8', '169.254.0.0/16', '100.64.0.0/10', '10.0.0.0/8', 'fc00::/7'): self.assertIn(cidr, deny)
        self.assertFalse([p for p in props if p.startswith('RuntimeMaxSec')], 'no daily kill (the old launch used RuntimeMaxSec=1d)')
        self.assertNotIn('User=relay', props, 'never the sudo-capable operator account')
        self.assertNotIn('1.1.1.1', ' '.join(props))
        self.assertEqual(self.fake.started[-1][-2:], [self.mod.NODE_BIN, str(self.mod.EGRESS_LIB / 'core-proxy.mjs')])
        self.assertTrue(all(sudo for sudo, _ in self.systemd_runs()))
        probe = [c for s, c in self.fake.calls if c[:2] == ('-u', 'relaylab')]
        self.assertEqual(len(probe), 1); self.assertIn(self.mod.EGRESS_SOCKET, probe[0])

    def test_rerun_is_idempotent_and_needs_no_authorization(self):
        self.assertEqual(self.up('--yes')[0], 0)
        code, out, _ = self.up()
        self.assertEqual(code, 0)
        self.assertFalse(self.events(out)[-1]['changed'])
        self.assertEqual(len(self.systemd_runs()), 1)

    def test_authorization_required(self):
        code, out, _ = self.up()
        self.assertEqual(code, 3)
        self.assertEqual(self.events(out)[-1]['actions'], ['unit:start:relay-egress-core'])
        self.assertEqual(self.systemd_runs(), [])

    def test_allowlist_pin_permissions_location_and_breadth(self):
        (self.mod.EGRESS_LIB / 'allowlist.txt').write_text('[x]\nexample.com\n')
        code, out, _ = self.up('--yes')
        self.assertEqual(code, 2); self.assertIn('!= pinned', self.checks(out)['egress.allowlist']['detail'])
        shutil.copy(REPO_ALLOWLIST, self.mod.EGRESS_LIB / 'allowlist.txt'); os.chmod(self.mod.EGRESS_LIB / 'allowlist.txt', 0o666)
        code, out, _ = self.up('--yes')
        self.assertEqual(code, 2); self.assertIn('world-writable', self.checks(out)['egress.allowlist']['detail'])
        self.config['egress']['allowlist'] = '/home/relay/allowlist.txt'; self.write_config()
        code, out, _ = self.up('--yes')
        self.assertEqual(code, 2); self.assertIn('ProtectHome', self.checks(out)['egress.allowlist']['detail'])
        broad = self.tmp / 'broad'; broad.mkdir(mode=0o755); (broad / 'allowlist.txt').write_text('[all]\nre:^.*$\n')
        self.config['egress'].update(allowlist=str(broad / 'allowlist.txt'), allowlist_sha256=hashlib.sha256(b'[all]\nre:^.*$\n').hexdigest()); self.write_config()
        code, out, _ = self.up('--yes')
        self.assertEqual(code, 2); self.assertIn('regex', self.checks(out)['egress.allowlist']['detail'])
        self.assertEqual(self.systemd_runs(), [])

    def test_operator_owned_code_is_refused(self):
        self.mod.TRUSTED_CODE_UIDS = (0,)
        if os.getuid() == 0: self.skipTest('running as root')
        code, out, _ = self.up('--yes')
        self.assertEqual(code, 2); self.assertIn('not root-owned', self.checks(out)['egress.core_code']['detail'])

    def test_core_code_pin_mismatch(self):
        code, out, _ = self.up('--yes', '--core-sha256', '0' * 64)
        self.assertEqual(code, 2); self.assertEqual(self.checks(out)['egress.core_code']['status'], 'fail')

    def test_front_user_must_reach_the_socket_group(self):
        self.mod.user_entry = lambda name: type('U', (), {'pw_gid': os.getgid() + 1})()
        code, out, _ = self.up('--yes')
        self.assertEqual(code, 2); self.assertIn('could not connect', self.checks(out)['egress.group']['detail'])

    def test_socket_path_must_match_net_up(self):
        self.config['egress']['core_socket'] = '/run/other/core.sock'; self.write_config()
        code, out, _ = self.up('--yes')
        self.assertEqual(code, 2); self.assertEqual(self.checks(out)['egress.socket_path']['status'], 'fail')

    def test_unmanaged_running_core_needs_restart(self):
        self.fake.egress_running('/usr/local/lib/relay-egress/allowlist.txt', None, managed=False); self.fake.bind()
        code, out, _ = self.up('--yes')
        self.assertEqual(code, 2); self.assertIn('not started by egress-up', self.events(out)[-1]['reason'])
        self.assertEqual(self.systemd_runs(), [])
        code, out, err = self.up('--yes', '--restart')
        self.assertEqual(code, 0, err + out)
        cmds = [c for _, c in self.fake.calls]
        stop, run = cmds.index(('systemctl', 'stop', 'relay-egress-core')), cmds.index(tuple(self.fake.started[-1]))
        self.assertLess(stop, run)
        self.assertGreaterEqual(sum(1 for c in cmds[stop:run] if c[:3] == ('systemctl', 'show', 'relay-egress-core')), 2, 'waits until the old unit is unloaded')
        self.assertTrue([e for e in self.events(out) if e['event'] == 'authorized'][0]['actions'] == ['unit:restart:relay-egress-core'])

    def test_allowlist_change_needs_restart(self):
        self.assertEqual(self.up('--yes')[0], 0)
        self.fake.egress['Environment'] = self.fake.egress['Environment'].replace(self.pin, 'a' * 64)  # started with an older allowlist
        code, out, _ = self.up('--yes')
        self.assertEqual(code, 2); self.assertIn('different allowlist', self.events(out)[-1]['reason'])

    def test_stray_socket_without_unit_is_refused(self):
        self.fake.bind()
        code, out, _ = self.up('--yes')
        self.assertEqual(code, 2); self.assertIn('another process', self.events(out)[-1]['reason'])

    def test_failed_probe_stops_the_unit_and_redacts_the_journal(self):
        self.fake.probe_ok = False
        code, out, _ = self.up('--yes')
        self.assertEqual(code, 1)
        result = self.events(out)[-1]
        self.assertTrue(result['stopped']); self.assertFalse(result['probe']['ok'])
        self.assertNotIn(AUTHKEY, out); self.assertIn('[REDACTED]', ' '.join(result['journal']))
        self.assertEqual(self.fake.egress['ActiveState'], 'inactive')

    def test_unit_that_never_comes_up(self):
        self.fake.comes_up = False
        code, out, _ = self.up('--yes')
        self.assertEqual(code, 1)
        self.assertIn('not probed', self.events(out)[-1]['probe']['response'])
        self.assertEqual([c for _, c in self.fake.calls if c[:2] == ('-u', 'relaylab')], [])

    def test_inputs_without_config(self):
        code, out, _ = self.run_cli('egress-up', '--json', '--yes')
        self.assertEqual(code, 2); self.assertIn('--allowlist-sha256', self.events(out)[0]['detail'])
        code, out, _ = self.run_cli('egress-up', '--json', '--allowlist-sha256', 'nothex')
        self.assertEqual(code, 2)

    def test_resolver_allow_only_for_denied_ranges(self):
        self.mod.RESOLV_CONF.write_text('nameserver 127.0.0.53\nnameserver ::1\nnameserver 10.0.0.2\nnameserver 8.8.8.8\nnameserver fe80::1%eth0\nnameserver bogus\n')
        self.assertEqual(self.mod.resolver_allow(), ['10.0.0.2/32', '127.0.0.53/32', '::1/128', 'fe80::1/128'])
        self.mod.RESOLV_CONF = self.tmp / 'missing'
        self.assertEqual(self.mod.resolver_allow(), [])

    def test_plan_passes_once_egress_is_up(self):
        code, out, _ = self.plan()
        self.assertEqual(code, 2); self.assertEqual(self.checks(out)['egress.core']['status'], 'fail')
        self.assertEqual(self.up('--yes')[0], 0)
        code, out, err = self.plan()
        self.assertEqual(code, 0, err + out)
        self.assertEqual(self.checks(out)['egress.core']['status'], 'pass'); self.assertEqual(self.checks(out)['egress.unit']['status'], 'pass')


class EgressStatusTests(EgressHarness):
    def test_status_before_and_after(self):
        before = self.tree()
        code, out, _ = self.status()
        report = self.events(out)[-1]
        self.assertEqual(code, 1); self.assertFalse(report['ok']); self.assertIn('not active', report['problems'][0])
        self.assertEqual(self.tree(), before)
        self.assertFalse([c for _, c in self.fake.calls if c[:1] == ('systemd-run',) or c[:2] in (('systemctl', 'stop'), ('systemctl', 'reset-failed'))])
        self.assertEqual(self.up('--yes')[0], 0)
        code, out, _ = self.status()
        report = self.events(out)[-1]
        self.assertEqual(code, 0, report); self.assertTrue(report['managed']); self.assertEqual(report['loaded_allowlist_sha256'], self.pin)

    def test_status_detects_allowlist_edit_after_start(self):
        self.assertEqual(self.up('--yes')[0], 0)
        with open(self.mod.EGRESS_LIB / 'allowlist.txt', 'a') as handle: handle.write('extra.example.com\n')
        code, out, _ = self.status()
        problems = self.events(out)[-1]['problems']
        self.assertEqual(code, 1)
        self.assertTrue(any('changed since the core started' in p for p in problems)); self.assertTrue(any('does not match the pin' in p for p in problems))

    def test_status_probe_and_recent_summary(self):
        self.assertEqual(self.up('--yes')[0], 0)
        self.fake.log = '\n'.join(json.dumps(r) for r in (
            {'decision': 'allow', 'reason': 'CLOSED', 'host': 'api.anthropic.com'}, {'decision': 'deny', 'reason': 'NOT_ALLOWLISTED', 'host': 'statsig.anthropic.com'},
            {'decision': 'deny', 'reason': 'NOT_ALLOWLISTED', 'host': 'statsig.anthropic.com'}, {'decision': 'deny', 'reason': 'NOT_ALLOWLISTED', 'host': 'BAD HOST'})) + '\nnot json\n'
        code, out, _ = self.status('--probe', '--recent', '50')
        report = self.events(out)[-1]
        self.assertEqual(code, 0)
        self.assertTrue(report['probe']['ok'])
        self.assertEqual(report['recent']['read'], 4)
        self.assertEqual(report['recent']['not_allowlisted'], [['statsig.anthropic.com', 2], ['<invalid>', 1]])
        self.assertIn(('tail', '-n', '50', '/var/log/relay-egress/proxy.jsonl'), [c for s, c in self.fake.calls if s])

    def test_status_reports_unmanaged_core(self):
        self.fake.egress_running('/usr/local/lib/relay-egress/allowlist.txt', None, managed=False); self.fake.bind()
        code, out, _ = self.run_cli('egress-status', '--json')
        self.assertEqual(code, 1); self.assertIn('not started by relay-admin egress-up', self.events(out)[-1]['problems'][0])


def git(cwd, *args):
    return subprocess.run(['git', '-C', str(cwd), '-c', 'user.email=t@example.invalid', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', *args],
                          check=True, capture_output=True, text=True).stdout.strip()


class StageReleaseTests(Harness):
    def setUp(self):
        super().setUp()
        if not shutil.which('git'): self.skipTest('git not installed')
        self.repo = repo = self.tmp / 'checkout'
        files = {'relay': '#!/bin/sh\necho relay\n', 'deploy/relay-handoff': '#!/bin/sh\necho helper\n', 'pwa/server.mjs': 'export {}\n', 'pwa/lib/a.mjs': '// a\n',
                 'pwa/public/index.html': '<!doctype html>\n', 'pwa/test/x.test.mjs': '// test\n', 'relay_lib/export_workspace.py': 'HELPER_PROTOCOL = 2\nHELPER_VERSION = "9.9"\nSTATE_SCHEMA = {"controller": 3}\n',
                 'docs/notes.md': '# not shipped\n',
                 'package.json': json.dumps({'name': '@t/relay', 'version': '0.1.0', 'files': ['relay', 'deploy/relay-handoff', 'relay_lib/export_workspace.py', 'relay_lib/helper_release.py', 'release-manifest.json']})}
        for rel, body in files.items():
            (repo / rel).parent.mkdir(parents=True, exist_ok=True); (repo / rel).write_text(body)
        shutil.copy(REPO / 'relay_lib' / 'helper_release.py', repo / 'relay_lib' / 'helper_release.py')
        for rel in ('relay', 'deploy/relay-handoff'): os.chmod(repo / rel, 0o755)
        os.symlink('server.mjs', repo / 'pwa' / 'link.mjs')
        git(repo, 'init', '-q'); git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'one')
        self.commit = git(repo, 'rev-parse', 'HEAD'); self.label = self.commit[:7]
        self.out = self.tmp / 'releases' / ('staged-' + self.label)

    def stage(self, *extra): return self.run_cli('stage-release', '--checkout', str(self.repo), '--sha', self.label, '--out', str(self.out), '--json', *extra)

    def test_stage_writes_the_pack_time_manifest_and_both_pins(self):
        code, out, err = self.stage()
        self.assertEqual(code, 0, err + out)
        result = self.events(out)[-1]
        doc = json.loads((self.out / 'release-manifest.json').read_text())
        self.assertEqual((doc['git_sha'], doc['git_dirty'], doc['helper_protocol'], doc['state_schema']), (self.commit, False, 2, {'controller': 3}))
        self.assertEqual(sorted(doc['files']), ['deploy/relay-handoff', 'relay', 'relay_lib/export_workspace.py', 'relay_lib/helper_release.py'])
        self.assertEqual((result['manifest_covers'], result['uncovered']), (4, 4))  # package.json, pwa/server.mjs, pwa/lib/a.mjs, pwa/public/index.html
        self.assertEqual(result['integrity'], 'manifest+tree-pin')
        self.assertEqual(result['tree_sha256'], self.mod.tree_digest(self.out))
        self.assertEqual(result['manifest_sha256'], hashlib.sha256((self.out / 'release-manifest.json').read_bytes()).hexdigest())
        for absent in ('pwa/test', 'docs', 'pwa/link.mjs'): self.assertFalse((self.out / absent).exists(), absent)
        self.assertEqual(oct(os.stat(self.out / 'relay').st_mode & 0o777), '0o755'); self.assertEqual(oct(os.stat(self.out / 'pwa/server.mjs').st_mode & 0o777), '0o644')
        self.assertFalse(list(self.out.parent.glob('.stage-*')), 'no staging leftovers')
        verify = self.mod.verify_release
        self.assertIn('not covered by the manifest', verify(self.out, self.label)['detail'])
        self.assertEqual(verify(self.out, self.label, manifest_pin=result['manifest_sha256'], tree_pin=result['tree_sha256'])['integrity'], 'manifest+pin+tree-pin')
        (self.out / 'pwa' / 'server.mjs').write_text('tampered\n')
        self.assertIn('does not match the pinned', verify(self.out, self.label, tree_pin=result['tree_sha256'])['detail'])
        (self.out / 'relay').write_text('tampered\n')
        self.assertIn('checksum mismatch relay', verify(self.out, self.label, tree_pin=result['tree_sha256'])['detail'])

    def test_provision_plan_consumes_the_staged_release(self):
        code, out, err = self.stage()
        self.assertEqual(code, 0, err + out)
        self.config['release'] = self.events(out)[-1]['config']['release']; self.write_config()
        code, out, err = self.plan()
        self.assertEqual(code, 0, err + out)
        self.assertIn('manifest verified', self.checks(out)['release.integrity']['detail'])
        self.assertNotIn('release.pin', self.checks(out))

    def test_refuses_when_head_is_not_the_commit(self):
        (self.repo / 'relay').write_text('#!/bin/sh\necho two\n'); git(self.repo, 'commit', '-qam', 'two')
        code, _, err = self.stage()
        self.assertEqual(code, 2); self.assertIn('check out', err)
        self.assertFalse(self.out.exists())

    def test_refuses_a_dirty_checkout(self):
        (self.repo / 'pwa' / 'server.mjs').write_text('local edit\n')
        code, _, err = self.stage()
        self.assertEqual(code, 2); self.assertIn('uncommitted', err)

    def test_releases_are_immutable(self):
        self.out.mkdir(parents=True)
        code, _, err = self.stage()
        self.assertEqual(code, 2); self.assertIn('exists', err)

    def test_unknown_commit(self):
        code, _, err = self.run_cli('stage-release', '--checkout', str(self.repo), '--sha', 'abcdef1', '--out', str(self.out))
        self.assertEqual(code, 2); self.assertIn('git rev-parse failed', err)

    def test_release_digest_reports_coverage(self):
        self.assertEqual(self.stage()[0], 0)
        code, out, _ = self.run_cli('release-digest', '--release', str(self.out), '--sha', self.label)
        report = json.loads(out.strip().splitlines()[-1])
        self.assertEqual((report['manifest_covers'], report['uncovered']), (4, 4))
        self.assertEqual(report['manifest_check']['status'], 'fail')  # uncovered files need the tree pin


if __name__ == '__main__':
    unittest.main()
