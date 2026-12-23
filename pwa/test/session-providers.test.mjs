import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { SessionManager } from '../lib/sessions.mjs';
import { SessionStore } from '../lib/session-store.mjs';
import { bootId } from '../lib/execution-scope.mjs';
import { createRelayServer } from '../server.mjs';
import { FixtureScopes, deferred } from './fixtures/session-fixtures.mjs';
import { fakeClaude } from './fixtures/fake-claude-env.mjs';

async function until(work) { for (let n = 0; n < 300; n++) { const value = await work().catch(() => null); if (value) return value; await sleep(20); } throw new Error('barrier timed out'); }
const body = (extra = {}) => ({ text: 'create hello.txt', createdAt: Date.now(), idempotencyKey: randomUUID(), ...extra });

// One controller with a held Codex fixture and a real (fake-CLI) Claude adapter.
async function fixture(work) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), 'relay-providers-')));
  const fake = await fakeClaude({ FAKE_CLAUDE_PIDFILE: path.join(directory, 'claude.pid') }, { interruptGraceMs: 500 });
  const codexDone = deferred(), codexStarted = deferred();
  let codexRuns = 0;
  const manager = new SessionManager({ stateDirectory: path.join(directory, 'controller'), scopes: new FixtureScopes(),
    run: async ({ onEvent }) => { codexRuns++; onEvent({ type: 'turn', threadId: 'codex-thread-1', turnId: 'codex-turn-1' }); codexStarted.resolve(); return codexDone.promise; },
    interrupt: async () => { codexDone.resolve({ status: 'interrupted' }); },
    validateThread: async (cwd, threadId) => { if (threadId !== 'codex-thread-1') throw new Error('Conversation is not in this workspace.'); },
    providers: { claude: fake.provider },
  });
  const workspacePath = path.join(directory, 'ws'); await mkdir(workspacePath);
  const workspace = { id: 'w1', path: workspacePath };
  await manager.ready;
  const settle = async () => { await Promise.all([...manager.active.values()].map((entry) => entry.work)); };
  try { await work({ manager, fake, workspace, directory, codexDone, codexStarted, codexRuns: () => codexRuns, settle }); }
  finally { codexDone.resolve({ status: 'completed' }); for (const [id] of manager.active) { try { await manager.stop('owner', 'w1', id); } catch {} } await settle(); await manager.close(); await fake.cleanup(); await rm(directory, { recursive: true, force: true }); }
}

test('a Claude session records provider, native session id and normalized events, then resumes the same session', async () => fixture(async ({ manager, fake, workspace, settle }) => {
  const session = await manager.start('owner', workspace, body({ provider: 'claude', model: 'haiku' }));
  assert.equal(session.provider, 'claude');
  await settle();
  const row = manager.store.get(session.id, 'owner', 'w1');
  assert.equal(row.state, 'COMPLETED', row.reason); assert.equal(row.provider, 'claude');
  assert.match(row.providerSessionId, /^[0-9a-f-]{36}$/); assert.equal(row.threadId, row.providerSessionId);
  assert.equal(await readFile(path.join(workspace.path, 'hello.txt'), 'utf8'), 'relay');
  const types = manager.store.events(session.id).map((event) => event.type);
  for (const type of ['input', 'conversation', 'turn', 'delta', 'tool', 'result']) assert.ok(types.includes(type), type);
  assert.equal(types.at(-1), 'status');

  const resumed = await manager.start('owner', workspace, body({ provider: 'claude', threadId: row.providerSessionId, text: 'continue' }));
  await settle();
  assert.equal(manager.store.raw(resumed.id).state, 'COMPLETED');
  assert.equal(manager.store.raw(resumed.id).provider_session_id, row.providerSessionId);
  const second = (await fake.invocations()).at(-1);
  assert.equal(second.args[second.args.indexOf('--resume') + 1], row.providerSessionId);

  const conversations = manager.store.conversations('owner', 'w1', 'claude');
  assert.equal(conversations.length, 1); assert.equal(conversations[0].id, row.providerSessionId); assert.equal(conversations[0].name, 'create hello.txt');
  const history = manager.store.conversationHistory('owner', 'w1', 'claude', row.providerSessionId);
  assert.deepEqual(history.messages.filter((message) => message.role === 'user').map((message) => message.text), ['create hello.txt', 'continue']);
  assert.equal(history.historySource, 'relay');
}));

