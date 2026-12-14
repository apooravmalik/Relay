import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import test from 'node:test';
import { createPreviewManager } from '../lib/previews.mjs';
import { previewFixture, serveConfigFixture } from './fixtures/preview-fixtures.mjs';
import { deferred } from './fixtures/session-fixtures.mjs';

const published = (calls) => calls.some(([, args]) => args.includes('--bg'));

test('connection errors and 503 responses reset consecutive successes', async () => {
  const responses = [null, 200, 503, 200, 200];
  let requests = 0, cancelledBodies = 0;
  const { manager, calls } = previewFixture({ httpFetch: async () => {
    const status = responses[requests++];
    if (status === null) throw new Error('ECONNREFUSED');
    assert.equal(published(calls), false);
    return { status, body: { cancel: async () => { cancelledBodies++; } } };
  } });
  await manager.open(3000);
  assert.equal(requests, 5); assert.equal(cancelledBodies, 4);
});

test('HTTP readiness times out without publishing', async () => {
  const { manager, calls } = previewFixture({ startupTimeoutMs: 3000, httpFetch: async () => ({ status: 503 }) });
  await assert.rejects(manager.open(3000), /within 3000ms/);
  assert.equal(published(calls), false);
});

test('port inspection errors fail closed', async () => {
  const { manager } = previewFixture({ run: async () => { throw new Error('ss failed'); } });
  await assert.rejects(manager.open(3000), /ss failed/);
});

test('an unrelated listener is never published', async () => {
  const { manager, calls } = previewFixture();
  await assert.rejects(manager.open(3000, { checkOwnership: async () => false }), /not owned/);
  assert.equal(published(calls), false);
});

test('a listener becoming public after HTTP readiness is rejected', async () => {
  let requests = 0;
  const { manager } = previewFixture({
    httpFetch: async () => { requests++; return { status: 200 }; },
    run: async () => ({ stdout: `LISTEN 0 511 ${requests >= 2 ? '0.0.0.0' : '127.0.0.1'}:3000 *:*\n` }),
  });
  await assert.rejects(manager.open(3000), /not private/);
});

test('stop during the second HTTP request cannot turn back into ready', async () => {
  const second = deferred(), release = deferred();
  let requests = 0;
  const { manager, calls } = previewFixture({ httpFetch: async () => {
    if (++requests === 2) { second.resolve(); await release.promise; }
    return { status: 200 };
  } });
  const work = manager.open(3000);
  const rejected = assert.rejects(work, /cancelled/);
  await second.promise;
  const stopping = manager.stop(3000);
  release.resolve();
  await rejected; await stopping; await manager.stop(3000);
  assert.equal(published(calls), false);
});

test('stop interrupts the initial delay', async () => {
  const waiting = deferred();
  const { manager, calls } = previewFixture({ wait: async (_, __, { signal }) => {
    waiting.resolve();
    await new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  } });
  const rejected = assert.rejects(manager.open(3000), /cancelled/);
  await waiting.promise; await manager.stop(3000); await rejected;
  assert.equal(published(calls), false);
});

test('cancellation during Serve waits for rollback before Stop completes', async () => {
  const publishing = deferred(), release = deferred(), calls = [];
  const { manager } = previewFixture({ run: async (file, args) => {
    calls.push(args);
    if (file === 'ss') return { stdout: 'LISTEN 0 511 127.0.0.1:3000 *:*\n' };
    if (args[0] === 'status') return { stdout: JSON.stringify({ Self: { DNSName: 'relay.example.ts.net.' } }) };
    if (args.includes('--bg')) { publishing.resolve(); await release.promise; }
    return { stdout: '' };
  } });
  const rejected = assert.rejects(manager.open(3000), /cancelled/);
  await publishing.promise;
  const stopping = manager.stop(3000); release.resolve();
  await stopping; await rejected;
  assert.equal(calls.at(-1).at(-1), 'off');
});

test('a publication command failure is rolled back', async () => {
  const calls = [];
  const { manager } = previewFixture({ run: async (file, args) => {
    calls.push(args);
    if (file === 'ss') return { stdout: 'LISTEN 0 511 127.0.0.1:3000 *:*\n' };
    if (args[0] === 'status') return { stdout: JSON.stringify({ Self: { DNSName: 'relay.example.ts.net.' } }) };
    if (args.includes('--bg')) throw new Error('Serve failed');
    return { stdout: '' };
  } });
  await assert.rejects(manager.open(3000), /publication command failed/);
  assert.equal(calls.at(-1).at(-1), 'off');
});

test('real loopback HTTP server becomes ready only after compilation succeeds', async () => {
  let requests = 0;
  const server = createServer((request, response) => { response.writeHead(++requests < 3 ? 503 : 200); response.end('fixture'); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port, calls = [];
  const run = promisify(execFile);
  const fixtureRun = async (file, args, options) => {
    if (file === 'ss') return run(file, args, options);
    calls.push(args);
    return { stdout: JSON.stringify({ Self: { DNSName: 'fixture.example.ts.net.' } }) };
  };
  const manager = createPreviewManager({ initialDelayMs: 0, pollIntervalMs: 10, startupTimeoutMs: 5000,
    run: fixtureRun, serveConfig: serveConfigFixture(fixtureRun),
  });
  try {
    await manager.open(port);
    assert.equal(requests, 4);
    assert.ok(calls.some((args) => args.includes(`http://127.0.0.1:${port}`)));
    await manager.stop(port);
  } finally { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
});
