import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ExecutionScopes } from '../lib/execution-scope.mjs';

const currentBoot = '11111111-1111-4111-8111-111111111111';
const prior = { unit: 'relay-pwa.service', invocationId: 'a'.repeat(32), controlGroup: '/system.slice/relay-pwa.service', killMode: 'control-group', sendSIGKILL: 'yes', mainPid: 100, activeState: 'active' };
class Scopes extends ExecutionScopes {
  constructor() { super(); this.service = { ...prior, invocationId: 'b'.repeat(32), mainPid: 200 }; this.creator = null; this.absent = true; this.identity = null; }
  async currentBoot() { return currentBoot; }
  async base() { return '/sys/fs/cgroup/system.slice/relay-pwa.service'; }
  async serviceIdentity() { return this.service; }
  async processIdentity(pid) { return pid === 101 ? this.child : this.creator; }
  async membersAbsent() { return this.absent; }
  async scopeIdentity() { if (this.identity instanceof Error) throw this.identity; if (this.identity) return this.identity; throw Object.assign(new Error('missing'), { code: 'ENOENT' }); }
}
async function fixture(work) {
  const directory = await mkdtemp(path.join(tmpdir(), 'relay-execution-evidence-'));
  const scopes = new Scopes();
  const scope = { version: 2, directory: `${await scopes.base()}/relay-task-11111111-1111-1111-1111-111111111111`, inode: '123', bootId: currentBoot, armed: true,
    controller: { directory: await scopes.base(), inode: '99', process: { pid: 100, startTicks: '456' }, service: prior }, receipt: path.join(directory, 'joined.json') };
  await writeFile(scope.receipt, JSON.stringify({ version: 1, directory: scope.directory, inode: scope.inode, bootId: scope.bootId, pid: 101, startTicks: '789' }));
  try { await work(scopes, scope); } finally { await rm(directory, { recursive: true, force: true }); }
}
test('missing scope requires durable join, prior controller death, changed service invocation and no descendants', async () => fixture(async (scopes, scope) => {
  const result = await scopes.verify(scope);
  assert.equal(result.stopped, true);
  assert.equal(result.proof, 'replaced-systemd-invocation');
  assert.equal((await scopes.stop(scope)).proof, result.proof);
  assert.equal(await scopes.ownsPort(scope, 3000), false);
}));
test('missing cgroup alone, even armed legacy scope, never proves termination', async () => fixture(async (scopes, scope) => {
  await assert.rejects(scopes.verify({ ...scope, version: undefined }), /durable startup/);
  await rm(scope.receipt);
  await assert.rejects(scopes.verify(scope), /durable startup/);
}));
for (const [name, mutate, message] of [
  ['same invocation', (s) => { s.service = prior; }, /invocation replacement/],
  ['unsafe kill mode', (s) => { s.service.killMode = 'process'; }, /invocation replacement/],
  ['SIGKILL disabled', (s) => { s.service.sendSIGKILL = 'no'; }, /invocation replacement/],
  ['controller alive', (s) => { s.creator = { startTicks: '456', state: 'S' }; }, /still alive/],
  ['escaped execution process', (s) => { s.child = { startTicks: '789', state: 'S' }; }, /still alive outside/],
  ['surviving descendants', (s) => { s.absent = false; }, /surviving descendants/],
  ['unreadable procfs', (s) => { s.membersAbsent = async () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); }; }, /denied/],
]) test(`missing scope blocks ${name}`, async () => fixture(async (scopes, scope) => { mutate(scopes); await assert.rejects(scopes.verify(scope), message); }));
test('PID reuse does not mistake an unrelated process for the old controller', async () => fixture(async (scopes, scope) => {
  scopes.creator = { startTicks: '999', state: 'S' };
  assert.equal((await scopes.verify(scope)).stopped, true);
}));
test('stale inode, permissions, malformed membership and unfenced startup remain blocked', async () => fixture(async (scopes, scope) => {
  scopes.identity = { canonical: scope.directory, inode: '999' };
  await assert.rejects(scopes.stop(scope), /identity changed/);
  scopes.identity = Object.assign(new Error('permission'), { code: 'EACCES' });
  await assert.rejects(scopes.verify(scope), /permissions prevent/);
  scopes.identity = { canonical: scope.directory, inode: scope.inode, events: 'garbage' };
  await assert.rejects(scopes.verify(scope), /malformed/);
  scopes.identity.events = 'populated 0\n'; scope.armed = false; await rm(scope.receipt);
  await assert.rejects(scopes.verify(scope), /not fenced/);
}));
test('changed boot safely proves termination without consulting stale scope identity', async () => fixture(async (scopes, scope) => {
  scope.bootId = '22222222-2222-4222-8222-222222222222'; scopes.identity = new Error('must not read');
  assert.deepEqual(await scopes.stop(scope), { stopped: true, proof: 'host-boot-changed' });
}));
test('changed invocation during verification is rejected', async () => fixture(async (scopes, scope) => {
  let reads = 0; scopes.serviceIdentity = async () => ({ ...scopes.service, mainPid: ++reads });
  await assert.rejects(scopes.verify(scope), /changed during recovery/);
}));
test('a populated recorded scope cannot be declared stopped even after controller replacement', async () => fixture(async (scopes, scope) => {
  scopes.identity = { canonical: scope.directory, inode: scope.inode, events: 'populated 1\n' };
  assert.equal((await scopes.verify(scope)).stopped, false);
}));

