// Optional rendered-browser test. Install Playwright outside the repository and set
// RELAY_PLAYWRIGHT_MODULE to its importable absolute module path. No live controller is used.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRelayServer } from '../server.mjs';
import { FixtureScopes, deferred } from './fixtures/session-fixtures.mjs';

if (!process.env.RELAY_PLAYWRIGHT_MODULE) throw new Error('Set RELAY_PLAYWRIGHT_MODULE to an externally installed Playwright module.');
const { chromium } = await import(pathToFileURL(process.env.RELAY_PLAYWRIGHT_MODULE));
const directory = await mkdtemp(path.join(tmpdir(), 'relay-browser-'));
const scopes = new FixtureScopes();
let starts = 0, interrupts = 0, emit, complete, currentText, output = '', turnId;
const workspace = { id: 'browser-workspace', name: 'Session browser fixture', path: directory, status: 'ready', gitAvailable: true, branch: 'main', changedFileCount: 0 };
const run = async ({ text, onEvent }) => {
  starts++; currentText = text; output = `tick1\nSee [the first-push guide](${directory}/README.md), [missing guide](docs/missing.md), and \`docs/guide.md:12\`.\n`; turnId = `turn-${starts}`; emit = onEvent; complete = deferred();
  onEvent({ type: 'conversation', conversation: { id: 'browser-thread', name: 'Persistent session fixture' } });
  onEvent({ type: 'turn', threadId: 'browser-thread', turnId });
  onEvent({ type: 'reasoning', text: 'Checking the workspace.', itemId: 'notes-1', summaryIndex: 0 });
  onEvent({ type: 'reasoning', text: 'Preparing ', itemId: 'notes-2', summaryIndex: 0 });
  onEvent({ type: 'reasoning', text: 'the changes.', itemId: 'notes-2', summaryIndex: 0 });
  onEvent({ type: 'delta', text: output, itemId: `item-${starts}` });
  onEvent({ type: 'delta', text: '[Busy port](http://localhost:3000/preview/), [Warli review](http://localhost:3001/preview/?frame=5#stage), and [Saved review](http://localhost:3200/preview/?frame=8#stage)', itemId: `preview-${starts}` });
  return complete.promise;
};
const server = createRelayServer({ allowLocalDevelopment: true,
  sessionOptions: { stateDirectory: path.join(directory, 'controller'), scopes },
  findWorkspace: async (id) => id === workspace.id ? workspace : null,
  listWorkspaces: async () => [workspace], listModels: async () => [],
  listConversations: async () => starts ? [{ id: 'browser-thread', name: 'Persistent session fixture', status: 'idle' }] : [],
  readConversation: async () => ({ conversation: { id: 'browser-thread', name: 'Persistent session fixture' }, messages: starts ? [
    { role: 'user', text: currentText, turnId, itemId: `user-${starts}` },
    { role: 'assistant', text: output, turnId, itemId: `item-${starts}` },
  ] : [] }),
  workspaceChanges: async () => [], listWorkspaceFiles: async () => ({ entries: [{ kind: 'file', name: 'README.md', path: 'README.md' }] }),
  workspaceBrowseFile: async (_, filePath) => {
    if (filePath === 'docs/missing.md') throw new Error('File is not available for preview.');
    assert.ok(['README.md', 'docs/guide.md'].includes(filePath));
    return { content: 'fixture file readback' };
  },
  streamNewTurn: run, streamTurn: run,
  assertPreviewAvailable: async (port) => { if (port === 3000) throw new Error('This port already has a private publication.'); },
  openPreview: async (port) => ({ port, url: `https://preview.example.invalid:${port}/` }),
  stopPreview: async () => {},
  interruptTurn: async () => { interrupts++; complete.resolve({ status: 'interrupted' }); },
});
await server.sessions.ready;
await new Promise((done) => server.listen(0, '127.0.0.1', done));
const port = server.address().port, base = `http://127.0.0.1:${port}`;
assert.ok(execFileSync('ss', ['-ltnH', `sport = :${port}`], { encoding: 'utf8' }).includes(`127.0.0.1:${port}`));
assert.equal((await fetch(base + '/api/health')).status, 200);
let browser;
const contexts = [], errors = [];
async function context() {
  const value = await browser.newContext({ viewport: { width: 390, height: 844 } });
  contexts.push(value);
  value.on('page', (page) => page.on('pageerror', (error) => errors.push(error.message)));
  await value.route('**/workspace-previews.json', (route) => route.fulfill({ json: { [workspace.id]: { sourcePorts: [3200], port: 3301, path: '/preview/' } } }));
  await value.route('http://127.0.0.1:3301/**', (route) => route.fulfill({ body: 'Saved review fixture' }));
  return value;
}
async function waitForState(page, label) { await page.locator('#chat-status').filter({ hasText: label }).waitFor({ timeout: 15000 }); }
try {
  browser = await chromium.launch({ headless: true, ...(process.env.RELAY_E2E_BROWSER_EXECUTABLE ? { executablePath: process.env.RELAY_E2E_BROWSER_EXECUTABLE } : {}), args: ['--no-sandbox'] });
  const first = await context(); let page = await first.newPage();
  let previewRequests = 0;
  await first.route('**/api/workspaces/*/preview*', async (route) => {
    if (route.request().method() === 'POST') previewRequests++;
    if (route.request().method() === 'GET') {
      const port = new URL(route.request().url()).searchParams.get('port');
      return route.fulfill({ json: { preview: !port || ['3200', '3301'].includes(port) ? { port: 3301, url: 'http://127.0.0.1:3301/preview/', saved: true } : null } });
    }
    await route.continue();
  });
  await first.route('https://preview.example.invalid:3001/**', (route) => route.fulfill({ body: 'Warli review fixture' }));
  await page.goto(base); await page.getByRole('button', { name: 'Open workspace' }).click(); await page.locator('#new-chat').click();
  const gate = deferred();
  await page.route('**/api/workspaces/*/sessions', async (route) => {
    if (route.request().method() === 'POST') await gate.promise;
    await route.continue();
  });
  await page.locator('#prompt').fill('browser durability prompt'); await page.getByRole('button', { name: 'Send message' }).click();
  await page.locator('.message.user').filter({ hasText: 'browser durability prompt' }).filter({ hasText: 'Sending…' }).waitFor({ timeout: 2000 });
  assert.equal(starts, 0, 'Message is shown while the start request is still pending');
  const conflict = page.waitForResponse((response) => response.url().endsWith('/preview') && response.status() === 400);
  gate.resolve();
  await waitForState(page, 'Working on VM');
  await page.locator('#message-list').filter({ hasText: 'tick1' }).waitFor();
  assert.equal(await page.getByText('Codex is working', { exact: true }).count(), 1);
  assert.deepEqual(await page.locator('.reasoning-summary p').allTextContents(), ['Checking the workspace.', 'Preparing the changes.']);
  await page.screenshot({ path: '/tmp/relay-working-notes-mobile.png' });
  assert.equal(await page.locator('#message-list').getByText(/already has a private publication/).count(), 0);
  await page.getByRole('link', { name: 'Busy port' }).click();
  await conflict;
  await page.locator('#preview-status').filter({ hasText: 'already has a private publication' }).waitFor();
  await page.locator('#close-preview').click();
  const opening = first.waitForEvent('page');
  await page.getByRole('link', { name: 'Warli review' }).click();
  const popup = await opening;
  await popup.waitForURL('https://preview.example.invalid:3001/preview/?frame=5#stage');
  await popup.close();
  await page.locator('#close-preview').click();
  for (const [name, path, content] of [
    ['the first-push guide', 'README.md', 'fixture file readback'],
    ['docs/guide.md:12', 'docs/guide.md', 'fixture file readback'],
    ['missing guide', 'docs/missing.md', 'File is not available for preview.'],
  ]) {
    await page.getByRole('link', { name, exact: true }).click();
    assert.equal(await page.locator('#files-tab').getAttribute('aria-selected'), 'true');
    assert.equal(await page.locator('#file-title').innerText(), path);
    await page.locator('#file-content').filter({ hasText: content }).waitFor();
    await page.locator('#close-file').click();
    await page.locator('#back-home').click();
    await page.getByRole('button', { name: 'Open workspace' }).click();
    await page.locator('.session-row').first().click();
  }
  await page.locator('#files-tab').click(); await page.getByRole('treeitem', { name: 'README.md' }).click();
  assert.ok((await page.locator('#file-content').innerText()).includes('fixture file readback')); await page.locator('#close-file').click();
  await page.close();
  output += 'missed output\n'; emit({ type: 'delta', text: 'missed output\n', itemId: 'item-1' });
  assert.equal(interrupts, 0); assert.equal(starts, 1);
  page = await first.newPage();
  const listGate = deferred();
  await page.route('**/api/workspaces/*/conversations', async (route) => { await listGate.promise; await route.continue().catch(() => {}); });
  await page.goto(base);
  await page.locator('#message-list').filter({ hasText: 'missed output' }).waitFor();
  assert.equal(await page.getByText('Codex is working', { exact: true }).count(), 1, 'Replay keeps one working indicator');
  listGate.resolve();
  assert.equal((await page.locator('.message.user .message-content').allTextContents()).filter((text) => text === 'browser durability prompt').length, 1);
  assert.equal(((await page.locator('#message-list').innerText()).match(/tick1/g) || []).length, 1);
  await first.setOffline(true);
  await page.locator('#chat-status').filter({ hasText: 'Offline' }).waitFor({ timeout: 5000 });
  output += 'offline output\n'; emit({ type: 'delta', text: 'offline output\n', itemId: 'item-1' });
  const reconnected = page.waitForResponse((response) => response.url().includes('/sessions/') && response.url().includes('/events?') && response.status() === 200, { timeout: 15000 });
  await first.setOffline(false);
  await reconnected;
  await page.locator('.message.assistant .message-content[data-markdown]').filter({ hasText: 'offline output' }).waitFor({ timeout: 15000 });
  assert.equal(((await page.locator('#message-list').innerText()).match(/offline output/g) || []).length, 1);
  const second = await context(), other = await second.newPage(); await other.goto(base);
  await other.getByRole('button', { name: 'Open workspace' }).click(); await other.locator('.session-row').first().click();
  await other.locator('#message-list').filter({ hasText: 'missed output' }).waitFor(); assert.equal(starts, 1);
  await other.locator('#stop-turn').click(); await waitForState(other, 'Stopped'); await waitForState(page, 'Stopped');
  assert.equal(interrupts, 1);
  await page.reload(); await waitForState(page, 'Stopped');
  await page.getByRole('link', { name: 'the first-push guide', exact: true }).waitFor();
  await page.getByText('Preparing the changes.', { exact: true }).waitFor();
  assert.equal(await page.getByText('Codex is working', { exact: true }).count(), 0, 'Stopped sessions clear the indicator');
  assert.deepEqual(await page.locator('.reasoning-summary p').allTextContents(), ['Checking the workspace.', 'Preparing the changes.']);
  const beforeExpiredClick = previewRequests;
  await page.getByRole('link', { name: 'Warli review' }).click();
  await page.locator('#preview-status').filter({ hasText: 'This task has ended.' }).waitFor();
  assert.equal(previewRequests, beforeExpiredClick, 'Ended tasks do not request another publication');
  await page.screenshot({ path: '/tmp/relay-preview-ended-mobile.png' });
  await page.locator('#close-preview').click();
  const openingSaved = first.waitForEvent('page');
  await page.getByRole('link', { name: 'Saved review' }).click();
  const savedTab = await openingSaved;
  await savedTab.waitForURL('http://127.0.0.1:3301/preview/?frame=8#stage');
  await savedTab.close();
  await page.locator('#close-preview').click();
  await page.locator('#open-preview').click();
  await page.locator('#preview-link').waitFor();
  assert.equal(await page.locator('#preview-link').getAttribute('href'), 'http://127.0.0.1:3301/preview/?frame=8#stage');
  await page.locator('#preview-port').fill('3200');
  await page.locator('#preview-form button[type=submit]').click();
  await page.locator('#preview-link[href="http://127.0.0.1:3301/preview/"]').waitFor();
  assert.equal(await page.locator('#stop-preview').isDisabled(), true);
  assert.equal(previewRequests, beforeExpiredClick, 'Saved workspace previews never request a new task publication');
  await page.locator('#close-preview').click();
  assert.equal(((await page.locator('#message-list').innerText()).match(/tick1/g) || []).length, 1);
  await page.unroute('**/api/workspaces/*/sessions');
  const rejectStart = async (route) => {
    if (route.request().method() === 'POST') await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'Fixture start failure' }) });
    else await route.continue();
  };
  await page.route('**/api/workspaces/*/sessions', rejectStart);
  await page.locator('#prompt').fill('recovery fixture'); await page.getByRole('button', { name: 'Send message' }).click();
  await page.locator('.message.user').filter({ hasText: 'recovery fixture' }).filter({ hasText: 'Not confirmed' }).waitFor();
  assert.equal(await page.locator('#prompt').inputValue(), 'recovery fixture', 'Failed send preserves the draft');
  assert.equal(starts, 1, 'Rejected start did not create an execution');
  await page.unroute('**/api/workspaces/*/sessions', rejectStart);
  await page.locator('#prompt').fill('recovery fixture'); await page.getByRole('button', { name: 'Send message' }).click(); await waitForState(page, 'Working on VM');
  assert.equal(await page.locator('.message.user').filter({ hasText: 'recovery fixture' }).count(), 1, 'Retry does not duplicate the failed message');
  scopes.failStop = true; complete.resolve({ status: 'completed' });
  await page.locator('#session-recovery').waitFor(); assert.equal(await page.locator('#prompt').isDisabled(), true);
  scopes.failStop = false; await page.locator('#recover-terminate').click(); await waitForState(page, 'Stopped');
  assert.deepEqual(errors, []);
  await page.screenshot({ path: '/tmp/relay-v14-browser-session.png', fullPage: true });
  console.log('PASS: mobile preview conflicts, saved workspace previews, preserved paths, expired links, file view, session replay, Stop, and recovery.');
} finally {
  complete?.resolve({ status: 'completed' }); scopes.failStop = false;
  await Promise.all([...server.sessions.active.values()].map((entry) => entry.work));
  for (const value of contexts) await value.close(); await browser?.close();
  server.closeAllConnections(); await new Promise((done) => server.close(done)); await server.sessions.close();
  await rm(directory, { recursive: true, force: true });
}
