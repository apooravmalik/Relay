#!/usr/bin/env python3
"""Ask before secrets move: list the sensitive files a transfer would carry and require a yes.

Runs before `relay push --workspace` and `relay pull --workspace`. It shows names and sizes only,
never contents, and changes nothing on disk. Declining cancels the transfer."""
import argparse
import json
import os
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from relay_lib import export_workspace, import_workspace as imp, update_workspace as upd

SKIP = ('dry_run', 'resume', 'inspect', 'rollback', 'abort_import', 'resume_update', 'inspect_update', 'abort_update')


def build_parser():
    p = argparse.ArgumentParser(prog='relay consent', add_help=False)
    p.add_argument('direction', choices=('push', 'pull'))
    p.add_argument('--workspace'); p.add_argument('--project'); p.add_argument('--into'); p.add_argument('--file')
    p.add_argument('--vm', default='relay-v0'); p.add_argument('--json', action='store_true')
    p.add_argument('--include-secrets', action='store_true')
    p.add_argument('--update', action='store_true'); p.add_argument('--dry-run', action='store_true')
    p.add_argument('--resume', nargs='?', const=True); p.add_argument('--inspect', action='store_true'); p.add_argument('--rollback', action='store_true')
    p.add_argument('--abort-import'); p.add_argument('--resume-update'); p.add_argument('--inspect-update'); p.add_argument('--abort-update')
    return p


def size_text(size):
    for unit in ('B', 'KiB', 'MiB', 'GiB'):
        if size < 1024 or unit == 'GiB': return '%d %s' % (size, unit) if unit == 'B' else '%.1f %s' % (size, unit)
        size /= 1024


def protected(entries, rules, changed=None, only=None):
    """Sensitive regular files that this transfer would actually carry."""
    found = []
    for entry in entries:
        path = entry['path']
        if entry.get('type') != 'file' or (only and path != only) or (changed is not None and path not in changed): continue
        if changed is not None and changed[path] == 'deleted': continue
        if export_workspace.relayignore_disposition(path, rules) == 'protect': found.append((path, entry.get('size', 0)))
    return sorted(found)


def push_files(args):
    dest = Path(args.project).expanduser().absolute()
    _, entries, _ = upd.snapshot(dest)
    rules = export_workspace.read_policy(dest)[1]
    pairfile = upd.pairing_path(dest)
    changed = upd.changes(json.loads(pairfile.read_text())['entries'], entries) if pairfile.exists() else None
    return protected(entries, rules, changed, args.file)


def pull_files(args):
    ssh, host = imp.ssh_command(args.vm)
    preview = imp.remote(ssh, host, args.workspace, 'preview')
    rules = [tuple(rule) for rule in preview.get('policy_rules', [])]
    changed = None
    if args.update:
        pairfile = upd.pairing_path(Path(args.into).expanduser().absolute())
        if pairfile.exists(): changed = upd.changes(json.loads(pairfile.read_text())['entries'], preview['entries'])
    return protected(preview['entries'], rules, changed)


def main(argv=None, stdin=None, stderr=None):
    stdin = stdin or sys.stdin
    err = stderr or sys.stderr
    args, _ = build_parser().parse_known_args(argv)
    if any(getattr(args, name, None) for name in SKIP) or not args.workspace: return 0
    if args.direction == 'push' and not args.project: return 0
    if args.direction == 'pull' and not (args.into or args.update): return 0
    try:
        files = push_files(args) if args.direction == 'push' else pull_files(args)
    except (OSError, ValueError, KeyError, TypeError, RuntimeError):
        # The gate only repeats the snapshot or preview that the transfer itself starts with, before
        # anything moves. If that fails here it fails the same way there and reports its own error.
        return 0
    if not files or args.include_secrets: return 0

    where = 'to the VM' if args.direction == 'push' else 'from the VM to this computer'
    lines = ['Relay is about to transfer %d sensitive file%s %s:' % (len(files), '' if len(files) == 1 else 's', where)]
    lines += ['  %-40s %s' % (path, size_text(size)) for path, size in files[:20]]
    if len(files) > 20: lines.append('  ... and %d more' % (len(files) - 20))
    lines += ['Contents are not shown. They will be copied in full and stored on the other side.',
              'To keep a file out for good, add "exclude <path>" to .relayignore on BOTH the desktop and the VM workspace',
              '(the two copies must match, or later transfers stop with POLICY_MISMATCH).']
    interactive = hasattr(stdin, 'isatty') and stdin.isatty()
    if not interactive:
        message = 'secrets_consent_required: %d sensitive file(s) would be transferred (%s). Run interactively to confirm, or pass --include-secrets.' % (
            len(files), ', '.join(path for path, _ in files[:5]))
        print(json.dumps({'schema_version': 1, 'error': 'secrets_consent_required', 'message': message, 'files': [p for p, _ in files]}) if args.json else 'relay: ' + message, file=sys.stdout if args.json else err)
        return 1
    print('\n'.join(lines), file=err)
    err.write('Transfer these files? Type "yes" to continue [default: cancel]: '); err.flush()
    if stdin.readline().strip().lower() not in ('yes', 'y'):
        print('Cancelled; nothing was transferred.', file=err)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