test('cross-provider resume and unknown Claude sessions are refused before anything runs', async () => fixture(async ({ manager, fake, workspace, codexDone, codexStarted, settle }) => {
  const codex = await manager.start('owner', workspace, body());
  await codexStarted.promise; codexDone.resolve({ status: 'completed' }); await settle();
  assert.equal(manager.store.raw(codex.id).provider, 'codex');
  await assert.rejects(manager.start('owner', workspace, body({ provider: 'claude', threadId: 'codex-thread-1' })), (error) => error.code === 'CROSS_PROVIDER' && error.status === 409);
  await assert.rejects(manager.start('owner', workspace, body({ provider: 'claude', threadId: randomUUID() })), (error) => error.code === 'CONVERSATION_NOT_FOUND' && error.status === 404);
  const claude = await manager.start('owner', workspace, body({ provider: 'claude' })); await settle();
  const claudeSession = manager.store.raw(claude.id).provider_session_id;
  await assert.rejects(manager.start('owner', workspace, body({ threadId: claudeSession })), (error) => error.code === 'CROSS_PROVIDER');
  await assert.rejects(manager.start('owner', { id: 'w2', path: workspace.path }, body({ provider: 'claude', threadId: claudeSession })), (error) => error.code === 'CONVERSATION_NOT_FOUND', 'Claude sessions are bound to their workspace');
  await assert.rejects(manager.start('owner', workspace, body({ provider: 'gemini' })), (error) => error.code === 'UNSUPPORTED_PROVIDER' && error.status === 400);
  await assert.rejects(manager.start('owner', workspace, body({ provider: 'claude', model: 'fable' })), (error) => error.code === 'UNSUPPORTED_SETTING');
  assert.equal((await fake.invocations()).length, 1, 'only the one valid Claude start ran');
}));

test('the single-writer guard spans providers: a Claude start waits for the Codex writer to end', async () => fixture(async ({ manager, fake, workspace, codexDone, codexStarted, settle }) => {
  const codex = await manager.start('owner', workspace, body());
  await codexStarted.promise;
  // The per-workspace execution lock or the durable guard refuses it, whichever trips first.
  await assert.rejects(manager.start('owner', workspace, body({ provider: 'claude' })), /active or uncertain|busy/);
  const nested = path.join(workspace.path, 'nested'); await mkdir(nested);
  await assert.rejects(manager.start('owner', { id: 'nested', path: nested }, body({ provider: 'claude' })), /overlapping workspace/);
  assert.equal((await fake.invocations()).length, 0);
  codexDone.resolve({ status: 'completed' }); await settle();
  assert.equal(manager.store.raw(codex.id).state, 'COMPLETED');
  const claude = await manager.start('owner', workspace, body({ provider: 'claude' }));
  await settle();
  assert.equal(manager.store.raw(claude.id).state, 'COMPLETED');
}));

test('simultaneous Codex and Claude starts in one workspace reserve exactly one writer', async () => fixture(async ({ manager, fake, workspace, codexDone, settle }) => {
  const outcomes = await Promise.allSettled([
    manager.start('owner', workspace, body()),
    manager.start('owner', workspace, body({ provider: 'claude', text: 'hold' })),
  ]);
  const accepted = outcomes.filter((outcome) => outcome.status === 'fulfilled');
  assert.equal(accepted.length, 1, JSON.stringify(outcomes.map((outcome) => outcome.reason?.message)));
  assert.match(outcomes.find((outcome) => outcome.status === 'rejected').reason.message, /active or uncertain|busy/);
  assert.equal(manager.store.db.prepare('SELECT COUNT(*) AS n FROM workspace_guards').get().n, 1);
  const session = accepted[0].value;
  if (session.provider === 'claude') { await until(async () => manager.active.get(session.id)?.turnId); await manager.stop('owner', 'w1', session.id); }
  else codexDone.resolve({ status: 'completed' });
  await settle();
  assert.equal(manager.store.db.prepare('SELECT COUNT(*) AS n FROM workspace_guards').get().n, 0);
}));

