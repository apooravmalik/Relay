#!/usr/bin/env python3
"""Review, create and recover a managed first push over installed-helper SSH."""
import argparse
from contextlib import contextmanager
import fcntl
import hashlib
import json
import os
from pathlib import Path
import shlex
import subprocess
import sys
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from relay_lib import artifacts, export_workspace, import_workspace as imp, update_workspace as upd
from relay_lib import first_push_protocol as protocol
from relay_lib.transfer_plan import _category

source_digest = protocol.digest


def source_inventory(project):
    root = Path(project).expanduser().absolute()
    protocol.identity(root)
    private = Path.home() / '.relay-v0'
    if os.path.commonpath((root, private)) in (str(root), str(private)):
        raise ValueError('invalid_project: Project and Relay private state must not overlap.')
    git, entries, exclusions = export_workspace.inspect(root)
    if git['mode'] != 'plain':
        # A successful first push must also support subsequent managed handoffs.
        gitdir = export_workspace.direct_git_directory(root)
        export_workspace.validate_history(root, git['head'], export_workspace.read_policy(root)[1], gitdir)
    source = {'project': str(root), 'git': git, 'entries': entries, 'exclusions': exclusions}
    protocol.validate_source(source)
    return source


def exclusion_inventory(source):
    """Names/sizes only; excluded contents never enter the approved capture.

    Do not follow links or inspect Git internals. Bound potentially large
    dependency inventories without preventing exclusion of unreadable data.
    """
    root = Path(source['project'])
    entries = []
    truncated = False
    for relative in source['exclusions']:
        path = root / relative
        if path.name == '.git':
            entries.append({'path': relative, 'type': 'git-metadata', 'size': None,
                            'notice': 'Supported Git state is captured separately.'})
            continue
        pending = [path]
        while pending:
            if len(entries) >= protocol.MAX_ENTRIES:
                truncated = True
                break
            candidate = pending.pop()
            name = candidate.relative_to(root).as_posix()
            try:
                stat = candidate.lstat()
                if candidate.is_symlink():
                    entries.append({'path': name, 'type': 'symlink', 'size': None})
                elif candidate.is_dir():
                    entries.append({'path': name, 'type': 'directory', 'size': None})
                    pending.extend(sorted(candidate.iterdir(), reverse=True))
                else:
                    entries.append({'path': name, 'type': 'file', 'size': stat.st_size})
            except OSError:
                entries.append({'path': name, 'type': 'unavailable', 'size': None})
        if truncated:
            break
    return entries, truncated


def review(project, vm=None, root_id=None, name=None):
    source = source_inventory(project)
    digest = source_digest(source)
    rules = export_workspace.read_policy(Path(source['project']))[1]
    files = [{'path': entry['path'], 'size': entry['size'], 'category': _category(entry['path'])}
             for entry in source['entries'] if entry['type'] == 'file']
    excluded_files, excluded_truncated = exclusion_inventory(source)
    result = {'schema_version': protocol.PROTOCOL, 'status': 'SOURCE_PREVIEW_ONLY',
              'project': source['project'], 'source_digest': digest,
              'project_type': source['git']['mode'], 'files': files, 'file_count': len(files),
              'estimated_bytes': sum(item['size'] for item in files), 'exclusions': source['exclusions'],
              'excluded_files': excluded_files, 'excluded_inventory_truncated': excluded_truncated,
              'potentially_sensitive': [item['path'] for item in files if item['category'] == 'sensitive-runtime'
                  or export_workspace.relayignore_disposition(item['path'], rules) == 'protect'],
              'blockers': [], 'limits': {'included_bytes': protocol.MAX_BYTES, 'entries': protocol.MAX_ENTRIES,
                                        'archive_bytes': protocol.MAX_ARCHIVE},
              'notice': 'Git-ignored files may be included. Sensitive-name detection is incomplete. Pause independent writers. Applying the reviewed plan approves all listed included files.'}
    plan = None
    if vm:
        ssh, host = imp.ssh_command(vm)
        destination = imp.remote(ssh, host, '-', 'first_push_destination',
                                 {'root_id': root_id, 'name': name} if root_id else {})
        identity = destination.get('vm_identity', {})
        if identity.get('protocol') != protocol.PROTOCOL or identity.get('helper_version') != protocol.VERSION:
            raise ValueError('helper_upgrade_required: CLI and installed helper must both be ' + protocol.VERSION + ' with first-push protocol 1.')
        result.update(destination_check=destination, vm=vm)
        if root_id:
            plan = {'schema_version': 1, 'protocol': protocol.PROTOCOL, 'helper_version': protocol.VERSION,
                    'vm': vm, 'source': source, 'source_digest': digest,
                    'source_identity': protocol.identity(Path(source['project'])), 'destination': destination}
            plan['plan_id'] = protocol.plan_hash(plan)
            result.update(status='READY_FOR_REVIEW', plan_id=plan['plan_id'],
                          vm_identity=identity, source_identity=plan['source_identity'])
    return result, plan


