import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createRelayServer } from '../server.mjs';
import { FixtureScopes } from './fixtures/session-fixtures.mjs';
import {
  ACCESS_KEY_OWNER,
  SESSION_COOKIE,
  evaluateAccessKeyStartup,
  hashAccessKey,
  parseKeyRecord,
  partitionIdFor,
  verifyAccessKey,
} from '../lib/access-key.mjs';

const FAST = { N: 2 ** 14, r: 8, p: 1 };
const KEY = 'correct-horse-battery-staple-test-key';
const RECORD = await hashAccessKey(KEY, FAST);
const MACHINE_ID = 'f1e2d3c4b5a6978877665544332211aa\n';

const SAFE_CGROUP = '0::/user.slice/user-1000.slice/session-1.scope\n';

async function setup({ keyContent = `${RECORD}\n`, keyMode = 0o600, partition, partitionMode = 0o644, machineId = MACHINE_ID, env: extraEnv = {} } = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), 'relay-access-key-'));
  const keyFile = path.join(directory, 'access-key.record');
  const partitionFile = path.join(directory, 'partition.json');
  const machineIdFile = path.join(directory, 'machine-id');
  await writeFile(keyFile, keyContent);
  await chmod(keyFile, keyMode);
  const salt = randomBytes(16).toString('hex');
  const partitionBody = partition === undefined ? { partition_id: partitionIdFor(MACHINE_ID, salt), salt } : partition;
  if (partitionBody !== null) {
    await writeFile(partitionFile, typeof partitionBody === 'string' ? partitionBody : JSON.stringify(partitionBody));
    await chmod(partitionFile, partitionMode);
  }
  await writeFile(machineIdFile, machineId);
  const env = { RELAY_AUTH_MODE: 'access-key', RELAY_ACCESS_KEY_FILE: keyFile, RELAY_TEST_PARTITION_FILE: partitionFile, ...extraEnv };
  return { directory, env, machineIdFile, salt };
}

function makeServer({ directory, env, machineIdFile }, extra = {}) {
  return createRelayServer({
    authEnv: env,
    machineIdFile,
    // Test files are owned by the test user, not root; the cgroup is a fixed non-production one.
    partitionOwnerUid: process.getuid(),
    readCgroup: () => SAFE_CGROUP,
    sessionOptions: { stateDirectory: path.join(directory, 'controller'), scopes: new FixtureScopes() },
    listWorkspaces: async () => [],
    ...extra,
  });
}

async function withAccessKeyServer(body, { clock, logs = [] } = {}) {
  const context = await setup();
  const server = makeServer(context, { authNow: clock ? () => clock.now : undefined, authLog: (entry) => logs.push(JSON.stringify(entry)) });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const login = (key, headers = {}) => fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ key }) });
  const get = (url, cookie, headers = {}) => fetch(base + url, { redirect: 'manual', headers: { ...(cookie ? { Cookie: cookie } : {}), ...headers } });
  try { await body({ base, login, get, logs, server }); }
  finally {
    await new Promise((resolve) => server.close(resolve));
    await server.sessions.close();
    await rm(context.directory, { recursive: true, force: true });
  }
}

function cookiePair(response) {
  return response.headers.get('set-cookie').split(';')[0];
}