test('the same idempotency key runs once, and reusing it with another provider conflicts', async () => fixture(async ({ manager, fake, workspace, settle }) => {
  const request = body({ provider: 'claude' });
  const [first, second] = await Promise.all([manager.start('owner', workspace, request), manager.start('owner', workspace, request)]);
  assert.equal(first.id, second.id);
  await settle();
  assert.equal((await manager.start('owner', workspace, request)).id, first.id);
  assert.equal((await fake.invocations()).length, 1);
  await assert.rejects(manager.start('owner', workspace, { ...request, provider: 'codex' }), /different prompt or settings/);
  await assert.rejects(manager.start('owner', workspace, { ...request, provider: undefined }), /different prompt or settings/);
}));

test('Codex digests are unchanged for old clients and bind the provider for Claude', () => {
  const legacy = { text: 'hello', createdAt: 1, idempotencyKey: 'k'.repeat(20) };
  const expected = createHash('sha256').update(JSON.stringify({ text: 'hello', threadId: null, model: null, effort: null, createdAt: 1 })).digest('hex');
  assert.equal(SessionStore.request(legacy).digest, expected);
  assert.equal(SessionStore.request({ ...legacy, provider: 'codex' }).digest, expected);
  assert.equal(SessionStore.request(legacy).input.provider, 'codex');
  assert.notEqual(SessionStore.request({ ...legacy, provider: 'claude' }).digest, expected);
  assert.throws(() => SessionStore.request({ ...legacy, provider: 'Bad Provider' }), (error) => error.code === 'UNSUPPORTED_PROVIDER');
  assert.throws(() => SessionStore.request({ ...legacy, provider: 7 }), (error) => error.code === 'UNSUPPORTED_PROVIDER');
});

test('Stop during a Claude run interrupts only the owned process, and the replay cursor is ordered', async () => fixture(async ({ manager, workspace, directory, settle }) => {
  const session = await manager.start('owner', workspace, body({ provider: 'claude', text: 'hold' }));
  await until(async () => manager.store.raw(session.id).state === 'RUNNING');
  const pid = Number(await until(async () => readFile(path.join(directory, 'claude.pid'), 'utf8')));
  const midway = manager.store.raw(session.id).last_event;
  await manager.stop('owner', 'w1', session.id);
  assert.equal(manager.store.raw(session.id).state, 'CANCEL_REQUESTED');
  await settle();
  const final = manager.store.raw(session.id);
  assert.equal(final.state, 'INTERRUPTED', final.reason);
  assert.throws(() => process.kill(pid, 0), /ESRCH/);
  const all = manager.store.events(session.id);
  assert.deepEqual(all.map((event) => event.id), all.map((_, index) => index + 1));
  assert.deepEqual(manager.store.events(session.id, midway).map((event) => event.id), all.filter((event) => event.id > midway).map((event) => event.id));
  assert.equal(manager.store.db.prepare('SELECT COUNT(*) AS n FROM workspace_guards').get().n, 0);
}));

test('a provider failure is recorded with a classified, safe reason', async () => fixture(async ({ manager, workspace, settle }) => {
  const session = await manager.start('owner', workspace, body({ provider: 'claude', text: 'auth' }));
  await settle();
  const row = manager.store.raw(session.id);
  assert.equal(row.state, 'FAILED'); assert.match(row.reason, /claude auth login/);
  const error = manager.store.events(session.id).find((event) => event.type === 'error');
  assert.equal(error.code, 'AUTH_REQUIRED');
}));

test('restart recovery keeps the Claude provider and session id and never replays the prompt', async () => {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), 'relay-provider-restart-')));
  let manager;
  try {
    const store = new SessionStore(path.join(directory, 'sessions'));
    const request = body({ provider: 'claude', text: 'never replay me' });
    const { input, digest } = SessionStore.request(request);
    const { session } = store.reserve({ owner: 'owner', workspace: { id: 'w1', path: directory }, key: request.idempotencyKey, input, digest, bootId: await bootId() });
    store.update(session.id, { thread_id: 'claude-native-1', provider_session_id: 'claude-native-1', turn_id: 'turn-1', scope: JSON.stringify({ id: session.id, armed: true }) });
    store.close();
    const scopes = new FixtureScopes(); scopes.entries.set(session.id, true);
    let runs = 0;
    manager = new SessionManager({ stateDirectory: directory, scopes, providers: { claude: { id: 'claude', label: 'Claude Code', requiresKnownSession: true, run: async () => { runs++; throw new Error('must not run'); }, interrupt: async () => {} } } });
    await manager.ready;
    const row = manager.store.get(session.id, 'owner', 'w1');
    assert.equal(row.state, 'INTERRUPTED'); assert.match(row.reason, /not repeated/);
    assert.equal(row.provider, 'claude'); assert.equal(row.providerSessionId, 'claude-native-1');
    assert.equal(runs, 0);
    assert.equal((await manager.start('owner', { id: 'w1', path: directory }, request)).id, session.id, 'retrying the old key returns the recovered row');
    assert.equal(runs, 0);
    assert.ok(manager.store.db.prepare("SELECT 1 FROM recovery_audit WHERE session_id=? AND action='INTERRUPTED'").get(session.id));
  } finally { await manager?.close(); await rm(directory, { recursive: true, force: true }); }
});

