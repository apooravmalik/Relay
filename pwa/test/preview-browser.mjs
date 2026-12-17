// Rendered Chromium regression fixtures; no production controller or Tailnet is used.
// RELAY_PLAYWRIGHT_MODULE=/absolute/path/to/playwright/index.mjs node pwa/test/preview-browser.mjs
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRelayServer } from '../server.mjs';
import { FixtureScopes, deferred } from './fixtures/session-fixtures.mjs';

if (!process.env.RELAY_PLAYWRIGHT_MODULE) throw new Error('Set RELAY_PLAYWRIGHT_MODULE to externally installed Playwright.');
const { chromium } = await import(pathToFileURL(process.env.RELAY_PLAYWRIGHT_MODULE));
const directory = await mkdtemp(path.join(tmpdir(), 'relay-preview-browser-'));
const workspace = { id: 'preview-a', name: 'Preview A', path: directory, status: 'ready', gitAvailable: false, changedFileCount: 0 };
const other = { ...workspace, id: 'preview-b', name: 'Preview B' };
const complete = deferred(), cancelComplete = deferred(), actualStarted = deferred(), actualCancelled = deferred(), actualCleanup = deferred();
let completion = complete;
let emit;
const server = createRelayServer({ allowLocalDevelopment: true,
  sessionOptions: { stateDirectory: path.join(directory, 'controller'), scopes: new FixtureScopes() },
  listWorkspaces: async () => [workspace, other], findWorkspace: async (id) => [workspace, other].find((w) => w.id === id),
  listModels: async () => [], listConversations: async () => [], workspaceChanges: async () => [],
  assertPreviewAvailable: async () => {},
  openPreview: async (_port, { signal }) => {
    actualStarted.resolve();
    await new Promise((resolve, reject) => {
      const cancelled = () => { actualCancelled.resolve(); reject(signal.reason); };
      if (signal.aborted) cancelled();
      else signal.addEventListener('abort', cancelled, { once: true });
    });
  },
  stopPreview: async () => { actualCleanup.resolve(); },
  workspacePreview: async () => null,
  readConversation: async () => ({ conversation: { id: 'thread', name: 'Preview test' }, messages: [] }),
  streamNewTurn: async ({ onEvent }) => {
    emit = onEvent;
    onEvent({ type: 'conversation', conversation: { id: 'thread', name: 'Preview test' } });
    onEvent({ type: 'turn', threadId: 'thread', turnId: 'turn' });
    onEvent({ type: 'delta', text: 'Open `http://localhost:3051/dashboard?tab=a#chart` and [loopback](http://127.0.0.1:5173/app?q=b#test). IPv6 http://[::1]:4000/a.', itemId: 'answer' });
    return completion.promise;
  },
});
await server.sessions.ready;
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port, base = `http://127.0.0.1:${port}`;
assert.match(execFileSync('ss', ['-ltnH', `sport = :${port}`], { encoding: 'utf8' }), new RegExp(`127\\.0\\.0\\.1:${port}`));
assert.equal((await fetch(base + '/api/health')).status, 200);
let browser;
try {
  browser = await chromium.launch({ args: ['--no-sandbox'], ...(process.env.RELAY_E2E_BROWSER_EXECUTABLE ? { executablePath: process.env.RELAY_E2E_BROWSER_EXECUTABLE } : {}) });
  const context = await browser.newContext({ viewport: { width: 390, height: 430 }, isMobile: true, hasTouch: true });
  const page = await context.newPage();
  const errors = [], consoleErrors = [];
  page.on('console', (message) => {
    if (!['error', 'warning'].includes(message.type())) return;
    const expectedFixtureFailure = message.location().url.includes('/preview') && /Failed to load resource:.*(?:status of (?:400|403|404|503)|net::ERR_(?:ABORTED|FAILED))/.test(message.text());
    if (!expectedFixtureFailure) consoleErrors.push(message.text());
  });
  page.on('pageerror', (error) => errors.push(error.message));
  await page.addInitScript(() => { window.open = () => null; }); // Android popup-blocked fallback.
  await context.route('https://preview.example.invalid:*/**', (route) => route.fulfill({ body: 'Reachable private preview fixture' }));
  let mode = 'normal', posts = 0, gets = 0, gate;
  const requests = [];
  await context.route('**/api/workspaces/*/preview*', async (route) => {
    const request = route.request(), url = new URL(request.url());
    const requestMode = mode;
    requests.push({ url: url.pathname, port: url.searchParams.get('port'), method: request.method() });
    if (request.method() === 'GET') {
      gets++;
      if (requestMode === 'stale') return route.fulfill({ status: 404, json: { error: 'Saved server has stopped.' } });
      if (requestMode === 'delay') await gate.promise;
      const preview = requestMode === 'saved' ? { port: 3301, url: 'https://preview.example.invalid:3301/configured/', saved: true } : null;
      await route.fulfill({ json: { preview } }).catch(() => {});
      return;
    }
    if (request.method() === 'POST') {
      posts++;
      if (requestMode === 'actual') return route.continue();
      if (requestMode === 'finish') await gate.promise;
      if (requestMode === 'denied') return route.fulfill({ status: 403, json: { error: 'Listener is owned by another workspace.' } });
      if (requestMode === 'absent') return route.fulfill({ status: 404, json: { error: 'No authorized development listener.' } });
      if (requestMode === 'transient' && posts === 1) return route.fulfill({ status: 503, json: { error: 'Server starting.' } });
      const { port } = request.postDataJSON();
      await route.fulfill({ json: { preview: { port, url: `https://preview.example.invalid:${port}/` } } }).catch(() => {});
      return;
    }
    await route.fulfill({ json: {} });
  });
  async function open(name = 'Preview A') {
    await page.locator('article.workspace').filter({ has: page.getByRole('heading', { name, exact: true }) }).getByRole('button', { name: 'Open workspace' }).click();
  }
  async function close() { await page.locator('#close-preview').click(); await page.locator('#preview-dialog').waitFor({ state: 'hidden' }); }
  const status = (text) => page.locator('#preview-status').filter({ hasText: text }).waitFor();
  await page.goto(base);
  assert.equal(await page.title(), 'Relay');
  assert.ok(await page.getByRole('heading', { name: 'Your workspaces' }).isVisible());
  await open();
  await page.locator('#open-preview').click();
  await status('Start a task');
  assert.ok(await page.locator('#preview-dialog').isVisible());
  assert.equal(await page.locator('#preview-workspace').innerText(), 'Preview A');
  await page.locator('#preview-port').fill('3051');
  await page.locator('#preview-form button[type=submit]').click();
  await status('Retry available');
  assert.equal(posts, 0, 'Idle modal explains task publication restriction without unsafe POST');
  await close();
  await page.locator('#new-chat').click();
  await page.locator('#prompt').fill('preview fixture');
  await page.getByRole('button', { name: 'Send message' }).click();
  await page.locator('#chat-status').filter({ hasText: 'Working on VM' }).waitFor();
  await page.getByRole('button', { name: 'Open Preview · port 3051', exact: true }).waitFor();
  assert.equal(await page.locator('[data-local-preview]').count(), 3, 'Inline, Markdown and IPv6 controls render');
  emit({ type: 'delta', text: '\nStream http://localhost:450', itemId: 'stream' });
  emit({ type: 'delta', text: '0/stream?x=1#end', itemId: 'stream' });
  await page.locator('[data-local-preview="http://localhost:4500/stream?x=1#end"]').waitFor();
  mode = 'transient'; posts = 0;
  await page.getByRole('button', { name: 'Open Preview · port 3051', exact: true }).click();
  await status('Preview ready');
  assert.equal(posts, 2, 'Transient publication retries then becomes ready');
  assert.equal(await page.locator('#preview-link').getAttribute('href'), 'https://preview.example.invalid:3051/dashboard?tab=a#chart');
  const navigating = context.waitForEvent('page');
  await page.locator('#preview-link').click();
  const tab = await navigating;
  await tab.waitForURL('https://preview.example.invalid:3051/dashboard?tab=a#chart');
  assert.equal(await tab.locator('body').innerText(), 'Reachable private preview fixture');
  await tab.close();
  await close();
  mode = 'denied';
  await page.getByRole('link', { name: 'loopback', exact: true }).click();
  await status('Permission denied');
  assert.ok(await page.getByRole('button', { name: 'Retry preview', exact: true }).isEnabled());
  mode = 'normal';
  await page.getByRole('button', { name: 'Retry preview', exact: true }).click();
  await status('Preview ready');
  assert.equal(await page.locator('#preview-link').getAttribute('href'), 'https://preview.example.invalid:5173/app?q=b#test');
  await close();
  mode = 'absent'; const before = posts;
  await page.getByRole('button', { name: 'Open Preview · port 3051', exact: true }).click();
  await status('Server not running');
  assert.equal(posts - before, 3, 'Polling is bounded at three attempts');
  await close();
  mode = 'delay'; gate = deferred();
  await page.getByRole('button', { name: 'Open Preview · port 3051', exact: true }).click();
  await status('Checking development server');
  await close();
  mode = 'normal';
  await page.locator('#open-preview').click();
  await status('Enter the development port');
  gate.resolve();
  assert.equal(await page.locator('#preview-link').isVisible(), false, 'Cancelled stale response cannot restore link');
  await page.locator('#preview-port').fill('4000');
  await page.locator('#preview-form button[type=submit]').click();
  await status('Preview ready');
  assert.equal(await page.locator('#preview-link').getAttribute('href'), 'https://preview.example.invalid:4000/');
  await close();
  mode = 'delay'; gate = deferred();
  await page.getByRole('button', { name: 'Open Preview · port 3051', exact: true }).click();
  await status('Checking development server');
  await close();
  await page.locator('#back-home').click();
  await open('Preview B');
  mode = 'normal'; gate.resolve();
  await page.locator('#open-preview').click();
  await status('Start a task');
  assert.equal(await page.locator('#preview-workspace').innerText(), 'Preview B');
  assert.equal(await page.locator('#preview-link').isVisible(), false);
  await close();
  await page.locator('#back-home').click(); await open();
  await page.locator('.session-row').click();
  mode = 'finish'; gate = deferred();
  await page.getByRole('button', { name: 'Open Preview · port 3051', exact: true }).click();
  await status('Creating private preview');
  complete.resolve({ status: 'completed' });
  await page.locator('#chat-status').filter({ hasText: 'Completed' }).waitFor();
  gate.resolve();
  await status('Preview expired');
  assert.equal(await page.locator('#preview-link').isVisible(), false);
  await close();
  mode = 'saved'; const beforeSaved = posts;
  await page.getByRole('button', { name: 'Open Preview · port 3051', exact: true }).click();
  await status('Preview ready');
  assert.equal(posts, beforeSaved, 'Saved workspace preview survives task completion without POST');
  assert.equal(await page.locator('#preview-link').getAttribute('href'), 'https://preview.example.invalid:3301/dashboard?tab=a#chart');
  assert.equal(await page.locator('#stop-preview').isDisabled(), true);
  await page.locator('#preview-port').focus();
  await page.locator('#close-preview').scrollIntoViewIfNeeded();
  const closeBox = await page.locator('#close-preview').boundingBox();
  assert.ok(closeBox && closeBox.y >= 0 && closeBox.y + closeBox.height <= 430, 'Close remains within reduced mobile viewport');
  await page.screenshot({ path: '/tmp/relay-preview-mobile-after.png' });
  await close();
  mode = 'stale';
  await page.locator('#open-preview').click();
  await status('Server not running');
  assert.equal(await page.locator('#preview-link').isVisible(), false, 'Reopen revalidates and removes stale ready link');
  mode = 'saved';
  await page.getByRole('button', { name: 'Retry preview', exact: true }).click();
  await status('Preview ready');
  assert.equal(await page.locator('#preview-link').getAttribute('href'), 'https://preview.example.invalid:3301/dashboard?tab=a#chart', 'Saved alias retry keeps original source path');
  await close();
  mode = 'saved';
  await page.reload();
  await page.locator('#chat-status').filter({ hasText: 'Completed' }).waitFor();
  await page.locator('#open-preview').click(); await status('Preview ready');
  assert.equal(await page.locator('#preview-link').getAttribute('href'), 'https://preview.example.invalid:3301/configured/');
  assert.equal(await page.locator('#preview-link').isVisible(), true);
  await close();
  mode = 'actual'; completion = cancelComplete;
  await page.locator('#back-to-chats').click();
  await page.locator('#new-chat').click();
  await page.locator('#prompt').fill('cancel actual HTTP readiness');
  await page.getByRole('button', { name: 'Send message' }).click();
  await page.locator('#chat-status').filter({ hasText: 'Working on VM' }).waitFor();
  await page.getByRole('button', { name: 'Open Preview · port 3051', exact: true }).click();
  await actualStarted.promise;
  await close();
  await Promise.race([Promise.all([actualCancelled.promise, actualCleanup.promise]), new Promise((_, reject) => setTimeout(() => reject(new Error('HTTP disconnect did not cancel backend readiness')), 5000))]);
  assert.equal(server.sessions.store.db.prepare('SELECT COUNT(*) AS count FROM preview_ports').get().count, 0, 'HTTP cancellation reconciles reserved publication record');
  assert.equal((await fetch(base + '/api/health')).status, 200);
  cancelComplete.resolve({ status: 'completed' });
  await page.locator('#chat-status').filter({ hasText: 'Completed' }).waitFor();
  mode = 'saved';
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.locator('#open-preview').click();
  await status('Preview ready');
  const desktopModal = await page.locator('#preview-dialog').boundingBox();
  assert.ok(desktopModal && desktopModal.width <= 460 && desktopModal.y >= 0 && desktopModal.y + desktopModal.height <= 800);
  await page.screenshot({ path: '/tmp/relay-preview-desktop-after.png' });
  await close();
  assert.deepEqual(errors, []);
  assert.deepEqual(consoleErrors, [], 'No unexpected browser errors or warnings');
  assert.ok(gets > 0 && requests.every((r) => ['/api/workspaces/preview-a/preview', '/api/workspaces/preview-b/preview'].includes(r.url)));
  console.log('PASS preview-browser: 390×430 and 1280×800 Chromium, streamed localhost controls, manual/saved preview, reachable anchor, retry/bounds/cancellation, workspace race, task completion, reload, real HTTP cancellation through controller; no page errors. Screenshot /tmp/relay-preview-mobile-after.png');
} finally {
  complete.resolve({ status: 'completed' });
  cancelComplete.resolve({ status: 'completed' });
  await browser?.close();
  await Promise.allSettled([...server.sessions.active.values()].map((execution) => execution.work));
  await server.sessions.close();
  await new Promise((resolve) => server.close(resolve));
  await rm(directory, { recursive: true, force: true });
}
