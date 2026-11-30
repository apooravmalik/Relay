"""Incremental plain transfers and immutable encrypted-download recovery."""
import contextlib
import errno
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from relay_lib import artifacts, import_workspace as importer, update_workspace as update
from relay_lib import test_import_workspace as fixtures


class IncrementalPullTests(unittest.TestCase):
    def setUp(self):
        self.f = fixtures.ImportPreviewTests()
        self.f.setUp()
        self.addCleanup(self.f.doCleanups)

    def initial(self):
        f = self.f
        result = f.run_relay('--workspace', f.workspace_id, '--into', str(f.dest), '--json')
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        return f.dest / 'source'

    def pull(self, project, *extra):
        f = self.f
        result = f.run_relay('--workspace', f.workspace_id, '--into', str(project), '--update', '--json', *extra)
        return result

    def pending(self):
        files = list((self.f.base / '.relay-v0/pairings').glob('*.pending.json'))
        self.assertEqual(len(files), 1)
        return files[0], json.loads(files[0].read_text())

    def test_delta_preserves_large_runtime_and_exclusions_with_noop(self):
        f = self.f
        (f.source / 'large.db').write_bytes(os.urandom(8 * 1024**2))
        (f.source / '.env').write_text('DUMMY=keep\n')
        (f.source / 'file').write_text('old')
        (f.source / 'remove').write_text('remove')
        (f.source / 'empty-old').mkdir()
        project = self.initial()
        inode = (project / 'large.db').stat().st_ino
        (project / 'node_modules').mkdir()
        (project / 'node_modules/local').write_text('local only')
        (f.source / 'file').write_text('changed')
        (f.source / 'added').write_text('new')
        (f.source / 'remove').unlink()
        (f.source / 'empty-old').rmdir()
        (f.source / 'empty-new').mkdir()
        (f.source / 'large.db').chmod(0o700)  # Metadata-only change reuses content.
        preview = json.loads(self.pull(project, '--dry-run').stdout)
        self.assertEqual(preview['estimated_bytes'], 10)
        self.assertEqual(preview['storage']['reused_files'], 2)
        f.env['RELAY_TEST_INTERRUPT'] = '1'
        interrupted = self.pull(project)
        self.assertNotEqual(interrupted.returncode, 0)
        path, op = self.pending()
        self.assertEqual(op['manifest']['delta_from'], op['base']['checkpoint_id'])
        self.assertEqual({item['path'] for item in op['manifest']['payload']}, {'files/file', 'files/added'})
        self.assertLess(op['archive_bytes'], 100000)
        self.assertEqual((project / 'file').read_text(), 'old')
        del f.env['RELAY_TEST_INTERRUPT']
        result = f.run_relay('--resume-update', str(project), '--json')
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        receipt = json.loads(result.stdout)
        self.assertEqual(receipt['transfer']['transfer_id'], op['manifest']['transfer_id'])
        self.assertEqual(receipt['storage']['changed_file_bytes'], 10)
        self.assertFalse(path.exists())
        self.assertNotEqual((project / 'large.db').stat().st_ino, inode)
        self.assertEqual((project / 'large.db').stat().st_mode & 0o777, 0o700)
        self.assertEqual(importer.digest(project / 'large.db'), importer.digest(f.source / 'large.db'))
        self.assertEqual((project / '.env').read_text(), 'DUMMY=keep\n')
        self.assertEqual((project / 'node_modules/local').read_text(), 'local only')
        self.assertFalse((project / 'remove').exists())
        self.assertFalse((project / 'empty-old').exists())
        self.assertTrue((project / 'empty-new').is_dir())
        exports = set((f.base / '.relay-v0/exports').iterdir())
        self.assertEqual(json.loads(self.pull(project).stdout)['status'], 'NO_OP')
        self.assertEqual(set((f.base / '.relay-v0/exports').iterdir()), exports)

    def test_changed_large_file_is_transferred_in_full(self):
        f = self.f
        (f.source / 'file').write_bytes(b'a' * 1024**2)
        project = self.initial()
        (f.source / 'file').write_bytes(b'b' * 1024**2)
        preview = self.pull(project, '--dry-run')
        self.assertEqual(json.loads(preview.stdout)['estimated_bytes'], 1024**2)
        result = self.pull(project)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual((project / 'file').read_bytes(), b'b' * 1024**2)

    def test_reconstruction_never_trusts_changed_local_baseline(self):
        f = self.f
        (f.source / 'file').write_text('unchanged')
        (f.source / 'other').write_text('old')
        project = self.initial()
        (f.source / 'other').write_text('new')
        f.env['RELAY_TEST_INTERRUPT'] = '1'
        self.assertNotEqual(self.pull(project).returncode, 0)
        _, op = self.pending()
        del f.env['RELAY_TEST_INTERRUPT']
        (project / 'file').write_text('local edit')
        result = f.run_relay('--resume-update', str(project), '--json')
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual((project / 'file').read_text(), 'local edit')
        self.assertEqual((project / 'other').read_text(), 'old')
        self.assertEqual(self.pending()[1]['manifest']['transfer_id'], op['manifest']['transfer_id'])

    def test_storage_admission_refuses_before_capture_and_type_changes(self):
        f = self.f
        (f.source / 'file').write_text('old')
        project = self.initial()
        (f.source / 'file').write_text('new')
        args = ['--workspace', f.workspace_id, '--into', str(project), '--update', '--json']
        exports = set((f.base / '.relay-v0/exports').iterdir())
        usage = shutil._ntuple_diskusage(100, 99, 1)
        with patch.dict(os.environ, f.env, clear=True), patch.object(artifacts.shutil, 'disk_usage', return_value=usage), contextlib.redirect_stdout(io.StringIO()) as out:
            self.assertNotEqual(importer.main(args), 0)
        self.assertIn('insufficient_space', out.getvalue())
        self.assertEqual(set((f.base / '.relay-v0/exports').iterdir()), exports)
        (f.source / 'file').unlink(); (f.source / 'file').mkdir()
        result = self.pull(project)
        self.assertIn('type transitions', result.stdout)
        self.assertEqual((project / 'file').read_text(), 'old')

    def test_vm_storage_refusal_precedes_plaintext_capture(self):
        f = self.f
        (f.source / 'file').write_text('unchanged')
        usage = shutil._ntuple_diskusage(100, 99, 1)
        with patch.dict(os.environ, f.env, clear=True), patch.object(artifacts.shutil, 'disk_usage', return_value=usage), patch.object(artifacts.shutil, 'copyfileobj') as copy:
            with self.assertRaisesRegex(artifacts.ArtifactError, 'insufficient_space'):
                update.export_workspace.capture(f.source, f.workspace_id)
            copy.assert_not_called()
        self.assertEqual((f.source / 'file').read_text(), 'unchanged')
        self.assertFalse(list((f.base / '.relay-v0/exports').glob('.capture-*')))

    def test_pending_export_is_pinned_and_abort_releases_it(self):
        f = self.f
        f.enable_managed_handoffs()
        (f.source / 'file').write_text('old')
        project = self.initial()
        (f.source / 'file').write_text('new')
        f.env['RELAY_TEST_INTERRUPT'] = '1'
        self.assertNotEqual(self.pull(project).returncode, 0)
        _, op = self.pending()
        transfer = op['manifest']['transfer_id']
        store = artifacts.ArtifactStore(f.base / '.relay-v0', now=lambda: 10**12)
        self.assertNotIn('export-' + transfer, store.cleanup()['removed'])
        record = next(item for item in store.list(f.workspace_id) if item['id'] == 'export-' + transfer)
        self.assertTrue(record['pinned'])
        result = f.run_relay('--abort-update', str(project), '--json')
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn('export-' + transfer, store.cleanup()['removed'])

    def test_enospc_after_admission_is_recoverable_without_publication(self):
        f = self.f
        f.enable_managed_handoffs()
        (f.source / 'file').write_text('old')
        project = self.initial()
        (f.source / 'file').write_text('new')
        args = ['--workspace', f.workspace_id, '--into', str(project), '--update', '--json']
        with patch.dict(os.environ, f.env, clear=True), patch.object(importer, 'reconstruct', side_effect=OSError(errno.ENOSPC, 'fixture full')), contextlib.redirect_stdout(io.StringIO()):
            self.assertNotEqual(importer.main(args), 0)
        path, op = self.pending()
        self.assertEqual((project / 'file').read_text(), 'old')
        pair = json.loads(Path(op['pairing']).read_text())
        self.assertEqual(pair['checkpoint_id'], op['base']['checkpoint_id'])
        result = f.run_relay('--resume-update', str(project), '--json')
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertFalse(path.exists())
        self.assertEqual((project / 'file').read_text(), 'new')

    def test_wrong_remote_baseline_and_legacy_helper_are_refused(self):
        f = self.f
        (f.source / 'file').write_text('old')
        project = self.initial()
        (f.source / 'file').write_text('new')
        with patch.dict(os.environ, f.env, clear=True):
            pair = json.loads(update.pairing_path(project).read_text())
            baseline = update.cp(pair)
            baseline['transfer_id'] = '0' * 32
            with self.assertRaisesRegex(ValueError, 'checkpoint_mismatch'):
                importer.remote(*importer.ssh_command('relay-v0'), f.workspace_id, 'capture', {'against': baseline})
            original = importer.remote
            def old_helper(*args, **kwargs):
                result = original(*args, **kwargs)
                if args[3] == 'capture': result.pop('transfer_protocol')
                return result
            args = ['--workspace', f.workspace_id, '--into', str(project), '--update', '--json']
            with patch.object(importer, 'remote', side_effect=old_helper), contextlib.redirect_stdout(io.StringIO()) as out:
                self.assertNotEqual(importer.main(args), 0)
            self.assertIn('HELPER_UPGRADE_REQUIRED', out.getvalue())
        self.assertEqual((project / 'file').read_text(), 'old')

    def test_resume_does_not_charge_existing_recovery_archive_twice(self):
        f = self.f
        f.enable_managed_handoffs()
        (f.source / 'file').write_text('old')
        project = self.initial()
        (f.source / 'file').write_text('new')
        original = update.remote_cp
        def fail_prepare(*args, **kwargs):
            if args[3] == 'prepare': raise ValueError('fixture lost prepare response')
            return original(*args, **kwargs)
        args = ['--workspace', f.workspace_id, '--into', str(project), '--update', '--json']
        with patch.dict(os.environ, f.env, clear=True), patch.object(update, 'remote_cp', side_effect=fail_prepare), contextlib.redirect_stdout(io.StringIO()):
            self.assertNotEqual(importer.main(args), 0)
        _, op = self.pending()
        store = artifacts.ArtifactStore(f.base / '.relay-v0')
        recovery = store.root / ('pc-' + op['manifest']['transfer_id'] + '.age')
        self.assertTrue(recovery.exists())
        f.env['RELAY_ARTIFACT_LIMIT_BYTES'] = str(store._usage() + 1)
        result = f.run_relay('--resume-update', str(project), '--json')
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(json.loads(result.stdout)['storage']['additional_recovery_bytes'], 0)
        self.assertEqual((project / 'file').read_text(), 'new')


