#!/usr/bin/env python3
"""Create a pinned SSH Host block for a Relay guest, only after consent.

Also upgrades, rolls back or reports the guest's installed handoff helper
(--upgrade-helper RELEASE_DIR, --rollback-helper, --helper-status).
"""
import argparse
import base64
import fnmatch
import glob
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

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
        'at the prompt, or pass --yes when stdin is not a terminal. The fingerprint must come from the operator, not from this host.'),
        epilog=('Guest helper: relay setup-host [--vm ALIAS] --helper-status | --upgrade-helper RELEASE_DIR | --rollback-helper '
                '[--yes] [--json] (see relay setup-host --helper-status --help).'))
    parser.add_argument('--vm', required=True, metavar='ALIAS', help='SSH alias to create (used later as --vm)')
    parser.add_argument('--host', required=True, help='guest host name or address')
    parser.add_argument('--port', required=True, type=int, help='guest SSH port')
    parser.add_argument('--user', required=True, help='guest user')
    parser.add_argument('--identity', required=True, type=Path, help='path to your private key (never read or copied)')
    parser.add_argument('--fingerprint', required=True, metavar='SHA256:...', help='host key fingerprint delivered by the operator')
    parser.add_argument('--yes', action='store_true', help='write without a prompt (only when stdin is not a terminal)')
    return parser


HELPER_FLAGS = ('--upgrade-helper', '--rollback-helper', '--helper-status')
HELPER_TIMEOUT = 900


def build_helper_parser():
    parser = argparse.ArgumentParser(prog='relay setup-host', description=(
        'Manage the handoff helper installed on a Relay guest (~/.relay-v0/bin/relay-handoff, or RELAY_REMOTE_HELPER). '
        'An upgrade verifies the release (identity, protocol, manifest digests, selftest), refuses while a transfer is '
        'running, switches the link with an atomic rename and keeps the previous target for --rollback-helper. '
        'Default is a dry run: nothing changes unless you answer "yes", or pass --yes when stdin is not a terminal.'))
    parser.add_argument('--vm', metavar='ALIAS', help='SSH alias of the guest (default: the resolved Relay VM)')
    action = parser.add_mutually_exclusive_group(required=True)
    action.add_argument('--upgrade-helper', metavar='RELEASE_DIR', help='absolute path of a Relay release on the guest')
    action.add_argument('--rollback-helper', action='store_true', help='switch back to the previous helper release')
    action.add_argument('--helper-status', action='store_true', help='show the installed helper, its identity and candidate releases')
    parser.add_argument('--releases', metavar='DIR', help='with --helper-status: directory on the guest that holds releases')
    parser.add_argument('--yes', action='store_true', help='apply without a prompt (only when stdin is not a terminal)')
    parser.add_argument('--json', action='store_true', help='print the result as JSON')
    return parser


def _run_release_tool(vm, *arguments):
    from relay_lib import import_workspace
    ssh, host = import_workspace.ssh_command(vm)
    command = import_workspace.release_tool_command(*arguments, '--json', *import_workspace.helper_link_arguments())
    try:
        done = subprocess.run([*ssh, host, command], stdin=subprocess.DEVNULL, capture_output=True, timeout=HELPER_TIMEOUT)
    except subprocess.TimeoutExpired:
        return {'schema_version': 1, 'error': 'timeout', 'message': 'The guest did not finish within %d seconds.' % HELPER_TIMEOUT}
    try:
        data = json.loads(done.stdout)
    except ValueError:
        data = None
    if not isinstance(data, dict):
        return {'schema_version': 1, 'error': 'helper_release_failed',
                'message': 'No JSON reply from the guest (ssh exit %d); check connectivity and python3 on the guest.' % done.returncode}
    return data


