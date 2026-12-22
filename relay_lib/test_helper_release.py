"""Release manifest, helper handshake, and atomic helper upgrade/rollback on the VM link."""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from relay_lib import export_workspace, helper_release, import_workspace

ROOT = Path(__file__).resolve().parents[1]
RELAY = ROOT / 'relay'
TOOL = ROOT / 'relay_lib' / 'helper_release.py'

# A pre-handshake helper: answers 'version' without a protocol (like the
# release the incident VM still ran) and records every action it is asked for.
OLD_HELPER = '''#!/bin/sh
release=$(cd "$(dirname "$(readlink -f "$0")")/.." && pwd)
echo "$2" >> "$release/calls.log"
case $2 in
  version) echo '{"schema_version": 1, "helper_version": "0.1.0-alpha.0"}' ;;
  list) echo '{"schema_version": 1, "workspaces": []}' ;;
  *) echo '{"error": "unsupported_git_state", "message": "Git could not read the workspace safely."}'; exit 1 ;;
esac
'''


def make_release(path, source=ROOT):
    """A release tree like /opt/relay/releases/<sha>, with its manifest."""
    files = json.loads((source / 'package.json').read_text())['files']
    for name in ['package.json'] + [n for n in files if n != helper_release.MANIFEST_NAME]:
        (path / name).parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source / name, path / name)
    manifest = helper_release.build_manifest(path, source)
    (path / helper_release.MANIFEST_NAME).write_text(json.dumps(manifest))
    return path


def make_old_release(path):
    (path / 'deploy').mkdir(parents=True)
    (path / 'relay_lib').mkdir()
    (path / 'deploy' / 'relay-handoff').write_text(OLD_HELPER)
    (path / 'deploy' / 'relay-handoff').chmod(0o755)
    (path / 'relay_lib' / 'export_workspace.py').write_text("HELPER_VERSION = '0.1.0-alpha.0'\n")
    (path / 'relay_lib' / 'artifacts.py').write_text('')
    return path


class ReleaseFixture(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='relay-release-')
        self.addCleanup(self.temp.cleanup)
        self.base = Path(self.temp.name).resolve()
        self.home = self.base / 'home'
        self.home.mkdir()
        self.releases = self.base / 'releases'
        self.old = make_old_release(self.releases / 'a9f30aba')
        self.new = make_release(self.releases / '640eeab0')
        self.link = self.home / '.relay-v0' / 'bin' / 'relay-handoff'
        self.link.parent.mkdir(parents=True)
        self.link.symlink_to(self.old / 'deploy' / 'relay-handoff')

    def tool(self, *args):
        done = subprocess.run([sys.executable, str(TOOL), *args, '--json', '--link', str(self.link)], capture_output=True,
                              text=True, timeout=300, env={**os.environ, 'HOME': str(self.home)})
        return done.returncode, json.loads(done.stdout)

    def target(self, link=None):
        return os.readlink(link or self.link)


class ManifestTests(ReleaseFixture):
    def test_manifest_describes_the_release(self):
        manifest = json.loads((self.new / helper_release.MANIFEST_NAME).read_text())
        self.assertEqual(manifest['helper_protocol'], export_workspace.HELPER_PROTOCOL)
        self.assertEqual(manifest['version'], export_workspace.HELPER_VERSION)
        self.assertEqual(manifest['state_schema'], export_workspace.STATE_SCHEMA)
        self.assertRegex(manifest['git_sha'], r'^[0-9a-f]{40}$')
        for name in export_workspace.HELPER_FILES:
            self.assertEqual(manifest['files'][name], hashlib.sha256((self.new / name).read_bytes()).hexdigest())
        self.assertNotIn(helper_release.MANIFEST_NAME, manifest['files'])

    def test_helper_reports_verified_identity_and_detects_tampering(self):
        identity = helper_release.probe(self.new / 'deploy' / 'relay-handoff', 'version')
        self.assertEqual(identity['helper_protocol'], export_workspace.HELPER_PROTOCOL)
        self.assertEqual(identity['release']['integrity'], 'verified')
        self.assertEqual(identity['release']['root'], str(self.new))
        self.assertFalse(identity['embedded'])
        with open(self.new / 'relay_lib' / 'artifacts.py', 'a') as stream:
            stream.write('\n# changed after release\n')
        identity = helper_release.probe(self.new / 'deploy' / 'relay-handoff', 'version')
        self.assertEqual(identity['release']['integrity'], 'mismatch')
        self.assertIn('relay_lib/artifacts.py', identity['release']['mismatched'])

    def test_protocol_constants_agree(self):
        self.assertGreaterEqual(export_workspace.HELPER_PROTOCOL, helper_release.MIN_HELPER_PROTOCOL)
        self.assertLessEqual(export_workspace.MIN_CLI_PROTOCOL, helper_release.CLI_PROTOCOL)
        self.assertEqual(helper_release.helper_constants(ROOT / 'relay_lib/export_workspace.py')['HELPER_PROTOCOL'],
                         export_workspace.HELPER_PROTOCOL)


