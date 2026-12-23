import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { createClaudeProvider, validateClaudeSelection } from '../lib/providers/claude.mjs';
import { createCodexProvider } from '../lib/providers/codex.mjs';
import { ProviderRegistry } from '../lib/providers/index.mjs';
import { fakeClaude } from './fixtures/fake-claude-env.mjs';

async function workspace() { return mkdtemp(path.join(tmpdir(), 'relay-claude-ws-')); }
async function until(work) { for (let n = 0; n < 200; n++) { const value = await work().catch(() => null); if (value) return value; await sleep(20); } throw new Error('barrier timed out'); }

test('installed, version, auth and capabilities are detected through supported CLI commands only', async () => {
  const fake = await fakeClaude();
  try {
    const described = await fake.provider.describe();
    assert.equal(described.installed, true); assert.equal(described.version, '2.1.357'); assert.equal(described.compatible, true);
    assert.deepEqual(described.auth, { state: 'signed_in', method: 'claude.ai' });
    assert.equal(described.capabilities.approvals, 'supported'); assert.equal(described.capabilities.login, 'terminal_instructions');
    assert.equal(described.capabilities.resume, true); assert.equal(described.capabilities.interrupt, true); assert.equal(described.capabilities.history, 'relay');
    assert.ok(!described.capabilities.models.some((model) => model.id === 'fable'));
    assert.equal(described.login.command, 'claude auth login');
    assert.ok(!JSON.stringify(described).includes('private'), 'account email and organisation are never returned');
  } finally { await fake.cleanup(); }
});

test('not installed and incompatible CLIs are reported and refuse to start', async () => {
  const missing = createClaudeProvider({ command: '/nonexistent/relay-claude', cacheMs: 0 });
  const described = await missing.describe();
  assert.equal(described.installed, false); assert.equal(described.version, null); assert.equal(described.auth.state, 'unknown');
  assert.deepEqual(described.capabilities.models, []);
  await assert.rejects(missing.validateInput({ model: null, effort: null }), (error) => error.code === 'PROVIDER_UNAVAILABLE' && error.status === 503);
  const old = await fakeClaude({ FAKE_CLAUDE_VERSION: '2.1.100' });
  try {
    const info = await old.provider.describe();
    assert.equal(info.compatible, false); assert.match(info.auth.detail, /2\.1\.357 or later/);
    await assert.rejects(old.provider.validateInput({}), (error) => error.code === 'PROVIDER_UNAVAILABLE');
  } finally { await old.cleanup(); }
});

test('logged out is detected and refused before any run, with terminal login instructions', async () => {
  const fake = await fakeClaude({ FAKE_CLAUDE_LOGGED_IN: '0' });
  try {
    assert.equal((await fake.provider.authStatus()).state, 'signed_out');
    await assert.rejects(fake.provider.validateInput({}), (error) => error.code === 'AUTH_REQUIRED' && /claude auth login/.test(error.message));
    const started = await fake.provider.login.start();
    assert.equal(started.status, 'action_required'); assert.equal(started.command, 'claude auth login');
    assert.equal((await fake.provider.login.cancel()).status, 'signed_out');
    assert.equal((await fake.invocations()).length, 0, 'no headless run was attempted');
  } finally { await fake.cleanup(); }
});

test('unsupported model and effort settings are rejected deterministically', () => {
  assert.deepEqual(validateClaudeSelection({ model: 'haiku', effort: 'low' }), { model: 'haiku', effort: 'low' });
  assert.deepEqual(validateClaudeSelection({}), { model: null, effort: null });
  assert.throws(() => validateClaudeSelection({ model: 'fable' }), (error) => error.code === 'UNSUPPORTED_SETTING' && error.status === 400);
  assert.throws(() => validateClaudeSelection({ model: 'gpt-5' }), /not supported/);
  assert.throws(() => validateClaudeSelection({ model: 'sonnet', effort: 'ultra' }), (error) => error.code === 'UNSUPPORTED_SETTING');
});

