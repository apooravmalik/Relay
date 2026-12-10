#!/usr/bin/env python3
"""Create a pinned SSH Host block for a Relay guest, only after consent."""
import argparse
import base64
import fnmatch
import glob
import hashlib
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import time

MARKER = '# relay setup-host'
NAME_RE = re.compile(r'^[A-Za-z0-9][A-Za-z0-9._-]*$')
HOST_RE = re.compile(r'^[A-Za-z0-9][A-Za-z0-9._:-]*$')
USER_RE = re.compile(r'^[A-Za-z_][A-Za-z0-9._-]*$')
FINGERPRINT_RE = re.compile(r'^SHA256:[A-Za-z0-9+/]{43}$')


def fingerprint(blob_b64):
    digest = hashlib.sha256(base64.b64decode(blob_b64)).digest()
    return 'SHA256:' + base64.b64encode(digest).decode().rstrip('=')


def scan_host_keys(host, port):
    """Return [(keytype, base64 blob)] from ssh-keyscan; empty on failure."""
    command = os.environ.get('RELAY_SSH_KEYSCAN', 'ssh-keyscan')
    try:
        done = subprocess.run([command, '-T', '5', '-p', str(port), '-t', 'ed25519,ecdsa,rsa', host],
                              stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=30)
    except (OSError, subprocess.TimeoutExpired):
        return []
    keys = []
    for line in done.stdout.splitlines():
        parts = line.split()
        if len(parts) >= 3 and not line.startswith('#'):
            try:
                base64.b64decode(parts[2], validate=True)
            except ValueError:
                continue
            keys.append((parts[1], parts[2]))
    return keys


def existing_aliases(config_text):
    names = set()
    for line in config_text.splitlines():
        parts = line.split('#')[0].replace('=', ' ', 1).split() if line.strip().lower().startswith('host') else []
        if len(parts) >= 2 and parts[0].lower() == 'host':
            names.update(item.lower() for item in parts[1:])
    return names


SHADOW_KEYS = {'stricthostkeychecking', 'userknownhostsfile', 'hostname', 'port', 'user', 'identitiesonly'}


def config_directives(path, section=None, depth=0, seen=None):
    """Yield (section, key, value) in ssh's reading order, following Include.

    section is None (global), ('host', [patterns]) or ('match', text)."""
    seen = set() if seen is None else seen
    try: real = os.path.realpath(path)
    except OSError: return
    if depth > 5 or real in seen or not os.path.isfile(real): return
    seen.add(real)
    try: lines = Path(real).read_text().splitlines()
    except (OSError, UnicodeDecodeError): return
    for raw in lines:
        line = raw.strip()
        if not line or line.startswith('#'): continue
        parts = re.split(r'[\s=]+', line, maxsplit=1)
        key, value = parts[0].lower(), (parts[1].strip() if len(parts) > 1 else '')
        if key == 'host': section = ('host', [item.strip('"') for item in value.split()])
        elif key == 'match': section = ('match', value)
        elif key == 'include':
            for item in value.split():
                pattern = os.path.expanduser(item.strip('"'))
                if not os.path.isabs(pattern): pattern = os.path.join(Path.home(), '.ssh', pattern)
                for match in sorted(glob.glob(pattern)):
                    yield from config_directives(match, section, depth + 1, seen)
            continue
        yield section, key, value


def section_applies(section, alias):
    if section is None: return True
    kind, value = section
    if kind == 'match': return value.strip().lower() == 'all'
    positive = [p for p in value if not p.startswith('!')]
    negative = [p[1:] for p in value if p.startswith('!')]
    name = alias.lower()
    return any(fnmatch.fnmatchcase(name, p.lower()) for p in positive) and not any(fnmatch.fnmatchcase(name, n.lower()) for n in negative)


def declared_aliases(path):
    """Plain (non-wildcard) names in Host lines, including Include files."""
    names = set()
    for section, key, _ in config_directives(path):
        if section and section[0] == 'host': names.update(p.lower() for p in section[1] if not re.search(r'[*?!]', p))
    return names


def has_host_block(path, alias):
    """True if a Host line other than a bare '*' matches the alias."""
    seen = set()
    for section, _, _ in config_directives(path):
        if section and section[0] == 'host' and id(section) not in seen:
            seen.add(id(section))
            if any(p != '*' and section_applies(('host', [p]), alias) for p in section[1] if not p.startswith('!')): return True
    return False


def shadowing_keys(path, alias):
    """Settings that an earlier applicable section already fixes (ssh keeps the first value)."""
    return sorted({key for section, key, _ in config_directives(path) if key in SHADOW_KEYS and section_applies(section, alias)})


def quote(value):
    return '"%s"' % value if re.search(r'\s', value) else value


def host_block(args, known_hosts):
    lines = [MARKER + ' (' + args.vm + ')', 'Host ' + args.vm, '    HostName ' + args.host, '    Port %d' % args.port,
             '    User ' + args.user, '    IdentityFile ' + quote(str(args.identity)), '    IdentitiesOnly yes',
             '    UserKnownHostsFile ' + quote(str(known_hosts)), '    StrictHostKeyChecking yes']
    return '\n'.join(lines) + '\n'


def known_hosts_line(host, port, keytype, blob):
    return ('%s %s %s\n' % (host if port == 22 else '[%s]:%d' % (host, port), keytype, blob))


def write_private(path, data, mode=0o600):
    """Write data atomically beside path with a restrictive mode."""
    temp = path.with_name(path.name + '.relay-tmp')
    descriptor = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, mode)
    try:
        with os.fdopen(descriptor, 'w') as handle: handle.write(data)
        os.chmod(temp, mode)
        os.replace(temp, path)
    finally:
        if temp.exists(): temp.unlink()