class UpgradeTests(ReleaseFixture):
    def test_status_lists_candidates(self):
        code, status = self.tool('status')
        self.assertEqual(code, 0, status)
        self.assertEqual(status['release'], str(self.old))
        self.assertIsNone(status['identity']['helper_protocol'])
        best = status['candidates'][0]
        self.assertEqual((best['release'], best['helper_protocol']), (str(self.new), export_workspace.HELPER_PROTOCOL))
        self.assertTrue(next(c for c in status['candidates'] if c['release'] == str(self.old))['current'])

    def test_dry_run_changes_nothing(self):
        code, plan = self.tool('upgrade', str(self.new), '--dry-run')
        self.assertEqual(code, 0, plan)
        self.assertEqual(plan['status'], 'PLANNED')
        self.assertEqual(plan['selftest']['hash_staged_blob'], 'ok')
        self.assertEqual(self.target(), str(self.old / 'deploy' / 'relay-handoff'))
        self.assertFalse(self.link.with_name('relay-handoff.previous').exists())

    def test_upgrade_switches_atomically_and_rollback_restores(self):
        code, result = self.tool('upgrade', str(self.new))
        self.assertEqual(code, 0, result)
        self.assertEqual(result['status'], 'UPGRADED')
        self.assertEqual(self.target(), str(self.new / 'deploy' / 'relay-handoff'))
        previous = self.link.with_name('relay-handoff.previous')
        self.assertEqual(self.target(previous), str(self.old / 'deploy' / 'relay-handoff'))
        self.assertEqual(helper_release.probe(self.link, 'version')['release']['root'], str(self.new))
        self.assertFalse(list(self.link.parent.glob('.relay-handoff.relay-tmp-*')))
        history = [json.loads(line) for line in self.link.with_name('relay-handoff.history').read_text().splitlines()]
        self.assertEqual(history[-1]['action'], 'upgrade')
        code, again = self.tool('upgrade', str(self.new))
        self.assertEqual(again['status'], 'UNCHANGED')
        code, rolled = self.tool('rollback')
        self.assertEqual(code, 0, rolled)
        self.assertEqual(rolled['status'], 'ROLLED_BACK')
        self.assertTrue(rolled['warnings'])  # the restored helper is too old for this CLI
        self.assertEqual(self.target(), str(self.old / 'deploy' / 'relay-handoff'))
        self.assertEqual(self.target(previous), str(self.new / 'deploy' / 'relay-handoff'))

    def test_refuses_while_a_transfer_holds_a_lock(self):
        lock = self.home / '.relay-v0' / 'exports' / ('f' * 16 + '.lock')
        lock.parent.mkdir(parents=True)
        with lock.open('a') as held:
            fcntl.flock(held, fcntl.LOCK_EX | fcntl.LOCK_NB)
            code, result = self.tool('upgrade', str(self.new))
            self.assertEqual((code, result['error']), (1, 'transfers_active'))
            self.assertEqual(result['locks'], [lock.name])
            self.assertEqual(self.target(), str(self.old / 'deploy' / 'relay-handoff'))
            code, plan = self.tool('upgrade', str(self.new), '--dry-run')
            self.assertEqual(plan['active_transfers'], [lock.name])
        code, result = self.tool('upgrade', str(self.new))
        self.assertEqual(result['status'], 'UPGRADED')

    def test_refuses_unverified_or_unsafe_releases(self):
        code, result = self.tool('upgrade', str(self.old))
        self.assertEqual(result['error'], 'release_too_old')
        code, result = self.tool('upgrade', 'relative/path')
        self.assertEqual(result['error'], 'invalid_release')
        tampered = make_release(self.releases / 'tampered')
        with open(tampered / 'relay_lib' / 'export_workspace.py', 'a') as stream:
            stream.write('\n# not the released code\n')
        code, result = self.tool('upgrade', str(tampered))
        self.assertEqual(result['error'], 'release_integrity')
        writable = make_release(self.releases / 'writable')
        os.chmod(writable / 'deploy', 0o777)
        code, result = self.tool('upgrade', str(writable))
        self.assertEqual(result['error'], 'unsafe_release')
        self.assertEqual(self.target(), str(self.old / 'deploy' / 'relay-handoff'))

    def test_refuses_a_regular_file_link_and_missing_previous(self):
        code, result = self.tool('rollback')
        self.assertEqual(result['error'], 'no_previous_release')
        self.link.unlink()
        self.link.write_text('#!/bin/sh\n')
        code, result = self.tool('upgrade', str(self.new))
        self.assertEqual(result['error'], 'link_not_symlink')


