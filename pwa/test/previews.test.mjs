import assert from 'node:assert/strict';
import test from 'node:test';
import { previewFixture } from './fixtures/preview-fixtures.mjs';

test('a preview waits for two HTTP responses before publishing privately', async () => {
  const { manager, calls, waits } = previewFixture();
  assert.deepEqual(await manager.open(3000), { port: 3000, url: 'https://relay.example.ts.net:3000/' });
  assert.deepEqual(waits, [1000, 1000]);
  assert.ok(calls.filter(([file]) => file === 'ss').length >= 4);
  assert.deepEqual(calls.find(([, args]) => args[0] === 'serve'), ['tailscale', ['serve', '--https=3000', '--bg', '--yes', 'http://127.0.0.1:3000']]);
  assert.deepEqual(await manager.stop(3000), { port: 3000, status: 'stopped' });
  assert.deepEqual(calls.at(-1), ['tailscale', ['serve', '--https=3000', '--yes', 'off']]);
});

test('a preview rejects public and mixed public/private listeners', async () => {
  for (const stdout of ['LISTEN 0 511 0.0.0.0:3000 0.0.0.0:*\n', 'LISTEN 0 511 127.0.0.1:3000 0.0.0.0:*\nLISTEN 0 511 [::]:3000 [::]:*\n']) {
    const { manager } = previewFixture({ run: async () => ({ stdout }) });
    await assert.rejects(manager.open(3000), /not private/);
  }
});

for (const listener of ['127.0.0.1:3000', '[::1]:3000']) test(`a preview accepts ${listener} alongside Tailnet Serve`, async () => {
  const calls = [];
  const target = listener.startsWith('[') ? 'http://[::1]:3000' : 'http://127.0.0.1:3000';
  const { manager } = previewFixture({
    httpFetch: async (url, options) => { assert.equal(url, target); assert.equal(options.redirect, 'manual'); return { status: 302 }; },
    run: async (file, args) => {
      calls.push([file, args]);
      if (file === 'ss') return { stdout: `LISTEN 0 511 ${listener} *:*\nLISTEN 0 4096 100.69.173.93%tailscale0:3000 *:*\n` };
      return { stdout: JSON.stringify({ Self: { DNSName: 'relay.example.ts.net.' } }) };
    },
  });
  await manager.open(3000);
  assert.equal(calls.find(([, args]) => args[0] === 'serve')[1].at(-1), target);
});