test('key records are validated and verified with scrypt', async () => {
  const parsed = parseKeyRecord(RECORD);
  assert.equal(parsed.ok, true);
  assert.deepEqual([parsed.record.N, parsed.record.r, parsed.record.p], [2 ** 14, 8, 1]);
  assert.equal(await verifyAccessKey(KEY, parsed.record), true);
  assert.equal(await verifyAccessKey(`${KEY}x`, parsed.record), false);
  assert.equal(await verifyAccessKey('', parsed.record), false);
  assert.equal(await verifyAccessKey(undefined, parsed.record), false);

  const [, , , , salt, hash] = RECORD.split('$');
  const codes = (text) => parseKeyRecord(text).reasons.map((reason) => reason.code);
  assert.deepEqual(codes(KEY), ['KEY_RECORD_FORMAT']);
  assert.deepEqual(codes(`bcrypt$16384$8$1$${salt}$${hash}`), ['KEY_RECORD_FORMAT']);
  assert.deepEqual(codes(`scrypt$1024$8$1$${salt}$${hash}`), ['KEY_RECORD_WEAK_PARAMS']);
  assert.deepEqual(codes(`scrypt$20000$8$1$${salt}$${hash}`), ['KEY_RECORD_WEAK_PARAMS']);
  assert.deepEqual(codes(`scrypt$16384$1$1$${salt}$${hash}`), ['KEY_RECORD_WEAK_PARAMS']);
  assert.deepEqual(codes(`scrypt$16384$8$0$${salt}$${hash}`), ['KEY_RECORD_FORMAT']);
  assert.deepEqual(codes(`scrypt$16384$8$1$${Buffer.alloc(8).toString('base64')}$${hash}`), ['KEY_RECORD_SALT']);
  assert.deepEqual(codes(`scrypt$16384$8$1$${salt}$${Buffer.alloc(16).toString('base64')}`), ['KEY_RECORD_HASH']);
  assert.deepEqual(codes(`scrypt$16384$8$1$not*base64$${hash}`), ['KEY_RECORD_SALT']);
  await assert.rejects(hashAccessKey(KEY, { N: 1024 }), /minimums/);
});

test('partition check binds the test instance to this machine ID', () => {
  const salt = 'partition-salt-value';
  const id = partitionIdFor(MACHINE_ID, salt);
  const base = { env: { RELAY_AUTH_MODE: 'access-key', RELAY_ACCESS_KEY_FILE: '/k', RELAY_TEST_PARTITION_FILE: '/p' }, keyFile: { path: '/k', mode: 0o600, isFile: true, content: RECORD }, machineId: MACHINE_ID };
  const stats = { uid: 0, mode: 0o644, isFile: true };
  const run = (partitionFile, machineId = MACHINE_ID) => evaluateAccessKeyStartup({ ...base, partitionFile: partitionFile.error ? partitionFile : { ...stats, ...partitionFile }, machineId });
  const codes = (result) => result.reasons.map((reason) => reason.code);

  const ok = run({ path: '/p', content: JSON.stringify({ partition_id: id, salt }) });
  assert.equal(ok.ok, true);
  assert.equal(ok.record.N, 2 ** 14);
  assert.deepEqual(codes(run({ path: '/p', content: JSON.stringify({ partition_id: id, salt }) }, 'another-machine')), ['PARTITION_MISMATCH']);
  assert.deepEqual(codes(run({ path: '/p', content: JSON.stringify({ partition_id: id, salt: 'other' }) })), ['PARTITION_MISMATCH']);
  assert.deepEqual(codes(run({ path: '/p', error: 'ENOENT' })), ['PARTITION_FILE_MISSING']);
  assert.deepEqual(codes(run({ path: '/p', content: 'not json' })), ['PARTITION_FILE_INVALID']);
  assert.deepEqual(codes(run({ path: '/p', content: JSON.stringify({ salt }) })), ['PARTITION_ID_INVALID']);
  assert.deepEqual(codes(run({ path: '/p', content: JSON.stringify({ partition_id: id }) })), ['PARTITION_SALT_INVALID']);
  assert.deepEqual(codes(run({ path: '/p', content: JSON.stringify({ partition_id: id, salt }) }, null)), ['MACHINE_ID_UNAVAILABLE']);
  assert.deepEqual(codes(evaluateAccessKeyStartup({ ...base, env: { ...base.env, RELAY_TEST_PARTITION_FILE: undefined } })), ['PARTITION_FILE_UNSET']);

  const failing = run({ path: '/p', content: JSON.stringify({ partition_id: id, salt }) }, 'another-machine');
  const serialized = JSON.stringify(failing);
  for (const secret of [salt, id, RECORD, RECORD.split('$')[5], MACHINE_ID.trim()]) assert.equal(serialized.includes(secret), false);
});

