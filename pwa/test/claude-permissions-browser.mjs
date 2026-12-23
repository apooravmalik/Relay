// Optional mobile-browser acceptance using the real adapter and a deterministic CLI fixture.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRelayServer } from '../server.mjs';
import { FixtureScopes } from './fixtures/session-fixtures.mjs';
import { fakeClaude } from './fixtures/fake-claude-env.mjs';
const { chromium } = await import(pathToFileURL(process.env.RELAY_PLAYWRIGHT_MODULE));
const directory = await mkdtemp(path.join(tmpdir(), 'relay-permissions-browser-'));
const workspacePath = path.join(directory, 'workspace'); await mkdir(workspacePath);
const workspace = { id: 'permissions', name: 'Permission fixture', path: workspacePath, status: 'ready', gitAvailable: false, changedFileCount: 0 };
const fake = await fakeClaude();
const server = createRelayServer({ allowLocalDevelopment: true, sessionOptions: { stateDirectory: path.join(directory, 'controller'), scopes: new FixtureScopes() },
  providers: { claude: fake.provider }, findWorkspace: async (id) => id === workspace.id ? workspace : null,
  listWorkspaces: async () => [workspace], listModels: async () => [], listConversations: async () => [],
  workspaceChanges: async () => [], listWorkspaceFiles: async () => ({ entries: [] }),
});
await server.sessions.ready;
await new Promise((done) => server.listen(0, '127.0.0.1', done));
const port = server.address().port, base = `http://127.0.0.1:${port}`;
assert.ok(execFileSync('ss', ['-ltnH', `sport = :${port}`], { encoding: 'utf8' }).includes(`127.0.0.1:${port}`));
assert.equal((await fetch(base + '/api/health')).status, 200);
let browser;
try {
  browser = await chromium.launch({ executablePath: process.env.RELAY_E2E_BROWSER_EXECUTABLE, args: ['--no-sandbox'] });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const errors = []; context.on('page', (page) => page.on('pageerror', (error) => errors.push(error.message)));
  let page = await context.newPage();
  await page.addInitScript(() => localStorage.setItem('relay-provider', 'claude'));
  await page.goto(base); await page.getByRole('button', { name: 'Open workspace' }).click(); await page.locator('#new-chat').click();
  const settings = async () => { await page.locator('#agent-chip').click(); await page.locator('#model-settings-dialog').waitFor(); };
  await settings();
  assert.equal(await page.locator('#chat-provider').inputValue(), 'claude');
  await page.locator('#chat-permission-mode').selectOption('manual');
  await page.locator('#close-model-settings').click();
  await page.locator('#prompt').fill('approval'); await page.locator('#composer').evaluate((form) => form.requestSubmit());
  await page.getByRole('button', { name: 'Approve once', exact: true }).waitFor();
  assert.match(await page.locator('#effective-permissions').innerText(), /effective permissions: default.*prompts: host/);
  assert.match(await page.locator('.approval-input').innerText(), /full\\ncommand/);
  assert.equal(await page.locator('.tool-group').evaluate((node) => node.open), true);
  assert.equal(await page.locator('body').evaluate((node) => node.scrollWidth <= innerWidth), true, 'mobile has no horizontal overflow');
  // Reload while pending: recover the same request and show the complete input.
  await page.reload(); await page.getByRole('button', { name: 'Approve once', exact: true }).waitFor();
  await page.getByRole('button', { name: 'Approve once', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#chat-status').textContent.includes('Completed'));
  assert.equal(await readFile(path.join(workspacePath, 'approved.txt'), 'utf8'), 'printf "full\ncommand" > approved.txt');
  assert.equal((await fake.invocations()).length, 1);
  // Resuming uses the selected mode and requires a fresh autonomous authorization.
  await settings(); await page.locator('#chat-permission-mode').selectOption('bypassPermissions');
  await page.locator('#close-model-settings').click();
  await page.locator('#prompt').fill('autonomous fixture'); await page.locator('#composer').evaluate((form) => form.requestSubmit());
  await page.getByText('Open next-turn settings and explicitly authorize autonomous access for this turn.', { exact: false }).waitFor();
  assert.equal((await fake.invocations()).length, 1);
  await settings(); await page.locator('#autonomous-authorized').check(); await page.locator('#close-model-settings').click();
  await page.locator('#composer').evaluate((form) => form.requestSubmit());
  await page.waitForFunction(() => document.querySelector('#effective-permissions').textContent.includes('effective permissions: bypassPermissions'));
  await page.waitForFunction(() => document.querySelector('#chat-status').textContent.includes('Completed'));
  assert.equal((await fake.invocations()).length, 2);
  assert.equal(await page.locator('#autonomous-authorized').isChecked(), false);
  await page.reload(); await page.waitForFunction(() => document.querySelector('#effective-permissions').textContent.includes('effective permissions: bypassPermissions'));
  await page.locator('#prompt').fill('approval');
  await settings(); await page.locator('#chat-permission-mode').selectOption('manual'); await page.locator('#close-model-settings').click();
  await page.locator('#composer').evaluate((form) => form.requestSubmit());
  await page.getByRole('button', { name: 'Deny', exact: true }).waitFor();
  await page.getByRole('button', { name: 'Deny', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#chat-status').textContent.includes('Completed'));
  await page.locator('#prompt').fill('approval'); await page.locator('#composer').evaluate((form) => form.requestSubmit());
  await page.getByRole('button', { name: 'Approve once', exact: true }).waitFor();
  await page.locator('#stop-turn').click();
  await page.waitForFunction(() => document.querySelector('#chat-status').textContent.includes('Stopped'));
  assert.equal(await page.getByRole('button', { name: 'Approve once', exact: true }).isEnabled().catch(() => false), false);
  assert.deepEqual(errors, []);
  console.log('PASS: mobile permission selection, full approval input, reload/replay, approve once, autonomous consent, effective permission recovery; loopback listener and HTTP verified.');
} finally {
  await browser?.close();
  for (const [id] of server.sessions.active) { const row = server.sessions.store.raw(id); await server.sessions.stop(row.owner, row.workspace_id, id); }
  await Promise.all([...server.sessions.active.values()].map((entry) => entry.work));
  server.closeAllConnections(); await new Promise((done) => server.close(done)); await server.sessions.close(); await fake.cleanup(); await rm(directory, { recursive: true, force: true });
}
