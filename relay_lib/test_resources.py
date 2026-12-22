"""Read-only fence resource preflight and typed descriptor errors through the real CLI.

The fake ssh runs the helper locally; a limit given in RELAY_TEST_NOFILE is
applied with ulimit inside that one helper process (never to the test runner).
"""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
RELAY = ROOT / 'relay'
HELPER = ROOT / 'relay_lib' / 'export_workspace.py'

SSH = '''#!/bin/sh
shift
if [ -n "${RELAY_TEST_NOFILE:-}" ]; then
  ulimit -Sn "${RELAY_TEST_NOFILE%%:*}" && ulimit -Hn "${RELAY_TEST_NOFILE#*:}" || exit 97
fi
exec /bin/sh -c "$1"
'''
RSYNC = ('#!/usr/bin/env python3\nimport os, sys, shlex, shutil\nsrc, dst = sys.argv[-2], sys.argv[-1]\n'
         'src = shlex.split(src.split(":", 1)[1])[0] if ":" in src else src\n'
         'shutil.copyfile(src, dst) if os.path.isfile(src) else shutil.copytree(src, dst, dirs_exist_ok=True)\n')


@unittest.skipUnless(sys.platform.startswith('linux') and shutil.which('age'), 'Linux fence and age')
class ResourcePreflightTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='relay-resources-')
        self.addCleanup(self.temp.cleanup)
        self.base = Path(self.temp.name).resolve()
        self.home = self.base / 'home'
        self.home.mkdir()
        self.source = self.base / 'source'
        (self.source / 'node_modules').mkdir(parents=True)
        for index in range(600):
            directory = self.source / 'node_modules' / ('pkg%d' % (index // 100))
            directory.mkdir(exist_ok=True)
            (directory / ('f%d.js' % index)).write_text('x')
        (self.source / 'app.txt').write_text('app')
        self.dest = self.base / 'projects'
        self.dest.mkdir()
        tools = self.base / 'bin'
        tools.mkdir()
        (tools / 'ssh').write_text(SSH)
        (tools / 'rsync').write_text(RSYNC)
        for tool in tools.iterdir():
            tool.chmod(0o755)
        registry = self.base / 'registry.json'
        registry.write_text(json.dumps({'roots': [str(self.source)]}))
        self.env = {**os.environ, 'HOME': str(self.home), 'PATH': str(tools) + os.pathsep + os.environ['PATH'],
                    'RELAY_WORKSPACE_REGISTRY_FILE': str(registry), 'RELAY_VM': 'relay-v0', 'RELAY_PROGRESS': 'off'}
        self.env.pop('RELAY_REMOTE_HELPER', None)
        self.workspace = hashlib.sha256(os.fsencode(str(self.source))).hexdigest()[:16]

    def pull(self, *extra, nofile=None):
        env = dict(self.env, **({'RELAY_TEST_NOFILE': nofile} if nofile else {}))
        return subprocess.run([str(RELAY), 'pull', '--include-secrets', '--workspace', self.workspace, '--into', str(self.dest),
                               '--json', *extra], env=env, capture_output=True, text=True, timeout=300)

    def test_resources_action_is_read_only(self):
        before = sorted(str(p) for p in self.base.rglob('*'))
        done = subprocess.run([sys.executable, str(HELPER), self.workspace, 'resources'], env=self.env,
                              capture_output=True, text=True, timeout=120)
        self.assertEqual(done.returncode, 0, done.stdout)
        fence = json.loads(done.stdout)['fence']
        self.assertEqual(fence['files'], 601)
        self.assertEqual(fence['heaviest'][0], {'path': 'node_modules', 'files': 600})
        self.assertGreater(fence['publication_required_descriptors'], 2 * 601)
        self.assertEqual(sorted(str(p) for p in self.base.rglob('*')), before)  # no locks, exports or journals

    def test_pull_dry_run_reports_fence_budget(self):
        done = self.pull('--dry-run')
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
        preview = json.loads(done.stdout)
        self.assertEqual(preview['resources']['files'], 601)
        self.assertNotIn('writer_fence_limits', preview['blockers'])

    def test_pull_dry_run_flags_a_hard_limit_below_the_budget(self):
        done = self.pull('--dry-run', nofile='256:256')
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
        preview = json.loads(done.stdout)
        self.assertEqual(preview['resources']['verdict'], 'insufficient')
        self.assertIn('writer_fence_limits', preview['blockers'])

    def test_pull_reports_typed_fd_limit_with_numbers(self):
        done = self.pull(nofile='256:256')
        self.assertEqual(done.returncode, 1)
        reply = json.loads(done.stdout)
        self.assertEqual((reply['error'], reply['reason']), ('writer_unverified', 'fd_limit'))
        self.assertEqual((reply['details']['files'], reply['details']['hard_limit']), (601, 256))
        self.assertIn('Retry with: relay pull --workspace ' + self.workspace, reply['next'])
        self.assertFalse((self.dest / 'source').exists())

    def test_pull_succeeds_when_only_the_soft_limit_is_low(self):
        done = self.pull(nofile='256:8192')
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
        self.assertEqual((self.dest / 'source' / 'app.txt').read_text(), 'app')


if __name__ == '__main__':
    unittest.main()