test('access-key mode refuses to start unless every check passes', async (t) => {
  const refused = async (name, options, expected, extra) => {
    await t.test(name, async () => {
      const context = await setup(options);
      try {
        let error;
        try { makeServer(context, extra); } catch (caught) { error = caught; }
        assert.ok(error, 'server should refuse to start');
        assert.equal(error.code, 'ACCESS_KEY_STARTUP_REFUSED');
        assert.ok(error.reasons.some((reason) => reason.code === expected), `${expected} in ${error.reasons.map((reason) => reason.code)}`);
        const text = `${error.message} ${JSON.stringify(error.reasons)}`;
        for (const secret of [KEY, RECORD, RECORD.split('$')[5], context.salt]) assert.equal(text.includes(secret), false);
      } finally { await rm(context.directory, { recursive: true, force: true }); }
    });
  };
  await refused('key file unset', { env: { RELAY_ACCESS_KEY_FILE: '' } }, 'KEY_FILE_UNSET');
  await refused('key file missing', { env: { RELAY_ACCESS_KEY_FILE: '/nonexistent/relay-access-key' } }, 'KEY_FILE_UNREADABLE');
  await refused('key file group/world readable', { keyMode: 0o644 }, 'KEY_FILE_PERMISSIONS');
  await refused('key file group readable', { keyMode: 0o640 }, 'KEY_FILE_PERMISSIONS');
  await refused('plaintext key instead of scrypt record', { keyContent: KEY }, 'KEY_RECORD_FORMAT');
  await refused('weak scrypt parameters', { keyContent: RECORD.replace('$16384$', '$1024$') }, 'KEY_RECORD_WEAK_PARAMS');
  await refused('Tailscale login env set', { env: { RELAY_ALLOWED_TAILSCALE_LOGIN: 'owner@example.com' } }, 'TAILSCALE_LOGIN_SET');
  await refused('Tailscale login injected', {}, 'TAILSCALE_LOGIN_SET', { ownerLogin: 'owner@example.com' });
  await refused('local dev enabled', { env: { RELAY_ALLOW_LOCAL_DEV: '1' } }, 'LOCAL_DEV_ENABLED');
  await refused('local dev any truthy value', { env: { RELAY_ALLOW_LOCAL_DEV: 'true' } }, 'LOCAL_DEV_ENABLED');
  await refused('partition file unset', { env: { RELAY_TEST_PARTITION_FILE: '' } }, 'PARTITION_FILE_UNSET');
  await refused('partition file missing', { partition: null }, 'PARTITION_FILE_MISSING');
  await refused('partition without partition_id', { partition: { salt: 'x' } }, 'PARTITION_ID_INVALID');
  await refused('partition bound to another machine', { machineId: 'another-machine-id\n' }, 'PARTITION_MISMATCH');
  await refused('partition file not owned by the required uid', {}, 'PARTITION_FILE_OWNER', { partitionOwnerUid: process.getuid() + 1 });
  if (process.getuid() !== 0) await refused('partition file not root-owned (default check)', {}, 'PARTITION_FILE_OWNER', { partitionOwnerUid: undefined });
  await refused('partition file group-writable', { partitionMode: 0o664 }, 'PARTITION_FILE_WRITABLE');
  await refused('partition file world-writable', { partitionMode: 0o646 }, 'PARTITION_FILE_WRITABLE');
  await refused('production unit name', { env: { RELAY_SYSTEMD_UNIT: 'relay-pwa.service' } }, 'PRODUCTION_UNIT');
  await refused('production cgroup with unit env absent', {}, 'PRODUCTION_UNIT_CGROUP', { readCgroup: () => '0::/system.slice/relay-pwa.service\n' });
  await refused('production cgroup sub-group', {}, 'PRODUCTION_UNIT_CGROUP', { readCgroup: () => '0::/system.slice/relay-pwa.service/sessions/s1\n' });
  await refused('production cgroup masked by another unit name', { env: { RELAY_SYSTEMD_UNIT: 'relay-test.service' } }, 'PRODUCTION_UNIT_CGROUP', { readCgroup: () => '0::/system.slice/relay-pwa.service\n' });
  for (const mode of ['tailscale', 'ACCESS-KEY', 'access-key ', 'Owner', 'none']) {
    await refused(`unknown mode ${JSON.stringify(mode)}`, { env: { RELAY_AUTH_MODE: mode } }, 'AUTH_MODE_UNKNOWN');
  }
});

