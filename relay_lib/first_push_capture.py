"""Create a verified encrypted source capture for a managed first push.

This stage does not publish, register or pair a workspace. The existing capture
engine fences writers and retains only encrypted file content.
"""
import hashlib
import os
from pathlib import Path
import re

from relay_lib import export_workspace
from relay_lib.first_push import source_digest


def capture_source(project, expected_digest, recipient=None):
    root = Path(project).expanduser().absolute()
    if root.is_symlink() or not root.is_dir() or root.resolve() != root:
        raise ValueError('Project must be an existing canonical directory.')
    if not isinstance(expected_digest, str) or not re.fullmatch(r'[0-9a-f]{64}', expected_digest):
        raise ValueError('A valid source preview digest is required.')
    git, entries, exclusions = export_workspace.inspect(root)
    observed = {'project': str(root), 'git': git, 'entries': entries, 'exclusions': exclusions}
    if source_digest(observed) != expected_digest:
        raise ValueError('SOURCE_CHANGED: review the project again before capture.')
    source_id = hashlib.sha256(os.fsencode(str(root))).hexdigest()[:16]
    manifest, metadata = export_workspace.capture(root, source_id, recipient=recipient)
    captured = {'project': str(root), 'git': manifest['git'], 'entries': manifest['entries'],
                'exclusions': manifest['exclusions']}
    if source_digest(captured) != expected_digest:
        # The encrypted artifact remains under Relay's normal retention policy.
        raise ValueError('SOURCE_CHANGED: encrypted capture retained for cleanup; review the project again.')
    return {'transfer_id': manifest['transfer_id'], 'source_digest': expected_digest,
            'manifest': manifest, 'metadata_path': metadata}
