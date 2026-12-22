#!/usr/bin/env python3
"""Resolve which VM (SSH alias) Relay talks to, in one place.

Order: explicit --vm, then RELAY_VM, then the saved default profile, then the legacy alias
`relay-v0` when it is a real SSH Host block (or Lima instance). Otherwise the caller gets a
typed VmProfileError that lists candidate aliases and the exact `relay vm use ALIAS` command.
Nothing here opens a network connection unless `use --check` is asked for."""
import argparse
import glob
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

LEGACY_ALIAS = 'relay-v0'


class VmProfileError(Exception):
    def __init__(self, code, message, candidates=()):
        super().__init__(message)
        self.code, self.message, self.candidates = code, message, list(candidates)


def config_dir():
    base = os.environ.get('XDG_CONFIG_HOME')
    return (Path(base) if base else Path.home() / '.config') / 'relay'


def profile_path():
    return config_dir() / 'profile.json'


def _valid_alias(alias):
    return (isinstance(alias, str) and alias != '' and not alias.startswith('-') and len(alias) <= 128
            and all(c.isalnum() or c in '._-@:' for c in alias))


def _ssh_config_files(path, seen, depth=0):
    """Yield (file, lines) for a config and its Include'd files (read-only)."""
    path = Path(path)
    try:
        real = path.resolve()
        if real in seen or depth > 5: return
        seen.add(real)
        lines = path.read_text(errors='replace').splitlines()
    except OSError:
        return
    yield path, lines
    for line in lines:
        parts = line.split(None, 1)
        if len(parts) == 2 and parts[0].lower() == 'include':
            for pattern in parts[1].split():
                pattern = os.path.expanduser(pattern)
                if not os.path.isabs(pattern): pattern = str(Path.home() / '.ssh' / pattern)
                for match in sorted(glob.glob(pattern)):
                    yield from _ssh_config_files(match, seen, depth + 1)


def ssh_host_aliases():
    """Concrete Host aliases from ~/.ssh/config (wildcards and negations skipped)."""
    found = []
    for _, lines in _ssh_config_files(Path.home() / '.ssh' / 'config', set()):
        for line in lines:
            line = line.split('#', 1)[0].strip()
            parts = line.replace('=', ' ', 1).split() if line.lower().startswith('host=') else line.split()
            if len(parts) >= 2 and parts[0].lower() == 'host':
                for alias in parts[1:]:
                    if not any(c in alias for c in '*?!') and _valid_alias(alias) and alias not in found:
                        found.append(alias)
    return found


def lima_instances():
    root = Path.home() / '.lima'
    try:
        return sorted(p.name for p in root.iterdir() if (p / 'ssh.config').is_file() and _valid_alias(p.name))
    except OSError:
        return []


def candidates():
    return ssh_host_aliases() + [name for name in lima_instances() if name not in ssh_host_aliases()]


def is_configured(alias):
    """True when the alias is a real Host block or a Lima instance (not just an unknown name)."""
    return alias in ssh_host_aliases() or alias in lima_instances()


def _ssh_g(alias):
    try:
        done = subprocess.run(['ssh', '-G', alias], capture_output=True, text=True, timeout=10)
    except (OSError, subprocess.SubprocessError):
        return {}
    values = {}
    for line in done.stdout.splitlines():
        key, _, value = line.partition(' ')
        values.setdefault(key.lower(), value.strip())
    return values


def check_host_key(alias):
    """Offline check: some known_hosts file already has a key for the alias's host. Returns an error text or None."""
    if alias in lima_instances():
        return None  # Lima pins its own key in the instance ssh.config.
    values = _ssh_g(alias)
    host = values.get('hostkeyalias') or values.get('hostname') or alias
    port = values.get('port', '22')
    files = values.get('userknownhostsfile', '~/.ssh/known_hosts').split() + values.get('globalknownhostsfile', '').split()
    names = [host] if port == '22' else ['[%s]:%s' % (host, port), host]
    for file in files:
        file = os.path.expanduser(file)
        if not os.path.isfile(file): continue
        for name in names:
            try:
                done = subprocess.run(['ssh-keygen', '-F', name, '-f', file], capture_output=True, text=True, timeout=10)
            except (OSError, subprocess.SubprocessError):
                continue
            if done.returncode == 0 and done.stdout.strip(): return None
    return ('no known_hosts entry for %s. Verify the host fingerprint out of band and add it '
            '(for example with `relay setup-host ... --fingerprint SHA256:...`) before using this alias.' % host)


def validate(alias):
    if not _valid_alias(alias):
        raise VmProfileError('vm_invalid', 'Invalid VM alias: %r.' % (alias,))
    if not is_configured(alias):
        values = _ssh_g(alias)
        host = values.get('hostname')
        if not host or host == alias:
            raise VmProfileError('vm_not_configured', 'No SSH Host block found for "%s" in ~/.ssh/config.%s' % (alias, _hint()), candidates())
    problem = check_host_key(alias)
    if problem: raise VmProfileError('vm_host_key_unknown', problem)
    return alias