test('a run passes the prompt on stdin, uses conservative permissions, captures the session id and resumes it', async () => {
  const fake = await fakeClaude(), cwd = await workspace();
  try {
    const events = [];
    const result = await fake.provider.run({ cwd, text: 'create hello.txt', model: 'haiku', effort: 'low', onEvent: (event) => events.push(event) });
    assert.equal(result.status, 'completed');
    assert.match(result.threadId, /^[0-9a-f-]{36}$/);
    assert.equal(await readFile(path.join(cwd, 'hello.txt'), 'utf8'), 'relay');
    assert.deepEqual(events.map((event) => event.type), ['conversation', 'permissions', 'turn', 'delta', 'delta', 'tool', 'tool', 'result']);
    assert.equal(events[0].conversation.id, result.threadId); assert.equal(events[0].conversation.provider, 'claude');
    assert.equal(events[2].threadId, result.threadId);
    const [first] = await fake.invocations();
    assert.equal(first.prompt, 'create hello.txt'); assert.ok(!first.args.includes('create hello.txt'), 'prompt is not on argv');
    assert.equal(first.cwd, cwd); assert.equal(first.claudecode, null);
    const flag = (name) => first.args[first.args.indexOf(name) + 1];
    assert.equal(flag('--permission-mode'), 'manual'); assert.equal(flag('--permission-prompts'), 'host');
    assert.equal(flag('--output-format'), 'stream-json'); assert.equal(flag('--model'), 'haiku'); assert.equal(flag('--effort'), 'low');
    assert.equal(flag('--session-id'), result.threadId);
    for (const forbidden of ['--dangerously-skip-permissions', '--allow-dangerously-skip-permissions', 'bypassPermissions']) assert.ok(!first.args.includes(forbidden));

    const resumedEvents = [];
    const resumed = await fake.provider.run({ cwd, text: 'continue', threadId: result.threadId, onEvent: (event) => resumedEvents.push(event) });
    assert.equal(resumed.status, 'completed'); assert.equal(resumed.threadId, result.threadId);
    assert.ok(!resumedEvents.some((event) => event.type === 'conversation'));
    const second = (await fake.invocations())[1];
    assert.equal(second.args[second.args.indexOf('--resume') + 1], result.threadId);
    assert.ok(!second.args.includes('--session-id')); assert.ok(!second.args.includes('--model'), 'default model passes no --model');
  } finally { await fake.cleanup(); await rm(cwd, { recursive: true, force: true }); }
});

test('session mismatch, auth failure, entitlement, max turns and crashes are classified safely', async () => {
  const fake = await fakeClaude(), cwd = await workspace();
  try {
    const expectFailure = async (text, code) => {
      const events = [];
      await assert.rejects(fake.provider.run({ cwd, text, onEvent: (event) => events.push(event) }), (error) => error.code === code && !/private|fatal|something broke/.test(error.message));
      return events;
    };
    const mismatch = await expectFailure('mismatch', 'SESSION_MISMATCH');
    assert.ok(!mismatch.some((event) => event.type === 'turn'), 'a mismatched session never becomes the active turn');
    const auth = await expectFailure('auth', 'AUTH_REQUIRED');
    assert.deepEqual(auth.at(-1), { type: 'error', code: 'AUTH_REQUIRED', message: auth.at(-1).message });
    await expectFailure('model', 'UNSUPPORTED_MODEL');
    await expectFailure('maxturns', 'MAX_TURNS');
    await expectFailure('crash', 'PROVIDER_ERROR');
    await expectFailure('billing', 'NO_ENTITLEMENT');
    assert.equal((await fake.provider.authStatus()).state, 'no_entitlement');
    await fake.provider.run({ cwd, text: 'ok', onEvent: () => {} });
    assert.equal((await fake.provider.authStatus()).state, 'signed_in', 'a successful run clears the entitlement flag');
  } finally { await fake.cleanup(); await rm(cwd, { recursive: true, force: true }); }
});

test('permission denials surface as blocked approvals and long output stays within event limits', async () => {
  const fake = await fakeClaude(), cwd = await workspace();
  try {
    const events = [];
    assert.equal((await fake.provider.run({ cwd, text: 'deny', onEvent: (event) => events.push(event) })).status, 'completed');
    assert.ok(events.some((event) => event.type === 'approval' && event.state === 'blocked' && event.tool === 'Bash' && event.summary === 'npm test'));
    const long = [];
    await fake.provider.run({ cwd, text: 'long', onEvent: (event) => long.push(event) });
    const deltas = long.filter((event) => event.type === 'delta');
    assert.ok(deltas.length >= 19 && deltas.every((event) => event.text.length <= 16000));
    assert.equal(deltas.map((event) => event.text).join('').length, 300000);
    const malformed = [];
    await fake.provider.run({ cwd, text: 'malformed', onEvent: (event) => malformed.push(event) });
    assert.equal(malformed.filter((event) => event.type === 'notice').length, 1);
  } finally { await fake.cleanup(); await rm(cwd, { recursive: true, force: true }); }
});

