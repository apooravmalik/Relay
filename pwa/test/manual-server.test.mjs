import assert from 'node:assert/strict';
import test from 'node:test';
import { startManualServers } from './ui/manual-server.mjs';

test('the manual UI test server reaches hold and recovery, and its controls reject other origins', async () => {
  const manual = await startManualServers({ port: 0 });
  try {
    const { main, control } = manual.urls;
    let sent = 0;
    const post = async (url, body) => (await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json();
    const sessions = `${main}/api/workspaces/ws-demo/sessions`;
    const start = async (text) => (await post(sessions, { text, idempotencyKey: `manual-test-${++sent}`.padEnd(20, '0'), createdAt: Date.now() })).session;
    const until = async (id, state) => {
      for (let attempt = 0; attempt < 100; attempt++) {
        const { session } = await (await fetch(`${sessions}/${id}`)).json();
        if (session.state === state) return session;
        await new Promise((done) => setTimeout(done, 50));
      }
      return assert.fail(`session never reached ${state}`);
    };

    assert.equal((await fetch(`${control}/finish`, { method: 'POST', headers: { Origin: main } })).status, 403);
    const held = await start('hold');
    await until(held.id, 'RUNNING');
    await fetch(`${control}/finish`, { method: 'POST', headers: { Origin: control }, redirect: 'manual' });
    await until(held.id, 'COMPLETED');

    const stuck = await until((await start('uncertain')).id, 'UNCERTAIN');
    const recovered = await post(`${sessions}/${stuck.id}/recovery`, { action: 'terminate', generation: stuck.generation });
    assert.equal(recovered.session.state, 'INTERRUPTED');
  } finally { await manual.close(); }
});
