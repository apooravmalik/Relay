#!/usr/bin/env python3
"""Import an exported VM workspace into a new local directory."""
import argparse
import base64
from contextlib import contextmanager
import fcntl
import hashlib
import json
import os
import re
from pathlib import Path
import shlex
import shutil
import subprocess
import sys
import tempfile
import unicodedata
import zlib

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from relay_lib.publication import publish_noreplace
from relay_lib import artifacts, export_workspace, update_workspace

def embedded_helper():
    def encoded(name):
        source = Path(__file__).resolve().with_name(name).read_bytes()
        return base64.b64encode(zlib.compress(source)).decode('ascii')

    return ('import base64, sys, types, zlib; '
            'module=types.ModuleType("artifacts"); sys.modules["artifacts"]=module; '
            f'exec(zlib.decompress(base64.b64decode({encoded("artifacts.py")!r})), module.__dict__); '
            f'exec(zlib.decompress(base64.b64decode({encoded("export_workspace.py")!r})))')


HELPER = embedded_helper()


def fail(args, code, message):
    data = {'schema_version': 1, 'error': code, 'message': message}
    print(json.dumps(data) if args.json else 'relay: ' + code + ': ' + message, file=sys.stdout if args.json else sys.stderr)
    return 1


def ssh_command(vm):
    config = Path.home() / '.lima' / vm / 'ssh.config'
    ssh = ['ssh']
    host = vm
    if config.is_file():
        ssh += ['-F', str(config)]
        for line in config.read_text().splitlines():
            parts = line.split()
            if len(parts) >= 2 and parts[0].lower() == 'host': host = parts[1]; break
    if not host or host.startswith('-'): raise ValueError('Invalid SSH host.')
    return ssh, host


def remote_command(workspace, action):
    arguments = ' ' + shlex.quote(workspace) + ' ' + shlex.quote(action)
    command = 'python3 -c ' + shlex.quote(HELPER) + arguments
    # A non-default controller must use the same guard database and registry as
    # its PWA. Require the full configuration together to avoid partial routing.
    names = {
        'RELAY_REMOTE_CONTROLLER_STATE_DIR': 'RELAY_CONTROLLER_STATE_DIR',
        'RELAY_REMOTE_WORKSPACE_REGISTRY_FILE': 'RELAY_WORKSPACE_REGISTRY_FILE',
        'RELAY_REMOTE_WORKSPACE_ROOTS': 'RELAY_WORKSPACE_ROOTS',
    }
    configured = {target: os.environ.get(source) for source, target in names.items()}
    installed = os.environ.get('RELAY_REMOTE_HELPER')
    if installed:
        if not installed.startswith('/') or '\0' in installed or '\n' in installed:
            raise ValueError('RELAY_REMOTE_HELPER must be an absolute VM path.')
        if any(value is not None for value in configured.values()):
            raise ValueError('Configure controller and workspace paths in the installed VM helper environment.')
        command = 'exec ' + shlex.quote(installed) + arguments
    if any(value is not None for value in configured.values()):
        if not all(configured.values()):
            raise ValueError('Set all three RELAY_REMOTE_CONTROLLER_STATE_DIR, RELAY_REMOTE_WORKSPACE_REGISTRY_FILE and RELAY_REMOTE_WORKSPACE_ROOTS together.')
        for name, value in configured.items():
            paths = value.split(':') if name == 'RELAY_WORKSPACE_ROOTS' else [value]
            if any(not path.startswith('/') or '\0' in path or '\n' in path for path in paths):
                raise ValueError('Remote controller and workspace paths must be absolute.')
        command = 'env ' + ' '.join(shlex.quote(name + '=' + value) for name, value in configured.items()) + ' ' + command
    elif not installed:
        command = ('if test -x "$HOME/.relay-v0/bin/relay-handoff"; then exec "$HOME/.relay-v0/bin/relay-handoff"'
                   + arguments + '; else ' + command + '; fi')
    return command


def remote(ssh, host, workspace, action, request=None):
    if action in ('capture', 'git_capture'):
        request = dict(request or {}, recipient=artifacts.ArtifactStore().recipient())
    command = remote_command(workspace, action)
    result = subprocess.run([*ssh, host, command], stdout=subprocess.PIPE, stderr=subprocess.PIPE, input=json.dumps(request).encode() if request is not None else None)
    try: data = json.loads(result.stdout)
    except ValueError: raise ValueError('Could not obtain a response over SSH; check connectivity and remote Python and Git.')
    if result.returncode or 'error' in data: raise ValueError(data.get('error', 'remote_error') + ': ' + data.get('message', 'Remote operation failed.'))
    return data


