import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { SessionManager } from '../lib/sessions.mjs';
import { SessionStore } from '../lib/session-store.mjs';
import { bootId, ExecutionScopes } from '../lib/execution-scope.mjs';
import { createRelayServer } from '../server.mjs';
import { FakeCgroupFs } from './fixtures/fake-cgroup-fs.mjs';

const BASE = '/cg/relay-pwa.service';
const PROMPT = 'TOP-SECRET-PROMPT-DO-NOT-LOG';

// Seeds the durable state a crashed controller leaves behind, then starts a new controller.
async function crashed(work, { phase = 'initialized', turn = false, scope = 'recorded', previous = false, populated = 0, mutate, managerOptions = {} } = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), 'relay-recovery-'));
  const workspace = { id: 'w1', path: directory };
  await writeFile(path.join(directory, 'edited.txt'), 'interrupted edit\n');
  const fake = new FakeCgroupFs('/cg'); fake.addGroup(BASE);
  const scopes = new ExecutionScopes({ root: '/cg', baseDirectory: BASE, fs: fake });
  const logs = [];
  const store = new SessionStore(path.join(directory, 'sessions'));
  const body = { text: PROMPT, idempotencyKey: randomUUID(), createdAt: Date.now() };
  const { input, digest } = SessionStore.request(body);
  const boot = await bootId();
  const { session } = store.reserve({ owner: 'owner', workspace, key: body.idempotencyKey, input, digest, bootId: previous ? 'previous-boot-id' : boot });
  store.append(session.id, 'delta', { text: 'work before the crash' });
  let record = null;
  if (scope === 'recorded') {
    record = await scopes.create(session.id);
    if (phase !== 'prepared') record.phase = phase === 'initialized' ? 'initialized' : 'launching';
    if (phase === 'initialized') record.armed = true;
    for (let pid = 1; pid <= populated; pid++) fake.join(record.directory, 1000 + pid);
    store.update(session.id, { scope: JSON.stringify(record) });
  }
  if (turn) store.update(session.id, { thread_id: 't', turn_id: 'turn' });
  store.close();
  await mutate?.({ fake, record, scopes, session, directory });
  const make = () => new SessionManager({ stateDirectory: directory, scopes, log: (entry) => logs.push(entry), run: async () => { throw new Error('A recovered session must never re-run its prompt.'); }, ...managerOptions });
  let manager;
  try {
    manager = make(); await manager.ready;
    await work({ manager, fake, scopes, logs, session, record, workspace, directory, restart: async () => { await manager.close(); manager = make(); await manager.ready; return manager; } });
  } finally { await manager?.close(); await rm(directory, { recursive: true, force: true }); }
}
const stateOf = (manager, id) => manager.store.raw(id).state;
const guards = (manager) => manager.store.db.prepare('SELECT COUNT(*) AS n FROM workspace_guards').get().n;
const blockedStart = (manager, workspace) => assert.rejects(manager.start('owner', workspace, { text: 'second writer', idempotencyKey: randomUUID(), createdAt: Date.now() }), /active or uncertain/);

test('controller restart with a live orphan: blocked with a specific reason, inspection is read-only, terminate recovers', async () => crashed(async ({ manager, fake, session, record, workspace, directory, logs }) => {
  assert.equal(stateOf(manager, session.id), 'UNCERTAIN');
  assert.equal(guards(manager), 1);
  await blockedStart(manager, workspace);
  const inspection = await manager.recovery('owner', 'w1', session.id);
  assert.equal(inspection.evidence.code, 'SCOPE_POPULATED');
  assert.equal(inspection.evidence.detail.populated, 2);
  assert.deepEqual(inspection.actions, ['recheck', 'terminate']);
  assert.match(inspection.evidence.message, /2 processes still running/);
  assert.equal(fake.groups.get(record.directory).kills, 0, 'inspection must not signal anything');
  await assert.rejects(manager.recovery('owner', 'w1', session.id, 'recheck', inspection.session.generation), (error) => { assert.equal(error.code, 'SCOPE_POPULATED'); assert.deepEqual(error.recovery.actions, ['recheck', 'terminate']); assert.match(error.message, /Terminate owned task/); return true; });
  assert.equal(stateOf(manager, session.id), 'UNCERTAIN'); assert.equal(guards(manager), 1);
  const recovered = await manager.recovery('owner', 'w1', session.id, 'terminate', inspection.session.generation);
  assert.equal(recovered.session.state, 'INTERRUPTED');
  assert.equal(guards(manager), 0, 'the guard is released only after verified termination');
  assert.equal(await readFile(path.join(directory, 'edited.txt'), 'utf8'), 'interrupted edit\n', 'interrupted edits are preserved');
  assert.ok(manager.store.events(session.id).some((event) => event.text === 'work before the crash'), 'session history is preserved');
  assert.ok(manager.store.db.prepare("SELECT 1 FROM recovery_audit WHERE action='requested:terminate'").get());
  assert.equal(fake.groups.has(record.directory), false, 'the closed scope is gone');
  assert.ok(logs.some((entry) => entry.event === 'recovery.result' && entry.code === 'SCOPE_POPULATED'));
}, { populated: 2 }));

