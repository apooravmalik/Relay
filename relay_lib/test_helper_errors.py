"""Error replies found by the M1.2 real-peer acceptance run (scripts/acceptance/m1_matrix.py).

* X5 disk full: an OSError escaping a helper action became the generic capture_failed
  (or, with a filename, an errno string as the error code and a VM path as the message).
* X5: a transfer ID known only from the helper's reply was presented as resumable.
* X6 changed host key: ssh's own diagnosis was dropped and every cause read
  "Could not obtain a response over SSH".
"""
import contextlib
import errno
import io
import json
import subprocess
import sys
import unittest
from unittest.mock import patch

from relay_lib import export_workspace, import_workspace, progress


def helper_reply(exc):
    """Run the helper's main() with an action whose workspace lookup raises exc."""
    out = io.StringIO()
    with patch.object(sys, 'argv', ['export_workspace.py', 'a' * 16, 'preview']), \
            patch.object(export_workspace, 'resolve_workspace', side_effect=exc), \
            contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
        with self_exit() as code:
            export_workspace.main()
    return json.loads(out.getvalue()), code[0]


@contextlib.contextmanager
def self_exit():
    code = [0]
    try:
        yield code
    except SystemExit as stop:
        code[0] = stop.code


class HelperOsErrorTests(unittest.TestCase):
    def test_disk_full_is_typed_without_paths(self):
        reply, code = helper_reply(OSError(errno.ENOSPC, 'No space left on device'))
        self.assertEqual(code, 1)
        self.assertEqual((reply['error'], reply['reason'], reply['details']), ('capture_failed', 'disk_full', {'errno': 'ENOSPC'}))
        self.assertIn('disk space', reply['message'])

    def test_quota_is_disk_full_too(self):
        reply, _ = helper_reply(OSError(errno.EDQUOT, 'Disk quota exceeded', '/home/relay/.relay-v0/exports/x'))
        self.assertEqual(reply['reason'], 'disk_full')
        self.assertNotIn('/home/relay', json.dumps(reply))

    def test_other_os_error_with_a_filename_no_longer_becomes_the_error_code(self):
        reply, _ = helper_reply(PermissionError(errno.EACCES, 'Permission denied', '/home/relay/secret-dir/file'))
        self.assertEqual((reply['error'], reply['reason'], reply['details']), ('capture_failed', 'os_error', {'errno': 'EACCES'}))
        self.assertNotIn('[Errno', json.dumps(reply))
        self.assertNotIn('secret-dir', json.dumps(reply))

    def test_typed_errors_are_unchanged(self):
        reply, _ = helper_reply(export_workspace.RelayError('workspace_not_found', 'Workspace ID is not registered.'))
        self.assertEqual(reply, {'error': 'workspace_not_found', 'message': 'Workspace ID is not registered.'})


class ResumeWordingTests(unittest.TestCase):
    def test_helper_only_transfer_id_is_not_offered_for_resume(self):
        exc = import_workspace.RemoteError('capture_failed', 'disk', 'disk_full', {'errno': 'ENOSPC'}, 'e' * 32, 'capture')
        extra = import_workspace.error_extra(exc, None, 'relay pull --workspace w --into /p --vm v')
        self.assertEqual(extra['transfer_id'], 'e' * 32)
        self.assertNotIn('Resume with', extra['next'])
        self.assertIn('nothing to resume', extra['next'])
        self.assertIn('Retry with: relay pull --workspace w', extra['next'])
        self.assertEqual(extra['reason'], 'disk_full')

    def test_recorded_transfer_is_still_resumable(self):
        exc = import_workspace.RemoteError('import_failed', 'cut', transfer_id='e' * 32, phase='transfer')
        extra = import_workspace.error_extra(exc, 'e' * 32, 'relay pull --resume ' + 'e' * 32 + ' --vm v')
        self.assertIn('Resume with: relay pull --resume', extra['next'])

    def test_summary_default_is_backward_compatible(self):
        self.assertIn('Resume with', progress.failure_summary('c' * 32, 'relay pull --resume x'))