// Byte-for-byte schema of the controller before M2 (user_version 3, Codex-only).
const preProviderSchema = `PRAGMA journal_mode=WAL; BEGIN;
  CREATE TABLE sessions (
    id TEXT PRIMARY KEY, owner TEXT NOT NULL, workspace_id TEXT NOT NULL, workspace_path TEXT NOT NULL,
    request_key TEXT NOT NULL, request_digest TEXT NOT NULL, requested_at INTEGER NOT NULL,
    thread_id TEXT, turn_id TEXT, model TEXT, effort TEXT,
    state TEXT NOT NULL, phase TEXT NOT NULL DEFAULT 'starting', reason TEXT,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, terminal_at INTEGER,
    last_event INTEGER NOT NULL DEFAULT 0, event_bytes INTEGER NOT NULL DEFAULT 0,
    events_expired INTEGER NOT NULL DEFAULT 0, scope TEXT, boot_id TEXT NOT NULL,
    UNIQUE(owner, workspace_id, request_key));
  CREATE TABLE workspace_guards (workspace_id TEXT PRIMARY KEY, session_id TEXT NOT NULL UNIQUE REFERENCES sessions(id));
  CREATE TABLE events (session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    event_id INTEGER NOT NULL, type TEXT NOT NULL, data TEXT NOT NULL, bytes INTEGER NOT NULL, PRIMARY KEY(session_id,event_id));
  CREATE TABLE recovery_audit (id INTEGER PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    actor TEXT NOT NULL, action TEXT NOT NULL, evidence TEXT NOT NULL, created_at INTEGER NOT NULL);
  CREATE INDEX session_workspace ON sessions(owner,workspace_id,created_at);
  CREATE TABLE preview_ports (port INTEGER PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, url TEXT);
  ALTER TABLE sessions ADD COLUMN workspace_device TEXT;
  ALTER TABLE sessions ADD COLUMN workspace_inode TEXT;
  CREATE TABLE handoff_guards (transfer_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, workspace_path TEXT NOT NULL,
    device TEXT NOT NULL, inode TEXT NOT NULL, kind TEXT NOT NULL, endpoint TEXT NOT NULL, request_digest TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('ACTIVE','COMPLETED','ABORTED')));
  CREATE INDEX active_handoff_guards ON handoff_guards(state);
  ALTER TABLE handoff_guards ADD COLUMN replacement_device TEXT;
  ALTER TABLE handoff_guards ADD COLUMN replacement_inode TEXT;
  PRAGMA user_version=3; COMMIT;`;