def state_directory():
    path = Path.home() / '.relay-v0/first-push'
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    path.chmod(0o700)
    upd.sync_directory(path.parent)
    upd.sync_directory(path.parent.parent)
    return path


def _save(path, record, phase=None):
    if phase:
        record['phase'] = phase
    imp.write_json_atomic(path, record)


def _remote(record, action, **request):
    ssh, host = imp.ssh_command(record['plan']['vm'])
    return imp.remote(ssh, host, '-', 'first_push_' + action,
                      dict(request, operation_id=record['operation_id'], endpoint=record['endpoint'],
                           vm_identity=record['plan']['destination']['vm_identity']))


def _source_unchanged(record):
    source = record['plan']['source']
    if (protocol.identity(Path(source['project'])) != record['plan']['source_identity'] or
            source_inventory(source['project']) != source):
        raise ValueError('SOURCE_CHANGED: Source differs from the reviewed plan. Preserve both sides; restore the reviewed source to resume, or abort before publication and review again.')


@contextmanager
def _local_lock(record):
    pairfile = upd.pairing_path(Path(record['plan']['source']['project']))
    with pairfile.with_suffix('.lock').open('a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise ValueError('source_busy: Another handoff is using this desktop project.') from None
        if any(pairfile.with_suffix(suffix).exists() for suffix in
               ('.pending.json', '.push-pending.json', '.merge-pending.json')):
            raise ValueError('recovery_required: Another managed handoff is pending for this desktop project.')
        yield pairfile


def _upload(record, remote):
    capture = record['capture']
    archive = Path(capture['archive'])
    if archive.is_symlink() or not archive.is_file() or imp.digest(archive) != capture['archive_sha256']:
        raise ValueError('payload_changed: Retained encrypted source capture is unavailable or changed.')
    ssh, host = imp.ssh_command(record['plan']['vm'])
    command = ['rsync', '-r', '--checksum', '--partial', '--chmod=F600,D700', '-e',
               ' '.join(shlex.quote(word) for word in ssh), '--', str(archive),
               host + ':' + shlex.quote(remote['staging'] + '/snapshot.age')]
    result = subprocess.run(command, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    if result.returncode:
        raise ValueError('transfer_interrupted: Encrypted upload failed. Inspect or resume operation ' + record['operation_id'] + '.')


def _pair(record, remote, pairfile):
    manifest = remote['manifest']
    state = {'manifest': manifest, 'vm': record['plan']['vm'],
             'destination': record['plan']['source']['project']}
    expected = upd.initial_pair(state, imp.write_json_atomic)
    expected.update(first_push_operation=record['operation_id'], first_push_pending=True)
    if upd.endpoint(expected) != record['endpoint'] or upd.cp(expected) != remote['checkpoint']:
        raise ValueError('checkpoint_mismatch: Desktop and VM initial checkpoints differ.')
    if pairfile.exists():
        pair = json.loads(pairfile.read_text())
        if dict(pair, acknowledgment='pending', first_push_pending=True) != expected:
            raise ValueError('checkpoint_mismatch: Existing desktop pairing differs; it was preserved.')
    else:
        pair = expected
        imp.write_json_atomic(pairfile, pair)
    # Save each baseline through the established encrypted content store.
    if manifest['git']['mode'] != 'plain':
        export_workspace.retain_git_snapshot(Path(state['destination']), manifest)
    pair['acknowledgment'] = 'acknowledged'
    imp.write_json_atomic(pairfile, pair)
    return upd.cp(pair)


def _unlock_pair(record):
    path = upd.pairing_path(Path(record['plan']['source']['project']))
    pair = json.loads(path.read_text())
    if pair.get('first_push_operation') != record['operation_id']:
        raise ValueError('checkpoint_mismatch: Desktop first-push pairing identity differs.')
    if pair.get('first_push_pending'):
        if upd.cp(pair) != record['remote']['checkpoint']:
            raise ValueError('checkpoint_mismatch: Desktop checkpoint changed before receipt completion.')
        pair['first_push_pending'] = False
        imp.write_json_atomic(path, pair)


def _receipt(record, remote):
    return {'schema_version': protocol.PROTOCOL, 'status': 'SUCCESS',
            'operation_id': record['operation_id'], 'plan_id': record['plan']['plan_id'],
            'workspace_id': remote['workspace_id'], 'project': record['plan']['source']['project'],
            'destination': remote['destination'], 'vm': record['plan']['vm'],
            'checkpoint_id': remote['checkpoint']['transfer_id'],
            'message': 'Workspace published, registered and paired; matching checkpoints acknowledged by both endpoints.'}


def finish(path, record):
    if record['phase'] == 'completed' and 'receipt' in record:
        pairfile = upd.pairing_path(Path(record['plan']['source']['project']))
        if pairfile.exists():
            pair = json.loads(pairfile.read_text())
            if pair.get('first_push_operation') == record['operation_id'] and pair.get('first_push_pending'):
                with _local_lock(record):
                    _unlock_pair(record)
        if 'capture' in record:
            artifacts.ArtifactStore().mark('export-' + record['capture']['manifest']['transfer_id'], pending=False)
        return record['receipt']
    if record['phase'] == 'aborted':
        raise ValueError('operation_ended: This operation was aborted; review a new plan.')
    with _local_lock(record) as pairfile:
        _source_unchanged(record)
        remote = _remote(record, 'begin', plan=record['plan'])
        record['remote'] = remote
        _save(path, record, 'acknowledging' if remote['phase'] == 'completed' else remote['phase'])
        if remote['phase'] == 'aborted':
            raise ValueError('operation_ended: VM operation was aborted.')
        if remote['phase'] == 'reserved':
            if 'capture' not in record:
                from relay_lib.first_push_capture import capture_source
                captured = capture_source(record['plan']['source']['project'],
                                          record['plan']['source_digest'], recipient=remote['recipient'])
                store = artifacts.ArtifactStore()
                artifact_id = 'export-' + captured['transfer_id']
                store.mark(artifact_id, pending=True)
                archive = store.get(artifact_id, captured['manifest']['workspace_id'])
                record['capture'] = {'manifest': captured['manifest'], 'archive': str(archive),
                                     'archive_size': archive.stat().st_size, 'archive_sha256': imp.digest(archive)}
                _save(path, record)
            capture = {k: v for k, v in record['capture'].items() if k != 'archive'}
            remote = _remote(record, 'receive', capture=capture)
            record['remote'] = remote
            _save(path, record, remote['phase'])
        if remote['phase'] == 'receiving':
            _source_unchanged(record)
            _upload(record, remote)
            remote = _remote(record, 'verify')
            record['remote'] = remote
            _save(path, record, remote['phase'])
        with export_workspace.WriterFence(Path(record['plan']['source']['project'])) as source_fence:
            steps = {'verified': 'publish', 'publishing': 'publish', 'published': 'register', 'registered': 'pair'}
            while remote['phase'] in steps:
                _source_unchanged(record)
                source_fence.check()
                remote = _remote(record, steps[remote['phase']])
                source_fence.check()
                record['remote'] = remote
                _save(path, record, remote['phase'])
            if remote['phase'] in ('paired', 'completed'):
                _source_unchanged(record)
                source_fence.check()
                cp = _pair(record, remote, pairfile)
                _source_unchanged(record)
                source_fence.check()
                _save(path, record, 'acknowledging')
                remote = _remote(record, 'ack', checkpoint=cp)
                observed = _remote(record, 'inspect')
                if (remote['phase'] != 'completed' or observed['phase'] != 'completed' or
                        observed.get('registered') is not True or
                        observed.get('checkpoint_state') != {'checkpoint': cp, 'pending': None} or
                        observed['checkpoint'] != cp or observed['manifest'] != remote['manifest']):
                    raise ValueError('checkpoint_mismatch: Final endpoint acknowledgment differs; inspect and resume.')
                source_fence.check()
                record['receipt'] = _receipt(record, remote)
                record['remote'] = observed
                _save(path, record, 'completed')
                _unlock_pair(record)
                if 'capture' in record:
                    artifacts.ArtifactStore().mark('export-' + record['capture']['manifest']['transfer_id'], pending=False)
                return record['receipt']
            raise ValueError('recovery_required: Unexpected remote phase; inspect the durable operation.')


def recover(args, folder):
    operation = args.inspect or args.resume or args.abort
    path = folder / (protocol.token(operation) + '.json')
    record = json.loads(path.read_text())
    if args.vm and args.vm != record['plan']['vm']:
        raise ValueError('invalid_request: VM alias differs from the durable operation.')
    if args.inspect:
        remote = _remote(record, 'inspect')
        return {'schema_version': 1, 'operation_id': operation, 'local_phase': record['phase'],
                'remote_phase': remote['phase'], 'plan_id': record['plan']['plan_id'],
                'project': record['plan']['source']['project'],
                'destination': record['plan']['destination']['destination'],
                'workspace_id': remote.get('workspace_id'),
                'resume': 'relay first-push --resume ' + operation,
                'abort': 'relay first-push --abort ' + operation}
    if args.abort:
        if record['phase'] == 'completed':
            raise ValueError('recovery_required: Operation completed; the published workspace and pairing were preserved.')
        with _local_lock(record):
            remote = _remote(record, 'inspect')
            if remote['phase'] != 'missing':
                remote = _remote(record, 'abort')
                if remote['phase'] != 'aborted':
                    raise ValueError('recovery_required: Publication occurred; resume instead of aborting.')
            _save(path, record, 'aborted')
            if 'capture' in record:
                artifacts.ArtifactStore().mark('export-' + record['capture']['manifest']['transfer_id'], pending=False)
            return {'status': 'ABORTED', 'operation_id': operation,
                    'notice': 'Source and any existing workspace preserved. Private VM staging retained for inspection.'}
    return finish(path, record)


def main(argv=None):
    parser = argparse.ArgumentParser(prog='relay first-push')
    parser.add_argument('--project'); parser.add_argument('--vm')
    parser.add_argument('--root-id'); parser.add_argument('--name')
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--dry-run', action='store_true')
    mode.add_argument('--apply', action='store_true')
    mode.add_argument('--inspect', metavar='OPERATION_ID')
    mode.add_argument('--resume', metavar='OPERATION_ID')
    mode.add_argument('--abort', metavar='OPERATION_ID')
    parser.add_argument('--expect', metavar='PLAN_ID')
    parser.add_argument('--json', action='store_true')
    args = parser.parse_args(argv)
    if args.inspect or args.resume or args.abort:
        if args.project or args.root_id or args.name or args.expect:
            parser.error('Recovery uses the saved operation; do not supply project or destination options.')
    else:
        if not args.project:
            parser.error('--project is required for review and apply')
        if (args.root_id or args.name) and not (args.vm and args.root_id and args.name):
            parser.error('--vm, --root-id and --name must be provided together')
        if args.apply and not (args.vm and args.root_id and args.name and args.expect):
            parser.error('--apply requires --vm, --root-id, --name and --expect PLAN_ID')
        if args.expect and not args.apply:
            parser.error('--expect requires --apply')
    operation = args.inspect or args.resume or args.abort
    try:
        if operation:
            folder = state_directory()
            with (folder / '.lock').open('a') as lock:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                result = recover(args, folder)
        else:
            result, plan = review(args.project, args.vm, args.root_id, args.name)
            if args.apply:
                if plan['plan_id'] != args.expect:
                    raise ValueError('STALE_PLAN: Source, VM identity or destination changed; review a new dry run.')
                folder = state_directory()
                with (folder / '.lock').open('a') as lock:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    source = Path(plan['source']['project'])
                    if upd.pairing_path(source).exists():
                        raise ValueError('already_paired: This project already has a pairing; use managed push/pull or inspect its first-push operation.')
                    for previous in folder.glob('*.json'):
                        other = json.loads(previous.read_text())
                        if other['phase'] not in ('completed', 'aborted') and os.path.commonpath((other['plan']['source']['project'], source)) in (other['plan']['source']['project'], str(source)):
                            raise ValueError('source_busy: An overlapping first push is pending; resume or abort ' + other['operation_id'] + '.')
                    operation = uuid.uuid4().hex
                    installation = upd.installation_id(imp.write_json_atomic)
                    upd.sync_directory(upd.state_dir())
                    upd.sync_directory(folder.parent)
                    record = {'schema_version': 1, 'operation_id': operation, 'phase': 'local_prepared', 'plan': plan,
                              'endpoint': upd.endpoint({'installation_id': installation,
                                                        'destination': str(source)})}
                    path = folder / (operation + '.json')
                    _save(path, record)
                    result = finish(path, record)
        print(json.dumps(result, ensure_ascii=True, indent=None if args.json else 2))
        return 0
    except (OSError, RuntimeError, ValueError, KeyError, TypeError) as exc:
        error = {'status': 'BLOCKED', 'error': str(exc)}
        if operation:
            error.update(operation_id=operation, inspect='relay first-push --inspect ' + operation,
                         resume='relay first-push --resume ' + operation)
        print(json.dumps(error, ensure_ascii=True), file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())