test('interrupt sends SIGINT only to the owned run and resolves as interrupted; SIGTERM follows if ignored', async () => {
  for (const ignore of ['0', '1']) {
    const fake = await fakeClaude({ FAKE_CLAUDE_IGNORE_SIGINT: ignore }, { interruptGraceMs: 300 }), cwd = await workspace();
    try {
      let threadId;
      const running = fake.provider.run({ cwd, text: 'hold', onEvent: (event) => { if (event.type === 'turn') threadId = event.threadId; } });
      await until(async () => threadId);
      await assert.rejects(fake.provider.interrupt({ cwd, threadId: 'other-session' }), (error) => error.code === 'NO_ACTIVE_TURN');
      await fake.provider.interrupt({ cwd, threadId });
      const outcome = await running;
      assert.equal(outcome.status, 'interrupted'); assert.equal(outcome.threadId, threadId);
      assert.deepEqual(outcome.exit, ignore === '1' ? { code: null, signal: 'SIGTERM' } : { code: 130, signal: null });
      assert.equal(fake.provider.activeRuns(), 0);
      await assert.rejects(fake.provider.interrupt({ cwd, threadId }), (error) => error.code === 'NO_ACTIVE_TURN');
    } finally { await fake.cleanup(); await rm(cwd, { recursive: true, force: true }); }
  }
});

test('a scope wrapper is used for the CLI and the scope is armed on first output', async () => {
  const fake = await fakeClaude(), cwd = await workspace();
  try {
    const wrapped = [];
    let armed = 0;
    await fake.provider.run({ cwd, text: 'ok', onEvent: () => {}, spawnOptions: {
      wrap: (argv) => { wrapped.push(argv); return { command: argv[0], args: argv.slice(1) }; },
      onInitialized: () => { armed++; },
    } });
    assert.equal(wrapped.length, 1); assert.equal(wrapped[0][0], fake.command); assert.equal(armed, 1);
  } finally { await fake.cleanup(); await rm(cwd, { recursive: true, force: true }); }
});

test('Codex adapter keeps the existing integration and reports device-code login', async () => {
  let ran = 0;
  const codex = createCodexProvider({
    command: '/nonexistent/relay-codex', run: async () => { ran++; return { status: 'completed' }; }, interrupt: async () => {},
    listModels: async () => [{ id: 'gpt-test', name: 'GPT Test', defaultEffort: 'medium', efforts: [{ id: 'low', description: '' }, { id: 'medium', description: '' }] }],
    login: { status: async () => ({ status: 'signed_in' }), start: async () => ({ status: 'pending' }), cancel: async () => ({ status: 'cancelled' }) },
  });
  assert.equal((await codex.describe()).installed, false);
  assert.deepEqual(await codex.models(), [{ id: 'gpt-test', label: 'GPT Test', defaultEffort: 'medium', efforts: ['low', 'medium'] }]);
  assert.equal(codex.login.startStatusCode, 202);
  const registry = new ProviderRegistry({ codex, claude: createClaudeProvider({ command: '/nonexistent/relay-claude', cacheMs: 0 }) });
  const listed = await registry.describeAll();
  assert.deepEqual(listed.map((provider) => provider.id), ['codex', 'claude']);
  assert.equal(listed[0].capabilities.login, 'device_code'); assert.equal(listed[0].capabilities.approvals, 'none');
  assert.throws(() => registry.get('gemini'), (error) => error.code === 'UNSUPPORTED_PROVIDER' && error.status === 404);
  assert.throws(() => registry.get('__proto__'), (error) => error.code === 'UNSUPPORTED_PROVIDER');
  assert.equal(ran, 0);
});

test('argv is built only from validated settings: tools allowlist, turn limit and session flags', () => {
  const provider = createClaudeProvider({ command: '/nonexistent/relay-claude', tools: ['Read', 'Write'], maxTurns: 3 });
  const fresh = provider.buildArgs({ sessionId: 'a', resume: false, model: 'default', effort: null });
  assert.equal(fresh[fresh.indexOf('--tools') + 1], 'Read,Write'); assert.equal(fresh[fresh.indexOf('--max-turns') + 1], '3');
  assert.equal(fresh.at(-2), '--session-id'); assert.ok(!fresh.includes('--model'));
  const resumed = createClaudeProvider({ command: '/nonexistent/relay-claude' }).buildArgs({ sessionId: 'b', resume: true, model: 'opus', effort: 'max' });
  assert.deepEqual(resumed.slice(-6), ['--model', 'opus', '--effort', 'max', '--resume', 'b']);
  assert.ok(!resumed.includes('--tools') && !resumed.includes('--max-turns'));
});

test('a turn that finished successfully as Stop arrived is reported as completed, not interrupted', async () => {
  const fake = await fakeClaude({ FAKE_CLAUDE_SIGINT_SUCCESS: '1' }), cwd = await workspace();
  try {
    let threadId;
    const running = fake.provider.run({ cwd, text: 'hold', onEvent: (event) => { if (event.type === 'turn') threadId = event.threadId; } });
    await until(async () => threadId);
    await fake.provider.interrupt({ cwd, threadId });
    assert.equal((await running).status, 'completed');
  } finally { await fake.cleanup(); await rm(cwd, { recursive: true, force: true }); }
});


