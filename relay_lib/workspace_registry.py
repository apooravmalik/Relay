#!/usr/bin/env python3
"""Serialize workspace registration across controller and handoff processes."""
import fcntl
import json
import os
from pathlib import Path
import sys
import tempfile


def register(registry, directory):
    registry = Path(registry)
    directory = Path(directory)
    if not registry.is_absolute() or not directory.is_absolute():
        raise ValueError('Registry and workspace paths must be absolute.')
    if directory.is_symlink() or not directory.is_dir() or directory.resolve() != directory:
        raise ValueError('Workspace must be a canonical directory.')
    registry.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    lock_path = registry.with_name(registry.name + '.lock')
    fd = os.open(lock_path, os.O_RDWR | os.O_CREAT | getattr(os, 'O_NOFOLLOW', 0), 0o600)
    try:
        with os.fdopen(fd, 'r+') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            try:
                if registry.is_symlink():
                    raise ValueError('Workspace registry must not be a symlink.')
                with registry.open(encoding='utf-8') as stream:
                    data = json.load(stream)
            except FileNotFoundError:
                data = {'roots': []}
            if not isinstance(data, dict) or not isinstance(data.get('roots'), list) or any(
                    not isinstance(root, str) or not os.path.isabs(root) for root in data['roots']):
                raise ValueError('Workspace registry is invalid; registration was not changed.')
            value = str(directory)
            if value in data['roots']:
                return
            data['roots'].append(value)
            temp = None
            try:
                with tempfile.NamedTemporaryFile(mode='w', encoding='utf-8', dir=registry.parent,
                                                 prefix='.relay-registry-', delete=False) as stream:
                    temp = stream.name
                    json.dump(data, stream, ensure_ascii=True)
                    stream.write('\n')
                    stream.flush()
                    os.fsync(stream.fileno())
                os.replace(temp, registry)
                temp = None
                parent = os.open(registry.parent, os.O_RDONLY | getattr(os, 'O_DIRECTORY', 0))
                try:
                    os.fsync(parent)
                finally:
                    os.close(parent)
            finally:
                if temp is not None:
                    os.unlink(temp)
    except BaseException:
        raise


def main():
    try:
        if len(sys.argv) != 3:
            raise ValueError('Usage: workspace_registry.py REGISTRY WORKSPACE')
        register(sys.argv[1], sys.argv[2])
    except (OSError, ValueError) as exc:
        print(str(exc), file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