test('startup ownership, unit and cgroup checks pass when safe and are pure', async () => {
  const salt = 'partition-salt-value';
  const base = {
    env: { RELAY_AUTH_MODE: 'access-key', RELAY_ACCESS_KEY_FILE: '/k', RELAY_TEST_PARTITION_FILE: '/p' },
    keyFile: { path: '/k', mode: 0o600, isFile: true, content: RECORD },
    partitionFile: { path: '/p', uid: 0, mode: 0o644, isFile: true, content: JSON.stringify({ partition_id: partitionIdFor(MACHINE_ID, salt), salt }) },
    machineId: MACHINE_ID,
  };
  const codes = (overrides) => evaluateAccessKeyStartup({ ...base, ...overrides }).reasons.map((reason) => reason.code);
  assert.deepEqual(codes({}), []);
  assert.deepEqual(codes({ partitionFile: { ...base.partitionFile, mode: 0o444 } }), []);
  assert.deepEqual(codes({ partitionFile: { ...base.partitionFile, uid: 1000 } }), ['PARTITION_FILE_OWNER']);
  assert.deepEqual(codes({ partitionFile: { ...base.partitionFile, uid: 1000 }, partitionOwnerUid: 1000 }), []);
  assert.deepEqual(codes({ partitionFile: { ...base.partitionFile, mode: 0o664 } }), ['PARTITION_FILE_WRITABLE']);
  assert.deepEqual(codes({ partitionFile: { ...base.partitionFile, mode: 0o666 } }), ['PARTITION_FILE_WRITABLE']);
  assert.deepEqual(codes({ partitionFile: { ...base.partitionFile, isFile: false } }), ['PARTITION_FILE_NOT_REGULAR']);
  assert.deepEqual(codes({ env: { ...base.env, RELAY_SYSTEMD_UNIT: 'relay-pwa.service' } }), ['PRODUCTION_UNIT']);
  assert.deepEqual(codes({ env: { ...base.env, RELAY_SYSTEMD_UNIT: 'relay-test.service' } }), []);
  assert.deepEqual(codes({ cgroup: '0::/system.slice/relay-pwa.service\n' }), ['PRODUCTION_UNIT_CGROUP']);
  assert.deepEqual(codes({ cgroup: '12:pids:/system.slice/relay-pwa.service\n0::/\n' }), ['PRODUCTION_UNIT_CGROUP']);
  assert.deepEqual(codes({ cgroup: '0::/system.slice/relay-test.service\n' }), []);
  assert.deepEqual(codes({ cgroup: null }), [], 'an unreadable cgroup file is not a refusal');
  assert.deepEqual(codes({ env: { ...base.env, RELAY_AUTH_MODE: 'tailscale' } }), ['AUTH_MODE_UNKNOWN']);
  const failing = JSON.stringify(evaluateAccessKeyStartup({ ...base, partitionFile: { ...base.partitionFile, uid: 1000 } }));
  assert.equal(failing.includes('/p'), false, 'reasons carry codes, not paths');
});

test('safe test unit and cgroup start; a throwing cgroup reader is not a refusal', async () => {
  for (const [env, readCgroup] of [[{ RELAY_SYSTEMD_UNIT: 'relay-test.service' }, () => '0::/system.slice/relay-test.service\n'], [{}, () => { throw new Error('EACCES'); }]]) {
    const context = await setup({ env });
    const server = makeServer(context, { readCgroup, authLog: () => {} });
    try { assert.ok(server.sessions); } finally {
      await server.sessions.close();
      await rm(context.directory, { recursive: true, force: true });
    }
  }
});

test('unknown RELAY_AUTH_MODE refuses even in owner-header configuration', () => {
  for (const mode of ['tailscale', 'access_key', 'OWNER']) {
    assert.throws(() => createRelayServer({ ownerLogin: 'owner@example.com', authEnv: { RELAY_AUTH_MODE: mode }, sessionOptions: { scopes: new FixtureScopes() } }), (error) => {
      assert.equal(error.code, 'ACCESS_KEY_STARTUP_REFUSED');
      assert.deepEqual(error.reasons.map((reason) => reason.code), ['AUTH_MODE_UNKNOWN']);
      return true;
    });
  }
});