def _hint(found=None):
    found = candidates() if found is None else found
    if not found:
        return (' No usable Host aliases were found. Create one with `relay setup-host --vm ALIAS --host H --port P --user U '
                '--identity PATH --fingerprint SHA256:...`, then run `relay vm use ALIAS`.')
    return (' Candidate aliases: %s. Choose one with `relay vm use ALIAS`, for example `relay vm use %s`.' % (', '.join(found), found[0]))


def load_default():
    try:
        data = json.loads(profile_path().read_text())
    except (OSError, ValueError):
        return None
    alias = data.get('vm') if isinstance(data, dict) else None
    return alias if _valid_alias(alias) else None


def save_default(alias):
    validate(alias)
    directory = config_dir()
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    descriptor, temporary = tempfile.mkstemp(prefix='.profile-', dir=directory)
    try:
        with os.fdopen(descriptor, 'w') as stream:
            json.dump({'schema_version': 1, 'vm': alias}, stream); stream.write('\n')
            stream.flush(); os.fsync(stream.fileno())
        os.chmod(temporary, 0o600)
        os.replace(temporary, profile_path())
    except BaseException:
        try: os.unlink(temporary)
        except OSError: pass
        raise
    return alias


def resolve_vm(explicit=None):
    if explicit: return explicit
    env = os.environ.get('RELAY_VM')
    if env: return env
    saved = load_default()
    if saved: return saved
    if is_configured(LEGACY_ALIAS): return LEGACY_ALIAS
    found = candidates()
    if len(found) > 1:
        raise VmProfileError('vm_ambiguous', 'No default VM is saved and several SSH aliases exist; Relay will not guess.' + _hint(found), found)
    raise VmProfileError('vm_not_configured', 'No VM is configured (no --vm, no saved default, no "%s" Host block).%s' % (LEGACY_ALIAS, _hint(found)), found)


def error_payload(error):
    return {'schema_version': 1, 'error': error.code, 'message': error.message, 'candidates': error.candidates}


def report(error, as_json):
    if as_json: print(json.dumps(error_payload(error)))
    else: print('relay: %s: %s' % (error.code, error.message), file=sys.stderr)
    return 1


def resolve_args(args):
    """Set args.vm through the resolver. Returns an exit code on failure, else None."""
    try:
        args.vm = resolve_vm(getattr(args, 'vm', None))
    except VmProfileError as error:
        return report(error, getattr(args, 'json', False))
    return None


def _source(alias_explicit):
    if alias_explicit: return 'flag'
    if os.environ.get('RELAY_VM'): return 'RELAY_VM'
    if load_default(): return 'profile'
    return 'legacy-alias'


def main(argv=None):
    parser = argparse.ArgumentParser(prog='relay vm')
    parser.add_argument('action', choices=('use', 'show', 'list', 'resolve'))
    parser.add_argument('alias', nargs='?')
    parser.add_argument('--json', action='store_true')
    parser.add_argument('--check', action='store_true', help='with use: also try one bounded SSH connection')
    args = parser.parse_args(argv)
    try:
        if args.action == 'use':
            if not args.alias: parser.error('use requires ALIAS')
            save_default(args.alias)
            note = None
            if args.check:
                done = subprocess.run(['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', args.alias, 'true'],
                                      capture_output=True, text=True, timeout=30)
                if done.returncode: raise VmProfileError('vm_unreachable', 'Saved, but "%s" did not answer a connection check (ssh exit %d).' % (args.alias, done.returncode))
                note = 'connection ok'
            data = {'schema_version': 1, 'vm': args.alias, 'saved': True, 'profile': str(profile_path()), 'check': note}
            print(json.dumps(data) if args.json else 'Default VM set to %s (%s).%s' % (args.alias, profile_path(), ' Connection ok.' if note else ''))
        elif args.action == 'show':
            vm = resolve_vm(None)
            data = {'schema_version': 1, 'vm': vm, 'source': _source(None), 'profile': str(profile_path()), 'candidates': candidates()}
            print(json.dumps(data) if args.json else 'Default VM: %s (from %s)' % (vm, data['source']))
        elif args.action == 'resolve':
            print(resolve_vm(args.alias))
        else:
            found, saved = candidates(), load_default()
            if args.json: print(json.dumps({'schema_version': 1, 'default': saved, 'candidates': found}))
            else:
                for alias in found: print('%s%s' % (alias, '  (default)' if alias == saved else ''))
                if not found: print('No SSH Host aliases found in ~/.ssh/config.', file=sys.stderr)
    except VmProfileError as error:
        return report(error, args.json)
    except (OSError, subprocess.SubprocessError) as exc:
        return report(VmProfileError('vm_profile_failed', str(exc)), args.json)
    return 0


if __name__ == '__main__':
    sys.exit(main())
