#!/usr/bin/env python3
"""Produce a deliberately bounded, opt-in report suitable for sharing."""
import argparse
import json
import platform
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from relay_lib import preflight

# Every value that can cross the sharing boundary is enumerated here. In
# particular, preflight messages, fixes, VM names and remote output never do.
CHECKS = {
    'local.ssh': {'present', 'missing'}, 'local.python3': {'present', 'missing'},
    'local.git': {'present', 'missing'}, 'local.age': {'present', 'missing'},
    'local.age_keygen': {'present', 'missing'}, 'local.rsync': {'present', 'missing'},
    'ssh.alias': {'skipped', 'invalid_vm', 'lima_config', 'ssh_config_error', 'no_alias', 'host_block'},
    'ssh.pinned': {'skipped', 'strict', 'not_strict', 'strict_off'},
    'ssh.connect': {'skipped', 'connected', 'host_key_changed', 'host_key_unknown', 'account_unavailable', 'auth_refused', 'unreachable', 'ssh_failed'},
    'remote.python3': {'skipped', 'present', 'missing'}, 'remote.git': {'skipped', 'present', 'missing'},
    'remote.helper': {'skipped', 'installed', 'embedded'},
    'remote.helper_list': {'skipped', 'helper_env_invalid', 'invalid_json', 'wrong_schema', 'ok'},
    'remote.helper_version': {'skipped', 'no_version_action', 'version_mismatch', 'match'},
    'remote.disk_free': {'skipped', 'unknown', 'low_disk', 'ok'},
    'workspaces.registered': {'skipped', 'registered', 'none_registered'},
}


def safe_version(value):
    # Version strings are untrusted input too; never emit arbitrary metadata.
    return value if isinstance(value, str) and re.fullmatch(r'[0-9]{1,4}(?:\.[0-9]{1,4}){1,3}(?:-(?:alpha|beta|rc)\.[0-9]{1,4})?', value) else 'unknown'


def make_report(result):
    checks = []
    for item in result.get('checks', []):
        check_id = item.get('id')
        if check_id not in CHECKS:
            continue
        status = item.get('status')
        code = item.get('code')
        if status not in ('pass', 'warn', 'fail', 'skipped') or code not in CHECKS[check_id]:
            status, code = 'skipped', 'unrecognized'
        checks.append({'id': check_id, 'status': status, 'code': code})
    states = {item['status'] for item in checks}
    status = 'fail' if 'fail' in states else 'warn' if 'warn' in states else 'ok'
    return {'schema_version': 1, 'versions': {'relay_cli': safe_version(result.get('cli_version')),
            'python': safe_version(platform.python_version())},
            'platform': {'os': {'Linux': 'linux', 'Darwin': 'macos', 'Windows': 'windows'}.get(platform.system(), 'other')},
            'status': status, 'checks': checks}


def main(argv=None):
    parser = argparse.ArgumentParser(prog='relay diagnostics', description='Run setup checks and print a share-safe JSON report. No report is sent automatically.')
    parser.add_argument('--vm', default='relay-v0', metavar='NAME', help='SSH alias or Lima instance to check')
    args = parser.parse_args(argv)
    report = make_report(preflight.run_preflight(args.vm))
    print(json.dumps(report, indent=2))
    return {'ok': 0, 'fail': 1, 'warn': 2}[report['status']]


if __name__ == '__main__':
    sys.exit(main())