test('terminate works for a task that never finished initializing (the former dead end where Terminate never ran)', async () => crashed(async ({ manager, session, record, fake }) => {
  assert.equal(stateOf(manager, session.id), 'UNCERTAIN');
  const { session: { generation } } = await manager.recovery('owner', 'w1', session.id);
  assert.equal((await manager.recovery('owner', 'w1', session.id, 'terminate', generation)).session.state, 'INTERRUPTED');
  assert.equal(fake.groups.has(record.directory), false);
}, { phase: 'launching', populated: 1 }));

test('pre-join wrapper crash: the empty scope is closed at startup and the session recovers without an administrator', async () => crashed(async ({ manager, fake, session, record, workspace, logs }) => {
  assert.equal(stateOf(manager, session.id), 'INTERRUPTED');
  assert.equal(guards(manager), 0);
  assert.equal(fake.groups.has(record.directory), false, 'the scope was closed so a surviving launcher can never join it');
  assert.throws(() => fake.join(record.directory, 4242), { code: 'ENOENT' });
  assert.ok(logs.find((entry) => entry.event === 'recovery.result' && entry.proof === 'empty-scope-fenced'));
  const audit = manager.store.db.prepare("SELECT evidence FROM recovery_audit WHERE action='INTERRUPTED'").get();
  assert.equal(JSON.parse(audit.evidence).proof, 'empty-scope-fenced');
  assert.doesNotThrow(() => manager.store.assertWorkspaceIdle(workspace), 'the workspace is writable again');
}, { phase: 'launching' }));

test('a launcher that joins just before the startup fence keeps the session blocked until terminated', async () => crashed(async ({ manager, session, record, fake }) => {
  assert.equal(stateOf(manager, session.id), 'UNCERTAIN');
  assert.ok(fake.groups.has(record.directory));
  const inspection = await manager.recovery('owner', 'w1', session.id);
  assert.equal(inspection.evidence.code, 'SCOPE_POPULATED');
}, { phase: 'launching', mutate: ({ fake, record }) => fake.join(record.directory, 4242) }));

test('crash before the scope was recorded: nothing can have been launched, so the session is released', async () => crashed(async ({ manager, session, logs }) => {
  assert.equal(stateOf(manager, session.id), 'INTERRUPTED');
  assert.ok(logs.find((entry) => entry.proof === 'never-launched'));
}, { scope: 'none' }));

test('a scope directory left unrecorded by a crash between mkdir and commit is cleaned up', async () => crashed(async ({ manager, session, fake }) => {
  assert.equal(stateOf(manager, session.id), 'INTERRUPTED');
  assert.equal(fake.groups.has(`${BASE}/relay-task-${session.id}`), false);
}, { scope: 'none', mutate: ({ fake, session }) => fake.addGroup(`${BASE}/relay-task-${session.id}`) }));

test('missing cgroup (removed with the service) is positive proof and recovers automatically', async () => crashed(async ({ manager, session, logs }) => {
  assert.equal(stateOf(manager, session.id), 'INTERRUPTED');
  assert.ok(logs.find((entry) => entry.proof === 'cgroup-removed' && entry.stopped === true));
}, { mutate: ({ fake, record }) => fake.rmdir(record.directory) }));

