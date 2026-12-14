import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import test from 'node:test';
import { SessionManager } from '../lib/sessions.mjs';
import { FixtureScopes, deferred } from './fixtures/session-fixtures.mjs';

async function fixture(work) {
  const directory = await mkdtemp(path.join(tmpdir(), 'relay-manager-'));
  const scopes = new FixtureScopes(), complete = deferred(), started = deferred();
  let starts = 0, interrupts = 0;
  const manager = new SessionManager({ stateDirectory: path.join(directory, 'controller'), scopes,
    run: async ({ onEvent }) => { starts++; onEvent({ type: 'turn', threadId: 'thread1', turnId: 'turn1' }); onEvent({ type: 'delta', text: 'before disconnect', itemId: 'item1' }); started.resolve(); return complete.promise; },
    interrupt: async () => { interrupts++; }, openPreview: async (port) => ({ port, url: 'https://private.example/' }), stopPreview: async () => {},
  });
  const workspace = { id: 'w1', path: await realpath(directory) };
  const body = { text: 'work', createdAt: Date.now(), idempotencyKey: randomUUID() };
  await manager.ready;
  try { await work({ manager, scopes, complete, started, workspace, body, starts: () => starts, interrupts: () => interrupts }); }
  finally { complete.resolve({ status: 'completed' }); await Promise.all([...manager.active.values()].map((value) => value.work)); await manager.close(); await rm(directory, { recursive: true, force: true }); }
}
test('server-owned execution survives zero subscribers, deduplicates retry and confirms cancellation separately', async () => fixture(async ({ manager, started, complete, workspace, body, starts, interrupts }) => {
  const session = await manager.start('owner', workspace, body);
  await started.promise;
  assert.equal((await manager.start('owner', workspace, body)).id, session.id);
  assert.equal(starts(), 1);
  assert.equal(manager.listenerCount(session.id), 0);
  assert.equal(manager.store.raw(session.id).state, 'RUNNING');
  await manager.stop('owner', workspace.id, session.id);
  assert.equal(interrupts(), 1);
  assert.equal(manager.store.raw(session.id).state, 'CANCEL_REQUESTED');
  assert.ok(manager.store.db.prepare('SELECT 1 FROM workspace_guards').get());
  await manager.stop('owner', workspace.id, session.id); assert.equal(interrupts(), 1);
  const work = manager.active.get(session.id).work;
  complete.resolve({ status: 'interrupted' }); await work;
  assert.equal(manager.store.raw(session.id).state, 'INTERRUPTED');
  assert.equal(manager.store.db.prepare('SELECT COUNT(*) AS n FROM workspace_guards').get().n, 0);
}));
test('a running handoff gate prevents a task reservation until the handoff releases it', async () => fixture(async ({ manager, started, complete, workspace, body, starts }) => {
  const code = "import sys\nfrom relay_lib.export_workspace import turn_lock\nwith turn_lock('other-workspace', sys.argv[1]):\n print('ready', flush=True)\n sys.stdin.read()";
  const helper = spawn('python3', ['-c', code, workspace.path], { env: { ...process.env, RELAY_CONTROLLER_STATE_DIR: manager.directory, HOME: workspace.path }, stdio: ['pipe', 'pipe', 'pipe'] });
  try {
    const [ready] = await Promise.race([once(helper.stdout, 'data'), once(helper, 'exit').then(() => { throw new Error('Python handoff fixture exited before acquiring the gate.'); })]);
    assert.equal(String(ready).trim(), 'ready');
    await assert.rejects(manager.start('owner', workspace, body), /busy/);
    assert.equal(starts(), 0);
    assert.equal(manager.store.db.prepare('SELECT COUNT(*) AS n FROM workspace_guards').get().n, 0);
  } finally { helper.stdin.end(); if (helper.exitCode === null && helper.signalCode === null) await once(helper, 'exit'); }
  const session = await manager.start('owner', workspace, body);
  await started.promise;
  const work = manager.active.get(session.id).work;
  complete.resolve({ status: 'completed' }); await work;
  assert.equal(manager.store.raw(session.id).state, 'COMPLETED');
}));
test('simultaneous starts in sibling workspaces both reserve successfully', async () => fixture(async ({ manager, complete, workspace, body }) => {
  const firstPath = path.join(workspace.path, 'first'), secondPath = path.join(workspace.path, 'second');
  await mkdir(firstPath); await mkdir(secondPath);
  const [first, second] = await Promise.all([
    manager.start('owner', { id: 'first', path: firstPath }, body),
    manager.start('owner', { id: 'second', path: secondPath }, { ...body, idempotencyKey: randomUUID() }),
  ]);
  assert.notEqual(first.id, second.id);
  assert.equal(manager.store.db.prepare('SELECT COUNT(*) AS n FROM workspace_guards').get().n, 2);
  complete.resolve({ status: 'completed' });
  await Promise.all([...manager.active.values()].map((entry) => entry.work));
}));
test('server cleanup precedes terminal state and failed cleanup quarantines the workspace', async () => fixture(async ({ manager, scopes, started, complete, workspace, body }) => {
  const session = await manager.start('owner', workspace, body); await started.promise;
  scopes.failStop = true;
  const work = manager.active.get(session.id).work;
  complete.resolve({ status: 'completed' }); await work;
  assert.equal(manager.store.raw(session.id).state, 'UNCERTAIN');
  await assert.rejects(manager.start('owner', workspace, { ...body, idempotencyKey: randomUUID() }), /active or uncertain/);
  const inspection = await manager.recovery('owner', workspace.id, session.id);
  await assert.rejects(manager.recovery('owner', workspace.id, session.id, 'terminate', inspection.session.generation - 1), /changed/);
  scopes.failStop = false;
  const recovered = await manager.recovery('owner', workspace.id, session.id, 'terminate', inspection.session.generation);
  assert.equal(recovered.session.state, 'INTERRUPTED');
  assert.ok(manager.store.db.prepare('SELECT * FROM recovery_audit WHERE actor=?').get('owner'));
}));
test('preview is owned while active and removed before successful finalization', async () => fixture(async ({ manager, started, complete, workspace, body }) => {
  const session = await manager.start('owner', workspace, body); await started.promise;
  let removed = false;
  manager.stopPreview = async () => { assert.equal(manager.store.raw(session.id).state, 'RUNNING'); removed = true; };
  await manager.preview('owner', workspace.id, session.id, 8765);
  assert.equal((await manager.preview('owner', workspace.id, session.id, 8765)).port, 8765);
  const work = manager.active.get(session.id).work;
  complete.resolve({ status: 'completed' }); await work;
  assert.ok(removed); assert.equal(manager.store.raw(session.id).state, 'COMPLETED');
  await assert.rejects(manager.preview('owner', workspace.id, session.id, 8765), /only while/);
}));

