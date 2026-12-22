#!/usr/bin/env python3
"""Ask before secrets move: list the sensitive files a transfer would carry and require a yes.

Runs before `relay push --workspace` and `relay pull --workspace`. It shows names and sizes only,
never contents, and changes nothing on disk. Declining cancels the transfer."""
import argparse
import json
import os
from pathlib import Path
import shlex
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from relay_lib import export_workspace, import_workspace as imp, update_workspace as upd, vm_profile

SKIP = ('dry_run', 'resume', 'inspect', 'rollback', 'abort_import', 'resume_update', 'inspect_update', 'abort_update')


def build_parser():
    p = argparse.ArgumentParser(prog='relay consent', add_help=False)
    p.add_argument('direction', choices=('push', 'pull'))
    p.add_argument('--workspace'); p.add_argument('--project'); p.add_argument('--into'); p.add_argument('--file')
    p.add_argument('--vm'); p.add_argument('--json', action='store_true')
    p.add_argument('--include-secrets', action='store_true')
    p.add_argument('--update', action='store_true'); p.add_argument('--dry-run', action='store_true')
    p.add_argument('--resume', nargs='?', const=True); p.add_argument('--inspect', action='store_true'); p.add_argument('--rollback', action='store_true')
    p.add_argument('--abort-import'); p.add_argument('--resume-update'); p.add_argument('--inspect-update'); p.add_argument('--abort-update')
    return p


def size_text(size):
    for unit in ('B', 'KiB', 'MiB', 'GiB'):
        if size < 1024 or unit == 'GiB': return '%d %s' % (size, unit) if unit == 'B' else '%.1f %s' % (size, unit)
        size /= 1024


def kind(path):
    name = path.rsplit('/', 1)[-1].lower()
    if name.startswith('.env.') and name.split('.')[-1] in ('example', 'sample', 'template', 'dist'): return 'env template'
    if name == '.env' or name.startswith('.env.'): return 'env file'
    if name.endswith(('.pem', '.key', '.p12', '.pfx')) or name.startswith('id_'): return 'key/certificate'
    return 'marked protect'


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
    ssh, host = imp.ssh_command(vm_profile.resolve_vm(args.vm))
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
    except (OSError, ValueError, KeyError, TypeError, RuntimeError, vm_profile.VmProfileError):
        # The gate only repeats the snapshot or preview that the transfer itself starts with, before
        # anything moves. If that fails here it fails the same way there and reports its own error.
        return 0
    if not files or args.include_secrets: return 0

    to_vm = args.direction == 'push'
    where = 'to the VM' if to_vm else 'from the VM to this computer'
    flow = 'this computer -> VM (copied into the VM workspace)' if to_vm else 'VM -> this computer (written into the local copy)'
    argv_list = list(sys.argv[1:] if argv is None else argv)
    rerun = 'relay ' + shlex.join(argv_list + ['--include-secrets'])
    details = [{'path': path, 'size': size, 'type': kind(path)} for path, size in files]
    lines = ['Relay is about to transfer %d sensitive or git-ignored file%s %s.' % (len(files), '' if len(files) == 1 else 's', where),
             'Direction: ' + flow]
    lines += ['  %-40s %-18s %s' % (d['path'], d['type'], size_text(d['size'])) for d in details[:20]]
    if len(files) > 20: lines.append('  ... and %d more' % (len(files) - 20))
    lines += ['Contents are not shown. They will be copied in full and stored on the other side.',
              'To keep a file out for good, add "exclude <path>" to .relayignore on BOTH the desktop and the VM workspace',
              '(the two copies must match, or later transfers stop with POLICY_MISMATCH).']
    interactive = hasattr(stdin, 'isatty') and stdin.isatty()
    if not interactive:
        message = ('secrets_consent_required: %d sensitive file(s) would be transferred %s (%s). No terminal to ask on. Rerun with --include-secrets '
                   'to approve exactly these files: %s  -- or run it interactively, or add "exclude <path>" to .relayignore on both sides first.' % (
                       len(files), where, ', '.join(path for path, _ in files[:5]), rerun))
        payload = {'schema_version': 1, 'error': 'secrets_consent_required', 'message': message, 'direction': args.direction,
                   'files': [p for p, _ in files], 'file_details': details, 'rerun_command': rerun,
                   'options': ['--include-secrets', 'run interactively and type yes', 'exclude <path> in .relayignore on both sides']}
        print(json.dumps(payload) if args.json else 'relay: ' + message, file=sys.stdout if args.json else err)
        return 1
    print('\n'.join(lines), file=err)
    err.write('Transfer these files? Type "yes" to continue [default: cancel]: '); err.flush()
    if stdin.readline().strip().lower() not in ('yes', 'y'):
        print('Cancelled; nothing was transferred.', file=err)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
