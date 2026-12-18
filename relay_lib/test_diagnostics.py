import json
import os
import subprocess
import sys
import unittest

from relay_lib import diagnostics
from relay_lib.test_preflight import PreflightBase, RELAY, VERSION


class DiagnosticsTests(PreflightBase):
    def test_cli_failure_report_is_useful_and_excludes_sensitive_input(self):
        (self.bin / 'python3').unlink()
        (self.bin / 'python3').symlink_to(sys.executable)
        self.env['PATH'] += ':/usr/bin:/bin'
        self.add_alias('private-account')
        secret = 'private-account /home/person/project prompt-content token=credential AKIAIOSFODNN7EXAMPLE'
        env = {**self.env, 'FAKE_CONNECT': 'weird', 'PRIVATE_TEST_DATA': secret}
        done = subprocess.run(['/bin/bash', str(RELAY), 'diagnostics', '--vm', 'private-account'], env=env, capture_output=True, text=True)
        self.assertEqual(done.returncode, 1, done.stderr)
        report = json.loads(done.stdout)
        self.assertEqual(report['versions']['relay_cli'], VERSION)
        self.assertEqual(report['status'], 'fail')
        self.assertIn({'id': 'ssh.connect', 'status': 'fail', 'code': 'ssh_failed'}, report['checks'])
        self.assertIn({'id': 'remote.git', 'status': 'skipped', 'code': 'skipped'}, report['checks'])
        for forbidden in [*secret.split(), str(self.home), 'PRIVATE KEY', 'b3BlbnNzaC', 'hunter2secret', 'guest.example']:
            self.assertNotIn(forbidden, done.stdout)
        self.assertEqual(done.stderr, '')

    def test_success_and_warning(self):
        (self.bin / 'python3').unlink()
        (self.bin / 'python3').symlink_to(sys.executable)
        self.env['PATH'] += ':/usr/bin:/bin'
        self.add_alias()
        for scenario, expected, code in [({}, 'ok', 0), ({'FAKE_LIST': 'empty'}, 'warn', 2)]:
            done = subprocess.run(['/bin/bash', str(RELAY), 'diagnostics', '--vm', 'guest'], env={**self.env, **scenario}, capture_output=True, text=True)
            report = json.loads(done.stdout)
            self.assertEqual((report['status'], done.returncode), (expected, code))
            self.assertIn({'id': 'remote.helper_version', 'status': 'pass', 'code': 'match'}, report['checks'])
            self.assertNotIn('guest.example', done.stdout)

    def test_untrusted_fields_cannot_cross_boundary(self):
        secret = '/home/person/project prompt token=credential user@example.com'
        report = diagnostics.make_report({'cli_version': secret, 'vm': secret, 'status': secret, 'checks': [
            {'id': 'ssh.connect', 'status': 'fail', 'code': 'ssh_failed', 'message': secret, 'fix': secret},
            {'id': 'ssh.alias', 'status': 'fail', 'code': secret},
            {'id': secret, 'status': 'fail', 'code': secret},
        ]})
        self.assertNotIn(secret, json.dumps(report))
        self.assertEqual(report['versions']['relay_cli'], 'unknown')
        self.assertEqual(report['checks'][1]['code'], 'unrecognized')
        self.assertEqual(len(report['checks']), 2)


if __name__ == '__main__':
    unittest.main()
