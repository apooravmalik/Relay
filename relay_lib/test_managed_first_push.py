"""Real CLI + installed helper with separate homes and simulated SSH/rsync."""
import contextlib
import fcntl
import hashlib
import json
import os
from pathlib import Path
import shlex
import subprocess
import tempfile
import unittest
import sqlite3
from unittest.mock import patch

from relay_lib import first_push_protocol as protocol, first_push_vm, import_workspace as imp
from relay_lib import export_workspace as export, update_workspace as upd

REPO = Path(__file__).resolve().parents[1]
RELAY = REPO / 'relay'


class ManagedFirstPushTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix='relay-first-push-test-')
        self.addCleanup(temporary.cleanup)
        self.base = Path(temporary.name).resolve()
        self.desktop = self.base / 'desktop'
        self.vm = self.base / 'vm'
        self.projects = self.vm / 'projects'
        self.source = self.desktop / 'source'
        self.bin = self.base / 'bin'
        for path in (self.source, self.projects, self.bin):
            path.mkdir(parents=True)
        (self.source / 'file').write_text('initial')
        self.controller = self.vm / 'controller'
        self.registry = self.vm / 'workspaces.json'
        module = (REPO / 'pwa/lib/session-store.mjs').as_uri()
        script = (f'import {{ SessionStore }} from {json.dumps(module)};'
                  "const root=process.argv[1];new SessionStore(root+'/sessions',{requiredMarker:root+'/sessions-required'}).close();")
        subprocess.run(['node', '--input-type=module', '-e', script, str(self.controller)], check=True, capture_output=True)
        helper_dir = self.vm / '.relay-v0/bin'
        helper_dir.mkdir(parents=True)
        self.helper = helper_dir / 'relay-handoff'
        self.helper.symlink_to(REPO / 'deploy/relay-handoff')
        (helper_dir / 'relay-handoff.env').write_text('\n'.join(
            key + '=' + shlex.quote(str(value)) for key, value in {
                'RELAY_PROJECT_ROOTS': self.projects, 'RELAY_CONTROLLER_STATE_DIR': self.controller,
                'RELAY_WORKSPACE_REGISTRY_FILE': self.registry}.items()) + '\n')
        # Run actual helper subprocesses. Faults happen at the transport boundary,
        # so tests cover lost responses and actual journal reconciliation.
        ssh = self.bin / 'ssh'
        ssh.write_text('''#!/usr/bin/env python3
import json, os, pathlib, shlex, subprocess, sys
command = sys.argv[-1]
parts = shlex.split(command)
action = parts[-1]
raw = sys.stdin.buffer.read()
request = json.loads(raw or b'{}')
fail = os.environ.get('RELAY_TEST_FAIL_ACTION')
if fail == 'before:' + action:
 sys.exit(255)
env = dict(os.environ, HOME=os.environ['RELAY_TEST_VM_HOME'])
r = subprocess.run(command, shell=True, input=raw, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env)
if os.environ.get('RELAY_TEST_MUTATE_ACTION') == action:
 pathlib.Path(os.environ['RELAY_TEST_MUTATE_PATH']).mkdir(exist_ok=True)
if fail == 'after:' + action:
 sys.exit(255)
sys.stdout.buffer.write(r.stdout);sys.stderr.buffer.write(r.stderr);sys.exit(r.returncode)
''')
        ssh.chmod(0o755)
        rsync = self.bin / 'rsync'
        rsync.write_text('''#!/usr/bin/env python3
import os, pathlib, shlex, shutil, sys
if os.environ.get('RELAY_TEST_TRANSFER_FAIL'): sys.exit(12)
src, dst = sys.argv[-2:]
if ':' in src: src = shlex.split(src.split(':',1)[1])[0]
if ':' in dst: dst = shlex.split(dst.split(':',1)[1])[0]
if os.path.isfile(src): shutil.copyfile(src,dst)
else: shutil.copytree(src,dst,dirs_exist_ok=True)
if os.environ.get('RELAY_TEST_CORRUPT'):
 pathlib.Path(dst).write_bytes(b'corrupt')
''')
        rsync.chmod(0o755)
        self.env = {key: value for key, value in os.environ.items() if not key.startswith('RELAY_')}
        self.env.update(HOME=str(self.desktop), PATH=str(self.bin) + os.pathsep + os.environ['PATH'],
                        RELAY_REMOTE_HELPER=str(self.helper), RELAY_TEST_VM_HOME=str(self.vm),
                        RELAY_ARTIFACT_FREE_BYTES='0')
        self.root_id = hashlib.sha256(os.fsencode(str(self.projects))).hexdigest()[:16]
        self.options = ['--project', str(self.source), '--vm', 'fixture', '--root-id', self.root_id, '--name', 'new-workspace']
        self.destination = self.projects / 'new-workspace'

    def run_cli(self, *args, success=True, command='first-push'):
        result = subprocess.run([str(RELAY), command, *args], env=self.env, capture_output=True, text=True)
        if success:
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            return json.loads(result.stdout)
        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        return json.loads(result.stderr)

    def plan(self):
        return self.run_cli(*self.options, '--dry-run')

    def apply(self, plan=None, success=True):
        return self.run_cli(*self.options, '--apply', '--expect', (plan or self.plan())['plan_id'], success=success)

    def operations(self):
        return list((self.desktop / '.relay-v0/first-push').glob('*.json'))

    def remote_record(self, operation):
        return json.loads((self.controller / 'first-push' / (operation + '.json')).read_text())

    def local_record(self, operation):
        return json.loads((self.desktop / '.relay-v0/first-push' / (operation + '.json')).read_text())

    def resume(self, operation, success=True):
        return self.run_cli('--resume', operation, success=success)

    @contextlib.contextmanager
    def vm_environment(self):
        env = dict(self.env, HOME=str(self.vm), RELAY_PROJECT_ROOTS=str(self.projects),
                   RELAY_CONTROLLER_STATE_DIR=str(self.controller),
                   RELAY_WORKSPACE_REGISTRY_FILE=str(self.registry), RELAY_HANDOFF_MANAGED='1')
        with patch.dict(os.environ, env, clear=True):
            yield

    def interrupt(self, action='begin', when='after'):
        plan = self.plan()
        self.env['RELAY_TEST_FAIL_ACTION'] = when + ':first_push_' + action
        operation = self.apply(plan, success=False)['operation_id']
        del self.env['RELAY_TEST_FAIL_ACTION']
        return operation

    def test_plain_complete_and_subsequent_push_pull(self):
        (self.source / '.env').write_text('SYNTHETIC=secret')
        (self.source / '.relayignore').write_text('exclude private\n')
        (self.source / 'private').write_text('desktop-only')
        (self.source / 'node_modules').mkdir()
        (self.source / 'node_modules/dependency').write_text('excluded')
        plan = self.plan()
        self.assertIn('.env', plan['potentially_sensitive'])
        self.assertIn('private', plan['exclusions'])
        self.assertEqual(plan['status'], 'READY_FOR_REVIEW')
        receipt = self.apply(plan)
        self.assertEqual(receipt['status'], 'SUCCESS')
        self.assertEqual((self.destination / '.env').read_text(), 'SYNTHETIC=secret')
        self.assertFalse((self.destination / 'private').exists())
        self.assertFalse((self.destination / 'node_modules').exists())
        self.assertEqual(json.loads(self.registry.read_text())['roots'], [str(self.destination)])
        module = (REPO / 'pwa/lib/workspaces.mjs').as_uri()
        listing = subprocess.check_output(['node', '--input-type=module', '-e',
            f'import {{listWorkspaces}} from {json.dumps(module)}; console.log(JSON.stringify(await listWorkspaces()));'],
            env=dict(self.env, RELAY_WORKSPACE_REGISTRY_FILE=str(self.registry), RELAY_WORKSPACE_ROOTS=''))
        visible = json.loads(listing)
        self.assertEqual(visible[0]['id'], receipt['workspace_id'])
        self.assertEqual(visible[0]['status'], 'ready')
        op = receipt['operation_id']
        self.assertEqual(self.remote_record(op)['phase'], 'completed')
        self.assertEqual(self.local_record(op)['phase'], 'completed')
        self.assertEqual(self.resume(op), receipt)
        # Exercise the existing CLI handoff code against the newly made pair.
        (self.source / 'file').write_text('desktop edit')
        pushed = self.run_cli('--workspace', receipt['workspace_id'], '--project', str(self.source),
                              '--file', 'file', '--vm', 'fixture', '--include-secrets', '--json', command='push')
        self.assertEqual((self.destination / 'file').read_text(), 'desktop edit')
        (self.destination / 'file').write_text('phone edit')
        self.run_cli('--workspace', receipt['workspace_id'], '--into', str(self.source), '--update',
                     '--vm', 'fixture', '--include-secrets', '--json', command='pull')
        self.assertEqual((self.source / 'file').read_text(), 'phone edit')
        self.assertEqual((self.source / 'private').read_text(), 'desktop-only')
        (self.source / 'file').write_text('local conflict')
        (self.destination / 'file').write_text('VM conflict')
        conflict = subprocess.run([str(RELAY), 'push', '--workspace', receipt['workspace_id'], '--project', str(self.source),
            '--file', 'file', '--vm', 'fixture', '--include-secrets', '--json'], env=self.env, capture_output=True, text=True)
        self.assertNotEqual(conflict.returncode, 0)
        self.assertEqual((self.source / 'file').read_text(), 'local conflict')
        self.assertEqual((self.destination / 'file').read_text(), 'VM conflict')

    def make_git(self):
        def git(*args):
            return subprocess.check_output(['git', '-C', str(self.source), *args], stderr=subprocess.PIPE)
        git('init', '-q', '-b', 'main')
        (self.source / '.gitignore').write_text('.env\n')
        git('add', '.')
        git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'initial')
        (self.source / 'file').write_text('staged')
        git('add', 'file')
        (self.source / 'file').write_text('unstaged')
        (self.source / 'untracked').write_text('untracked')
        (self.source / '.env').write_text('SYNTHETIC=ignored')
        (self.source / '.relayignore').write_text('exclude private\n')
        (self.source / 'private').write_text('excluded desktop data')
        (self.source / 'executable').write_text('#!/bin/sh\n')
        (self.source / 'executable').chmod(0o755)
        return git

    def test_git_dirty_index_history_and_repeat_handoffs(self):
        git = self.make_git()
        receipt = self.apply()
        self.assertEqual(imp.git(self.destination, 'rev-parse', 'HEAD'), git('rev-parse', 'HEAD'))
        self.assertEqual(imp.git(self.destination, 'ls-files', '--stage', '-z'), git('ls-files', '--stage', '-z'))
        self.assertEqual((self.destination / 'file').read_text(), 'unstaged')
        self.assertEqual((self.destination / '.env').read_text(), 'SYNTHETIC=ignored')
        self.assertFalse((self.destination / 'private').exists())
        self.assertEqual((self.destination / 'executable').stat().st_mode & 0o777, 0o755)
        (self.source / 'file').write_text('desktop edit')
        self.run_cli('--workspace', receipt['workspace_id'], '--project', str(self.source), '--vm', 'fixture',
                     '--include-secrets', '--json', command='push')
        self.assertEqual((self.destination / 'file').read_text(), 'desktop edit')
        (self.destination / 'file').write_text('phone edit')
        self.run_cli('--workspace', receipt['workspace_id'], '--into', str(self.source), '--update',
                     '--vm', 'fixture', '--include-secrets', '--json', command='pull')
        self.assertEqual((self.source / 'file').read_text(), 'phone edit')

    def test_stale_source_and_replaced_root_and_tampered_plan(self):
        plan = self.plan()
        (self.source / 'file').write_text('changed')
        self.assertIn('STALE_PLAN', self.apply(plan, success=False)['error'])
        (self.source / 'file').write_text('initial')
        old = self.projects.with_name('old-projects')
        self.projects.rename(old)
        self.projects.mkdir()
        self.assertIn('STALE_PLAN', self.apply(plan, success=False)['error'])
        plan = self.plan()
        plan['plan_id'] = '0' * 64
        self.assertIn('STALE_PLAN', self.apply(plan, success=False)['error'])
        self.assertFalse(self.destination.exists())
        self.assertFalse(self.operations())

    def test_existing_destination_and_symlink_are_preserved(self):
        plan = self.plan()
        self.destination.mkdir()
        (self.destination / 'user-data').write_text('keep')
        self.assertIn('destination_exists', self.apply(plan, success=False)['error'])
        self.assertEqual((self.destination / 'user-data').read_text(), 'keep')
        shutil_target = self.projects / 'other'
        self.destination.rename(shutil_target)
        self.destination.symlink_to(shutil_target)
        self.assertIn('destination_exists', self.apply(plan, success=False)['error'])
        self.assertEqual((shutil_target / 'user-data').read_text(), 'keep')

    def test_transfer_failure_corruption_and_resume(self):
        plan = self.plan()
        self.env['RELAY_TEST_TRANSFER_FAIL'] = '1'
        failure = self.apply(plan, success=False)
        op = failure['operation_id']
        self.assertIn('transfer_interrupted', failure['error'])
        self.assertEqual(self.run_cli('--inspect', op)['remote_phase'], 'receiving')
        del self.env['RELAY_TEST_TRANSFER_FAIL']
        self.env['RELAY_TEST_CORRUPT'] = '1'
        self.assertIn('payload_changed', self.resume(op, success=False)['error'])
        self.assertFalse(self.destination.exists())
        del self.env['RELAY_TEST_CORRUPT']
        self.assertEqual(self.resume(op)['status'], 'SUCCESS')

    def test_lost_responses_at_every_boundary_resume_idempotently(self):
        # Each iteration uses a fresh source/name because completed pairings are
        # intentionally retained. This executes real CLI/helper subprocesses.
        original = self.source
        for index, action in enumerate(('begin', 'receive', 'verify', 'publish', 'register', 'pair', 'ack')):
            with self.subTest(action=action):
                self.source = self.desktop / ('source-' + str(index))
                self.source.mkdir()
                (self.source / 'file').write_text('fixture-' + action)
                name = 'workspace-' + str(index)
                self.options = ['--project', str(self.source), '--vm', 'fixture', '--root-id', self.root_id, '--name', name]
                plan = self.plan()
                self.env['RELAY_TEST_FAIL_ACTION'] = 'after:first_push_' + action
                failure = self.apply(plan, success=False)
                op = failure['operation_id']
                del self.env['RELAY_TEST_FAIL_ACTION']
                receipt = self.resume(op)
                self.assertEqual(receipt['status'], 'SUCCESS')
                self.assertEqual(self.resume(op), receipt)
                roots = json.loads(self.registry.read_text())['roots']
                self.assertEqual(roots.count(str(self.projects / name)), 1)
        self.source = original

    def test_before_boundaries_and_abort(self):
        for action in ('begin', 'receive', 'verify', 'publish'):
            with self.subTest(action=action):
                plan = self.plan()
                self.env['RELAY_TEST_FAIL_ACTION'] = 'before:first_push_' + action
                failure = self.apply(plan, success=False)
                op = failure['operation_id']
                del self.env['RELAY_TEST_FAIL_ACTION']
                self.assertEqual(self.run_cli('--abort', op)['status'], 'ABORTED')
                self.assertEqual(self.run_cli('--abort', op)['status'], 'ABORTED')
                self.assertFalse(self.destination.exists())
                self.assertEqual((self.source / 'file').read_text(), 'initial')

    def test_before_registration_pairing_and_acknowledgment_resume(self):
        for index, action in enumerate(('register', 'pair', 'ack')):
            with self.subTest(action=action):
                self.source = self.desktop / ('finalize-source-' + str(index))
                self.source.mkdir()
                (self.source / 'file').write_text('initial')
                self.options = ['--project', str(self.source), '--vm', 'fixture', '--root-id', self.root_id,
                                '--name', 'finalize-' + str(index)]
                operation = self.interrupt(action, when='before')
                self.assertEqual(self.resume(operation)['status'], 'SUCCESS')

    def test_abort_after_publish_requires_resume_and_preserves_user_edits(self):
        plan = self.plan()
        self.env['RELAY_TEST_FAIL_ACTION'] = 'after:first_push_publish'
        op = self.apply(plan, success=False)['operation_id']
        del self.env['RELAY_TEST_FAIL_ACTION']
        self.assertIn('recovery_required', self.run_cli('--abort', op, success=False)['error'])
        (self.destination / 'file').write_text('independent VM edit')
        self.assertNotEqual(self.resume(op, success=False)['error'], '')
        self.assertEqual((self.destination / 'file').read_text(), 'independent VM edit')
        (self.destination / 'file').write_text('initial')
        self.assertEqual(self.resume(op)['status'], 'SUCCESS')

    def test_resume_refuses_source_change_after_transfer(self):
        plan = self.plan()
        self.env['RELAY_TEST_FAIL_ACTION'] = 'after:first_push_verify'
        op = self.apply(plan, success=False)['operation_id']
        del self.env['RELAY_TEST_FAIL_ACTION']
        (self.source / 'file').write_text('changed')
        self.assertIn('SOURCE_CHANGED', self.resume(op, success=False)['error'])
        self.assertFalse(self.destination.exists())
        self.run_cli('--abort', op)
        self.assertEqual((self.source / 'file').read_text(), 'changed')

    def test_reservation_blocks_other_operations_and_controller_sessions(self):
        operation = self.interrupt()
        with self.vm_environment():
            with self.assertRaisesRegex(RuntimeError, 'source_busy'):
                with export.turn_lock('another-workspace', self.projects):
                    self.fail('The reservation must block overlapping handoffs.')
        module = (REPO / 'pwa/lib/session-store.mjs').as_uri()
        script = f'''import {{SessionStore}} from {json.dumps(module)};
const s=new SessionStore(process.argv[1]+'/sessions',{{requiredMarker:process.argv[1]+'/sessions-required'}});
const body={{text:'fixture',createdAt:Date.now(),idempotencyKey:'reserved-first-push-123'}};
const {{input,digest}}=SessionStore.request(body);
s.reserve({{owner:'owner',workspace:{{id:'fixture',path:process.argv[2]}},key:body.idempotencyKey,input,digest,bootId:'boot'}});'''
        refused = subprocess.run(['node', '--input-type=module', '-e', script, str(self.controller), str(self.projects)], capture_output=True, text=True)
        self.assertNotEqual(refused.returncode, 0)
        self.assertIn('handoff', refused.stderr.lower())
        original_options = list(self.options)
        other = self.desktop / 'another-source'
        other.mkdir()
        (other / 'file').write_text('other')
        self.options = ['--project', str(other), '--vm', 'fixture', '--root-id', self.root_id, '--name', 'another-workspace']
        failed = self.apply(success=False)
        self.assertIn('source_busy', failed['error'])
        # A failed competing reservation can be aborted while the first remains active.
        self.run_cli('--abort', failed['operation_id'])
        self.options = original_options
        self.assertEqual(self.resume(operation)['status'], 'SUCCESS')

    def test_active_controller_and_missing_store_fail_closed(self):
        module = (REPO / 'pwa/lib/session-store.mjs').as_uri()
        script = f'''import {{ SessionStore }} from {json.dumps(module)};
const s=new SessionStore(process.argv[1]+'/sessions',{{requiredMarker:process.argv[1]+'/sessions-required'}});
const body={{text:'fixture',createdAt:Date.now(),idempotencyKey:'first-push-active-123'}};
const {{input,digest}}=SessionStore.request(body);
s.reserve({{owner:'owner',workspace:{{id:'fixture',path:process.argv[2]}},key:body.idempotencyKey,input,digest,bootId:'boot'}});s.close();'''
        subprocess.run(['node', '--input-type=module', '-e', script, str(self.controller), str(self.projects)], check=True, capture_output=True)
        failure = self.apply(success=False)
        self.assertIn('source_busy', failure['error'])
        self.run_cli('--abort', failure['operation_id'])
        with contextlib.closing(sqlite3.connect(self.controller / 'sessions/sessions.sqlite')) as db, db:
            db.execute("UPDATE sessions SET state='COMPLETED'")
            db.execute('DELETE FROM workspace_guards')
        database = self.controller / 'sessions/sessions.sqlite'
        database.rename(database.with_suffix('.saved'))
        failure = self.apply(success=False)
        self.assertIn('source_busy', failure['error'])
        self.assertFalse(self.destination.exists())

    def test_space_failure_before_transfer_is_durable_and_resumable(self):
        operation = self.interrupt()
        record = self.local_record(operation)
        # Exercise the actual installed-helper receive implementation with its
        # real record while simulating filesystem capacity, without a host fill.
        self.env['RELAY_TEST_FAIL_ACTION'] = 'before:first_push_verify'
        self.resume(operation, success=False)
        del self.env['RELAY_TEST_FAIL_ACTION']
        with self.vm_environment(), patch.object(first_push_vm.shutil, 'disk_usage', return_value=type('Disk', (), {'free': 0})()):
            with self.assertRaisesRegex(ValueError, 'insufficient_space'):
                first_push_vm.dispatch('first_push_verify', {'operation_id': operation, 'endpoint': record['endpoint']})
        self.assertEqual(self.remote_record(operation)['phase'], 'receiving')
        self.assertFalse(self.destination.exists())
        self.assertEqual(self.resume(operation)['status'], 'SUCCESS')

    def test_registry_failure_after_publication_preserves_data_and_recovers(self):
        operation = self.interrupt('publish')
        self.registry.write_text('{broken registry')
        self.resume(operation, success=False)
        self.assertEqual(self.registry.read_text(), '{broken registry')
        self.assertEqual(self.remote_record(operation)['phase'], 'published')
        self.assertEqual((self.destination / 'file').read_text(), 'initial')
        self.registry.write_text('{"roots":[]}')
        self.assertEqual(self.resume(operation)['status'], 'SUCCESS')

    def test_disk_write_failure_and_crash_during_publication_reconcile(self):
        operation = self.interrupt('verify')
        record = self.local_record(operation)
        request = {'operation_id': operation, 'endpoint': record['endpoint']}
        with self.vm_environment(), patch.object(first_push_vm, 'publish_noreplace', side_effect=OSError(28, 'No space left on device')):
            with self.assertRaises(OSError):
                first_push_vm.dispatch('first_push_publish', request)
        self.assertEqual(self.remote_record(operation)['phase'], 'publishing')
        self.assertFalse(self.destination.exists())
        # Simulate SIGKILL after rename but before journaling 'published'.
        original_save = first_push_vm._save
        def crash(path, record, phase=None):
            if phase == 'published':
                raise RuntimeError('simulated process death after rename')
            return original_save(path, record, phase)
        with self.vm_environment(), patch.object(first_push_vm, '_save', side_effect=crash):
            with self.assertRaisesRegex(RuntimeError, 'simulated process death'):
                first_push_vm.dispatch('first_push_publish', request)
        self.assertTrue(self.destination.exists())
        self.assertEqual(self.remote_record(operation)['phase'], 'publishing')
        self.assertEqual(self.resume(operation)['status'], 'SUCCESS')

    def test_payload_tampering_and_changed_destination_during_recovery(self):
        operation = self.interrupt('receive')
        remote = self.remote_record(operation)
        remote['capture']['manifest']['entries'][0]['path'] = '../escape'
        # The VM compares capture entries with the approved source before accepting
        # transfer metadata, independently of the desktop implementation.
        remote['phase'] = 'reserved'
        path = self.controller / 'first-push' / (operation + '.json')
        imp.write_json_atomic(path, remote)
        with self.vm_environment():
            with self.assertRaisesRegex(ValueError, 'payload_changed'):
                first_push_vm.dispatch('first_push_receive', {'operation_id': operation,
                    'endpoint': remote['endpoint'], 'capture': remote['capture']})
        self.assertFalse((self.projects / 'escape').exists())
        self.run_cli('--abort', operation)

    def test_helper_version_mismatch_and_configuration_changes_require_review(self):
        with patch.dict(os.environ, self.env, clear=True), patch.object(imp, 'remote', return_value={
                'vm_identity': {'protocol': 1, 'helper_version': 'incompatible'}}):
            from relay_lib.first_push import review
            with self.assertRaisesRegex(ValueError, 'helper_upgrade_required'):
                review(self.source, 'fixture', self.root_id, 'new-workspace')
        plan = self.plan()
        settings = self.helper.parent / 'relay-handoff.env'
        settings.write_text(settings.read_text() + 'RELAY_WORKSPACE_REGISTRY_FILE=' + shlex.quote(str(self.vm / 'other-registry')) + '\n')
        self.assertIn('STALE_PLAN', self.apply(plan, success=False)['error'])

    def test_source_namespace_activity_during_publication_stops_acknowledgment(self):
        self.env['RELAY_TEST_MUTATE_ACTION'] = 'first_push_publish'
        added = self.source / 'independent-new-data'
        self.env['RELAY_TEST_MUTATE_PATH'] = str(added)
        failure = self.apply(success=False)
        self.assertIn('writer_conflict', failure['error'])
        self.assertTrue(added.exists())
        operation = failure['operation_id']
        self.assertEqual(self.remote_record(operation)['phase'], 'published')
        self.assertFalse(self.registry.exists())
        del self.env['RELAY_TEST_MUTATE_ACTION']
        del self.env['RELAY_TEST_MUTATE_PATH']
        added.rmdir()
        self.assertEqual(self.resume(operation)['status'], 'SUCCESS')

    def test_unborn_git_and_source_capture_quota_recovery(self):
        subprocess.run(['git', 'init', '-q', '-b', 'main', str(self.source)], check=True)
        imp.git(self.source, 'add', 'file')
        self.env['RELAY_ARTIFACT_LIMIT_BYTES'] = '1'
        failure = self.apply(success=False)
        self.assertIn('artifact_quota', failure['error'])
        operation = failure['operation_id']
        self.assertFalse(self.destination.exists())
        del self.env['RELAY_ARTIFACT_LIMIT_BYTES']
        self.assertEqual(self.resume(operation)['status'], 'SUCCESS')
        self.assertEqual(imp.git(self.destination, 'ls-files', '--stage', '-z'), imp.git(self.source, 'ls-files', '--stage', '-z'))
        self.assertEqual(imp.git(self.destination, 'symbolic-ref', 'HEAD'), b'refs/heads/main\n')

    def test_unsupported_paths_and_source_limits_are_blocked_in_review(self):
        from relay_lib.first_push import source_inventory
        (self.source / 'File').write_text('case collision')
        self.assertIn('path_collision', self.run_cli(*self.options, '--dry-run', success=False)['error'])
        (self.source / 'File').unlink()
        (self.source / 'link').symlink_to('file')
        self.assertIn('unsupported_file', self.run_cli(*self.options, '--dry-run', success=False)['error'])
        (self.source / 'link').unlink()
        with patch.object(protocol, 'MAX_BYTES', 1):
            with self.assertRaisesRegex(ValueError, 'project_limit'):
                source_inventory(self.source)

    def test_parent_swap_during_publication_cannot_escape_reviewed_root(self):
        operation = self.interrupt('verify')
        record = self.local_record(operation)
        outside = self.vm / 'outside'
        (outside / 'new-workspace').mkdir(parents=True)
        (outside / 'new-workspace/user-data').write_text('preserve')
        moved = self.vm / 'moved-projects'
        actual_publish = first_push_vm.publish_noreplace
        def swap_then_publish(*args, **kwargs):
            self.projects.rename(moved)
            self.projects.symlink_to(outside)
            return actual_publish(*args, **kwargs)
        with self.vm_environment(), patch.object(first_push_vm, 'publish_noreplace', side_effect=swap_then_publish):
            with self.assertRaises(ValueError):
                first_push_vm.dispatch('first_push_publish', {'operation_id': operation, 'endpoint': record['endpoint']})
        self.assertEqual((outside / 'new-workspace/user-data').read_text(), 'preserve')
        self.assertEqual((moved / 'new-workspace/file').read_text(), 'initial')
        self.projects.unlink()
        moved.rename(self.projects)
        self.assertEqual(self.resume(operation)['status'], 'SUCCESS')

    def test_lost_local_receipt_after_remote_completion_is_recoverable(self):
        operation = self.interrupt('ack')
        record = self.local_record(operation)
        workspace_id = self.remote_record(operation)['workspace_id']
        for command in (
            ['push', '--workspace', workspace_id, '--project', str(self.source), '--file', 'file', '--dry-run'],
            ['push', '--workspace', workspace_id, '--project', str(self.source)],
            ['pull', '--workspace', workspace_id, '--into', str(self.source), '--update', '--dry-run'],
        ):
            refused = subprocess.run([str(RELAY), *command, '--vm', 'fixture', '--include-secrets', '--json'],
                                     env=self.env, capture_output=True, text=True)
            self.assertNotEqual(refused.returncode, 0)
            self.assertIn('first-push --resume ' + operation, refused.stdout + refused.stderr)
        # Guard against ever treating a copied remote terminal phase as a fully
        # written desktop receipt after a crash between local journal writes.
        record['phase'] = 'completed'
        record.pop('receipt', None)
        imp.write_json_atomic(self.desktop / '.relay-v0/first-push' / (operation + '.json'), record)
        self.assertEqual(self.resume(operation)['status'], 'SUCCESS')
        with patch.dict(os.environ, self.env, clear=True):
            pair = json.loads(upd.pairing_path(self.source).read_text())
        self.assertFalse(pair['first_push_pending'])

    def test_missing_operation_on_changed_controller_is_not_a_successful_abort(self):
        operation = self.interrupt('begin', when='before')
        settings = self.helper.parent / 'relay-handoff.env'
        original = settings.read_text()
        settings.write_text(original + 'RELAY_CONTROLLER_STATE_DIR=' + shlex.quote(str(self.vm / 'other-controller')) + '\n')
        failure = self.run_cli('--abort', operation, success=False)
        self.assertIn('VM_IDENTITY_CHANGED', failure['error'])
        self.assertNotEqual(self.local_record(operation)['phase'], 'aborted')
        settings.write_text(original)
        self.assertEqual(self.run_cli('--abort', operation)['status'], 'ABORTED')

    def test_collision_after_transfer_preserves_new_user_directory(self):
        operation = self.interrupt('verify')
        self.destination.mkdir()
        (self.destination / 'user-data').write_text('new independent data')
        self.assertIn('destination_exists', self.resume(operation, success=False)['error'])
        self.assertEqual(self.run_cli('--abort', operation)['status'], 'ABORTED')
        self.assertEqual((self.destination / 'user-data').read_text(), 'new independent data')

    def test_registry_corruption_after_pairing_stops_acknowledgment(self):
        operation = self.interrupt('pair')
        self.registry.write_text('{damaged')
        self.resume(operation, success=False)
        self.assertEqual(self.remote_record(operation)['phase'], 'paired')
        self.assertEqual(self.registry.read_text(), '{damaged')
        other = self.projects / 'other'
        other.mkdir()
        self.registry.write_text(json.dumps({'roots': [str(other)]}))
        self.assertEqual(self.resume(operation)['status'], 'SUCCESS')
        self.assertEqual(set(json.loads(self.registry.read_text())['roots']), {str(other), str(self.destination)})

    def test_default_registry_matches_helper_lookup_with_custom_controller(self):
        settings = self.helper.parent / 'relay-handoff.env'
        settings.write_text('\n'.join(line for line in settings.read_text().splitlines()
                                     if not line.startswith('RELAY_WORKSPACE_REGISTRY_FILE=')) + '\n')
        receipt = self.apply()
        listed = self.run_cli('--vm', 'fixture', '--json', command='workspaces')
        self.assertIn(receipt['workspace_id'], [workspace['id'] for workspace in listed['workspaces']])
        self.assertTrue((self.vm / '.relay-v0/controller/workspaces.json').exists())

    def test_local_pair_write_failures_before_and_after_replace_resume(self):
        from relay_lib import first_push
        for index, after_replace in enumerate((False, True)):
            with self.subTest(after_replace=after_replace):
                if index:
                    self.source = self.desktop / 'second-source'
                    self.source.mkdir()
                    (self.source / 'file').write_text('initial')
                    self.options = ['--project', str(self.source), '--vm', 'fixture', '--root-id', self.root_id, '--name', 'second-workspace']
                operation = self.interrupt('pair')
                record = self.local_record(operation)
                path = self.desktop / '.relay-v0/first-push' / (operation + '.json')
                with patch.dict(os.environ, self.env, clear=True):
                    pairfile = upd.pairing_path(self.source)
                    original = imp.write_json_atomic
                    def fail_pair_write(target, value):
                        if target == pairfile:
                            if after_replace:
                                original(target, value)
                            raise OSError(28, 'Injected local pairing write failure')
                        return original(target, value)
                    with patch.object(imp, 'write_json_atomic', side_effect=fail_pair_write):
                        with self.assertRaises(OSError):
                            first_push.finish(path, record)
                self.assertEqual(self.remote_record(operation)['phase'], 'paired')
                self.assertEqual(self.resume(operation)['status'], 'SUCCESS')

    def test_duplicate_terminal_steps_and_mismatched_acknowledgment(self):
        receipt = self.apply()
        operation = receipt['operation_id']
        record = self.remote_record(operation)
        request = {'operation_id': operation, 'endpoint': record['endpoint']}
        with self.vm_environment():
            for action in ('verify', 'publish', 'register', 'pair'):
                self.assertEqual(first_push_vm.dispatch('first_push_' + action, request)['phase'], 'completed')
            with self.assertRaisesRegex(ValueError, 'checkpoint_mismatch'):
                first_push_vm.dispatch('first_push_ack', dict(request, checkpoint={}))
        self.assertEqual((self.destination / 'file').read_text(), 'initial')


if __name__ == '__main__':
    unittest.main()
