#!/usr/bin/env python3
"""Release manifests and atomic, versioned upgrade/rollback of the VM helper link.

The VM runs the handoff helper through one symlink, by default
``~/.relay-v0/bin/relay-handoff``, that points at a release's
``deploy/relay-handoff``. This module:

* builds ``release-manifest.json`` at pack/release time (``manifest``);
* reports the link, its target's identity and candidate releases (``status``);
* switches the link to a verified release (``upgrade RELEASE_DIR``), refusing
  while a transfer holds a workspace lock, keeping the previous target in
  ``relay-handoff.previous`` for ``rollback``.

It uses only the standard library and never imports the rest of Relay, so the
desktop CLI can run it on the VM with ``python3 -c`` even when the installed
helper is stale. Nothing here prints file contents, environment values or keys.
"""
import argparse
import ast
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import time

# The CLI refuses helpers below this protocol (see export_workspace.HELPER_PROTOCOL).
MIN_HELPER_PROTOCOL = 2
# Protocol this CLI speaks; a helper may demand a minimum (min_cli_protocol).
CLI_PROTOCOL = 2
MANIFEST_NAME = 'release-manifest.json'
ENTRY = 'deploy/relay-handoff'
HELPER_SOURCE = 'relay_lib/export_workspace.py'
PROBE_TIMEOUT = 120


class ReleaseError(Exception):
    def __init__(self, code, message, **details):
        super().__init__(code + ': ' + message)
        self.code, self.message, self.details = code, message, details


def sha256_file(path):
    digest = hashlib.sha256()
    with open(path, 'rb') as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b''):
            digest.update(chunk)
    return digest.hexdigest()


def helper_constants(source):
    """Read HELPER_VERSION, HELPER_PROTOCOL and STATE_SCHEMA without executing the file."""
    found = {}
    try:
        tree = ast.parse(Path(source).read_text())
    except (OSError, SyntaxError, ValueError):
        return found
    for node in tree.body:
        if isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name):
            name = node.targets[0].id
            if name in ('HELPER_VERSION', 'HELPER_PROTOCOL', 'STATE_SCHEMA'):
                try:
                    found[name] = ast.literal_eval(node.value)
                except ValueError:
                    pass
    return found


def shipped_files(root):
    """The package 'files' list (expanded), which includes the helper entry point."""
    package = json.loads((Path(root) / 'package.json').read_text())
    names = set()
    for item in package.get('files', []):
        path = Path(root) / item
        if path.is_dir():
            names.update(p.relative_to(root).as_posix() for p in path.rglob('*') if p.is_file())
        elif path.is_file():
            names.add(item)
    names.discard(MANIFEST_NAME)
    return package, sorted(names)


def build_manifest(root, source=None):
    """Describe one release: version, Git SHA, protocol, state schema and file digests."""
    root = Path(root)
    package, names = shipped_files(root)
    constants = helper_constants(root / HELPER_SOURCE)
    git_sha, dirty = None, None
    checkout = Path(source or root)
    try:
        head = subprocess.run(['git', '-C', str(checkout), 'rev-parse', 'HEAD'], capture_output=True, text=True, timeout=30)
        if head.returncode == 0:
            git_sha = head.stdout.strip()
            status = subprocess.run(['git', '-C', str(checkout), 'status', '--porcelain', '--', *names],
                                    capture_output=True, text=True, timeout=30)
            dirty = bool(status.stdout.strip()) if status.returncode == 0 else None
    except (OSError, subprocess.SubprocessError):
        pass
    return {
        'schema_version': 1, 'name': package.get('name'), 'version': package.get('version'),
        'git_sha': git_sha, 'git_dirty': dirty,
        'helper_protocol': constants.get('HELPER_PROTOCOL'), 'helper_version': constants.get('HELPER_VERSION'),
        'state_schema': constants.get('STATE_SCHEMA'),
        'files': {name: sha256_file(root / name) for name in names},
    }


# ---------------------------------------------------------------- VM side

def default_link():
    return Path.home() / '.relay-v0' / 'bin' / 'relay-handoff'


def _environment(link):
    """VM-owned settings beside the link (only the controller path is used)."""
    values = {}
    try:
        lines = (link.parent / 'relay-handoff.env').read_text().splitlines()
    except (OSError, UnicodeDecodeError):
        return values
    for line in lines:
        line = line.strip()
        if line.startswith('export '):
            line = line[7:].strip()
        key, sep, value = line.partition('=')
        if sep and re.fullmatch(r'[A-Z_][A-Z0-9_]*', key):
            values[key] = value.strip().strip('"\'')
    return values