def build_parser():
    parser = argparse.ArgumentParser(prog='relay setup-host', description=(
        'Add a pinned SSH Host block for a Relay guest. Default is a dry run: nothing is written unless you answer "yes" '
        'at the prompt, or pass --yes when stdin is not a terminal. The fingerprint must come from the operator, not from this host.'))
    parser.add_argument('--vm', required=True, metavar='ALIAS', help='SSH alias to create (used later as --vm)')
    parser.add_argument('--host', required=True, help='guest host name or address')
    parser.add_argument('--port', required=True, type=int, help='guest SSH port')
    parser.add_argument('--user', required=True, help='guest user')
    parser.add_argument('--identity', required=True, type=Path, help='path to your private key (never read or copied)')
    parser.add_argument('--fingerprint', required=True, metavar='SHA256:...', help='host key fingerprint delivered by the operator')
    parser.add_argument('--yes', action='store_true', help='write without a prompt (only when stdin is not a terminal)')
    return parser


def main(argv=None, stdin=None, stdout=None):
    stdin = stdin or sys.stdin
    out = stdout or sys.stdout

    def say(text=''): print(text, file=out)

    args = build_parser().parse_args(argv)
    for value, pattern, label in ((args.vm, NAME_RE, '--vm'), (args.host, HOST_RE, '--host'), (args.user, USER_RE, '--user')):
        if not pattern.match(value):
            say('relay: invalid %s value.' % label); return 1
    if not 0 < args.port < 65536:
        say('relay: --port must be 1-65535.'); return 1
    if not FINGERPRINT_RE.match(args.fingerprint):
        say('relay: --fingerprint must look like SHA256:<43 base64 characters>.'); return 1
    args.identity = args.identity.expanduser().absolute()
    if not args.identity.is_file():
        say('relay: identity file not found: %s' % args.identity); return 1

    ssh_dir = Path.home() / '.ssh'
    config = ssh_dir / 'config'
    known_hosts = ssh_dir / 'relay_known_hosts'
    # A dotfile-managed config is usually a symlink: edit what it points at, never replace the link.
    target = Path(os.path.realpath(config)) if config.is_symlink() else config
    original = target.read_text() if target.exists() else ''
    if args.vm.lower() in declared_aliases(config) | existing_aliases(original):
        say('relay: %s already has a Host block for "%s". Remove or rename it yourself; nothing was changed.' % (config, args.vm)); return 1

    keys = scan_host_keys(args.host, args.port)
    if not keys:
        say('relay: could not fetch a host key from %s:%d with ssh-keyscan; nothing was changed.' % (args.host, args.port)); return 1
    matching = [(kind, blob) for kind, blob in keys if fingerprint(blob) == args.fingerprint]
    if not matching:
        say('relay: host key fingerprint mismatch. Nothing was changed.')
        say('  expected (from operator): ' + args.fingerprint)
        for kind, blob in keys: say('  presented by host:        %s (%s)' % (fingerprint(blob), kind))
        say('Do not continue until the operator confirms the correct fingerprint out of band.')
        return 1
    kind, blob = matching[0]
    entry = known_hosts_line(args.host, args.port, kind, blob)
    block = host_block(args, known_hosts)
    shadowed = shadowing_keys(config, args.vm)

    say('Verified: host key %s matches the supplied fingerprint.' % args.fingerprint)
    if shadowed:
        say('Note: earlier settings in your SSH config already apply to "%s" (%s). ssh keeps the first value, so the block is placed' % (args.vm, ', '.join(shadowed)))
        say('at the top of the file to keep the pin effective. Other lines are not changed.')
    say('Will %s %s (a backup is kept):' % ('prepend to' if shadowed else 'append to', target))
    say(); say(block)
    say('Will pin the verified key in %s:' % known_hosts)
    say('  ' + entry.split()[0] + ' ' + kind + ' <key matching the fingerprint>')
    say('Files are created with mode 0600 (directory 0700). Private key material is never read.')

    interactive = hasattr(stdin, 'isatty') and stdin.isatty()
    if interactive:
        say(); out.write('Write these changes? Type "yes" to continue: '); out.flush()
        if stdin.readline().strip() != 'yes':
            say('Cancelled; nothing was written.'); return 1
    elif not args.yes:
        say(); say('Dry run: nothing was written. Re-run with --yes to apply (stdin is not a terminal).')
        return 0

    ssh_dir.mkdir(mode=0o700, exist_ok=True)
    existing = known_hosts.read_text() if known_hosts.exists() else ''
    if entry not in existing.splitlines(keepends=True):
        write_private(known_hosts, existing + ('' if not existing or existing.endswith('\n') else '\n') + entry)
    else:
        os.chmod(known_hosts, 0o600)
    if target.exists():
        backup = target.with_name(target.name + '.relay-backup-' + time.strftime('%Y%m%d%H%M%S'))
        shutil.copy2(target, backup)
        os.chmod(backup, 0o600)
        say('Backup: %s' % backup)
    if shadowed:
        updated = block + ('\n' + original if original else '')
    else:
        separator = '' if not original or original.endswith('\n\n') else ('\n' if original.endswith('\n') else '\n\n')
        updated = original + separator + block
    mode = (target.stat().st_mode & 0o777) if target.exists() else 0o600
    write_private(target, updated, mode)
    say('Wrote %s and %s.' % (config, known_hosts))
    say('Next: relay preflight --vm %s' % args.vm)
    return 0


if __name__ == '__main__':
    sys.exit(main())
