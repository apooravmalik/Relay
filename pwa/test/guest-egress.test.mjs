import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  DEFAULT_ALLOWLIST_FILE,
  LOG_MAX_BYTES,
  createCoreProxy,
  createCoreProxyForTests,
  createJsonLineLogger,
  deniedRangeFor,
  loadAllowlist,
  matchAllowlist,
  parseAllowlist,
  parseIPv6,
} from '../../deploy/guest-egress/core-proxy.mjs';
import { createFrontRelayForTests, parseFrontListen } from '../../deploy/guest-egress/front-relay.mjs';

const EGRESS_DIR = fileURLToPath(new URL('../../deploy/guest-egress/', import.meta.url));
const PUBLIC_IP = '93.184.216.34';

async function tempDir() {
  return mkdtemp(path.join(tmpdir(), 'relay-egress-'));
}

async function readLog(file) {
  if (!existsSync(file)) return [];
  return (await readFile(file, 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

async function waitFor(predicate, ms = 3000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('timed out waiting for condition');
}

async function startCore({ resolve, dial, limits, allowlist } = {}) {
  const directory = await tempDir();
  const socketPath = path.join(directory, 'core.sock');
  const logFile = path.join(directory, 'proxy.jsonl');
  const calls = { resolve: [], dial: [] };
  const proxy = createCoreProxyForTests(
    { allowlist: allowlist || loadAllowlist(), logger: createJsonLineLogger({ file: logFile }), limits },
    {
      resolve: async (host) => { calls.resolve.push(host); return resolve ? resolve(host) : [{ address: PUBLIC_IP, family: 4 }]; },
      dial: (ip, port) => { calls.dial.push({ ip, port }); return dial ? dial(ip, port) : new net.Socket().destroy(new Error('no dial in test')); },
    },
  );
  await proxy.listen(socketPath);
  const cleanup = async () => { await proxy.close(); await rm(directory, { recursive: true, force: true }); };
  return { proxy, socketPath, logFile, calls, cleanup };
}

// Sends a raw request and returns everything received until the server closes.
function exchange(socketPath, request) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ path: socketPath });
    const chunks = [];
    socket.on('data', (chunk) => chunks.push(chunk));
    socket.on('error', reject);
    socket.on('close', () => resolve(Buffer.concat(chunks).toString('latin1')));
    socket.write(request);
  });
}

// ---------------------------------------------------------------------------
// CIDR matching

test('denied ranges: every listed IPv4 range, inside and at both edges', () => {
  const cases = {
    '0.0.0.0/8': ['0.0.0.0', '0.255.255.255'],
    '127.0.0.0/8': ['127.0.0.1', '127.255.255.255'],
    '10.0.0.0/8': ['10.0.0.0', '10.255.255.255'],
    '172.16.0.0/12': ['172.16.0.0', '172.31.255.255'],
    '192.168.0.0/16': ['192.168.0.0', '192.168.255.255', '192.168.253.1'],
    '100.64.0.0/10': ['100.64.0.0', '100.127.255.255', '100.100.100.100'],
    '169.254.0.0/16': ['169.254.0.0', '169.254.169.254', '169.254.255.255'],
    '224.0.0.0/4': ['224.0.0.0', '239.255.255.255'],
    '240.0.0.0/4': ['240.0.0.0', '255.255.255.255'],
  };
  for (const [range, addresses] of Object.entries(cases)) {
    for (const address of addresses) assert.notEqual(deniedRangeFor(address), null, `${address} should be denied (${range})`);
  }
  const neighbours = ['1.0.0.0', '126.255.255.255', '128.0.0.0', '9.255.255.255', '11.0.0.0', '172.15.255.255', '172.32.0.0', '192.167.255.255', '192.169.0.0', '100.63.255.255', '100.128.0.0', '169.253.255.255', '169.255.0.0', '223.255.255.255', '8.8.8.8', '1.1.1.1', PUBLIC_IP];
  for (const address of neighbours) assert.equal(deniedRangeFor(address), null, `${address} should be allowed`);
});

