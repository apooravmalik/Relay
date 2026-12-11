"""Installed-helper transaction for creating, registering and pairing a workspace.

The controller's hierarchy gate and a durable SQLite handoff guard exclude Relay
execution between requests. Each request advances at most one recovery boundary.
The project-root reservation is deliberately conservative: one first push per
allowed root, with Relay sessions under that root paused until acknowledgment.
"""
from contextlib import contextmanager
import fcntl
import hashlib
import json
import os
from pathlib import Path
import shutil
import tempfile

from relay_lib import artifacts, export_workspace as e, import_workspace as imp
from relay_lib import update_workspace as upd, workspace_registry
from relay_lib import first_push_protocol as p
from relay_lib.publication import publish_noreplace

TERMINAL = ('completed', 'aborted')
PUBLISHED = ('published', 'registered', 'paired', 'completed')


def _save(path, record, phase=None):
    if phase:
        record['phase'] = phase
    imp.write_json_atomic(path, record)


def _configuration(plan):
    discovery = e.first_push_destination({})
    root = plan['destination']['root']
    if (discovery['vm_identity'] != plan['destination']['vm_identity'] or
            root not in discovery['roots']):
        raise ValueError('DESTINATION_CHANGED: VM configuration or project root changed; review again.')
    return Path(root['path'])


def _space(root, needed):
    if shutil.disk_usage(root).free < needed + p.FREE_FLOOR:
        raise ValueError('insufficient_space: Not enough space for encrypted staging and reconstruction.')