def _link_state(link):
    try:
        info = link.lstat()
    except FileNotFoundError:
        return 'missing', None
    if stat.S_ISLNK(info.st_mode):
        target = os.readlink(link)
        if not os.path.isabs(target):
            target = os.path.normpath(os.path.join(str(link.parent), target))
        return 'symlink', target
    return 'file', None


def release_root(target):
    """RELEASE for a target RELEASE/deploy/relay-handoff, else None."""
    path = Path(os.path.realpath(target))
    if path.name == 'relay-handoff' and path.parent.name == 'deploy':
        return path.parent.parent
    return None


def probe(target, action):
    """Run '<target> _ action' and parse its JSON; never raises for a bad helper."""
    try:
        done = subprocess.run([str(target), '_', action], stdin=subprocess.DEVNULL, capture_output=True,
                              timeout=PROBE_TIMEOUT, env={k: v for k, v in os.environ.items() if not k.startswith('RELAY_')})
    except (OSError, subprocess.SubprocessError) as exc:
        return {'error': 'probe_failed', 'message': type(exc).__name__}
    try:
        data = json.loads(done.stdout)
    except ValueError:
        return {'error': 'probe_failed', 'message': 'no JSON reply (exit %d)' % done.returncode}
    return data if isinstance(data, dict) else {'error': 'probe_failed', 'message': 'unexpected reply'}


def summary(identity):
    if not isinstance(identity, dict):
        return None
    if 'error' in identity:
        return {'error': identity.get('error')}
    release = identity.get('release') if isinstance(identity.get('release'), dict) else {}
    return {'helper_version': identity.get('helper_version'), 'helper_protocol': identity.get('helper_protocol'),
            'git_sha': release.get('git_sha'), 'integrity': release.get('integrity'), 'root': release.get('root')}


def _unsafe_permissions(paths):
    problems = []
    uid = os.getuid()
    for path in paths:
        try:
            info = os.stat(path)
        except OSError:
            problems.append(str(path) + ' is missing')
            continue
        if info.st_mode & stat.S_IWOTH:
            problems.append(str(path) + ' is world-writable')
        if info.st_uid not in (0, uid):
            problems.append(str(path) + ' is owned by another user')
    return problems


def candidates(current_root, releases=None, limit=50):
    """Sibling release directories with their (statically read) helper protocol."""
    parents = [Path(releases)] if releases else ([current_root.parent] if current_root else [])
    found = []
    for parent in parents:
        try:
            children = sorted(parent.iterdir())[:500]
        except OSError:
            continue
        for child in children:
            if not (child / ENTRY).is_file() or not (child / HELPER_SOURCE).is_file():
                continue
            constants = helper_constants(child / HELPER_SOURCE)
            try:
                modified = int((child / HELPER_SOURCE).stat().st_mtime)
            except OSError:
                modified = 0
            found.append({'release': str(child), 'helper_protocol': constants.get('HELPER_PROTOCOL'),
                          'helper_version': constants.get('HELPER_VERSION'),
                          'manifest': (child / MANIFEST_NAME).is_file(), 'modified': modified,
                          'current': current_root is not None and child.resolve() == current_root.resolve()})
    found.sort(key=lambda item: (-(item['helper_protocol'] or 0), -item['modified'], item['release']))
    return found[:limit]


def status(link, releases=None):
    kind, target = _link_state(link)
    root = release_root(target) if target else None
    result = {'schema_version': 1, 'link': str(link), 'kind': kind, 'target': target,
              'release': str(root) if root else None, 'min_helper_protocol': MIN_HELPER_PROTOCOL}
    if kind != 'missing':
        result['identity'] = summary(probe(link, 'version'))
    previous_kind, previous = _link_state(link.with_name(link.name + '.previous'))
    result['previous'] = previous if previous_kind == 'symlink' else None
    result['candidates'] = candidates(root, releases)
    result['active_transfers'] = active_locks(link)
    return result


def _lock_paths(link):
    home = Path.home()
    controller = Path(_environment(link).get('RELAY_CONTROLLER_STATE_DIR') or home / '.relay-v0' / 'controller')
    paths = []
    for directory in (home / '.relay-v0' / 'exports', controller / 'handoff-locks'):
        try:
            paths += sorted(p for p in directory.iterdir() if p.suffix == '.lock')
        except OSError:
            pass
    return paths


def active_locks(link):
    """Names of transfer/turn locks another process holds right now (read-only probe)."""
    busy = []
    for path in _lock_paths(link):
        try:
            fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
        except OSError:
            continue
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            fcntl.flock(fd, fcntl.LOCK_UN)
        except BlockingIOError:
            busy.append(path.name)
        finally:
            os.close(fd)
    return busy


