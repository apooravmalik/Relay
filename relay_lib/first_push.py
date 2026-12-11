#!/usr/bin/env python3
"""Read-only source inventory for a future managed first push."""
import argparse
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from relay_lib import update_workspace
from relay_lib.transfer_plan import _category


def main(argv=None):
    parser = argparse.ArgumentParser(prog='relay first-push-preview')
    parser.add_argument('--project', required=True)
    args = parser.parse_args(argv)
    try:
        root = Path(args.project).expanduser().absolute()
        if root.is_symlink() or not root.is_dir() or root.resolve() != root:
            raise ValueError('Project must be an existing canonical directory.')
        git, entries, exclusions = update_workspace.snapshot(root)
        files = [{'path': entry['path'], 'size': entry['size'], 'category': _category(entry['path'])}
                 for entry in entries if entry['type'] == 'file']
        result = {'status': 'SOURCE_PREVIEW_ONLY', 'project': str(root), 'project_type': git['mode'],
                  'files': files, 'file_count': len(files),
                  'estimated_bytes': sum(item['size'] for item in files), 'exclusions': exclusions,
                  'notice': 'Git-ignored files may be included. This preview does not check a VM or authorize a transfer.'}
        print(json.dumps(result, ensure_ascii=True, indent=2))
        return 0
    except (OSError, RuntimeError, ValueError) as exc:
        print(json.dumps({'status': 'BLOCKED', 'error': str(exc)}, ensure_ascii=True), file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())
