import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

from relay_lib import guidance

RELAY = Path(__file__).resolve().parent.parent / 'relay'
WORKSPACE = '0582d1d921d63471'


class UnpairedGuidanceTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(); self.addCleanup(self.tmp.cleanup)
        self.home = Path(self.tmp.name).resolve() / 'home'; self.home.mkdir()
        self.project = Path(self.tmp.name).resolve() / 'Dubbazi'; self.project.mkdir()
        (self.project / 'a.txt').write_text('x')
        self.env = {**os.environ, 'HOME': str(self.home), 'RELAY_VM': 'relay-do-v0'}

    def push(self, *extra):
        return subprocess.run([str(RELAY), 'push', '--workspace', WORKSPACE, '--project', str(self.project), '--json', *extra],
                              env=self.env, capture_output=True, text=True, stdin=subprocess.DEVNULL)

    def check(self, done):
        self.assertEqual(done.returncode, 1, done.stdout + done.stderr)
        data = json.loads(done.stdout)
        self.assertEqual(data['code'], 'UNPAIRED')
        self.assertEqual(data['next_command'], 'relay pull --workspace %s --into %s --name Dubbazi --vm relay-do-v0 --dry-run' % (WORKSPACE, guidance.PARENT_HINT))
        self.assertEqual(data['prepare_command'], 'mkdir -p -m 700 ' + guidance.PARENT_HINT)
        self.assertIn(data['prepare_command'], data['steps'][1])
        self.assertLess(data['message'].index('mkdir -p -m 700'), data['message'].index('Safe next step'))
        self.assertIn('Assisted pairing', data['message'])
        self.assertIn('will not forge a receipt', data['message'])
        # No receipt, pairing or adoption was created.
        self.assertFalse((self.home / '.relay-v0' / 'imports').exists() and any((self.home / '.relay-v0' / 'imports').iterdir()))

    def test_batch_push_from_unpaired_folder(self):
        self.check(self.push())

    def test_single_file_push_from_unpaired_folder(self):
        self.check(self.push('--file', 'a.txt'))

    def test_dry_run_from_unpaired_folder(self):
        self.check(self.push('--dry-run'))

    def test_text_mode_prints_the_command(self):
        done = subprocess.run([str(RELAY), 'push', '--workspace', WORKSPACE, '--project', str(self.project)], env=self.env,
                              capture_output=True, text=True, stdin=subprocess.DEVNULL)
        self.assertEqual(done.returncode, 1)
        self.assertIn('relay pull --workspace %s --into' % WORKSPACE, done.stderr)
        self.assertIn('mkdir -p -m 700 ' + guidance.PARENT_HINT, done.stderr)


class StalePlanTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(); self.addCleanup(self.tmp.cleanup)
        self.pairfile = Path(self.tmp.name) / 'pair.json'
        side = {'head': 'a' * 40, 'branch': 'main', 'git': 'g1', 'files': 'f1', 'exclusions': 'e1'}
        self.old = {'direction': 'push', 'checkpoint_id': 'c1', 'local': dict(side), 'vm': dict(side), 'policy': {'checkpoint': 'p', 'local': 'p', 'vm': 'p'}}
        self.plan_id = 'b' * 64
        guidance.store_plan(self.pairfile, self.plan_id, self.old)

    def current(self, **changes):
        now = json.loads(json.dumps(self.old))
        for key, value in changes.items():
            if isinstance(value, dict) and key in ('local', 'vm'): now[key].update(value)
            else: now[key] = value
        return now

    def test_names_each_changed_input(self):
        cases = [({'local': {'head': 'c' * 40}}, 'HEAD on this computer (aaaaaaaaaaaa -> cccccccccccc)'),
                 ({'vm': {'head': 'd' * 40}}, 'HEAD on the VM'),
                 ({'checkpoint_id': 'c2'}, 'receipt/checkpoint'),
                 ({'policy': {'checkpoint': 'p', 'local': 'q', 'vm': 'p'}}, 'policy'),
                 ({'local': {'files': 'f2'}}, 'file set on this computer'),
                 ({'vm': {'files': 'f2'}}, 'file set on the VM'),
                 ({'local': {'git': 'g2'}}, 'Git branch/index on this computer')]
        for changes, expected in cases:
            with self.subTest(expected=expected):
                message = guidance.explain_stale(self.pairfile, self.plan_id, self.current(**changes))
                self.assertTrue(message.startswith('STALE_PREVIEW'))
                self.assertIn(expected, message)

    def test_missing_record_and_malformed_id_stay_generic(self):
        self.assertIn('not on record', guidance.explain_stale(self.pairfile, 'e' * 64, self.current()))
        self.assertTrue(guidance.explain_stale(self.pairfile, '../../x', self.current()).startswith('STALE_PREVIEW'))

    def test_plan_record_has_no_file_contents_and_is_private(self):
        record = self.pairfile.with_suffix('.plans') / (self.plan_id + '.json')
        self.assertEqual(oct(record.stat().st_mode & 0o777), '0o600')
        self.assertEqual(json.loads(record.read_text()), self.old)

    def test_next_command_fills_commit_and_expect(self):
        class A: workspace = WORKSPACE; vm = 'relay-do-v0'
        sha = 'f' * 40
        push = guidance.next_command('push', A, '/p/Dubbazi', 'b' * 64, sha, True)
        self.assertEqual(push, 'relay push --workspace %s --project /p/Dubbazi --commit %s --expect %s --vm relay-do-v0' % (WORKSPACE, sha, 'b' * 64))
        pull = guidance.next_command('pull', A, '/p/Dubbazi', 'b' * 64, sha, False)
        self.assertNotIn('--commit', pull); self.assertIn('--update', pull)


if __name__ == '__main__':
    unittest.main()
