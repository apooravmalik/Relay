import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createPreviewManager, createWorkspacePreviewResolver } from '../lib/previews.mjs';

const url = 'https://relay.example.ts.net:3051/';
const ownedConfig = () => ({ TCP: { 3051: { HTTPS: true }, 443: { HTTPS: true } }, Web: {
  'relay.example.ts.net:3051': { Handlers: { '/': { Proxy: 'http://127.0.0.1:3051' } } },
  'relay.example.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:4388' } } },
} });
function fixture({ config = ownedConfig(), read, write } = {}) {
  let current = structuredClone(config), writes = 0, reads = 0;
  const manager = createPreviewManager({ serveConfig: {
    read: async () => { reads++; return read ? read(reads, current) : { stdout: JSON.stringify(current), etag: 'revision-1' }; },
    write: async (next, etag) => { writes++; assert.equal(etag, 'revision-1'); if (write) await write(next, (value) => { current = value; }); else current = next; },
  } });
  return { manager, config: () => current, writes: () => writes, reads: () => reads };
}

test('already absent cleanup verifies status and never invokes a mutation', async () => {
  const value = fixture({ config: {} });
  assert.deepEqual(await value.manager.stop(3051, { url }), { port: 3051, status: 'stopped' });
  await value.manager.stop(3051, { url });
  assert.equal(value.reads(), 2); assert.equal(value.writes(), 0);
});

test('owned cleanup preserves unrelated routes and verifies absence after conditional removal', async () => {
  const value = fixture();
  await value.manager.stop(3051, { url });
  assert.equal(value.writes(), 1); assert.equal(value.reads(), 2);
  assert.deepEqual(value.config(), { TCP: { 443: { HTTPS: true } }, Web: { 'relay.example.ts.net:443': ownedConfig().Web['relay.example.ts.net:443'] } });
});

for (const code of [1, 'EACCES', 'ETIMEDOUT']) test(`failed removal (${code}) succeeds only after verified absence`, async () => {
  const value = fixture({ write: async (next, replace) => { replace(next); throw Object.assign(new Error('private stderr'), { code }); } });
  await value.manager.stop(3051, { url });
  assert.equal(value.writes(), 1);
});

for (const code of [2, 'EACCES', 'ETIMEDOUT']) test(`failed removal (${code}) retains a publication that is still present`, async () => {
  const value = fixture({ write: async () => { throw Object.assign(new Error('private stderr token=secret'), { code }); } });
  await assert.rejects(value.manager.stop(3051, { url }), (error) => /publication remains/.test(error.message) && !/private|secret/.test(error.message));
  assert.ok(value.config().TCP[3051]);
});

test('publication replacement races fail the ETag mutation and preserve the replacement', async () => {
  const replacement = ownedConfig(); replacement.Web['relay.example.ts.net:3051'].Handlers['/'].Proxy = 'http://127.0.0.1:9999';
  const value = fixture({ write: async (next, replace) => { replace(replacement); throw Object.assign(new Error('changed'), { code: 'PREVIEW_CONFIG_CHANGED' }); } });
  await assert.rejects(value.manager.stop(3051, { url }), /configuration changed concurrently.*absence could not be verified/);
  assert.deepEqual(value.config(), replacement);
});

test('a concurrent unrelated configuration edit is not overwritten or retried blindly', async () => {
  const value = fixture({ write: async () => { throw Object.assign(new Error('changed'), { code: 'PREVIEW_CONFIG_CHANGED' }); } });
  await assert.rejects(value.manager.stop(3051, { url }), /configuration changed concurrently.*publication remains/);
  assert.equal(value.writes(), 1);
});

for (const mutate of [
  (config) => { config.Web['relay.example.ts.net:3051'].Handlers['/'].Proxy = 'http://127.0.0.1:3000'; },
  (config) => { config.Web['relay.example.ts.net:3051'].Handlers['/admin'] = { Text: 'owned by someone else' }; },
  (config) => { config.TCP[3051] = { TCPForward: 'localhost:3051' }; },
  (config) => { config.AllowFunnel = { 'relay.example.ts.net:3051': true }; },
]) test('conflicting publication identity is never removed', async () => {
  const config = ownedConfig(); mutate(config); const value = fixture({ config });
  await assert.rejects(value.manager.stop(3051, { url }), /ownership changed/);
  assert.equal(value.writes(), 0);
});

test('a remembered database port without a URL cannot authorize removal', async () => {
  const value = fixture();
  await assert.rejects(value.manager.stop(3051), /ownership changed/);
  assert.equal(value.writes(), 0);
});

