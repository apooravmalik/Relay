"""VM-side workspace capture, handoff, and recovery operations."""
import atexit
import hashlib
import sqlite3
from contextlib import closing, contextmanager, nullcontext
import fnmatch
import errno
import fcntl
import json
import os
from pathlib import Path
import re
import shutil
import signal
import stat
import struct
import subprocess
import sys
import tempfile
import time
from typing import NamedTuple, Optional
import uuid

if __package__:
    from . import artifacts
else:
    import artifacts


class RelayError(RuntimeError):
    """A typed helper error. str() stays 'code: message' for older callers.

    reason is an optional stable subcode and details holds safe numbers only
    (counts and limits, never paths' contents or secrets). Both are emitted as
    extra JSON keys, which older CLIs ignore.
    """

    def __init__(self, code, message, reason=None, details=None):
        super().__init__(code + ': ' + message)
        self.code, self.message, self.reason, self.details = code, message, reason, dict(details or {})


def error(code, message, reason=None, details=None):
    raise RelayError(code, message, reason, details)


class Progress:
    """Opt-in progress lines on stderr: ``RELAY_PROGRESS {json}``.

    Enabled only when the client passes ``--progress`` after the action (older
    helpers ignore extra arguments). Lines carry a phase name, counts, bytes,
    elapsed seconds and the transfer ID; never paths, contents or secrets. A
    heartbeat repeats the current state when nothing else was printed for 5 s,
    so a long Git, encryption or copy step does not look hung. stdout is not
    touched, so the JSON result stays byte-compatible.
    """

    PREFIX = b'RELAY_PROGRESS '
    HEARTBEAT = 5.0
    MIN_INTERVAL = 1.0

    def __init__(self):
        import threading
        self.enabled = False
        self._lock = threading.Lock()
        self._stop = threading.Event()
        self._thread = None
        self.start = time.monotonic()
        self.state = {'phase': 'start'}
        self.transfer_id = None
        self._last = 0.0

    def enable(self):
        import threading
        if self.enabled:
            return
        self.enabled = True
        self.start = time.monotonic()
        self._thread = threading.Thread(target=self._beat, name='relay-progress', daemon=True)
        # The writer fence blocks SIGIO in the main thread and collects lease-break
        # signals with sigtimedwait. A helper thread must never accept SIGIO (its
        # default action terminates the process), so it starts with every signal
        # blocked and inherits that mask.
        previous = signal.pthread_sigmask(signal.SIG_BLOCK, signal.valid_signals())
        try:
            self._thread.start()
        finally:
            signal.pthread_sigmask(signal.SIG_SETMASK, previous)

    def stop(self):
        self._stop.set()

    def transfer(self, transfer_id):
        if isinstance(transfer_id, str) and re.fullmatch(r'[0-9a-f]{32}', transfer_id):
            self.transfer_id = transfer_id

    def phase(self, name, total=None, total_bytes=None):
        if not self.enabled:
            return
        with self._lock:
            self.state = {'phase': name, 'done': 0, 'bytes': 0}
            if total is not None: self.state['total'] = int(total)
            if total_bytes is not None: self.state['total_bytes'] = int(total_bytes)
        self._emit('phase')

    def advance(self, count=1, size=0):
        if not self.enabled:
            return
        with self._lock:
            self.state['done'] = self.state.get('done', 0) + count
            self.state['bytes'] = self.state.get('bytes', 0) + size
        if time.monotonic() - self._last >= self.MIN_INTERVAL:
            self._emit('progress')

    def _emit(self, event):
        with self._lock:
            now = time.monotonic()
            record = dict(self.state, v=1, event=event, elapsed=round(now - self.start, 1))
            if self.transfer_id: record['transfer_id'] = self.transfer_id
            line = self.PREFIX + json.dumps(record, sort_keys=True, separators=(',', ':')).encode('ascii') + b'\n'
            self._last = now
            try:
                os.write(2, line)  # one short write per line; atomic below PIPE_BUF
            except OSError:
                self.enabled = False

    def _beat(self):
        while not self._stop.wait(1.0):
            if self.enabled and time.monotonic() - self._last >= self.HEARTBEAT:
                self._emit('heartbeat')


PROGRESS = Progress()


def hash_staged_blob(root, stream):
    """Write an unbuffered staged blob into git's object database and return its oid.

    The stream must be unbuffered (buffering=0). A buffered reader's seek(0) does not
    rewind the OS file offset, so git would read from EOF and fail with a short read
    (issue #39). Rewind the descriptor explicitly before handing it to git.
    """
    os.lseek(stream.fileno(), 0, os.SEEK_SET)
    return run_git(root, 'hash-object', '-w', '--stdin', stdin=stream).stdout.decode().strip()


def run_git(root, *args, check=True, env=None, output=subprocess.PIPE, stdin=None, input=None):
    clean = {k: v for k, v in os.environ.items() if not k.startswith('GIT_')}
    clean.update(GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL='/dev/null', GIT_TERMINAL_PROMPT='0', GIT_OPTIONAL_LOCKS='0', GIT_NO_REPLACE_OBJECTS='1')
    if env: clean.update(env)
    result = subprocess.run(['git', '-C', str(root), *args], stdout=output, stderr=subprocess.PIPE, env=clean, stdin=stdin, input=input)
    if check and result.returncode:
        detail = result.stderr.decode('utf-8', 'replace').strip().replace('\n', ' ')[:300]
        error('unsupported_git_state', 'Git could not read the workspace safely.' + (f' git: {detail}' if detail else ''))
    return result


def workspace_roots():
    registry = Path(os.environ.get('RELAY_WORKSPACE_REGISTRY_FILE', Path.home() / '.relay-v0/controller/workspaces.json'))
    try:
        roots = json.loads(registry.read_text()).get('roots', [])
        if not isinstance(roots, list): roots = []
    except (OSError, ValueError, AttributeError): roots = []
    roots += os.environ.get('RELAY_WORKSPACE_ROOTS', '').split(os.pathsep)
    seen = set()
    for item in roots:
        if not isinstance(item, str) or not os.path.isabs(item): continue
        try:
            root = Path(item).resolve(strict=True)
            if root.is_dir() and root not in seen:
                seen.add(root)
                yield root
        except OSError: pass


def resolve_workspace(workspace_id):
    for root in workspace_roots():
        if hashlib.sha256(os.fsencode(str(root))).hexdigest()[:16] == workspace_id:
            return root
    error('workspace_not_found', 'Workspace ID is not registered or is unavailable to the SSH session.')


def excluded_directory(name):
    return name.lower() in {'.git', 'node_modules', '.venv', 'venv', '__pycache__', '.cache'}


def parse_relayignore(data):
    """Parse root policy rules; slashless patterns match any path component.

    Slash-containing patterns are root-relative; ** matches zero or more
    components. Exclusion wins over protection regardless of rule order.
    """
    try:
        text = data.decode('utf-8')
    except UnicodeDecodeError:
        error('invalid_policy', '.relayignore must be UTF-8.')
    rules = []
    for number, line in enumerate(text.splitlines(), 1):
        line = line.strip()
        if not line or line.startswith('#'): continue
        parts = line.split()
        if len(parts) != 2 or parts[0] not in ('protect', 'exclude'):
            error('invalid_policy', 'Invalid .relayignore rule on line %d.' % number)
        kind, pattern = parts
        components = pattern.split('/')
        if (pattern.startswith('/') or '\\' in pattern or '\x00' in pattern or
                any(part in ('', '.', '..') for part in components) or
                any('**' in part and part != '**' for part in components) or
                any(c in pattern for c in '[]')):
            error('invalid_policy', 'Invalid .relayignore pattern on line %d.' % number)
        rules.append((kind, pattern))
    return rules


def relayignore_disposition(path, rules):
    parts = path.split('/')
    if not path or any(p in ('', '.', '..') for p in parts) or path.startswith('/'):
        raise ValueError('Invalid policy path.')
    if path == '.relayignore': return 'metadata'

    def matches(pattern):
        pats = pattern.split('/')
        if len(pats) == 1:
            return any(fnmatch.fnmatchcase(part, pattern) for part in parts)
        reachable = {0}
        for component in pats:
            if not reachable:
                return False
            if component == '**':
                reachable = set(range(min(reachable), len(parts) + 1))
            else:
                reachable = {i + 1 for i in reachable
                             if i < len(parts) and fnmatch.fnmatchcase(parts[i], component)}
        return bool(reachable)

    kinds = {kind for kind, pattern in rules if matches(pattern)}
    if 'exclude' in kinds: return 'exclude'
    name = parts[-1].lower()
    if ('protect' in kinds or name == '.env' or name.startswith('.env.') or
            name.endswith(('.pem', '.key', '.p12', '.pfx')) or name.startswith('id_')): return 'protect'
    return 'transfer'


def sha(path):
    h = hashlib.sha256()
    flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0)
    with os.fdopen(os.open(path, flags), 'rb') as f:
        before = os.fstat(f.fileno())
        if not stat.S_ISREG(before.st_mode): error('source_changed', 'A file changed type during capture.')
        for chunk in iter(lambda: f.read(1024 * 1024), b''): h.update(chunk)
        after = os.fstat(f.fileno())
        if (before.st_ino, before.st_size, before.st_mtime_ns, before.st_ctime_ns) != (after.st_ino, after.st_size, after.st_mtime_ns, after.st_ctime_ns):
            error('source_changed', 'A file changed during capture; pause writers and retry.')
    return h.hexdigest()


def read_policy(root):
    path = root / '.relayignore'
    if not os.path.lexists(path):
        return None, []
    if not stat.S_ISREG(path.lstat().st_mode):
        error('invalid_policy', '.relayignore must be a regular file.')
    with os.fdopen(os.open(path, os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | os.O_NONBLOCK), 'rb') as stream:
        if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
            error('invalid_policy', '.relayignore must be a regular file.')
        raw = stream.read(65537)
    if len(raw) > 65536:
        error('invalid_policy', '.relayignore exceeds 64 KiB.')
    return hashlib.sha256(raw).hexdigest(), parse_relayignore(raw)


def excluded_path(path, rules):
    return relayignore_disposition(path, rules) == 'exclude' or any(
        excluded_directory(part) for part in path.split('/')[:-1])


def validate_history(root, head, rules, gitdir):
    # Walk every distinct reachable root tree. A path removed in a later
    # commit still goes into a bundle and must pass the same exclusion rules.
    if not head:
        return
    grafts = gitdir / 'info' / 'grafts'
    if grafts.exists():
        error('unsupported_git_state', 'Remove history grafts before transferring Git history.')
    trees = run_git(root, 'log', '--format=%T', head, '--').stdout.splitlines()
    if not trees:
        error('unsupported_git_state', 'Cannot verify reachable Git history.')
    for tree in dict.fromkeys(trees):
        listing = run_git(root, 'ls-tree', '-r', '-z', tree.decode()).stdout
        for record in filter(None, listing.split(b'\0')):
            header, path = record.split(b'\t', 1)
            if excluded_path(os.fsdecode(path), rules):
                error('excluded_tracked_file', 'An excluded path exists in reachable Git history.')
            if header.split()[1] == b'tree':
                error('unsupported_git_state', 'Cannot verify reachable Git history.')


def inspect(root, allow_parent_git=False):
    policy, rules = read_policy(root)
    git = run_git(root, 'rev-parse', '--show-toplevel', check=False)
    meta = {'mode': 'plain', 'head': None, 'branch': None}
    tracked = None
    if git.returncode == 0 and Path(os.fsdecode(git.stdout.rstrip(b'\n'))).resolve() != root:
        if not allow_parent_git or (root / '.git').exists() or (root / '.git').is_symlink():
            error('unsupported_git_state', 'Register the Git repository root, not a subdirectory.')
        git = None
    if git is not None and git.returncode == 0:
        head = run_git(root, 'rev-parse', '--verify', 'HEAD', check=False)
        branch = run_git(root, 'symbolic-ref', '-q', 'HEAD', check=False)
        meta = {'mode': 'git_committed' if head.returncode == 0 else 'git_unborn', 'head': head.stdout.decode().strip() if head.returncode == 0 else None, 'branch': branch.stdout.decode().strip() if branch.returncode == 0 else None}
        if not meta['head'] and not meta['branch']: error('unsupported_git_state', 'Cannot resolve unborn branch.')
        gitdir = Path(os.fsdecode(run_git(root, 'rev-parse', '--absolute-git-dir').stdout.rstrip(b'\n')))
        if any((gitdir / name).exists() for name in ('MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer')): error('unsupported_git_state', 'Finish the merge, rebase or cherry-pick first.')
        if run_git(root, 'rev-parse', '--is-shallow-repository').stdout.strip() == b'true': error('unsupported_git_state', 'Shallow repositories are not supported.')
        if run_git(root, 'config', '--get', 'core.sparseCheckout', check=False).stdout.strip().lower() == b'true': error('unsupported_git_state', 'Sparse checkout is not supported.')
        if run_git(root, 'ls-files', '-u', '-z').stdout: error('unsupported_git_state', 'Resolve unmerged index entries first.')
        if run_git(root, 'ls-files', '-v', '-z').stdout and any(x[:1] != b'H' for x in run_git(root, 'ls-files', '-v', '-z').stdout.split(b'\0') if x): error('unsupported_git_state', 'Special index flags are not supported.')
        entries = run_git(root, 'ls-files', '--stage', '-z').stdout.split(b'\0')
        flags = re.findall(rb'\tflags: ([0-9a-fA-F]+)\n', run_git(root, 'ls-files', '--debug', '-z').stdout)
        if len(flags) != sum(bool(entry) for entry in entries) or any(int(flag, 16) & 0x20000000 for flag in flags):
            error('unsupported_git_state', 'Intent-to-add or unsupported index flags are not supported.')
        tracked = set()
        index = []
        for entry in entries:
            if not entry: continue
            header, path = entry.split(b'\t', 1)
            mode, oid, stage = header.split(b' ')
            if mode not in (b'100644', b'100755') or stage != b'0': error('unsupported_git_state', 'Submodules, symlink index entries and conflicts are not supported.')
            name = os.fsdecode(path)
            if excluded_path(name, rules): error('excluded_tracked_file', 'An excluded path is present in the Git index.')
            tracked.add(name)
            index.append({'path': name, 'mode': mode.decode(), 'oid': oid.decode()})
        meta['index'] = index
        meta['object_format'] = run_git(root, 'rev-parse', '--show-object-format').stdout.decode().strip()
        if run_git(root, 'config', '--get-regexp', r'^(extensions\.partialclone|remote\..*\.promisor)$', check=False).returncode == 0: error('unsupported_git_state', 'Partial repositories are not supported.')
        if (root / '.gitattributes').exists(): error('unsupported_git_state', 'Repositories with attributes require filter and LFS validation, which is not supported yet.')
    elif (root / '.git').exists() or (root / '.git').is_symlink(): error('unsupported_git_state', 'Git metadata could not be inspected.')
    if policy is not None:
        meta['policy_digest'] = policy
    if meta['head']:
        head_paths = run_git(root, 'ls-tree', '-r', '--name-only', '-z', meta['head']).stdout
        if any(excluded_path(os.fsdecode(path), rules) for path in filter(None, head_paths.split(b'\0'))):
            error('excluded_tracked_file', 'An excluded path is present at HEAD.')
    entries = []
    exclusions = []
    for current, dirs, files in os.walk(root, followlinks=False, onerror=lambda e: error('permission_denied', 'Cannot read workspace.')):
        dirs.sort(); files.sort()
        for name in list(dirs):
            p = Path(current) / name
            rel = p.relative_to(root).as_posix()
            if excluded_directory(name) or excluded_path(rel, rules):
                dirs.remove(name); exclusions.append(rel); continue
            if p.is_symlink(): error('unsupported_file', 'Symlinks are not supported by this importer.')
            if (p / '.git').exists() or (p / '.git').is_symlink(): error('unsupported_git_state', 'Nested repositories are not supported.')
            entries.append({'path': rel, 'type': 'directory'})
        for name in files:
            p = Path(current) / name
            rel = p.relative_to(root).as_posix()
            if rel == '.git' or excluded_path(rel, rules): exclusions.append(rel); continue
            if tracked is not None and name == '.gitattributes': error('unsupported_git_state', 'Repositories with Git attributes require filter and LFS validation, which is not supported yet.')
            st = p.lstat()
            if not stat.S_ISREG(st.st_mode): error('unsupported_file', 'Symlinks and special files are not supported by this importer.')
            entries.append({'path': rel, 'type': 'file', 'size': st.st_size, 'mode': stat.S_IMODE(st.st_mode) & 0o777, 'sha256': sha(p)})
            PROGRESS.advance(1, st.st_size)
    entries.sort(key=lambda e: e['path'])
    if next((entry.get('sha256') for entry in entries if entry['path'] == '.relayignore'), None) != policy:
        error('source_changed', 'Transfer policy changed during inventory.')
    return meta, entries, sorted(exclusions)


_content_scratch = None


def content_store():
    global _content_scratch
    if _content_scratch is None:
        _content_scratch = tempfile.TemporaryDirectory(prefix='relay-content-')
        atexit.register(_content_scratch.cleanup)
    return Path(_content_scratch.name)


def content_id(key):
    return 'content-' + hashlib.sha256(key.encode('ascii')).hexdigest()


