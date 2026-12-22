#!/usr/bin/env python3
"""Check whether this desktop can use a Relay guest, and say what to fix."""
import argparse
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from relay_lib import helper_release, import_workspace, setup_host, vm_profile

MIN_FREE_KIB = 1024 * 1024  # warn below 1 GiB free in the guest $HOME
SSH_TIMEOUT = 30  # hard stop for one probe; ConnectTimeout covers the handshake
RESOURCES_TIMEOUT = 180  # the VM-side count stops itself after 60 s
WORKSPACE_RE = re.compile(r'^[0-9a-f]{16}$')
PROBE_OPTIONS = ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=5']
DEFAULT_KNOWN_HOSTS = {'~/.ssh/known_hosts', '~/.ssh/known_hosts2'}


def cli_version():
    try:
        return json.loads((Path(__file__).resolve().parent.parent / 'package.json').read_text())['version']
    except (OSError, ValueError, KeyError):
        return 'unknown'


def redact(text, limit=160):
    """Trim remote output and remove anything that looks like key material."""
    text = text or ''
    text = re.sub(r'-----BEGIN [A-Z ]*PRIVATE KEY-----.*?(-----END [A-Z ]*PRIVATE KEY-----|\Z)', '[redacted]', text, flags=re.S)
    lines = []
    for line in text.splitlines():
        if re.search(r'PRIVATE KEY|authorized_keys|ssh-(ed25519|rsa) AAAA|ecdsa-sha2-\S+ AAAA', line, re.I):
            line = '[redacted]'
        line = re.sub(r'\b(AKIA|ASIA)[0-9A-Z]{12,}\b', '[redacted]', line)
        line = re.sub(r'(?i)\b([\w.-]*(secret|token|password|passwd|access[_-]?key|api[_-]?key)[\w.-]*)\s*[=:]\s*\S+', r'\1=[redacted]', line)
        if line.strip(): lines.append(line.strip())
    out = ' | '.join(lines[:3])
    return out[:limit] + ('...' if len(out) > limit else '')


class Report:
    def __init__(self):
        self.checks = []

    def add(self, check_id, status, code, message, fix=''):
        self.checks.append({'id': check_id, 'status': status, 'code': code, 'message': message, 'fix': fix})
        return status

    def passed(self, check_id, code, message): return self.add(check_id, 'pass', code, message)
    def skipped(self, check_id, why): return self.add(check_id, 'skipped', 'skipped', 'Skipped: ' + why)

    def status(self):
        states = {c['status'] for c in self.checks}
        return 'fail' if 'fail' in states else 'warn' if 'warn' in states else 'ok'


def run(command, timeout=SSH_TIMEOUT):
    try:
        done = subprocess.run(command, stdin=subprocess.DEVNULL, capture_output=True, text=True, errors='replace', timeout=timeout)
        return done.returncode, done.stdout, done.stderr
    except subprocess.TimeoutExpired:
        return 255, '', 'Connection timed out'
    except OSError as exc:
        return 127, '', str(exc)


def classify_connect(code, output):
    """Map ssh's failure text onto one stable code with a one-line fix."""
    low = output.lower()
    if 'remote host identification has changed' in low:
        return 'host_key_changed', 'The host key differs from the pinned one.', \
            'Do not delete the known_hosts line. Verify the new fingerprint with the operator out of band first.'
    if 'host key verification failed' in low or 'no ed25519 host key is known' in low or 'no rsa host key is known' in low:
        return 'host_key_unknown', 'This host key is not pinned yet.', \
            'Get the fingerprint from the operator, then run: relay setup-host --vm NAME --host H --port P --user U --identity PATH --fingerprint SHA256:...'
    if 'this account is currently not available' in low or 'nologin' in low:
        return 'account_unavailable', 'The guest account has no login shell (nologin).', \
            'Operator action: set a real shell for the relay user on the guest, then retry.'
    if 'permission denied' in low:
        return 'auth_refused', 'The guest refused this SSH key.', \
            'Check --identity points at the registered key, and ask the operator to authorize its public key.'
    if any(word in low for word in ('timed out', 'connection refused', 'no route to host', 'network is unreachable',
                                    'could not resolve', 'name or service not known', 'temporary failure in name resolution')):
        return 'unreachable', 'The guest did not answer.', \
            'Check the guest is running and that Tailscale (or your network) can reach its host and port.'
    return 'ssh_failed', 'SSH failed (exit %d): %s' % (code, redact(output) or 'no output'), \
        'Run the same ssh command by hand without BatchMode to see the full error.'


