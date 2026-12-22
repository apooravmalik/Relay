import io
import json
import subprocess
import unittest
from unittest import mock

from relay_lib import consent, test_import_workspace as base

RELAY = base.RELAY
SECRET = 'TOP_SECRET_VALUE_123'


class Tty(io.StringIO):
    def isatty(self): return True


class ConsentTests(unittest.TestCase):
    """Secrets must not move without a yes. Uses the fake-ssh fixture from the import tests."""

    def setUp(self):
        base.ImportPreviewTests.setUp(self)
        (self.source / 'app.txt').write_text('app\n')
        (self.source / '.env').write_text('TOKEN=' + SECRET + '\n')

    def relay(self, command, *args):
        return subprocess.run([str(RELAY), command, *args], env=self.env, capture_output=True, text=True, stdin=subprocess.DEVNULL)

    def pull(self, *extra, into=None):
        return self.relay('pull', '--workspace', self.workspace_id, '--into', str(into or self.dest), '--json', *extra)

    def test_pull_with_secrets_is_refused_without_a_terminal(self):
        done = self.pull()
        self.assertEqual(done.returncode, 1, done.stdout + done.stderr)
        data = json.loads(done.stdout)
        self.assertEqual(data['error'], 'secrets_consent_required')
        self.assertEqual(data['files'], ['.env'])
        self.assertNotIn(SECRET, done.stdout + done.stderr)
        self.assertFalse((self.dest / 'source').exists())

    def test_include_secrets_flag_allows_the_transfer(self):
        done = self.pull('--include-secrets')
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
        self.assertEqual((self.dest / 'source' / '.env').read_text(), 'TOKEN=' + SECRET + '\n')

    def test_no_secrets_needs_no_flag(self):
        (self.source / '.env').unlink()
        self.assertEqual(self.pull().returncode, 0)

    def test_dry_run_never_asks(self):
        done = self.relay('pull', '--workspace', self.workspace_id, '--into', str(self.dest), '--dry-run', '--json')
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)

    def test_push_of_a_changed_secret_is_gated_but_other_files_are_not(self):
        self.assertEqual(self.pull('--include-secrets').returncode, 0)
        project = self.dest / 'source'
        key = ['--workspace', self.workspace_id, '--project', str(project), '--json']
        (project / 'app.txt').write_text('changed\n')
        plain = self.relay('push', *key, '--file', 'app.txt')
        self.assertNotIn('secrets_consent_required', plain.stdout + plain.stderr)
        self.assertEqual(plain.returncode, 0, plain.stdout + plain.stderr)
        (project / '.env').write_text('TOKEN=' + SECRET + '_NEW\n')
        blocked = self.relay('push', *key, '--file', '.env')
        self.assertEqual(blocked.returncode, 1, blocked.stdout + blocked.stderr)
        self.assertEqual(json.loads(blocked.stdout)['error'], 'secrets_consent_required')
        self.assertEqual((self.source / '.env').read_text(), 'TOKEN=' + SECRET + '\n')
        allowed = self.relay('push', *key, '--file', '.env', '--include-secrets')
        self.assertEqual(allowed.returncode, 0, allowed.stdout + allowed.stderr)
        self.assertEqual((self.source / '.env').read_text(), 'TOKEN=' + SECRET + '_NEW\n')

    def test_unchanged_secret_is_not_asked_again_on_update(self):
        self.assertEqual(self.pull('--include-secrets').returncode, 0)
        (self.source / 'app.txt').write_text('newer\n')
        done = self.relay('pull', '--workspace', self.workspace_id, '--into', str(self.dest / 'source'), '--update', '--json')
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)

    def test_no_relayignore_is_ever_written(self):
        self.assertEqual(self.pull().returncode, 1)
        self.assertFalse((self.source / '.relayignore').exists())

    def run_gate(self, answer, files=(('.env', 18),)):
        out = io.StringIO()
        with mock.patch.object(consent, 'pull_files', return_value=list(files)):
            code = consent.main(['pull', '--workspace', self.workspace_id, '--into', str(self.dest)], stdin=Tty(answer), stderr=out)
        return code, out.getvalue()

    def test_interactive_yes_proceeds(self):
        code, shown = self.run_gate('yes\n')
        self.assertEqual(code, 0)
        self.assertIn('.env', shown); self.assertIn('18 B', shown); self.assertIn('exclude <path>', shown)

    def test_interactive_default_and_no_cancel(self):
        for answer in ('\n', 'no\n', 'n\n', ''):
            with self.subTest(answer=answer):
                code, shown = self.run_gate(answer)
                self.assertEqual(code, 1)
                self.assertIn('Cancelled', shown)

    def test_prompt_never_shows_contents_and_truncates_long_lists(self):
        code, shown = self.run_gate('no\n', files=[('keys/k%d.pem' % i, 1500) for i in range(25)])
        self.assertIn('and 5 more', shown); self.assertNotIn(SECRET, shown)

    def test_listing_shows_types_sizes_direction_never_values(self):
        files = (('.env', 18), ('.env.example', 40), ('certs/site.pem', 2048), ('secrets/token.txt', 5))
        out = io.StringIO()
        with mock.patch.object(consent, 'pull_files', return_value=list(files)):
            consent.main(['pull', '--workspace', self.workspace_id, '--into', str(self.dest)], stdin=Tty('no\n'), stderr=out)
        shown = out.getvalue()
        for text in ('env file', 'env template', 'key/certificate', 'marked protect', '2.0 KiB', 'VM -> this computer'):
            self.assertIn(text, shown)
        out = io.StringIO()
        with mock.patch.object(consent, 'push_files', return_value=list(files)):
            consent.main(['push', '--workspace', self.workspace_id, '--project', str(self.dest)], stdin=Tty('no\n'), stderr=out)
        self.assertIn('this computer -> VM', out.getvalue()); self.assertIn('to the VM', out.getvalue())
        self.assertNotIn(SECRET, shown + out.getvalue())

    def test_non_interactive_error_is_typed_and_names_the_rerun_command(self):
        done = self.pull()
        data = json.loads(done.stdout)
        self.assertEqual(data['direction'], 'pull')
        self.assertEqual(data['file_details'], [{'path': '.env', 'size': len('TOKEN=' + SECRET + '\n'), 'type': 'env file'}])
        self.assertTrue(data['rerun_command'].startswith('relay pull --workspace ' + self.workspace_id))
        self.assertTrue(data['rerun_command'].endswith('--include-secrets'))
        self.assertIn('--include-secrets', data['options'])
        self.assertNotIn(SECRET, done.stdout + done.stderr)

    def test_non_interactive_text_error_names_the_rerun_command(self):
        done = subprocess.run([str(RELAY), 'pull', '--workspace', self.workspace_id, '--into', str(self.dest)], env=self.env,
                              capture_output=True, text=True, stdin=subprocess.DEVNULL)
        self.assertEqual(done.returncode, 1)
        self.assertIn('Rerun with --include-secrets', done.stderr)
        self.assertIn('relay pull --workspace', done.stderr)

    def test_env_example_and_synthetic_markers_follow_policy(self):
        (self.source / '.env.example').write_text('TOKEN=changeme\n')
        (self.source / '.env.local').write_text('TOKEN=' + SECRET + '\n')
        (self.source / 'id_rsa').write_text('-----BEGIN FAKE KEY-----\n')
        (self.source / 'plain.txt').write_text('not secret\n')
        done = self.pull()
        data = json.loads(done.stdout)
        kinds = {d['path']: d['type'] for d in data['file_details']}
        self.assertEqual(kinds, {'.env': 'env file', '.env.example': 'env template', '.env.local': 'env file', 'id_rsa': 'key/certificate'})
        self.assertNotIn('plain.txt', kinds)
        self.assertNotIn(SECRET, done.stdout)

    def test_unresolvable_vm_defers_to_the_transfer_error(self):
        from relay_lib import vm_profile
        with mock.patch.object(vm_profile, 'resolve_vm', side_effect=vm_profile.VmProfileError('vm_ambiguous', 'x')):
            self.assertEqual(consent.main(['pull', '--workspace', self.workspace_id, '--into', str(self.dest)], stdin=Tty('')), 0)

    def test_recovery_and_inspection_options_skip_the_gate(self):
        for option in (['--resume', 'abc'], ['--inspect'], ['--rollback'], ['--abort-import', 'abc'], ['--dry-run']):
            with self.subTest(option=option), mock.patch.object(consent, 'pull_files', side_effect=AssertionError('must not scan')):
                self.assertEqual(consent.main(['pull', '--workspace', self.workspace_id, '--into', str(self.dest), *option]), 0)


if __name__ == '__main__':
    unittest.main()
