#!/usr/bin/env python3
"""Import an exported VM workspace into a new local directory."""
import argparse
import base64
from contextlib import contextmanager
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import stat
import subprocess
import sys
import tempfile
import threading
import unicodedata
import zlib

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from relay_lib.publication import publish_noreplace
from relay_lib import artifacts, export_workspace, helper_release, progress, update_workspace, vm_profile

def embedded_helper():
    def encoded(name):
        source = Path(__file__).resolve().with_name(name).read_bytes()
        return base64.b64encode(zlib.compress(source)).decode('ascii')

    return ('import base64, sys, types, zlib; '
            'module=types.ModuleType("artifacts"); sys.modules["artifacts"]=module; '
            f'exec(zlib.decompress(base64.b64decode({encoded("artifacts.py")!r})), module.__dict__); '
            f'exec(zlib.decompress(base64.b64decode({encoded("export_workspace.py")!r})))')


HELPER = embedded_helper()
# Actions allowed before the helper handshake: the handshake itself, and the
# read-only workspace list (so `relay workspaces` still works on a stale VM).
HANDSHAKE_EXEMPT = ('version', 'list')
_verified_helpers = {}
_last_vm = None


class RemoteError(ValueError):
    """A helper error reply. str() stays 'code: message' for existing callers."""

    def __init__(self, code, message, reason=None, details=None, transfer_id=None, phase=None):
        super().__init__(code + ': ' + message)
        self.code, self.message, self.reason = code, message, reason
        self.details = details if isinstance(details, dict) else {}
        self.transfer_id, self.phase = transfer_id, phase


def fail(args, code, message, **extra):
    data = {'schema_version': 1, 'error': code, 'message': message}
    data.update({key: value for key, value in extra.items() if value is not None})
    if args.json:
        print(json.dumps(data))
    else:
        print('relay: ' + code + ': ' + message, file=sys.stderr)
        if extra.get('next'):
            print('relay: ' + extra['next'], file=sys.stderr)
    return 1


def error_extra(exc, transfer_id=None, resume=None):
    """Typed fields for a failed command: reason, safe details, transfer ID, resume command."""
    extra = {}
    # A transfer ID known only from the helper's reply was never recorded on this
    # computer: report it, but do not tell the user to resume it.
    recorded = transfer_id is not None
    if isinstance(exc, RemoteError):
        if exc.reason:
            extra.update(reason=exc.reason, details=exc.details)
        elif exc.details:
            extra['details'] = exc.details
        transfer_id = transfer_id or exc.transfer_id
        phase = exc.phase
    else:
        phase = None
    if transfer_id:
        extra['transfer_id'] = transfer_id
    if resume:
        extra['resume'] = resume
        extra['next'] = progress.failure_summary(transfer_id, resume, phase, resumable=recorded)
    return extra


def ssh_command(vm):
    global _last_vm
    _last_vm = vm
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


def remote_command(workspace, action, extra=()):
    arguments = ' ' + shlex.quote(workspace) + ' ' + shlex.quote(action) + ''.join(' ' + shlex.quote(item) for item in extra)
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


def embedded_release_tool():
    source = Path(__file__).resolve().with_name('helper_release.py').read_bytes()
    return ('import base64, zlib; '
            f'exec(zlib.decompress(base64.b64decode({base64.b64encode(zlib.compress(source)).decode("ascii")!r})))')


def release_tool_command(*arguments):
    """Run helper_release.py on the VM from this CLI's copy (works with a stale helper)."""
    return 'python3 -c ' + shlex.quote(embedded_release_tool()) + ''.join(' ' + shlex.quote(item) for item in arguments)


def helper_link_arguments():
    installed = os.environ.get('RELAY_REMOTE_HELPER')
    return ('--link', installed) if installed else ()


def repair_command(release=None):
    vm = _last_vm or 'VM'
    return 'relay setup-host --vm %s --upgrade-helper %s --yes' % (shlex.quote(vm), shlex.quote(release) if release else 'RELEASE_DIR')