def store_content(key, source):
    return artifacts.ArtifactStore().seal(content_id(key), source, witness=key)


def load_content(key, target):
    store = artifacts.ArtifactStore()
    with store.locked(shared=True):
        archive, _ = store._get(content_id(key), None)
        with tempfile.TemporaryDirectory(dir=target.parent) as scratch:
            path = artifacts.decrypt_archive(archive, store, Path(scratch))
            os.replace(path, target)


def retain_git_snapshot(root, snapshot, payload=None):
    """Keep encrypted baseline versions addressed by their content."""
    store = artifacts.ArtifactStore()
    wanted = [('file-' + item['sha256'], item['path']) for item in snapshot['entries'] if item['type'] == 'file']
    wanted += [('blob-' + item['oid'], None) for item in snapshot['git']['index']]
    for key, relative in wanted:
        try:
            store.get(content_id(key))
            continue
        except artifacts.ArtifactError as exc:
            if not str(exc).startswith(('artifact_missing:', 'artifact_expired:')):
                raise
        with tempfile.NamedTemporaryFile(dir=content_store()) as out:
            if relative is not None:
                path = (payload / 'files' if payload else root) / relative
                with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW), 'rb') as stream:
                    shutil.copyfileobj(stream, out)
            elif payload:
                with (payload / 'blobs' / key[5:]).open('rb') as stream:
                    shutil.copyfileobj(stream, out)
            else:
                run_git(root, 'cat-file', 'blob', key[5:], output=out)
            out.flush()
            if relative is not None and sha(Path(out.name)) != key[5:]:
                error('source_changed', 'File changed while storing the checkpoint.')
            if relative is None:
                out.seek(0)
                if run_git(root, 'hash-object', '--stdin', stdin=out).stdout.decode().strip() != key[5:]:
                    error('source_changed', 'Git blob changed while storing the checkpoint.')
            store_content(key, Path(out.name))


def make_history_bundle(root, meta, target, policy_root=None):
    policy, rules = read_policy(policy_root or root)
    if policy != meta.get('policy_digest'):
        error('source_changed', 'Transfer policy changed before building the Git bundle.')
    gitdir = Path(os.fsdecode(run_git(root, 'rev-parse', '--absolute-git-dir').stdout.rstrip(b'\n')))
    validate_history(root, meta['head'], rules, gitdir)
    scratch = Path(tempfile.mkdtemp(prefix='bundle-', dir=target))
    try:
        clean = {k: v for k, v in os.environ.items() if not k.startswith('GIT_')}
        clean.update(GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL='/dev/null', GIT_TERMINAL_PROMPT='0')
        subprocess.run(['git', 'init', '--bare', '--quiet', '--object-format=' + meta['object_format'], str(scratch)], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=clean)
        run_git(scratch, '-c', 'core.hooksPath=/dev/null', 'fetch', '--quiet', '--no-tags', '--', str(root), meta['head'])
        run_git(scratch, 'update-ref', 'refs/relay/export', meta['head'])
        run_git(scratch, 'bundle', 'create', str(scratch / 'history.bundle'), 'refs/relay/export')
        os.replace(scratch / 'history.bundle', target / 'history.bundle')
    finally:
        shutil.rmtree(scratch)


def _capture_roots(root):
    roots = [root]
    git = run_git(root, 'rev-parse', '--path-format=absolute', '--show-toplevel',
                  '--absolute-git-dir', '--git-common-dir', check=False)
    if git.returncode == 0:
        top, git_directory, common_directory = (Path(os.fsdecode(line)).resolve() for line in git.stdout.splitlines())
        if top != root:
            error('unsupported_git_state', 'Register the Git repository root, not a subdirectory.')
        if (common_directory / 'objects/info/alternates').exists():
            error('writer_unverified', 'Cannot fence Git object stores outside this workspace.')
        for directory in (common_directory, git_directory):
            if not any(directory == watched or watched in directory.parents for watched in roots):
                roots.append(directory)
    return roots


def capture(root, workspace_id, include_history=True, against=None, recipient=None):
    roots = _capture_roots(root)
    with WriterFence(*roots) as fence:
        if _capture_roots(root) != roots:
            error('writer_unverified', 'The Git storage changed while establishing the writer fence.')
        return _capture_fenced(root, workspace_id, include_history, against, fence, recipient)


def _capture_fenced(root, workspace_id, include_history, against, fence, recipient):
    export_root = Path.home() / '.relay-v0' / 'exports'
    export_root.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(export_root, 0o700)
    lock = open(export_root / (workspace_id + '.lock'), 'a')
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        lock.close()
        error('source_busy', 'Another capture is already in progress for this workspace.')
    PROGRESS.phase('scan')
    before = inspect(root)
    transfer = uuid.uuid4().hex
    PROGRESS.transfer(transfer)
    metadata = export_root / transfer
    target = Path(tempfile.mkdtemp(prefix='.capture-', dir=export_root))
    try:
        previous = {item['path']: item for item in against['entries']} if against else {}
        known = {item['oid'] for item in against['git']['index']} if against else set()
        files = target / 'files'; files.mkdir()
        changed = [entry for entry in before[1] if previous.get(entry['path']) != entry]
        PROGRESS.phase('capture', total=sum(entry['type'] == 'file' for entry in changed),
                       total_bytes=sum(entry.get('size', 0) for entry in changed))
        for entry in before[1]:
            if previous.get(entry['path']) == entry:
                continue
            dest = files / entry['path']
            if entry['type'] == 'directory': dest.mkdir(parents=True, exist_ok=True)
            else:
                dest.parent.mkdir(parents=True, exist_ok=True)
                src = root / entry['path']
                with os.fdopen(os.open(src, os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0)), 'rb') as source, open(dest, 'xb') as out: shutil.copyfileobj(source, out)
                os.chmod(dest, entry['mode'])
                if sha(dest) != entry['sha256']: error('source_changed', 'Workspace changed during capture; pause writers and retry.')
                PROGRESS.advance(1, entry['size'])
        meta = before[0]
        if meta['mode'].startswith('git_'):
            PROGRESS.phase('stage', total=len(meta['index']))
            blobs = target / 'blobs'; blobs.mkdir()
            for item in meta['index']:
                if item['oid'] in known:
                    continue
                blob = blobs / item['oid']
                if not blob.exists():
                    with blob.open('xb') as output:
                        run_git(root, 'cat-file', 'blob', item['oid'], output=output)
                    with blob.open('rb') as saved:
                        if saved.read(43).startswith(b'version https://git-lfs.github.com/spec/v1\n'):
                            error('unsupported_git_state', 'Git LFS content is not supported.')
                PROGRESS.advance()
            if include_history and meta['head']:
                make_history_bundle(root, meta, target)
        PROGRESS.phase('verify', total=sum(entry['type'] == 'file' for entry in before[1]))
        if inspect(root) != before: error('source_changed', 'Workspace changed during capture; pause writers and retry.')
        payload = []
        for path in sorted(target.rglob('*')):
            if path.is_file(): payload.append({'path': path.relative_to(target).as_posix(), 'size': path.stat().st_size, 'sha256': sha(path)})
        manifest = {'schema_version': 1, 'transfer_id': transfer, 'workspace_id': workspace_id, 'source_path': str(root), 'name': root.name, 'created_at': int(time.time()), 'git': meta, 'entries': before[1], 'exclusions': before[2], 'payload': payload, 'consistency': 'independent writers must be paused during capture'}
        if against is not None:
            manifest['delta_from'] = against['transfer_id']
        fence.check()
        raw = json.dumps(manifest, ensure_ascii=True, sort_keys=True, separators=(',', ':'))
        (target / 'manifest.json').write_text(raw)
        PROGRESS.phase('stage', total_bytes=sum(item['size'] for item in payload))  # encrypting the snapshot
        artifacts.ArtifactStore().seal('export-' + transfer, target, workspace=workspace_id,
                                       recipient=recipient, witness=hashlib.sha256(raw.encode()).hexdigest())
        fence.check()
        metadata.mkdir(mode=0o700)
        (metadata / 'manifest.json').write_text(raw)
        return manifest, str(metadata)
    finally:
        shutil.rmtree(target, ignore_errors=True)
        lock.close()


def checkpoint(root, workspace_id, request):
    """Private per-destination checkpoint with idempotent prepare/commit."""
    endpoint = request.get('endpoint', '')
    if not re.fullmatch(r'[0-9a-f]{64}', endpoint): error('invalid_request', 'Invalid endpoint identity.')
    folder = Path.home() / '.relay-v0' / 'checkpoints' / workspace_id
    folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(folder.parent.parent, 0o700)
    os.chmod(folder.parent, 0o700)
    os.chmod(folder, 0o700)
    file = folder / (endpoint + '.json')
    with open(folder / (endpoint + '.lock'), 'a') as lock:
        os.chmod(lock.name, 0o600)
        fcntl.flock(lock, fcntl.LOCK_EX)
        previous = json.loads(file.read_text()) if file.exists() else None
        current = dict(previous) if previous is not None else {'checkpoint': None, 'pending': None}
        fence = _checkpoint_fences.get(workspace_id)
        action = request.get('action')
        proposed = request.get('checkpoint')
        if action in ('begin_import', 'begin_pull', 'init', 'prepare'):
            if not isinstance(proposed, dict) or proposed.get('workspace_id') != workspace_id or proposed.get('endpoint') != endpoint or proposed.get('source_path') != str(root): error('invalid_request', 'Checkpoint identity mismatch.')
            transfer = proposed.get('transfer_id', '')
            if not re.fullmatch(r'[0-9a-f]{32}', transfer): error('invalid_request', 'Invalid transfer ID.')
            saved = json.loads((Path.home() / '.relay-v0' / 'exports' / transfer / 'manifest.json').read_text())
            if saved['workspace_id'] != workspace_id or saved['source_path'] != str(root) or saved['entries'] != proposed.get('entries') or saved['git'] != proposed.get('git'): error('checkpoint_mismatch', 'Checkpoint does not match the captured export.')
        if action in ('begin_import', 'begin_pull'):
            if current == {'checkpoint': proposed, 'pending': None}:
                return current
            if action == 'begin_import':
                valid_base = current == {'checkpoint': None, 'pending': None} and proposed.get('generation') == 0 and proposed.get('parent_id') is None
            else:
                base = current['checkpoint']
                valid_base = base and proposed.get('parent_id') == base['transfer_id'] and proposed.get('generation') == base['generation'] + 1 and current['pending'] in (None, proposed)
            if not valid_base:
                if action == 'begin_import' and current != {'checkpoint': None, 'pending': None}:
                    # The usual cause: the destination was imported before (its local copy may
                    # since have been deleted). The code stays checkpoint_mismatch for older CLIs.
                    error('checkpoint_mismatch', 'Handoff checkpoint differs: this destination already has a checkpoint '
                          'for this workspace from an earlier import, and an initial import cannot replace it.',
                          'endpoint_checkpoint_exists',
                          {'checkpoint_generation': (current['checkpoint'] or {}).get('generation'),
                           'pending': current['pending'] is not None})
                error('checkpoint_mismatch', 'Handoff checkpoint differs.')
            meta, entries, _ = inspect(root)
            if meta != proposed['git'] or entries != proposed['entries']:
                error('source_changed', 'Workspace changed after capture. Inspect or start a fresh transfer.')
            return current
        if action == 'abort_import':
            # Refuse only when this transfer reached the checkpoint (then resume). A
            # checkpoint left by an earlier import into the same destination is not
            # this transfer's: aborting leaves it exactly as it is.
            transfer = request.get('transfer_id')
            ours = not isinstance(transfer, str) or not re.fullmatch(r'[0-9a-f]{32}', transfer) or any(
                item and item.get('transfer_id') == transfer for item in (current['checkpoint'], current['pending']))
            if current != {'checkpoint': None, 'pending': None} and ours:
                error('recovery_required', 'An initial checkpoint exists. Resume instead of aborting.')
            return current
        if action == 'init':
            if current['checkpoint'] is None and current['pending'] is None:
                if proposed.get('generation') != 0 or proposed.get('parent_id') is not None: error('checkpoint_mismatch', 'Invalid initial generation.')
                current['checkpoint'] = proposed
            elif current['checkpoint'] != proposed: error('checkpoint_mismatch', 'Remote checkpoint differs; inspect recovery state.')
        elif action == 'prepare':
            base = current['checkpoint']
            if not base or proposed.get('parent_id') != base['transfer_id'] or proposed.get('generation') != base['generation'] + 1: error('checkpoint_mismatch', 'Remote base checkpoint differs.')
            if current['pending'] not in (None, proposed): error('source_busy', 'A different transfer is pending for this destination.')
            current['pending'] = proposed
        elif action == 'commit':
            if current['checkpoint'] and current['checkpoint']['transfer_id'] == request.get('transfer_id') and current['pending'] is None:
                if fence:
                    fence.check()
                return current
            if not current['pending'] or current['pending']['transfer_id'] != request.get('transfer_id'): error('checkpoint_mismatch', 'No matching prepared checkpoint.')
            current['checkpoint'] = current['pending']; current['pending'] = None
        elif action == 'abort':
            if current['pending'] and current['pending']['transfer_id'] != request.get('transfer_id'): error('checkpoint_mismatch', 'A different transfer is pending.')
            current['pending'] = None
        elif action != 'get': error('invalid_request', 'Unknown checkpoint action.')
        if action != 'get':
            fd, temp = tempfile.mkstemp(prefix='.checkpoint-', dir=folder)
            try:
                with os.fdopen(fd, 'w') as stream:
                    json.dump(current, stream, sort_keys=True); stream.flush(); os.fsync(stream.fileno())
                if fence:
                    fence.check()
                os.replace(temp, file)
                _batch_sync_dir(folder)
                if fence:
                    try:
                        fence.check()
                    except RuntimeError:
                        # Checkpoint readers take this same lock. Restore the prior
                        # state if activity arrived during replacement or fsync.
                        if previous is None:
                            file.unlink()
                            _batch_sync_dir(folder)
                        else:
                            _push_write_json(file, previous)
                        raise
            finally:
                if os.path.exists(temp): os.unlink(temp)
        return current


def export_manifest(root, workspace_id, request):
    transfer = request.get('transfer_id', '')
    if not re.fullmatch(r'[0-9a-f]{32}', transfer): error('invalid_request', 'Invalid transfer ID.')
    path = Path.home() / '.relay-v0' / 'exports' / transfer / 'manifest.json'
    raw = path.read_bytes()
    manifest = json.loads(raw)
    if manifest['workspace_id'] != workspace_id or manifest['source_path'] != str(root): error('checkpoint_mismatch', 'Original export identity differs.')
    result = {'manifest': manifest, 'sha256': hashlib.sha256(raw).hexdigest(), 'export_path': str(path.parent)}
    store = artifacts.ArtifactStore()
    if not (path.parent / 'files').is_dir():
        result['archive_path'] = str(store.get('export-' + transfer, workspace_id))
    elif time.time() - manifest['created_at'] >= store.ttl:
        with guard_database() as connection:
            pending = connection is not None and connection.execute(
                "SELECT 1 FROM handoff_guards WHERE transfer_id=? AND state='ACTIVE'", (transfer,)).fetchone()
        if not pending:
            error('artifact_expired', 'The legacy export expired. Start a fresh capture.')
    return result


# Descriptors the helper may need beside the fence itself while it is held:
# Git and age pipes, SQLite, locks, temporary files and directory scans.
FENCE_FD_HEADROOM = 512


def fence_entries(top, on_error=None):
    """The writer fence's traversal, shared with the read-only budget count.

    Yields (kind, path, lstat) in pre-order: 'directory' before its children
    are listed (the fence watches it first, so later namespace changes are
    seen), 'leave' after them, then 'file', 'symlink' or 'special'. A top that
    is not a directory yields 'not_directory'. Children are listed with
    os.listdir, so no directory descriptor stays open while descending.
    Excluded directories (node_modules, .git, ...) are deliberately included:
    see docs/writer-fence.md for why pruning them is unsound.
    With on_error, an OSError is reported and that entry skipped (counting);
    without it the error propagates (fencing).
    """
    try:
        found = top.lstat()
    except OSError as exc:
        if on_error is None:
            raise
        on_error(exc)
        return
    if not stat.S_ISDIR(found.st_mode):
        yield 'not_directory', top, found
        return
    yield from _fence_directory(top, found, on_error)


def _fence_directory(path, found, on_error):
    yield 'directory', path, found
    try:
        names = os.listdir(path)
    except OSError as exc:
        if on_error is None:
            raise
        on_error(exc)
        names = []
    for name in names:
        child = path / name
        try:
            info = child.lstat()
        except OSError as exc:
            if on_error is None:
                raise
            on_error(exc)
            continue
        if stat.S_ISDIR(info.st_mode):
            yield from _fence_directory(child, info, on_error)
        elif stat.S_ISREG(info.st_mode):
            yield 'file', child, info
        elif stat.S_ISLNK(info.st_mode):
            yield 'symlink', child, info
        else:
            yield 'special', child, info
    yield 'leave', path, found


def _read_int(path):
    try:
        return int(Path(path).read_text().split()[0])
    except (OSError, ValueError, IndexError):
        return None


def _open_descriptors():
    try:
        return max(len(os.listdir('/proc/self/fd')) - 1, 0)
    except OSError:
        return 16


def _limit(value):
    import resource
    return None if value == resource.RLIM_INFINITY else int(value)