test('login flow: 401, rate limit 429 with backoff, cookie attributes, health, logout', async () => {
  const clock = { now: Date.UTC(2026, 0, 1) };
  await withAccessKeyServer(async ({ login, get, base }) => {
    let response = await get('/api/health');
    assert.equal(response.status, 401);
    assert.equal(response.headers.get('x-relay-auth'), 'access-key');
    assert.equal((await get('/api/health', null, { 'Tailscale-User-Login': 'owner@example.com' })).status, 401);
    assert.equal((await get('/api/workspaces')).status, 401);
    response = await get('/');
    assert.equal(response.status, 302);
    assert.equal(response.headers.get('location'), '/login');
    assert.equal((await get('/app.js')).status, 302);
    response = await get('/login');
    assert.equal(response.status, 200);
    assert.match(await response.text(), /type="password"[^>]*autocomplete="off"/);
    for (const asset of ['/login.js', '/login.css']) assert.equal((await get(asset)).status, 200);

    assert.equal((await login(KEY, { Origin: 'https://evil.example' })).status, 403);

    for (let attempt = 1; attempt <= 5; attempt++) {
      response = await login(`wrong-key-${attempt}`);
      assert.equal(response.status, 401, `attempt ${attempt}`);
      assert.equal(response.headers.get('set-cookie'), null);
    }
    response = await login(KEY);
    assert.equal(response.status, 429, 'sixth try is rate limited even with the right key');
    assert.equal(response.headers.get('retry-after'), '60');
    assert.equal(response.headers.get('set-cookie'), null);

    clock.now += 61_000;
    for (let attempt = 1; attempt <= 5; attempt++) assert.equal((await login('wrong')).status, 401);
    response = await login('wrong');
    assert.equal(response.status, 429);
    assert.equal(response.headers.get('retry-after'), '120', 'second lockout backs off');
    clock.now += 121_000;

    response = await login(KEY);
    assert.equal(response.status, 200);
    const setCookie = response.headers.get('set-cookie');
    const attributes = setCookie.split(';').map((part) => part.trim());
    assert.match(attributes[0], new RegExp(`^${SESSION_COOKIE}=[A-Za-z0-9_-]{43}$`));
    assert.deepEqual(attributes.slice(1).sort(), ['HttpOnly', 'Max-Age=7200', 'Path=/', 'SameSite=Strict', 'Secure']);
    const cookie = cookiePair(response);

    response = await get('/api/health', cookie);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { status: 'ok', owner: ACCESS_KEY_OWNER });
    assert.equal((await get('/api/workspaces', cookie)).status, 200);
    assert.equal((await get('/', cookie)).status, 200);
    assert.equal((await get('/api/health', `${SESSION_COOKIE}=${'A'.repeat(43)}`)).status, 401, 'forged token rejected');

    assert.equal((await fetch(`${base}/api/auth/logout`, { method: 'POST' })).status, 401, 'logout requires a session');
    response = await fetch(`${base}/api/auth/logout`, { method: 'POST', headers: { Cookie: cookie } });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('set-cookie'), new RegExp(`^${SESSION_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0$`));
    assert.equal((await get('/api/health', cookie)).status, 401);

    const second = cookiePair(await login(KEY));
    assert.equal((await get('/api/health', second)).status, 200);
    clock.now += 7_201_000;
    assert.equal((await get('/api/health', second)).status, 401, 'session expires after two hours');
  }, { clock });
});

