"""Shared, versioned identities and limits for managed first push."""
import hashlib
import json
import os
from pathlib import Path
import re
import unicodedata

PROTOCOL = 1
VERSION = '0.1.0-alpha.1'
MAX_BYTES = 1024 ** 3
MAX_ENTRIES = 20000
MAX_ARCHIVE = 2 * 1024 ** 3
MAX_METADATA = 32 * 1024 ** 2
FREE_FLOOR = 32 * 1024 ** 2


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=True,
                                     separators=(',', ':')).encode('ascii')).hexdigest()


def identity(path):
    path = Path(path)
    if not path.is_absolute() or path.is_symlink() or path.resolve() != path or not path.is_dir():
        raise ValueError('identity_changed: A canonical directory is required.')
    st = path.stat()
    return {'path': str(path), 'device': str(st.st_dev), 'inode': str(st.st_ino)}


def token(value, length=32):
    if not isinstance(value, str) or not re.fullmatch('[0-9a-f]{%d}' % length, value):
        raise ValueError('invalid_request: Invalid operation identity.')
    return value


def validate_source(source):
    if len(source['entries']) > MAX_ENTRIES or sum(x.get('size', 0) for x in source['entries']) > MAX_BYTES:
        raise ValueError('project_limit: First push supports at most 20,000 entries and 1 GiB of included files.')
    if len(json.dumps(source, ensure_ascii=True).encode()) > MAX_METADATA:
        raise ValueError('project_limit: Source metadata exceeds 32 MiB.')
    seen = set()
    for entry in source['entries']:
        path = entry['path']
        if (not isinstance(path, str) or path.startswith('/') or '\0' in path or
                any(part in ('', '.', '..') for part in path.split('/'))):
            raise ValueError('invalid_path: Unsupported source path.')
        folded = unicodedata.normalize('NFC', path).casefold()
        if folded in seen:
            raise ValueError('path_collision: Source paths collide by case or Unicode normalization.')
        seen.add(folded)


def plan_hash(plan):
    return digest({k: v for k, v in plan.items() if k != 'plan_id'})


def registry_path():
    # Match export_workspace.workspace_roots and the controller's default,
    # including when the session-store directory is configured separately.
    return Path(os.environ.get('RELAY_WORKSPACE_REGISTRY_FILE',
                               Path.home() / '.relay-v0/controller/workspaces.json'))


def vm_identity(roots, helper_version):
    from relay_lib import export_workspace as e
    controller = e.controller_directory()
    registry = registry_path()
    for path in (controller, registry):
        if not path.is_absolute() or path.resolve() != path:
            raise ValueError('invalid_configuration: Controller and registry paths must be canonical absolute paths.')
    try:
        machine = Path('/etc/machine-id').read_text().strip()
    except OSError:
        raise ValueError('invalid_configuration: VM machine identity is unavailable.') from None
    return {'protocol': PROTOCOL, 'helper_version': helper_version, 'controller_schema': 3,
            'id': digest({'machine': machine, 'home': identity(Path.home()),
                          'controller': str(controller), 'registry': str(registry),
                          'roots': roots})}
