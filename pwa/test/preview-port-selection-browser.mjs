// Behavioural port-selection regressions. No production service or Serve config is used.
// Set RELAY_PLAYWRIGHT_MODULE to an externally installed Playwright module.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRelayServer } from '../server.mjs';
import { PreviewError } from '../lib/previews.mjs';
import { FixtureScopes, deferred } from './fixtures/session-fixtures.mjs';

if (!process.env.RELAY_PLAYWRIGHT_MODULE) throw new Error('Set RELAY_PLAYWRIGHT_MODULE to Playwright.');
const { chromium } = await import(pathToFileURL(process.env.RELAY_PLAYWRIGHT_MODULE));
const directory = await mkdtemp(path.join(tmpdir(), 'relay-port-selection-'));
const workspace = { id: 'port-selection', name: 'Port selection', path: directory, status: 'ready', gitAvailable: false };
const complete = deferred();
let savedMode = 'none', lookupGate, publicationGate, emit;
const checks = [], published = [], removed = [];
const server = createRelayServer({
  allowLocalDevelopment: true, logError: () => {},
  sessionOptions: { stateDirectory: path.join(directory, 'controller'), scopes: new FixtureScopes() },
  listWorkspaces: async () => [workspace], findWorkspace: async (id) => id === workspace.id ? workspace : null,
  listModels: async () => [], listConversations: async () => [], workspaceChanges: async () => [],
  readConversation: async () => ({ conversation: { id: 'old-thread', name: 'Earlier task' }, messages: [{ role: 'assistant', text: 'An older turn mentioned http://localhost:9009/older', turnId: 'older-turn' }] }),
  workspacePreview: async (_workspace, port) => {
    checks.push(port);
    if (lookupGate) await lookupGate.promise;
    const failures = { unauthenticated: [401, 'Owner authorization is required.'], denied: [403, 'Listener belongs to another workspace.'], missing: [404, 'Development server is not running.'], expired: [409, 'Saved private preview has expired.'], unavailable: [503, 'Private preview status is unavailable.'] };
    if (failures[savedMode]) throw new PreviewError(failures[savedMode][1], failures[savedMode][0]);
    return savedMode === 'saved' && (port === undefined || port === '3001')
      ? { port: 3001, url: 'https://preview.example.invalid:3001/', saved: true } : null;
  },
  assertPreviewAvailable: async () => {},
  openPreview: async (port) => {
    published.push(port);
    if (publicationGate) await publicationGate.promise;
    return { port, url: `https://preview.example.invalid:${port}/` };
  },
  stopPreview: async (port) => { removed.push(port); },
  streamNewTurn: async ({ onEvent }) => {
    emit = onEvent;
    onEvent({ type: 'conversation', conversation: { id: 'old-thread', name: 'Earlier task' } });
    onEvent({ type: 'turn', threadId: 'old-thread', turnId: 'old-turn' });
    onEvent({ type: 'delta', text: 'Earlier server: http://localhost:8765/history', itemId: 'old-answer' });
    return complete.promise;
  },
});
await server.sessions.ready;
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port, base = `http://127.0.0.1:${port}`;
assert.ok(execFileSync('ss', ['-ltnH', `sport = :${port}`], { encoding: 'utf8' }).includes(`127.0.0.1:${port}`));
assert.equal((await fetch(base + '/api/health')).status, 200);
let browser;
try {
  browser = await chromium.launch({ args: ['--no-sandbox'] });
  const context = await browser.newContext({ viewport: { width: 390, height: 430 }, isMobile: true, hasTouch: true });
  const page = await context.newPage(), errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (!['error', 'warning'].includes(message.type())) return;
    const expectedFailure = message.location().url.includes('/preview') && /Failed to load resource:.*(?:status of (?:401|403|404|409|503)|net::ERR_(?:ABORTED|FAILED))/.test(message.text());
    if (!expectedFailure) errors.push(message.text());
  });
  const status = page.locator('#preview-status'), input = page.locator('#preview-port');
  const submit = page.locator('#preview-form button[type=submit]'), stop = page.locator('#stop-preview');
  const historical = page.locator('#preview-detected');
  async function waitStatus(text) { await status.filter({ hasText: text }).waitFor(); }
  async function close() { await page.locator('#close-preview').click(); }
  async function select(value) {
    await input.fill(String(value));
    assert.equal(await input.inputValue(), String(value));
    assert.equal(await submit.innerText(), 'Check port', 'Changing port clears stale Retry label');
    assert.equal(await stop.isDisabled(), true);
    assert.equal(await page.locator('#preview-link').isVisible(), false);
    assert.match(await page.locator('#preview-selection').innerText(), new RegExp(`Selected port ${value}.*manual`, 'i'));
  }
  await page.goto(base);
  assert.equal(page.url(), base + '/');
  assert.equal(await page.title(), 'Relay');
  assert.ok(await page.getByRole('heading', { name: 'Your workspaces' }).isVisible());
  await page.getByRole('button', { name: 'Open workspace' }).click();
  await page.locator('#new-chat').click();
  await page.locator('#prompt').fill('port provenance fixture');
  await page.getByRole('button', { name: 'Send message' }).click();
  await page.locator('[data-local-preview="http://localhost:8765/history"]').waitFor();
  // Active detections are suggestions, never claims of a running listener.
  await page.locator('#open-preview').click();
  await waitStatus('Enter the development port');
  assert.match(await historical.innerText(), /Detected in current task.*not checked/s);
  const earlier = historical.locator('.preview-detected-group').filter({ hasText: 'Historical localhost URLs' });
  assert.match(await earlier.innerText(), /9009.*earlier message.*unverified/s);
  assert.doesNotMatch(await earlier.innerText(), /8765/, 'Current task detection stays separate from older conversation URLs');
  publicationGate = deferred();
  await select(3001);
  await submit.click();
  await waitStatus('Creating private preview');
  assert.match(await status.innerText(), /port 3001/);
  assert.equal(await stop.isDisabled(), true);
  publicationGate.resolve(); publicationGate = null;
  await waitStatus('Preview ready');
  assert.match(await status.innerText(), /port 3001.*Server running/s);
  assert.equal(await stop.isEnabled(), true, 'Only a verified active task publication enables Stop');
  await stop.click(); await waitStatus('Private link removed');
  assert.match(await status.innerText(), /port 3001/);
  assert.equal(await stop.isDisabled(), true);
  assert.deepEqual(removed, [3001]);
  // An old Stop response cannot re-enable Stop or overwrite a new manual port.
  await submit.click(); await waitStatus('Preview ready');
  const stopGate = deferred(), stopEntered = deferred();
  await page.route('**/api/workspaces/*/preview?port=3001', async (route) => {
    if (route.request().method() !== 'DELETE') return route.continue();
    stopEntered.resolve(); await stopGate.promise;
    await route.fulfill({ status: 404, json: { error: 'No active publication.' } }).catch(() => {});
  });
  await stop.click(); await stopEntered.promise;
  await select(3002); stopGate.resolve();
  await waitStatus('Ready to check port 3002');
  assert.equal(await stop.isDisabled(), true);
  await page.unroute('**/api/workspaces/*/preview?port=3001');
  await close();
  complete.resolve({ status: 'completed' });
  await page.locator('#chat-status').filter({ hasText: 'Completed' }).waitFor();
  await page.locator('#open-preview').click();
  await waitStatus('This task has ended');
  await input.fill('3001');
  await page.screenshot({ path: '/tmp/relay-preview-port-selection-mobile.png' });
  assert.match(await historical.innerText(), /Historical localhost URLs/);
  assert.match(await historical.innerText(), /8765.*task ended.*unverified/s);
  assert.equal(await historical.getByRole('button', { name: 'Port 8765', exact: true }).count(), 0);
  await select(3001);
  const publishedBefore = published.length;
  await submit.click(); await waitStatus('Preview unavailable');
  assert.match(await status.innerText(), /port 3001/);
  assert.match(await status.innerText(), /Server status.*(?:unknown|unverified)/i);
  assert.equal(published.length, publishedBefore, 'An idle manual lookup cannot publish an arbitrary service');
  assert.ok(!checks.includes('8765'), 'Historical port is never selected or probed automatically');
  // Manual changes cancel delayed old lookups and do not resurrect their state.
  await select(3002); lookupGate = deferred();
  const request = page.waitForRequest((request) => request.url().includes('/preview?port=3002'));
  await submit.click(); await request; await waitStatus('Checking development server');
  assert.match(await status.innerText(), /port 3002/);
  await select(3001); lookupGate.resolve(); lookupGate = null;
  await waitStatus('Ready to check port 3001');
  // All server outcomes identify the manual port, never the historical port.
  for (const [mode, expected] of [['unauthenticated', 'Unauthorized'], ['denied', 'Permission denied'], ['missing', 'Server not running'], ['expired', 'Preview expired'], ['unavailable', 'Server unavailable']]) {
    savedMode = mode;
    await select(3001); await submit.click(); await waitStatus(expected);
    assert.match(await status.innerText(), /port 3001/);
    assert.doesNotMatch(await status.innerText(), /8765/);
    assert.equal(await stop.isDisabled(), true);
    assert.equal(await submit.innerText(), 'Retry preview');
  }
  savedMode = 'saved'; await select(3001); await submit.click(); await waitStatus('Preview ready');
  assert.equal(await input.inputValue(), '3001');
  assert.match(await status.innerText(), /port 3001.*Server running/s);
  assert.equal(await stop.isDisabled(), true, 'Saved service is independently managed');
  assert.equal(await page.locator('#preview-link').getAttribute('href'), 'https://preview.example.invalid:3001/');
  await select(3002); await close();
  await page.locator('#open-preview').click(); await waitStatus('This task has ended');
  assert.equal(await input.inputValue(), '3002', 'Reopen preserves explicit manual selection');
  assert.equal(await page.locator('#preview-link').isVisible(), false);
  assert.equal(await stop.isDisabled(), true);
  await close();
  // Completed-session replay keeps historical detections distinct after reload.
  savedMode = 'none'; await page.reload();
  await page.locator('#chat-status').filter({ hasText: 'Completed' }).waitFor();
  await page.locator('#open-preview').click(); await waitStatus('This task has ended');
  assert.match(await historical.innerText(), /Historical localhost URLs/);
  await historical.getByRole('button', { name: 'Check port 8765', exact: true }).click();
  await waitStatus('Preview expired');
  assert.match(await status.innerText(), /port 8765/);
  assert.match(await page.locator('#preview-selection').innerText(), /historical/i);
  assert.equal(await stop.isDisabled(), true);
  await select(3001); await submit.click(); await waitStatus('Preview unavailable');
  assert.match(await status.innerText(), /port 3001/);
  // Idle success still requires a backend-authorized saved preview, and Check
  // stays reachable above historical suggestions on a narrow viewport.
  savedMode = 'saved'; await submit.click(); await waitStatus('Preview ready');
  await submit.scrollIntoViewIfNeeded();
  const box = await submit.boundingBox();
  assert.ok(box && box.y >= 0 && box.y + box.height <= 430);
  await page.locator('#preview-dialog').evaluate((dialog) => { dialog.scrollTop = 0; });
  await page.screenshot({ path: '/tmp/relay-preview-port-selection-mobile.png' });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.screenshot({ path: '/tmp/relay-preview-port-selection-desktop.png' });
  assert.deepEqual(errors, []);
  console.log(`PASS port selection: ${base}, loopback listener/health, manual 3001 vs historical 8765, active/completed/replayed sessions, status/retry/Stop/idle/cancellation; mobile and desktop, no page errors.`);
} finally {
  lookupGate?.resolve(); publicationGate?.resolve(); complete.resolve({ status: 'completed' });
  await browser?.close();
  await Promise.allSettled([...server.sessions.active.values()].map((active) => active.work));
  await server.sessions.close();
  server.closeAllConnections(); await new Promise((resolve) => server.close(resolve));
  await rm(directory, { recursive: true, force: true });
}