test('missing cgroup while the cgroup2 mount is not visible stays blocked with an actionable reason', async () => crashed(async ({ manager, session, fake }) => {
  assert.equal(stateOf(manager, session.id), 'UNCERTAIN'); assert.equal(guards(manager), 1);
  const { evidence, actions } = await manager.recovery('owner', 'w1', session.id);
  assert.equal(evidence.code, 'SCOPE_MOUNT_UNAVAILABLE'); assert.deepEqual(actions, ['recheck']);
  assert.match(evidence.nextStep, /ProtectControlGroups=no/);
  fake.mount = { type: 0x63677270 };
  const recovered = await manager.recovery('owner', 'w1', session.id, 'recheck', evidence && manager.store.raw(session.id).last_event);
  assert.equal(recovered.session.state, 'INTERRUPTED');
}, { mutate: ({ fake, record }) => { fake.rmdir(record.directory); fake.mount = { type: 0x01021994 }; } }));

test('reused identity: nothing is signaled or removed and the reason says so', async () => crashed(async ({ manager, session, record, fake }) => {
  assert.equal(stateOf(manager, session.id), 'UNCERTAIN');
  const inspection = await manager.recovery('owner', 'w1', session.id);
  assert.equal(inspection.evidence.code, 'SCOPE_IDENTITY_CHANGED'); assert.deepEqual(inspection.actions, ['recheck']);
  await assert.rejects(manager.recovery('owner', 'w1', session.id, 'terminate', inspection.session.generation), { code: 'SCOPE_IDENTITY_CHANGED' });
  const group = fake.groups.get(record.directory);
  assert.equal(group.kills, 0); assert.equal(group.procs.size, 1); assert.equal(guards(manager), 1);
}, { mutate: ({ fake, record }) => { fake.replace(record.directory); fake.join(record.directory, 77); } }));

test('permission failure keeps the guard, names the missing permission and recovers once it is fixed', async () => crashed(async ({ manager, session, record, fake }) => {
  assert.equal(stateOf(manager, session.id), 'UNCERTAIN');
  const inspection = await manager.recovery('owner', 'w1', session.id);
  assert.equal(inspection.evidence.code, 'SCOPE_PERMISSION_DENIED');
  assert.equal(inspection.evidence.detail.operation, 'remove'); assert.equal(inspection.evidence.detail.errno, 'EACCES');
  assert.match(inspection.evidence.nextStep, /relay-pwa-v14\.conf/);
  await assert.rejects(manager.recovery('owner', 'w1', session.id, 'recheck', inspection.session.generation), (error) => { assert.equal(error.code, 'SCOPE_PERMISSION_DENIED'); assert.match(error.message, /not permitted/); return true; });
  assert.equal(guards(manager), 1); assert.ok(fake.groups.has(record.directory));
  fake.faults.length = 0;
  assert.equal((await manager.recovery('owner', 'w1', session.id, 'recheck', manager.store.raw(session.id).last_event)).session.state, 'INTERRUPTED');
}, { phase: 'launching', mutate: ({ fake }) => { fake.fail('rmdir', /relay-task/, 'EACCES'); fake.fail('access', BASE, 'EACCES'); } }));

test('a bare inspection of an empty, unfenced scope reports it and changes nothing; recheck closes it', async () => crashed(async ({ manager, session, record, fake }) => {
  assert.equal(stateOf(manager, session.id), 'UNCERTAIN');
  fake.faults.length = 0;
  const inspection = await manager.recovery('owner', 'w1', session.id);
  assert.equal(inspection.evidence.code, 'SCOPE_EMPTY_UNFENCED'); assert.ok(fake.groups.has(record.directory));
  assert.equal((await manager.recovery('owner', 'w1', session.id, 'recheck', inspection.session.generation)).evidence.proof, 'empty-scope-fenced');
}, { phase: 'launching', mutate: ({ fake }) => fake.fail('rmdir', /relay-task/, 'EACCES', { times: 1 }) }));

test('host reboot: a new boot ID proves prior processes ended even when the old scope cannot be inspected', async () => crashed(async ({ manager, session, fake, logs }) => {
  assert.equal(stateOf(manager, session.id), 'INTERRUPTED');
  assert.equal(fake.calls.length, 0, 'no cgroup path was consulted after a reboot');
  assert.ok(logs.find((entry) => entry.proof === 'host-boot-changed' && entry.bootMatch === false));
}, { previous: true, mutate: ({ fake }) => { fake.calls.length = 0; fake.fail('lstat', /relay-task/, 'EACCES'); } }));