test('auth logs never contain the key, token, cookie or request data', async () => {
  const logs = [];
  const captured = [];
  const original = { log: console.log, error: console.error, warn: console.warn, info: console.info };
  for (const name of Object.keys(original)) console[name] = (...args) => captured.push(args.map(String).join(' '));
  const stdoutWrite = process.stdout.write.bind(process.stdout);
  const stderrWrite = process.stderr.write.bind(process.stderr);
  const raw = [];
  process.stdout.write = (chunk, ...rest) => { raw.push(String(chunk)); return stdoutWrite(chunk, ...rest); };
  process.stderr.write = (chunk, ...rest) => { raw.push(String(chunk)); return stderrWrite(chunk, ...rest); };
  let token, cookie;
  try {
    await withAccessKeyServer(async ({ login, get, base }) => {
      assert.equal((await login('wrong-key-attempt')).status, 401);
      const response = await login(KEY);
      cookie = cookiePair(response);
      token = cookie.split('=')[1];
      assert.equal((await get('/api/health', cookie)).status, 200);
      assert.equal((await fetch(`${base}/api/auth/logout`, { method: 'POST', headers: { Cookie: cookie } })).status, 200);
    }, { logs });
  } finally {
    Object.assign(console, original);
    process.stdout.write = stdoutWrite;
    process.stderr.write = stderrWrite;
  }
  assert.ok(token && token.length === 43);
  const outcomes = logs.map((line) => JSON.parse(line).outcome);
  assert.deepEqual(outcomes, ['startup', 'login_denied', 'login_ok', 'logout']);
  for (const line of logs) {
    assert.deepEqual(Object.keys(JSON.parse(line)).filter((field) => !['event', 'outcome', 'active_sessions', 'failures_total', 'retry_after_s', 'at'].includes(field)), []);
  }
  const everything = [...logs, ...captured, ...raw].join('\n');
  for (const secret of [KEY, 'wrong-key-attempt', token, cookie, RECORD, RECORD.split('$')[5], '127.0.0.1']) {
    assert.equal(everything.includes(secret), false, 'secret or client detail leaked into logs');
  }
});