test('a Codex-only v3 database migrates in place without losing history, guards or legacy retries', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'relay-provider-migrate-'));
  try {
    const file = path.join(directory, 'sessions.sqlite');
    const legacy = new DatabaseSync(file);
    legacy.exec(preProviderSchema);
    const now = Date.now(), key = 'legacy-key-0000000001';
    const { digest } = SessionStore.request({ text: 'old prompt', createdAt: now, idempotencyKey: key });
    const insert = legacy.prepare(`INSERT INTO sessions(id,owner,workspace_id,workspace_path,request_key,request_digest,requested_at,thread_id,turn_id,state,phase,created_at,updated_at,terminal_at,last_event,boot_id)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    insert.run('s-done', 'owner', 'w1', '/workspace', key, digest, now, 'thread-old', 'turn-old', 'COMPLETED', 'finished', now, now, now, 2, 'boot');
    insert.run('s-live', 'owner', 'w2', '/workspace-two', 'legacy-key-0000000002', 'd', now, null, null, 'RUNNING', 'working', now, now, null, 0, 'boot');
    legacy.prepare('INSERT INTO workspace_guards VALUES(?,?)').run('w2', 's-live');
    legacy.prepare('INSERT INTO events VALUES(?,?,?,?,?)').run('s-done', 1, 'input', JSON.stringify({ text: 'old prompt' }), 150);
    legacy.prepare('INSERT INTO events VALUES(?,?,?,?,?)').run('s-done', 2, 'delta', JSON.stringify({ text: 'old answer', itemId: 'i1' }), 150);
    legacy.close();
    await writeFile(path.join(directory, 'initialized'), '1\n');

    const store = new SessionStore(directory);
    try {
      assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 3, 'version stays compatible with the Python guard');
      const done = store.get('s-done', 'owner', 'w1');
      assert.equal(done.provider, 'codex'); assert.equal(done.providerSessionId, 'thread-old'); assert.equal(done.threadId, 'thread-old');
      assert.deepEqual(store.events('s-done').map((event) => event.text), ['old prompt', 'old answer']);
      assert.equal(store.get('s-live', 'owner', 'w2').provider, 'codex');
      assert.ok(store.db.prepare("SELECT 1 FROM workspace_guards WHERE session_id='s-live'").get(), 'active guard survives');
      assert.equal(store.prior('owner', 'w1', key, digest).id, 's-done', 'an old client retry still deduplicates');
      assert.throws(() => store.assertConversation('owner', 'w1', 'claude', 'thread-old'), (error) => error.code === 'CROSS_PROVIDER');
    } finally { store.close(); }
    const reopened = new SessionStore(directory);
    try { assert.equal(reopened.get('s-done', 'owner', 'w1').provider, 'codex'); } finally { reopened.close(); }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

async function httpFixture(work) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), 'relay-provider-http-')));
  const fake = await fakeClaude();
  let codexRuns = 0;
  const server = createRelayServer({ ownerLogin: 'owner',
    sessionOptions: { stateDirectory: path.join(directory, 'controller'), scopes: new FixtureScopes() },
    findWorkspace: async (id) => id === 'w1' ? { id, path: directory } : null,
    listModels: async () => [], readConversation: async () => ({ conversation: { id: 'thread1' }, messages: [] }),
    listConversations: async () => [{ id: 'thread1', name: 'Codex chat' }], hiddenThreadIds: async () => new Set(),
    streamNewTurn: async ({ onEvent }) => { codexRuns++; onEvent({ type: 'turn', threadId: 'thread-new', turnId: 'turn-new' }); return { status: 'completed' }; },
    codexLogin: { status: async () => ({ status: 'signed_in' }), start: async () => ({ status: 'pending' }), cancel: async () => ({ status: 'cancelled' }) },
    providers: { claude: fake.provider },
  });
  await server.sessions.ready;
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { 'Tailscale-User-Login': 'owner', 'Content-Type': 'application/json' };
  const call = (url, method = 'GET', data) => fetch(base + url, { method, headers, ...(data && { body: JSON.stringify(data) }) });
  const settle = () => Promise.all([...server.sessions.active.values()].map((entry) => entry.work));
  try { await work({ server, call, settle, fake, codexRuns: () => codexRuns }); }
  finally { await settle(); server.closeAllConnections(); await new Promise((done) => server.close(done)); await server.sessions.close(); await fake.cleanup(); await rm(directory, { recursive: true, force: true }); }
}

test('HTTP: provider listing, login contract, old Codex clients and Claude conversations', async () => httpFixture(async ({ call, settle, codexRuns }) => {
  const listed = await (await call('/api/providers')).json();
  assert.deepEqual(listed.providers.map((provider) => provider.id), ['codex', 'claude']);
  const claude = listed.providers.find((provider) => provider.id === 'claude');
  assert.equal(claude.installed, true); assert.equal(claude.auth.state, 'signed_in'); assert.equal(claude.capabilities.approvals, 'supported');
  assert.equal((await (await call('/api/providers/claude/models')).json()).models[0].id, 'default');
  const login = await call('/api/providers/claude/login', 'POST', {});
  assert.equal(login.status, 200); assert.deepEqual((({ status, login: kind, command }) => ({ status, kind, command }))(await login.json()), { status: 'signed_in', kind: 'terminal_instructions', command: 'claude auth login' });
  assert.equal((await call('/api/providers/codex/login', 'POST', {})).status, 202);
  const unknown = await call('/api/providers/gemini');
  assert.equal(unknown.status, 404); assert.equal((await unknown.json()).code, 'UNSUPPORTED_PROVIDER');

  const old = await call('/api/workspaces/w1/sessions', 'POST', body({ text: 'old client' }));
  assert.equal(old.status, 202);
  const oldSession = (await old.json()).session;
  assert.equal(oldSession.provider, 'codex');
  await settle();
  assert.equal(codexRuns(), 1);

  const rejected = await call('/api/workspaces/w1/sessions', 'POST', body({ provider: 'claude', model: 'gpt-5' }));
  assert.equal(rejected.status, 400); assert.equal((await rejected.json()).code, 'UNSUPPORTED_SETTING');
  const cross = await call('/api/workspaces/w1/sessions', 'POST', body({ provider: 'claude', threadId: 'thread-new' }));
  assert.equal(cross.status, 409); assert.equal((await cross.json()).code, 'CROSS_PROVIDER');

  const started = await call('/api/workspaces/w1/sessions', 'POST', body({ provider: 'claude' }));
  assert.equal(started.status, 202);
  const { session } = await started.json();
  await settle();
  const fetched = (await (await call(`/api/workspaces/w1/sessions/${session.id}`)).json()).session;
  assert.equal(fetched.state, 'COMPLETED'); assert.equal(fetched.provider, 'claude'); assert.match(fetched.providerSessionId, /^[0-9a-f-]{36}$/);
  const stream = await (await call(`/api/workspaces/w1/sessions/${session.id}/events?after=0`)).text();
  assert.match(stream, /event: tool/); assert.match(stream, /event: result/); assert.match(stream, /COMPLETED/);

  assert.deepEqual((await (await call('/api/workspaces/w1/conversations')).json()).conversations.map((item) => [item.id, item.provider]), [['thread1', 'codex']]);
  const claudeList = (await (await call('/api/workspaces/w1/conversations?provider=claude')).json()).conversations;
  assert.deepEqual(claudeList.map((item) => [item.id, item.provider]), [[fetched.providerSessionId, 'claude']]);
  const history = await (await call(`/api/workspaces/w1/conversations/${fetched.providerSessionId}`)).json();
  assert.equal(history.historySource, 'relay'); assert.equal(history.messages[0].text, 'create hello.txt');
  assert.equal((await call('/api/workspaces/w1/conversations?provider=Bad')).status, 400);
}));

test('HTTP approvals are scoped to the authenticated owner, workspace, live session and single request', async () => httpFixture(async ({ server, call, settle, fake }) => {
  const rejected = await call('/api/workspaces/w1/sessions', 'POST', body({ provider: 'claude', permissionMode: 'bypassPermissions' }));
  assert.equal(rejected.status, 400); assert.equal((await rejected.json()).code, 'AUTONOMOUS_AUTHORIZATION_REQUIRED');
  assert.equal((await fake.invocations()).length, 0);
  const request = body({ provider: 'claude', text: 'approval', permissionMode: 'manual' });
  const { session } = await (await call('/api/workspaces/w1/sessions', 'POST', request)).json();
  await until(async () => server.sessions.store.events(session.id).some((event) => event.type === 'approval' && event.state === 'pending'));
  const approve = { requestId: 'ask-1', decision: 'allow' }, url = `/api/workspaces/w1/sessions/${session.id}/approvals`;
  await assert.rejects(server.sessions.respondApproval('other-owner', 'w1', session.id, approve), (error) => error.status === 404);
  await assert.rejects(server.sessions.respondApproval('owner', 'other-workspace', session.id, approve), (error) => error.status === 404);
  assert.equal((await call(`/api/workspaces/other-workspace/sessions/${session.id}/approvals`, 'POST', approve)).status, 404);
  assert.equal((await call(url, 'POST', { ...approve, decision: 'always' })).status, 400);
  assert.equal((await call(url, 'POST', { ...approve, requestId: 'wrong' })).status, 409);
  const metadata = (await (await call(`/api/workspaces/w1/sessions/${session.id}`)).json()).session;
  assert.deepEqual(metadata.permissions, { requestedMode: 'manual', effectiveMode: 'default', prompts: 'host', autonomousAuthorized: false });
  const replay = server.sessions.store.events(session.id);
  const pending = replay.find((event) => event.state === 'pending');
  assert.equal(pending.input.command, 'printf "full\ncommand" > approved.txt');
  assert.equal((await call('/api/workspaces/w1/sessions', 'POST', { ...request, permissionMode: 'acceptEdits' })).status, 409);
  assert.equal((await call(url, 'POST', approve)).status, 200);
  assert.equal((await call(url, 'POST', approve)).status, 409);
  await settle();
  assert.equal(server.sessions.store.get(session.id, 'owner', 'w1').state, 'COMPLETED');
  assert.equal((await call(url, 'POST', approve)).status, 409);
  const events = server.sessions.store.events(session.id);
  assert.equal(events.filter((event) => event.type === 'approval' && event.state === 'approved').length, 1);
  assert.equal((await call('/api/workspaces/w1/sessions', 'POST', request)).status, 202);
  assert.equal((await fake.invocations()).length, 1, 'retry recovers the same session');
}));

test('authorized autonomous metadata is durable and does not authorize the next or resumed turn', async () => fixture(async ({ manager, workspace, fake, settle }) => {
  const request = body({ provider: 'claude', permissionMode: 'bypassPermissions', autonomousAuthorized: true });
  const first = await manager.start('owner', workspace, request); await settle();
  const row = manager.store.get(first.id, 'owner', workspace.id);
  assert.equal(row.permissions.effectiveMode, 'bypassPermissions'); assert.equal(row.permissions.autonomousAuthorized, true);
  await assert.rejects(manager.start('owner', workspace, body({ provider: 'claude', threadId: row.threadId, permissionMode: 'bypassPermissions' })), (error) => error.code === 'AUTONOMOUS_AUTHORIZATION_REQUIRED');
  await assert.rejects(manager.start('owner', workspace, { ...request, autonomousAuthorized: false }), /different prompt or settings/);
  const second = await manager.start('owner', workspace, body({ provider: 'claude', threadId: row.threadId })); await settle();
  assert.equal(manager.store.get(second.id, 'owner', workspace.id).permissions.effectiveMode, 'default');
  const call = (await fake.invocations()).at(-1); assert.equal(call.args[call.args.indexOf('--permission-mode') + 1], 'manual');
}));

test('restart retains effective permissions and expires approvals without replaying execution or authorization', async () => {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), 'relay-permission-restart-')));
  let manager;
  try {
    const store = new SessionStore(path.join(directory, 'sessions'));
    const request = body({ provider: 'claude', permissionMode: 'manual', text: 'never replay' });
    const { input, digest } = SessionStore.request(request);
    const { session } = store.reserve({ owner: 'owner', workspace: { id: 'w1', path: directory }, key: request.idempotencyKey, input, digest, bootId: await bootId() });
    const permissions = { requestedMode: 'manual', effectiveMode: 'default', prompts: 'host', autonomousAuthorized: false };
    store.update(session.id, { thread_id: 'native', turn_id: 'turn-1', scope: JSON.stringify({ id: session.id, armed: true }), permissions: JSON.stringify(permissions) });
    store.append(session.id, 'approval', { requestId: 'old', state: 'pending', tool: 'Bash', input: { command: 'never run' } });
    store.close();
    const scopes = new FixtureScopes(); scopes.entries.set(session.id, true);
    let runs = 0, approvals = 0;
    manager = new SessionManager({ stateDirectory: directory, scopes, providers: { claude: { run: async () => { runs++; }, respondApproval: () => { approvals++; } } } });
    await manager.ready;
    assert.deepEqual(manager.store.get(session.id, 'owner', 'w1').permissions, permissions);
    assert.equal(manager.store.raw(session.id).state, 'INTERRUPTED');
    await assert.rejects(manager.respondApproval('owner', 'w1', session.id, { requestId: 'old', decision: 'allow' }), (error) => error.code === 'STALE_APPROVAL');
    assert.equal(runs, 0); assert.equal(approvals, 0);
  } finally { await manager?.close(); await rm(directory, { recursive: true, force: true }); }
});