test('task Stop cancels readiness and clears the preview reservation', async () => fixture(async ({ manager, started, workspace, body }) => {
  const session = await manager.start('owner', workspace, body); await started.promise;
  const checking = deferred();
  let publications = 0, removals = 0;
  manager.openPreview = async (port, { signal, checkOwnership }) => {
    assert.equal(await checkOwnership(), true);
    checking.resolve();
    await new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    publications++;
  };
  manager.stopPreview = async () => { removals++; };
  const rejected = assert.rejects(manager.preview('owner', workspace.id, session.id, 8765), /stopped/);
  await checking.promise;
  await manager.stop('owner', workspace.id, session.id);
  await rejected;
  assert.equal(publications, 0); assert.equal(removals, 1);
  assert.equal(manager.store.db.prepare('SELECT COUNT(*) AS n FROM preview_ports').get().n, 0);
  await assert.rejects(manager.preview('owner', workspace.id, session.id, 8765), /only while/);
}));

test('preview removal cancels in-flight readiness and allows a later retry', async () => fixture(async ({ manager, started, workspace, body }) => {
  const session = await manager.start('owner', workspace, body); await started.promise;
  const checking = deferred();
  manager.openPreview = async (port, { signal }) => {
    checking.resolve();
    await new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  };
  const rejected = assert.rejects(manager.preview('owner', workspace.id, session.id, 8765), /cancelled/);
  await checking.promise;
  assert.equal((await manager.removePreview('owner', workspace.id, 8765)).status, 'stopped');
  await rejected;
  assert.equal(manager.store.db.prepare('SELECT COUNT(*) AS n FROM preview_ports').get().n, 0);
  manager.openPreview = async (port) => ({ port, url: 'https://private.example/' });
  assert.equal((await manager.preview('owner', workspace.id, session.id, 8765)).port, 8765);
}));

test('task completion cancels readiness before releasing its workspace guard', async () => fixture(async ({ manager, started, complete, workspace, body }) => {
  const session = await manager.start('owner', workspace, body); await started.promise;
  const checking = deferred();
  manager.openPreview = async (port, { signal }) => {
    checking.resolve();
    await new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  };
  manager.stopPreview = async () => { assert.ok(manager.store.db.prepare('SELECT 1 FROM workspace_guards').get()); };
  const rejected = assert.rejects(manager.preview('owner', workspace.id, session.id, 8765), /finishing/);
  await checking.promise;
  const work = manager.active.get(session.id).work;
  complete.resolve({ status: 'completed' });
  await work; await rejected;
  assert.equal(manager.store.raw(session.id).state, 'COMPLETED');
  assert.equal(manager.store.db.prepare('SELECT COUNT(*) AS n FROM preview_ports').get().n, 0);
}));

test('failed preview cleanup preserves its reservation and quarantines the workspace', async () => fixture(async ({ manager, started, complete, workspace, body }) => {
  const session = await manager.start('owner', workspace, body); await started.promise;
  manager.openPreview = async () => { throw new Error('Readiness failed'); };
  manager.stopPreview = async () => { throw new Error('Serve cleanup failed'); };
  await assert.rejects(manager.preview('owner', workspace.id, session.id, 8765), /cleanup failed/);
  assert.ok(manager.store.db.prepare('SELECT 1 FROM preview_ports').get());
  const work = manager.active.get(session.id).work;
  complete.resolve({ status: 'completed' }); await work;
  assert.equal(manager.store.raw(session.id).state, 'UNCERTAIN');
  assert.ok(manager.store.db.prepare('SELECT 1 FROM workspace_guards').get());
}));

