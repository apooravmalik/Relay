import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createServeConfigClient } from '../lib/tailscale-config.mjs';

async function fixture(callback, body, options = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), 'relay-tailscale-'));
  const socketPath = path.join(directory, 'api.sock');
  const server = createServer(callback);
  await new Promise((resolve) => server.listen(socketPath, resolve));
  try { await body(createServeConfigClient({ socketPath, ...options })); }
  finally { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); await rm(directory, { force: true, recursive: true }); }
}

test('LocalAPI passes the inspected ETag in a conditional mutation', async () => {
  let config = {}, generation = 'generation-1', mutations = 0;
  await fixture(async (request, response) => {
    assert.equal(request.url, '/localapi/v0/serve-config');
    if (request.method === 'GET') { response.writeHead(200, { ETag: generation }); return response.end(JSON.stringify(config)); }
    if (request.headers['if-match'] !== generation) { response.writeHead(412); return response.end('private error details'); }
    const chunks = []; for await (const chunk of request) chunks.push(chunk);
    config = JSON.parse(Buffer.concat(chunks)); mutations++; generation = 'generation-2';
    response.end();
  }, async (client) => {
    const before = await client.read(); assert.equal(before.etag, 'generation-1');
    await client.write({ TCP: {} }, before.etag); assert.equal(mutations, 1);
    await assert.rejects(client.write({ TCP: { 9999: {} } }, before.etag), (error) => error.code === 'PREVIEW_CONFIG_CHANGED' && !error.message.includes('private'));
    assert.equal(mutations, 1); assert.deepEqual(config, { TCP: {} });
    assert.throws(() => client.write({}, undefined), (error) => error.code === 'PREVIEW_ETAG_REQUIRED');
  });
});

test('LocalAPI permission failures do not expose response bodies', async () => {
  await fixture((request, response) => { response.writeHead(403); response.end('token=private'); }, async (client) => {
    await assert.rejects(client.read(), (error) => error.code === 'EACCES' && !error.message.includes('private'));
  });
});

test('LocalAPI status reads are bounded by timeout and response size', async () => {
  await fixture(() => {}, async (client) => {
    await assert.rejects(client.read(), (error) => error.code === 'ETIMEDOUT');
  }, { timeoutMs: 20 });
  await fixture((request, response) => response.end('x'.repeat(1000)), async (client) => {
    await assert.rejects(client.read(), (error) => error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER');
  }, { maxBytes: 100 });
});

test('LocalAPI recognizes null as empty only when accompanied by a generation', async () => {
  await fixture((request, response) => { response.writeHead(200, { ETag: 'empty' }); response.end('null'); }, async (client) => {
    assert.equal((await client.read()).stdout, '{}');
  });
  await fixture((request, response) => response.end('null'), async (client) => {
    assert.equal((await client.read()).stdout, 'null');
  });
});
