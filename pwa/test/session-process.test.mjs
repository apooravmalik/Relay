import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm, mkdir } from 'node:fs/promises';
import { execFile, execFileSync } from 'node:child_process';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { promisify } from 'node:util';
import { createPreviewManager } from '../lib/previews.mjs';
import { serveConfigFixture } from './fixtures/preview-fixtures.mjs';
import { createRelayServer } from '../server.mjs';
import { bootId } from '../lib/execution-scope.mjs';

// An explicitly injected test process group exercises real sockets/writes and RPC.
// This does not replace the separately gated production cgroup test.
class ProcessFixtureScopes {
  constructor(directory) { this.directory = directory; }
  async available() {}
  async create(id) { const directory = path.join(this.directory, id); await mkdir(directory); return { directory, bootId: await bootId() }; }
  spawnOptions(scope) { return { command: 'setsid', args: [process.execPath, fileURLToPath(new URL('./fixtures/codex-process.mjs', import.meta.url)), scope.directory] }; }
  async verify(scope) {
    if (!scope) throw new Error('Missing scope');
    let alive = false;
    for (const name of ['parent.json', 'server.json']) {
      let saved; try { saved = JSON.parse(await readFile(path.join(scope.directory, name), 'utf8')); } catch { continue; }
      try {
        const fields = (await readFile(`/proc/${saved.pid}/stat`, 'utf8')).split(')').slice(1).join(')').trim().split(/\s+/);
        if (fields[19] !== saved.start || Number(fields[2]) !== saved.group) throw new Error('Fixture identity changed');
        if (fields[0] !== 'Z') alive = true;
      // procfs can return ESRCH when a process exits between opening stat and reading it.
      } catch (error) { if (!['ENOENT', 'ESRCH'].includes(error.code)) throw error; }
    }
    return { stopped: !alive, proof: 'test-only-process-identities' };
  }
  async stop(scope) {
    try {
      const parent = JSON.parse(await readFile(path.join(scope.directory, 'parent.json'), 'utf8'));
      if (!(await this.verify(scope)).stopped) { try { process.kill(-parent.group, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; } }
      for (let n = 0; n < 200; n++) { const evidence = await this.verify(scope); if (evidence.stopped) return evidence; await sleep(10); }
      throw new Error('Fixture termination timed out');
    } catch (error) {
      console.error('Process fixture cleanup failed:', error);
      throw error;
    }
  }
  async ownsPort(scope, port) {
    return !(await this.verify(scope)).stopped && JSON.parse(await readFile(path.join(scope.directory, 'server.json'), 'utf8')).port === port;
  }
  async remove() {}
}
async function until(work) { for (let n = 0; n < 200; n++) { const result = await work().catch(() => null); if (result) return result; await sleep(25); } throw new Error('Fixture barrier timed out'); }

for (const outcome of ['complete', 'stop']) test(`real process task survives HTTP disconnect and ${outcome} closes its server before unlock`, async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'relay-process-e2e-'));
  const stateDirectory = path.join(directory, 'controller');
  const publications = [];
  const fixtureRun = async (file, args, options) => {
    if (file === 'ss') return promisify(execFile)(file, args, options);
    publications.push(args);
    return { stdout: JSON.stringify({ Self: { DNSName: 'fixture.example.ts.net.' } }) };
  };
  const previews = createPreviewManager({ initialDelayMs: 0, pollIntervalMs: 10, startupTimeoutMs: 5000,
    run: fixtureRun, serveConfig: serveConfigFixture(fixtureRun),
  });
  const server = createRelayServer({ allowLocalDevelopment: true,
    openPreview: (port, options) => previews.open(port, options),
    stopPreview: (port) => previews.stop(port),
    assertPreviewAvailable: async () => {},
    sessionOptions: { stateDirectory, scopes: new ProcessFixtureScopes(directory) },
    findWorkspace: async (id) => id === 'w1' ? { id, path: directory } : null,
    listModels: async () => [],
  });
  await server.sessions.ready;
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${server.address().port}`;
  let session;
  try {
    const response = await fetch(`${base}/api/workspaces/w1/sessions`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'fixture', createdAt: Date.now(), idempotencyKey: randomUUID() }) });
    assert.equal(response.status, 202); ({ session } = await response.json());
    const scope = path.join(directory, session.id);
    const info = await until(async () => JSON.parse(await readFile(path.join(scope, 'server.json'), 'utf8')));
    const listener = execFileSync('ss', ['-ltnH', `sport = :${info.port}`], { encoding: 'utf8' });
    assert.ok(listener.includes(`127.0.0.1:${info.port}`));
    assert.equal(await (await fetch(`http://127.0.0.1:${info.port}`)).text(), 'relay-task-fixture');
    const previewResponse = await fetch(`${base}/api/workspaces/w1/preview`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ port: info.port, sessionId: session.id }) });
    assert.equal(previewResponse.status, 201, await previewResponse.text());
    assert.ok(publications.some((args) => args.includes('--bg')));
    const stream = await fetch(`${base}/api/workspaces/w1/sessions/${session.id}/events?after=0`); await stream.body.cancel();
    const before = (await readFile(path.join(scope, 'heartbeat'), 'utf8')).length;
    await until(async () => (await readFile(path.join(scope, 'heartbeat'), 'utf8')).length > before);
    assert.equal(server.sessions.store.raw(session.id).state, 'RUNNING');
    const work = server.sessions.active.get(session.id).work;
    if (outcome === 'stop') assert.equal((await fetch(`${base}/api/workspaces/w1/sessions/${session.id}/stop`, { method: 'POST' })).status, 202);
    else await writeFile(path.join(scope, 'finish'), 'finish');
    await work;
    const final = server.sessions.store.raw(session.id);
    assert.equal(final.state, outcome === 'stop' ? 'INTERRUPTED' : 'COMPLETED', `Session reason: ${final.reason || '(none)'}`);
    await assert.rejects(fetch(`http://127.0.0.1:${info.port}`));
    assert.equal(server.sessions.store.db.prepare('SELECT COUNT(*) AS n FROM workspace_guards').get().n, 0);
    assert.equal(server.sessions.store.db.prepare('SELECT COUNT(*) AS n FROM preview_ports').get().n, 0);
    assert.equal(publications.at(-1).at(-1), 'off');
  } finally {
    if (session && server.sessions.active.has(session.id)) { await writeFile(path.join(directory, session.id, 'finish'), 'finish'); await server.sessions.active.get(session.id).work; }
    server.closeAllConnections(); await new Promise((done) => server.close(done)); await server.sessions.close(); await rm(directory, { recursive: true, force: true });
  }
});

