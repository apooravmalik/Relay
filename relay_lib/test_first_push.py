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

    def test_remote_destination_preview_does_not_write(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp).resolve()
            root = base / 'project'
            target_root = base / 'vm-projects'
            bin_dir = base / 'bin'
            for directory in (root, target_root, bin_dir):
                directory.mkdir()
            (root / 'file').write_text('hello')
            ssh = bin_dir / 'ssh'
            ssh.write_text('#!/bin/sh\nshift\nexec /bin/sh -c "$1"\n')
            ssh.chmod(0o755)
            helper = RELAY.parent / 'deploy/relay-handoff'
            env = {key: value for key, value in os.environ.items() if not key.startswith('RELAY_')}
            env.update(HOME=str(base), PATH=str(bin_dir) + os.pathsep + os.environ['PATH'],
                       RELAY_REMOTE_HELPER=str(helper), RELAY_PROJECT_ROOTS=str(target_root))
            command = [str(RELAY), 'first-push-preview', '--project', str(root), '--vm', 'fixture']
            listing = subprocess.run(command, env=env, capture_output=True, text=True)
            self.assertEqual(listing.returncode, 0, listing.stderr)
            root_id = json.loads(listing.stdout)['destination_check']['roots'][0]['id']
            result = subprocess.run([*command, '--root-id', root_id, '--name', 'new-project'],
                                    env=env, capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            preview = json.loads(result.stdout)
            self.assertEqual(preview['destination_check']['status'], 'AVAILABLE_UNRESERVED')
            self.assertEqual(len(preview['plan_id']), 64)
            (root / 'file').write_text('changed')
            revised = subprocess.run([*command, '--root-id', root_id, '--name', 'new-project'],
                                     env=env, capture_output=True, text=True)
            self.assertNotEqual(preview['plan_id'], json.loads(revised.stdout)['plan_id'])
            self.assertFalse((target_root / 'new-project').exists())
            (target_root / 'new-project').mkdir()
            collision = subprocess.run([*command, '--root-id', root_id, '--name', 'new-project'],
                                       env=env, capture_output=True, text=True)
            self.assertNotEqual(collision.returncode, 0)
            self.assertIn('destination_exists', json.loads(collision.stderr)['error'])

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