def fence_budget(roots, limit=None, seconds=None):
    """Count what the writer fence would pin, without leases, locks or writes.

    Returns safe numbers only: distinct regular-file inodes (one descriptor
    each), directories (one inotify watch each), this process's RLIMIT_NOFILE,
    descriptors already open, the required budget with headroom, inotify
    limits, and the top-level directories holding the most files. limit and
    seconds bound the traversal for preflight; the result is then 'truncated'.
    """
    import resource
    started = time.monotonic()
    inodes, heavy = set(), {}
    counts = {'directories': 0, 'symlinks': 0, 'special_files': 0, 'unreadable': 0, 'entries': 0}
    truncated = False

    def skip(_exc):
        counts['unreadable'] += 1

    for index, root in enumerate(roots):
        root = Path(root)
        # Paths from fence_entries are root / name / ..., so the first component is
        # a string slice. Path.relative_to per file was most of this function's time
        # (about 2 s of 2.6 s for 24,000 files; M1.2 benchmark B1).
        prefix = len(str(root).rstrip('/')) + 1
        for kind, path, found in fence_entries(root, skip):
            if kind == 'leave':
                continue
            counts['entries'] += 1
            if kind == 'directory':
                counts['directories'] += 1
            elif kind == 'file':
                identity = found.st_dev, found.st_ino
                if identity not in inodes:
                    inodes.add(identity)
                    if index:
                        bucket = '(other fenced root)'
                    else:
                        top, nested, _ = str(path)[prefix:].partition('/')
                        bucket = top if nested else '(top-level files)'
                    heavy[bucket] = heavy.get(bucket, 0) + 1
            elif kind == 'symlink':
                counts['symlinks'] += 1
            elif kind == 'special':
                counts['special_files'] += 1
            if (limit and counts['entries'] >= limit) or (seconds and time.monotonic() - started > seconds):
                truncated = True
                break
        if truncated:
            break
    soft, hard = resource.getrlimit(resource.RLIMIT_NOFILE)
    soft, hard = _limit(soft), _limit(hard)
    opened = _open_descriptors()
    required = len(inodes) + opened + FENCE_FD_HEADROOM
    watches = _read_int('/proc/sys/fs/inotify/max_user_watches')
    if soft is None or required <= soft:
        verdict = 'ok'
    elif hard is None or required <= hard:
        verdict = 'raise'
    else:
        verdict = 'insufficient'
    return {
        'files': len(inodes), **counts, 'truncated': truncated,
        'soft_limit': soft, 'hard_limit': hard, 'open_descriptors': opened,
        'headroom': FENCE_FD_HEADROOM, 'required_descriptors': required, 'verdict': verdict,
        'max_user_watches': watches, 'max_user_instances': _read_int('/proc/sys/fs/inotify/max_user_instances'),
        'watch_verdict': 'insufficient' if watches is not None and counts['directories'] > watches else 'ok',
        'heaviest': [{'path': name, 'files': count} for name, count in
                     sorted(heavy.items(), key=lambda item: (-item[1], item[0]))[:3]],
        'elapsed': round(time.monotonic() - started, 2),
    }


def _n(value):
    return 'unlimited' if value is None else '{:,}'.format(value)


def _heaviest(budget):
    items = [f"{item['path']} ({item['files']:,} file{'' if item['files'] == 1 else 's'})" for item in budget.get('heaviest', [])]
    return (' Largest directories: ' + ', '.join(items) + '.') if items else ''


def _budget_details(budget, **extra):
    keys = ('files', 'directories', 'soft_limit', 'hard_limit', 'open_descriptors', 'headroom',
            'required_descriptors', 'max_user_watches', 'max_user_instances', 'heaviest')
    details = {key: budget[key] for key in keys if budget and key in budget}
    details.update(extra)
    return details


def ensure_fence_budget(budget):
    """Fail fast before any lease, or raise this process's own soft limit.

    Raising the soft RLIMIT_NOFILE up to the hard limit is an ordinary,
    process-scoped operation: it needs no privilege, changes no shell startup
    file and ends with the helper process. The hard limit is never touched.
    """
    import resource
    if budget['watch_verdict'] == 'insufficient':
        error('writer_unverified', (
            f"Cannot fence the workspace: it has {_n(budget['directories'])} directories and the fence needs one inotify watch "
            f"for each, but fs.inotify.max_user_watches is {_n(budget['max_user_watches'])} for all of this account's processes. "
            "Next step: ask the VM operator to raise it (for example `sudo sysctl fs.inotify.max_user_watches=524288`, "
            "persisted in /etc/sysctl.d/), or stop other file watchers, then retry."), 'inotify_watch_limit', _budget_details(budget))
    if budget['verdict'] == 'insufficient':
        error('writer_unverified', (
            f"Cannot fence the workspace: it has {_n(budget['files'])} files to pin (one descriptor each), but this VM allows "
            f"the helper at most {_n(budget['hard_limit'])} open files (hard nofile limit; soft {_n(budget['soft_limit'])}). "
            f"The fence needs about {_n(budget['required_descriptors'])} ({_n(budget['open_descriptors'])} already open plus "
            f"{_n(budget['headroom'])} headroom). No lease was taken." + _heaviest(budget) +
            f" Next step: ask the VM operator to raise the hard nofile limit for this account to at least "
            f"{_n(budget['required_descriptors'])} (for example in /etc/security/limits.d/ or LimitNOFILE= for a service). "
            "Shell startup files need no change: the helper raises its own soft limit up to the hard limit."),
            'fd_limit', _budget_details(budget))
    if budget['verdict'] == 'raise':
        _, hard = resource.getrlimit(resource.RLIMIT_NOFILE)
        target = budget['required_descriptors'] if budget['hard_limit'] is None else min(budget['hard_limit'], budget['required_descriptors'])
        try:
            resource.setrlimit(resource.RLIMIT_NOFILE, (target, hard))
        except (ValueError, OSError):
            error('writer_unverified', (
                f"Cannot raise the helper's soft open-file limit from {_n(budget['soft_limit'])} to {_n(target)} for "
                f"{_n(budget['files'])} files (hard limit {_n(budget['hard_limit'])}). No lease was taken. Next step: ask the VM "
                "operator to check the account's nofile limits and fs.nr_open."), 'fd_limit', _budget_details(budget))
        budget['raised_soft_limit'] = target


def fence_failure(exc, step, budget, held=0):
    """Turn an OSError raised while fencing into a typed, actionable error.

    The top-level code stays 'writer_unverified' (or 'source_busy') so older
    CLIs keep classifying it; 'reason' tells the cause apart.
    """
    import resource
    number = exc.errno
    budget = budget or {}

    def value(key):
        return _n(budget[key]) if key in budget else 'unknown'

    progress = f" Pinned {held:,} of {value('files')} files."
    details = _budget_details(budget, step=step, errno=errno.errorcode.get(number, str(number)), pinned=held)
    if number in (errno.EAGAIN, errno.EBUSY):
        error('source_busy', 'An external writer still has a workspace file open. Stop it and retry.')
    soft_now = _limit(resource.getrlimit(resource.RLIMIT_NOFILE)[0])
    # inotify_init1 runs before any file is pinned, so EMFILE there with
    # descriptors to spare means the per-user instance limit, not ours.
    if number == errno.EMFILE and step == 'monitor' and (soft_now is None or _open_descriptors() + 1 < soft_now):
        error('writer_unverified', (
            f"The per-user inotify instance limit (fs.inotify.max_user_instances = {value('max_user_instances')}) "
            "is used up by other processes such as editors, language servers and dev-server watchers. Next step: close some of "
            "them, or ask the VM operator to raise fs.inotify.max_user_instances, then retry."), 'inotify_instance_limit', details)
    if number == errno.EMFILE:
        error('writer_unverified', (
            f"Ran out of file descriptors while fencing the workspace (soft limit {_n(soft_now)}, hard "
            f"{value('hard_limit')}, estimated need {value('required_descriptors')})." + progress + _heaviest(budget) +
            " Next step: the workspace probably grew while fencing; pause installs and builds, run `relay preflight --workspace ID` "
            "to see the counts, and retry."), 'fd_limit', details)
    if number == errno.ENFILE:
        error('writer_unverified', (
            "The VM's system-wide open-file table is full (fs.file-max)." + progress +
            " Next step: stop other workloads on the VM or ask the operator to raise fs.file-max, then retry."),
            'system_fd_limit', details)
    if number == errno.ENOSPC and step == 'watch':
        error('writer_unverified', (
            f"The fence needs one inotify watch per directory ({value('directories')} directories) but "
            f"fs.inotify.max_user_watches ({value('max_user_watches')}) is used up, including by other processes "
            "of this account. Next step: stop other file watchers or ask the VM operator to raise fs.inotify.max_user_watches, "
            "then retry."), 'inotify_watch_limit', details)
    if number in (errno.EACCES, errno.EPERM) and step == 'lease':
        error('writer_unverified', (
            "Linux only lets a file's owner take the read lease the fence needs, and a workspace file is owned by another user "
            "(often root or a container user)." + progress +
            " Next step: on the VM, list them with `find WORKSPACE ! -user \"$(id -un)\"` and give them to the Relay account "
            "(chown), then retry."), 'lease_not_owner', details)
    if number in (errno.EACCES, errno.EPERM):
        error('writer_unverified', (
            f"Permission denied while fencing the workspace ({step})." + progress +
            " Next step: make every file and directory in the workspace readable by the Relay account on the VM, then retry."),
            'permission_denied', details)
    if step == 'lease' and number in (errno.EINVAL, errno.ENOTSUP, errno.EOPNOTSUPP, errno.ENOSYS, errno.ENOLCK):
        error('writer_unverified', (
            "This filesystem does not support file leases (for example NFS, some FUSE or overlay mounts), or leases are "
            "disabled (fs.leases-enable = 0). Next step: keep workspaces on a local ext4, xfs or btrfs filesystem, or ask "
            "the operator to enable leases."), 'lease_unsupported', details)
    if step == 'watch' and number in (errno.EINVAL, errno.ENOTSUP, errno.EOPNOTSUPP, errno.ENOSYS):
        error('writer_unverified', (
            "This filesystem does not support inotify directory watches. Next step: keep workspaces on a local ext4, xfs or "
            "btrfs filesystem."), 'filesystem_unsupported', details)
    if number in (errno.ENOENT, errno.ENOTDIR, errno.ELOOP, errno.ESTALE):
        error('writer_unverified', (
            "A path disappeared or changed type while establishing the writer fence." + progress +
            " Next step: pause writers (builds, package installs, dev servers) and retry."), 'changed', details)
    error('writer_unverified', (
        f"Could not fence the workspace ({errno.errorcode.get(number, number)} during {step})." + progress +
        " Next step: run `relay preflight --workspace ID` and check filesystem support and permissions."), 'unknown', details)


class WriterFence:
    """Linux inode leases plus namespace monitoring for a short verification window."""

    # inotify events that indicate a content or namespace change.
    _MOVE_SELF = 0x800
    _DIRECTORY = 0x40000000
    _WATCH = 0x2 | 0x4 | 0x8 | 0x40 | 0x80 | 0x100 | 0x200 | 0x400 | _MOVE_SELF
    _EVENT = struct.Struct('iIII')

    def __init__(self, *roots):
        self.roots = roots
        self.fds = {}
        self.watches = set()
        self.root_watches = set()
        self.expected_roots = {}

    def __enter__(self):
        import ctypes
        self.notify = None
        self.mask = None
        self.budget = None
        if not sys.platform.startswith('linux') or not hasattr(fcntl, 'F_SETLEASE'):
            error('writer_unverified', 'This VM cannot verify writer quiescence; use a supported Linux filesystem.',
                  'lease_unsupported')
        try:
            # Count with the same traversal the fence uses, then size this
            # process's own descriptor budget before taking any lease.
            self.budget = fence_budget(self.roots)
            ensure_fence_budget(self.budget)
            resumed = PROGRESS.state.get('phase')
            PROGRESS.phase('fence', total=self.budget['files'])
            self.mask = signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGIO})
            libc = ctypes.CDLL(None, use_errno=True)
            self.watch = libc.inotify_add_watch
            self.watch.argtypes = (ctypes.c_int, ctypes.c_char_p, ctypes.c_uint32)
            self.notify = libc.inotify_init1(os.O_CLOEXEC | os.O_NONBLOCK)
            if self.notify < 0:
                self.notify = None
                fence_failure(OSError(ctypes.get_errno(), 'inotify_init1'), 'monitor', self.budget)
            for root in self.roots:
                self._pin(root, root=True)
            self.check()
            if resumed not in (None, 'start', 'fence'):
                PROGRESS.phase(resumed)
            return self
        except BaseException:
            self.__exit__()
            raise

    def _pin(self, top, *, root=False):
        import ctypes
        step = 'scan'
        try:
            for kind, path, found in fence_entries(top):
                if kind == 'directory':
                    step = 'watch'
                    # IN_ONLYDIR and IN_DONT_FOLLOW reject a replaced entry.
                    watch = self.watch(self.notify, os.fsencode(path), self._WATCH | 0x01000000 | 0x02000000)
                    if watch < 0:
                        raise OSError(ctypes.get_errno(), 'inotify_add_watch')
                    if watch in self.watches:
                        error('writer_unverified', 'A repeated directory identity cannot be fenced.', 'changed')
                    self.watches.add(watch)
                    if root and path == top:
                        self.root_watches.add(watch)
                        self.expected_roots[path] = tuple(map(str, (found.st_dev, found.st_ino)))
                elif kind == 'leave':
                    step = 'scan'
                    if tuple(map(int, directory_identity(path))) != (found.st_dev, found.st_ino):
                        error('writer_unverified', 'A directory changed while establishing the writer fence.', 'changed')
                elif kind == 'not_directory':
                    error('writer_unverified', 'A workspace root is no longer a directory.', 'changed')
                elif kind == 'file':
                    step = 'open'
                    fd = os.open(path, os.O_RDONLY | os.O_CLOEXEC | os.O_NOFOLLOW | os.O_NONBLOCK)
                    try:
                        opened = os.fstat(fd)
                        identity = found.st_dev, found.st_ino
                        if identity != (opened.st_dev, opened.st_ino) or not stat.S_ISREG(opened.st_mode):
                            error('writer_unverified', 'A file changed while establishing the writer fence.', 'changed')
                        if identity not in self.fds:
                            step = 'lease'
                            fcntl.fcntl(fd, fcntl.F_SETOWN, os.getpid())
                            fcntl.fcntl(fd, fcntl.F_SETLEASE, fcntl.F_RDLCK)
                            self.fds[identity] = fd
                            fd = None
                    finally:
                        if fd is not None:
                            os.close(fd)
                    PROGRESS.advance()
                    step = 'scan'
                elif kind == 'special':
                    error('writer_unverified', 'A special file cannot be fenced. Stop its service and take an application backup.',
                          'special_file')
        except OSError as exc:
            fence_failure(exc, step, self.budget, held=len(self.fds))

    def check(self, *, exchanged=False):
        moved = set()
        try:
            # A break request makes the fence unusable immediately, even while
            # the kernel is still preventing the attempted write.
            if (signal.sigtimedwait({signal.SIGIO}, 0) is not None
                    or any(fcntl.fcntl(fd, fcntl.F_GETLEASE) != fcntl.F_RDLCK for fd in self.fds.values())):
                error('writer_conflict', 'External writer activity interrupted the handoff. Stop writers and inspect recovery.')
            while True:
                try:
                    data = os.read(self.notify, 65536)
                except BlockingIOError:
                    break
                if not data:
                    error('writer_unverified', 'The filesystem writer monitor stopped.')
                cursor = 0
                while cursor < len(data):
                    watch, mask, _, length = self._EVENT.unpack_from(data, cursor)
                    cursor += self._EVENT.size + length
                    if (exchanged and watch in self.root_watches and watch not in moved
                            and mask & ~self._DIRECTORY == self._MOVE_SELF):
                        moved.add(watch)
                        continue
                    error('writer_conflict', 'External workspace changes interrupted the handoff. Stop writers and inspect recovery.')
            if exchanged:
                if moved != self.root_watches:
                    error('writer_unverified', 'The monitor could not verify the directory exchange.')
                first, second = self.roots
                self.expected_roots[first], self.expected_roots[second] = self.expected_roots[second], self.expected_roots[first]
            for path, expected in self.expected_roots.items():
                if directory_identity(path) != expected:
                    error('writer_unverified', 'A fenced workspace directory identity changed.')
            if signal.sigtimedwait({signal.SIGIO}, 0) is not None:
                error('writer_conflict', 'External writer activity interrupted the handoff. Stop writers and inspect recovery.')
        except OSError:
            error('writer_unverified', 'Could not verify writer quiescence. Inspect the handoff before retrying.')

    def __exit__(self, *_):
        try:
            for fd in self.fds.values():
                os.close(fd)
            if self.notify is not None:
                os.close(self.notify)
        finally:
            if self.mask is not None:
                while signal.sigtimedwait({signal.SIGIO}, 0) is not None:
                    pass
                signal.pthread_sigmask(signal.SIG_SETMASK, self.mask)


_checkpoint_fences = {}


@contextmanager
def checkpoint_fence(workspace_id, fence):
    _checkpoint_fences[workspace_id] = fence
    try:
        yield
    finally:
        del _checkpoint_fences[workspace_id]