test('denied ranges: every listed IPv6 range', () => {
  const denied = {
    '::1': 'loopback',
    '::': 'unspecified',
    'fc00::1': 'unique-local',
    'fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff': 'unique-local',
    'fe80::1': 'link-local',
    'fe80::1%eth0': 'link-local',
    'febf:ffff::1': 'link-local',
    'ff00::1': 'multicast',
    'ff02::1': 'multicast',
    'ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff': 'multicast',
  };
  for (const [address, name] of Object.entries(denied)) assert.equal(deniedRangeFor(address), name, address);
  // Tailnet range sits inside fc00::/7; it must be denied either way.
  for (const address of ['fd7a:115c:a1e0::1', 'fd7a:115c:a1e0:ffff:ffff:ffff:ffff:ffff']) assert.notEqual(deniedRangeFor(address), null, address);
  for (const address of ['2606:4700:4700::1111', '2001:4860:4860::8888', '2a00:1450:4001:80b::200e']) assert.equal(deniedRangeFor(address), null, address);
  assert.equal(deniedRangeFor('fec0::1'), 'site-local');
  assert.equal(deniedRangeFor('fbff::1'), 'non-global-ipv6');
});

test('denied ranges: IPv4-mapped IPv6 and other embedded IPv4 forms', () => {
  const mapped = ['0.1.2.3', '127.0.0.1', '10.1.2.3', '172.16.5.4', '172.31.255.255', '192.168.1.1', '100.64.0.1', '169.254.169.254', '224.0.0.1', '240.0.0.1', '255.255.255.255'];
  for (const v4 of mapped) {
    assert.match(deniedRangeFor(`::ffff:${v4}`) || '', /ipv4-mapped/, `::ffff:${v4}`);
    assert.match(deniedRangeFor(`64:ff9b::${v4}`) || '', /nat64/, `64:ff9b::${v4}`);
  }
  assert.match(deniedRangeFor('::ffff:7f00:1'), /loopback \(ipv4-mapped\)/);
  assert.match(deniedRangeFor('::FFFF:A9FE:A9FE'), /link-local-metadata \(ipv4-mapped\)/);
  assert.match(deniedRangeFor('2002:7f00:1::1'), /loopback \(6to4\)/);
  assert.match(deniedRangeFor('2002:a9fe:a9fe::'), /6to4/);
  assert.equal(deniedRangeFor('::127.0.0.1'), 'ipv4-compatible');
  // A mapped public address is not a reason to connect via IPv6 either.
  assert.notEqual(deniedRangeFor('::ffff:8.8.8.8'), null);
});

test('address parsing rejects malformed input (denied as unparseable)', () => {
  for (const bad of ['', 'localhost', '256.0.0.1', '010.0.0.1', '1.2.3', '1::2::3', 'gggg::1', '::ffff:999.0.0.1', '1:2:3:4:5:6:7:8:9']) {
    assert.equal(deniedRangeFor(bad), 'unparseable', bad);
  }
  assert.equal(parseIPv6('::ffff:127.0.0.1'), parseIPv6('::ffff:7f00:1'));
  assert.equal(parseIPv6('1:2:3:4:5:6:7:8'), 0x00010002000300040005000600070008n);
});

// ---------------------------------------------------------------------------
// Allowlist

test('default allowlist contains exactly the reviewed entries', () => {
  const list = loadAllowlist(DEFAULT_ALLOWLIST_FILE);
  assert.deepEqual([...list.exact.entries()], [
    ['auth.openai.com', 'codex'],
    ['chatgpt.com', 'codex'],
    ['api.openai.com', 'codex'],
    ['api.anthropic.com', 'claude'],
    ['platform.claude.com', 'claude'],
    ['claude.ai', 'claude'],
    ['controlplane.tailscale.com', 'tailscale'],
    ['login.tailscale.com', 'tailscale'],
    ['acme-v02.api.letsencrypt.org', 'tailscale'],
  ]);
  assert.deepEqual(list.patterns.map((pattern) => pattern.source), ['^derp[0-9a-z-]*\\.tailscale\\.com$']);
});