def _stale_helper(ssh, host, identity):
    protocol = identity.get('helper_protocol') if 'error' not in identity else None
    version = identity.get('helper_version') if isinstance(identity.get('helper_version'), str) else 'unknown'
    version = re.sub(r'[^0-9A-Za-z.+_-]', '?', version)[:40]  # reported by the VM; keep terminal-safe
    found = []
    try:
        done = subprocess.run([*ssh, host, release_tool_command('status', '--json', *helper_link_arguments())],
                              stdin=subprocess.DEVNULL, capture_output=True, timeout=300)
        status = json.loads(done.stdout)
        found = [item['release'] for item in status.get('candidates', [])
                 if isinstance(item.get('helper_protocol'), int) and item['helper_protocol'] >= helper_release.MIN_HELPER_PROTOCOL
                 and not item.get('current') and isinstance(item.get('release'), str)
                 and re.fullmatch(r'/[0-9A-Za-z._/@+-]{1,255}', item['release'])][:3]
    except (OSError, ValueError, KeyError, TypeError, AttributeError, subprocess.SubprocessError):
        pass
    repair = repair_command(found[0] if found else None)
    vm = shlex.quote(_last_vm or 'VM')
    message = ('The VM helper is older than this CLI (helper protocol %s, version %s; this CLI needs protocol %d or newer). '
               'It was refused before any capture, staging or publication. Repair: %s'
               % (protocol if isinstance(protocol, int) else 'none', version, helper_release.MIN_HELPER_PROTOCOL, repair))
    if not found:
        message += (' where RELEASE_DIR is a Relay release on the VM that matches this CLI (list them with: '
                    'relay setup-host --vm %s --helper-status).' % vm)
    return RemoteError('helper_upgrade_required', message, 'stale_helper',
                       {'helper_protocol': protocol if isinstance(protocol, int) else None,
                        'required_protocol': helper_release.MIN_HELPER_PROTOCOL, 'repair': repair, 'candidates': found})


SSH_NO_RESPONSE = 'Could not obtain a response over SSH; check connectivity and remote Python and Git.'


def ssh_failure(returncode, stderr):
    """The error for a call that returned no helper reply.

    When ssh itself failed (exit 255) and its stderr names a known cause (changed or
    unknown host key, refused key, unreachable guest), say so with the one-line fix
    from preflight; ssh's raw text is never echoed. Otherwise the generic message.
    """
    if returncode == 255 and stderr:
        from relay_lib import preflight  # imports this module; resolve at call time
        text = stderr.decode('utf-8', 'replace') if isinstance(stderr, bytes) else str(stderr)
        reason, message, fix = preflight.classify_connect(returncode, text)
        if reason != 'ssh_failed':
            vm = shlex.quote(_last_vm or 'VM')
            return RemoteError('ssh_unavailable', 'Could not obtain a response over SSH (%s): %s Next step: %s '
                               'Details: relay preflight --vm %s' % (reason, message, fix, vm), reason)
    return ValueError(SSH_NO_RESPONSE)