def _push_assert_idle(root):
    # Advisory check only. It cannot exclude a new external writer after scanning.
    if not shutil.which('lsof'): error('source_busy', 'Install lsof and pause workspace processes before pushing.')
    result = subprocess.run(['lsof', '-w', '+D', str(root)], stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=30)
    if result.returncode not in (0, 1) or result.stdout.strip() or result.stderr.strip():
        error('source_busy', 'Workspace is in use or open files cannot be verified; stop writers and retry.')


def push_one(root, workspace_id, request):
    """Publish exactly one existing regular file, retaining the old inode."""
    import base64
    import ctypes
    transfer = request.get('transfer_id', '')
    relative = request.get('path', '')
    endpoint = request.get('endpoint', '')
    if not re.fullmatch(r'[0-9a-f]{32}', transfer) or not re.fullmatch(r'[0-9a-f]{64}', endpoint): error('invalid_request', 'Invalid transfer identity.')
    if not isinstance(relative, str) or not relative or relative.startswith('/') or '\x00' in relative or any(x in ('', '.', '..') for x in relative.split('/')): error('invalid_request', 'Invalid file path.')
    if any(excluded_directory(x) for x in relative.split('/')): error('unsupported_file', 'Excluded directories cannot be targeted.')
    base = request['base']; proposed = request['proposed']
    if base.get('workspace_id') != workspace_id or base.get('endpoint') != endpoint or base.get('source_path') != str(root): error('checkpoint_mismatch', 'Base identity differs.')
    if proposed.get('workspace_id') != workspace_id or proposed.get('endpoint') != endpoint or proposed.get('source_path') != str(root) or proposed.get('transfer_id') != transfer or proposed.get('parent_id') != base.get('transfer_id') or proposed.get('generation') != base.get('generation', -1) + 1: error('checkpoint_mismatch', 'Proposed identity differs.')
    old = {x['path']: x for x in base['entries']}; new = {x['path']: x for x in proposed['entries']}
    if set(old) != set(new) or old.get(relative, {}).get('type') != 'file' or new.get(relative, {}).get('type') != 'file' or any(old[k] != new[k] for k in old if k != relative) or old[relative] == new[relative] or base['git'] != proposed['git'] or base['git']['mode'] != 'plain': error('unsupported_file', 'Only one existing plain-workspace file may change per transfer.')
    data = base64.b64decode(request.get('content', ''), validate=True)
    if len(data) > 10 * 1024 * 1024 or len(data) != new[relative]['size'] or hashlib.sha256(data).hexdigest() != new[relative]['sha256']: error('invalid_request', 'File content does not match the proposed manifest or exceeds 10 MiB.')
    target = root / relative
    directory = Path.home() / '.relay-v0' / 'pushes' / transfer
    directory.parent.mkdir(mode=0o700, parents=True, exist_ok=True); os.chmod(directory.parent, 0o700)
    lock_path = Path.home() / '.relay-v0' / 'exports' / (workspace_id + '.lock')
    lock_path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with lock_path.open('a') as lock:
        try: fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError: error('source_busy', 'Another workspace capture or push is running.')
        state_path = directory / 'journal.json'; candidate = directory / 'file'
        identity = {'workspace_id': workspace_id, 'path': relative, 'base': base, 'proposed': proposed}
        if state_path.exists():
            state = json.loads(state_path.read_text())
            if state['identity'] != identity: error('checkpoint_mismatch', 'Transfer identity changed.')
        else:
            current = checkpoint(root, workspace_id, {'action':'get', 'endpoint': endpoint})
            if current['checkpoint'] != base or current['pending'] is not None: error('checkpoint_mismatch', 'Remote base or pending transfer differs.')
            meta, entries, _ = inspect(root)
            if meta != base['git'] or entries != base['entries']: error('conflict', 'VM workspace differs from the shared baseline.')
            _push_assert_idle(root)
            directory.mkdir(mode=0o700, exist_ok=True)
            if candidate.exists():
                if candidate.is_symlink() or sha(candidate) != new[relative]['sha256']: error('recovery_required', 'Staged file differs.')
            else:
                with candidate.open('xb') as f:
                    f.write(data); f.flush(); os.fsync(f.fileno())
            os.chmod(candidate, new[relative]['mode'])
            state = {'identity': identity, 'phase': 'prepared'}
            _push_write_json(state_path, state)
        export = Path.home() / '.relay-v0' / 'exports' / transfer
        export.mkdir(mode=0o700, exist_ok=True)
        export_meta = {'workspace_id': workspace_id, 'source_path': str(root), 'entries': proposed['entries'], 'git': proposed['git']}
        if (export / 'manifest.json').exists():
            if json.loads((export / 'manifest.json').read_text()) != export_meta: error('checkpoint_mismatch', 'Transfer manifest differs.')
        else: _push_write_json(export / 'manifest.json', export_meta)
        current = checkpoint(root, workspace_id, {'action':'get', 'endpoint':endpoint})
        if current['checkpoint'] == base and current['pending'] is None:
            checkpoint(root, workspace_id, {'action':'prepare', 'endpoint':endpoint, 'checkpoint':proposed})
        elif not ((current['checkpoint'] == base and current['pending'] == proposed) or (current['checkpoint'] == proposed and current['pending'] is None)):
            error('checkpoint_mismatch', 'Remote checkpoint cannot be reconciled.')
        if state['phase'] == 'acknowledged' and state.get('recovery_artifact'):
            _verify_tree(root, proposed)
            retained = finish_recovery(state['recovery_artifact'], workspace_id, candidate)
            return {'status': 'SUCCESS', 'transfer_id': transfer, 'checkpoint': proposed, **retained}
        artifact_id = 'vm-' + transfer
        group = 'vm:' + str(root)
        if state['phase'] in ('prepared', 'publishing'):
            def matches(path, entry):
                try:
                    return not path.is_symlink() and path.is_file() and path.stat().st_size == entry['size'] and (path.stat().st_mode & 0o777) == entry['mode'] and sha(path) == entry['sha256']
                except OSError: return False
            if matches(target, old[relative]) and matches(candidate, new[relative]):
                meta, entries, _ = inspect(root)
                if meta != base['git'] or entries != base['entries']: error('conflict', 'VM workspace changed during preparation.')
                if any((root.joinpath(*relative.split('/')[:n])).is_symlink() for n in range(1, len(relative.split('/')) + 1)): error('unsupported_file', 'Symlink encountered.')
                _push_assert_idle(root)
                state['recovery_artifact'] = seal_recovery(artifact_id, target, workspace_id, group, old[relative]['sha256'])
                state['phase'] = 'publishing'; _push_write_json(state_path, state)
                libc = ctypes.CDLL(None, use_errno=True)
                fn = getattr(libc, 'renameat2', None)
                if fn is None: error('unsupported_file', 'Atomic exchange unavailable.')
                if fn(-100, os.fsencode(candidate), -100, os.fsencode(target), 2): raise OSError(ctypes.get_errno(), 'Atomic exchange failed.')
                for parent in (directory, target.parent):
                    fd = os.open(parent, os.O_RDONLY)
                    try: os.fsync(fd)
                    finally: os.close(fd)
            if not matches(target, new[relative]) or not matches(candidate, old[relative]): error('recovery_required', 'Both versions were retained but publication cannot be verified.')
            meta, entries, _ = inspect(root)
            if meta != proposed['git'] or entries != proposed['entries']: error('recovery_required', 'Workspace changed during publication; previous file retained.')
            state['phase'] = 'published'; _push_write_json(state_path, state)
        if state['phase'] in ('published', 'acknowledged'):
            with WriterFence(root, directory) as fence, checkpoint_fence(workspace_id, fence):
                meta, entries, _ = inspect(root)
                if meta != proposed['git'] or entries != proposed['entries'] or not _batch_matches(candidate, old[relative]):
                    error('recovery_required', 'Workspace or recovery copy changed after publication.')
                if not state.get('recovery_artifact'):
                    state['recovery_artifact'] = seal_recovery(artifact_id, candidate, workspace_id, group, old[relative]['sha256'])
                    _push_write_json(state_path, state)
                current = checkpoint(root, workspace_id, {'action':'commit', 'endpoint':endpoint, 'transfer_id':transfer})
            if current['checkpoint'] != proposed or current['pending'] is not None: error('recovery_required', 'Remote acknowledgment differs.')
            state['phase'] = 'acknowledged'; _push_write_json(state_path, state)
            retained = finish_recovery(state['recovery_artifact'], workspace_id, candidate)
            return {'status': 'SUCCESS', 'transfer_id': transfer, 'checkpoint': current['checkpoint'], **retained}
        error('recovery_required', 'Unknown transfer phase.')


def _push_write_json(path, data):
    fd, tmp = tempfile.mkstemp(prefix='.relay-push-', dir=path.parent)
    try:
        with os.fdopen(fd, 'w') as stream:
            json.dump(data, stream, sort_keys=True); stream.flush(); os.fsync(stream.fileno())
        os.replace(tmp, path)
        fd = os.open(path.parent, os.O_RDONLY)
        try: os.fsync(fd)
        finally: os.close(fd)
    finally:
        if os.path.exists(tmp): os.unlink(tmp)

def _batch_paths(base, proposed):
    import unicodedata
    old = {x['path']: x for x in base['entries']}; new = {x['path']: x for x in proposed['entries']}
    if len(old) != len(base['entries']) or len(new) != len(proposed['entries']): error('invalid_request', 'Duplicate paths.')
    folded = set()
    for path, entry in new.items():
        if not isinstance(path, str) or not path or path.startswith('/') or '\x00' in path or any(part in ('', '.', '..') or excluded_directory(part) for part in path.split('/')): error('invalid_request', 'Unsafe path.')
        norm = unicodedata.normalize('NFC', path).casefold()
        if norm in folded: error('unsupported_file', 'Case or Unicode path collision.')
        folded.add(norm)
        if entry['type'] not in ('file', 'directory'): error('unsupported_file', 'Unsupported file type.')
    ops = []
    for path in sorted(old.keys() | new.keys()):
        a, b = old.get(path), new.get(path)
        if a == b: continue
        if a and b and a['type'] != b['type']: error('unsupported_file', 'File/directory type changes are not supported.')
        entry = b or a
        if entry['type'] == 'directory': action = 'mkdir' if b else 'rmdir'
        else: action = 'modify' if a and b else 'add' if b else 'delete'
        ops.append({'path':path, 'action':action, 'old':a, 'new':b})
    rank = {'mkdir':0, 'modify':1, 'add':1, 'delete':2, 'rmdir':3}
    ops.sort(key=lambda op:(rank[op['action']], -op['path'].count('/') if op['action']=='rmdir' else op['path'].count('/') if op['action']=='mkdir' else 0, op['path']))
    return ops


def _batch_identity(root, workspace_id, request):
    transfer = request.get('transfer_id', ''); endpoint = request.get('endpoint', '')
    if not re.fullmatch(r'[0-9a-f]{32}', transfer) or not re.fullmatch(r'[0-9a-f]{64}', endpoint): error('invalid_request', 'Invalid transfer identity.')
    base = request['base']; proposed = request['proposed']
    if base.get('workspace_id') != workspace_id or base.get('endpoint') != endpoint or base.get('source_path') != str(root) or base.get('git', {}).get('mode') != 'plain': error('checkpoint_mismatch', 'Base identity differs.')
    if proposed.get('workspace_id') != workspace_id or proposed.get('endpoint') != endpoint or proposed.get('source_path') != str(root) or proposed.get('transfer_id') != transfer or proposed.get('parent_id') != base.get('transfer_id') or proposed.get('generation') != base.get('generation', -1) + 1 or proposed.get('git') != base.get('git'): error('checkpoint_mismatch', 'Proposed identity differs.')
    return {'workspace_id':workspace_id, 'base':base, 'proposed':proposed, 'endpoint':endpoint, 'transfer_id':transfer}


def _batch_directory(transfer):
    root = Path.home() / '.relay-v0' / 'batch-pushes'
    root.mkdir(mode=0o700, parents=True, exist_ok=True); os.chmod(root, 0o700)
    return root / transfer


_turn_locks = {}


class HandoffRequest(NamedTuple):
    transfer: str
    kind: str
    endpoint: str
    digest: str
    terminal_state: Optional[str]


def controller_directory():
    return Path(os.environ.get('RELAY_CONTROLLER_STATE_DIR', Path.home() / '.relay-v0/controller'))


@contextmanager
def guard_database(write=False):
    controller = controller_directory()
    directory = controller / 'sessions'
    database, marker = directory / 'sessions.sqlite', directory / 'initialized'
    required = controller / 'sessions-required'
    if not database.exists() and not marker.exists() and not required.exists():
        if os.environ.get('RELAY_HANDOFF_MANAGED') == '1':
            error('source_busy', 'Managed controller storage is unavailable. Start or restore the controller before handoff.')
        yield None  # Standalone transfer installation, with no PWA controller.
        return
    try:
        if database.is_symlink() or not database.is_file() or marker.read_text() != '1\n':
            raise ValueError('Missing or invalid initialized store.')
        mode = 'rw' if write else 'ro'
        with closing(sqlite3.connect(database.resolve().as_uri() + '?mode=' + mode, uri=True, timeout=2)) as connection:
            if connection.execute('PRAGMA user_version').fetchone()[0] != 3:
                raise ValueError('Unsupported session schema.')
            if write:
                connection.execute('PRAGMA synchronous=FULL')
            with connection:
                connection.execute('BEGIN IMMEDIATE' if write else 'BEGIN')
                yield connection
    except RuntimeError:
        raise
    except Exception:
        error('source_busy', 'Session storage cannot be verified. Restore or recover it before handoff.')


def directory_identity(directory):
    if not os.path.isabs(directory) or os.path.realpath(directory) != str(directory):
        error('source_busy', 'Workspace directory identity changed. Inspect recovery before continuing.')
    entry = os.stat(directory)
    if not stat.S_ISDIR(entry.st_mode):
        error('source_busy', 'Workspace directory identity cannot be verified.')
    return str(entry.st_dev), str(entry.st_ino)


def paths_overlap(a, b):
    if os.path.commonpath((a, b)) in (a, b):
        return True
    a, b = Path(a), Path(b)
    a_identity, b_identity = directory_identity(a), directory_identity(b)
    return (a_identity == b_identity or any(directory_identity(p) == a_identity for p in b.parents)
            or any(directory_identity(p) == b_identity for p in a.parents))


def check_session_guards(connection, workspace_id, workspace_root):
    rows = connection.execute("""SELECT s.workspace_id, s.workspace_path, s.workspace_device, s.workspace_inode FROM sessions s
        LEFT JOIN workspace_guards g ON g.session_id=s.id
        WHERE g.session_id IS NOT NULL OR s.state NOT IN ('COMPLETED','FAILED','INTERRUPTED')""")
    for other_id, other_path, device, inode in rows:
        if device is not None and directory_identity(other_path) != (device, inode):
            error('source_busy', 'An active session directory changed. Recover the session before handoff.')
        if other_id == workspace_id or (workspace_root is not None and paths_overlap(str(workspace_root), other_path)):
            error('source_busy', 'Relay execution is active or uncertain in this or an overlapping workspace. Stop or recover it before handoff.')


def check_handoff_guards(connection, workspace_id, workspace_root, transfer=None):
    rows = connection.execute("""SELECT transfer_id, workspace_id, workspace_path, device, inode, replacement_device, replacement_inode
        FROM handoff_guards WHERE state='ACTIVE'""")
    for other_transfer, other_id, other_path, device, inode, alternate_dev, alternate_ino in rows:
        if directory_identity(other_path) not in ((device, inode), (alternate_dev, alternate_ino)):
            error('source_busy', 'A reserved handoff directory changed. Inspect recovery before continuing.')
        if other_transfer != transfer and (other_id == workspace_id or (workspace_root is not None and paths_overlap(str(workspace_root), other_path))):
            error('source_busy', 'This or an overlapping workspace has a pending handoff. Resume transfer ' + other_transfer + ' first.')


def assert_session_idle(workspace_id, workspace_root=None):
    with guard_database() as connection:
        if connection is not None:
            check_session_guards(connection, workspace_id, workspace_root)


def reserve_handoff(connection, workspace_id, root, spec):
    transfer, kind, endpoint, digest = spec.transfer, spec.kind, spec.endpoint, spec.digest
    row = connection.execute('SELECT * FROM handoff_guards WHERE transfer_id=?', (transfer,)).fetchone()
    device, inode = directory_identity(root)
    if row:
        _, owner, saved_path, saved_device, saved_inode, saved_kind, saved_endpoint, saved_digest, state, alternate_dev, alternate_ino = row
        if (owner, saved_path, saved_endpoint) != (workspace_id, str(root), endpoint) or (device, inode) not in ((saved_device, saved_inode), (alternate_dev, alternate_ino)):
            error('checkpoint_mismatch', 'Transfer reservation identity differs.')
        if (saved_kind, saved_digest) != (kind, digest) and not (kind == 'pull_abort' and saved_kind in ('plain_pull', 'git_pull')):
            error('checkpoint_mismatch', 'Transfer reservation request differs.')
        if state != 'ACTIVE':
            return state, False
    check_session_guards(connection, workspace_id, root)
    check_handoff_guards(connection, workspace_id, root, transfer)
    if not row and kind == 'pull_abort':
        return None  # A pre-upgrade pull may have a checkpoint but no SQLite reservation.
    if not row:
        connection.execute("""INSERT INTO handoff_guards
            (transfer_id, workspace_id, workspace_path, device, inode, kind, endpoint, request_digest, state)
            VALUES (?,?,?,?,?,?,?,?,'ACTIVE')""",
                           (transfer, workspace_id, str(root), device, inode, kind, endpoint, digest))
    return 'ACTIVE', not row


