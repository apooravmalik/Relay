import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SessionStore } from '../lib/session-store.mjs';
import { bootId, ExecutionScopes } from '../lib/execution-scope.mjs';
import { diagnose, summarize } from '../lib/recovery-diagnose.mjs';
import { FakeCgroupFs } from './fixtures/fake-cgroup-fs.mjs';

const BASE = '/cg/relay-pwa.service';
async function digestOf(directory) {
  const hash = createHash('sha256');
  for (const name of (await readdir(directory)).sort()) hash.update(name).update(await readFile(path.join(directory, name)));
  return hash.digest('hex');
}

test('diagnosis reports the cause per session, is read-only, and never exposes prompts', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'relay-diagnose-'));
  const fake = new FakeCgroupFs('/cg'); fake.addGroup(BASE);
  const scopes = new ExecutionScopes({ root: '/cg', baseDirectory: BASE, fs: fake });
  const store = new SessionStore(path.join(directory, 'sessions'));
  const body = { text: 'TOP-SECRET-PROMPT', idempotencyKey: randomUUID(), createdAt: Date.now() };
  const { input, digest } = SessionStore.request(body);
  const { session } = store.reserve({ owner: 'owner', workspace: { id: 'w1', path: directory }, key: body.idempotencyKey, input, digest, bootId: await bootId() });
  const record = await scopes.create(session.id); record.phase = 'launching';
  fake.join(record.directory, 4321);
  store.update(session.id, { scope: JSON.stringify(record) });
  store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); store.close();
  const before = await digestOf(path.join(directory, 'sessions'));
  fake.calls.length = 0;
  try {
    const report = await diagnose({ stateDirectory: directory, scopes });
    const [entry] = report.sessions;
    assert.equal(entry.verdict.code, 'SCOPE_POPULATED'); assert.equal(entry.startupFence, 'launching'); assert.equal(entry.bootMatches, true);
    assert.deepEqual(entry.scope.memberPids, [4321]); assert.equal(entry.scope.inodeMatches, true); assert.equal(entry.scope.parentIsController, true);
    assert.equal(report.guards, 1);
    assert.ok(!JSON.stringify(report).includes('TOP-SECRET-PROMPT') && !summarize(report).includes('TOP-SECRET-PROMPT'));
    assert.match(summarize(report), /BLOCKED SCOPE_POPULATED/);
    assert.deepEqual(fake.calls.filter(([operation]) => ['writeFile', 'rmdir', 'mkdir'].includes(operation)), [], 'no cgroup was modified');
    assert.equal(await digestOf(path.join(directory, 'sessions')), before, 'the database files are byte-identical');
    fake.replace(record.directory);
    assert.equal((await diagnose({ stateDirectory: directory, scopes })).sessions[0].verdict.code, 'SCOPE_IDENTITY_CHANGED');
    assert.equal((await diagnose({ stateDirectory: directory, scopes })).sessions[0].scope.inodeMatches, false);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('diagnosis of a live database (uncheckpointed WAL) sees committed rows and leaves the main file untouched', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'relay-diagnose-live-'));
  const fake = new FakeCgroupFs('/cg'); fake.addGroup(BASE);
  const scopes = new ExecutionScopes({ root: '/cg', baseDirectory: BASE, fs: fake });
  const store = new SessionStore(path.join(directory, 'sessions')); // stays open: a live controller
  const body = { text: 'x', idempotencyKey: randomUUID(), createdAt: Date.now() };
  const { input, digest } = SessionStore.request(body);
  const { session } = store.reserve({ owner: 'owner', workspace: { id: 'w1', path: directory }, key: body.idempotencyKey, input, digest, bootId: await bootId() });
  const main = path.join(directory, 'sessions', 'sessions.sqlite');
  const before = createHash('sha256').update(await readFile(main)).digest('hex');
  try {
    const report = await diagnose({ stateDirectory: directory, scopes });
    assert.equal(report.sessions[0].id, session.id);
    assert.equal(report.sessions[0].verdict.stopped, true, 'a session with no recorded scope was never launched');
    assert.equal(createHash('sha256').update(await readFile(main)).digest('hex'), before);
    assert.equal(report.sessions[0].startupFence, 'none-recorded');
    assert.equal(report.sessions[0].verdict.proof, 'never-launched');
  } finally { store.close(); await rm(directory, { recursive: true, force: true }); }
});