def download_export(ssh, host, state, stage, message):
    manifest = state['manifest']
    # Read the authoritative path at resume as well as at initial download.
    saved = remote(ssh, host, manifest['workspace_id'], 'export_manifest',
                   {'transfer_id': manifest['transfer_id']})
    if saved['manifest'] != manifest:
        raise ValueError('Snapshot manifest changed during transfer.')
    payload = stage / 'payload'
    archive = saved.get('archive_path')
    descriptor = stage / 'download.json'
    stats = None
    if archive:
        # Bind partial bytes to an immutable encrypted export and the local
        # identity. Never regenerate ciphertext to resume an accepted transfer.
        size, checksum = saved.get('archive_bytes'), saved.get('archive_sha256')
        if size is None or checksum is None:
            if state.get('incremental'):
                raise ValueError('HELPER_UPGRADE_REQUIRED: encrypted delta metadata is unavailable.')
        elif not isinstance(size, int) or size < 1 or not re.fullmatch(r'[0-9a-f]{64}', str(checksum)):
            raise ValueError('Invalid encrypted export metadata.')
        binding = {'transfer_id': manifest['transfer_id'], 'manifest_sha256': hashlib.sha256(
            json.dumps(manifest, sort_keys=True, separators=(',', ':')).encode()).hexdigest(),
            'archive_path': archive, 'archive_bytes': size, 'archive_sha256': checksum,
            'recipient': artifacts.ArtifactStore().recipient()}
        if descriptor.is_symlink(): raise ValueError('Invalid download descriptor.')
        if descriptor.exists():
            stats = json.loads(descriptor.read_text())
            if stats['binding'] != binding:
                raise ValueError('RECOVERY_REQUIRED: encrypted export or recipient changed; partial bytes were not reused.')
        else:
            stats = {'binding': binding, 'attempts': []}
            write_json_atomic(descriptor, stats)
        source = host + ':' + shlex.quote(archive)
        partial = stage / 'snapshot.age'
        if partial.is_symlink() or (partial.exists() and not partial.is_file()):
            raise ValueError('Invalid partial encrypted archive.')
        if not partial.exists():
            with partial.open('xb') as stream: os.chmod(stream.name, 0o600)
        partial.chmod(0o600)
        plaintext = artifacts.payload_estimate(manifest)
        artifacts.admit_space([(stage, plaintext + max(0, (size or plaintext) - partial.stat().st_size))])
        destination = str(partial)
    else:
        source = host + ':' + shlex.quote(saved['export_path'].rstrip('/') + '/')
        payload.mkdir(mode=0o700, exist_ok=True)
        destination = str(payload) + '/'
    shell = ' '.join(shlex.quote(word) for word in ssh)
    complete = bool(archive and checksum and partial.stat().st_size == size and digest(partial) == checksum)
    if not complete:
        result = subprocess.run(['rsync', '-r', '--checksum', '--partial', '--inplace', '--no-whole-file', '--stats',
                                 '-e', shell, '--', source, destination], stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                env=dict(os.environ, LC_ALL='C'), umask=0o077)
        if stats is not None:
            values = {}
            for label, field in [('Literal data', 'literal_bytes'), ('Matched data', 'matched_bytes'),
                                 ('Total bytes received', 'received_bytes')]:
                found = re.search(r'^' + label + r': ([\d,]+)', result.stdout.decode('utf8', 'replace'), re.M)
                if found: values[field] = int(found[1].replace(',', ''))
            stats['attempts'].append(dict(values, returncode=result.returncode))
            write_json_atomic(descriptor, stats)
        if result.returncode:
            raise ValueError(message)
    if archive:
        partial.chmod(0o600)
        if checksum and (partial.stat().st_size != size or digest(partial) != checksum):
            raise ValueError('Encrypted export verification failed. Resume the same transfer to repair the download.')
        with tempfile.TemporaryDirectory(prefix='.decrypt-', dir=stage) as directory:
            extracted = artifacts.decrypt_archive(partial, artifacts.ArtifactStore(), Path(directory))
            if payload.exists():
                shutil.rmtree(payload)
            os.replace(extracted, payload)
    if (payload / 'manifest.json').is_symlink() or json.loads((payload / 'manifest.json').read_text()) != manifest:
        raise ValueError('Snapshot manifest changed during transfer.')
    return payload


