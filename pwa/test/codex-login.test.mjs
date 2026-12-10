import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { CodexLogin } from '../lib/codex-login.mjs';
import { createRelayServer } from '../server.mjs';

// Fake `codex` process: records its args and lets the test drive output and exit.
function fakeSpawn(log) {
  return (command, args) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.killed = null;
    child.kill = (signal) => { child.killed = signal; setImmediate(() => child.emit('close', null)); };
    child.finish = (code) => child.emit('close', code);
    log.push({ command, args, child });
    return child;
  };
}

const DEVICE_OUTPUT = [
  'Welcome to Codex [v0.162.1]',
  '1. Open this link in your browser and sign in to your account',
  '   \x1b[94mhttps://auth.openai.com/codex/device\x1b[0m',
  '2. Enter this one-time code (expires in 15 minutes)',
  '   \x1b[94mABCD-12345\x1b[0m',
].join('\n');

test('status maps the login status exit code and never starts a login', async () => {
  const log = [];
  const login = new CodexLogin({ spawnFn: fakeSpawn(log) });
  const pending = login.status();
  await new Promise((r) => setImmediate(r));
  log[0].child.stdout.emit('data', 'Logged in using ChatGPT\n');
  log[0].child.finish(0);
  assert.deepEqual(await pending, { status: 'signed_in' });
  assert.deepEqual(log[0].args, ['login', 'status']);
  const second = login.status();
  await new Promise((r) => setImmediate(r));
  log[1].child.stdout.emit('data', 'Not logged in\n');
  log[1].child.finish(1);
  assert.deepEqual(await second, { status: 'signed_out' });
});

test('start parses the link and code across chunks, strips colour, and finishes signed in', () => {
  const log = [];
  const login = new CodexLogin({ spawnFn: fakeSpawn(log), now: () => 1_000 });
  assert.equal(login.start().status, 'pending');
  assert.deepEqual(log[0].args, ['login', '--device-auth']);
  log[0].child.stdout.emit('data', DEVICE_OUTPUT.slice(0, 90));
  assert.equal(login.view().userCode, undefined);
  log[0].child.stdout.emit('data', DEVICE_OUTPUT.slice(90));
  const view = login.view();
  assert.equal(view.verificationUrl, 'https://auth.openai.com/codex/device');
  assert.equal(view.userCode, 'ABCD-12345');
  assert.equal(view.expiresAt, 1_000 + 15 * 60 * 1000);
  assert.equal(login.start().userCode, 'ABCD-12345');
  assert.equal(log.length, 1, 'a second start while pending must not spawn another login');
  log[0].child.finish(0);
  assert.deepEqual(login.view(), { status: 'signed_in' });
});

test('a link to an unexpected host is never shown', () => {
  const log = [];
  const login = new CodexLogin({ spawnFn: fakeSpawn(log) });
  login.start();
  log[0].child.stdout.emit('data', 'open https://evil.example/codex/device\ncode ABCD-12345\n');
  assert.equal(login.view().verificationUrl, undefined);
  assert.equal(login.view().userCode, undefined);
});

test('cancel stops the pending login and reports cancelled', async () => {
  const log = [];
  const login = new CodexLogin({ spawnFn: fakeSpawn(log) });
  login.start();
  assert.equal(login.cancel().status, 'cancelled');
  assert.equal(log[0].child.killed, 'SIGTERM');
  await new Promise((r) => setImmediate(r));
  assert.equal(login.view().status, 'cancelled');
  assert.equal(login.start().status, 'pending');
});

test('an expired code is reported without leaking CLI output', () => {
  const log = [];
  const login = new CodexLogin({ spawnFn: fakeSpawn(log) });
  login.start();
  log[0].child.stderr.emit('data', 'Error logging in with device code: device auth timed out after 15 minutes\n');
  log[0].child.finish(1);
  assert.deepEqual(login.view(), { status: 'error', message: 'The code expired. Start again for a new one.' });
});

test('logout is refused while a login is pending', async () => {
  const log = [];
  const login = new CodexLogin({ spawnFn: fakeSpawn(log) });
  login.start();
  await assert.rejects(login.logout(), /Cancel the pending sign-in/);
});

test('HTTP routes expose status, start, cancel and logout to the owner only', async () => {
  const calls = [];
  const codexLogin = {
    status: async () => { calls.push('status'); return { status: 'signed_out' }; },
    start: () => { calls.push('start'); return { status: 'pending', verificationUrl: 'https://auth.openai.com/codex/device', userCode: 'ABCD-12345' }; },
    cancel: () => { calls.push('cancel'); return { status: 'cancelled' }; },
    logout: async () => { calls.push('logout'); return { status: 'signed_out' }; },
  };
  const server = createRelayServer({ ownerLogin: 'owner@example.com', codexLogin, listWorkspaces: async () => [] });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const owner = { 'Tailscale-User-Login': 'owner@example.com' };
  try {
    assert.equal((await fetch(`${base}/api/codex/login`)).status, 401, 'no owner header');
    assert.equal((await fetch(`${base}/api/codex/login`, { headers: owner })).status, 200);
    const started = await fetch(`${base}/api/codex/login`, { method: 'POST', headers: owner });
    assert.equal(started.status, 202);
    assert.equal((await started.json()).userCode, 'ABCD-12345');
    assert.equal((await fetch(`${base}/api/codex/login/cancel`, { method: 'POST', headers: owner })).status, 200);
    assert.equal((await fetch(`${base}/api/codex/logout`, { method: 'POST', headers: owner })).status, 200);
    const crossSite = await fetch(`${base}/api/codex/login`, { method: 'POST', headers: { ...owner, Origin: 'https://evil.example' } });
    assert.equal(crossSite.status, 403);
    assert.deepEqual(calls, ['status', 'start', 'cancel', 'logout']);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await server.sessions.close();
  }
});