class HandshakeTests(unittest.TestCase):
    """ensure_helper refuses stale, altered or too-new helpers before any work."""

    def reply(self, data):
        import_workspace._verified_helpers.clear()
        done = subprocess.CompletedProcess([], 0, json.dumps(data).encode(), b'')
        with patch.object(import_workspace.subprocess, 'run', return_value=done):
            return import_workspace.ensure_helper(['ssh'], 'vm')

    def test_current_helper_is_accepted_and_cached(self):
        identity = export_workspace.helper_identity()
        self.assertEqual(self.reply(identity)['helper_protocol'], export_workspace.HELPER_PROTOCOL)
        self.assertTrue(import_workspace._verified_helpers)

    def test_stale_helpers_are_refused(self):
        for reply in ({'schema_version': 1, 'helper_version': '0.1.0-alpha.0'},
                      {'error': 'workspace_not_found', 'message': 'no version action'},
                      dict(export_workspace.helper_identity(), helper_protocol=1)):
            with self.subTest(reply=reply), patch.object(import_workspace, '_stale_helper', wraps=import_workspace._stale_helper):
                with patch.object(import_workspace.subprocess, 'run', side_effect=[
                        subprocess.CompletedProcess([], 0, json.dumps(reply).encode(), b''),
                        subprocess.CompletedProcess([], 0, b'{"candidates": []}', b'')]):
                    import_workspace._verified_helpers.clear()
                    with self.assertRaises(import_workspace.RemoteError) as caught:
                        import_workspace.ensure_helper(['ssh'], 'vm')
                self.assertEqual((caught.exception.code, caught.exception.reason), ('helper_upgrade_required', 'stale_helper'))
                self.assertIn('--upgrade-helper', caught.exception.message)

    def test_integrity_mismatch_and_newer_cli_requirement(self):
        identity = export_workspace.helper_identity()
        with self.assertRaises(import_workspace.RemoteError) as caught:
            self.reply(dict(identity, release={'integrity': 'mismatch', 'mismatched': ['relay_lib/artifacts.py']}))
        self.assertEqual(caught.exception.reason, 'release_integrity')
        with self.assertRaises(import_workspace.RemoteError) as caught:
            self.reply(dict(identity, min_cli_protocol=helper_release.CLI_PROTOCOL + 1))
        self.assertEqual(caught.exception.code, 'cli_upgrade_required')
        with self.assertRaises(import_workspace.RemoteError) as caught:
            self.reply({'error': 'helper_upgrade_required', 'message': 'managed VM needs the installed helper'})
        self.assertEqual(caught.exception.code, 'helper_upgrade_required')


