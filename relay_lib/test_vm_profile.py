import json
import os
from pathlib import Path
import stat
import subprocess
import tempfile
import unittest
from unittest import mock

from relay_lib import vm_profile

RELAY = Path(__file__).resolve().parent.parent / 'relay'

FAKE_SSH = """#!/bin/sh
# fake ssh: only `-G ALIAS` is supported; aliases listed in FAKE_REAL resolve to a distinct hostname.
if [ "$1" = "-G" ]; then
  for a in $FAKE_REAL; do
    if [ "$a" = "$2" ]; then echo "hostname $a.example"; echo "port 22"; echo "userknownhostsfile $HOME/.ssh/known_hosts"; exit 0; fi
  done
  echo "hostname $2"; echo "port 22"; echo "userknownhostsfile $HOME/.ssh/known_hosts"; exit 0
fi
exit 0
"""
FAKE_KEYGEN = """#!/bin/sh
# fake ssh-keygen -F NAME -f FILE
grep -q "^$2 " "$4" 2>/dev/null && { echo "# Host $2 found"; exit 0; }
exit 1
"""


class Fixture(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.home = Path(self.tmp.name) / 'home'
        (self.home / '.ssh').mkdir(parents=True)
        self.bin = Path(self.tmp.name) / 'bin'
        self.bin.mkdir()
        for name, text in (('ssh', FAKE_SSH), ('ssh-keygen', FAKE_KEYGEN)):
            (self.bin / name).write_text(text); (self.bin / name).chmod(0o755)
        self.env = {'HOME': str(self.home), 'PATH': str(self.bin) + os.pathsep + os.environ['PATH'], 'XDG_CONFIG_HOME': str(self.home / '.config')}
        patcher = mock.patch.dict(os.environ, self.env)
        patcher.start(); self.addCleanup(patcher.stop)
        os.environ.pop('RELAY_VM', None)
        self.known = []

    def hosts(self, *aliases, known=()):
        (self.home / '.ssh' / 'config').write_text('Host *\n  ServerAliveInterval 30\n' + ''.join('Host %s\n  HostName %s.example\n' % (a, a) for a in aliases))
        os.environ['FAKE_REAL'] = ' '.join(aliases)
        (self.home / '.ssh' / 'known_hosts').write_text(''.join('%s.example ssh-ed25519 AAAA\n' % a for a in known))


class ResolveTests(Fixture):
    def test_explicit_always_wins(self):
        self.hosts('a', 'b')
        os.environ['RELAY_VM'] = 'envvm'
        self.assertEqual(vm_profile.resolve_vm('chosen'), 'chosen')

    def test_legacy_alias_only_when_a_real_host_block_exists(self):
        self.hosts('relay-v0')
        self.assertEqual(vm_profile.resolve_vm(None), 'relay-v0')
        self.hosts('relay-do-v0')
        with self.assertRaises(vm_profile.VmProfileError) as caught:
            vm_profile.resolve_vm(None)
        self.assertEqual(caught.exception.code, 'vm_not_configured')
        self.assertIn('relay vm use relay-do-v0', caught.exception.message)

    def test_ambiguous_lists_candidates_and_skips_wildcards(self):
        self.hosts('alpha', 'beta')
        with self.assertRaises(vm_profile.VmProfileError) as caught:
            vm_profile.resolve_vm(None)
        error = caught.exception
        self.assertEqual(error.code, 'vm_ambiguous')
        self.assertEqual(error.candidates, ['alpha', 'beta'])
        self.assertNotIn('*', error.message)
        self.assertIn('relay vm use ALIAS', error.message)

    def test_nothing_configured(self):
        (self.home / '.ssh' / 'config').write_text('Host *\n  User x\n')
        with self.assertRaises(vm_profile.VmProfileError) as caught:
            vm_profile.resolve_vm(None)
        self.assertEqual(caught.exception.code, 'vm_not_configured')
        self.assertEqual(caught.exception.candidates, [])

    def test_saved_default_beats_legacy_and_env_beats_saved(self):
        self.hosts('relay-v0', 'relay-do-v0', known=['relay-do-v0'])
        vm_profile.save_default('relay-do-v0')
        self.assertEqual(vm_profile.resolve_vm(None), 'relay-do-v0')
        os.environ['RELAY_VM'] = 'other'
        self.assertEqual(vm_profile.resolve_vm(None), 'other')


class SaveTests(Fixture):
    def test_save_is_private_and_atomic(self):
        self.hosts('relay-do-v0', known=['relay-do-v0'])
        vm_profile.save_default('relay-do-v0')
        path = vm_profile.profile_path()
        self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
        self.assertEqual(json.loads(path.read_text())['vm'], 'relay-do-v0')
        self.assertEqual([p.name for p in path.parent.iterdir()], ['profile.json'])

    def test_unknown_alias_is_rejected_and_nothing_is_written(self):
        self.hosts('relay-do-v0', known=['relay-do-v0'])
        with self.assertRaises(vm_profile.VmProfileError) as caught:
            vm_profile.save_default('ghost')
        self.assertEqual(caught.exception.code, 'vm_not_configured')
        self.assertFalse(vm_profile.profile_path().exists())

    def test_missing_known_hosts_entry_is_rejected(self):
        self.hosts('relay-do-v0', known=[])
        with self.assertRaises(vm_profile.VmProfileError) as caught:
            vm_profile.save_default('relay-do-v0')
        self.assertEqual(caught.exception.code, 'vm_host_key_unknown')
        self.assertFalse(vm_profile.profile_path().exists())

    def test_option_like_alias_is_rejected(self):
        with self.assertRaises(vm_profile.VmProfileError):
            vm_profile.save_default('-oProxyCommand=x')


class CliTests(Fixture):
    def run_relay(self, *args):
        env = {**os.environ}
        return subprocess.run([str(RELAY), *args], env=env, capture_output=True, text=True, stdin=subprocess.DEVNULL)

    def test_use_show_list(self):
        self.hosts('relay-do-v0', 'other', known=['relay-do-v0'])
        done = self.run_relay('vm', 'use', 'relay-do-v0', '--json')
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
        shown = json.loads(self.run_relay('vm', 'show', '--json').stdout)
        self.assertEqual((shown['vm'], shown['source']), ('relay-do-v0', 'profile'))
        listed = json.loads(self.run_relay('vm', 'list', '--json').stdout)
        self.assertEqual(listed['default'], 'relay-do-v0')
        self.assertEqual(listed['candidates'], ['relay-do-v0', 'other'])

    def test_typed_json_error_and_text_error_through_commands(self):
        self.hosts('alpha', 'beta')
        done = self.run_relay('vm', 'show', '--json')
        self.assertEqual(done.returncode, 1)
        self.assertEqual(json.loads(done.stdout)['error'], 'vm_ambiguous')
        project = Path(self.tmp.name) / 'proj'; project.mkdir()
        done = self.run_relay('push', '--workspace', '0123456789abcdef', '--project', str(project), '--json')
        self.assertEqual(done.returncode, 1, done.stdout + done.stderr)
        self.assertEqual(json.loads(done.stdout)['error'], 'vm_ambiguous')
        done = self.run_relay('doctor')
        self.assertEqual(done.returncode, 1)
        self.assertIn('vm_ambiguous', done.stderr)
        self.assertIn('relay vm use ALIAS', done.stderr)


if __name__ == '__main__':
    unittest.main()