def ensure_helper(ssh, host):
    """Handshake once per helper: refuse a stale or altered helper before any work."""
    command = remote_command('_', 'version')
    key = (tuple(ssh), host, command)
    if key in _verified_helpers:
        return _verified_helpers[key]
    done = subprocess.run([*ssh, host, command], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    try:
        identity = json.loads(done.stdout)
    except ValueError:
        raise ssh_failure(done.returncode, done.stderr) from None
    if not isinstance(identity, dict):
        identity = {'error': 'invalid_reply'}
    if identity.get('error') in ('helper_upgrade_required', 'source_busy'):
        raise RemoteError(identity['error'], str(identity.get('message', 'Remote operation failed.')))
    protocol = identity.get('helper_protocol')
    if 'error' in identity or not isinstance(protocol, int) or protocol < helper_release.MIN_HELPER_PROTOCOL:
        raise _stale_helper(ssh, host, identity)
    needed = identity.get('min_cli_protocol')
    if isinstance(needed, int) and needed > helper_release.CLI_PROTOCOL:
        raise RemoteError('cli_upgrade_required', 'The VM helper needs a newer Relay CLI (CLI protocol %d or newer; this CLI '
                          'speaks %d). Update the CLI before transferring.' % (needed, helper_release.CLI_PROTOCOL), 'cli_too_old')
    release = identity.get('release') if isinstance(identity.get('release'), dict) else {}
    if release.get('integrity') == 'mismatch':
        mismatched = [name for name in release.get('mismatched', []) if isinstance(name, str)][:5]
        raise RemoteError('helper_upgrade_required', 'The VM helper files differ from their release manifest (%s), so the '
                          'running code is not the release it claims. Repair: %s'
                          % (', '.join(mismatched) or 'unreadable manifest', repair_command()), 'release_integrity',
                          {'mismatched': mismatched, 'repair': repair_command()})
    _verified_helpers[key] = identity
    return identity


def _run_helper(ssh, host, command, request):
    """Run one helper call; stream its stderr progress while collecting stdout."""
    renderer = progress.Renderer()
    read_fd, write_fd = os.pipe()
    try:
        process = subprocess.Popen([*ssh, host, command], stdout=subprocess.PIPE, stderr=write_fd,
                                   stdin=subprocess.PIPE if request is not None else None)
    except BaseException:
        os.close(read_fd)
        raise
    finally:
        os.close(write_fd)

    # Non-progress stderr (ssh's own diagnostics), bounded; only classified, never echoed.
    renderer.other = []

    def pump():
        with os.fdopen(read_fd, 'rb') as stream:
            for line in stream:
                if not renderer.feed(line) and len(renderer.other) < 64:
                    renderer.other.append(line[:512])

    reader = threading.Thread(target=pump, name='relay-helper-stderr', daemon=True)
    reader.start()
    try:
        output, _ = process.communicate(input=json.dumps(request).encode() if request is not None else None)
    finally:
        # An SSH ControlPersist master can inherit stderr and keep it open; do not wait on it.
        reader.join(timeout=5)
        renderer.finish()
    return process.returncode, output, renderer


def remote(ssh, host, workspace, action, request=None):
    if action in ('capture', 'git_capture'):
        request = dict(request or {}, recipient=artifacts.ArtifactStore().recipient())
    if action not in HANDSHAKE_EXEMPT:
        ensure_helper(ssh, host)
    command = remote_command(workspace, action, () if progress.mode() == 'off' else ('--progress',))
    returncode, output, renderer = _run_helper(ssh, host, command, request)
    try: data = json.loads(output)
    except ValueError: raise ssh_failure(returncode, b''.join(getattr(renderer, 'other', []))) from None
    if returncode or 'error' in data:
        phase = renderer.last['phase'] if renderer.last else None
        raise RemoteError(str(data.get('error', 'remote_error')), str(data.get('message', 'Remote operation failed.')),
                          data.get('reason') if isinstance(data.get('reason'), str) else None, data.get('details'),
                          data.get('transfer_id') or renderer.transfer_id, phase)
    return data


def resource_report(ssh, host, workspace):
    """Read-only fence budget for a workspace (no leases, locks or writes on the VM)."""
    try:
        return remote(ssh, host, workspace, 'resources')['fence']
    except (KeyError, TypeError):
        return {'available': False, 'error': 'invalid_reply'}
    except RemoteError as exc:
        return {'available': False, 'error': exc.code}


def download_export(ssh, host, state, stage, message):
    manifest = state['manifest']
    # Read the authoritative path at resume as well as at initial download.
    saved = remote(ssh, host, manifest['workspace_id'], 'export_manifest',
                   {'transfer_id': manifest['transfer_id']})
    if saved['manifest'] != manifest:
        raise ValueError('Snapshot manifest changed during transfer.')
    payload = stage / 'payload'
    archive = saved.get('archive_path')
    if archive:
        source = host + ':' + shlex.quote(archive)
        partial = stage / 'snapshot.age'
        destination = str(partial)
    else:
        source = host + ':' + shlex.quote(saved['export_path'].rstrip('/') + '/')
        payload.mkdir(mode=0o700, exist_ok=True)
        destination = str(payload) + '/'
    shell = ' '.join(shlex.quote(word) for word in ssh)
    result = subprocess.run(['rsync', '-r', '--checksum', '--partial', '-e', shell, '--', source, destination])
    if result.returncode:
        raise ValueError(message)
    if archive:
        partial.chmod(0o600)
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
        if entry['type'] == 'file' and previous.get(path) != entry:
            payload_entry = expected.get('files/' + path)
            if not payload_entry or payload_entry['sha256'] != entry['sha256'] or payload_entry['size'] != entry['size']: raise ValueError('File manifest mismatch.')


def git(repo, *args, input=None, stdin=None):
    env = {k: v for k, v in os.environ.items() if not k.startswith('GIT_')}
    env.update(GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL='/dev/null', GIT_TERMINAL_PROMPT='0')
    result = subprocess.run(['git', '-C', str(repo), *args], input=input, stdin=stdin, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env)
    if result.returncode: raise ValueError('Git reconstruction failed: ' + result.stderr.decode('utf-8', 'replace')[:400])
    return result.stdout


def reconstruct(payload, project, manifest):
    project.mkdir(mode=0o700)
    for entry in manifest['entries']:
        dest = project / entry['path']
        if entry['type'] == 'directory': dest.mkdir(parents=True, exist_ok=True)
        else:
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(payload / 'files' / entry['path'], dest, follow_symlinks=False)
            os.chmod(dest, entry['mode'])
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


def _same_file(stream, path):
    """True when the open lock descriptor is still the file named by path."""
    try:
        named = os.lstat(path)
    except FileNotFoundError:
        return False
    held = os.fstat(stream.fileno())
    return (named.st_dev, named.st_ino) == (held.st_dev, held.st_ino)


def _remove_held_lock(stream, path):
    # Called with the exclusive lock held. A process that opened the old file
    # and locks it after this unlink sees that the name moved on and retries.
    if _same_file(stream, path):
        os.unlink(path)


def sweep_import_locks(directory):
    """Remove `<transfer>.pending.lock` files whose import is finished.

    A lock is removed only while this process holds it exclusively (LOCK_NB, so
    a running resume or abort is never waited for or disturbed), it is still
    the file at that name, and its `<transfer>.pending.json` does not exist
    (completed imports unlink it, aborted ones rename it to `.aborted.json`).
    New imports never reuse a transfer ID, and import_lock re-checks the name
    after locking, so removing a finished import's lock cannot split a lock.
    """
    try:
        candidates = sorted(directory.glob('*.pending.lock'))
    except OSError:
        return []
    removed = []
    for path in candidates:
        if not re.fullmatch(r'[0-9a-f]{32}\.pending\.lock', path.name) or path.with_suffix('.json').exists():
            continue
        try:
            fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK)
        except OSError:
            continue  # vanished, or a symlink: leave anything unexpected alone
        with os.fdopen(fd, 'rb') as stream:
            try:
                fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError:
                continue  # held: an import is being resumed or aborted
            if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode) or path.with_suffix('.json').exists():
                continue
            try:
                _remove_held_lock(stream, path)
                removed.append(path.name)
            except OSError:
                pass
    return removed