def check_local(report):
    for name, blocking in (('ssh', True), ('python3', True), ('git', True), ('age', True), ('age-keygen', True), ('rsync', False)):
        check_id = 'local.' + name.replace('-', '_')
        if shutil.which(name):
            report.passed(check_id, 'present', name + ' found.')
        else:
            fix = 'Install it, for example: sudo apt-get install ' + ('openssh-client' if name == 'ssh' else 'age' if name.startswith('age') else name)
            if blocking:
                report.add(check_id, 'fail', 'missing', name + ' is not installed.', fix)
            else:
                report.add(check_id, 'warn', 'missing', name + ' is not installed; large transfers fall back or may be unavailable.', fix)


def check_alias(report, vm, ssh_ready):
    if not ssh_ready:
        report.skipped('ssh.alias', 'ssh is not installed.')
        return None, None
    try:
        ssh, host = import_workspace.ssh_command(vm)
    except ValueError as exc:
        report.add('ssh.alias', 'fail', 'invalid_vm', str(exc), 'Use a plain alias name for --vm.')
        return None, None
    if '-F' in ssh:
        report.passed('ssh.alias', 'lima_config', 'Resolved through the Lima ssh.config (host %s).' % host)
        return (ssh, host), None
    code, out, _ = run([*ssh, '-G', host], timeout=10)
    values = {}
    if code == 0:
        for line in out.splitlines():
            key, _, value = line.partition(' ')
            values.setdefault(key.lower(), value.strip())
    known = values.get('userknownhostsfile', '').split()
    # ssh expands ~ using the passwd home, which may differ from $HOME, so match on the suffix.
    explicit = any(item not in DEFAULT_KNOWN_HOSTS and not item.endswith(('/.ssh/known_hosts', '/.ssh/known_hosts2')) for item in known)
    if code != 0:
        report.add('ssh.alias', 'fail', 'ssh_config_error', 'ssh could not read its configuration: ' + redact(out), 'Fix ~/.ssh/config, then retry.')
        return None, None
    declared = setup_host.has_host_block(Path.home() / '.ssh' / 'config', host)
    if values.get('hostname', '').lower() == host.lower() and not explicit and not declared:
        # Could be a plain DNS name that works without a Host block, so keep going: the connection test decides.
        report.add('ssh.alias', 'warn', 'no_alias', 'No SSH Host block for "%s" was found; trying it as a plain host name.' % host,
                   'Create a pinned one with: relay setup-host --vm %s --host H --port P --user U --identity PATH --fingerprint SHA256:...' % host)
        return (ssh, host), values
    report.passed('ssh.alias', 'host_block', 'SSH alias %s resolves to %s.' % (host, values.get('hostname', host)))
    return (ssh, host), values


def check_pinned(report, values):
    """The probe forces strict checking, so also check what the plain ssh calls Relay makes will use."""
    if values is None:
        report.skipped('ssh.pinned', 'host key policy is managed by Lima.' if report.checks and report.checks[-1]['code'] == 'lima_config' else 'no usable SSH alias.')
        return
    mode = values.get('stricthostkeychecking', 'ask').strip().lower()
    if mode in ('yes', 'true'):
        report.passed('ssh.pinned', 'strict', 'Host keys are checked strictly for this alias.')
    elif mode in ('ask', 'accept-new'):
        report.add('ssh.pinned', 'warn', 'not_strict', 'StrictHostKeyChecking is "%s", so the first connection is trusted unverified.' % mode,
                   'Pin the key with relay setup-host, or set StrictHostKeyChecking yes for this alias.')
    else:
        report.add('ssh.pinned', 'fail', 'strict_off', 'StrictHostKeyChecking is "%s" for this alias; Relay transfers would not verify the guest.' % mode,
                   'An earlier block (often "Host *") overrides the pin. Move this alias above it in ~/.ssh/config or remove the override.')


def check_connect(report, target):
    if target is None:
        report.skipped('ssh.connect', 'no usable SSH alias.')
        return False
    ssh, host = target
    code, out, err = run([*ssh, *PROBE_OPTIONS, host, 'true'])
    if code == 0:
        report.passed('ssh.connect', 'connected', 'SSH connection works with pinned host key.')
        return True
    reason, message, fix = classify_connect(code, err + '\n' + out)
    report.add('ssh.connect', 'fail', reason, message, fix)
    return False


def remote(ssh, host, command):
    return run([*ssh, *PROBE_OPTIONS, host, command])