test('permission selections pass through argv and bypass requires explicit per-turn authorization', async () => {
  const fake = await fakeClaude(), cwd = await workspace();
  try {
    for (const permissionMode of ['manual', 'acceptEdits', 'plan', 'dontAsk', 'bypassPermissions']) {
      const autonomousAuthorized = permissionMode === 'bypassPermissions';
      const events = [];
      await fake.provider.run({ cwd, text: 'ok', permissionMode, autonomousAuthorized, onEvent: (event) => events.push(event) });
      const call = (await fake.invocations()).at(-1), flag = (name) => call.args[call.args.indexOf(name) + 1];
      assert.equal(flag('--permission-mode'), permissionMode);
      assert.equal(flag('--permission-prompts'), ['dontAsk', 'bypassPermissions'].includes(permissionMode) ? 'none' : 'host');
      assert.equal(flag('--input-format'), 'stream-json'); assert.equal(flag('--permission-prompt-tool'), 'stdio');
      assert.equal(events.find((e) => e.type === 'permissions').effectiveMode, permissionMode === 'manual' ? 'default' : permissionMode);
    }
    for (const input of [{ permissionMode: 'bypassPermissions' }, { permissionMode: 'bypassPermissions', autonomousAuthorized: 'true' }, { permissionMode: 'bad' }, { permissionMode: 'manual', autonomousAuthorized: true }]) {
      await assert.rejects(fake.provider.validateInput(input), (error) => error.status === 400);
      assert.throws(() => fake.provider.run({ cwd, text: 'ok', ...input }), (error) => error.status === 400);
    }
  } finally { await fake.cleanup(); await rm(cwd, { recursive: true, force: true }); }
});

test('host approvals allow the exact original input once, deny, expire, cancel and refuse unsupported interactions', async () => {
  const fake = await fakeClaude({}, { approvalTimeoutMs: 150 }), cwd = await workspace();
  try {
    for (const decision of ['allow', 'deny', 'expire', 'unsupported', 'cancel']) {
      const events = []; let threadId;
      const running = fake.provider.run({ cwd, text: decision === 'unsupported' ? 'approval-unsupported' : decision === 'cancel' ? 'approval-cancel' : 'approval', onEvent: (event) => {
        events.push(event); if (event.type === 'turn') threadId = event.threadId;
        if (event.type === 'approval' && event.state === 'pending' && ['allow', 'deny'].includes(decision)) {
          assert.throws(() => fake.provider.respondApproval({ cwd: cwd + '-other', threadId, requestId: event.requestId, decision }), (error) => error.code === 'STALE_APPROVAL');
          fake.provider.respondApproval({ cwd, threadId, requestId: event.requestId, decision });
          assert.throws(() => fake.provider.respondApproval({ cwd, threadId, requestId: event.requestId, decision }), (error) => error.code === 'STALE_APPROVAL');
        }
      } });
      assert.equal((await running).status, 'completed');
      const expected = { allow: 'approved', deny: 'denied', expire: 'denied', unsupported: 'blocked', cancel: 'cancelled' }[decision];
      assert.ok(events.some((event) => event.type === 'approval' && event.state === expected), decision);
      assert.throws(() => fake.provider.respondApproval({ cwd, threadId, requestId: 'ask-1', decision: 'allow' }), (error) => error.code === 'STALE_APPROVAL');
    }
    const responses = (await readFile(fake.log + '.approvals', 'utf8')).trim().split('\n').map(JSON.parse);
    assert.equal(responses[0].response.behavior, 'allow');
    assert.equal(responses[0].response.updatedInput.command, 'printf "full\ncommand" > approved.txt');
    assert.ok(!('updatedPermissions' in responses[0].response));
    assert.ok(responses.slice(1).every((response) => response.response.behavior === 'deny'));
  } finally { await fake.cleanup(); await rm(cwd, { recursive: true, force: true }); }
});

test('an unauthorized effective bypass stops execution and pending approvals are cancelled on Stop', async () => {
  const bad = await fakeClaude({ FAKE_CLAUDE_EFFECTIVE_MODE: 'bypassPermissions' }), fake = await fakeClaude(), cwd = await workspace();
  try {
    await assert.rejects(bad.provider.run({ cwd, text: 'hold' }), /unauthorized permission bypass/);
    let threadId; const events = [];
    const running = fake.provider.run({ cwd, text: 'approval', onEvent: (e) => { events.push(e); if (e.type === 'turn') threadId = e.threadId; } });
    await until(async () => events.some((e) => e.state === 'pending'));
    await fake.provider.interrupt({ cwd, threadId });
    assert.equal((await running).status, 'interrupted');
    assert.ok(events.some((e) => e.type === 'approval' && e.state === 'cancelled'));
  } finally { await bad.cleanup(); await fake.cleanup(); await rm(cwd, { recursive: true, force: true }); }
});