for (const mode of ['overflow-before', 'overflow-active', 'overflow-stop', 'overflow-uncertain']) test(`protocol ${mode} preserves guard safety and supports recovery`, async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'relay-overflow-e2e-'));
  const { SessionManager } = await import('../lib/sessions.mjs');
  const { streamNewTurn, interruptTurn } = await import('../lib/codex.mjs');
  const scopes = new ProcessFixtureScopes(directory);
  const realStop = scopes.stop.bind(scopes);
  let refuseStop = mode === 'overflow-uncertain';
  scopes.stop = async scope => { if (refuseStop) throw new Error('Unverified fixture stop'); return realStop(scope); };
  const priorLimit = process.env.RELAY_CODEX_PROTOCOL_LIMIT_BYTES;
  process.env.RELAY_CODEX_PROTOCOL_LIMIT_BYTES = '1024';
  const manager = new SessionManager({ stateDirectory: path.join(directory, 'controller'), scopes, run: streamNewTurn, interrupt: interruptTurn });
  const workspace = { id: 'fixture', path: directory };
  const start = text => manager.start('owner', workspace, { text, createdAt: Date.now(), idempotencyKey: randomUUID() });
  let session;
  try {
    await manager.ready;
    session = await start(mode);
    const scopeDir = path.join(directory, session.id);
    await until(async () => (await readFile(path.join(scopeDir, 'ready'), 'utf8')) === mode);
    await until(async () => JSON.parse(await readFile(path.join(scopeDir, 'server.json'), 'utf8')));
    const work = manager.active.get(session.id).work;
    assert.equal(manager.store.db.prepare('SELECT COUNT(*) AS n FROM workspace_guards').get().n, 1);
    if (mode === 'overflow-stop') await manager.stop('owner', workspace.id, session.id);
    await writeFile(path.join(scopeDir, 'overflow'), 'go');
    await work;
    const state = manager.store.raw(session.id).state;
    assert.equal(state, mode === 'overflow-uncertain' ? 'UNCERTAIN' : mode === 'overflow-stop' ? 'INTERRUPTED' : 'FAILED');
    assert.equal(await readFile(path.join(directory, 'workspace-edit'), 'utf8'), 'preserved edit');
    assert.equal(await readFile(path.join(directory, 'saved-conversation'), 'utf8'), 'preserved conversation');
    assert.equal(manager.store.raw(session.id).thread_id, 'fixture-thread');
    if (refuseStop) {
      await assert.rejects(start('next'), /active or uncertain/);
      refuseStop = false;
      const inspection = await manager.recovery('owner', workspace.id, session.id);
      await manager.recovery('owner', workspace.id, session.id, 'terminate', inspection.session.generation);
    }
    assert.equal((await scopes.verify({ directory: scopeDir })).stopped, true);
    assert.equal(manager.store.db.prepare('SELECT COUNT(*) AS n FROM workspace_guards').get().n, 0);
    const next = await start('next');
    const nextDir = path.join(directory, next.id);
    await until(async () => JSON.parse(await readFile(path.join(nextDir, 'server.json'), 'utf8')));
    const nextWork = manager.active.get(next.id).work;
    await writeFile(path.join(nextDir, 'finish'), 'go'); await nextWork;
    assert.equal(manager.store.raw(next.id).state, 'COMPLETED');
  } finally {
    refuseStop = false;
    for (const [id, active] of manager.active) { await realStop({ directory: path.join(directory, id) }).catch(() => {}); await active.work; }
    if (session) await realStop({ directory: path.join(directory, session.id) }).catch(() => {});
    await manager.close();
    if (priorLimit === undefined) delete process.env.RELAY_CODEX_PROTOCOL_LIMIT_BYTES; else process.env.RELAY_CODEX_PROTOCOL_LIMIT_BYTES = priorLimit;
    await rm(directory, { recursive: true, force: true });
  }
});
