"""Join a pre-recorded delegated task cgroup before executing any Codex code."""
import json
import os
from pathlib import Path
import sys


def persist_join_receipt(receipt, directory, inode):
    # An immutable fsynced receipt closes the crash window between joining
    # the scope and the app-server initialize acknowledgement. No Codex
    # code executes until its membership evidence is durable.
    fields = Path('/proc/self/stat').read_text().rsplit(')', 1)[1].split()
    evidence = {'version': 1, 'directory': directory, 'inode': inode,
                'bootId': Path('/proc/sys/kernel/random/boot_id').read_text().strip(),
                'pid': os.getpid(), 'startTicks': fields[19]}
    with open(receipt, 'x', opener=lambda name, flags: os.open(name, flags, 0o600)) as output:
        json.dump(evidence, output)
        output.flush()
        os.fsync(output.fileno())
    parent_fd = os.open(str(Path(receipt).parent), os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(parent_fd)
    finally:
        os.close(parent_fd)


def main():
    directory, inode, *command = sys.argv[1:]
    receipt = None
    if command[:1] == ['--receipt']:
        receipt, *command = command[1:]
    target = Path(directory)
    if not command or not target.name.startswith('relay-task-') or target.resolve() != target or str(target.stat().st_ino) != inode:
        raise RuntimeError('Task scope identity mismatch.')
    # The controller must persist the scope identity before launching this wrapper.
    (target / 'cgroup.procs').write_text(str(os.getpid()))
    relative = str(target.relative_to('/sys/fs/cgroup'))
    if '0::/' + relative not in Path('/proc/self/cgroup').read_text().splitlines():
        raise RuntimeError('Task scope membership could not be verified.')
    if receipt:
        persist_join_receipt(receipt, directory, inode)
    os.execvp(command[0], command)


if __name__ == '__main__':
    main()