class Drain:
    """Hold every existing transfer and turn lock while the link changes.

    Captures, pushes and chat turns take these locks (export locks and the
    controller's handoff locks, including workspace-hierarchy.lock), so while
    they are held here no transfer can start, and one already running makes
    the upgrade refuse instead of swapping code underneath it.
    """

    def __init__(self, link):
        self.link, self.fds = link, []

    def __enter__(self):
        busy = []
        for path in _lock_paths(self.link):
            try:
                fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
            except OSError:
                continue
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                self.fds.append(fd)
            except BlockingIOError:
                busy.append(path.name)
                os.close(fd)
        if busy:
            self.__exit__()
            raise ReleaseError('transfers_active', 'A transfer or Relay turn is running (%s). Let it finish or resume it, '
                               'then retry the helper upgrade.' % ', '.join(sorted(busy)[:5]), locks=sorted(busy))
        return self

    def __exit__(self, *_):
        for fd in self.fds:
            os.close(fd)
        self.fds = []


def _sync_directory(path):
    fd = os.open(path, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def _point(link, target):
    """Atomically make link a symlink to target (rename over the old entry)."""
    temporary = link.with_name('.%s.relay-tmp-%d' % (link.name, os.getpid()))
    try:
        os.unlink(temporary)
    except FileNotFoundError:
        pass
    os.symlink(str(target), temporary)
    try:
        os.replace(temporary, link)
    except BaseException:
        os.unlink(temporary)
        raise
    _sync_directory(link.parent)


def _record(link, entry):
    history = link.with_name(link.name + '.history')
    fd = os.open(history, os.O_WRONLY | os.O_APPEND | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    try:
        os.write(fd, (json.dumps(dict(entry, at=int(time.time())), sort_keys=True) + '\n').encode())
    finally:
        os.close(fd)


def verify_release(release):
    """Check a release can serve as the helper: layout, permissions, identity, selftest."""
    raw = Path(release)
    if not raw.is_absolute():
        raise ReleaseError('invalid_release', 'RELEASE_DIR must be an absolute path on the VM.')
    root = Path(os.path.realpath(raw))
    entry = root / ENTRY
    if not root.is_dir() or not entry.is_file() or not (root / HELPER_SOURCE).is_file():
        raise ReleaseError('invalid_release', '%s is not a Relay release (needs %s and %s).' % (root, ENTRY, HELPER_SOURCE))
    if not os.access(entry, os.X_OK):
        raise ReleaseError('invalid_release', '%s is not executable.' % entry)
    problems = _unsafe_permissions([root, root / 'deploy', root / 'relay_lib', entry, root / HELPER_SOURCE,
                                    root / 'relay_lib' / 'artifacts.py'])
    if problems:
        raise ReleaseError('unsafe_release', 'Refusing a release others could modify: ' + '; '.join(problems[:3]) + '.')
    identity = probe(entry, 'version')
    if 'error' in identity:
        raise ReleaseError('release_unhealthy', 'The release helper did not report its identity (%s).' % identity.get('error'))
    protocol = identity.get('helper_protocol')
    if not isinstance(protocol, int) or protocol < MIN_HELPER_PROTOCOL:
        raise ReleaseError('release_too_old', 'The release helper speaks protocol %s; protocol %d or newer is required.'
                           % (protocol if protocol is not None else 'none (pre-handshake)', MIN_HELPER_PROTOCOL))
    release_info = identity.get('release') or {}
    if release_info.get('integrity') not in ('verified', 'unverified'):
        raise ReleaseError('release_integrity', 'The release files do not match its %s (%s).'
                           % (MANIFEST_NAME, ', '.join(release_info.get('mismatched', [])[:5]) or 'unreadable'))
    health = probe(entry, 'selftest')
    if health.get('status') != 'ok':
        raise ReleaseError('release_unhealthy', 'The release helper failed its selftest (%s).' % (health.get('message') or health.get('error')))
    return root, identity, health


def upgrade(link, release, dry_run=False):
    root, identity, health = verify_release(release)
    target = root / ENTRY
    kind, current = _link_state(link)
    if kind == 'file':
        raise ReleaseError('link_not_symlink', '%s is a regular file, not a release link. Move it aside first.' % link)
    current_identity = probe(link, 'version') if kind == 'symlink' else {}
    old_schema = current_identity.get('state_schema') if isinstance(current_identity.get('state_schema'), dict) else {}
    new_schema = identity.get('state_schema') if isinstance(identity.get('state_schema'), dict) else {}
    downgraded = sorted(key for key, value in old_schema.items()
                        if isinstance(value, int) and isinstance(new_schema.get(key), int) and new_schema[key] < value)
    if downgraded:
        raise ReleaseError('state_schema_downgrade', 'The release writes older VM state formats (%s) than the current helper. '
                           'Use --rollback-helper to return to a previous release instead.' % ', '.join(downgraded))
    plan = {'schema_version': 1, 'link': str(link), 'from': current, 'to': str(target),
            'identity': summary(identity), 'selftest': health.get('checks'),
            'warnings': ([] if (identity.get('release') or {}).get('integrity') == 'verified'
                         else ['The release has no %s; its files were checked by running it, not by digest.' % MANIFEST_NAME])}
    if current is not None and os.path.realpath(current) == str(target):
        return dict(plan, status='UNCHANGED')
    if dry_run:
        return dict(plan, status='PLANNED', active_transfers=active_locks(link))
    link.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with Drain(link):
        if current is not None:
            _point(link.with_name(link.name + '.previous'), current)
        _point(link, target)
        after = probe(link, 'version')
        landed = (after.get('release') or {}).get('root')
        if 'error' in after or landed != str(root):
            if current is not None:
                _point(link, current)
            else:
                os.unlink(link)
            raise ReleaseError('upgrade_failed', 'The switched helper did not answer as the new release; the previous link was restored.')
        _record(link, {'action': 'upgrade', 'from': current, 'to': str(target)})
    return dict(plan, status='UPGRADED', previous=current)


def rollback(link, dry_run=False):
    previous_link = link.with_name(link.name + '.previous')
    kind, previous = _link_state(previous_link)
    if kind != 'symlink':
        raise ReleaseError('no_previous_release', 'There is no previous helper release to roll back to (%s).' % previous_link)
    if not os.access(previous, os.X_OK):
        raise ReleaseError('invalid_release', 'The previous helper %s is no longer executable.' % previous)
    current_kind, current = _link_state(link)
    if current_kind == 'file':
        raise ReleaseError('link_not_symlink', '%s is a regular file, not a release link. Move it aside first.' % link)
    identity = probe(previous, 'version')
    plan = {'schema_version': 1, 'link': str(link), 'from': current, 'to': previous, 'identity': summary(identity)}
    if dry_run:
        return dict(plan, status='PLANNED', active_transfers=active_locks(link))
    with Drain(link):
        if current is not None:
            _point(previous_link, current)
        _point(link, previous)
        _record(link, {'action': 'rollback', 'from': current, 'to': previous})
    warnings = []
    protocol = identity.get('helper_protocol')
    if not isinstance(protocol, int) or protocol < MIN_HELPER_PROTOCOL:
        warnings.append('The restored helper is older than this CLI supports; transfers will be refused until it is upgraded again.')
    return dict(plan, status='ROLLED_BACK', previous=current, warnings=warnings)


def main(argv=None):
    parser = argparse.ArgumentParser(prog='helper_release')
    sub = parser.add_subparsers(dest='command', required=True)
    build = sub.add_parser('manifest', help='write release-manifest.json for a release tree')
    build.add_argument('--root', default='.')
    build.add_argument('--source', help='Git checkout to read the commit from (default: --root)')
    build.add_argument('--out')
    for name in ('status', 'upgrade', 'rollback'):
        command = sub.add_parser(name)
        if name == 'upgrade':
            command.add_argument('release')
        command.add_argument('--link')
        command.add_argument('--json', action='store_true')
        if name != 'status':
            command.add_argument('--dry-run', action='store_true')
        else:
            command.add_argument('--releases')
    args = parser.parse_args(argv)
    try:
        if args.command == 'manifest':
            manifest = build_manifest(args.root, args.source)
            text = json.dumps(manifest, indent=2, sort_keys=True) + '\n'
            if args.out:
                Path(args.out).write_text(text)
            else:
                sys.stdout.write(text)
            return 0
        link = Path(args.link) if args.link else default_link()
        if not link.is_absolute():
            raise ReleaseError('invalid_link', '--link must be an absolute path.')
        if args.command == 'status':
            result = status(link, args.releases)
        elif args.command == 'upgrade':
            result = upgrade(link, args.release, args.dry_run)
        else:
            result = rollback(link, args.dry_run)
    except ReleaseError as exc:
        print(json.dumps({'schema_version': 1, 'error': exc.code, 'message': exc.message, **exc.details}))
        return 1
    except OSError as exc:
        print(json.dumps({'schema_version': 1, 'error': 'helper_release_failed', 'message': '%s (%s)' % (type(exc).__name__, exc.strerror)}))
        return 1
    print(json.dumps(result, sort_keys=True))
    return 0


if __name__ == '__main__':
    sys.exit(main())