@contextmanager
def import_lock(state_file):
    path = state_file.with_suffix('.lock')
    for _ in range(3):
        lock = path.open('a')
        try:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise ValueError('Another process is resuming or aborting this import.') from None
            if not _same_file(lock, path):
                continue  # a finishing process removed this name after we opened it; take the new one
            try:
                yield
            finally:
                # The import is finished (receipt written) or aborted (journal
                # archived): its lock is no longer needed. Remove it, and any
                # left behind by earlier runs, while it is still held.
                if not state_file.exists():
                    try:
                        _remove_held_lock(lock, path)
                    except OSError:
                        pass
                    sweep_import_locks(path.parent)
            return
        finally:
            lock.close()
    raise ValueError('Another process is resuming or aborting this import.')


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
    try:
        update_workspace.remote_cp(sys.modules[__name__], args.vm, pair, 'begin_import', update_workspace.cp(pair))
    except RemoteError as exc:
        if endpoint_already_paired(exc):
            raise destination_paired_error(args, state, exc) from None
        raise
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
        if args.vm is None:
            args.vm = state['vm']  # the VM recorded with the transfer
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


def endpoint_already_paired(exc):
    """begin_import refused because the VM keeps a checkpoint for this destination.

    New helpers say so with reason endpoint_checkpoint_exists; older ones send the
    bare 'Handoff checkpoint differs.' for the same refusal. The other
    checkpoint_mismatch at begin_import (the export identity check) is not this.
    """
    return isinstance(exc, RemoteError) and exc.code == 'checkpoint_mismatch' and (
        exc.reason == 'endpoint_checkpoint_exists' or (not exc.reason and exc.message.startswith('Handoff checkpoint differs')))


