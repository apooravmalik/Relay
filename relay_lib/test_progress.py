"""Progress channel: helper RELAY_PROGRESS lines, client rendering, stdout compatibility."""
import hashlib
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

from relay_lib import export_workspace, import_workspace, progress

ROOT = Path(__file__).resolve().parents[1]
HELPER = ROOT / 'relay_lib' / 'export_workspace.py'


class SanitizeTests(unittest.TestCase):
    def test_only_known_fields_survive(self):
        record = progress.parse(b'RELAY_PROGRESS ' + json.dumps({
            'v': 1, 'event': 'progress', 'phase': 'capture', 'done': 3, 'total': 9, 'bytes': 10, 'elapsed': 1.25,
            'transfer_id': 'a' * 32, 'path': '/home/x/.env', 'message': '\x1b[2Jowned', 'secret': 'TOKEN=1'}).encode() + b'\n')
        self.assertEqual(record, {'v': 1, 'event': 'progress', 'phase': 'capture', 'done': 3, 'total': 9, 'bytes': 10,
                                  'elapsed': 1.2, 'transfer_id': 'a' * 32})

    def test_rejects_unknown_phase_bad_numbers_and_ids(self):
        self.assertIsNone(progress.parse(b'RELAY_PROGRESS {"phase": "\\u001b[31mred"}'))
        self.assertIsNone(progress.parse(b'RELAY_PROGRESS not json'))
        self.assertIsNone(progress.parse(b'ordinary stderr line'))
        record = progress.parse(b'RELAY_PROGRESS {"phase": "scan", "done": -1, "total": true, "transfer_id": "../../x"}')
        self.assertEqual(record, {'v': 1, 'phase': 'scan', 'event': 'progress'})


class RendererTests(unittest.TestCase):
    line = b'RELAY_PROGRESS {"v":1,"event":"progress","phase":"fence","done":5,"total":10,"elapsed":3,"transfer_id":"' + b'b' * 32 + b'"}\n'

    def test_json_mode_passes_validated_records_through(self):
        out = io.StringIO()
        renderer = progress.Renderer(out, 'json')
        self.assertTrue(renderer.feed(self.line))
        self.assertFalse(renderer.feed(b'git: something on stderr\n'))
        text = out.getvalue()
        self.assertTrue(text.startswith('RELAY_PROGRESS {'))
        self.assertEqual(json.loads(text.split(' ', 1)[1])['phase'], 'fence')
        self.assertEqual(renderer.transfer_id, 'b' * 32)

    def test_off_mode_is_silent_but_tracks_state(self):
        out = io.StringIO()
        renderer = progress.Renderer(out, 'off')
        renderer.feed(self.line)
        self.assertEqual(out.getvalue(), '')
        self.assertEqual(renderer.last['phase'], 'fence')

    def test_pipe_mode_prints_phase_changes_and_throttles(self):
        out = io.StringIO()
        renderer = progress.Renderer(out, 'auto')
        renderer.feed(self.line)
        renderer.feed(self.line.replace(b'"done":5', b'"done":6'))  # same phase, within 10 s: suppressed
        renderer.feed(self.line.replace(b'fence', b'capture'))
        lines = out.getvalue().splitlines()
        self.assertEqual(len(lines), 2)
        self.assertEqual(lines[0], 'relay: fence, 5/10 files, 0:03 (transfer ' + 'b' * 32 + ')')
        self.assertTrue(lines[1].startswith('relay: capture'))

    def test_env_selects_mode(self):
        for value, expected in (('json', 'json'), ('OFF', 'off'), ('bogus', 'auto'), ('', 'auto')):
            with patch.dict(os.environ, {'RELAY_PROGRESS': value}):
                self.assertEqual(progress.mode(), expected)

    def test_failure_summary_names_transfer_and_resume(self):
        text = progress.failure_summary('c' * 32, 'relay pull --resume ' + 'c' * 32 + ' --vm v', 'transfer')
        self.assertIn('c' * 32, text)
        self.assertIn('Resume with: relay pull --resume', text)
        self.assertIn('Retry with', progress.failure_summary(None, 'relay pull --workspace x'))


class HelperProgressTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='relay-progress-')
        self.addCleanup(self.temp.cleanup)
        self.home = Path(self.temp.name).resolve()
        self.root = self.home / 'workspace'
        self.root.mkdir()
        for index in range(20):
            (self.root / ('file%d.txt' % index)).write_text('content %d' % index)
        (self.root / '.env').write_text('TOKEN=never-in-progress')
        registry = self.home / 'registry.json'
        registry.write_text(json.dumps({'roots': [str(self.root)]}))
        self.env = {**os.environ, 'HOME': str(self.home), 'RELAY_WORKSPACE_REGISTRY_FILE': str(registry)}
        self.workspace = hashlib.sha256(os.fsencode(str(self.root))).hexdigest()[:16]

    def helper(self, action, *extra, stdin=None):
        return subprocess.run([sys.executable, str(HELPER), self.workspace, action, *extra], input=stdin,
                              capture_output=True, env=self.env, timeout=120)

    def test_stdout_is_byte_identical_with_progress(self):
        plain = self.helper('preview')
        streamed = self.helper('preview', '--progress')
        self.assertEqual(plain.returncode, 0, plain.stdout)
        self.assertEqual(plain.stdout, streamed.stdout)
        self.assertEqual(plain.stderr, b'')
        lines = [line for line in streamed.stderr.splitlines() if line.startswith(b'RELAY_PROGRESS ')]
        self.assertTrue(lines)
        self.assertTrue(all(progress.parse(line) for line in lines))

    def test_capture_progress_covers_phases_and_leaks_nothing(self):
        done = self.helper('capture', '--progress', stdin=b'{}')
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
        records = [json.loads(line.split(b' ', 1)[1]) for line in done.stderr.splitlines() if line.startswith(b'RELAY_PROGRESS ')]
        phases = [r['phase'] for r in records if r['event'] == 'phase']
        for phase in ('fence', 'scan', 'capture', 'verify', 'stage'):
            self.assertIn(phase, phases)
        transfer = json.loads(done.stdout)['manifest']['transfer_id']
        self.assertIn(transfer, {r.get('transfer_id') for r in records})
        self.assertNotIn(b'TOKEN', done.stderr)
        self.assertNotIn(b'.env', done.stderr)
        self.assertNotIn(os.fsencode(str(self.root)), done.stderr)
        for record in records:
            self.assertLessEqual(set(record), {'v', 'event', 'phase', 'done', 'total', 'bytes', 'total_bytes', 'elapsed', 'transfer_id'})

    def test_heartbeat_repeats_state_while_idle(self):
        read_fd, write_fd = os.pipe()
        saved = os.dup(2)
        meter = export_workspace.Progress()
        meter.HEARTBEAT = 0.3
        try:
            os.dup2(write_fd, 2)
            meter.enable()
            meter.transfer('d' * 32)
            meter.phase('transfer')
            time.sleep(1.6)
            meter.stop()
        finally:
            os.dup2(saved, 2)
            os.close(saved)
            os.close(write_fd)
        with os.fdopen(read_fd, 'rb') as stream:
            records = [json.loads(line.split(b' ', 1)[1]) for line in stream.read().splitlines()]
        beats = [r for r in records if r['event'] == 'heartbeat']
        self.assertGreaterEqual(len(beats), 1)
        self.assertTrue(all(r['phase'] == 'transfer' and r['transfer_id'] == 'd' * 32 for r in beats))

    def test_old_helpers_ignore_the_progress_flag(self):
        # The flag is appended after the action; helpers read only argv[1:3].
        command = import_workspace.remote_command(self.workspace, 'preview', ('--progress',))
        self.assertEqual(command.count(' preview --progress'), 2)  # installed and embedded branches
        done = self.helper('policy', '--progress', 'ignored-extra')
        self.assertEqual(done.returncode, 0, done.stdout)


class ClientStreamingTests(unittest.TestCase):
    """remote() streams progress from stderr and keeps stdout parsing unchanged."""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='relay-progress-client-')
        self.addCleanup(self.temp.cleanup)
        self.script = Path(self.temp.name) / 'fake-ssh'
        self.script.write_text('#!/usr/bin/env python3\n'
                               'import sys, json\n'
                               'sys.stderr.write("RELAY_PROGRESS " + json.dumps({"v":1,"event":"phase","phase":"capture","transfer_id":"e"*32}) + "\\n")\n'
                               'sys.stderr.write("noise that is not shown\\n")\n'
                               'mode = sys.argv[-1]\n'
                               'print(json.dumps({"error":"writer_unverified","message":"m","reason":"fd_limit","details":{"files":9}}) if "fail" in mode else json.dumps({"ok": True}))\n'
                               'sys.exit(1 if "fail" in mode else 0)\n')
        self.script.chmod(0o755)

    def run_helper(self, mode):
        err = io.StringIO()
        with patch.dict(os.environ, {'RELAY_PROGRESS': 'json'}), patch.object(sys, 'stderr', err), \
                patch.object(import_workspace, 'ensure_helper', return_value={}), \
                patch.object(import_workspace, 'remote_command', side_effect=lambda *a, **k: mode):
            try:
                return import_workspace.remote([str(self.script)], 'host', 'w' * 16, 'preview'), err.getvalue()
            except import_workspace.RemoteError as exc:
                return exc, err.getvalue()

    def test_success_keeps_stdout_json(self):
        result, err = self.run_helper('ok')
        self.assertEqual(result, {'ok': True})
        self.assertIn('RELAY_PROGRESS {', err)
        self.assertNotIn('noise', err)

    def test_failure_carries_reason_transfer_and_phase(self):
        exc, _ = self.run_helper('fail')
        self.assertIsInstance(exc, ValueError)  # existing callers catch ValueError
        self.assertEqual(str(exc), 'writer_unverified: m')
        self.assertEqual((exc.reason, exc.details, exc.transfer_id, exc.phase), ('fd_limit', {'files': 9}, 'e' * 32, 'capture'))
        extra = import_workspace.error_extra(exc, resume='relay pull --resume x')
        self.assertEqual(extra['transfer_id'], 'e' * 32)
        self.assertIn('during capture', extra['next'])


if __name__ == '__main__':
    unittest.main()