@unittest.skipUnless(shutil.which('node') and shutil.which('age'), 'needs node (controller store) and age')
class ForcedOldHelperTests(ReleaseFixture):
    """The incident: an installed helper from a stale release. The CLI must refuse it
    before capture, staging or publication, name the repair, and work after it."""

    def setUp(self):
        super().setUp()
        self.source = self.base / 'source'
        self.source.mkdir()
        (self.source / 'file.txt').write_text('vm content')
        self.dest = self.base / 'projects'
        self.dest.mkdir()
        tools = self.base / 'bin'
        tools.mkdir()
        (tools / 'ssh').write_text('#!/bin/sh\nshift\nexec /bin/sh -c "$1"\n')
        (tools / 'rsync').write_text('#!/usr/bin/env python3\nimport os, sys, shlex, shutil\nsrc, dst = sys.argv[-2], sys.argv[-1]\n'
                                     'src = shlex.split(src.split(":", 1)[1])[0] if ":" in src else src\n'
                                     'shutil.copyfile(src, dst) if os.path.isfile(src) else shutil.copytree(src, dst, dirs_exist_ok=True)\n')
        for tool in tools.iterdir():
            tool.chmod(0o755)
        registry = self.base / 'registry.json'
        registry.write_text(json.dumps({'roots': [str(self.source)]}))
        self.env = {**os.environ, 'HOME': str(self.home), 'PATH': str(tools) + os.pathsep + os.environ['PATH'],
                    'RELAY_WORKSPACE_REGISTRY_FILE': str(registry), 'RELAY_VM': 'relay-v0',
                    'RELAY_REMOTE_HELPER': str(self.link), 'RELAY_PROGRESS': 'off'}
        self.workspace = hashlib.sha256(os.fsencode(str(self.source))).hexdigest()[:16]
        # The installed wrapper runs managed: give it a controller store, as a real VM has.
        controller = self.base / 'controller'
        module = (ROOT / 'pwa/lib/session-store.mjs').as_uri()
        script = (f'import {{ SessionStore }} from {json.dumps(module)};'
                  "const root=process.argv[1]; new SessionStore(root+'/sessions',{requiredMarker:root+'/sessions-required'}).close();")
        subprocess.run(['node', '--input-type=module', '-e', script, str(controller)], check=True, capture_output=True)
        self.env['RELAY_CONTROLLER_STATE_DIR'] = str(controller)

    def relay(self, *args):
        return subprocess.run([str(RELAY), *args], env=self.env, capture_output=True, text=True, timeout=300)

    def pull(self):
        return self.relay('pull', '--include-secrets', '--workspace', self.workspace, '--into', str(self.dest), '--json')

    def test_stale_helper_is_refused_then_upgraded_then_rolled_back(self):
        refused = self.pull()
        self.assertEqual(refused.returncode, 1, refused.stdout + refused.stderr)
        reply = json.loads(refused.stdout)
        self.assertEqual((reply['error'], reply['reason']), ('helper_upgrade_required', 'stale_helper'))
        self.assertEqual(reply['details']['candidates'], [str(self.new)])
        self.assertIn('relay setup-host --vm relay-v0 --upgrade-helper ' + str(self.new) + ' --yes', reply['message'])
        self.assertIn('Retry with: relay pull --workspace ' + self.workspace, reply['next'])
        calls = (self.old / 'calls.log').read_text().split()
        self.assertEqual(set(calls), {'version'})  # never preview, capture, stage or publish
        self.assertFalse((self.dest / 'source').exists())
        self.assertFalse((self.home / '.relay-v0' / 'exports').exists())

        plan = self.relay('setup-host', '--upgrade-helper', str(self.new), '--json')
        self.assertEqual(json.loads(plan.stdout)['status'], 'PLANNED', plan.stdout + plan.stderr)
        self.assertEqual(os.readlink(self.link), str(self.old / 'deploy' / 'relay-handoff'))
        upgraded = self.relay('setup-host', '--upgrade-helper', str(self.new), '--yes', '--json')
        self.assertEqual(json.loads(upgraded.stdout)['status'], 'UPGRADED', upgraded.stdout + upgraded.stderr)

        pulled = self.pull()
        self.assertEqual(pulled.returncode, 0, pulled.stdout + pulled.stderr)
        self.assertEqual((self.dest / 'source' / 'file.txt').read_text(), 'vm content')

        status = self.relay('setup-host', '--helper-status', '--json')
        self.assertEqual(json.loads(status.stdout)['identity']['root'], str(self.new))
        rolled = self.relay('setup-host', '--rollback-helper', '--yes', '--json')
        self.assertEqual(json.loads(rolled.stdout)['status'], 'ROLLED_BACK', rolled.stdout + rolled.stderr)
        self.assertEqual(json.loads(self.relay('workspaces', '--json').stdout)['workspaces'], [])  # list is exempt
        self.assertEqual(json.loads(self.pull().stdout)['error'], 'helper_upgrade_required')


if __name__ == '__main__':
    unittest.main()