def suggest_destination(parent, name):
    """A sibling folder name that neither exists nor carries a pairing record."""
    for number in range(2, 100):
        candidate = parent / ('%s-%d' % (name, number))
        if not os.path.lexists(candidate) and not update_workspace.pairing_record(candidate).exists():
            return candidate
    return parent / (name + '-new')


def new_destination_command(workspace, destination, vm):
    other = suggest_destination(destination.parent, destination.name)
    return 'relay pull --workspace %s --into %s --name %s --vm %s' % (
        workspace, shlex.quote(str(other.parent)), shlex.quote(other.name), shlex.quote(vm or 'VM'))


def destination_paired_error(args, state, exc):
    manifest = state['manifest']
    destination = Path(state['destination'])
    transfer = manifest['transfer_id']
    vm = shlex.quote(state['vm'])
    command = new_destination_command(manifest['workspace_id'], destination, state['vm'])
    message = ('The VM already keeps a Relay checkpoint for %s from an earlier import of this workspace (for example, the '
               'local copy was deleted afterwards). An initial import cannot replace it, so resuming this transfer cannot '
               'succeed. Nothing was published, and the earlier checkpoint is kept: Relay never discards checkpoints '
               'automatically. Next step: release this pending import with `relay pull --abort-import %s --vm %s`, then '
               'import into a new folder: %s' % (destination, transfer, vm, command))
    details = {'destination': str(destination), 'abort': 'relay pull --abort-import %s --vm %s' % (transfer, vm),
               'new_destination': command}
    if isinstance(exc.details, dict) and isinstance(exc.details.get('checkpoint_generation'), int):
        details['checkpoint_generation'] = exc.details['checkpoint_generation']
    error = RemoteError('destination_paired', message, 'vm_checkpoint_exists', details, transfer)
    error.next = ('Release it with `relay pull --abort-import %s --vm %s`, then import into a new folder: %s'
                  % (transfer, vm, command))
    return error


def paired_failure(args, exc):
    """Report destination_paired without a resume suggestion (resuming cannot work)."""
    return fail(args, exc.code, exc.message, reason=exc.reason, details=exc.details, transfer_id=exc.transfer_id,
                next=getattr(exc, 'next', None))


def stale_pairing(args, destination):
    """Refuse a destination whose folder is gone but whose pairing record remains.

    Checked before any capture: an import there would be refused by the VM
    (same workspace: its checkpoint for this destination exists) or would fail
    to record its pairing after publication (another workspace). Read-only.
    """
    record = update_workspace.pairing_record(destination)
    if os.path.lexists(destination) or not record.is_file():
        return None
    try:
        pair = json.loads(record.read_text())
    except (OSError, ValueError):
        pair = {}
    pair = pair if isinstance(pair, dict) else {}
    command = new_destination_command(args.workspace, destination, args.vm)
    message = ('%s was imported before and is still paired (pairing record %s, checkpoint %s, workspace %s on VM %s), but '
               'that folder no longer exists. Relay cannot import into a paired destination, and it never discards a '
               'pairing or the VM checkpoint automatically. Nothing was captured or changed. Next step: import into a new '
               'folder: %s' % (destination, record, pair.get('checkpoint_id', 'unknown'), pair.get('workspace_id', 'unknown'),
                               pair.get('vm', 'unknown'), command))
    details = {'destination': str(destination), 'pairing': str(record), 'new_destination': command,
               'paired_workspace': pair.get('workspace_id') if isinstance(pair.get('workspace_id'), str) else None,
               'checkpoint_id': pair.get('checkpoint_id') if isinstance(pair.get('checkpoint_id'), str) else None}
    return message, details, 'Import into a new folder: ' + command