@contextmanager
def _gate():
    folder = e.controller_directory() / 'handoff-locks'
    folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (folder / 'workspace-hierarchy.lock').open('a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise ValueError('source_busy: Another Relay operation holds the workspace hierarchy gate.') from None
        yield


def _guard(record, terminal=None):
    root = Path(record['plan']['destination']['root']['path'])
    spec = e.HandoffRequest(record['operation_id'], 'first_push', record['endpoint'],
                            record['plan']['plan_id'], None)
    if not terminal:
        e.assert_no_overlapping_pending(record['workspace_id'], root, record['operation_id'])
    with e.guard_database(write=True) as connection:
        if connection is None:
            e.error('invalid_configuration', 'First push requires the managed controller session store.')
        if terminal:
            connection.execute("UPDATE handoff_guards SET state=? WHERE transfer_id=? AND kind='first_push'",
                               (terminal, record['operation_id']))
        else:
            reservation = e.reserve_handoff(connection, record['workspace_id'], root, spec)
            if reservation[0] != 'ACTIVE':
                e.error('recovery_required', 'The first-push reservation has already ended.')


def _stage(record):
    path = Path(record['staging'])
    if p.identity(path) != record['staging_identity']:
        raise ValueError('recovery_required: Private staging identity changed; no data was removed.')
    return path


def _response(record):
    result = {key: record[key] for key in ('operation_id', 'phase', 'workspace_id', 'endpoint')}
    result.update(schema_version=p.PROTOCOL, plan_id=record['plan']['plan_id'],
                  destination=record['plan']['destination']['destination'])
    for key in ('recipient', 'staging', 'manifest', 'checkpoint'):
        if key in record:
            result[key] = record[key]
    return result


def _verify_published(record):
    dest = Path(record['plan']['destination']['destination'])
    if p.identity(dest) != record['project_identity']:
        raise ValueError('destination_exists: Destination identity differs; existing data was preserved.')
    imp.verify_project(dest, record['manifest'])
    return dest


def _checkpoint(record):
    manifest = record['manifest']
    version = 1 if manifest['git']['mode'] == 'plain' else 2
    return {'schema_version': version, 'workspace_id': record['workspace_id'],
            'endpoint': record['endpoint'], 'source_path': manifest['source_path'],
            'generation': 0, 'parent_id': None, 'transfer_id': manifest['transfer_id'],
            'entries': manifest['entries'], 'git': manifest['git']}


def _begin(path, request):
    plan = request['plan']
    if (plan.get('protocol') != p.PROTOCOL or plan.get('helper_version') != p.VERSION or
            plan.get('plan_id') != p.plan_hash(plan) or
            p.digest(plan['source']) != plan.get('source_digest')):
        raise ValueError('invalid_plan: Reviewed plan is invalid or incompatible.')
    p.validate_source(plan['source'])
    root = _configuration(plan)
    destination = plan['destination']
    observed = e.first_push_destination({'root_id': destination['root']['id'], 'name': destination['name']})
    if observed != destination:
        raise ValueError('DESTINATION_CHANGED: Review the destination again.')
    # Private state must never be inside a project being reconstructed/fenced.
    for private in (e.controller_directory(), Path.home() / '.relay-v0'):
        if os.path.commonpath((root, private)) == str(root):
            raise ValueError('invalid_configuration: Project roots cannot contain Relay private state.')
    _space(root, 4 * sum(x.get('size', 0) for x in plan['source']['entries']))
    operation = p.token(request['operation_id'])
    record = {'schema_version': p.PROTOCOL, 'operation_id': operation,
              'endpoint': p.token(request['endpoint'], 64), 'plan': plan, 'phase': 'reserved',
              'workspace_id': hashlib.sha256(os.fsencode(destination['destination'])).hexdigest()[:16],
              'staging': str(root / ('.relay-first-push-' + operation))}
    # Record before reservation: a crash can be retried with this same identity.
    # No workspace mutation is possible until the durable guard has committed.
    _save(path, record)
    return record


def _prepare_stage(path, record):
    if 'staging_identity' not in record:
        stage = Path(record['staging'])
        # An unexpected pre-existing directory is never adopted or removed.
        if os.path.lexists(stage):
            raise ValueError('recovery_required: Staging already exists without a durable identity; preserve it and abort.')
        candidate = Path(tempfile.mkdtemp(prefix='.relay-first-push-init-', dir=stage.parent))
        record['staging_candidate'] = str(candidate)
        record['staging_identity'] = dict(p.identity(candidate), path=str(stage))
        _save(path, record)
    stage = Path(record['staging'])
    if not os.path.lexists(stage):
        candidate = Path(record['staging_candidate'])
        if dict(p.identity(candidate), path=str(stage)) != record['staging_identity']:
            raise ValueError('recovery_required: Initial staging directory identity changed.')
        publish_noreplace(candidate, stage)
        upd.sync_directory(stage.parent)
    _stage(record)
    if 'recipient' not in record:
        record['recipient'] = artifacts.ArtifactStore().recipient()
        _save(path, record)


def _receive(path, record, request):
    if record['phase'] != 'reserved':
        if record.get('capture') != request['capture']:
            raise ValueError('payload_changed: A different payload was supplied for this operation.')
        return
    capture = request['capture']
    source = record['plan']['source']
    manifest = capture['manifest']
    if ({'project': manifest['source_path'], 'git': manifest['git'],
         'entries': manifest['entries'], 'exclusions': manifest['exclusions']} != source or
            not 0 < capture['archive_size'] <= p.MAX_ARCHIVE):
        raise ValueError('payload_changed: Capture differs from the approved source or exceeds the 2 GiB archive limit.')
    p.token(manifest['transfer_id'])
    p.token(capture['archive_sha256'], 64)
    if len(manifest['payload']) > 2 * p.MAX_ENTRIES + 1:
        raise ValueError('project_limit: Too many payload entries.')
    needed = capture['archive_size'] + 3 * sum(x['size'] for x in manifest['payload'])
    if needed > 8 * p.MAX_BYTES:
        raise ValueError('project_limit: Git and payload expansion exceeds 8 GiB.')
    _space(Path(record['staging']), needed)
    record['capture'] = capture
    record['manifest'] = dict(manifest, workspace_id=record['workspace_id'],
                              source_path=record['plan']['destination']['destination'],
                              name=record['plan']['destination']['name'])
    _save(path, record, 'receiving')


def _verify(path, record):
    if record['phase'] != 'receiving':
        return
    stage = _stage(record)
    archive = stage / 'snapshot.age'
    capture = record['capture']
    if (archive.is_symlink() or not archive.is_file() or archive.stat().st_size != capture['archive_size'] or
            imp.digest(archive) != capture['archive_sha256']):
        raise ValueError('payload_changed: Encrypted upload is missing, incomplete or changed; resume transfer.')
    archive.chmod(0o600)
    _space(stage, 3 * sum(x['size'] for x in capture['manifest']['payload']))
    # A retry rebuilds only inside a pinned, VM-private staging directory.
    project = stage / 'project'
    if os.path.lexists(project):
        if project.is_symlink() or not project.is_dir():
            raise ValueError('recovery_required: Invalid reconstruction directory.')
        shutil.rmtree(project)
    with tempfile.TemporaryDirectory(prefix='.decrypt-', dir=stage) as temporary:
        payload = artifacts.decrypt_archive(archive, artifacts.ArtifactStore(), Path(temporary),
            max_bytes=sum(x['size'] for x in capture['manifest']['payload']) + 2 * p.MAX_METADATA,
            max_members=6 * p.MAX_ENTRIES + 100, regular_only=True)
        if (payload / 'manifest.json').is_symlink() or json.loads((payload / 'manifest.json').read_text()) != capture['manifest']:
            raise ValueError('payload_changed: Encrypted manifest differs from the captured manifest.')
        imp.verify_payload(payload, capture['manifest'])
        imp.reconstruct(payload, project, record['manifest'])
        imp.verify_project(project, record['manifest'])
        if record['manifest']['git']['mode'] != 'plain':
            imp.git(project, '-c', 'core.hooksPath=/dev/null', 'fsck', '--full', '--no-reflogs')
            e.retain_git_snapshot(project, record['manifest'], payload)
    upd.sync_tree(project)
    upd.sync_directory(stage)
    record['project_identity'] = dict(p.identity(project), path=record['manifest']['source_path'])
    _save(path, record, 'verified')


def _publish(path, record):
    if record['phase'] not in ('verified', 'publishing'):
        return
    stage = _stage(record)
    project = stage / 'project'
    destination = Path(record['manifest']['source_path'])
    archive = stage / 'snapshot.age'
    if (archive.is_symlink() or not archive.is_file() or
            archive.stat().st_size != record['capture']['archive_size'] or
            imp.digest(archive) != record['capture']['archive_sha256']):
        raise ValueError('payload_changed: Retained upload changed after verification; preserve staging and inspect.')
    if os.path.lexists(destination):
        if record['phase'] != 'publishing' or os.path.lexists(project):
            raise ValueError('destination_exists: Destination already exists; no data was replaced.')
        _verify_published(record)  # reconcile a crash after the no-replace rename
    else:
        if dict(p.identity(project), path=str(destination)) != record['project_identity']:
            raise ValueError('payload_changed: Reconstruction identity changed.')
        with e.WriterFence(project) as fence:
            imp.verify_project(project, record['manifest'])
            fence.check()
            _save(path, record, 'publishing')
            # Pin both parent directories so a concurrent parent rename/link
            # cannot redirect publication outside the reviewed root inode.
            root_fd = os.open(destination.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            try:
                expected = record['plan']['destination']['root']
                info = os.fstat(root_fd)
                if (str(info.st_dev), str(info.st_ino)) != (expected['device'], expected['inode']):
                    raise ValueError('DESTINATION_CHANGED: Project root was replaced during publication.')
                stage_fd = os.open(stage.name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=root_fd)
                try:
                    info = os.fstat(stage_fd)
                    expected = record['staging_identity']
                    if (str(info.st_dev), str(info.st_ino)) != (expected['device'], expected['inode']):
                        raise ValueError('payload_changed: Staging was replaced during publication.')
                    publish_noreplace('project', destination.name, source_dir_fd=stage_fd, destination_dir_fd=root_fd)
                    os.fsync(stage_fd)
                    os.fsync(root_fd)
                finally:
                    os.close(stage_fd)
            finally:
                os.close(root_fd)
        _verify_published(record)
    upd.sync_directory(stage)
    upd.sync_directory(destination.parent)
    _save(path, record, 'published')


def _register(path, record):
    if record['phase'] != 'published':
        return
    dest = _verify_published(record)
    registry = p.registry_path()
    workspace_registry.register(registry, dest)
    _save(path, record, 'registered')


def _ensure_registration(record, destination):
    registry = p.registry_path()
    workspace_registry.register(registry, destination)


def _pair(path, record):
    if record['phase'] != 'registered':
        return
    dest = _verify_published(record)
    _ensure_registration(record, dest)
    cp = _checkpoint(record)
    metadata = Path.home() / '.relay-v0/exports' / record['manifest']['transfer_id']
    metadata.mkdir(mode=0o700, parents=True, exist_ok=True)
    upd.sync_directory(metadata.parent)
    manifest_path = metadata / 'manifest.json'
    if manifest_path.exists() and json.loads(manifest_path.read_text()) != record['manifest']:
        raise ValueError('checkpoint_mismatch: Export metadata identity differs.')
    imp.write_json_atomic(manifest_path, record['manifest'])
    with e.WriterFence(dest) as fence, e.checkpoint_fence(record['workspace_id'], fence):
        imp.verify_project(dest, record['manifest'])
        current = e._original_checkpoint(dest, record['workspace_id'],
                                          {'endpoint': record['endpoint'], 'action': 'init', 'checkpoint': cp})
        if current != {'checkpoint': cp, 'pending': None}:
            raise ValueError('checkpoint_mismatch: Initial VM checkpoint differs.')
    record['checkpoint'] = cp
    _save(path, record, 'paired')


def dispatch(action, request):
    if os.environ.get('RELAY_HANDOFF_MANAGED') != '1':
        raise ValueError('helper_upgrade_required: Use the installed managed helper.')
    operation = p.token(request.get('operation_id'))
    folder = e.controller_directory() / 'first-push'
    if action == 'first_push_inspect' and not (folder / (operation + '.json')).exists():
        if request.get('vm_identity') != e.first_push_destination({})['vm_identity']:
            raise ValueError('VM_IDENTITY_CHANGED: Cannot conclude that an operation is absent on a different VM or controller configuration.')
        return {'operation_id': operation, 'phase': 'missing'}
    folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    upd.sync_directory(folder.parent)
    path = folder / (operation + '.json')
    with _gate():
        if not path.exists():
            if action != 'first_push_begin':
                raise ValueError('operation_missing: No durable VM operation exists; resume from the desktop journal.')
            record = _begin(path, request)
        else:
            record = json.loads(path.read_text())
        if record['operation_id'] != operation or record['endpoint'] != request.get('endpoint'):
            raise ValueError('invalid_request: Operation or desktop endpoint differs.')
        if request.get('vm_identity') is not None and request['vm_identity'] != record['plan']['destination']['vm_identity']:
            raise ValueError('VM_IDENTITY_CHANGED: Recovery identity differs from the saved VM operation.')
        if request.get('plan') is not None and request['plan'] != record['plan']:
            raise ValueError('invalid_plan: Operation already has a different reviewed plan.')
        if action == 'first_push_inspect':
            response = _response(record)
            if 'checkpoint' in record:
                response['checkpoint_state'] = e._original_checkpoint(
                    Path(record['manifest']['source_path']), record['workspace_id'],
                    {'endpoint': record['endpoint'], 'action': 'get'})
                registry = p.registry_path()
                response['registered'] = record['manifest']['source_path'] in json.loads(registry.read_text())['roots']
            return response
        if action == 'first_push_abort' and record['phase'] not in TERMINAL:
            if record['phase'] in PUBLISHED or record['phase'] == 'publishing':
                raise ValueError('recovery_required: Publication may have occurred; resume to preserve the workspace.')
            # A failed begin may not have obtained a guard. It can still be
            # aborted while another operation owns the root. Only our own guard
            # is released, and no filesystem data is touched.
            _save(path, record, 'aborted')
            _guard(record, 'ABORTED')
            return _response(record)
        if record['phase'] in TERMINAL:
            allowed = {'first_push_begin', 'first_push_receive', 'first_push_verify', 'first_push_publish',
                       'first_push_register', 'first_push_pair', 'first_push_ack', 'first_push_abort'}
            if action not in allowed:
                raise ValueError('invalid_request: Unknown first-push action.')
            if action == 'first_push_ack' and request.get('checkpoint') != record.get('checkpoint'):
                raise ValueError('checkpoint_mismatch: Duplicate acknowledgment differs from the completed checkpoint.')
            if action == 'first_push_receive' and request.get('capture') != record.get('capture'):
                raise ValueError('payload_changed: Duplicate capture differs from the ended operation.')
            if record['phase'] == 'completed':
                with e.guard_database() as connection:
                    row = connection.execute('SELECT state FROM handoff_guards WHERE transfer_id=?', (operation,)).fetchone()
                if row and row[0] == 'ACTIVE':
                    # A crash after the terminal journal write but before guard
                    # release must reverify before exposing the workspace.
                    _verify_published(record)
            _guard(record, 'COMPLETED' if record['phase'] == 'completed' else 'ABORTED')
            return _response(record)
        _configuration(record['plan'])
        _guard(record)
        _prepare_stage(path, record)
        if action == 'first_push_receive':
            _receive(path, record, request)
        elif action == 'first_push_verify':
            _verify(path, record)
        elif action == 'first_push_publish':
            _publish(path, record)
        elif action == 'first_push_register':
            _register(path, record)
        elif action == 'first_push_pair':
            _pair(path, record)
        elif action == 'first_push_ack':
            if record['phase'] != 'paired' or request.get('checkpoint') != record['checkpoint']:
                raise ValueError('checkpoint_mismatch: Desktop did not acknowledge the matching checkpoint.')
            dest = Path(record['manifest']['source_path'])
            with e.WriterFence(dest) as fence:
                _verify_published(record)
                _ensure_registration(record, dest)
                current = e._original_checkpoint(dest, record['workspace_id'], {'endpoint': record['endpoint'], 'action': 'get'})
                if current != {'checkpoint': record['checkpoint'], 'pending': None}:
                    raise ValueError('checkpoint_mismatch: VM checkpoint changed before acknowledgment.')
                fence.check()
                _save(path, record, 'completed')
                try:
                    fence.check()
                except RuntimeError:
                    _save(path, record, 'paired')
                    raise
                _guard(record, 'COMPLETED')
        elif action != 'first_push_begin':
            raise ValueError('invalid_request: Unknown first-push action.')
        return _response(record)