def _describe_helper(result, say):
    if 'error' in result:
        say('relay: %s: %s' % (result['error'], result.get('message', '')))
        return
    if 'kind' in result:  # status
        say('Helper link: %s (%s)' % (result['link'], result['kind']))
        if result.get('target'): say('  target:   %s' % result['target'])
        identity = result.get('identity') or {}
        if identity:
            say('  identity: version %s, protocol %s, git %s, integrity %s' % (
                identity.get('helper_version'), identity.get('helper_protocol'), (identity.get('git_sha') or 'unknown')[:12],
                identity.get('integrity')))
        say('  previous: %s' % (result.get('previous') or 'none'))
        say('  this CLI needs helper protocol %s or newer' % result.get('min_helper_protocol'))
        for item in result.get('candidates', []):
            say('  candidate: %s (protocol %s, version %s%s%s)' % (item['release'], item.get('helper_protocol'), item.get('helper_version'),
                                                               ', manifest' if item.get('manifest') else '', ', current' if item.get('current') else ''))
        if result.get('active_transfers'):
            say('  active transfers: %s' % ', '.join(result['active_transfers']))
        return
    say('%s: %s' % (result.get('status'), result.get('link')))
    say('  from: %s' % (result.get('from') or 'none'))
    say('  to:   %s' % result.get('to'))
    identity = result.get('identity') or {}
    if identity:
        say('  release: version %s, protocol %s, git %s, integrity %s' % (
            identity.get('helper_version'), identity.get('helper_protocol'), (identity.get('git_sha') or 'unknown')[:12], identity.get('integrity')))
    if result.get('selftest'):
        say('  selftest: ' + ', '.join('%s %s' % item for item in sorted(result['selftest'].items())))
    for warning in result.get('warnings') or []:
        say('  note: ' + warning)
    if result.get('active_transfers'):
        say('  active transfers now (the switch would refuse): %s' % ', '.join(result['active_transfers']))


def helper_main(argv, stdin, out):
    def say(text=''): print(text, file=out)

    args = build_helper_parser().parse_args(argv)
    from relay_lib import vm_profile
    try:
        vm = vm_profile.resolve_vm(args.vm)
    except vm_profile.VmProfileError as exc:
        say(json.dumps(vm_profile.error_payload(exc)) if args.json else 'relay: %s: %s' % (exc.code, exc.message))
        return 1

    def emit(result):
        if args.json: say(json.dumps(result, sort_keys=True))
        else: _describe_helper(result, say)
        return 1 if 'error' in result else 0

    if args.helper_status:
        return emit(_run_release_tool(vm, 'status', *(('--releases', args.releases) if args.releases else ())))
    action = ('upgrade', args.upgrade_helper) if args.upgrade_helper else ('rollback',)
    plan = _run_release_tool(vm, *action, '--dry-run')
    if 'error' in plan or plan.get('status') == 'UNCHANGED':
        return emit(plan)
    interactive = hasattr(stdin, 'isatty') and stdin.isatty()
    if interactive and not args.json:
        _describe_helper(plan, say)
        say(); out.write('Switch the guest helper now? Type "yes" to continue: '); out.flush()
        if stdin.readline().strip() != 'yes':
            say('Cancelled; nothing was changed.'); return 1
    elif not args.yes:
        code = emit(plan)
        if not args.json:
            say(); say('Dry run: nothing was changed. Re-run with --yes to apply (stdin is not a terminal).')
        return code
    return emit(_run_release_tool(vm, *action))


def save_default_vm(alias):
    """Remember a newly verified alias as the default VM unless another working default exists."""
    from relay_lib import vm_profile
    try:
        current = vm_profile.load_default()
        if current and current != alias and vm_profile.is_configured(current):
            return 'Default VM stays %s; to use this one by default run: relay vm use %s' % (current, alias)
        vm_profile.save_default(alias)
        return 'Saved %s as the default VM (%s).' % (alias, vm_profile.profile_path())
    except vm_profile.VmProfileError as exc:
        return 'Not saved as the default VM: %s' % exc.message
    except OSError as exc:
        return 'Could not save the default VM profile (%s).' % (exc.strerror or type(exc).__name__)


def main(argv=None, stdin=None, stdout=None):
    stdin = stdin or sys.stdin
    out = stdout or sys.stdout

    def say(text=''): print(text, file=out)

    words = list(sys.argv[1:] if argv is None else argv)
    if any(word.split('=', 1)[0] in HELPER_FLAGS for word in words):
        return helper_main(words, stdin, out)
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
    say(save_default_vm(args.vm))
    say('Next: relay preflight --vm %s' % args.vm)
    return 0


if __name__ == '__main__':
    sys.exit(main())
