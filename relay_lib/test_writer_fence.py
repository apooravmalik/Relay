import errno
import fcntl
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import textwrap
import unittest
from unittest.mock import patch

from relay_lib import export_workspace as engine

ROOT = Path(__file__).resolve().parents[1]

# Runs in a child process so the descriptor limits never change for the test
# runner. Prints one JSON line: the fence outcome, leases taken and limits.
LIMITED_FENCE = textwrap.dedent('''
    import fcntl, json, resource, sys
    sys.path.insert(0, sys.argv[1])
    soft, hard = int(sys.argv[3]), int(sys.argv[4])
    resource.setrlimit(resource.RLIMIT_NOFILE, (soft, hard))
    from pathlib import Path
    from relay_lib import export_workspace as engine
    leases = []
    real = fcntl.fcntl
    def counting(fd, command, *rest):
        if command == fcntl.F_SETLEASE and rest and rest[0] == fcntl.F_RDLCK:
            leases.append(fd)
        return real(fd, command, *rest)
    fcntl.fcntl = counting
    try:
        with engine.WriterFence(Path(sys.argv[2])) as fence:
            result = {'ok': True, 'pinned': len(fence.fds)}
    except engine.RelayError as exc:
        result = {'ok': False, 'code': exc.code, 'reason': exc.reason, 'details': exc.details, 'text': str(exc)}
    result.update(leases=len(leases), limits=resource.getrlimit(resource.RLIMIT_NOFILE))
    print(json.dumps(result))
''')


@unittest.skipUnless(sys.platform.startswith('linux'), 'Linux writer fence')
class WriterFenceTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='relay-writer-fence-')
        self.addCleanup(self.temp.cleanup)
        self.home = Path(self.temp.name).resolve()
        self.root = self.home / 'workspace'
        self.root.mkdir()
        self.file = self.root / 'file'
        self.file.write_text('original')

    def test_fails_closed_when_a_writer_is_already_open(self):
        with self.file.open('a'):
            with self.assertRaisesRegex(RuntimeError, 'source_busy'):
                with engine.WriterFence(self.root):
                    self.fail('An open writer must prevent verification.')
        with engine.WriterFence(self.root) as fence:
            self.assertEqual(self.file.read_text(), 'original')
            fence.check()

    def test_namespace_change_invalidates_the_fence(self):
        with engine.WriterFence(self.root) as fence:
            (self.root / 'added').mkdir()
            with self.assertRaisesRegex(RuntimeError, 'writer_conflict'):
                fence.check()

    def test_checkpoint_write_restores_pending_state_if_namespace_changes_during_sync(self):
        workspace_id, transfer, endpoint = 'a' * 16, 'b' * 32, 'c' * 64
        with patch.object(Path, 'home', return_value=self.home):
            manifest, _ = engine.capture(self.root, workspace_id)
            base = {key: manifest[key] for key in ('workspace_id', 'source_path', 'transfer_id', 'git', 'entries')}
            base.update(endpoint=endpoint, parent_id=None, generation=0, schema_version=1)
            proposed = dict(base, parent_id=base['transfer_id'], transfer_id=transfer, generation=1)
            engine.checkpoint(self.root, workspace_id, {'action': 'init', 'endpoint': endpoint, 'checkpoint': base})
            export = self.home / '.relay-v0/exports' / transfer
            export.mkdir()
            engine._push_write_json(export / 'manifest.json', proposed)
            engine.checkpoint(self.root, workspace_id, {'action': 'prepare', 'endpoint': endpoint, 'checkpoint': proposed})
            sync_directory = engine._batch_sync_dir

            def sync_with_late_change(directory):
                sync_directory(directory)
                if not (self.root / 'external-directory').exists():
                    os.mkdir(self.root / 'external-directory')

            with engine.WriterFence(self.root) as fence, engine.checkpoint_fence(workspace_id, fence):
                with patch.object(engine, '_batch_sync_dir', side_effect=sync_with_late_change):
                    with self.assertRaisesRegex(RuntimeError, 'writer_conflict'):
                        engine.checkpoint(self.root, workspace_id, {'action': 'commit', 'endpoint': endpoint, 'transfer_id': transfer})
            current = engine.checkpoint(self.root, workspace_id, {'action': 'get', 'endpoint': endpoint})
            self.assertEqual(current, {'checkpoint': base, 'pending': proposed})
            self.assertTrue((self.root / 'external-directory').is_dir())


