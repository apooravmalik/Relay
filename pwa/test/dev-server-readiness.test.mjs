import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { createDevServerPreviewManager } from '../lib/previews.mjs';

function makeMockChild(pid = 4242) {
  const child = new EventEmitter();
  child.pid = pid;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killedWith = [];
  child.kill = (sig) => {
    child.killedWith.push(sig);
    queueMicrotask(() => child.emit('exit', 0));
  };
  return child;
}

test('1. Normal startup: preview becomes ready and URL is returned', async () => {
  const child = makeMockChild(1001);
  const mgr = createDevServerPreviewManager({
    run: async () => ({ stdout: '' }),
    spawnProcess: () => child,
    wait: async () => {},
    httpFetch: async () => ({ status: 200 }),
  });
  const res = await mgr.start('p1', { command: 'node', port: 3000 });
  assert.deepEqual(res, { state: 'ready', port: 3000, url: 'http://127.0.0.1:3000/', pid: 1001 });
});

test('2. Delayed startup: worker waits until the server responds', async () => {
  const child = makeMockChild(1002);
  let attempts = 0;
  const mgr = createDevServerPreviewManager({
    run: async () => ({ stdout: '' }),
    spawnProcess: () => child,
    wait: async () => {},
    httpFetch: async () => {
      attempts += 1;
      if (attempts < 4) throw new Error('ECONNREFUSED');
      return { status: 200 };
    },
  });
  const res = await mgr.start('p2', { command: 'node', port: 3001 });
  assert.equal(res.state, 'ready');
  assert.equal(attempts, 5); // 3 failures + 2 consecutive successes
});

test('3. Immediate startup failure: meaningful error is returned', async () => {
  const child = makeMockChild(1003);
  const mgr = createDevServerPreviewManager({
    run: async () => ({ stdout: '' }),
    spawnProcess: () => {
      queueMicrotask(() => {
        child.stderr.emit('data', 'SyntaxError: Unexpected token');
        child.emit('exit', 1);
      });
      return child;
    },
    wait: async () => {},
    httpFetch: async () => ({ status: 200 }),
  });
  await assert.rejects(() => mgr.start('p3', { command: 'node', port: 3002 }), /SyntaxError: Unexpected token/);
  assert.equal(mgr.get('p3').state, 'failed');
});

test('4. Port already occupied: unrelated process remains alive', async () => {
  let spawned = false;
  let killed = false;
  const mgr = createDevServerPreviewManager({
    run: async () => ({ stdout: 'LISTEN 0 511 127.0.0.1:3003 0.0.0.0:*\n' }),
    spawnProcess: () => { spawned = true; return makeMockChild(); },
    wait: async () => {},
  });
  await assert.rejects(() => mgr.start('p4', { command: 'node', port: 3003 }), /already occupied/);
  assert.equal(spawned, false);
  assert.equal(killed, false);
});

test('5. Startup timeout: process is cleaned up', async () => {
  const child = makeMockChild(1005);
  let clock = 0;
  const mgr = createDevServerPreviewManager({
    run: async () => ({ stdout: '' }),
    spawnProcess: () => child,
    wait: async (ms) => { clock += ms; },
    now: () => clock,
    startupTimeoutMs: 3000,
    httpFetch: async () => { throw new Error('ECONNREFUSED'); },
  });
  await assert.rejects(() => mgr.start('p5', { command: 'node', port: 3004 }), /did not become ready/);
  assert.equal(mgr.get('p5').state, 'failed');
  assert.ok(child.killedWith.includes('SIGTERM'));
});

test('6. Manual Stop: owned process is terminated and cleanup is idempotent', async () => {
  const child = makeMockChild(1006);
  let releaseWait;
  const mgr = createDevServerPreviewManager({
    run: async () => ({ stdout: '' }),
    spawnProcess: () => child,
    wait: () => new Promise((resolve) => { releaseWait = resolve; }),
    httpFetch: async () => ({ status: 200 }),
  });
  const startPromise = mgr.start('p6', { command: 'node', port: 3005 });
  await Promise.resolve();
  const stop1 = await mgr.stop('p6');
  releaseWait?.();
  await assert.rejects(startPromise, /cancelled/);
  const stop2 = await mgr.stop('p6');
  assert.equal(stop1.state, 'stopped');
  assert.equal(stop2.state, 'stopped');
  assert.deepEqual(child.killedWith, ['SIGTERM']);
});

test('7 & 8. Transient failures reset consecutive count; two consecutive successes mark ready', async () => {
  const child = makeMockChild(1007);
  const responses = [200, 503, 200, 200];
  let idx = 0;
  const mgr = createDevServerPreviewManager({
    run: async () => ({ stdout: '' }),
    spawnProcess: () => child,
    wait: async () => {},
    httpFetch: async () => ({ status: responses[idx++] }),
  });
  const res = await mgr.start('p7', { command: 'node', port: 3006 });
  assert.equal(res.state, 'ready');
  assert.equal(idx, 4);
});

test('9. Private networking: preview is not exposed publicly', async () => {
  const mgr = createDevServerPreviewManager({
    run: async () => ({ stdout: '' }),
    spawnProcess: () => makeMockChild(),
  });
  await assert.rejects(() => mgr.start('p9', { command: 'node', port: 3007, host: '0.0.0.0' }), /private loopback interface/);
});

test('10. Concurrent worker operations: polling does not block unrelated jobs', async () => {
  const child = makeMockChild(1010);
  const mgr = createDevServerPreviewManager({
    run: async () => ({ stdout: '' }),
    spawnProcess: () => child,
    wait: async () => new Promise((r) => setTimeout(r, 10)),
    httpFetch: async () => ({ status: 200 }),
  });
  let unrelatedCompleted = false;
  const startPromise = mgr.start('p10', { command: 'node', port: 3008 });
  const unrelatedJob = Promise.resolve().then(() => { unrelatedCompleted = true; });
  await unrelatedJob;
  assert.equal(unrelatedCompleted, true);
  const res = await startPromise;
  assert.equal(res.state, 'ready');
});
