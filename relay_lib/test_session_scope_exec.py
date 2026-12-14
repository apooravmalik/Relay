import contextlib
import errno
import io
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

from relay_lib import session_scope_exec as wrapper


class JoinScopeTests(unittest.TestCase):
    """The launcher must fail closed with a machine-readable code and never exec on failure."""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='relay-scope-exec-')
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.scope = self.root / 'relay-task-00000000-0000-0000-0000-000000000001'
        self.scope.mkdir()
        (self.scope / 'cgroup.procs').write_text('')
        self.inode = str(self.scope.stat().st_ino)

    def code(self, *args, **kwargs):
        with self.assertRaises(wrapper.ScopeJoinError) as caught:
            wrapper.join_scope(*args, **kwargs)
        return caught.exception.code

    def test_invalid_arguments(self):
        self.assertEqual(self.code(str(self.root / 'not-a-task'), self.inode, str(self.root)), 'SCOPE_ARGUMENTS')
        self.assertEqual(self.code(str(self.scope), 'abc', str(self.root)), 'SCOPE_ARGUMENTS')
        self.assertEqual(self.code(str(self.scope), self.inode, 'relative/root'), 'SCOPE_ARGUMENTS')
        self.assertEqual(self.code(str(self.scope), self.inode, '/somewhere/else'), 'SCOPE_ARGUMENTS')

    def test_missing_scope_is_reported_not_created(self):
        shutil.rmtree(self.scope)
        self.assertEqual(self.code(str(self.scope), self.inode, str(self.root)), 'SCOPE_MISSING')
        self.assertFalse(self.scope.exists())

    def test_replaced_scope_is_an_identity_failure(self):
        # A scope recreated under the same name has a different inode than the one recorded.
        self.assertEqual(self.code(str(self.scope), str(int(self.inode) + 1), str(self.root)), 'SCOPE_IDENTITY')
        self.assertEqual((self.scope / 'cgroup.procs').read_text(), '', 'a mismatched scope is never joined')

    def test_symlinked_scope_is_refused(self):
        real = self.root / 'elsewhere'
        real.mkdir()
        link = self.root / 'relay-task-00000000-0000-0000-0000-000000000002'
        link.symlink_to(real)
        self.assertEqual(self.code(str(link), str(real.stat().st_ino), str(self.root)), 'SCOPE_IDENTITY')

    def test_scope_removed_after_identity_check_cannot_be_joined(self):
        """The fence race: the controller closes the scope between our check and our write."""
        def close_scope():
            (self.scope / 'cgroup.procs').unlink()
            self.scope.rmdir()
        self.assertEqual(self.code(str(self.scope), self.inode, str(self.root), before_write=close_scope), 'SCOPE_MISSING')

    def test_kernel_enodev_for_a_removed_cgroup_is_a_missing_scope(self):
        real_open = os.open

        def open_with_enodev(path, flags, *args, **kwargs):
            if path == 'cgroup.procs':
                raise OSError(errno.ENODEV, 'removed')
            return real_open(path, flags, *args, **kwargs)
        with mock.patch.object(os, 'open', open_with_enodev):
            self.assertEqual(self.code(str(self.scope), self.inode, str(self.root)), 'SCOPE_MISSING')

    def test_permission_failure(self):
        real_open = os.open

        def deny(path, flags, *args, **kwargs):
            if path == 'cgroup.procs':
                raise PermissionError(errno.EACCES, 'denied')
            return real_open(path, flags, *args, **kwargs)
        with mock.patch.object(os, 'open', deny):
            self.assertEqual(self.code(str(self.scope), self.inode, str(self.root)), 'SCOPE_PERMISSION')

    def test_membership_must_be_verified_after_the_write(self):
        # A plain file accepts the write but /proc/self/cgroup does not list the scope.
        self.assertEqual(self.code(str(self.scope), self.inode, str(self.root), pid=os.getpid()), 'SCOPE_MEMBERSHIP')
        self.assertEqual((self.scope / 'cgroup.procs').read_text(), str(os.getpid()))


class MainTests(unittest.TestCase):
    def run_main(self, argv, join_error=None):
        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr), mock.patch.object(os, 'execvp') as execvp, \
                mock.patch.object(wrapper, 'join_scope', side_effect=join_error):
            status = wrapper.main(argv)
        return status, stderr.getvalue(), execvp

    def test_failure_prints_one_code_line_and_never_executes_the_command(self):
        for code, status in wrapper.EXIT_CODES.items():
            result = self.run_main(['/x/relay-task-a', '1', '/x', 'codex'], wrapper.ScopeJoinError(code))
            self.assertEqual(result[0], status)
            self.assertEqual(result[1], f'relay-scope-exec: code={code}\n')
            result[2].assert_not_called()

    def test_missing_command_is_an_argument_error(self):
        status, stderr, execvp = self.run_main(['/x/relay-task-a', '1', '/x'])
        self.assertEqual((status, stderr), (70, 'relay-scope-exec: code=SCOPE_ARGUMENTS\n'))
        execvp.assert_not_called()

    def test_success_executes_exactly_the_requested_command(self):
        status, stderr, execvp = self.run_main(['/x/relay-task-a', '1', '/x', 'codex', 'app-server'])
        self.assertEqual(stderr, '')
        execvp.assert_called_once_with('codex', ['codex', 'app-server'])

    def test_exec_failure_after_join_is_reported_without_a_traceback_or_arguments(self):
        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr), mock.patch.object(wrapper, 'join_scope'), \
                mock.patch.object(os, 'execvp', side_effect=FileNotFoundError('secret-argument')):
            status = wrapper.main(['/x/relay-task-a', '1', '/x', 'missing-binary', 'secret-argument'])
        self.assertEqual((status, stderr.getvalue()), (127, 'relay-scope-exec: code=EXEC_FAILED\n'))


@unittest.skipUnless(os.environ.get('RELAY_TEST_DELEGATED_CGROUP') == '1', 'needs a delegated cgroup v2 subtree')
class RealCgroupTests(unittest.TestCase):
    """Joining a real scope, and failing closed once the controller has closed it."""

    def setUp(self):
        self.root = Path(os.environ.get('RELAY_CGROUP_ROOT', '/sys/fs/cgroup'))
        relative = Path(Path('/proc/self/cgroup').read_text().split('0::')[1].splitlines()[0])
        self.scope = self.root / str(relative).lstrip('/') / 'relay-task-11111111-1111-1111-1111-111111111111'
        self.scope.mkdir()
        self.addCleanup(lambda: self.scope.exists() and self.scope.rmdir())

    def launch(self):
        return subprocess.run([sys.executable, wrapper.__file__, str(self.scope), str(self.scope.stat().st_ino), str(self.root),
                               'sh', '-c', 'cat /proc/self/cgroup'], capture_output=True, text=True, timeout=20)

    def test_joined_process_runs_inside_the_scope(self):
        result = self.launch()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('0::/' + str(self.scope.relative_to(self.root)), result.stdout)

    def test_closed_scope_refuses_a_late_launcher(self):
        inode = str(self.scope.stat().st_ino)
        self.scope.rmdir()
        result = subprocess.run([sys.executable, wrapper.__file__, str(self.scope), inode, str(self.root), 'touch', str(self.root / 'must-not-exist')],
                                capture_output=True, text=True, timeout=20)
        self.assertEqual((result.returncode, result.stderr), (71, 'relay-scope-exec: code=SCOPE_MISSING\n'))
        self.assertFalse((self.root / 'must-not-exist').exists())


if __name__ == '__main__':
    unittest.main()