def make_tree(root, files=600, per_directory=100):
    modules = root / 'node_modules'
    for index in range(files):
        directory = modules / ('pkg%d' % (index // per_directory))
        directory.mkdir(parents=True, exist_ok=True)
        (directory / ('f%d.js' % index)).write_text('x')


@unittest.skipUnless(sys.platform.startswith('linux'), 'Linux writer fence')
class FenceBudgetTests(unittest.TestCase):
    """Typed descriptor/inotify diagnostics and the process-scoped soft-limit raise."""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='relay-fence-budget-')
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve() / 'workspace'
        self.root.mkdir()
        (self.root / 'src').mkdir()
        (self.root / 'src' / 'app.py').write_text('print(1)')

    def limited(self, soft, hard):
        done = subprocess.run([sys.executable, '-c', LIMITED_FENCE, str(ROOT), str(self.root), str(soft), str(hard)],
                              capture_output=True, text=True, timeout=120)
        self.assertEqual(done.returncode, 0, done.stderr)
        return json.loads(done.stdout)

    def test_budget_counts_what_the_fence_pins(self):
        make_tree(self.root, files=250)
        os.link(self.root / 'src' / 'app.py', self.root / 'src' / 'hardlink.py')  # one inode, one descriptor
        (self.root / 'src' / 'link').symlink_to('app.py')  # never opened
        budget = engine.fence_budget([self.root])
        with engine.WriterFence(self.root) as fence:
            self.assertEqual(budget['files'], len(fence.fds))
            self.assertEqual(budget['directories'], len(fence.watches))
        self.assertEqual(budget['files'], 251)
        self.assertEqual(budget['symlinks'], 1)
        self.assertEqual(budget['heaviest'][0], {'path': 'node_modules', 'files': 250})
        self.assertEqual(budget['required_descriptors'], 251 + budget['open_descriptors'] + engine.FENCE_FD_HEADROOM)

    def test_budget_buckets_without_per_file_path_arithmetic(self):
        # M1.2 B1: Path.relative_to per file was most of fence_budget's time on a 24k-file workspace.
        # Only the three heaviest buckets are reported, so each case is checked in its own top three.
        make_tree(self.root, files=40)
        top_level = [p for p in self.root.iterdir() if p.is_file()]  # setUp's files, if any
        for name in ('README.md', 'notes.txt', 'Makefile'):
            (self.root / name).write_text('top')
        (self.root / 'deep' / 'a' / 'b').mkdir(parents=True)
        for index in range(2):
            (self.root / 'deep' / 'a' / 'b' / ('x%d.txt' % index)).write_text('x')
        other = Path(tempfile.mkdtemp(prefix='relay-fence-other-'))
        self.addCleanup(shutil.rmtree, other, True)
        for index in range(50):
            (other / ('obj%d' % index)).write_text('o')
        with patch.object(Path, 'relative_to', side_effect=AssertionError('per-file relative_to')):
            budget = engine.fence_budget([str(self.root) + '/', other])
            with_other = {item['path']: item['files'] for item in budget['heaviest']}
            budget = engine.fence_budget([self.root])
            alone = {item['path']: item['files'] for item in budget['heaviest']}
        self.assertEqual(with_other['(other fenced root)'], 50)
        self.assertEqual(with_other['node_modules'], 40)  # trailing slash on the root changes nothing
        self.assertEqual(alone, {'node_modules': 40, '(top-level files)': 3 + len(top_level), 'deep': 2})

    def test_budget_is_bounded_and_read_only(self):
        make_tree(self.root, files=300)
        before = sorted(p.name for p in self.root.rglob('*'))
        budget = engine.fence_budget([self.root], limit=50)
        self.assertTrue(budget['truncated'])
        self.assertLessEqual(budget['entries'], 50)
        self.assertEqual(sorted(p.name for p in self.root.rglob('*')), before)

    def test_helper_raises_its_own_soft_limit_up_to_the_hard_limit(self):
        make_tree(self.root, files=600)
        result = self.limited(soft=256, hard=8192)
        self.assertTrue(result['ok'], result)
        self.assertEqual(result['pinned'], 601)
        self.assertGreater(result['limits'][0], 601)  # raised for this process only
        self.assertLessEqual(result['limits'][0], 8192)
        self.assertEqual(result['limits'][1], 8192)  # hard limit untouched

    def test_hard_limit_below_budget_fails_fast_before_any_lease(self):
        make_tree(self.root, files=600)
        result = self.limited(soft=256, hard=256)
        self.assertFalse(result['ok'])
        self.assertEqual((result['code'], result['reason']), ('writer_unverified', 'fd_limit'))
        self.assertEqual(result['leases'], 0)
        details = result['details']
        self.assertEqual((details['files'], details['soft_limit'], details['hard_limit']), (601, 256, 256))
        self.assertGreater(details['required_descriptors'], 601)
        self.assertEqual(details['heaviest'][0]['path'], 'node_modules')
        for text in ('601 files', 'at most 256', 'No lease was taken', 'Next step', 'hard nofile limit'):
            self.assertIn(text, result['text'])
        self.assertTrue(result['text'].startswith('writer_unverified: '))  # old CLIs parse this prefix

    def test_watch_limit_fails_fast_before_any_lease(self):
        make_tree(self.root, files=20, per_directory=5)
        real = engine._read_int
        with patch.object(engine, '_read_int', side_effect=lambda path: 2 if path.endswith('max_user_watches') else real(path)), \
                patch.object(engine.fcntl, 'fcntl', wraps=fcntl.fcntl) as calls:
            with self.assertRaises(engine.RelayError) as caught:
                with engine.WriterFence(self.root):
                    self.fail('The fence must not be established.')
        self.assertEqual(caught.exception.reason, 'inotify_watch_limit')
        self.assertFalse([c for c in calls.call_args_list if c.args[1] == fcntl.F_SETLEASE])
        self.assertIn('max_user_watches', caught.exception.message)

    def test_unexpected_emfile_while_pinning_reports_progress_and_numbers(self):
        make_tree(self.root, files=30)
        real, opened = os.open, []

        def exhausted(path, flags, *rest):
            if flags & os.O_NONBLOCK and flags & os.O_NOFOLLOW:
                opened.append(path)
                if len(opened) > 10:
                    raise OSError(errno.EMFILE, 'Too many open files')
            return real(path, flags, *rest)

        with patch.object(engine.os, 'open', side_effect=exhausted):
            with self.assertRaises(engine.RelayError) as caught:
                with engine.WriterFence(self.root):
                    pass
        exc = caught.exception
        self.assertEqual((exc.code, exc.reason), ('writer_unverified', 'fd_limit'))
        self.assertEqual(exc.details['pinned'], 10)
        self.assertEqual(exc.details['errno'], 'EMFILE')
        self.assertIn('Pinned 10 of 31 files', exc.message)

    def test_lease_errors_are_classified(self):
        cases = {errno.EACCES: 'lease_not_owner', errno.EINVAL: 'lease_unsupported', errno.ENFILE: 'system_fd_limit'}
        real = fcntl.fcntl
        for number, reason in cases.items():
            def failing(fd, command, *rest):
                if command == fcntl.F_SETLEASE and rest and rest[0] == fcntl.F_RDLCK:
                    raise OSError(number, os.strerror(number))
                return real(fd, command, *rest)
            with self.subTest(reason=reason), patch.object(engine.fcntl, 'fcntl', side_effect=failing):
                with self.assertRaises(engine.RelayError) as caught:
                    with engine.WriterFence(self.root):
                        pass
                self.assertEqual((caught.exception.code, caught.exception.reason), ('writer_unverified', reason))
                self.assertIn('Next step', caught.exception.message)

    def test_failure_table(self):
        budget = engine.fence_budget([self.root])
        cases = [((errno.ENOSPC, 'watch'), 'inotify_watch_limit'), ((errno.EMFILE, 'monitor'), 'inotify_instance_limit'),
                 ((errno.EACCES, 'open'), 'permission_denied'), ((errno.EPERM, 'scan'), 'permission_denied'),
                 ((errno.EACCES, 'lease'), 'lease_not_owner'), ((errno.EOPNOTSUPP, 'lease'), 'lease_unsupported'),
                 ((errno.EINVAL, 'watch'), 'filesystem_unsupported'), ((errno.ENOENT, 'open'), 'changed'),
                 ((errno.EIO, 'open'), 'unknown')]
        for (number, step), reason in cases:
            with self.subTest(reason=reason, step=step), self.assertRaises(engine.RelayError) as caught:
                engine.fence_failure(OSError(number, os.strerror(number)), step, budget)
            self.assertEqual((caught.exception.code, caught.exception.reason), ('writer_unverified', reason))
            self.assertNotIn('Check filesystem support, permissions, and descriptor limits.', caught.exception.message)
        for number in (errno.EAGAIN, errno.EBUSY):
            with self.assertRaisesRegex(RuntimeError, '^source_busy: '):
                engine.fence_failure(OSError(number, 'busy'), 'lease', budget)

    def test_helper_reply_carries_reason_and_details(self):
        make_tree(self.root, files=400)
        registry = Path(self.temp.name) / 'registry.json'
        registry.write_text(json.dumps({'roots': [str(self.root)]}))
        workspace = engine.hashlib.sha256(os.fsencode(str(self.root))).hexdigest()[:16]
        code = ('import resource, runpy, sys; resource.setrlimit(resource.RLIMIT_NOFILE, (128, 128)); '
                'sys.argv = [sys.argv[1], sys.argv[2], "capture"]; sys.path.insert(0, sys.argv[0].rsplit("/", 1)[0]); '
                'runpy.run_path(sys.argv[0], run_name="__main__")')
        done = subprocess.run([sys.executable, '-c', code, str(ROOT / 'relay_lib/export_workspace.py'), workspace],
                              input='{}', capture_output=True, text=True, timeout=120,
                              env={**os.environ, 'HOME': self.temp.name, 'RELAY_WORKSPACE_REGISTRY_FILE': str(registry)})
        reply = json.loads(done.stdout or '{}')
        self.assertEqual((reply.get('error'), reply.get('reason')), ('writer_unverified', 'fd_limit'), done.stdout + done.stderr)
        self.assertEqual(reply['details']['files'], 401)
        self.assertFalse((Path(self.temp.name) / '.relay-v0' / 'exports').exists() and
                         any((Path(self.temp.name) / '.relay-v0' / 'exports').glob('*/manifest.json')))


@unittest.skipUnless(sys.platform.startswith('linux'), 'Linux writer fence')
class ExcludedPathFencingTests(unittest.TestCase):
    """Excluded directories stay fenced: see docs/writer-fence.md (pruning verdict)."""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='relay-fence-excluded-')
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve() / 'workspace'
        (self.root / 'node_modules' / 'pkg').mkdir(parents=True)
        (self.root / 'node_modules' / 'pkg' / 'index.js').write_text('v1')
        (self.root / '.git' / 'objects').mkdir(parents=True)
        (self.root / '.git' / 'objects' / 'pack').write_text('pack')
        (self.root / 'src.txt').write_text('src')

    def test_writer_in_excluded_directory_breaks_the_fence(self):
        # Publication exchanges the whole tree, including retained excluded files:
        # an unfenced write here would be silently left behind in the old tree.
        for relative in ('node_modules/pkg/index.js', '.git/objects/pack'):
            with self.subTest(path=relative), engine.WriterFence(self.root) as fence:
                with self.assertRaises(BlockingIOError):
                    os.close(os.open(self.root / relative, os.O_WRONLY | os.O_NONBLOCK))
                with self.assertRaisesRegex(RuntimeError, 'writer_conflict'):
                    fence.check()

    def test_namespace_change_in_excluded_directory_breaks_the_fence(self):
        with engine.WriterFence(self.root) as fence:
            (self.root / 'node_modules' / 'pkg' / 'new.js').write_text('added by an install')
            with self.assertRaisesRegex(RuntimeError, 'writer_conflict'):
                fence.check()

    def test_lease_break_with_progress_thread_does_not_kill_the_helper(self):
        # The progress heartbeat thread must not accept SIGIO (default action: terminate).
        code = textwrap.dedent('''
            import os, sys, time
            sys.path.insert(0, sys.argv[1])
            from pathlib import Path
            from relay_lib import export_workspace as engine
            engine.PROGRESS.enable()
            root = Path(sys.argv[2])
            with engine.WriterFence(root) as fence:
                try:
                    os.close(os.open(root / 'src.txt', os.O_WRONLY | os.O_NONBLOCK))
                except BlockingIOError:
                    pass
                time.sleep(1.5)
                try:
                    fence.check()
                    print('no-conflict')
                except RuntimeError as exc:
                    print(str(exc).split(':')[0])
        ''')
        done = subprocess.run([sys.executable, '-c', code, str(ROOT), str(self.root)], capture_output=True, text=True, timeout=60)
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual(done.stdout.strip(), 'writer_conflict')
        self.assertIn('RELAY_PROGRESS ', done.stderr)