test('a stopped task with a published preview stays guarded until the preview is closed', async () => crashed(async ({ manager, session }) => {
  assert.equal(stateOf(manager, session.id), 'UNCERTAIN');
  assert.match(manager.store.raw(session.id).reason, /preview/);
  const stopped = [];
  manager.stopPreview = async (port) => { stopped.push(port); };
  const recovered = await manager.recovery('owner', 'w1', session.id, 'recheck', manager.store.raw(session.id).last_event);
  assert.equal(recovered.session.state, 'INTERRUPTED'); assert.deepEqual(stopped, [8123]);
}, { mutate: ({ session, directory }) => { const store = new SessionStore(path.join(directory, 'sessions')); store.db.prepare('INSERT INTO preview_ports(port,session_id,url) VALUES(?,?,?)').run(8123, session.id, 'https://preview.invalid/'); store.close(); } }));

test('startup reconciliation is time-boxed: a hung filesystem leaves the session guarded and the controller starts', async () => crashed(async ({ manager, session, logs }) => {
  assert.equal(stateOf(manager, session.id), 'UNCERTAIN');
  assert.ok(logs.find((entry) => entry.code === 'RECONCILE_TIMEOUT'));
  assert.equal(guards(manager), 1);
}, { mutate: ({ fake }) => { fake.lstat = () => new Promise(() => {}); }, managerOptions: { startupReconcileMs: 150 } }));

test('recovery logs are structured, allowlisted and never contain prompts or filesystem paths', async () => crashed(async ({ manager, session, logs, directory }) => {
  await manager.recovery('owner', 'w1', session.id);
  const text = JSON.stringify(logs);
  assert.ok(logs.length >= 2);
  assert.ok(!text.includes(PROMPT)); assert.ok(!text.includes(directory)); assert.ok(!text.includes('/cg'));
  const allowed = new Set(['event', 'sessionId', 'code', 'proof', 'action', 'stopped', 'fenced', 'populated', 'errno', 'phase', 'bootMatch', 'inodeMatch', 'attempt', 'elapsedMs', 'scope', 'operation', 'state', 'wrapperCode']);
  const { safeLogEntry } = await import('../lib/recovery-reasons.mjs');
  for (const entry of logs) assert.deepEqual(Object.keys(safeLogEntry(entry)).filter((key) => key !== 'ts' && !allowed.has(key)), []);
  const hostile = safeLogEntry({ event: 'recovery.result', sessionId: 'a b', code: '/etc/passwd; rm', errno: PROMPT, populated: 3 });
  assert.deepEqual(Object.keys(hostile).sort(), ['event', 'populated', 'ts']);
}, { populated: 1 }));

test('HTTP: a refused recovery returns the reason code, next step and which actions can help', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'relay-recovery-http-'));
  const fake = new FakeCgroupFs('/cg'); fake.addGroup(BASE);
  const scopes = new ExecutionScopes({ root: '/cg', baseDirectory: BASE, fs: fake });
  const store = new SessionStore(path.join(directory, 'controller', 'sessions'));
  const body = { text: 'x', idempotencyKey: randomUUID(), createdAt: Date.now() };
  const { input, digest } = SessionStore.request(body);
  const { session } = store.reserve({ owner: 'owner', workspace: { id: 'w1', path: directory }, key: body.idempotencyKey, input, digest, bootId: await bootId() });
  const record = await scopes.create(session.id); record.armed = true; fake.join(record.directory, 5); fake.immortal = true;
  store.update(session.id, { scope: JSON.stringify(record) }); store.close();
  const server = createRelayServer({ ownerLogin: 'owner', sessionOptions: { stateDirectory: path.join(directory, 'controller'), scopes, log: () => {} },
    findWorkspace: async (id) => id === 'w1' ? { id, path: directory } : null, listModels: async () => [] });
  await server.sessions.ready; await new Promise((done) => server.listen(0, '127.0.0.1', done));
  try {
    const url = `http://127.0.0.1:${server.address().port}/api/workspaces/w1/sessions/${session.id}/recovery`;
    const headers = { 'Tailscale-User-Login': 'owner', 'Content-Type': 'application/json' };
    const inspection = await (await fetch(url, { headers })).json();
    assert.equal(inspection.evidence.code, 'SCOPE_POPULATED');
    const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ action: 'terminate', generation: inspection.session.generation }) });
    const data = await response.json();
    assert.equal(response.status, 409); assert.equal(data.code, 'SCOPE_KILL_TIMEOUT');
    assert.deepEqual(data.recovery.actions, ['recheck', 'terminate']); assert.match(data.error, /not been confirmed stopped/);
  } finally { server.closeAllConnections(); await new Promise((done) => server.close(done)); await server.sessions.close(); await rm(directory, { recursive: true, force: true }); }
});