test('allowlist exact match and anchored regex', () => {
  const list = loadAllowlist();
  assert.equal(matchAllowlist(list, 'chatgpt.com'), 'codex');
  assert.equal(matchAllowlist(list, 'api.openai.com'), 'codex');
  assert.equal(matchAllowlist(list, 'derp1.tailscale.com'), 'tailscale');
  assert.equal(matchAllowlist(list, 'derp12-all.tailscale.com'), 'tailscale');
  for (const host of ['openai.com', 'www.chatgpt.com', 'evil-chatgpt.com', 'chatgpt.com.evil.net', 'xderp1.tailscale.com', 'derp1.tailscale.com.evil.net', 'derp1.tailscale.company', 'tailscale.com', 'CHATGPT.COM', 'chatgpt.com.', '1.2.3.4']) {
    assert.equal(matchAllowlist(list, host), null, host);
  }
  assert.throws(() => parseAllowlist('re:derp.*\\.tailscale\\.com'), /anchored/);
  assert.throws(() => parseAllowlist('Example.com'), /lowercase hostname/);
  assert.throws(() => parseAllowlist('*.example.com'), /lowercase hostname/);
  assert.equal(matchAllowlist(parseAllowlist('example.com'), 'example.com'), 'default');
});

test('claude provider hosts are exact matches; browser-only, updater and package hosts stay denied', () => {
  const list = loadAllowlist();
  for (const host of ['api.anthropic.com', 'platform.claude.com', 'claude.ai']) assert.equal(matchAllowlist(list, host), 'claude', host);
  // Sign-in pages run in the tester's own browser, not in the guest; updates come from image rebuilds; package
  // registries and code hosts would be a general download/exfiltration channel.
  for (const host of ['anthropic.com', 'www.anthropic.com', 'evil.claude.ai', 'claude.ai.evil.net', 'api.anthropic.com.evil.net', 'claude.com', 'sso.claude.com',
    'downloads.claude.ai', 'mcp-proxy.anthropic.com', 'statsig.anthropic.com', 'registry.npmjs.org', 'github.com', 'storage.googleapis.com', 'hcaptcha.com']) {
    assert.equal(matchAllowlist(list, host), null, host);
  }
});

// ---------------------------------------------------------------------------
// Core proxy decisions

test('non-allowlisted host is denied with 403, logged, and never resolved', async () => {
  const core = await startCore();
  try {
    const response = await exchange(core.socketPath, 'CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\nProxy-Authorization: secret-token\r\n\r\n');
    assert.match(response, /^HTTP\/1\.1 403 /);
    const [entry] = await waitFor(() => readLog(core.logFile).then((lines) => lines.length && lines));
    assert.equal(entry.decision, 'deny');
    assert.equal(entry.reason, 'NOT_ALLOWLISTED');
    assert.equal(entry.host, 'example.com');
    assert.equal(entry.port, 443);
    assert.deepEqual(Object.keys(entry).sort(), ['bytes_down', 'bytes_up', 'conn', 'decision', 'group', 'host', 'ips', 'ms', 'port', 'reason', 'ts']);
    assert.deepEqual(core.calls.resolve, []);
    assert.doesNotMatch(await readFile(core.logFile, 'utf8'), /secret-token|Proxy-Authorization/);
    // Never auto-added.
    assert.equal(matchAllowlist(loadAllowlist(), 'example.com'), null);
  } finally {
    await core.cleanup();
  }
});