test('owner-header mode is unchanged when access-key mode is off', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'relay-auth-off-'));
  const logs = [];
  for (const authEnv of [{}, { RELAY_AUTH_MODE: '' }, { RELAY_AUTH_MODE: 'owner' }]) {
    const server = createRelayServer({
      ownerLogin: 'owner@example.com',
      authEnv,
      authLog: (entry) => logs.push(entry),
      sessionOptions: { stateDirectory: path.join(directory, 'controller'), scopes: new FixtureScopes() },
      listWorkspaces: async () => [],
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const owner = { 'Tailscale-User-Login': 'owner@example.com' };
    const request = async (url, init = {}) => {
      const response = await fetch(base + url, { redirect: 'manual', ...init });
      assert.equal(response.headers.get('set-cookie'), null);
      assert.equal(response.headers.get('x-relay-auth'), null);
      assert.equal(response.headers.get('retry-after'), null);
      return { status: response.status, body: await response.text() };
    };
    try {
      const unauthorized = { status: 401, body: JSON.stringify({ error: 'Relay is available only to the configured Tailnet owner.' }) };
      const notFound = { status: 404, body: JSON.stringify({ error: 'Not found.' }) };
      assert.deepEqual(await request('/api/health'), unauthorized);
      assert.deepEqual(await request('/api/health', { headers: { Cookie: `${SESSION_COOKIE}=${'A'.repeat(43)}` } }), unauthorized);
      assert.deepEqual(await request('/'), unauthorized);
      assert.deepEqual(await request('/login'), unauthorized);
      assert.deepEqual(await request('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key: KEY }) }), unauthorized);
      assert.deepEqual(await request('/api/health', { headers: owner }), { status: 200, body: JSON.stringify({ status: 'ok', owner: 'owner@example.com' }) });
      assert.deepEqual(await request('/api/health', { headers: { 'Tailscale-User-Login': 'OWNER@example.com' } }), { status: 200, body: JSON.stringify({ status: 'ok', owner: 'owner@example.com' }) });
      assert.deepEqual(await request('/api/auth/login', { method: 'POST', headers: { ...owner, 'Content-Type': 'application/json' }, body: JSON.stringify({ key: KEY }) }), notFound);
      assert.deepEqual(await request('/api/auth/logout', { method: 'POST', headers: owner }), notFound);
      assert.deepEqual(await request('/api/workspaces', { method: 'POST', headers: { ...owner, Origin: 'https://evil.example' } }), { status: 403, body: JSON.stringify({ error: 'Cross-origin mutations are not allowed.' }) });
      for (const asset of ['/login', '/login.html', '/login.js', '/login.css']) assert.deepEqual(await request(asset, { headers: owner }), notFound);
      const index = await request('/', { headers: owner });
      assert.equal(index.status, 200);
      assert.match(index.body, /app\.js/);
    } finally {
      await new Promise((resolve) => server.close(resolve));
      await server.sessions.close();
    }
  }
  await rm(directory, { recursive: true, force: true });
  assert.deepEqual(logs, [], 'no auth events are logged when the mode is off');
  if (!process.env.RELAY_ALLOWED_TAILSCALE_LOGIN && process.env.RELAY_ALLOW_LOCAL_DEV !== '1') {
    assert.throws(() => createRelayServer({ authEnv: {}, sessionOptions: { scopes: new FixtureScopes() } }), /RELAY_ALLOWED_TAILSCALE_LOGIN is required/);
  }
});

test('hash-access-key tool reads stdin only and never prints the key', async () => {
  const tool = fileURLToPath(new URL('../../tools/hash-access-key.mjs', import.meta.url));
  const run = (args, input) => new Promise((resolve) => {
    const child = spawn(process.execPath, [tool, ...args], { stdio: ['pipe', 'pipe', 'pipe'], env: { PATH: process.env.PATH } });
    let stdout = '', stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(input);
  });
  const ok = await run([], `${KEY}\n`);
  assert.equal(ok.code, 0);
  const record = ok.stdout.trim();
  const parsed = parseKeyRecord(record);
  assert.equal(parsed.ok, true);
  assert.equal(await verifyAccessKey(KEY, parsed.record), true);
  assert.equal(`${ok.stdout}${ok.stderr}`.includes(KEY), false);

  const withArgs = await run([KEY], '');
  assert.equal(withArgs.code, 2);
  assert.equal(withArgs.stdout, '');
  assert.equal(withArgs.stderr.includes(KEY), false);

  const short = await run([], 'short');
  assert.notEqual(short.code, 0);
  assert.equal(short.stdout, '');
});

test('partition ID formula and make-partition-file tool', async () => {
  const fixtureMachineId = '0123456789abcdef0123456789abcdef\n';
  const fixtureSalt = 'partition-fixture-salt';
  const expected = 'dc70dc6fac49cb3f4b5c85f4617f047670431ff5e6178b8486de29f94e7dbe1a';
  assert.equal(partitionIdFor(fixtureMachineId, fixtureSalt), expected, 'sha256 hex of trimmed machine-id + salt, no separator');
  assert.equal(partitionIdFor(`  ${fixtureMachineId.trim()}  \n`, fixtureSalt), expected);
  assert.equal(createHash('sha256').update(`${fixtureMachineId.trim()}${fixtureSalt}`).digest('hex'), expected);

  const directory = await mkdtemp(path.join(tmpdir(), 'relay-partition-tool-'));
  const tool = fileURLToPath(new URL('../../tools/make-partition-file.mjs', import.meta.url));
  const run = (args) => new Promise((resolve) => {
    const child = spawn(process.execPath, [tool, ...args], { stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: process.env.PATH }, umask: 0o077 });
    let stdout = '', stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
  try {
    const machineIdFile = path.join(directory, 'machine-id');
    const saltFile = path.join(directory, 'salt');
    const output = path.join(directory, 'partition.json');
    await writeFile(machineIdFile, fixtureMachineId);
    await writeFile(saltFile, `${fixtureSalt}\n`);
    const ok = await run([saltFile, output, machineIdFile]);
    assert.equal(ok.code, 0, ok.stderr);
    assert.equal(ok.stdout, `${output}\n`, 'prints the file path only');
    assert.equal(ok.stderr, '');
    assert.deepEqual(JSON.parse(await readFile(output, 'utf8')), { partition_id: expected, salt: fixtureSalt });
    assert.equal((await stat(output)).mode & 0o777, 0o644);

    const result = evaluateAccessKeyStartup({
      env: { RELAY_AUTH_MODE: 'access-key', RELAY_ACCESS_KEY_FILE: '/k', RELAY_TEST_PARTITION_FILE: output },
      keyFile: { path: '/k', mode: 0o600, isFile: true, content: RECORD },
      partitionFile: { path: output, uid: 0, mode: 0o644, isFile: true, content: await readFile(output, 'utf8') },
      machineId: fixtureMachineId,
    });
    assert.deepEqual(result.reasons, []);

    const plainSalt = await run([fixtureSalt, path.join(directory, 'other.json'), machineIdFile]);
    assert.notEqual(plainSalt.code, 0, 'a salt value instead of a file path is rejected');
    assert.equal(plainSalt.stdout, '');
    assert.equal(plainSalt.stderr.includes(fixtureSalt), false);
    assert.equal((await run([saltFile])).code, 2);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
