import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { bootId, ExecutionScopes } from '../lib/execution-scope.mjs';
import { RecoveryError } from '../lib/recovery-reasons.mjs';
import { FakeCgroupFs } from './fixtures/fake-cgroup-fs.mjs';

const BASE = '/cg/relay-pwa.service';
async function harness() {
  const fake = new FakeCgroupFs('/cg'); fake.addGroup(BASE);
  const scopes = new ExecutionScopes({ root: '/cg', baseDirectory: BASE, fs: fake });
  const id = randomUUID(), scope = await scopes.create(id);
  return { fake, scopes, id, scope };
}
const rejectsWith = (work, code) => assert.rejects(work, (error) => { assert.ok(error instanceof RecoveryError, `expected RecoveryError, got ${error}`); assert.equal(error.code, code); return true; });

test('a freshly created scope is empty, recorded with identity and an unlaunched phase', async () => {
  const { scopes, scope, id } = await harness();
  assert.equal(scope.phase, 'prepared'); assert.equal(scope.id, id);
  assert.deepEqual(await scopes.verify(scope, { sessionId: id }), { stopped: true, proof: 'verified-cgroup-membership', fenced: false, scope: `relay-task-${id}` });
});

test('missing cgroup is proof of stop only while the cgroup2 mount is visible', async () => {
  const { fake, scopes, scope } = await harness();
  await fake.rmdir(scope.directory);
  assert.deepEqual(await scopes.verify(scope), { stopped: true, proof: 'cgroup-removed', fenced: true, scope: scope.directory.split('/').pop() });
  fake.mount = { type: 0x01021994 }; // tmpfs: the path is merely hidden, not removed
  await rejectsWith(scopes.verify(scope), 'SCOPE_MOUNT_UNAVAILABLE');
  fake.mount = { type: 0x63677270 }; fake.fail('statfs', BASE, 'ENOENT');
  await rejectsWith(scopes.verify(scope), 'SCOPE_MOUNT_UNAVAILABLE');
});

test('populated scope reports the process count and terminate kills only after identity verification', async () => {
  const { fake, scopes, scope } = await harness();
  fake.join(scope.directory, 11); fake.join(scope.directory, 12);
  const evidence = await scopes.verify(scope);
  assert.equal(evidence.stopped, false); assert.equal(evidence.populated, 2);
  assert.equal((await scopes.stop(scope)).stopped, true);
  assert.equal(fake.groups.get(scope.directory).kills, 1);
});

test('descendants that survive the kill produce a retryable timeout reason with a count', async () => {
  const { fake, scopes, scope } = await harness();
  fake.immortal = true; fake.join(scope.directory, 11);
  await assert.rejects(scopes.stop(scope), (error) => { assert.equal(error.code, 'SCOPE_KILL_TIMEOUT'); assert.equal(error.detail.populated, 1); assert.match(error.message, /not been confirmed stopped/); return true; });
});

test('permission failures are classified by operation and never reported as stopped', async () => {
  for (const [operation, matcher, trigger] of [['lstat', /relay-task/, (s) => s.verify], ['readFile', 'cgroup.events', (s) => s.verify]]) {
    const { fake, scopes, scope } = await harness();
    fake.fail(operation, matcher, 'EACCES');
    await assert.rejects(trigger(scopes).call(scopes, scope), (error) => { assert.equal(error.code, 'SCOPE_PERMISSION_DENIED'); assert.equal(error.detail.errno, 'EACCES'); assert.equal(error.detail.operation, 'inspect'); return true; });
  }
  const { fake, scopes, scope } = await harness();
  fake.join(scope.directory, 11); fake.fail('writeFile', 'cgroup.kill', 'EACCES');
  await assert.rejects(scopes.stop(scope), (error) => { assert.equal(error.code, 'SCOPE_PERMISSION_DENIED'); assert.equal(error.detail.operation, 'kill'); assert.match(error.message, /signal/); return true; });
  assert.equal(fake.groups.get(scope.directory).procs.size, 1);
  const closed = await harness();
  closed.fake.fail('rmdir', /relay-task/, 'EACCES');
  await assert.rejects(closed.scopes.fence(closed.scope), (error) => { assert.equal(error.code, 'SCOPE_PERMISSION_DENIED'); assert.equal(error.detail.operation, 'remove'); return true; });
  assert.ok(closed.fake.groups.has(closed.scope.directory), 'a failed fence must leave the scope in place');
});