test('fresh unlaunched scope can be inspected locally but is never restart stop evidence', async () => fixture(async (scopes, scope) => {
  scope.armed = false; await rm(scope.receipt);
  scopes.identity = { canonical: scope.directory, inode: scope.inode, events: 'populated 0\n' };
  assert.deepEqual(await scopes.inspectUnlaunched(scope), { empty: true, inode: scope.inode });
  await assert.rejects(scopes.verify(scope), /not fenced/);
}));

test('prerequisite check never asks for unfenced execution-stop proof and always discards its scope', async () => {
  const { checkPrerequisites } = await import('../../deploy/check-v14-prerequisites.mjs');
  const calls = [];
  const scope = {};
  const scopes = { available: async () => calls.push('available'), create: async () => { calls.push('create'); return scope; },
    inspectUnlaunched: async (value) => { assert.equal(value, scope); calls.push('inspect'); },
    verify: async () => assert.fail('Fresh scope has no startup fence'),
    discardUnlaunched: async (value) => { assert.equal(value, scope); calls.push('discard'); } };
  await checkPrerequisites({ scopes, log: () => {} });
  assert.deepEqual(calls, ['available', 'create', 'inspect', 'discard']);
  scopes.inspectUnlaunched = async () => { throw new Error('identity changed'); };
  await assert.rejects(checkPrerequisites({ scopes, log: () => {} }), /identity changed/);
  assert.equal(calls.at(-1), 'discard');
});


test('termination directory descriptor cannot be redirected to a replacement scope', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'relay-kill-identity-'));
  const directory = path.join(root, 'scope'), old = path.join(root, 'old');
  await mkdir(directory); await writeFile(path.join(directory, 'cgroup.kill'), 'original');
  const scope = { directory, inode: String((await stat(directory)).ino) };
  const scopes = new ExecutionScopes();
  try {
    await scopes.withScopeDirectory(scope, async (anchored) => {
      await rename(directory, old); await mkdir(directory);
      await writeFile(path.join(directory, 'cgroup.kill'), 'unrelated');
      await writeFile(path.join(anchored, 'cgroup.kill'), '1');
    });
    assert.equal(await readFile(path.join(old, 'cgroup.kill'), 'utf8'), '1');
    assert.equal(await readFile(path.join(directory, 'cgroup.kill'), 'utf8'), 'unrelated');
    await assert.rejects(scopes.withScopeDirectory(scope, () => assert.fail('must not signal replacement')), /identity changed/);
  } finally { await rm(root, { recursive: true, force: true }); }
});


for (const value of [undefined, null, '', 'boot', 'not-a-uuid', '11111111-1111-4111-8111-11111111111Z']) test(`malformed boot identity ${String(value)} never proves a reboot`, async () => fixture(async (scopes, scope) => {
  scope.bootId = value;
  await assert.rejects(scopes.verify(scope), { code: 'SCOPE_BOOT_UNVERIFIED' });
}));