test('allowlisted host resolving to loopback is denied as PRIVATE_ADDRESS', async () => {
  for (const answers of [[{ address: '127.0.0.1', family: 4 }], [{ address: PUBLIC_IP, family: 4 }, { address: '::ffff:10.0.0.5', family: 6 }]]) {
    const core = await startCore({ resolve: () => answers });
    try {
      const response = await exchange(core.socketPath, 'CONNECT chatgpt.com:443 HTTP/1.1\r\n\r\n');
      assert.match(response, /^HTTP\/1\.1 403 /);
      const [entry] = await waitFor(() => readLog(core.logFile).then((lines) => lines.length && lines));
      assert.equal(entry.reason, 'PRIVATE_ADDRESS');
      assert.equal(entry.decision, 'deny');
      assert.equal(entry.group, 'codex');
      assert.deepEqual(entry.ips, answers.map((answer) => answer.address));
      assert.deepEqual(core.calls.dial, []);
    } finally {
      await core.cleanup();
    }
  }
});

test('resolve failure is denied as RESOLVE_FAILED', async () => {
  const core = await startCore({ resolve: () => { throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' }); } });
  try {
    const response = await exchange(core.socketPath, 'CONNECT api.openai.com:443 HTTP/1.1\r\n\r\n');
    assert.match(response, /^HTTP\/1\.1 502 /);
    const [entry] = await waitFor(() => readLog(core.logFile).then((lines) => lines.length && lines));
    assert.equal(entry.reason, 'RESOLVE_FAILED');
  } finally {
    await core.cleanup();
  }
});

test('CONNECT to port 80 is denied as BAD_PORT', async () => {
  const core = await startCore();
  try {
    const response = await exchange(core.socketPath, 'CONNECT chatgpt.com:80 HTTP/1.1\r\n\r\n');
    assert.match(response, /^HTTP\/1\.1 403 /);
    const [entry] = await waitFor(() => readLog(core.logFile).then((lines) => lines.length && lines));
    assert.equal(entry.reason, 'BAD_PORT');
    assert.equal(entry.port, 80);
    assert.deepEqual(core.calls.resolve, []);
  } finally {
    await core.cleanup();
  }
});

test('non-CONNECT methods are denied with 405 and no path is logged', async () => {
  const core = await startCore();
  try {
    for (const request of ['GET http://chatgpt.com/secret-path?q=1 HTTP/1.1\r\nHost: chatgpt.com\r\n\r\n', 'POST / HTTP/1.1\r\nHost: chatgpt.com\r\n\r\n', 'connect chatgpt.com:443 HTTP/1.1\r\n\r\n']) {
      const response = await exchange(core.socketPath, request);
      assert.match(response, /^HTTP\/1\.1 405 /);
    }
    const lines = await waitFor(() => readLog(core.logFile).then((entries) => entries.length === 3 && entries));
    for (const entry of lines) {
      assert.equal(entry.reason, 'BAD_METHOD');
      assert.equal(entry.host, null);
    }
    assert.doesNotMatch(await readFile(core.logFile, 'utf8'), /secret-path|q=1/);
    const garbage = await exchange(core.socketPath, 'not a request\r\n\r\n');
    assert.match(garbage, /^HTTP\/1\.1 400 /);
  } finally {
    await core.cleanup();
  }
});

test('concurrency limit denies the extra connection as CONCURRENCY_LIMIT', async () => {
  const core = await startCore({ limits: { maxConnections: 1 } });
  const holder = net.connect({ path: core.socketPath });
  try {
    await new Promise((resolve) => holder.once('connect', resolve));
    await waitFor(() => core.proxy.activeConnections === 1);
    const response = await exchange(core.socketPath, 'CONNECT chatgpt.com:443 HTTP/1.1\r\n\r\n');
    assert.match(response, /^HTTP\/1\.1 503 /);
    const entry = await waitFor(() => readLog(core.logFile).then((lines) => lines.find((line) => line.reason === 'CONCURRENCY_LIMIT')));
    assert.equal(entry.decision, 'deny');
  } finally {
    holder.destroy();
    await core.cleanup();
  }
});

test('core proxy refuses TCP listen and production factory refuses hooks', async () => {
  const proxy = createCoreProxy({ allowlist: loadAllowlist(), logger: { write() {} } });
  for (const target of [3128, '3128', '127.0.0.1:3128', 'relative/core.sock']) {
    await assert.rejects(() => proxy.listen(target), /unix socket/);
  }
  assert.equal(proxy.server.listening, false);
  assert.throws(() => createCoreProxy({ allowlist: loadAllowlist(), logger: { write() {} }, resolve: () => [] }), /test hooks/);
  const saved = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  try {
    assert.throws(() => createCoreProxyForTests({ allowlist: loadAllowlist(), logger: { write() {} } }), /only available under node --test/);
    assert.throws(() => createFrontRelayForTests({ socketPath: '/tmp/x.sock' }), /only available under node --test/);
  } finally {
    process.env.NODE_TEST_CONTEXT = saved;
  }
});

// ---------------------------------------------------------------------------
// End to end (test hooks: injected resolver returns a public IP, injected
// dialer maps that vetted IP:443 to a local echo server).

async function startEcho() {
  const server = net.createServer((socket) => { socket.on('error', () => {}); socket.pipe(socket); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server;
}

function tunnelThrough(connectOptions, payload) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(connectOptions);
    let received = Buffer.alloc(0);
    let established = false;
    socket.on('error', reject);
    socket.write(`CONNECT chatgpt.com:443 HTTP/1.1\r\nHost: chatgpt.com:443\r\n\r\n${payload.slice(0, 5)}`);
    socket.on('data', (chunk) => {
      received = Buffer.concat([received, chunk]);
      if (!established) {
        const end = received.indexOf('\r\n\r\n');
        if (end === -1) return;
        const status = received.subarray(0, end).toString('latin1');
        if (!/^HTTP\/1\.1 200 /.test(status)) { socket.destroy(); reject(new Error(status)); return; }
        established = true;
        received = received.subarray(end + 4);
        socket.write(payload.slice(5));
      }
      if (received.length >= payload.length) { socket.end(); resolve({ status: 200, body: received.toString() }); }
    });
  });
}

test('end to end: allowed host tunnels to the vetted IP, never the hostname', async () => {
  const echo = await startEcho();
  const core = await startCore({ dial: (ip, port) => net.connect({ host: '127.0.0.1', port: echo.address().port, allowHalfOpen: true }) });
  try {
    const payload = 'hello-through-the-tunnel';
    const result = await tunnelThrough({ path: core.socketPath }, payload);
    assert.equal(result.body, payload);
    assert.deepEqual(core.calls.resolve, ['chatgpt.com']);
    assert.deepEqual(core.calls.dial, [{ ip: PUBLIC_IP, port: 443 }]);
    const entry = await waitFor(() => readLog(core.logFile).then((lines) => lines[0]));
    assert.equal(entry.decision, 'allow');
    assert.equal(entry.reason, 'CLOSED');
    assert.equal(entry.group, 'codex');
    assert.deepEqual(entry.ips, [PUBLIC_IP]);
    assert.equal(entry.bytes_up, payload.length);
    assert.equal(entry.bytes_down, payload.length);
    assert.equal(typeof entry.ms, 'number');
  } finally {
    await core.cleanup();
    await new Promise((resolve) => echo.close(resolve));
  }
});

test('end to end through the front relay; idle tunnels are closed', async () => {
  const echo = await startEcho();
  const core = await startCore({ limits: { idleMs: 200 }, dial: () => net.connect({ host: '127.0.0.1', port: echo.address().port, allowHalfOpen: true }) });
  const front = createFrontRelayForTests({ socketPath: core.socketPath });
  try {
    const { port } = await front.listen();
    const result = await tunnelThrough({ host: '127.0.0.1', port }, 'via-front-relay');
    assert.equal(result.body, 'via-front-relay');
    await waitFor(() => readLog(core.logFile).then((lines) => lines.length === 1));

    // Idle: establish and then send nothing.
    const idle = net.connect({ host: '127.0.0.1', port });
    idle.on('error', () => {});
    idle.write('CONNECT chatgpt.com:443 HTTP/1.1\r\n\r\n');
    const entry = await waitFor(() => readLog(core.logFile).then((lines) => lines.find((line) => line.reason === 'IDLE_TIMEOUT')));
    assert.equal(entry.decision, 'allow');
    idle.destroy();
  } finally {
    await front.close();
    await core.cleanup();
    await new Promise((resolve) => echo.close(resolve));
  }
});

// ---------------------------------------------------------------------------
// Front relay listen address

test('front relay accepts only /30 host addresses inside 192.168.253.0/24', () => {
  assert.deepEqual(parseFrontListen('192.168.253.1:3128'), { host: '192.168.253.1', port: 3128 });
  assert.deepEqual(parseFrontListen('192.168.253.2:8080'), { host: '192.168.253.2', port: 8080 });
  assert.deepEqual(parseFrontListen(), { host: '192.168.253.1', port: 3128 });
  assert.deepEqual(parseFrontListen('192.168.253.5:3128'), { host: '192.168.253.5', port: 3128 });
  assert.deepEqual(parseFrontListen('192.168.253.6:3128'), { host: '192.168.253.6', port: 3128 });
  for (const bad of ['192.168.253.0:3128', '192.168.253.3:3128', '192.168.253.4:3128', '192.168.253.7:3128', '192.168.254.1:3128', '192.168.252.1:3128', '127.0.0.1:3128', '0.0.0.0:3128', '8.8.8.8:3128', '10.0.0.1:3128', '[::1]:3128', 'localhost:3128', '192.168.253.1', '192.168.253.1:0', '192.168.253.1:70000', ':3128']) {
    assert.throws(() => parseFrontListen(bad), (error) => error.code === 'FRONT_LISTEN_REFUSED', bad);
  }
});

test('front relay CLI refuses to start on a non-/30 address', async () => {
  for (const listen of ['127.0.0.1:3128', '0.0.0.0:3128']) {
    const child = spawn(process.execPath, [path.join(EGRESS_DIR, 'front-relay.mjs')], { env: { ...process.env, FRONT_LISTEN: listen, PROXY_SOCKET: '/nonexistent/core.sock' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const code = await new Promise((resolve) => child.on('close', resolve));
    assert.equal(code, 2, listen);
    assert.match(stderr, /FRONT_LISTEN_REFUSED/);
  }
});

// ---------------------------------------------------------------------------
// Log rotation

test('log rotates to .1 at the cap and the live file stays under it', async () => {
  assert.equal(LOG_MAX_BYTES, 20 * 1024 * 1024);
  const directory = await tempDir();
  try {
    const file = path.join(directory, 'proxy.jsonl');
    const logger = createJsonLineLogger({ file, maxBytes: 300 });
    const record = { ts: '2026-01-01T00:00:00.000Z', conn: 'x', host: 'chatgpt.com', decision: 'deny', reason: 'NOT_ALLOWLISTED' };
    const lineBytes = Buffer.byteLength(`${JSON.stringify(record)}\n`);
    const perFile = Math.floor(300 / lineBytes);
    for (let index = 0; index < perFile; index += 1) logger.write(record);
    assert.equal(existsSync(`${file}.1`), false);
    assert.equal((await stat(file)).size, perFile * lineBytes);
    logger.write({ ...record, conn: 'rotated' });
    assert.equal(existsSync(`${file}.1`), true);
    assert.equal((await stat(`${file}.1`)).size, perFile * lineBytes);
    assert.deepEqual((await readLog(file)).map((line) => line.conn), ['rotated']);
    for (let index = 0; index < perFile * 3; index += 1) logger.write(record);
    assert.ok((await stat(file)).size <= 300);
    assert.ok((await stat(`${file}.1`)).size <= 300);
    assert.equal(existsSync(`${file}.2`), false);
    // A new logger picks up the existing size and still respects the cap.
    const reopened = createJsonLineLogger({ file, maxBytes: 300 });
    for (let index = 0; index < perFile; index += 1) reopened.write(record);
    assert.ok((await stat(file)).size <= 300);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