# Helper error codes reported as themselves; anything else becomes import_failed.
KNOWN_CODES = ('workspace_not_found', 'unsupported_git_state', 'unsupported_policy', 'invalid_policy', 'policy_mismatch',
               'excluded_tracked_file', 'unsupported_file', 'source_changed', 'source_busy', 'writer_unverified',
               'writer_conflict', 'permission_denied', 'secret_detected', 'scan_limit', 'helper_upgrade_required',
               'cli_upgrade_required', 'destination_paired')


def main(argv=None):
    parser = argparse.ArgumentParser(prog='relay pull')
    parser.add_argument('--workspace'); parser.add_argument('--into'); parser.add_argument('--name'); parser.add_argument('--resume'); parser.add_argument('--abort-import')
    parser.add_argument('--update', action='store_true'); parser.add_argument('--resume-update'); parser.add_argument('--inspect-update'); parser.add_argument('--abort-update')
    parser.add_argument('--vm', default=None, help='SSH alias of the VM (default: RELAY_VM, the saved `relay vm use` profile, or a relay-v0 Host block)')
    parser.add_argument('--dry-run', action='store_true'); parser.add_argument('--json', action='store_true'); parser.add_argument('--list', action='store_true')
    parser.add_argument('--commit')
    parser.add_argument('--expect', metavar='PLAN_ID', help='reject changes since a Git dry run')
    parser.add_argument('--progress-json', action='store_true',
                        help='write the VM helper progress records to stderr as JSON lines (same as RELAY_PROGRESS=json)')
    args = parser.parse_args(argv)
    if args.progress_json:
        os.environ['RELAY_PROGRESS'] = 'json'
    # A resume or abort reuses the VM recorded with the transfer when --vm is omitted.
    if args.vm is None and not (args.resume or args.abort_import):
        try:
            args.vm = vm_profile.resolve_vm(None)
        except vm_profile.VmProfileError as exc:
            return fail(args, exc.code, exc.message, candidates=exc.candidates)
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
            return fail(args, 'abort_failed', str(exc), **error_extra(exc, args.abort_import))
    if args.inspect_update or args.abort_update:
        if sum(bool(x) for x in (args.inspect_update, args.abort_update, args.resume_update, args.workspace, args.into, args.name, args.resume, args.update, args.dry_run, args.list)) != 1: parser.error('inspect/abort cannot be combined with other transfer options')
        try: return update_workspace.manage(args, sys.modules[__name__])
        except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as exc: return fail(args, 'update_failed', str(exc), **error_extra(exc))
    if args.resume_update:
        if args.workspace or args.into or args.name or args.resume or args.update or args.dry_run or args.list: parser.error('--resume-update cannot be combined with other transfer options')
        try: return update_workspace.resume(args, sys.modules[__name__])
        except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as exc: return fail(args, 'update_failed', str(exc), **error_extra(exc))
    if args.update:
        if not args.workspace or not args.into or args.name or args.resume or args.list: parser.error('--update requires --workspace and --into DESTINATION')
        try: return update_workspace.run(args, sys.modules[__name__])
        except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as exc: return fail(args, 'update_failed', str(exc), **error_extra(exc))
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
                if args.vm is None: args.vm = receipt['vm']
                if receipt['vm'] != args.vm: raise ValueError('VM does not match the recorded transfer.')
                print(json.dumps(receipt, ensure_ascii=True, indent=None if args.json else 2)); return 0
            state = json.loads(state_file.read_text())
            if args.vm is None: args.vm = state['vm']
            if state['vm'] != args.vm or state['manifest']['transfer_id'] != args.resume: raise ValueError('Transfer identity or VM does not match.')
            return finish_transfer(args, state, state_file)
        except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as exc:
            if isinstance(exc, RemoteError) and exc.code == 'destination_paired':
                return paired_failure(args, exc)
            resume = 'relay pull --resume %s%s' % (args.resume, ' --vm ' + shlex.quote(args.vm) if args.vm else '')
            return fail(args, 'resume_failed', str(exc), **error_extra(exc, args.resume, resume))
    if not args.workspace or not args.into: parser.error('--workspace and --into are required')
    if len(args.workspace) != 16 or any(c not in '0123456789abcdef' for c in args.workspace): parser.error('workspace ID must be 16 lowercase hexadecimal characters')
    parent = Path(args.into).expanduser()
    if not parent.is_dir(): return fail(args, 'invalid_destination', 'Destination parent must be an existing directory.')
    parent = parent.resolve()
    if args.name and (args.name in ('.', '..') or '/' in args.name or '\0' in args.name): parser.error('--name must be one safe filename component')
    transfer = None
    retry = 'relay pull --workspace %s --into %s%s --vm %s' % (args.workspace, shlex.quote(str(parent)),
                                                             ' --name ' + shlex.quote(args.name) if args.name else '', shlex.quote(args.vm))
    try:
        ssh, host = ssh_command(args.vm)
        preview = remote(ssh, host, args.workspace, 'preview')
        name = args.name or preview['name']
        if name in ('', '.', '..') or '/' in name or '\0' in name: raise ValueError('Workspace name is not a safe destination component; provide --name.')
        destination = parent / name
        preview['destination'] = str(destination)
        if os.path.lexists(destination): preview['blockers'].append('destination_exists')
        paired = stale_pairing(args, destination)
        if paired and args.dry_run:
            preview['blockers'].append('destination_paired')
            preview['destination_paired'] = {'message': paired[0], **paired[1]}
        elif paired:
            return fail(args, 'destination_paired', paired[0], reason='pairing_exists', details=paired[1], next=paired[2])
        if args.dry_run:
            # Read-only: what the capture fence would pin against the VM's limits.
            preview['resources'] = resource_report(ssh, host, args.workspace)
            if preview['resources'].get('verdict') == 'insufficient' or preview['resources'].get('watch_verdict') == 'insufficient':
                preview['blockers'].append('writer_fence_limits')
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
        if len(manifest['transfer_id']) != 32 or any(c not in '0123456789abcdef' for c in manifest['transfer_id']): raise ValueError('Invalid transfer ID from VM.')
        transfer = manifest['transfer_id']
        state_file = Path.home() / '.relay-v0' / 'imports' / (transfer + '.pending.json')
        state = {'vm': args.vm, 'destination': str(destination), 'staging': str(staging), 'export_path': captured['export_path'], 'manifest': manifest, 'phase': 'transferring'}
        write_json_atomic(state_file, state)
        return finish_transfer(args, state, state_file)
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as exc:
        if isinstance(exc, RemoteError) and exc.code == 'destination_paired':
            return paired_failure(args, exc)
        text = str(exc)
        code, sep, detail = text.partition(': ')
        state_file = Path.home() / '.relay-v0' / 'imports' / ((transfer or '') + '.pending.json')
        # Resume only once a pending import is recorded; before that, retry the same command.
        resume = ('relay pull --resume %s --vm %s' % (transfer, shlex.quote(args.vm))) if transfer and state_file.exists() else retry
        extra = error_extra(exc, transfer if transfer and state_file.exists() else None, resume)
        if sep and code in KNOWN_CODES:
            return fail(args, code, detail, **extra)
        return fail(args, 'import_failed', text, **extra)


if __name__ == '__main__': sys.exit(main())
