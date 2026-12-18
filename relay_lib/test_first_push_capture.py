import os
import subprocess
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from relay_lib import artifacts, export_workspace, first_push_capture, import_workspace
from relay_lib.first_push import source_digest


class FirstPushCaptureTests(unittest.TestCase):
    def test_capture_is_encrypted_and_rejects_stale_preview(self):
        with tempfile.TemporaryDirectory() as temp:
            home = Path(temp).resolve()
            root = home / 'project'
            root.mkdir()
            (root / 'file').write_text('synthetic example')
            git, entries, exclusions = export_workspace.inspect(root)
            digest = source_digest({'project': str(root), 'git': git, 'entries': entries, 'exclusions': exclusions})
            with patch.object(Path, 'home', return_value=home), patch.dict(os.environ, {**{k: v for k, v in os.environ.items() if not k.startswith('RELAY_')},
                    'RELAY_ARTIFACT_FREE_BYTES': '0', 'RELAY_ARTIFACT_LIMIT_BYTES': str(1024 * 1024)}, clear=True):
                with self.assertRaisesRegex(ValueError, 'SOURCE_CHANGED'):
                    first_push_capture.capture_source(root, '0' * 64)
                capture = first_push_capture.capture_source(root, digest)
                store = artifacts.ArtifactStore()
                archive = store.get('export-' + capture['transfer_id'], capture['manifest']['workspace_id'])
                self.assertNotIn(b'synthetic example', archive.read_bytes())
                with tempfile.TemporaryDirectory(dir=home) as target:
                    payload = artifacts.decrypt_archive(archive, store, Path(target))
                    self.assertEqual((payload / 'files/file').read_text(), 'synthetic example')
                self.assertEqual(capture['manifest']['entries'], entries)


    def test_git_capture_reconstructs_dirty_worktree_and_index(self):
        with tempfile.TemporaryDirectory() as temp:
            home = Path(temp).resolve()
            root = home / 'project'
            root.mkdir()
            def git(*args):
                return subprocess.check_output(['git', '-C', str(root), *args])
            git('init', '-q')
            (root / 'file').write_text('committed')
            git('add', 'file')
            git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture')
            (root / 'file').write_text('staged')
            git('add', 'file')
            (root / 'file').write_text('worktree')
            (root / 'untracked').write_text('new')
            git_state, entries, exclusions = export_workspace.inspect(root)
            digest = source_digest({'project': str(root), 'git': git_state, 'entries': entries, 'exclusions': exclusions})
            with patch.object(Path, 'home', return_value=home), patch.dict(os.environ, {**{k: v for k, v in os.environ.items() if not k.startswith('RELAY_')},
                    'RELAY_ARTIFACT_FREE_BYTES': '0', 'RELAY_ARTIFACT_LIMIT_BYTES': str(4 * 1024 * 1024)}, clear=True):
                capture = first_push_capture.capture_source(root, digest)
                store = artifacts.ArtifactStore()
                archive = store.get('export-' + capture['transfer_id'], capture['manifest']['workspace_id'])
                with tempfile.TemporaryDirectory(dir=home) as target:
                    payload = artifacts.decrypt_archive(archive, store, Path(target))
                    import_workspace.verify_payload(payload, capture['manifest'])
                    reconstructed = home / 'restored'
                    import_workspace.reconstruct(payload, reconstructed, capture['manifest'])
                    import_workspace.verify_project(reconstructed, capture['manifest'])
                    self.assertEqual((reconstructed / 'file').read_text(), 'worktree')
                    self.assertEqual(subprocess.check_output(['git', '-C', str(reconstructed), 'show', ':file']), b'staged')
                    self.assertEqual((reconstructed / 'untracked').read_text(), 'new')


if __name__ == '__main__':
    unittest.main()