def assert_no_overlapping_pending(workspace_id, workspace_root, transfer=None):
    if workspace_root is None:
        error('source_busy', 'Workspace path cannot be verified before handoff.')
    target = os.path.realpath(workspace_root)
    directory = Path.home() / '.relay-v0' / 'checkpoints'
    try:
        try:
            info = directory.lstat()
        except FileNotFoundError:
            return
        if not stat.S_ISDIR(info.st_mode):
            raise ValueError('Invalid checkpoint directory.')
        for folder in directory.iterdir():
            folder_info = folder.lstat()
            if stat.S_ISLNK(folder_info.st_mode):
                raise ValueError('Symlink in checkpoint directory.')
            if not stat.S_ISDIR(folder_info.st_mode):
                continue
            for file in folder.iterdir():
                if file.suffix != '.json':
                    continue
                if not stat.S_ISREG(file.lstat().st_mode):
                    raise ValueError('Invalid checkpoint file.')
                data = json.loads(file.read_text())
                pending = data.get('pending')
                if not pending:
                    continue
                if not isinstance(pending, dict) or pending.get('workspace_id') != file.parent.name:
                    raise ValueError('Invalid pending handoff identity.')
                source = pending.get('source_path')
                if not isinstance(source, str) or not os.path.isabs(source):
                    raise ValueError('Invalid pending handoff path.')
                if file.parent.name == workspace_id and (transfer is None or pending.get('transfer_id') == transfer):
                    continue  # Same workspace must be able to resume its own journal.
                other = os.path.realpath(source)
                if os.path.commonpath((target, other)) in (target, other):
                    error('source_busy', 'An overlapping workspace has a pending handoff. Resume or recover it first.')
    except RuntimeError:
        raise
    except Exception:
        error('source_busy', 'Pending handoff state cannot be verified. Inspect recovery before continuing.')


@contextmanager
def turn_lock(workspace_id, workspace_root=None, *, spec=None):
    # A remote action may call capture/checkpoint helpers in the same process.
    if workspace_id in _turn_locks:
        yield _turn_locks[workspace_id]
        return
    controller = controller_directory()
    lock_path = controller / 'handoff-locks' / (workspace_id + '.lock')
    lock_path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    # Match the PWA reservation gate. Capture and legacy operations hold it
    # until they finish. A managed transfer releases it after SQLite commits.
    with (lock_path.parent / 'workspace-hierarchy.lock').open('a') as gate, lock_path.open('a') as lock:
        try:
            fcntl.flock(gate, fcntl.LOCK_EX | fcntl.LOCK_NB)
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            error('source_busy', 'A Relay chat turn or workspace handoff is active.')
        assert_no_overlapping_pending(workspace_id, workspace_root, spec.transfer if spec else None)
        with guard_database(write=spec is not None) as connection:
            reservation = None
            if connection is not None:
                if spec is None:
                    check_session_guards(connection, workspace_id, workspace_root)
                    check_handoff_guards(connection, workspace_id, workspace_root)
                else:
                    reservation = reserve_handoff(connection, workspace_id, workspace_root, spec)
        if reservation is not None:
            # The committed reservation now excludes overlapping operations.
            # Keep the exact lock to serialize remote steps of this transfer.
            fcntl.flock(gate, fcntl.LOCK_UN)
        _turn_locks[workspace_id] = lock
        try:
            yield reservation
        finally:
            del _turn_locks[workspace_id]


def _batch_lock(workspace_id):
    path = Path.home() / '.relay-v0' / 'exports' / (workspace_id + '.lock')
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    lock = path.open('a')
    try: fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        lock.close(); error('source_busy', 'Another workspace transfer is running.')
    return lock


def batch_begin(root, workspace_id, request):
    identity = _batch_identity(root, workspace_id, request)
    transfer = identity['transfer_id']; directory = _batch_directory(transfer); state_path = directory / 'journal.json'
    with _batch_lock(workspace_id):
        if state_path.exists():
            state = json.loads(state_path.read_text())
            if state['identity'] != identity: error('checkpoint_mismatch', 'Transfer identity changed.')
        else:
            current = checkpoint(root, workspace_id, {'action':'get', 'endpoint':identity['endpoint']})
            if current['checkpoint'] != identity['base'] or current['pending'] is not None: error('checkpoint_mismatch', 'Remote baseline or pending transfer differs.')
            meta, entries, _ = inspect(root)
            if meta != identity['base']['git'] or entries != identity['base']['entries']: error('conflict', 'VM workspace differs from the common baseline.')
            _push_assert_idle(root)
            operations = _batch_paths(identity['base'], identity['proposed'])
            if not operations: error('invalid_request', 'No changes to transfer.')
            _, _, exclusions = inspect(root)
            deleted_dirs = [op['path'] for op in operations if op['action'] == 'rmdir']
            if any(path == directory or path.startswith(directory + '/') for path in exclusions for directory in deleted_dirs):
                error('conflict', 'A directory to be deleted contains excluded VM data.')
            required = sum(op['new'].get('size', 0) for op in operations if op['action'] in ('add', 'modify'))
            if root.stat().st_dev != directory.parent.stat().st_dev: error('unsupported_file', 'Workspace and VM staging must be on the same filesystem.')
            if shutil.disk_usage(directory.parent).free < required + 1024 * 1024: error('insufficient_space', 'Insufficient VM disk space for staging.')
            directory.mkdir(mode=0o700, exist_ok=True)
            (directory / 'incoming').mkdir(mode=0o700, exist_ok=True)
            state = {'identity':identity, 'operations':operations, 'phase':'uploading', 'publication_version':2}
            _push_write_json(state_path, state)
        return {'phase':state['phase'], 'upload_path':str(directory / 'incoming'), 'transfer_id':transfer}


def _batch_matches(path, entry):
    try:
        st = path.lstat()
        return stat.S_ISREG(st.st_mode) and st.st_size == entry['size'] and stat.S_IMODE(st.st_mode) & 0o777 == entry['mode'] and sha(path) == entry['sha256']
    except OSError: return False


def _batch_noreplace(source, target):
    import ctypes
    _atomic_rename(ctypes, source, target, 1, 4)


def _batch_exchange(source, target):
    import ctypes
    _atomic_rename(ctypes, source, target, 2, 2)


def _atomic_rename(ctypes, source, target, linux_flags, mac_flags):
    libc = ctypes.CDLL(None, use_errno=True)
    if sys.platform == 'darwin':
        rename = getattr(libc, 'renamex_np', None)
        args = (os.fsencode(source), os.fsencode(target), mac_flags)
    else:
        rename = getattr(libc, 'renameat2', None)
        args = (-100, os.fsencode(source), -100, os.fsencode(target), linux_flags)
    if rename is None:
        error('unsupported_file', 'Required atomic rename operation is unavailable.')
    if rename(*args):
        raise OSError(ctypes.get_errno(), 'Atomic rename failed.')



def _batch_sync_dir(path):
    fd = os.open(path, os.O_RDONLY)
    try: os.fsync(fd)
    finally: os.close(fd)


def _workspace_exchange(candidate, root):
    # There is intentionally no sequence of ordinary renames as a fallback.
    _batch_exchange(candidate, root)


def _assert_exchange_paths(root, directory):
    directory_identity(root)
    directory_identity(directory)
    if directory == root or root in directory.parents or directory in root.parents:
        error('unsupported_file', 'Workspace and publication staging must be separate directories.')
    if root.stat().st_dev != directory.stat().st_dev or root.parent.stat().st_dev != directory.stat().st_dev:
        error('unsupported_file', 'Atomic workspace publication requires one filesystem.')
    if sys.platform.startswith('linux'):
        for line in Path('/proc/self/mountinfo').read_bytes().splitlines():
            mount = re.sub(rb'\\([0-7]{3})', lambda match: bytes([int(match[1], 8)]), line.split()[4])
            mounted = Path(os.fsdecode(mount))
            if mounted == root or root in mounted.parents:
                error('unsupported_file', 'Mounted workspaces and nested mounts cannot be exchanged safely.')
    elif os.path.ismount(root):
        error('unsupported_file', 'Mounted workspaces cannot be exchanged safely.')


def _tree_fingerprint(root, *, sync=False):
    """Account for the entire retained tree, including excluded files and .git."""
    digest = hashlib.sha256()
    device = root.stat().st_dev
    links = {}

    def visit(item):
        info = item.lstat()
        if info.st_dev != device:
            error('unsupported_file', 'Nested filesystems cannot be copied for atomic publication.')
        relative = item.relative_to(root).as_posix()
        entry = [relative, info.st_mode, info.st_uid, info.st_gid]
        if stat.S_ISREG(info.st_mode):
            entry += [links.setdefault(info.st_ino, relative) if info.st_nlink > 1 else relative, sha(item)]
            if sync:
                with item.open('rb') as stream:
                    os.fsync(stream.fileno())
        elif stat.S_ISLNK(info.st_mode):
            entry.append(os.readlink(item))
        elif not stat.S_ISDIR(info.st_mode):
            error('unsupported_file', 'Special files cannot be copied for atomic publication.')
        if hasattr(os, 'listxattr'):
            entry.append([(name, os.getxattr(item, name, follow_symlinks=False).hex())
                          for name in sorted(os.listxattr(item, follow_symlinks=False))])
        digest.update(json.dumps(entry, separators=(',', ':')).encode())
        if stat.S_ISDIR(info.st_mode):
            for child in sorted(item.iterdir()):
                visit(child)
            if sync:
                _batch_sync_dir(item)

    visit(root)
    return digest.hexdigest()


def _copy_workspace(root, candidate):
    links = {}

    def copy_file(source, destination):
        info = os.stat(source, follow_symlinks=False)
        identity = (info.st_dev, info.st_ino)
        if info.st_nlink > 1 and identity in links:
            os.link(links[identity], destination)
            return destination
        shutil.copy2(source, destination)
        if info.st_nlink > 1:
            links[identity] = destination
        return destination

    shutil.copytree(root, candidate, symlinks=True, copy_function=copy_file)


def _verify_tree(root, snapshot):
    meta, entries, _ = inspect(root)
    if meta != snapshot['git'] or entries != snapshot['entries']:
        error('recovery_required', 'Workspace does not match its recorded version; both copies are retained.')


def _authorize_exchange(root, transfer, exchange):
    if transfer is None:
        return
    with guard_database(write=True) as connection:
        if connection is None:
            return
        original, replacement = exchange['original'], exchange['replacement']
        row = connection.execute("""SELECT device, inode, replacement_device, replacement_inode
            FROM handoff_guards WHERE transfer_id=? AND workspace_path=? AND state='ACTIVE'""",
            (transfer, str(root))).fetchone()
        if row is None or list(row[:2]) != original or list(row[2:]) not in ([None, None], replacement):
            error('recovery_required', 'The active reservation cannot authorize this workspace exchange.')
        connection.execute("""UPDATE handoff_guards SET replacement_device=?, replacement_inode=?
            WHERE transfer_id=?""", (*replacement, transfer))


def _exchange_side(root, candidate, record):
    identities = [list(directory_identity(root)), list(directory_identity(candidate))]
    if identities == [record['original'], record['replacement']]:
        return 'original'
    if identities == [record['replacement'], record['original']]:
        return 'replacement'
    error('recovery_required', 'Publication directory identities differ; both copies are retained.')


def _check_exchange(root, candidate, record, side):
    old, new = (root, candidate) if side == 'original' else (candidate, root)
    if _tree_fingerprint(old) != record['original_digest'] or _tree_fingerprint(new) != record['replacement_digest']:
        error('recovery_required', 'A workspace version changed; both copies are retained.')


def seal_recovery(artifact_id, source, workspace, group, witness):
    store = artifacts.ArtifactStore()
    store.seal(artifact_id, source, workspace=workspace, group=group, witness=witness, pending=True)
    return artifact_id


def finish_recovery(artifact_id, workspace, *scratch):
    store = artifacts.ArtifactStore()
    archive = store.get(artifact_id, workspace)
    store.mark(artifact_id, pending=False)
    for path in scratch:
        if path.is_dir() and not path.is_symlink():
            shutil.rmtree(path)
        else:
            path.unlink(missing_ok=True)
    return {'recovery_artifact': artifact_id, 'recovery_path': str(archive)}


def vm_recovery(root, transfer, workspace_id):
    return 'vm-' + transfer, workspace_id, 'vm:' + str(root)


def pc_recovery(root, transfer):
    return 'pc-' + transfer, None, 'pc:' + str(root)


def _publish_tree(root, directory, state_path, state, base, proposed, build, *, transfer=None, finish=None, recovery=None):
    candidate = directory / 'previous'
    if state['phase'] in ('rolling_back', 'aborted'):
        error('recovery_required', 'This handoff is rolling back or was aborted. Inspect or finish rollback.')
    _assert_exchange_paths(root, directory)
    if 'exchange' not in state:
        PROGRESS.phase('verify')
        _verify_tree(root, base)
        PROGRESS.phase('stage')  # copying and building the candidate tree
        original = list(directory_identity(root))
        digest = _tree_fingerprint(root)
        # Before recording identities, only scratch data can exist at this path.
        if candidate.exists():
            shutil.rmtree(candidate)
        _copy_workspace(root, candidate)
        if _tree_fingerprint(candidate) != digest:
            error('unsupported_file', 'Could not preserve the original workspace metadata and contents.')
        build(candidate)
        _verify_tree(candidate, proposed)
        state['exchange'] = {
            'original': original, 'original_digest': digest,
            'replacement': list(directory_identity(candidate)), 'replacement_digest': _tree_fingerprint(candidate, sync=True),
        }
        state['phase'] = 'prepared'
        _push_write_json(state_path, state)

    record = state['exchange']
    side = _exchange_side(root, candidate, record)
    if side == 'original' and transfer is not None:
        _push_assert_idle(root)
    PROGRESS.phase('publish')
    with (WriterFence(root, candidate) if transfer is not None else nullcontext()) as fence:
        _check_exchange(root, candidate, record, side)
        _authorize_exchange(root, transfer, record)
        if side == 'original':
            if state['phase'] != 'prepared':
                error('recovery_required', 'The publication journal and workspace disagree.')
            if recovery:
                artifact_id, workspace, group = recovery
                state['recovery_artifact'] = seal_recovery(artifact_id, root, workspace, group, record['original_digest'])
                _push_write_json(state_path, state)
                _check_exchange(root, candidate, record, side)
            if fence is not None:
                fence.check()
            _workspace_exchange(candidate, root)
            if fence is not None:
                fence.check(exchanged=True)
        if recovery and not state.get('recovery_artifact'):
            # Resume an exchange written by an earlier helper after verifying the previous tree.
            artifact_id, workspace, group = recovery
            state['recovery_artifact'] = seal_recovery(artifact_id, candidate, workspace, group, record['original_digest'])
            _push_write_json(state_path, state)
        _batch_sync_dir(root.parent)
        _batch_sync_dir(directory)
        if _exchange_side(root, candidate, record) != 'replacement':
            error('recovery_required', 'Workspace exchange could not be verified.')
        _check_exchange(root, candidate, record, 'replacement')
        if fence is not None:
            fence.check()
        if state['phase'] != 'acknowledged':
            state['phase'] = 'published'
            _push_write_json(state_path, state)
        if finish is not None:
            return finish(fence)


def _build_plain(candidate, directory, ops):
    for op in ops:
        target = candidate / op['path']
        action = op['action']
        if action in ('add', 'modify'):
            if action == 'modify':
                target.unlink()
            shutil.copy2(directory / 'incoming' / op['path'], target)
        elif action == 'delete':
            target.unlink()
        elif action == 'mkdir':
            target.mkdir(mode=0o700)
        elif action == 'rmdir':
            target.rmdir()