test('an orphaned Funnel authorization prevents creating a new private publication', async () => {
  const value = fixture({ config: { AllowFunnel: { 'relay.example.ts.net:3051': true } } });
  await assert.rejects(value.manager.stop(3051, { url }), /ownership changed/);
  assert.equal(value.writes(), 0);
});

for (const stdout of ['not JSON', 'null', '[]', '{"TCP":[]}', '{"TCP":{"3051":null}}', '{"newUnknownConfiguration":{}}']) test(`malformed status (${stdout}) cannot prove absence`, async () => {
  const value = fixture({ read: async () => ({ stdout, etag: 'revision-1' }) });
  await assert.rejects(value.manager.stop(3051, { url }), /malformed|unsupported/);
  assert.equal(value.writes(), 0);
});

for (const code of ['EACCES', 'ETIMEDOUT']) test(`status ${code} cannot prove absence`, async () => {
  const value = fixture({ read: async () => { throw Object.assign(new Error('private failure'), { code }); } });
  await assert.rejects(value.manager.stop(3051, { url }), /status could not be verified/);
  assert.equal(value.writes(), 0);
});

test('successful mutation with unavailable verification remains a cleanup failure', async () => {
  const value = fixture({ read: async (count, current) => { if (count > 1) throw new Error('status failed'); return { stdout: JSON.stringify(current), etag: 'revision-1' }; } });
  await assert.rejects(value.manager.stop(3051, { url }), /status could not be verified/);
});

function savedFixture(overrides = {}) {
  const calls = [];
  const resolve = createWorkspacePreviewResolver({
    readConfig: async () => JSON.stringify({ workspace: { port: 3051, sourcePorts: [3000], path: '/dashboard' } }),
    run: async (file, args) => {
      calls.push([file, args]);
      if (file === 'ss') return { stdout: 'LISTEN 0 511 127.0.0.1:3051 *:* users:(("node",pid=123,fd=20))\n' };
      if (args[0] === 'status') return { stdout: JSON.stringify({ Self: { DNSName: 'relay.example.ts.net.' } }) };
      return { stdout: JSON.stringify(ownedConfig()) };
    },
    httpFetch: async (target, options) => { calls.push(['fetch', target]); assert.equal(options.redirect, 'manual'); return { status: 200 }; },
    readListenerIdentity: async (pid) => ({ pid, bootId: 'boot-1', startTicks: '100', cwd: '/workspaces/workspace' }),
    canonicalPath: async (value) => value,
    ...overrides,
  });
  return { resolver: (workspace, port) => resolve(typeof workspace === 'string' ? { id: workspace, path: `/workspaces/${workspace}` } : workspace, port), calls };
}

test('saved preview aliases resolve through the administrator mapping with private readiness checks', async () => {
  const { resolver, calls } = savedFixture();
  assert.deepEqual(await resolver('workspace', 3000), { port: 3051, url: `${url}dashboard`, saved: true });
  assert.ok(calls.some(([command]) => command === 'ss'));
  assert.ok(calls.some(([command]) => command === 'fetch'));
  assert.equal(await resolver('workspace', 9000), null);
  assert.equal(await resolver('another-workspace', 3051), null);
  assert.ok(calls.every(([file, args]) => file !== 'tailscale' || !args.includes('off')));
});

test('saved preview mappings do not probe arbitrary internal targets', async () => {
  let probes = 0;
  const config = ownedConfig(); config.Web['relay.example.ts.net:3051'].Handlers['/'].Proxy = 'http://169.254.169.254:3051';
  const { resolver } = savedFixture({
    run: async (file, args) => ({ stdout: JSON.stringify(args[0] === 'status' ? { Self: { DNSName: 'relay.example.ts.net.' } } : config) }),
    httpFetch: async () => { probes++; },
  });
  await assert.rejects(resolver('workspace', 3000), /authorized loopback/); assert.equal(probes, 0);
});

test('saved preview readiness failure is actionable and retryable', async () => {
  const { resolver } = savedFixture({ httpFetch: async () => ({ status: 503 }) });
  await assert.rejects(resolver('workspace', 3000), (error) => error.status === 503 && /starting/.test(error.message));
});

test('saved preview ownership conflicts fail before listener or network probing', async () => {
  const { resolver, calls } = savedFixture({ readConfig: async () => JSON.stringify({ workspace: { port: 3051 }, other: { port: 3051 } }) });
  await assert.rejects(resolver('workspace', 3051), (error) => error.status === 403);
  assert.equal(calls.length, 0);
});