test('a reused scope identity is never signaled or removed', async () => {
  const { fake, scopes, scope } = await harness();
  fake.replace(scope.directory); fake.join(scope.directory, 99);
  fake.calls.length = 0;
  await rejectsWith(scopes.verify(scope), 'SCOPE_IDENTITY_CHANGED');
  await rejectsWith(scopes.stop(scope), 'SCOPE_IDENTITY_CHANGED');
  await rejectsWith(scopes.fence(scope), 'SCOPE_IDENTITY_CHANGED');
  await scopes.remove(scope);
  assert.equal(fake.calls.filter(([operation]) => operation === 'writeFile' || operation === 'rmdir').length, 0);
  assert.equal(fake.groups.get(scope.directory).procs.size, 1, 'the unrelated group is untouched');
});

test('a changed host boot ID proves stop without consulting cgroups', async () => {
  const { fake, scopes, scope } = await harness();
  fake.calls.length = 0;
  const evidence = await scopes.verify({ ...scope, bootId: `${await bootId()}-previous` });
  assert.deepEqual([evidence.stopped, evidence.proof], [true, 'host-boot-changed']);
  assert.equal(fake.calls.length, 0);
});

test('records that are malformed, foreign, or from another cgroup are refused with distinct reasons', async () => {
  const { scopes, scope, id } = await harness();
  await rejectsWith(scopes.verify(null), 'SCOPE_RECORD_INVALID');
  await rejectsWith(scopes.verify({ ...scope, inode: 5 }), 'SCOPE_RECORD_INVALID');
  await rejectsWith(scopes.verify(scope, { sessionId: randomUUID() }), 'SCOPE_RECORD_INVALID');
  await rejectsWith(scopes.verify({ ...scope, directory: `${BASE}/relay-task-not-a-uuid` }), 'SCOPE_RECORD_INVALID');
  await rejectsWith(scopes.verify({ ...scope, directory: `/cg/other.service/relay-task-${id}` }), 'SCOPE_BASE_MISMATCH');
});

test('the startup fence is atomic: an empty scope is closed and can no longer be joined', async () => {
  const { fake, scopes, scope, id } = await harness();
  const evidence = await scopes.fence(scope, { sessionId: id });
  assert.deepEqual([evidence.stopped, evidence.proof, evidence.fenced], [true, 'empty-scope-fenced', true]);
  assert.throws(() => fake.join(scope.directory, 42), { code: 'ENOENT' }, 'a late launcher cannot join a closed scope');
  assert.equal((await scopes.verify(scope)).proof, 'cgroup-removed');
});

test('a launcher that joins just before the fence wins: the scope is reported populated, not stopped', async () => {
  const { fake, scopes, scope } = await harness();
  fake.beforeRmdir = (target) => { if (target === scope.directory) fake.join(target, 77); };
  await assert.rejects(scopes.fence(scope), (error) => { assert.equal(error.code, 'SCOPE_POPULATED'); assert.equal(error.detail.populated, 1); return true; });
  assert.ok(fake.groups.has(scope.directory));
});

test('an empty scope that still has sub-groups cannot be fenced', async () => {
  const { fake, scopes, scope } = await harness();
  fake.addGroup(`${scope.directory}/child`);
  await rejectsWith(scopes.fence(scope), 'SCOPE_FENCE_BUSY');
});

test('an unrecorded scope directory left by a crash before its record was committed is discarded quietly', async () => {
  const { fake, scopes, scope, id } = await harness();
  await scopes.discardUnrecorded(id);
  assert.equal(fake.groups.has(scope.directory), false);
  await scopes.discardUnrecorded(id); // idempotent
  fake.addGroup(`${BASE}/relay-task-${id}`); fake.join(`${BASE}/relay-task-${id}`, 5);
  await scopes.discardUnrecorded(id);
  assert.ok(fake.groups.has(`${BASE}/relay-task-${id}`), 'a populated group is never removed');
});

test('the controller cgroup base is normalized, including a controller living in the cgroup root', async () => {
  for (const [entry, expected] of [['0::/', '/cg'], ['0::/system.slice/relay-pwa.service', '/cg/system.slice/relay-pwa.service']]) {
    const fake = new FakeCgroupFs('/cg');
    const scopes = new ExecutionScopes({ root: '/cg', fs: Object.assign(Object.create(fake), { readFile: async () => `1:name=systemd:/\n${entry}\n` }) });
    assert.equal(await scopes.base(), expected);
  }
});