def batch_apply(root, workspace_id, request):
    identity = _batch_identity(root, workspace_id, request)
    transfer = identity['transfer_id']
    directory = _batch_directory(transfer)
    state_path = directory / 'journal.json'
    state = json.loads(state_path.read_text())
    if state['identity'] != identity:
        error('checkpoint_mismatch', 'Transfer identity changed.')
    if 'publication_version' not in state and state['phase'] in ('publishing', 'published', 'acknowledged'):
        return _legacy_batch_apply(root, workspace_id, request)
    base, proposed = identity['base'], identity['proposed']
    endpoint = {'endpoint': identity['endpoint']}
    with _batch_lock(workspace_id):
        if state['phase'] == 'acknowledged' and state.get('recovery_artifact'):
            if checkpoint(root, workspace_id, dict(endpoint, action='get')) != {'checkpoint': proposed, 'pending': None}:
                error('recovery_required', 'Remote acknowledgment differs.')
            _verify_tree(root, proposed)
            retained = finish_recovery(state['recovery_artifact'], workspace_id, directory / 'previous', directory / 'incoming')
            return {'status': 'SUCCESS', 'transfer_id': transfer, 'checkpoint': proposed, **retained}
        _push_assert_idle(root)
        if state['phase'] == 'uploading':
            verify_incoming(directory, state['operations'])
            _verify_tree(root, base)
            check_deletions(state['operations'], inspect(root)[2])
            export = Path.home() / '.relay-v0' / 'exports' / transfer
            export.mkdir(mode=0o700, exist_ok=True)
            export_meta = {'workspace_id': workspace_id, 'source_path': str(root),
                           'entries': proposed['entries'], 'git': proposed['git']}
            manifest = export / 'manifest.json'
            if manifest.exists() and json.loads(manifest.read_text()) != export_meta:
                error('checkpoint_mismatch', 'Transfer manifest differs.')
            _push_write_json(manifest, export_meta)
            current = checkpoint(root, workspace_id, dict(endpoint, action='get'))
            if current['checkpoint'] != base or current['pending'] not in (None, proposed):
                error('checkpoint_mismatch', 'Remote checkpoint differs.')
            checkpoint(root, workspace_id, dict(endpoint, action='prepare', checkpoint=proposed))
            state.update(publication_version=2, phase='building')
            _push_write_json(state_path, state)
        elif 'exchange' not in state and state['phase'] == 'building':
            verify_incoming(directory, state['operations'])
        def acknowledge(fence):
            PROGRESS.phase('checkpoint')
            with checkpoint_fence(workspace_id, fence):
                current = checkpoint(root, workspace_id, dict(endpoint, action='commit', transfer_id=transfer))
            if current != {'checkpoint': proposed, 'pending': None}:
                error('recovery_required', 'Remote acknowledgment differs.')
            state['phase'] = 'acknowledged'
            _push_write_json(state_path, state)
            return {'status': 'SUCCESS', 'transfer_id': transfer, 'checkpoint': proposed}

        result = _publish_tree(root, directory, state_path, state, base, proposed,
                               lambda candidate: _build_plain(candidate, directory, state['operations']),
                               transfer=transfer, finish=acknowledge,
                               recovery=vm_recovery(root, transfer, workspace_id))
        result.update(finish_recovery(state['recovery_artifact'], workspace_id, directory / 'previous', directory / 'incoming'))
        return result


def _legacy_batch_apply(root, workspace_id, request):
    identity = _batch_identity(root, workspace_id, request)
    directory = _batch_directory(identity['transfer_id']); state_path = directory / 'journal.json'
    with _batch_lock(workspace_id):
        state = json.loads(state_path.read_text())
        if state['identity'] != identity: error('checkpoint_mismatch', 'Transfer identity changed.')
        base, proposed = identity['base'], identity['proposed']; ops = state['operations']
        if state['phase'] == 'uploading':
            verify_incoming(directory, ops)
            meta, entries, exclusions = inspect(root)
            if meta != base['git'] or entries != base['entries']: error('conflict', 'VM workspace changed during transfer.')
            deleted_dirs = [op['path'] for op in ops if op['action'] == 'rmdir']
            if any(path == directory or path.startswith(directory + '/') for path in exclusions for directory in deleted_dirs):
                error('conflict', 'A directory to be deleted contains excluded VM data.')
            _push_assert_idle(root)
            export = Path.home() / '.relay-v0' / 'exports' / identity['transfer_id']; export.mkdir(mode=0o700, exist_ok=True)
            export_meta = {'workspace_id': workspace_id, 'source_path': str(root), 'entries': proposed['entries'], 'git': proposed['git']}
            if (export / 'manifest.json').exists():
                if json.loads((export / 'manifest.json').read_text()) != export_meta: error('checkpoint_mismatch', 'Transfer manifest differs.')
            else: _push_write_json(export / 'manifest.json', export_meta)
            current = checkpoint(root, workspace_id, {'action':'get', 'endpoint':identity['endpoint']})
            if current['checkpoint'] == base and current['pending'] in (None, proposed): checkpoint(root, workspace_id, {'action':'prepare', 'endpoint':identity['endpoint'], 'checkpoint':proposed})
            elif current['checkpoint'] != proposed or current['pending'] is not None: error('checkpoint_mismatch', 'Remote checkpoint differs.')
            state['phase'] = 'publishing'; _push_write_json(state_path, state)
        if state['phase'] == 'publishing':
            _push_assert_idle(root)
            publish_files(root, directory, state_path, state, base, ops)
            meta, entries, _ = inspect(root)
            if meta != proposed['git'] or entries != proposed['entries']: error('recovery_required', 'Published workspace does not match the candidate.')
            state['phase'] = 'published'; _push_write_json(state_path, state)
        if state['phase'] in ('published', 'acknowledged'):
            with WriterFence(root, directory) as fence, checkpoint_fence(workspace_id, fence):
                meta, entries, _ = inspect(root)
                if meta != proposed['git'] or entries != proposed['entries']: error('recovery_required', 'Published workspace changed before acknowledgment.')
                for index, op in enumerate(ops):
                    if op['action'] == 'modify' and not _batch_matches(directory / 'incoming' / op['path'], op['old']):
                        error('recovery_required', 'Previous file recovery copy is missing or changed.')
                    if op['action'] == 'delete' and not _batch_matches(directory / 'backup' / str(index), op['old']):
                        error('recovery_required', 'Deleted file recovery copy is missing or changed.')
                    if op['action'] == 'rmdir':
                        saved = directory / 'backup' / str(index)
                        if not saved.is_dir() or saved.is_symlink() or any(saved.iterdir()): error('recovery_required', 'Deleted directory recovery copy changed.')
                current = checkpoint(root, workspace_id, {'action':'commit', 'endpoint':identity['endpoint'], 'transfer_id':identity['transfer_id']})
                if current['checkpoint'] != proposed or current['pending'] is not None: error('recovery_required', 'Remote acknowledgment differs.')
            state['phase'] = 'acknowledged'; _push_write_json(state_path, state)
            return {'status':'SUCCESS', 'transfer_id':identity['transfer_id'], 'recovery_path':str(directory), 'checkpoint':current['checkpoint']}
        error('recovery_required', 'Unknown batch transfer phase.')

def publish_files(root, directory, state_path, state, base, ops):
    while state['cursor'] < len(ops):
        index = state['cursor']; op = ops[index]; path = op['path']; parts = path.split('/')
        target = root / path; staged = directory / 'incoming' / path; backup = directory / 'backup' / str(index); slot = directory / 'dirslots' / str(index)
        if any((root.joinpath(*parts[:n])).is_symlink() for n in range(1, len(parts)+1)): error('unsupported_file', 'Symlink encountered in destination.')
        action = op['action']; already = False
        if action == 'modify': already = _batch_matches(target, op['new']) and _batch_matches(staged, op['old'])
        elif action == 'add': already = _batch_matches(target, op['new']) and not os.path.lexists(staged)
        elif action == 'delete': already = not os.path.lexists(target) and _batch_matches(backup, op['old'])
        elif action == 'mkdir':
            already = target.is_dir() and not target.is_symlink() and not slot.exists() and (target.stat().st_dev, target.stat().st_ino) == (op['dev'], op['ino'])
        elif action == 'rmdir': already = not os.path.lexists(target) and backup.is_dir() and not backup.is_symlink() and not any(backup.iterdir())
        expected = {x['path']:x for x in base['entries']}
        for previous in ops[:index + (1 if already else 0)]:
            if previous['new'] is None: expected.pop(previous['path'], None)
            else: expected[previous['path']] = previous['new']
        meta, entries, _ = inspect(root)
        if meta != base['git'] or entries != sorted(expected.values(), key=lambda x:x['path']): error('recovery_required', 'Workspace changed or partially published; prior files are retained.')
        if not already:
            if action == 'modify':
                if not _batch_matches(target, op['old']) or not _batch_matches(staged, op['new']): error('recovery_required', 'File preconditions changed.')
                _batch_exchange(staged, target); _batch_sync_dir(staged.parent); _batch_sync_dir(target.parent)
            elif action == 'add':
                if os.path.lexists(target) or not _batch_matches(staged, op['new']): error('recovery_required', 'Added file preconditions changed.')
                _batch_noreplace(staged, target); _batch_sync_dir(staged.parent); _batch_sync_dir(target.parent)
            elif action == 'delete':
                if not _batch_matches(target, op['old']) or os.path.lexists(backup): error('recovery_required', 'Deleted file preconditions changed.')
                _batch_noreplace(target, backup); _batch_sync_dir(backup.parent); _batch_sync_dir(target.parent)
            elif action == 'mkdir':
                if os.path.lexists(target) or not slot.is_dir() or (slot.stat().st_dev, slot.stat().st_ino) != (op['dev'], op['ino']): error('recovery_required', 'Directory preconditions changed.')
                _batch_noreplace(slot, target); _batch_sync_dir(slot.parent); _batch_sync_dir(target.parent)
            elif action == 'rmdir':
                if not target.is_dir() or target.is_symlink() or any(target.iterdir()) or os.path.lexists(backup): error('recovery_required', 'Deleted directory is not empty or changed.')
                _batch_noreplace(target, backup); _batch_sync_dir(backup.parent); _batch_sync_dir(target.parent)
                if any(backup.iterdir()): error('recovery_required', 'Deleted directory was modified; retained in recovery.')
        state['cursor'] += 1; _push_write_json(state_path, state)


def verify_incoming(directory, ops):
    expected_files = {op['path'] for op in ops if op['action'] in ('add','modify')}
    actual_files = set()
    incoming = directory / 'incoming'
    for current, dirs, files in os.walk(incoming, followlinks=False):
        if any((Path(current) / name).is_symlink() for name in dirs): error('unsupported_file', 'Symlink in staged payload.')
        for name in files:
            p = Path(current) / name; rel = p.relative_to(incoming).as_posix()
            if p.is_symlink() or not p.is_file(): error('unsupported_file', 'Invalid staged payload.')
            actual_files.add(rel)
    if actual_files != expected_files: error('transfer_incomplete', 'Staged payload is missing files or contains unexpected files.')
    for op in ops:
        if op['action'] in ('add', 'modify'):
            path = incoming / op['path']; entry = op['new']
            if path.stat().st_size != entry['size'] or sha(path) != entry['sha256']: error('transfer_incomplete', 'Staged file checksum differs.')
            os.chmod(path, entry['mode'])
            with path.open('rb') as f: os.fsync(f.fileno())


def prepare_slots(directory, operations):
    for name in ('incoming', 'backup', 'dirslots'):
        (directory / name).mkdir(mode=0o700, exist_ok=True)
    for index, op in enumerate(operations):
        if op['action'] == 'mkdir':
            slot = directory / 'dirslots' / str(index)
            slot.mkdir(mode=0o700, exist_ok=True)
            st = slot.stat(); op['dev'] = st.st_dev; op['ino'] = st.st_ino


def direct_git_directory(root):
    gitdir = root / '.git'
    if gitdir.is_symlink() or not gitdir.is_dir():
        error('unsupported_git_state', 'Repeat handoffs require a repository with its own .git directory.')
    common = run_git(root, 'rev-parse', '--path-format=absolute', '--git-common-dir').stdout.rstrip(b'\n')
    if Path(os.fsdecode(common)) != gitdir:
        error('unsupported_git_state', 'Linked worktrees are not supported for repeat handoffs.')
    if os.path.lexists(gitdir / 'index.lock') or os.path.lexists(gitdir / 'HEAD.lock'):
        error('source_busy', 'Git has locked the index. Finish the running Git command.')
    if run_git(root, 'rev-parse', '--shared-index-path').stdout.strip():
        error('unsupported_git_state', 'Disable split-index before a repeat handoff.')
    index = gitdir / 'index'
    if os.path.lexists(index) and not stat.S_ISREG(index.lstat().st_mode):
        error('unsupported_git_state', 'Git index must be a regular file.')
    return gitdir


def validate_git_transition(base, proposed):
    a, b = base['git'], proposed['git']
    if any(a.get(key) != b.get(key) for key in ('object_format', 'branch', 'policy_digest')):
        error('unsupported_git_state', 'Branch, object format or transfer policy differs.')
    if a['mode'] not in ('git_committed', 'git_unborn') or b['mode'] not in ('git_committed', 'git_unborn'):
        error('unsupported_git_state', 'Both endpoints must be Git repositories.')
    if a['head'] != b['head'] and not b['head']:
        error('unsupported_git_state', 'Cannot transfer a change to an unborn HEAD.')
    return _batch_paths(base, proposed)


def check_git_snapshot(root, expected):
    direct_git_directory(root)
    meta, entries, exclusions = inspect(root)
    if meta != expected['git'] or entries != expected['entries']:
        error('conflict', 'Workspace or transfer policy changed since planning.')
    return exclusions


def check_deletions(operations, exclusions):
    for op in operations:
        if op['action'] == 'rmdir' and any(path.startswith(op['path'] + '/') for path in exclusions):
            error('conflict', 'A directory to be deleted contains excluded destination data.')