class UpdateFailureFieldsTests(unittest.TestCase):
    """R6: `pull --update` with a stale helper said update_failed with the code only inside the message."""

    def run_main(self, argv, exc):
        out = io.StringIO()
        target = {'--update': 'run', '--resume-update': 'resume', '--inspect-update': 'manage'}[next(a for a in argv if a.endswith('-update') or a == '--update')]
        with patch.object(import_workspace.update_workspace, target, side_effect=exc), contextlib.redirect_stdout(out):
            code = import_workspace.main(argv)
        return code, json.loads(out.getvalue())

    def test_stale_helper_on_update_carries_reason_and_repair(self):
        exc = import_workspace.RemoteError('helper_upgrade_required', 'The VM helper is older than this CLI.', 'stale_helper',
                                           {'repair': 'relay setup-host --vm v --upgrade-helper /opt/r --yes', 'candidates': ['/opt/r']})
        for argv in (['--workspace', 'a' * 16, '--into', '/tmp/x', '--update', '--vm', 'v', '--json'],
                     ['--resume-update', '/tmp/x', '--vm', 'v', '--json'], ['--inspect-update', '/tmp/x', '--vm', 'v', '--json']):
            code, reply = self.run_main(argv, exc)
            self.assertEqual(code, 1)
            self.assertEqual(reply['error'], 'update_failed')  # unchanged top-level code
            self.assertTrue(reply['message'].startswith('helper_upgrade_required: '))
            self.assertEqual(reply['reason'], 'stale_helper')
            self.assertEqual(reply['details']['repair'], 'relay setup-host --vm v --upgrade-helper /opt/r --yes')

    def test_plain_errors_on_update_are_unchanged(self):
        code, reply = self.run_main(['--workspace', 'a' * 16, '--into', '/tmp/x', '--update', '--vm', 'v', '--json'],
                                    ValueError('CONFLICT: both sides changed.'))
        self.assertEqual(reply, {'schema_version': 1, 'error': 'update_failed', 'message': 'CONFLICT: both sides changed.'})


CHANGED = (b'@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\n'
           b'@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\n'
           b'Host key verification failed.\n')


class SshFailureTests(unittest.TestCase):
    def test_changed_host_key_is_named_with_the_fix(self):
        exc = import_workspace.ssh_failure(255, CHANGED)
        self.assertIsInstance(exc, ValueError)  # every caller catches ValueError
        self.assertEqual(exc.reason, 'host_key_changed')
        self.assertIn('Could not obtain a response over SSH', str(exc))
        self.assertIn('Verify the new fingerprint with the operator', str(exc))
        self.assertNotIn('WARNING', str(exc))  # ssh's text is classified, not echoed

    def test_unclassified_or_remote_failures_keep_the_generic_message(self):
        for code, err in ((255, b''), (255, b'kex_exchange_identification: read: reset'), (1, CHANGED)):
            exc = import_workspace.ssh_failure(code, err)
            self.assertEqual(type(exc), ValueError)
            self.assertEqual(str(exc), import_workspace.SSH_NO_RESPONSE)

    def test_handshake_reports_the_host_key_change(self):
        done = subprocess.CompletedProcess([], 255, b'', CHANGED)
        import_workspace._verified_helpers.clear()
        with patch.object(import_workspace.subprocess, 'run', return_value=done):
            with self.assertRaises(import_workspace.RemoteError) as caught:
                import_workspace.ensure_helper(['ssh'], 'vm')
        self.assertEqual(caught.exception.reason, 'host_key_changed')

    def test_helper_call_reports_the_host_key_change_from_stderr(self):
        class Renderer:
            last, other = None, [CHANGED]
        with patch.object(import_workspace, 'ensure_helper'), \
                patch.object(import_workspace, '_run_helper', return_value=(255, b'', Renderer())):
            with self.assertRaises(import_workspace.RemoteError) as caught:
                import_workspace.remote(['ssh'], 'vm', 'a' * 16, 'preview')
        self.assertEqual(caught.exception.reason, 'host_key_changed')

    def test_run_helper_keeps_non_progress_stderr_for_classification(self):
        script = ("import sys; sys.stderr.write('RELAY_PROGRESS {\"v\":1,\"event\":\"phase\",\"phase\":\"scan\"}\\n'"
                  " + 'Host key verification failed.\\n'); print('{}')")
        with patch.dict('os.environ', {'RELAY_PROGRESS': 'off'}):
            # _run_helper runs [*ssh, host, command]: here python3 -c SCRIPT.
            code, out, renderer = import_workspace._run_helper([sys.executable], '-c', script, None)
        self.assertEqual((code, json.loads(out)), (0, {}))
        self.assertEqual(renderer.other, [b'Host key verification failed.\n'])
        self.assertEqual(renderer.last['phase'], 'scan')


if __name__ == '__main__':
    unittest.main()
