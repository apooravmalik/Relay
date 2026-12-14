"""Join a pre-recorded delegated task cgroup before executing any Codex code.

Usage: session_scope_exec.py DIRECTORY INODE CGROUP_ROOT COMMAND [ARG...]

The controller persists DIRECTORY/INODE before launching this wrapper. Joining goes
through a directory file descriptor so the identity check and the write to
cgroup.procs cannot be separated by a path swap. If the controller later removes the
(empty) scope to fence a pre-join launcher, joining fails (ENOENT/ENODEV) and no task
code runs. Failures print one machine-readable line, `relay-scope-exec: code=CODE`,
that the controller maps to a reason; nothing else (no paths, no arguments) is printed.
"""
import errno
import os
from pathlib import Path
import sys

EXIT_CODES = {
    'SCOPE_ARGUMENTS': 70,
    'SCOPE_MISSING': 71,
    'SCOPE_IDENTITY': 72,
    'SCOPE_PERMISSION': 73,
    'SCOPE_MEMBERSHIP': 74,
}


class ScopeJoinError(Exception):
    def __init__(self, code):
        super().__init__(code)
        self.code = code


def join_scope(directory, inode, root, pid=None, before_write=None):
    """Move this process into the recorded scope, or raise ScopeJoinError."""
    pid = os.getpid() if pid is None else pid
    target = Path(directory)
    if not target.name.startswith('relay-task-') or not inode.isdigit() or not Path(root).is_absolute():
        raise ScopeJoinError('SCOPE_ARGUMENTS')
    try:
        if target.resolve() != target or Path(root).resolve() != Path(root):
            raise ScopeJoinError('SCOPE_IDENTITY')
        relative = target.relative_to(root)
    except FileNotFoundError:
        raise ScopeJoinError('SCOPE_MISSING')
    except ValueError:
        raise ScopeJoinError('SCOPE_ARGUMENTS')
    try:
        directory_fd = os.open(str(target), os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    except OSError as error:
        raise ScopeJoinError(_classify(error))
    try:
        if str(os.fstat(directory_fd).st_ino) != inode:
            raise ScopeJoinError('SCOPE_IDENTITY')
        if before_write:
            before_write()
        try:
            procs_fd = os.open('cgroup.procs', os.O_WRONLY | os.O_CLOEXEC, dir_fd=directory_fd)
            try:
                os.write(procs_fd, str(pid).encode())
            finally:
                os.close(procs_fd)
        except OSError as error:
            # ENODEV: the cgroup was removed after we opened it.
            raise ScopeJoinError(_classify(error))
    finally:
        os.close(directory_fd)
    if '0::/' + str(relative) not in Path('/proc/self/cgroup').read_text().splitlines():
        raise ScopeJoinError('SCOPE_MEMBERSHIP')


def _classify(error):
    if error.errno in (errno.ENOENT, errno.ENODEV, errno.ENOTDIR):
        return 'SCOPE_MISSING'
    if error.errno in (errno.EACCES, errno.EPERM, errno.EROFS):
        return 'SCOPE_PERMISSION'
    if error.errno == errno.ELOOP:
        return 'SCOPE_IDENTITY'
    return 'SCOPE_MEMBERSHIP'


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    try:
        if len(argv) < 4:
            raise ScopeJoinError('SCOPE_ARGUMENTS')
        directory, inode, root, *command = argv
        join_scope(directory, inode, root)
    except ScopeJoinError as error:
        sys.stderr.write(f'relay-scope-exec: code={error.code}\n')
        sys.stderr.flush()
        return EXIT_CODES[error.code]
    try:
        os.execvp(command[0], command)
    except OSError:
        # The scope was joined, so the failure is reported but no code ran.
        sys.stderr.write('relay-scope-exec: code=EXEC_FAILED\n')
        return 127


if __name__ == '__main__':
    sys.exit(main())