def safe_path(value):
    if not isinstance(value, str) or not value or value.startswith('/') or '\0' in value or any(p in ('', '.', '..') for p in value.split('/')):
        raise ValueError('Invalid path in snapshot manifest.')
    return value


def download_receipt(stage):
    path = stage / 'download.json'
    if not path.exists(): return None  # Legacy plaintext export.
    saved = json.loads(path.read_text())
    return {'transfer_id': saved['binding']['transfer_id'],
            'archive_bytes': saved['binding']['archive_bytes'],
            'archive_sha256': saved['binding']['archive_sha256'],
            'attempts': saved['attempts']}


def digest(path):
    h = hashlib.sha256()
    with path.open('rb') as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b''): h.update(chunk)
    return h.hexdigest()


def verify_payload(root, manifest, base=None):
    expected = {}
    for item in manifest['payload']:
        path = safe_path(item['path'])
        if path in expected: raise ValueError('Duplicate payload path.')
        expected[path] = item
    actual = set()
    for current, dirs, files in os.walk(root, followlinks=False):
        for name in dirs:
            if (Path(current) / name).is_symlink(): raise ValueError('Symlink in payload.')
        for name in files:
            p = Path(current) / name
            rel = p.relative_to(root).as_posix()
            if rel == 'manifest.json': continue
            if p.is_symlink() or not p.is_file(): raise ValueError('Unexpected payload type.')
            actual.add(rel)
            if rel not in expected or p.stat().st_size != expected[rel]['size'] or digest(p) != expected[rel]['sha256']:
                raise ValueError('Payload verification failed.')
    if actual != set(expected): raise ValueError('Payload is incomplete.')
    if manifest.get('delta_from') != (base['transfer_id'] if base else None):
        raise ValueError('Payload baseline differs.')
    previous = {item['path']: item for item in base['entries']} if base else {}
    seen = set()
    for entry in manifest['entries']:
        path = safe_path(entry['path'])
        folded = unicodedata.normalize('NFC', path).casefold()
        if folded in seen: raise ValueError('Case or Unicode path collision.')
        seen.add(folded)
        if entry['type'] not in ('file', 'directory'): raise ValueError('Unsupported entry type.')
        old = previous.get(path)
        reused = old == entry or (manifest['git']['mode'] == 'plain' and artifacts.same_content(old, entry))
        if entry['type'] == 'file' and not reused:
            payload_entry = expected.get('files/' + path)
            if not payload_entry or payload_entry['sha256'] != entry['sha256'] or payload_entry['size'] != entry['size']: raise ValueError('File manifest mismatch.')


def git(repo, *args, input=None, stdin=None):
    env = {k: v for k, v in os.environ.items() if not k.startswith('GIT_')}
    env.update(GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL='/dev/null', GIT_TERMINAL_PROMPT='0')
    result = subprocess.run(['git', '-C', str(repo), *args], input=input, stdin=stdin, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env)
    if result.returncode: raise ValueError('Git reconstruction failed: ' + result.stderr.decode('utf-8', 'replace')[:400])
    return result.stdout