def prepare_git_index(root, directory, old, new):
    gitdir = direct_git_directory(root)
    index = gitdir / 'index'
    ready = directory / 'index.candidate'
    if ready.exists():
        ready.unlink()
    env = {'GIT_INDEX_FILE': str(ready)}
    run_git(root, '-c', 'core.splitIndex=false', 'read-tree', '--empty', env=env)
    records = bytearray()
    old_oids = {item['oid'] for item in old['index']}
    length = {'sha1': 40, 'sha256': 64}[new['object_format']]
    rules = read_policy(root)[1]
    for entry in new['index']:
        oid = entry['oid']
        path = entry['path']
        parts = path.split('/')
        if (not re.fullmatch('[a-f0-9]{%d}' % length, oid) or
                entry['mode'] not in ('100644', '100755') or '\0' in path or
                any(part in ('', '.', '..') or part.lower() == '.git' for part in parts) or
                excluded_path(path, rules)):
            error('invalid_request', 'Unsafe Git index entry.')
        if oid not in old_oids:
            blob = directory / 'blobs' / oid
            # Unbuffered: a buffered reader's seek(0) does not rewind the OS file offset,
            # so git would read from EOF (issue #39). Rewind the descriptor explicitly.
            with os.fdopen(os.open(blob, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb', buffering=0) as stream:
                if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
                    error('transfer_incomplete', 'Invalid staged Git blob.')
                if stream.read(43).startswith(b'version https://git-lfs.github.com/spec/v1\n'):
                    error('unsupported_git_state', 'Git LFS content is not supported.')
                actual = hash_staged_blob(root, stream)
            if actual != oid:
                error('transfer_incomplete', 'Staged Git blob checksum differs.')
        records.extend((entry['mode'] + ' ' + oid + '\t').encode() + os.fsencode(path) + b'\0')
    run_git(root, '-c', 'core.splitIndex=false', 'update-index', '-z', '--index-info', env=env, input=bytes(records))
    with ready.open('rb') as stream:
        os.fsync(stream.fileno())
    if ready.stat().st_dev != gitdir.stat().st_dev:
        error('unsupported_file', 'Git index and staging must be on the same filesystem.')
    return {'before': sha(index) if index.exists() else None, 'after': sha(ready)}


def install_git_index(root, directory, record):
    index = direct_git_directory(root) / 'index'
    ready = directory / 'index.candidate'
    live = sha(index) if index.exists() else None
    staged = sha(ready) if ready.exists() else None
    old, new = record['before'], record['after']
    if live == new and staged == old:
        return
    if (live, staged) != (old, new):
        error('recovery_required', 'Git index changed during publication; recovery copies are retained.')
    if old is None:
        _batch_noreplace(ready, index)
    else:
        _batch_exchange(ready, index)
    _batch_sync_dir(index.parent)
    _batch_sync_dir(directory)


def prepare_commit(root, directory, old, new):
    if old['head'] == new['head']:
        return
    bundle = directory / 'history.bundle'
    if bundle.is_symlink() or not bundle.is_file():
        error('transfer_incomplete', 'The selected commit bundle is missing.')
    # Check the advertised ref before importing. unbundle leaves local refs,
    # FETCH_HEAD, remotes and worktree registration alone.
    refs = run_git(root, 'bundle', 'list-heads', str(bundle)).stdout.splitlines()
    if refs != [(new['head'] + ' refs/relay/export').encode()]:
        error('transfer_incomplete', 'Commit bundle does not advertise the selected commit.')
    run_git(root, 'bundle', 'unbundle', str(bundle))
    if old['head'] and run_git(root, 'merge-base', '--is-ancestor', old['head'], new['head'], check=False).returncode:
        error('conflict', 'Commit history diverged. Review the histories before publishing.')
    validate_history(root, new['head'], read_policy(root)[1], direct_git_directory(root))


def _publish_git_in_place(root, directory, base, proposed):
    state_path = directory / 'journal.json'
    if state_path.exists():
        state = json.loads(state_path.read_text())
        if state['base'] != base or state['proposed'] != proposed:
            error('checkpoint_mismatch', 'Publication journal identity differs.')
    else:
        ops = validate_git_transition(base, proposed)
        check_deletions(ops, check_git_snapshot(root, base))
        verify_incoming(directory, ops)
        prepare_slots(directory, ops)
        prepare_commit(root, directory, base['git'], proposed['git'])
        record = None
        if base['git']['index'] != proposed['git']['index']:
            record = prepare_git_index(root, directory, base['git'], proposed['git'])
        state = {'base': base, 'proposed': proposed, 'operations': ops, 'index': record,
                 'phase': 'files', 'cursor': 0}
        _push_write_json(state_path, state)

    if state['phase'] == 'files':
        publish_files(root, directory, state_path, state, base, state['operations'])
        check_git_snapshot(root, dict(base, entries=proposed['entries']))
        state['phase'] = 'index'
        _push_write_json(state_path, state)
    if state['phase'] == 'index':
        meta, entries, _ = inspect(root)
        new_index = dict(base['git'], index=proposed['git']['index'])
        if entries != proposed['entries'] or meta not in (base['git'], new_index):
            error('recovery_required', 'Workspace changed before index publication.')
        if state['index']:
            install_git_index(root, directory, state['index'])
        check_git_snapshot(root, dict(proposed, git=new_index))
        state['phase'] = 'ref'
        _push_write_json(state_path, state)
    if state['phase'] == 'ref':
        old, new = base['git'], proposed['git']
        if old['head'] != new['head']:
            meta, entries, _ = inspect(root)
            if meta != new or entries != proposed['entries']:
                check_git_snapshot(root, dict(proposed, git=dict(old, index=new['index'])))
                ref = old['branch'] or 'HEAD'
                before = old['head'] or ('0' * len(new['head']))
                run_git(root, '-c', 'core.hooksPath=/dev/null', 'update-ref', '--no-deref', ref, new['head'], before)
        check_git_snapshot(root, proposed)
        state['phase'] = 'published'
        _push_write_json(state_path, state)
    if state['phase'] != 'published':
        error('recovery_required', 'Unknown Git publication phase.')
    check_git_snapshot(root, proposed)


def publish_git(root, directory, base, proposed, *, transfer=None, recovery=None):
    state_path = directory / 'journal.json'
    if state_path.exists():
        state = json.loads(state_path.read_text())
        if state['base'] != base or state['proposed'] != proposed:
            error('checkpoint_mismatch', 'Publication journal identity differs.')
        if not state.get('publication_version'):
            return _publish_git_in_place(root, directory, base, proposed)
    else:
        state = {'base': base, 'proposed': proposed, 'phase': 'building', 'publication_version': 2}
        _push_write_json(state_path, state)

    def build(candidate):
        work = directory / 'private-build'
        if work.exists():
            shutil.rmtree(work)
        work.mkdir(mode=0o700)
        shutil.copytree(directory / 'incoming', work / 'incoming', symlinks=True)
        blobs = directory / 'blobs'
        if blobs.exists():
            shutil.copytree(blobs, work / 'blobs', symlinks=True)
        bundle = directory / 'history.bundle'
        if os.path.lexists(bundle):
            shutil.copy2(bundle, work / 'history.bundle', follow_symlinks=False)
        _publish_git_in_place(candidate, work, base, proposed)
        shutil.rmtree(work)

    if state['phase'] == 'acknowledged' and state.get('recovery_artifact'):
        check_git_snapshot(root, proposed)
        return state['recovery_artifact']
    _publish_tree(root, directory, state_path, state, base, proposed, build, transfer=transfer, recovery=recovery)
    return state.get('recovery_artifact')


def inspect_push(root, workspace_id, request, *, git):
    if git:
        base, proposed = request['base'], request['proposed']
        transfer = proposed['transfer_id']
        endpoint = base['endpoint']
        if (not re.fullmatch(r'[0-9a-f]{32}', transfer)
                or any(item['workspace_id'] != workspace_id or item['source_path'] != str(root) or item['endpoint'] != endpoint
                       for item in (base, proposed))):
            error('checkpoint_mismatch', 'Git handoff identity differs.')
    else:
        identity = _batch_identity(root, workspace_id, request)
        base, proposed, transfer, endpoint = (identity[key] for key in ('base', 'proposed', 'transfer_id', 'endpoint'))
    # Inspection must not acquire a reservation or create a transfer directory.
    directory = Path.home() / '.relay-v0' / 'batch-pushes' / transfer
    journal = directory / 'journal.json'
    current = checkpoint(root, workspace_id, {'action': 'get', 'endpoint': endpoint})
    if current == {'checkpoint': proposed, 'pending': None}:
        return {'status': 'acknowledged', 'transfer_id': transfer, 'rollback_available': False}
    if current['checkpoint'] != base or current['pending'] not in (None, proposed):
        error('checkpoint_mismatch', 'Remote checkpoint differs.')
    status = 'uploading' if git and directory.is_dir() else 'not_started'
    can_rollback = status == 'uploading'
    if journal.is_file():
        state = json.loads(journal.read_text())
        if git:
            if state['base'] != base or state['proposed'] != proposed:
                error('checkpoint_mismatch', 'Publication journal identity differs.')
        elif state['identity'] != identity:
            error('checkpoint_mismatch', 'Publication journal identity differs.')
        status = state['phase']
        record = state.get('exchange')
        if record:
            side = _exchange_side(root, directory / 'previous', record)
            status = {'original': 'prepared', 'replacement': 'published'}[side] if status not in ('rolling_back', 'aborted') else status
        elif not state.get('publication_version') and status != 'uploading':
            status = 'legacy_partial'
        can_rollback = status not in ('legacy_partial', 'acknowledged', 'aborted')
    return {'status': status, 'transfer_id': transfer, 'rollback_available': can_rollback,
            'checkpoint_pending': current['pending'] is not None}


def rollback_push(root, workspace_id, request, *, git):
    # Reviewed merges may have published separately on the desktop.
    if git and 'receiving' in request:
        error('recovery_required', 'Resume reviewed merges through the merge command.')
    status = inspect_push(root, workspace_id, request, git=git)
    transfer = status['transfer_id']
    base, proposed = request['base'], request['proposed']
    endpoint = base['endpoint']
    if status['status'] == 'not_started':
        return {'status': 'ABORTED', 'transfer_id': transfer}
    directory = _batch_directory(transfer)
    state_path = directory / 'journal.json'
    state = json.loads(state_path.read_text()) if state_path.exists() else {}
    if status['status'] == 'aborted':
        artifact_id = state.get('rollback_artifact')
        if artifact_id:
            return {'status': 'ABORTED', 'transfer_id': transfer,
                    **finish_recovery(artifact_id, workspace_id, directory / 'previous', directory / 'incoming',
                                     directory / 'backup', directory / 'dirslots', directory / 'blobs',
                                     directory / 'history.bundle')}
        return {'status': 'ABORTED', 'transfer_id': transfer, 'recovery_path': str(directory)}
    if not status['rollback_available']:
        error('recovery_required', 'Rollback requires a verifiable publication before acknowledgment.')
    with _batch_lock(workspace_id):
        _push_assert_idle(root)
        state = (json.loads(state_path.read_text()) if state_path.exists()
                 else {'base': base, 'proposed': proposed, 'publication_version': 2})
        record = state.get('exchange')
        roots = [root]
        if record:
            _assert_exchange_paths(root, directory)
            roots.append(directory / 'previous')
        with WriterFence(*roots) as fence, checkpoint_fence(workspace_id, fence):
            if record:
                candidate = roots[1]
                side = _exchange_side(root, candidate, record)
                _check_exchange(root, candidate, record, side)
                _authorize_exchange(root, transfer, record)
                state['phase'] = 'rolling_back'
                # Protect the proposed version before exchanging it out of the
                # live workspace. This is idempotent across interrupted rollback.
                artifact_id = state.get('rollback_artifact') or ('vm-' + hashlib.sha256(('rollback:' + transfer).encode()).hexdigest())
                state['rollback_artifact'] = artifact_id
                _push_write_json(state_path, state)
                store = artifacts.ArtifactStore()
                if side == 'replacement':
                    archive_path = store.root / (artifact_id + '.age')
                    if not archive_path.exists():
                        store.admit(artifacts._archive_size(root))
                    seal_recovery(artifact_id, root, workspace_id, 'vm:' + str(root), record['replacement_digest'])
                    fence.check()
                    _workspace_exchange(candidate, root)
                    fence.check(exchanged=True)
                elif side == 'original':
                    # A prior attempt exchanged successfully; complete a missing
                    # seal from the verified proposal now held in the journal.
                    seal_recovery(artifact_id, candidate, workspace_id, 'vm:' + str(root), record['replacement_digest'])
                _batch_sync_dir(root.parent)
                _batch_sync_dir(directory)
                if _exchange_side(root, candidate, record) != 'original':
                    error('recovery_required', 'Workspace rollback could not be verified.')
                _check_exchange(root, candidate, record, 'original')
            _verify_tree(root, base)
            current = checkpoint(root, workspace_id, {'action': 'abort', 'endpoint': endpoint, 'transfer_id': transfer})
            if current != {'checkpoint': base, 'pending': None}:
                error('recovery_required', 'The original checkpoint could not be verified.')
        state['phase'] = 'aborted'
        _push_write_json(state_path, state)
        artifact_id = state.get('rollback_artifact')
        if artifact_id:
            return {'status': 'ABORTED', 'transfer_id': transfer,
                    **finish_recovery(artifact_id, workspace_id, directory / 'previous', directory / 'incoming',
                                     directory / 'backup', directory / 'dirslots', directory / 'blobs',
                                     directory / 'history.bundle')}
        for name in ('previous', 'incoming', 'backup', 'dirslots', 'blobs', 'history.bundle'):
            scratch = directory / name
            if scratch.is_dir() and not scratch.is_symlink():
                shutil.rmtree(scratch, ignore_errors=True)
            else:
                scratch.unlink(missing_ok=True)
        return {'status': 'ABORTED', 'transfer_id': transfer, 'recovery_path': str(directory)}


def git_handoff_remote(root, workspace_id, action, request):
    base, proposed = request['base'], request['proposed']
    transfer, endpoint = proposed['transfer_id'], base['endpoint']
    if (not re.fullmatch(r'[0-9a-f]{32}', transfer) or not re.fullmatch(r'[0-9a-f]{64}', endpoint) or
            any(cp['source_path'] != str(root) or cp['workspace_id'] != workspace_id or cp['endpoint'] != endpoint
                for cp in (base, proposed)) or proposed['parent_id'] != base['transfer_id'] or
            proposed['generation'] != base['generation'] + 1):
        error('checkpoint_mismatch', 'Git handoff identity differs.')
    receiving = request.get('receiving', base)
    identity = {'endpoint': endpoint}
    directory = _batch_directory(transfer)
    with turn_lock(workspace_id, root), _batch_lock(workspace_id):
        current = checkpoint(root, workspace_id, dict(identity, action='get'))
        done = current == {'checkpoint': proposed, 'pending': None}
        if not done and (current['checkpoint'] != base or current['pending'] not in (None, proposed)):
            error('checkpoint_mismatch', 'Remote checkpoint differs.')
        if action == 'git_begin':
            if not (directory / 'journal.json').exists() and not done:
                check_deletions(validate_git_transition(receiving, proposed), check_git_snapshot(root, receiving))
                _push_assert_idle(root)
                directory.mkdir(mode=0o700, exist_ok=True)
                if root.stat().st_dev != directory.stat().st_dev:
                    error('unsupported_file', 'VM workspace and staging must share a filesystem.')
            return {'directory': str(directory), 'upload': not done and not (directory / 'journal.json').exists()}

        pushing = action in ('git_apply', 'git_ack_push')
        if pushing:
            _push_assert_idle(root)
            if not done and action == 'git_apply':
                export = Path.home() / '.relay-v0' / 'exports' / transfer
                export.mkdir(mode=0o700, exist_ok=True)
                _push_write_json(export / 'manifest.json', proposed)
                checkpoint(root, workspace_id, dict(identity, action='prepare', checkpoint=proposed))
                publish_git(root, directory, receiving, proposed, transfer=transfer,
                            recovery=vm_recovery(root, transfer, workspace_id))
                return {'status': 'PUBLISHED', 'recovery_path': str(directory)}
        if not pushing:
            _push_assert_idle(root)
        if not done:
            roots = [root]
            record = None
            if action == 'git_ack_push':
                state = json.loads((directory / 'journal.json').read_text())
                if state.get('publication_version'):
                    if state['phase'] != 'published' or state['proposed'] != proposed:
                        error('recovery_required', 'Verify the published Git tree before acknowledging it.')
                    roots.append(directory / 'previous')
                    record = state['exchange']
                else:
                    roots.append(directory)
            with WriterFence(*roots) as fence, checkpoint_fence(workspace_id, fence):
                check_git_snapshot(root, proposed)
                if record:
                    if _exchange_side(root, roots[1], record) != 'replacement':
                        error('recovery_required', 'The Git workspace exchange could not be verified.')
                    _check_exchange(root, roots[1], record, 'replacement')
                if action == 'git_prepare_pull':
                    checkpoint(root, workspace_id, dict(identity, action='prepare', checkpoint=proposed))
                else:
                    checkpoint(root, workspace_id, dict(identity, action='commit', transfer_id=transfer))
        else:
            check_git_snapshot(root, proposed)
        if pushing:
            journal = directory / 'journal.json'
            state = json.loads(journal.read_text())
            if state.get('recovery_artifact'):
                state['phase'] = 'acknowledged'
                _push_write_json(journal, state)
                retained = finish_recovery(state['recovery_artifact'], workspace_id, directory / 'previous',
                                           directory / 'incoming', directory / 'blobs', directory / 'history.bundle')
                return {'status': 'SUCCESS', 'checkpoint': proposed, **retained}
        return {'status': 'SUCCESS', 'checkpoint': proposed, 'recovery_path': str(directory) if pushing else None}


def _guarded(function):
    def guarded(root, workspace_id, *args, **kwargs):
        with turn_lock(workspace_id, root):
            return function(root, workspace_id, *args, **kwargs)
    return guarded


for _name in ('capture', 'push_one', 'batch_begin', 'batch_apply', 'git_handoff_remote'):
    globals()[_name] = _guarded(globals()[_name])

_original_checkpoint = checkpoint

def checkpoint(root, workspace_id, request):
    if request.get('action') == 'get':
        return _original_checkpoint(root, workspace_id, request)
    with turn_lock(workspace_id, root):
        return _original_checkpoint(root, workspace_id, request)


def handoff_spec(action, request):
    if action == 'checkpoint':
        phase = request.get('action')
        if phase == 'get':
            return None
        kinds = {'begin_import': 'import', 'init': 'import', 'abort_import': 'import', 'begin_pull': 'plain_pull', 'prepare': 'plain_pull',
                 'commit': 'plain_pull', 'abort': 'pull_abort'}
        if phase not in kinds:
            error('invalid_request', 'Unknown checkpoint action.')
        transfer = request.get('transfer_id') or request.get('checkpoint', {}).get('transfer_id', '')
        endpoint, digest, kind = request.get('endpoint', ''), '', kinds[phase]
        terminal = {'init': 'COMPLETED', 'commit': 'COMPLETED', 'abort': 'ABORTED', 'abort_import': 'ABORTED'}.get(phase)
    elif action in ('git_begin', 'git_apply', 'git_ack_push', 'git_prepare_pull', 'git_ack_pull', 'batch_begin', 'batch_apply', 'push_one', 'git_rollback', 'batch_rollback'):
        transfer = request['proposed']['transfer_id']
        endpoint = request['base']['endpoint']
        if action.startswith('git_'):
            kind = 'git_pull' if action in ('git_prepare_pull', 'git_ack_pull') else 'git_push'
        else:
            kind = 'batch_push' if action.startswith('batch_') else 'file_push'
        digest = hashlib.sha256(json.dumps(request, sort_keys=True, separators=(',', ':')).encode()).hexdigest()
        if action in ('git_rollback', 'batch_rollback'):
            terminal = 'ABORTED'
        else:
            terminal = 'COMPLETED' if action in ('git_ack_push', 'git_ack_pull', 'batch_apply', 'push_one') else None
    else:
        return None
    if not re.fullmatch(r'[0-9a-f]{32}', transfer) or not re.fullmatch(r'[0-9a-f]{64}', endpoint):
        error('invalid_request', 'Invalid handoff reservation identity.')
    return HandoffRequest(transfer, kind, endpoint, digest, terminal)


def replay_handoff(root, workspace_id, action, request, spec, state):
    transfer = spec.transfer
    current = checkpoint(root, workspace_id, {'action': 'get', 'endpoint': spec.endpoint})
    if state == 'ABORTED':
        if action in ('git_rollback', 'batch_rollback'):
            return {'status': 'ABORTED', 'transfer_id': transfer}
        if action == 'checkpoint' and request['action'] in ('abort', 'abort_import'):
            return current
        error('recovery_required', 'This transfer was aborted. Start a new transfer.')
    if action in ('git_rollback', 'batch_rollback'):
        error('recovery_required', 'An acknowledged publication cannot be rolled back.')
    proposed = current['checkpoint']
    if not proposed or proposed['transfer_id'] != transfer or current['pending'] is not None:
        error('checkpoint_mismatch', 'The completed transfer is no longer the current checkpoint.')
    if action == 'checkpoint':
        if request['action'] in ('abort', 'abort_import') or request.get('checkpoint', proposed) != proposed:
            error('checkpoint_mismatch', 'The request differs from the completed transfer.')
        return current
    if request['proposed'] != proposed:
        error('checkpoint_mismatch', 'The request differs from the completed transfer.')
    directory = Path.home() / '.relay-v0' / 'batch-pushes' / transfer
    if action == 'git_begin':
        return {'directory': str(directory), 'upload': False}
    if action == 'batch_begin':
        return {'phase': 'acknowledged', 'upload_path': str(directory / 'incoming'), 'transfer_id': transfer}
    recovery_dir = Path.home() / '.relay-v0' / 'pushes' / transfer if action == 'push_one' else directory
    journal = recovery_dir / 'journal.json'
    if journal.is_file():
        artifact_id = json.loads(journal.read_text()).get('recovery_artifact')
        if artifact_id:
            path = artifacts.ArtifactStore().root / (artifact_id + '.age')
            return {'status': 'SUCCESS', 'transfer_id': transfer, 'checkpoint': proposed,
                    'recovery_artifact': artifact_id, 'recovery_path': str(path)}
    if action == 'push_one':
        directory = Path.home() / '.relay-v0' / 'pushes' / transfer
        return {'status': 'SUCCESS', 'transfer_id': transfer, 'checkpoint': proposed, 'recovery_path': str(directory / 'file')}
    return {'status': 'SUCCESS', 'transfer_id': transfer, 'checkpoint': proposed,
            'recovery_path': None if spec.kind == 'git_pull' else str(directory)}


def dispatch_handoff(root, workspace_id, action, request):
    spec = handoff_spec(action, request)
    with turn_lock(workspace_id, root, spec=spec) as reservation:
        if reservation is not None and reservation[0] != 'ACTIVE':
            return replay_handoff(root, workspace_id, action, request, spec, reservation[0])
        export = 'export-' + spec.transfer
        store = artifacts.ArtifactStore()
        try:
            if action == 'git_prepare_pull' or (action == 'checkpoint' and request['action'] in ('begin_import', 'begin_pull', 'prepare')):
                store.mark(export, pending=True)
            if action in ('git_rollback', 'batch_rollback'):
                result = rollback_push(root, workspace_id, request, git=action == 'git_rollback')
            elif action.startswith('git_'):
                result = git_handoff_remote(root, workspace_id, action, request)
            elif action == 'checkpoint' and request['action'] == 'commit':
                with WriterFence(root) as fence, checkpoint_fence(workspace_id, fence):
                    current = checkpoint(root, workspace_id, dict(request, action='get'))
                    if current['pending'] and current['pending']['transfer_id'] == spec.transfer:
                        _verify_tree(root, current['pending'])
                    result = checkpoint(root, workspace_id, request)
            elif action == 'checkpoint':
                result = checkpoint(root, workspace_id, request)
            else:
                result = {'batch_begin': batch_begin, 'batch_apply': batch_apply, 'push_one': push_one}[action](root, workspace_id, request)
        except (OSError, RuntimeError, ValueError, KeyError, TypeError):
            # These initial steps never publish to the workspace or advance the
            # checkpoint. Release only a reservation created by this failed call.
            # A refused abort_import changes nothing either; keeping the reservation it
            # created would block every later handoff of this workspace.
            if reservation == ('ACTIVE', True) and (action in ('git_begin', 'batch_begin') or request.get('action') in ('begin_import', 'begin_pull', 'abort_import')):
                with guard_database(write=True) as connection:
                    connection.execute('DELETE FROM handoff_guards WHERE transfer_id=?', (spec.transfer,))
                if spec.kind in ('import', 'plain_pull', 'git_pull'):
                    store.mark(export, pending=False)
            raise
        if spec.terminal_state and spec.kind in ('import', 'plain_pull', 'git_pull', 'pull_abort'):
            store.mark(export, pending=False)
        if reservation is not None and spec.terminal_state is not None:
            with guard_database(write=True) as connection:
                connection.execute("UPDATE handoff_guards SET state=? WHERE transfer_id=? AND state='ACTIVE'", (spec.terminal_state, spec.transfer))
        return result


# Keep in step with package.json; relay preflight compares it with the CLI.
HELPER_VERSION = '0.1.0-alpha.0'
# Bump when the CLI must refuse older helpers (a behaviour fix the CLI relies
# on, or a request/response change). Protocol 2: typed fence diagnostics with a
# process-scoped descriptor budget, the unbuffered staged-blob fix (#39),
# progress lines, resources, selftest and release identity. Helpers before
# this report no protocol and are treated as protocol 1.
HELPER_PROTOCOL = 2
# Oldest CLI protocol this helper still serves (the CLI sends its own).
MIN_CLI_PROTOCOL = 1
HELPER_CAPABILITIES = ('fence_diagnostics', 'fence_budget', 'hash_staged_blob_unbuffered', 'progress',
                       'release_identity', 'resources', 'selftest')
# VM-side state formats this helper reads and writes.
STATE_SCHEMA = {'sessions_db': 3, 'publication_journal': 2, 'checkpoint': 1, 'export_manifest': 1}
# Files that make up the helper; their digests identify the running build.
HELPER_FILES = ('relay_lib/export_workspace.py', 'relay_lib/artifacts.py', 'deploy/relay-handoff')


def _file_digest(path):
    digest = hashlib.sha256()
    with open(path, 'rb') as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b''):
            digest.update(chunk)
    return digest.hexdigest()


def helper_identity():
    """What the CLI needs to refuse a stale or altered helper before any work."""
    embedded = '__file__' not in globals()
    data = {'schema_version': 1, 'helper_version': HELPER_VERSION, 'helper_protocol': HELPER_PROTOCOL,
            'min_cli_protocol': MIN_CLI_PROTOCOL, 'capabilities': list(HELPER_CAPABILITIES),
            'state_schema': STATE_SCHEMA, 'embedded': embedded}
    if embedded:
        data['release'] = {'integrity': 'embedded'}
        return data
    root = Path(__file__).resolve().parent.parent
    files = {}
    for name in HELPER_FILES:
        try:
            files[name] = _file_digest(root / name)
        except OSError:
            files[name] = None
    data['files_sha256'] = files
    release = {'root': str(root), 'integrity': 'unverified', 'git_sha': None, 'version': None, 'manifest_sha256': None}
    manifest_path = root / 'release-manifest.json'
    try:
        raw = manifest_path.read_bytes()
    except OSError:
        raw = None
    if raw is not None:
        release['manifest_sha256'] = hashlib.sha256(raw).hexdigest()
        try:
            manifest = json.loads(raw)
            listed = manifest['files']
            release.update(git_sha=manifest.get('git_sha'), version=manifest.get('version'),
                           helper_protocol=manifest.get('helper_protocol'))
            mismatched = []
            for name, expected in sorted(listed.items()):
                if '..' in name.split('/') or name.startswith('/'):
                    raise ValueError('unsafe manifest path')
                try:
                    actual = files[name] if name in files else _file_digest(root / name)
                except OSError:
                    actual = None
                if actual != expected:
                    mismatched.append(name)
            if manifest.get('helper_protocol') not in (None, HELPER_PROTOCOL) or manifest.get('version') not in (None, HELPER_VERSION):
                mismatched.append('release-manifest.json')
            release['integrity'] = 'mismatch' if mismatched else 'verified'
            if mismatched:
                release['mismatched'] = mismatched[:10]
        except (ValueError, KeyError, TypeError, AttributeError):
            release['integrity'] = 'mismatch'
            release['mismatched'] = ['release-manifest.json']
    data['release'] = release
    entry = os.environ.get('RELAY_HANDOFF_ENTRY')
    if entry and os.path.isabs(entry):
        data['entrypoint'] = entry
    return data


def selftest():
    """Side-effect-free health check of this helper build (used before switching to it).

    Runs the issue #39 regression through this build's hash_staged_blob in a
    private temporary repository, and reports whether leases work there.
    """
    checks = {}
    with tempfile.TemporaryDirectory(prefix='relay-selftest-') as scratch:
        scratch = Path(scratch)
        repo = scratch / 'repo'
        repo.mkdir()
        clean = {k: v for k, v in os.environ.items() if not k.startswith('GIT_')}
        clean.update(GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL='/dev/null', GIT_TERMINAL_PROMPT='0')
        initialized = subprocess.run(['git', 'init', '-q', '--object-format=sha1', str(repo)], env=clean,
                                     stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        if initialized.returncode:
            error('selftest_failed', 'git init failed in a temporary directory.')
        data = b'relay helper selftest: staged blob longer than the 43-byte LFS probe\n' * 64
        blob = scratch / 'blob'
        blob.write_bytes(data)
        with os.fdopen(os.open(blob, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb', buffering=0) as stream:
            stream.read(43)  # the same probe prepare_git_index performs before hashing
            try:
                oid = hash_staged_blob(repo, stream)
            except RuntimeError as exc:
                error('selftest_failed', 'hash_staged_blob failed (issue #39 regression): ' + str(exc)[:200])
        expected = hashlib.sha1(b'blob ' + str(len(data)).encode() + b'\0' + data).hexdigest()
        if oid != expected:
            error('selftest_failed', 'hash_staged_blob returned the wrong object ID (issue #39 regression).')
        checks['hash_staged_blob'] = 'ok'
        fenced = scratch / 'fenced'
        fenced.mkdir()
        (fenced / 'file').write_bytes(b'x')
        try:
            with WriterFence(fenced) as fence:
                fence.check()
            checks['writer_fence'] = 'ok'
        except RelayError as exc:
            checks['writer_fence'] = exc.reason or exc.code  # informational: /tmp may differ from workspaces
    return {'schema_version': 1, 'status': 'ok', 'helper_protocol': HELPER_PROTOCOL, 'checks': checks}


def resources(root, workspace_id):
    """Read-only count of what a capture or publication fence would pin."""
    PROGRESS.phase('scan')
    budget = fence_budget(_capture_roots(root), limit=2_000_000, seconds=60)
    # Publication fences the live tree and its full candidate copy together.
    publication = 2 * budget['files'] + budget['open_descriptors'] + FENCE_FD_HEADROOM
    hard = budget['hard_limit']
    budget['publication_required_descriptors'] = publication
    budget['publication_verdict'] = ('ok' if budget['soft_limit'] is None or publication <= budget['soft_limit'] else
                                     'raise' if hard is None or publication <= hard else 'insufficient')
    return {'schema_version': 1, 'workspace_id': workspace_id, 'fence': budget}


def os_failure(exc):
    """Type an OSError that no handler claimed.

    Before this, str(OSError) reached the reply: '[Errno 28] No space left on device'
    became the generic capture_failed, and an OSError with a filename put the errno
    text in 'error' and a VM path in 'message'. The code stays capture_failed (older
    CLIs know it); 'reason' and the errno name tell the cause apart. No path is sent.
    """
    name = errno.errorcode.get(exc.errno, 'unknown') if isinstance(exc.errno, int) else 'unknown'
    if exc.errno in (errno.ENOSPC, errno.EDQUOT):
        return RelayError('capture_failed', 'The VM account ran out of disk space (or disk quota) during this Relay operation. '
                          'Next step: free space on the VM (check with `df -h ~` there), then retry.', 'disk_full', {'errno': name})
    return RelayError('capture_failed', 'The VM helper hit an operating-system error (%s). Check permissions, disk space and '
                      'dependencies on the VM, then retry.' % name, 'os_error', {'errno': name})


def _request_transfer(request):
    if not isinstance(request, dict):
        return None
    proposed = request.get('proposed')
    checkpoint_request = request.get('checkpoint')
    return (request.get('transfer_id') or (proposed.get('transfer_id') if isinstance(proposed, dict) else None)
            or (checkpoint_request.get('transfer_id') if isinstance(checkpoint_request, dict) else None))


def _load_request():
    request = json.load(sys.stdin)
    PROGRESS.transfer(_request_transfer(request))
    return request


def main():
    try:
        workspace_id, action = sys.argv[1:3]
        if workspace_id == '--classify' and len(sys.argv) >= 4:
            rules = read_policy(Path(action))[1]
            print(json.dumps([relayignore_disposition(path, rules) for path in sys.argv[3:]]))
            return
        if '--progress' in sys.argv[3:]:
            PROGRESS.enable()
        controller = controller_directory()
        if '__file__' not in globals() and ((controller / 'sessions-required').exists() or (controller / 'sessions/sessions.sqlite').exists()):
            # Do not let a desktop-supplied helper choose the policy on a managed VM.
            # Read/validate the store first so damage still reports the recovery error.
            with guard_database():
                error('helper_upgrade_required', 'Install or configure the VM-side Relay handoff helper before connecting this CLI.')
        if action == 'list':
            print(json.dumps({'schema_version': 1, 'workspaces': [{'id': hashlib.sha256(os.fsencode(str(root))).hexdigest()[:16], 'name': root.name} for root in workspace_roots()]}, ensure_ascii=True))
            return
        if action == 'version':
            print(json.dumps(helper_identity(), ensure_ascii=True))
            return
        if action == 'selftest':
            print(json.dumps(selftest(), ensure_ascii=True))
            return
        root = resolve_workspace(workspace_id)
        if action in ('git_begin', 'git_apply', 'git_ack_push', 'git_prepare_pull', 'git_ack_pull', 'batch_begin', 'batch_apply', 'push_one', 'checkpoint', 'git_rollback', 'batch_rollback'):
            request = _load_request()
            PROGRESS.phase({'git_apply': 'publish', 'batch_apply': 'publish', 'push_one': 'publish', 'git_begin': 'stage',
                            'batch_begin': 'stage', 'git_rollback': 'publish', 'batch_rollback': 'publish'}.get(action, 'checkpoint'))
            result = (checkpoint(root, workspace_id, request) if action == 'checkpoint' and request.get('action') == 'get'
                      else dispatch_handoff(root, workspace_id, action, request))
        elif action in ('batch_inspect', 'git_inspect'):
            result = inspect_push(root, workspace_id, _load_request(), git=action == 'git_inspect')
        elif action == 'export_manifest':
            result = export_manifest(root, workspace_id, _load_request())
        elif action == 'resources':
            result = resources(root, workspace_id)
        elif action in ('preview', 'git_preview'):
            PROGRESS.phase('scan')
            if action == 'git_preview':
                direct_git_directory(root)
            git, entries, exclusions = inspect(root)
            _, rules = read_policy(root)
            affected = {}
            for item in entries:
                disposition = relayignore_disposition(item['path'], rules)
                if disposition != 'transfer': affected[item['path']] = disposition
            affected.update({path: 'exclude' for path in exclusions})
            result = {'schema_version': 1, 'workspace_id': workspace_id, 'source_path': str(root), 'name': root.name, 'git': git, 'entries': entries, 'policy_rules': rules, 'policy_dispositions': affected, 'estimated_files': sum(x['type'] == 'file' for x in entries), 'estimated_bytes': sum(x.get('size', 0) for x in entries), 'exclusions': exclusions, 'excluded_entries': len(exclusions), 'blockers': [], 'limitations': ['Live-tree estimates; pause independent writers during capture.', 'Symlinks, nested repositories and Git attributes are not supported.', 'Git-ignored files, secrets, keys and database files are included; stop database writers or provide a consistent backup.']}
        elif action == 'artifact_list':
            result = {'artifacts': artifacts.ArtifactStore().list(workspace_id)}
        elif action == 'artifact_cleanup':
            result = artifacts.ArtifactStore().cleanup(workspace_id)
        elif action == 'artifact_stream':
            artifact_id = json.load(sys.stdin)['artifact_id']
            if not isinstance(artifact_id, str) or not artifact_id.startswith('vm-'):
                error('invalid_request', 'Only VM recovery copies can be restored.')
            try:
                artifacts.ArtifactStore().stream(artifact_id, workspace_id, sys.stdout.fileno())
            except (OSError, RuntimeError, ValueError) as exc:
                print(str(exc), file=sys.stderr)
                sys.exit(1)
            return
        elif action == 'policy':
            result = {'digest': read_policy(root)[0]}
        elif action == 'git_capture':
            request = json.load(sys.stdin)
            with turn_lock(workspace_id, root):
                direct_git_directory(root)
                _push_assert_idle(root)
                against = request.get('against')
                if against:
                    current = checkpoint(root, workspace_id, {'action': 'get', 'endpoint': against['endpoint']})
                    if current != {'checkpoint': against, 'pending': None}:
                        error('checkpoint_mismatch', 'The requested delta baseline differs.')
                manifest, path = capture(root, workspace_id, include_history=request['include_history'], against=against,
                                         recipient=request.get('recipient'))
            result = export_manifest(root, workspace_id, {'transfer_id': manifest['transfer_id']})
        elif action == 'capture':
            with turn_lock(workspace_id, root):
                request = json.loads(sys.stdin.read() or '{}')
                manifest, path = capture(root, workspace_id, recipient=request.get('recipient'))
            result = export_manifest(root, workspace_id, {'transfer_id': manifest['transfer_id']})
        else: error('invalid_request', 'Unknown operation.')
        print(json.dumps(result, ensure_ascii=True))
    except Exception as exc:
        if isinstance(exc, OSError):
            exc = os_failure(exc)
        message = str(exc)
        code, sep, detail = message.partition(': ')
        if not sep: code, detail = 'capture_failed', 'Capture failed; check permissions, disk space and dependencies.'
        reply = {'error': code, 'message': detail}
        if isinstance(exc, RelayError) and exc.reason:
            reply.update(reason=exc.reason, details=exc.details)
        if PROGRESS.transfer_id:
            reply['transfer_id'] = PROGRESS.transfer_id
        print(json.dumps(reply, ensure_ascii=True))
        sys.exit(1)
    finally:
        PROGRESS.stop()


if __name__ == '__main__': main()