def check_remote(report, target, version, vm='VM'):
    ssh, host = target
    helper_ok = False
    py_ok = remote(ssh, host, 'command -v python3 >/dev/null 2>&1')[0] == 0
    if py_ok: report.passed('remote.python3', 'present', 'python3 found on the guest.')
    else: report.add('remote.python3', 'fail', 'missing', 'python3 is missing on the guest.', 'Operator action: install python3 in the guest image.')
    if remote(ssh, host, 'command -v git >/dev/null 2>&1')[0] == 0: report.passed('remote.git', 'present', 'git found on the guest.')
    else: report.add('remote.git', 'fail', 'missing', 'git is missing on the guest.', 'Operator action: install git in the guest image.')

    code, out, _ = remote(ssh, host, 'test -x "$HOME/.relay-v0/bin/relay-handoff" && echo installed || echo embedded')
    kind = 'installed' if out.strip() == 'installed' else 'embedded'
    configured = os.environ.get('RELAY_REMOTE_HELPER')
    if configured: kind = 'installed (RELAY_REMOTE_HELPER)'
    report.passed('remote.helper', kind.split()[0], 'Using the %s relay-handoff helper.' % kind)

    data = None
    if not py_ok:
        for check_id in ('remote.helper_list', 'remote.helper_version', 'workspaces.registered'):
            report.skipped(check_id, 'python3 is missing on the guest.')
    else:
        try:
            list_command = import_workspace.remote_command('_', 'list')
            version_command = import_workspace.remote_command('_', 'version')
        except ValueError as exc:
            report.add('remote.helper_list', 'fail', 'helper_env_invalid', str(exc), 'Fix the RELAY_REMOTE_* environment variables.')
            report.skipped('remote.helper_version', 'helper configuration is invalid.')
            report.skipped('workspaces.registered', 'helper configuration is invalid.')
            list_command = None
        if list_command:
            code, out, err = remote(ssh, host, list_command)
            try:
                data = json.loads(out)
            except ValueError:
                data = None
                report.add('remote.helper_list', 'fail', 'invalid_json', 'The helper did not return JSON. %s' % redact(err or out),
                           'Operator action: check the helper install and its relay-handoff.env on the guest.')
            else:
                if not isinstance(data, dict) or data.get('schema_version') != 1 or not isinstance(data.get('workspaces'), list):
                    reason = data.get('error') if isinstance(data, dict) and isinstance(data.get('error'), str) else None
                    report.add('remote.helper_list', 'fail', 'wrong_schema',
                               'The helper reply is not schema_version 1 with a workspaces list%s.' % (' (%s)' % redact(reason) if reason else ''),
                               'Operator action: install a helper that matches this CLI version.')
                    data = None
                else:
                    report.passed('remote.helper_list', 'ok', 'Helper lists %d workspace(s).' % len(data['workspaces']))
            helper_ok = check_version(report, ssh, host, version_command, version, data is not None, vm)
            if data is None:
                report.skipped('workspaces.registered', 'the helper list check did not pass.')
            elif data['workspaces']:
                report.passed('workspaces.registered', 'registered', '%d workspace(s) registered.' % len(data['workspaces']))
            else:
                report.add('workspaces.registered', 'warn', 'none_registered', 'No workspace is registered on the guest yet.',
                           'Ask the operator to register a workspace root, or create one in the PWA.')

    code, out, _ = remote(ssh, host, 'df -Pk "$HOME" | awk \'NR==2{print $4}\'')
    try:
        free = int(out.strip().splitlines()[-1])
    except (ValueError, IndexError):
        free = None
    if free is None:
        report.add('remote.disk_free', 'warn', 'unknown', 'Could not read free disk space on the guest.', 'Check df works for the guest user.')
    elif free < MIN_FREE_KIB:
        report.add('remote.disk_free', 'warn', 'low_disk', 'Only %d MiB free in the guest home.' % (free // 1024),
                   'Free space on the guest (needs at least %d MiB) before large transfers.' % (MIN_FREE_KIB // 1024))
    else:
        report.passed('remote.disk_free', 'ok', '%d MiB free in the guest home.' % (free // 1024))
    return helper_ok


def check_version(report, ssh, host, command, version, list_ok, vm='VM'):
    """Same rule the transfer commands enforce: refuse a helper below the CLI's minimum protocol."""
    if not list_ok:
        report.skipped('remote.helper_version', 'the helper list check did not pass.')
        return False
    code, out, _ = remote(ssh, host, command)
    try:
        reply = json.loads(out)
        helper = reply['helper_version'] if isinstance(reply, dict) and reply.get('schema_version') == 1 else None
    except (ValueError, KeyError):
        reply, helper = None, None
    repair = 'relay setup-host --vm %s --helper-status, then relay setup-host --vm %s --upgrade-helper RELEASE_DIR --yes' % (vm, vm)
    protocol = reply.get('helper_protocol') if isinstance(reply, dict) else None
    release = reply.get('release') if isinstance(reply, dict) and isinstance(reply.get('release'), dict) else {}
    if not isinstance(helper, str):
        report.add('remote.helper_version', 'fail', 'helper_stale', 'The helper has no version action (older helper); transfers will refuse it.',
                   'Upgrade the guest helper: ' + repair)
        return False
    if not isinstance(protocol, int) or protocol < helper_release.MIN_HELPER_PROTOCOL:
        report.add('remote.helper_version', 'fail', 'helper_stale',
                   'Helper %s speaks protocol %s; this CLI needs %d or newer, so transfers will refuse it.'
                   % (redact(helper, 40), protocol if isinstance(protocol, int) else 'none', helper_release.MIN_HELPER_PROTOCOL),
                   'Upgrade the guest helper: ' + repair)
        return False
    if release.get('integrity') == 'mismatch':
        report.add('remote.helper_version', 'fail', 'helper_integrity', 'The helper files differ from their release manifest.',
                   'Reinstall the release on the guest, then: ' + repair)
        return False
    if helper != version:
        report.add('remote.helper_version', 'warn', 'version_mismatch', 'Helper %s differs from CLI %s (protocol %d is compatible).'
                   % (redact(helper, 40), version, protocol), 'Update the CLI or ask the operator to update the guest helper.')
    else:
        report.passed('remote.helper_version', 'match', 'Helper and CLI are both %s (protocol %d).' % (version, protocol))
    return True


def check_resources(report, ssh, host, workspace):
    """Read-only count of what the writer fence would pin, against the guest's limits."""
    try:
        command = import_workspace.remote_command(workspace, 'resources')
    except ValueError as exc:
        report.add('workspace.fence_descriptors', 'fail', 'helper_env_invalid', str(exc), 'Fix the RELAY_REMOTE_* environment variables.')
        return None
    _, out, _ = run([*ssh, *PROBE_OPTIONS, host, command], timeout=RESOURCES_TIMEOUT)
    try:
        data = json.loads(out)
    except ValueError:
        data = None
    if not isinstance(data, dict) or not isinstance(data.get('fence'), dict):
        reason = data.get('error') if isinstance(data, dict) and isinstance(data.get('error'), str) else 'no JSON reply'
        report.add('workspace.fence_descriptors', 'fail', 'resources_failed', 'Could not count the workspace on the guest (%s).' % redact(reason, 80),
                   'Check the workspace ID with relay workspaces, then retry.')
        return None
    fence = data['fence']
    number = lambda value: 'unlimited' if value is None else '{:,}'.format(value)
    heavy = ', '.join('%s (%s files)' % (redact(item.get('path', ''), 40), number(item.get('files'))) for item in fence.get('heaviest', [])[:3])
    sizes = '%s files, %s directories%s' % (number(fence.get('files')), number(fence.get('directories')),
                                            ' (count stopped early)' if fence.get('truncated') else '')
    limits = 'soft %s, hard %s' % (number(fence.get('soft_limit')), number(fence.get('hard_limit')))
    verdict = fence.get('verdict')
    if verdict == 'ok':
        report.passed('workspace.fence_descriptors', 'ok', 'The fence needs %s descriptors for %s; the limit allows it (%s).'
                      % (number(fence.get('required_descriptors')), sizes, limits))
    elif verdict == 'raise':
        report.passed('workspace.fence_descriptors', 'raise', 'The fence needs %s descriptors for %s; the helper raises its own soft limit '
                      'for the transfer (%s).' % (number(fence.get('required_descriptors')), sizes, limits))
    else:
        report.add('workspace.fence_descriptors', 'fail', 'fd_limit', 'The fence needs %s descriptors for %s but the guest allows %s. Largest: %s.'
                   % (number(fence.get('required_descriptors')), sizes, limits, heavy or 'n/a'),
                   'Operator action: raise the hard nofile limit for the guest account to at least %s (no ~/.bashrc change is needed).'
                   % number(fence.get('required_descriptors')))
    if fence.get('watch_verdict') == 'insufficient':
        report.add('workspace.fence_watches', 'fail', 'inotify_watch_limit', 'The fence needs %s inotify watches but fs.inotify.max_user_watches is %s.'
                   % (number(fence.get('directories')), number(fence.get('max_user_watches'))),
                   'Operator action: raise fs.inotify.max_user_watches on the guest.')
    else:
        report.passed('workspace.fence_watches', 'ok', '%s directories to watch (fs.inotify.max_user_watches %s).'
                      % (number(fence.get('directories')), number(fence.get('max_user_watches'))))
    if fence.get('publication_verdict') == 'insufficient':
        report.add('workspace.publication_descriptors', 'warn', 'fd_limit', 'Publishing a push fences the workspace and its copy together (%s descriptors), '
                   'above the guest hard limit %s.' % (number(fence.get('publication_required_descriptors')), number(fence.get('hard_limit'))),
                   'Operator action: raise the hard nofile limit to at least %s before pushing.' % number(fence.get('publication_required_descriptors')))
    elif 'publication_verdict' in fence:
        report.passed('workspace.publication_descriptors', 'ok', 'Push publication needs %s descriptors; within the hard limit.'
                      % number(fence.get('publication_required_descriptors')))
    return fence


def build_parser():
    parser = argparse.ArgumentParser(prog='relay preflight', description='Check this desktop and a guest before using Relay. Exit 0 = ready, 1 = blocking problem, 2 = warnings only.')
    parser.add_argument('--vm', default=None, metavar='NAME',
                        help='SSH alias (or Lima instance) of the guest; default: RELAY_VM, the saved `relay vm use` profile, or relay-v0')
    parser.add_argument('--workspace', metavar='ID', help='also count what the writer fence would pin for this workspace (read-only)')
    parser.add_argument('--json', action='store_true', help='print one JSON object instead of text')
    return parser


WORKSPACE_CHECKS = ('workspace.fence_descriptors', 'workspace.fence_watches', 'workspace.publication_descriptors')


def run_preflight(vm, workspace=None):
    version = cli_version()
    report = Report()
    check_local(report)
    ssh_ready = shutil.which('ssh') is not None
    target, values = check_alias(report, vm, ssh_ready)
    check_pinned(report, values)
    resources = None
    if check_connect(report, target):
        helper_ok = check_remote(report, target, version, vm)
        if workspace:
            if helper_ok:
                resources = check_resources(report, *target, workspace)
            else:
                for check_id in WORKSPACE_CHECKS:
                    report.skipped(check_id, 'the guest helper must pass its version check first.')
    else:
        for check_id in ('remote.python3', 'remote.git', 'remote.helper', 'remote.helper_list', 'remote.helper_version', 'remote.disk_free', 'workspaces.registered'):
            report.skipped(check_id, 'the guest is not reachable over SSH.')
        if workspace:
            for check_id in WORKSPACE_CHECKS:
                report.skipped(check_id, 'the guest is not reachable over SSH.')
    result = {'schema_version': 1, 'vm': vm, 'cli_version': version, 'status': report.status(), 'checks': report.checks}
    if workspace:
        result['workspace'] = workspace
        result['resources'] = resources
    return result


def main(argv=None):
    parser = build_parser()
    args = parser.parse_args(argv)
    if args.workspace is not None and not WORKSPACE_RE.match(args.workspace):
        parser.error('--workspace must be 16 lowercase hexadecimal characters (see relay workspaces)')
    try:
        args.vm = vm_profile.resolve_vm(args.vm)
    except vm_profile.VmProfileError as exc:
        if args.json:
            print(json.dumps({'schema_version': 1, 'error': exc.code, 'message': exc.message, 'candidates': exc.candidates}))
        else:
            print('relay: %s: %s' % (exc.code, exc.message), file=sys.stderr)
        return 1
    result = run_preflight(args.vm, args.workspace)
    if args.json:
        print(json.dumps(result))
    else:
        marks = {'pass': 'ok  ', 'warn': 'WARN', 'fail': 'FAIL', 'skipped': 'skip'}
        for check in result['checks']:
            print('%s %-24s %s' % (marks[check['status']], check['id'], check['message']))
            if check['fix'] and check['status'] in ('warn', 'fail'):
                print('     fix: ' + check['fix'])
        counts = {s: sum(c['status'] == s for c in result['checks']) for s in ('pass', 'warn', 'fail', 'skipped')}
        print('Preflight %s for %s: %d passed, %d warnings, %d failed, %d skipped.' % (result['status'].upper(), args.vm, counts['pass'], counts['warn'], counts['fail'], counts['skipped']))
    return {'ok': 0, 'fail': 1, 'warn': 2}[result['status']]


if __name__ == '__main__':
    sys.exit(main())