def reconstruct(payload, project, manifest, base=None, source=None):
    if base is not None and (manifest.get('delta_from') != base['transfer_id'] or manifest['git']['mode'] != 'plain'):
        raise ValueError('Candidate baseline differs.')
    previous = {item['path']: item for item in base['entries']} if base else {}
    project.mkdir(mode=0o700)
    for entry in manifest['entries']:
        dest = project / entry['path']
        if entry['type'] == 'directory': dest.mkdir(parents=True, exist_ok=True)
        else:
            dest.parent.mkdir(parents=True, exist_ok=True)
            origin = Path(source) / entry['path'] if artifacts.same_content(previous.get(entry['path']), entry) else payload / 'files' / entry['path']
            if origin.is_symlink() or not origin.is_file(): raise ValueError('Invalid reconstruction source.')
            with os.fdopen(os.open(origin, os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0)), 'rb') as incoming, dest.open('xb') as outgoing:
                shutil.copyfileobj(incoming, outgoing)
                os.fchmod(outgoing.fileno(), entry['mode'])
            if dest.stat().st_size != entry['size'] or digest(dest) != entry['sha256']:
                raise ValueError('BUSY: reconstruction source differs from the verified manifest.')
    meta = manifest['git']
    if meta['mode'] == 'plain': return
    if meta['mode'] not in ('git_committed', 'git_unborn') or meta['object_format'] not in ('sha1', 'sha256'): raise ValueError('Unsupported Git metadata.')
    git(project, 'init', '-q', '--object-format=' + meta['object_format'])
    if meta['head']:
        git(project, 'fetch', '--quiet', '--no-tags', str(payload / 'history.bundle'), 'refs/relay/export')
        if git(project, 'rev-parse', 'FETCH_HEAD').decode().strip() != meta['head']: raise ValueError('Bundle HEAD mismatch.')
    if meta['branch']:
        git(project, 'symbolic-ref', 'HEAD', meta['branch'])
        if meta['head']: git(project, 'update-ref', meta['branch'], meta['head'])
    elif meta['head']: git(project, 'update-ref', '--no-deref', 'HEAD', meta['head'])
    else: raise ValueError('Missing unborn branch.')
    records = bytearray()
    for entry in meta['index']:
        path = safe_path(entry['path'])
        oid = entry['oid']
        if not oid or any(c not in '0123456789abcdef' for c in oid): raise ValueError('Invalid Git object ID.')
        blob = payload / 'blobs' / oid
        with blob.open('rb') as source:
            written = git(project, 'hash-object', '-w', '--stdin', stdin=source).decode().strip()
        if written != oid: raise ValueError('Git index object mismatch.')
        if entry['mode'] not in ('100644', '100755'): raise ValueError('Unsupported Git index mode.')
        records.extend((entry['mode'] + ' ' + oid + '\t').encode() + os.fsencode(path) + b'\0')
    if records: git(project, 'update-index', '-z', '--index-info', input=bytes(records))
    expected = bytes(records)
    actual = git(project, 'ls-files', '--stage', '-z')
    # ls-files includes an explicit stage number.
    expected_records = [x.split(b'\t', 1) for x in expected.split(b'\0') if x]
    normalized = b''.join(head + b' 0\t' + path + b'\0' for head, path in expected_records)
    if actual != normalized: raise ValueError('Git index verification failed.')



def write_json_atomic(path, data):
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    fd, temporary = tempfile.mkstemp(prefix='.relay-state-', dir=path.parent)
    try:
        with os.fdopen(fd, 'w') as stream:
            json.dump(data, stream, ensure_ascii=True, sort_keys=True)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
        directory_fd = os.open(path.parent, os.O_RDONLY)
        try: os.fsync(directory_fd)
        finally: os.close(directory_fd)
    finally:
        if os.path.exists(temporary): os.unlink(temporary)


def verify_project(project, manifest, ignore_paths=()):
    ignored = set(ignore_paths)
    expected = {entry['path']: entry for entry in manifest['entries']}
    actual = set()
    for current, dirs, files in os.walk(project, followlinks=False):
        if Path(current) == project and manifest['git']['mode'] != 'plain' and '.git' in dirs:
            if (project / '.git').is_symlink(): raise ValueError('Invalid Git metadata directory.')
            dirs.remove('.git')
        for name in list(dirs):
            rel = (Path(current) / name).relative_to(project).as_posix()
            if rel in ignored: dirs.remove(name)
        for name in dirs + files:
            path = Path(current) / name
            rel = path.relative_to(project).as_posix()
            if rel in ignored: continue
            if path.is_symlink() or rel not in expected: raise ValueError('Published project verification failed.')
            entry = expected[rel]
            if entry['type'] == 'directory':
                if not path.is_dir(): raise ValueError('Project directory verification failed.')
            elif not path.is_file() or path.stat().st_size != entry['size'] or digest(path) != entry['sha256'] or (path.stat().st_mode & 0o777) != entry['mode']:
                raise ValueError('Project file verification failed.')
            actual.add(rel)
    if actual != set(expected): raise ValueError('Project is incomplete.')
    meta = manifest['git']
    if meta['mode'] != 'plain':
        expected_index = b''.join((entry['mode'] + ' ' + entry['oid'] + ' 0\t').encode() + os.fsencode(entry['path']) + b'\0' for entry in meta['index'])
        if git(project, 'ls-files', '--stage', '-z') != expected_index: raise ValueError('Git index verification failed.')
        if meta['head'] and git(project, 'rev-parse', 'HEAD').decode().strip() != meta['head']: raise ValueError('Git HEAD verification failed.')
        if meta['branch'] and git(project, 'symbolic-ref', 'HEAD').decode().strip() != meta['branch']: raise ValueError('Git branch verification failed.')


