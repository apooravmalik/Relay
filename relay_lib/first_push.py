#!/usr/bin/env python3
"""Read-only source inventory for a future managed first push."""
import argparse
import hashlib
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from relay_lib import export_workspace, import_workspace
from relay_lib.transfer_plan import _category


def source_digest(source):
    return hashlib.sha256(json.dumps(source, sort_keys=True, ensure_ascii=True,
                                     separators=(',', ':')).encode('ascii')).hexdigest()


def plan_id(source_hash, vm, destination):
    """Identify an advisory review; an eventual apply must independently revalidate it."""
    if destination.get('status') != 'AVAILABLE_UNRESERVED':
        raise ValueError('A destination must be selected before identifying a plan.')
    identity = {'schema_version': 1, 'source_digest': source_hash, 'vm': vm,
                'root_id': destination['root']['id'], 'destination': destination['destination']}
    return source_digest(identity)


def main(argv=None):
    parser = argparse.ArgumentParser(prog='relay first-push-preview')
    parser.add_argument('--project', required=True)
    parser.add_argument('--vm', help='SSH alias for the managed VM')
    parser.add_argument('--root-id', help='project root ID from helper destination discovery')
    parser.add_argument('--name', help='new VM workspace name')
    args = parser.parse_args(argv)
    if (args.root_id or args.name) and not (args.vm and args.root_id and args.name):
        parser.error('--vm, --root-id and --name must be provided together')
    try:
        root = Path(args.project).expanduser().absolute()
        if root.is_symlink() or not root.is_dir() or root.resolve() != root:
            raise ValueError('Project must be an existing canonical directory.')
        git, entries, exclusions = export_workspace.inspect(root)
        # This identifies the observed source state only; it is not transfer approval.
        source = {'project': str(root), 'git': git, 'entries': entries, 'exclusions': exclusions}
        digest = source_digest(source)
        files = [{'path': entry['path'], 'size': entry['size'], 'category': _category(entry['path'])}
                 for entry in entries if entry['type'] == 'file']
        result = {'schema_version': 1, 'status': 'SOURCE_PREVIEW_ONLY', 'project': str(root),
                  'source_digest': digest, 'project_type': git['mode'],
                  'files': files, 'file_count': len(files),
                  'estimated_bytes': sum(item['size'] for item in files), 'exclusions': exclusions,
                  'potentially_sensitive': [item['path'] for item in files if item['category'] == 'sensitive-runtime'],
                  'notice': 'Git-ignored files may be included. Sensitive-name detection is incomplete. This preview does not check a VM or authorize a transfer.'}
        if args.vm:
            ssh, host = import_workspace.ssh_command(args.vm)
            request = {'root_id': args.root_id, 'name': args.name} if args.root_id else {}
            result['destination_check'] = import_workspace.remote(ssh, host, '-', 'first_push_destination', request)
            result['vm'] = args.vm
            if args.root_id:
                result['plan_id'] = plan_id(digest, args.vm, result['destination_check'])
            result['notice'] = ('Git-ignored files may be included. Sensitive-name detection is incomplete. '
                                'A destination check is not a reservation or approval to transfer.')
        print(json.dumps(result, ensure_ascii=True, indent=2))
        return 0
    except (OSError, RuntimeError, ValueError) as exc:
        print(json.dumps({'status': 'BLOCKED', 'error': str(exc)}, ensure_ascii=True), file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())