class DownloadIdentityTests(unittest.TestCase):
    def test_resume_rejects_replaced_archive_or_recipient(self):
        with tempfile.TemporaryDirectory() as root:
            stage = Path(root)
            manifest = {'transfer_id': 'a' * 32, 'workspace_id': 'b' * 16, 'payload': []}
            saved = {'manifest': manifest, 'archive_path': '/private/snapshot.age', 'archive_bytes': 100,
                     'archive_sha256': 'c' * 64}
            store = unittest.mock.MagicMock()
            store.recipient.return_value = 'recipient-a'
            result = subprocess.CompletedProcess([], 12, b'', b'')
            with patch.object(importer, 'remote', return_value=saved), patch.object(artifacts, 'ArtifactStore', return_value=store), patch.object(importer.subprocess, 'run', return_value=result) as transfer:
                with self.assertRaisesRegex(ValueError, 'interrupted'):
                    importer.download_export(['ssh'], 'fixture', {'manifest': manifest}, stage, 'interrupted')
                self.assertEqual((stage / 'snapshot.age').stat().st_mode & 0o777, 0o600)
                transfer.reset_mock()
                for change in ('archive', 'recipient'):
                    if change == 'archive': saved['archive_sha256'] = 'd' * 64
                    else:
                        saved['archive_sha256'] = 'c' * 64
                        store.recipient.return_value = 'recipient-b'
                    with self.assertRaisesRegex(ValueError, 'changed'):
                        importer.download_export(['ssh'], 'fixture', {'manifest': manifest}, stage, 'interrupted')
                transfer.assert_not_called()

    def test_space_aggregates_same_device_and_checks_other_volumes(self):
        with tempfile.TemporaryDirectory() as root:
            first = Path(root)
            usage = shutil._ntuple_diskusage(100, 10, 90)
            with patch.object(artifacts.shutil, 'disk_usage', return_value=usage) as read:
                artifacts.admit_space([(first, 30), (first / 'not-created', 40)], reserve=10)
                self.assertEqual(read.call_count, 1)
                with self.assertRaisesRegex(artifacts.ArtifactError, 'insufficient_space'):
                    artifacts.admit_space([(first, 40), (first / 'other', 50)], reserve=10)
            devices = {str(first): 1, '/dev/shm': 2}
            real_stat = Path.stat
            def stat(path, *args, **kwargs):
                value = real_stat(path, *args, **kwargs)
                if str(path) not in devices: return value
                fields = list(value); fields[2] = devices[str(path)]
                return os.stat_result(fields)
            with patch.object(Path, 'stat', stat), patch.object(artifacts.shutil, 'disk_usage', return_value=usage) as read:
                artifacts.admit_space([(first, 50), (Path('/dev/shm'), 50)], reserve=10)
                self.assertEqual(read.call_count, 2)