@contextmanager
def import_lock(state_file):
    with state_file.with_suffix('.lock').open('a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise ValueError('Another process is resuming or aborting this import.') from None
        yield


def finish_transfer(args, state, state_file):
    manifest = state['manifest']
    if not manifest['git'].get('policy_digest') and any(entry.get('path') == '.relayignore' for entry in manifest['entries']):
        raise ValueError('unsupported_policy: Retained snapshot contains .relayignore; its rules cannot yet be enforced.')
    with import_lock(state_file):
        if not state_file.is_file() or json.loads(state_file.read_text()) != state:
            raise ValueError('Import state changed. Inspect the transfer before retrying.')
        return _finish_transfer(args, state, state_file)


def _finish_transfer(args, state, state_file):
    manifest = state['manifest']
    transfer = manifest['transfer_id']
    staging = Path(state['staging'])
    destination = Path(state['destination'])
    if not staging.is_dir() or staging.is_symlink() or staging.parent != destination.parent or not staging.name.startswith('.relay-import-'):
        raise ValueError('Transfer staging directory is unavailable or invalid.')
    ssh, host = ssh_command(args.vm)
    if remote(ssh, host, manifest['workspace_id'], 'policy')['digest'] != manifest['git'].get('policy_digest'):
        raise ValueError('policy_mismatch: Source policy changed after capture.')
    if os.path.lexists(destination):
        if state.get('phase') != 'publishing' or (staging / 'project').exists() or destination.is_symlink() or not destination.is_dir():
            raise ValueError('Destination already exists; it has not been changed.')
        verify_payload(staging / 'payload', manifest)
        verify_project(destination, manifest)
        return complete_transfer(args, state, state_file)
    pair = update_workspace.initial_pair(state, write_json_atomic)
    update_workspace.remote_cp(sys.modules[__name__], args.vm, pair, 'begin_import', update_workspace.cp(pair))
    print('relay: transferring snapshot ' + transfer, file=sys.stderr)
    payload = download_export(ssh, host, state, staging,
                              'Transfer interrupted. Resume with --resume ' + transfer + ' --vm ' + args.vm)
    verify_payload(payload, manifest)
    project = staging / 'project'
    if project.exists(): shutil.rmtree(project)
    reconstruct(payload, project, manifest)
    verify_project(project, manifest)
    if remote(ssh, host, manifest['workspace_id'], 'policy')['digest'] != manifest['git'].get('policy_digest'):
        raise ValueError('policy_mismatch: Source policy changed after capture.')
    state['phase'] = 'publishing'
    write_json_atomic(state_file, state)
    publish_noreplace(project, destination)
    return complete_transfer(args, state, state_file)


def complete_transfer(args, state, state_file):
    manifest = state['manifest']
    transfer = manifest['transfer_id']
    staging = Path(state['staging'])
    payload = staging / 'payload'
    destination = Path(state['destination'])
    receipt = {'schema_version': 1, 'transfer_id': transfer, 'workspace_id': manifest['workspace_id'], 'vm': args.vm, 'destination': str(destination), 'head': manifest['git']['head'], 'exclusions': manifest['exclusions'], 'manifest_sha256': digest(payload / 'manifest.json')}
    if manifest['git']['mode'] != 'plain':
        try:
            export_workspace.retain_git_snapshot(destination, manifest, payload)
        except RuntimeError as exc:
            raise ValueError(str(exc)) from exc
    update_workspace.pair_import(state, write_json_atomic)
    pair = json.loads(update_workspace.pairing_path(destination).read_text())
    acknowledged = update_workspace.remote_cp(sys.modules[__name__], state['vm'], pair, 'init', update_workspace.cp(pair))
    if acknowledged['checkpoint'] != update_workspace.cp(pair) or acknowledged['pending'] is not None:
        raise ValueError('RECOVERY_REQUIRED: initial checkpoint acknowledgment differs.')
    pair['acknowledgment'] = 'acknowledged'
    write_json_atomic(update_workspace.pairing_path(destination), pair)
    receipt_file = state_file.parent / (transfer + '.json')
    write_json_atomic(receipt_file, receipt)
    state_file.unlink()
    shutil.rmtree(staging)
    print(json.dumps(receipt, ensure_ascii=True, indent=None if args.json else 2))
    return 0


def abort_import(args, state_file):
    with import_lock(state_file):
        archived = state_file.with_name(args.abort_import + '.aborted.json')
        state = json.loads((state_file if state_file.exists() else archived).read_text())
        if state['vm'] != args.vm or state['manifest']['transfer_id'] != args.abort_import:
            raise ValueError('Transfer identity or VM does not match.')
        if state_file.exists():
            if state['phase'] != 'transferring' or os.path.lexists(state['destination']):
                raise ValueError('Publication may have started. Resume rather than abort.')
            pair = update_workspace.initial_pair(state, write_json_atomic)
            update_workspace.remote_cp(sys.modules[__name__], args.vm, pair, 'abort_import', transfer_id=args.abort_import)
            os.replace(state_file, archived)
        print(json.dumps({'status': 'ABORTED', 'transfer_id': args.abort_import, 'staging': state['staging']}))
        return 0


def main(argv=None):
    parser = argparse.ArgumentParser(prog='relay pull')
    parser.add_argument('--workspace'); parser.add_argument('--into'); parser.add_argument('--name'); parser.add_argument('--resume'); parser.add_argument('--abort-import')
    parser.add_argument('--update', action='store_true', help='repeat pull; plain workspaces download only changed content')
    parser.add_argument('--resume-update', metavar='PATH', help='resume the saved transfer and encrypted partial download')
    parser.add_argument('--inspect-update', metavar='PATH', help='inspect a pending repeat pull')
    parser.add_argument('--abort-update', metavar='PATH', help='safely abort a repeat pull before publication')
    parser.add_argument('--vm', default='relay-v0'); parser.add_argument('--dry-run', action='store_true'); parser.add_argument('--json', action='store_true'); parser.add_argument('--list', action='store_true')
    parser.add_argument('--commit')
    parser.add_argument('--expect', metavar='PLAN_ID', help='reject changes since a Git dry run')
    args = parser.parse_args(argv)
    if (args.commit or args.expect) and not args.update:
        parser.error('--commit and --expect require --update')
    if args.abort_import is not None:
        if any((args.workspace, args.into, args.name, args.resume, args.update, args.resume_update, args.inspect_update, args.abort_update, args.dry_run, args.list)):
            parser.error('--abort-import cannot be combined with other transfer options')
        if len(args.abort_import) != 32 or any(c not in '0123456789abcdef' for c in args.abort_import):
            parser.error('invalid transfer ID')
        state_file = Path.home() / '.relay-v0' / 'imports' / (args.abort_import + '.pending.json')
        try:
            return abort_import(args, state_file)
        except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as exc:
            return fail(args, 'abort_failed', str(exc))
    if args.inspect_update or args.abort_update:
        if sum(bool(x) for x in (args.inspect_update, args.abort_update, args.resume_update, args.workspace, args.into, args.name, args.resume, args.update, args.dry_run, args.list)) != 1: parser.error('inspect/abort cannot be combined with other transfer options')
        try: return update_workspace.manage(args, sys.modules[__name__])
        except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as exc: return fail(args, 'update_failed', str(exc))
    if args.resume_update:
        if args.workspace or args.into or args.name or args.resume or args.update or args.dry_run or args.list: parser.error('--resume-update cannot be combined with other transfer options')
        try: return update_workspace.resume(args, sys.modules[__name__])
        except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as exc: return fail(args, 'update_failed', str(exc))
    if args.update:
        if not args.workspace or not args.into or args.name or args.resume or args.list: parser.error('--update requires --workspace and --into DESTINATION')
        try: return update_workspace.run(args, sys.modules[__name__])
        except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as exc: return fail(args, 'update_failed', str(exc))
    if args.list:
        if args.workspace or args.into or args.name or args.resume or args.dry_run: parser.error('--list cannot be combined with import options')
        try:
            ssh, host = ssh_command(args.vm)
            result = remote(ssh, host, '-', 'list')
            print(json.dumps(result, ensure_ascii=True, indent=None if args.json else 2))
            return 0
        except (OSError, ValueError) as exc:
            return fail(args, 'remote_error', str(exc))
    if args.resume:
        if args.workspace or args.into or args.name or args.dry_run: parser.error('--resume cannot be combined with workspace, destination, or dry-run options')
        if len(args.resume) != 32 or any(c not in '0123456789abcdef' for c in args.resume): parser.error('invalid transfer ID')
        state_file = Path.home() / '.relay-v0' / 'imports' / (args.resume + '.pending.json')
        receipt_file = state_file.with_name(args.resume + '.json')
        try:
            if receipt_file.is_file():
                receipt = json.loads(receipt_file.read_text())
                if receipt['vm'] != args.vm: raise ValueError('VM does not match the recorded transfer.')
                print(json.dumps(receipt, ensure_ascii=True, indent=None if args.json else 2)); return 0
            state = json.loads(state_file.read_text())
            if state['vm'] != args.vm or state['manifest']['transfer_id'] != args.resume: raise ValueError('Transfer identity or VM does not match.')
            return finish_transfer(args, state, state_file)
        except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as exc:
            return fail(args, 'resume_failed', str(exc))
    if not args.workspace or not args.into: parser.error('--workspace and --into are required')
    if len(args.workspace) != 16 or any(c not in '0123456789abcdef' for c in args.workspace): parser.error('workspace ID must be 16 lowercase hexadecimal characters')
    parent = Path(args.into).expanduser()
    if not parent.is_dir(): return fail(args, 'invalid_destination', 'Destination parent must be an existing directory.')
    parent = parent.resolve()
    if args.name and (args.name in ('.', '..') or '/' in args.name or '\0' in args.name): parser.error('--name must be one safe filename component')
    try:
        ssh, host = ssh_command(args.vm)
        preview = remote(ssh, host, args.workspace, 'preview')
        name = args.name or preview['name']
        if name in ('', '.', '..') or '/' in name or '\0' in name: raise ValueError('Workspace name is not a safe destination component; provide --name.')
        destination = parent / name
        preview['destination'] = str(destination)
        if os.path.lexists(destination): preview['blockers'].append('destination_exists')
        if args.dry_run:
            print(json.dumps(preview, ensure_ascii=True, indent=None if args.json else 2)); return 0
        if preview['blockers']: return fail(args, 'destination_exists', 'Destination already exists; use --name to choose another.')
        print('relay: pause independent writers while capturing the workspace', file=sys.stderr)
        captured = remote(ssh, host, args.workspace, 'capture')
        manifest = captured['manifest']
        if manifest['workspace_id'] != args.workspace or manifest['source_path'] != preview['source_path']:
            raise ValueError('Workspace identity changed.')
        if any(manifest[key] != preview[key] for key in ('git', 'entries')):
            raise ValueError('source_changed: Workspace changed between preview and capture.')
        staging = Path(tempfile.mkdtemp(prefix='.relay-import-', dir=parent))
        transfer = manifest['transfer_id']
        if len(transfer) != 32 or any(c not in '0123456789abcdef' for c in transfer): raise ValueError('Invalid transfer ID from VM.')
        state_file = Path.home() / '.relay-v0' / 'imports' / (transfer + '.pending.json')
        state = {'vm': args.vm, 'destination': str(destination), 'staging': str(staging), 'export_path': captured['export_path'], 'manifest': manifest, 'phase': 'transferring'}
        write_json_atomic(state_file, state)
        return finish_transfer(args, state, state_file)
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as exc:
        text = str(exc)
        code, sep, detail = text.partition(': ')
        if sep and code in ('workspace_not_found', 'unsupported_git_state', 'unsupported_policy', 'invalid_policy', 'policy_mismatch', 'excluded_tracked_file', 'unsupported_file', 'source_changed', 'source_busy', 'writer_unverified', 'writer_conflict', 'permission_denied', 'secret_detected', 'scan_limit', 'helper_upgrade_required'):
            return fail(args, code, detail)
        return fail(args, 'import_failed', text)


if __name__ == '__main__': sys.exit(main())