test('a new preview waits for an in-flight removal before publishing again', async () => fixture(async ({ manager, started, workspace, body }) => {
  const session = await manager.start('owner', workspace, body); await started.promise;
  await manager.preview('owner', workspace.id, session.id, 8765);
  const removing = deferred(), release = deferred();
  manager.stopPreview = async () => { removing.resolve(); await release.promise; };
  const removal = manager.removePreview('owner', workspace.id, 8765);
  await removing.promise;
  let published = false;
  manager.openPreview = async (port) => { published = true; return { port, url: 'https://private.example/' }; };
  const retry = manager.preview('owner', workspace.id, session.id, 8765);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(published, false);
  release.resolve(); await removal; await retry;
  assert.equal(published, true);
  assert.ok(manager.store.db.prepare('SELECT url FROM preview_ports WHERE port=?').get(8765).url);
}));

test('cancellation during scope creation discards the never-launched scope without requiring a startup fence', async () => fixture(async ({ manager, scopes, workspace, body, starts }) => {
  const created = deferred(), release = deferred();
  scopes.create = async (id) => { created.resolve(); await release.promise; return { id, version: 2 }; };
  let discarded = 0;
  scopes.discardUnlaunched = async () => { discarded++; };
  scopes.stop = async () => assert.fail('A never-launched scope has no startup fence');
  const session = await manager.start('owner', workspace, body);
  await created.promise;
  const work = manager.active.get(session.id).work;
  await manager.stop('owner', workspace.id, session.id);
  release.resolve(); await work;
  assert.equal(starts(), 0);
  assert.equal(discarded, 1);
  assert.equal(manager.store.raw(session.id).state, 'INTERRUPTED');
  assert.equal(manager.store.db.prepare('SELECT 1 FROM workspace_guards WHERE session_id=?').get(session.id), undefined);
  const audit = manager.store.db.prepare("SELECT evidence FROM recovery_audit WHERE action='execution:stopped'").get();
  assert.equal(JSON.parse(audit.evidence).proof, 'live-controller-never-spawned');
}));

for (const queued of [false, true]) test(`client cancellation ${queued ? 'while queued never publishes' : 'during preview readiness rolls back ownership'}`, async () => fixture(async ({ manager, started, workspace, body }) => {
  const session = await manager.start('owner', workspace, body); await started.promise;
  const controller = new AbortController(), opening = deferred(), release = deferred();
  let publications = 0;
  if (queued) manager.active.get(session.id).previewWork = release.promise;
  manager.openPreview = async (port, { signal }) => {
    publications++; opening.resolve();
    return new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  };
  const work = manager.preview('owner', workspace.id, session.id, 8765, { signal: controller.signal });
  const rejected = assert.rejects(work, /Client disconnected/);
  if (!queued) await opening.promise;
  controller.abort(new Error('Client disconnected'));
  release.resolve(); await rejected;
  assert.equal(publications, queued ? 0 : 1);
  assert.equal(manager.store.db.prepare('SELECT 1 FROM preview_ports WHERE port=?').get(8765), undefined);
}));

test('reusing a recorded preview rechecks publication readiness and reconciles failures with its saved URL', async () => fixture(async ({ manager, started, workspace, body }) => {
  const session = await manager.start('owner', workspace, body); await started.promise;
  const first = await manager.preview('owner', workspace.id, session.id, 8765);
  let checks = 0, cleanup;
  manager.openPreview = async (port, { expected, signal, checkOwnership }) => {
    checks++; assert.deepEqual(expected, { url: first.url });
    assert.equal(signal.aborted, false); assert.equal(await checkOwnership(), true);
    throw new Error('Recorded preview is not ready');
  };
  manager.stopPreview = async (port, options) => { cleanup = { port, options }; };
  await assert.rejects(manager.preview('owner', workspace.id, session.id, 8765), /not ready/);
  assert.equal(checks, 1);
  assert.deepEqual(cleanup, { port: 8765, options: { url: first.url } });
  assert.equal(manager.store.db.prepare('SELECT 1 FROM preview_ports WHERE port=?').get(8765), undefined);
}));

test('unexpected null execution failure still verifies cleanup and releases the guard', async () => fixture(async ({ manager, workspace, body }) => {
  manager.run = async () => { throw null; };
  const session = await manager.start('owner', workspace, body);
  const execution = manager.active.get(session.id);
  await execution?.work;
  assert.equal(manager.store.raw(session.id).state, 'FAILED');
  assert.equal(manager.active.has(session.id), false);
  assert.equal(manager.store.db.prepare('SELECT 1 FROM workspace_guards WHERE session_id=?').get(session.id), undefined);
}));