test('saved preview source-port overlap cannot authorize another workspace target', async () => {
  const { resolver, calls } = savedFixture({ readConfig: async () => JSON.stringify({ workspace: { port: 3051, sourcePorts: [3000] }, other: { port: 3052, sourcePorts: [3000] } }) });
  await assert.rejects(resolver('workspace', 3000), (error) => error.status === 403);
  assert.equal(calls.length, 0);
});

test('saved preview publication changes during HTTP readiness remain retryable failures', async () => {
  const config = ownedConfig(); let statusReads = 0;
  const { resolver } = savedFixture({ run: async (file, args) => {
    if (file === 'ss') return { stdout: 'LISTEN 0 511 127.0.0.1:3051 *:* users:(("node",pid=123,fd=20))\n' };
    if (args[0] === 'status') return { stdout: JSON.stringify({ Self: { DNSName: 'relay.example.ts.net.' } }) };
    if (++statusReads === 2) config.Web['relay.example.ts.net:3051'].Handlers['/'].Proxy = 'http://127.0.0.1:9999';
    return { stdout: JSON.stringify(config) };
  } });
  await assert.rejects(resolver('workspace', 3000), /changed while readiness/);
});

test('a port-only saved mapping cannot authorize a process from another workspace', async () => {
  let probes = 0;
  const { resolver } = savedFixture({
    readListenerIdentity: async (pid) => ({ pid, bootId: 'boot-1', startTicks: '100', cwd: '/workspaces/other' }),
    httpFetch: async () => { probes++; return { status: 200 }; },
  });
  await assert.rejects(resolver('workspace', 3000), (error) => error.status === 403 && /outside this workspace/.test(error.message));
  assert.equal(probes, 0);
});

test('saved preview refuses hidden listener PIDs rather than trusting a remembered port', async () => {
  const { resolver } = savedFixture({ run: async (file, args) => {
    if (file === 'ss') return { stdout: 'LISTEN 0 511 127.0.0.1:3051 *:*\n' };
    return { stdout: JSON.stringify(args[0] === 'status' ? { Self: { DNSName: 'relay.example.ts.net.' } } : ownedConfig()) };
  } });
  await assert.rejects(resolver('workspace', 3000), (error) => error.status === 403 && /ownership is unavailable/.test(error.message));
});

test('administrator-pinned external services require exact boot, PID and start identity', async () => {
  const listener = { bootId: 'boot-1', pid: 123, startTicks: '100' };
  const options = {
    readConfig: async () => JSON.stringify({ workspace: { port: 3051, listener } }),
    readListenerIdentity: async (pid) => ({ ...listener, pid, cwd: '/external/docker-service' }),
  };
  assert.equal((await savedFixture(options).resolver('workspace', 3051)).saved, true);
  for (const changed of [{ pid: 123, bootId: 'boot-1', startTicks: '101' }, { pid: 123, bootId: 'boot-2', startTicks: '100' }]) {
    const { resolver } = savedFixture({ ...options, readListenerIdentity: async () => ({ ...changed, cwd: '/external/docker-service' }) });
    await assert.rejects(resolver('workspace', 3051), (error) => error.status === 403 && /identity expired|PID was reused/.test(error.message));
  }
});

test('saved preview detects listener PID reuse during asynchronous readiness', async () => {
  let reads = 0;
  const { resolver } = savedFixture({ readListenerIdentity: async (pid) => ({ pid, bootId: 'boot-1', startTicks: String(++reads), cwd: '/workspaces/workspace' }) });
  await assert.rejects(resolver('workspace', 3000), (error) => error.status === 403 && /process changed during readiness/.test(error.message));
});

test('real saved listener ownership uses procfs identity and canonical workspace cwd', async () => {
  const server = createServer((request, response) => response.end('private fixture'));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const unrelated = await mkdtemp(path.join(tmpdir(), 'relay-other-workspace-'));
  const resolver = createWorkspacePreviewResolver({
    readConfig: async () => JSON.stringify({ workspace: { port } }),
    run: async (file, args, options) => {
      if (file === 'ss') return promisify(execFile)(file, args, options);
      return { stdout: JSON.stringify(args[0] === 'status' ? { Self: { DNSName: 'relay.example.ts.net.' } }
        : { TCP: { [port]: { HTTPS: true } }, Web: { [`relay.example.ts.net:${port}`]: { Handlers: { '/': { Proxy: `http://127.0.0.1:${port}` } } } } }) };
    },
  });
  try {
    assert.equal((await resolver({ id: 'workspace', path: process.cwd() }, port)).saved, true);
    await assert.rejects(resolver({ id: 'workspace', path: unrelated }, port), (error) => error.status === 403 && /outside this workspace/.test(error.message));
  } finally { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); await rm(unrelated, { recursive: true, force: true }); }
});
