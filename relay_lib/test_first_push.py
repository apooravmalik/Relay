import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

RELAY = Path(__file__).resolve().parents[1] / 'relay'


class FirstPushPreviewTests(unittest.TestCase):
    def test_preview_reports_inclusions_and_exclusions_without_writing(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / 'project'
            root.mkdir()
            (root / '.env').write_text('secret')
            (root / '.relayignore').write_text('exclude private\n')
            (root / 'private').write_text('hidden')
            (root / 'node_modules').mkdir()
            (root / 'node_modules' / 'dependency').write_text('ignored')
            before = sorted(str(p.relative_to(root)) for p in root.rglob('*'))
            result = subprocess.run([str(RELAY), 'first-push-preview', '--project', str(root)], capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            report = json.loads(result.stdout)
            self.assertEqual(report['status'], 'SOURCE_PREVIEW_ONLY')
            self.assertIn('.env', [item['path'] for item in report['files']])
            self.assertIn('private', report['exclusions'])
            self.assertIn('node_modules', report['exclusions'])
            self.assertEqual(before, sorted(str(p.relative_to(root)) for p in root.rglob('*')))

    def test_digest_changes_with_content_and_git_ignored_file_is_visible(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / 'project'
            root.mkdir()
            subprocess.run(['git', 'init', '-q', str(root)], check=True)
            (root / '.gitignore').write_text('.env\n')
            (root / '.env').write_text('first')
            def preview():
                result = subprocess.run([str(RELAY), 'first-push-preview', '--project', str(root)], capture_output=True, text=True)
                self.assertEqual(result.returncode, 0, result.stderr)
                return json.loads(result.stdout)
            first = preview()
            self.assertEqual(first['project_type'], 'git_unborn')
            self.assertIn('.env', first['potentially_sensitive'])
            self.assertEqual(first['source_digest'], preview()['source_digest'])
            (root / '.env').write_text('second')
            self.assertNotEqual(first['source_digest'], preview()['source_digest'])

    def test_git_subdirectory_is_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / 'project'
            root.mkdir()
            subprocess.run(['git', 'init', '-q', str(root)], check=True)
            child = root / 'child'
            child.mkdir()
            result = subprocess.run([str(RELAY), 'first-push-preview', '--project', str(child)], capture_output=True, text=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn('unsupported_git_state', json.loads(result.stderr)['error'])

    def test_rejects_symlink_root(self):
        with tempfile.TemporaryDirectory() as tmp:
            link = Path(tmp) / 'link'
            link.symlink_to(Path(tmp), target_is_directory=True)
            result = subprocess.run([str(RELAY), 'first-push-preview', '--project', str(link)], capture_output=True, text=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(json.loads(result.stderr)['status'], 'BLOCKED')


if __name__ == '__main__':
    unittest.main()
