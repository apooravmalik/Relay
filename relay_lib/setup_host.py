#!/usr/bin/env python3
"""Create a pinned SSH Host block for a Relay guest, only after consent."""
import argparse
import base64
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
    original = config.read_text() if config.exists() else ''
    if args.vm.lower() in existing_aliases(original):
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

    say('Verified: host key %s matches the supplied fingerprint.' % args.fingerprint)
    say('Will append to %s (a backup is kept):' % config)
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
    if config.exists():
        backup = config.with_name('config.relay-backup-' + time.strftime('%Y%m%d%H%M%S'))
        shutil.copy2(config, backup)
        os.chmod(backup, 0o600)
        say('Backup: %s' % backup)
    separator = '' if not original or original.endswith('\n\n') else ('\n' if original.endswith('\n') else '\n\n')
    mode = (config.stat().st_mode & 0o777) if config.exists() else 0o600
    write_private(config, original + separator + block, mode)
    say('Wrote %s and %s.' % (config, known_hosts))
    say('Next: relay preflight --vm %s' % args.vm)
    return 0


if __name__ == '__main__':
    sys.exit(main())
