// M3 browser journey suite for the Relay PWA (browser-emulated phone, NOT physical-phone acceptance).
//
//   node pwa/test/ui/journeys.mjs [--only <case-id-prefix>] [--out <dir>]
//
// Needs RELAY_PLAYWRIGHT_MODULE (externally installed Playwright, same as pwa/test/session-browser*.mjs).
// Every case runs against the REAL createRelayServer with synthetic workspaces and injected fixtures (see
// fixture-server.mjs). Each case records a video, a Playwright trace and screenshots into <out>/<case-id>/,
// and the run writes <out>/../test-results.json with PASS/FAIL per case.
import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ACCESS_KEY, startFixture } from './fixture-server.mjs';
import { VIEWPORTS, launch, menu, overflow, toChats, toHome } from './lib.mjs';

const args = process.argv.slice(2);
const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const root = path.resolve(flag('--out') || '.relay-sprint-artifacts/run-20261223/M3');
const only = flag('--only');
const browser = await launch();
const results = [];
const PHONE = { width: 390, height: 844 };

// ---------------------------------------------------------------------------------------------------------------
// harness
async function runCase(id, title, body, { viewport = PHONE, env = 'browser-emulated phone', allowConsole = [], offline = false, fixture: fixtureOptions } = {}) {
  if (only && !id.startsWith(only)) return;
  const dir = path.join(root, id);
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  const started = Date.now();
  const fixture = fixtureOptions === null ? null : await startFixture(fixtureOptions || {});
  const phone = viewport.width < 700;
  const context = await browser.newContext({ viewport, deviceScaleFactor: phone ? 2 : 1, isMobile: phone, hasTouch: phone, recordVideo: { dir, size: { width: viewport.width, height: viewport.height } } });
  context.setDefaultTimeout(10000);
  await context.tracing.start({ screenshots: true, snapshots: true });
  const consoleErrors = [], notes = [], shots = [], extraFixtures = [];
  context.on('page', (page) => {
    page.on('console', (message) => { if (message.type() === 'error') consoleErrors.push(message.text()); });
    page.on('pageerror', (error) => consoleErrors.push(`pageerror: ${error.message}`));
  });
  const page = await context.newPage();
  const shot = async (name, target = page) => { const file = path.join(dir, `${name}.png`); await target.screenshot({ path: file }); shots.push(file); };
  const record = { id, title, environment: env, viewport: `${viewport.width}x${viewport.height}`, status: 'PASS' };
  let video;
  try {
    video = page.video();
    const extraFixture = async (options) => { const extra = await startFixture(options); extraFixtures.push(extra); return extra; };
    await body({ extraFixture, page, context, fixture, shot, note: (text) => notes.push(text), base: fixture?.base, dir });
    const unexpected = consoleErrors.filter((text) => !allowConsole.some((pattern) => pattern.test(text)) && !(offline && /ERR_INTERNET_DISCONNECTED|Failed to fetch|NetworkError|ERR_NETWORK_IO_SUSPENDED/.test(text)));
    assert.deepEqual(unexpected, [], `console errors: ${unexpected.join(' | ')}`);
  } catch (error) {
    record.status = 'FAIL';
    record.error = String(error?.stack || error).split('\n').slice(0, 8).join('\n');
    await shot('failure').catch(() => {});
  } finally {
    await context.tracing.stop({ path: path.join(dir, 'trace.zip') }).catch((error) => notes.push(`trace: ${error.message}`));
    await context.close();
    const videoPath = video ? await video.path().catch(() => null) : null;
    const artifacts = { trace: path.join(dir, 'trace.zip'), video: videoPath, screenshots: shots };
    for (const [kind, file] of Object.entries({ trace: artifacts.trace, video: videoPath })) {
      const size = file ? (await stat(file).catch(() => ({ size: 0 }))).size : 0;
      if (!size) { record.status = 'FAIL'; record.error = `${record.error || ''}\nempty ${kind} artifact`.trim(); }
    }
    for (const file of shots) if (!(await stat(file).catch(() => ({ size: 0 }))).size) { record.status = 'FAIL'; record.error = `${record.error || ''}\nempty screenshot ${file}`.trim(); }
    // Closed after the browser context: an open page keeps polling and can hold a spare connection.
    for (const item of [fixture, ...extraFixtures]) await item?.close().catch(() => {});
    Object.assign(record, { durationMs: Date.now() - started, consoleErrors, notes, artifactDir: dir, artifacts: { trace: path.relative(root, artifacts.trace), video: videoPath ? path.relative(root, videoPath) : null, screenshots: shots.map((file) => path.relative(root, file)) } });
    results.push(record);
    console.log(`${record.status}  ${id}  ${title}${record.status === 'FAIL' ? `\n      ${record.error}` : ''}`);
  }
}

const cardFor = (page, name) => page.locator('article.workspace').filter({ has: page.getByRole('heading', { name, exact: true }) });
async function openDemo(page, base) {
  await page.goto(base);
  await cardFor(page, 'demo-portfolio').getByRole('button', { name: 'Open workspace' }).click();
  await page.locator('#new-chat').waitFor();
}
async function startChat(page, text) {
  await page.locator('#new-chat').click();
  await page.locator('#prompt').fill(text);
  await page.getByRole('button', { name: 'Send message' }).click();
}
const intro = (page) => page.locator('#intro-options');
const radio = (page, name) => intro(page).getByRole('radio', { name });
const status = (page, text) => page.locator('#chat-status').filter({ hasText: text }).waitFor({ timeout: 15000 });
async function postBodies(page, pattern = '**/api/workspaces/*/sessions') {
  const bodies = [];
  await page.route(pattern, async (route) => {
    if (route.request().method() === 'POST') bodies.push(JSON.parse(route.request().postData() || '{}'));
    await route.continue();
  });
  return bodies;
}
async function focusStyle(page) {
  return page.evaluate(() => {
    const node = document.activeElement; if (!node) return null;
    const style = getComputedStyle(node);
    const own = style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) >= 2;
    const wrapper = node.matches('textarea') ? node.closest('.composer') : node.closest('.search');
    const ring = wrapper ? getComputedStyle(wrapper) : null;
    return { tag: node.tagName.toLowerCase(), id: node.id, label: (node.getAttribute('aria-label') || node.innerText || node.textContent || '').trim().slice(0, 40), own, ring: Boolean(ring && [ring.borderTopColor, ring.outlineColor].includes('rgb(105, 228, 208)')) };
  });
}

// ---------------------------------------------------------------------------------------------------------------
await runCase('M3-LOGIN', 'access-key login boundary: redirect, rejection, cookie session, reload, sign out', async ({ page, context, base, shot }) => {
  await page.goto(`${base}/`);
  await page.waitForURL('**/login');
  assert.equal((await page.request.get(`${base}/api/workspaces`)).status(), 401, 'API is closed before login');
  await shot('login');
  await page.locator('#access-key').fill('not-the-key');
  await page.locator('#login-submit').click();
  await page.locator('#login-error').filter({ hasText: 'not accepted' }).waitFor();
  await shot('login-rejected');
  await page.locator('#access-key').fill(ACCESS_KEY);
  await page.locator('#login-submit').click();
  await page.waitForURL(`${base}/`);
  await cardFor(page, 'demo-portfolio').waitFor();
  const cookie = (await context.cookies()).find((item) => item.name.startsWith('__Host-'));
  assert.ok(cookie?.httpOnly && cookie.secure, 'session cookie is HttpOnly and Secure');
  assert.equal(await page.evaluate(() => document.cookie), '', 'cookie is not readable by page scripts');
  await page.reload();
  await cardFor(page, 'demo-portfolio').waitFor();
  await page.locator('#nav-settings').click();
  await page.locator('#settings-body').getByText('Test access key').waitFor();
  await shot('settings-auth');
  await page.getByRole('button', { name: 'Sign out' }).click();
  await page.waitForURL('**/login');
  assert.equal((await page.request.get(`${base}/api/workspaces`)).status(), 401, 'API is closed after sign out');
}, { fixture: { accessKey: true }, allowConsole: [/401/] }); // the 401 is the deliberately rejected key

await runCase('M3-WS-CREATE', 'workspace list, add workspace via folder picker, create folder, recent order', async ({ page, base, shot }) => {
  await page.goto(base);
  await cardFor(page, 'demo-portfolio').waitFor();
  assert.equal(await page.locator('article.workspace').count(), 4);
  await cardFor(page, 'moved-project').getByRole('button', { name: 'Open workspace' }).isDisabled().then((disabled) => assert.ok(disabled, 'unavailable workspace cannot be opened'));
  assert.ok(await cardFor(page, 'moved-project').getByText('Workspace unavailable').isVisible());
  await page.locator('#add-workspace').click();
  await page.getByRole('treeitem', { name: 'alpha-site' }).waitFor();
  await shot('picker');
  await page.locator('#show-folder-creator').click();
  await page.locator('#project-name').fill('fresh-project');
  await shot('picker-create');
  await page.locator('#cancel-folder-creator').click();
  await page.getByRole('treeitem', { name: 'alpha-site' }).click();
  await page.locator('#open-folder').click();
  // A new workspace opens on its first chat; the header names the workspace.
  await page.locator('#chat-workspace').filter({ hasText: 'alpha-site' }).waitFor();
  await shot('opened-new-workspace');
  await toHome(page);
  await cardFor(page, 'alpha-site').waitFor();
  assert.equal(await page.locator('article.workspace h2').first().textContent(), 'alpha-site', 'most recently opened workspace is listed first');
  await cardFor(page, 'alpha-site').getByText(/Opened/).waitFor();
});

await runCase('M3-PROVIDER-MISSING', 'real not-installed Claude: disabled in picker, labelled in settings, never selected', async ({ page, base, shot }) => {
  const bodies = await postBodies(page);
  await page.goto(base);
  await cardFor(page, 'demo-portfolio').waitFor();
  await page.locator('#nav-settings').click();
  const claude = page.locator('[data-provider="claude"]');
  await claude.waitFor();
  assert.match(await claude.innerText(), /Not installed/);
  assert.equal(await claude.locator('.capabilities').count(), 0, 'no capabilities are shown for an uninstalled provider');
  assert.equal(await page.locator('[data-provider="codex"] .capabilities').count(), 1, 'an installed provider lists its capabilities');
  assert.match(await page.locator('[data-provider="codex"]').innerText(), /Ready/);
  await shot('settings-agents');
  await page.locator('#nav-home').click();
  await cardFor(page, 'demo-portfolio').getByRole('button', { name: 'Open workspace' }).click();
  await page.locator('#new-chat').click();
  const unavailable = intro(page).locator('[data-provider-option="claude"]');
  await unavailable.waitFor();
  assert.equal(await radio(page, /Claude/).count(), 0, 'uninstalled provider cannot be selected');
  assert.match(await unavailable.innerText(), /Not installed/);
  const option = page.locator('#chat-provider option[value="claude"]');
  assert.equal(await option.evaluate((node) => node.disabled), true, 'uninstalled provider option is disabled');
  assert.match(await option.textContent(), /not installed/i);
  await radio(page, /Codex/).waitFor();
  assert.equal(await radio(page, /Codex/).isChecked(), true);
  assert.equal(await page.locator('#chat-provider').inputValue(), 'codex');
  await shot('picker-disabled-claude');
  await unavailable.getByRole('button', { name: /Set up/ }).click();
  assert.match(await page.locator('#provider-setup').innerText(), /Relay does not install it for you/);
  await page.locator('#provider-recheck').click();
  await page.locator('#provider-setup-status').filter({ hasText: 'not installed' }).waitFor();
  await shot('provider-setup');
  await page.locator('#close-provider-setup').click();
  assert.equal(bodies.length, 0, 'nothing was started');
});

await runCase('M3-PROVIDER-ABSENT', 'controller without /api/providers (404) behaves as Codex-only and sends no provider field', async ({ page, context, base, shot }) => {
  await context.route('**/api/providers', (route) => route.fulfill({ status: 404, json: { error: 'Not found.' } }));
  const bodies = await postBodies(page);
  await openDemo(page, base);
  await page.locator('#new-chat').click();
  await radio(page, 'GPT Test').waitFor();
  assert.equal(await intro(page).getByRole('radiogroup', { name: 'Provider' }).count(), 0, 'no provider selector without the API');
  assert.match(await page.locator('#agent-chip-text').textContent(), /Codex · GPT Test · low/);
  await page.locator('#prompt').fill('hello without providers');
  await page.getByRole('button', { name: 'Send message' }).click();
  await status(page, 'Completed');
  assert.equal(bodies.length, 1);
  assert.equal('provider' in bodies[0], false, 'legacy body has no provider key');
  assert.match(await page.locator('#agent-chip').innerText(), /GPT Test · low/i);
  await toHome(page);
  await page.locator('#nav-settings').click();
  await page.getByText('This controller offers Codex only').waitFor();
  await shot('settings-codex-only');
}, { allowConsole: [/404/] });

await runCase('M3-PROVIDER-READY', 'provider selection UI against a contract stub: model, effort, provider in request, tool and blocked-approval rows', async ({ page, base, shot, note }) => {
  note('Claude here is a contract-shaped test double (fixture-server claude:"ready-stub"). It proves UI behaviour only, not a real Claude run.');
  const bodies = await postBodies(page);
  await openDemo(page, base);
  await page.locator('#new-chat').click();
  const choices = (name) => intro(page).getByRole('radiogroup', { name }).locator('label').allInnerTexts();
  await radio(page, /Claude/).check();
  assert.deepEqual(await choices('Model'), ['Account default', 'Sonnet']);
  await radio(page, 'Sonnet').check();
  assert.deepEqual(await choices('Effort'), ['Default', 'Low', 'Medium', 'High']);
  await radio(page, 'Low').check();
  assert.equal(await radio(page, 'Low').evaluate((node) => node === document.activeElement), true, 'redrawing the options keeps keyboard focus');
  await shot('picker-claude');
  assert.match(await page.locator('#agent-chip-text').textContent(), /Claude Code · Sonnet · low/);
  assert.match(await page.locator('#codex-access-note').innerText(), /Claude Code runs on the VM as your user/);
  assert.match(await page.locator('#codex-access-note').innerText(), /anything that needs approval is denied/);
  await page.locator('#prompt').fill('make a change please');
  await page.getByRole('button', { name: 'Send message' }).click();
  await status(page, 'Completed');
  assert.equal(bodies[0].provider, 'claude'); assert.equal(bodies[0].model, 'sonnet'); assert.equal(bodies[0].effort, 'low');
  const group = page.locator('.tool-group');
  await group.locator('summary').filter({ hasText: '2 actions · 1 blocked' }).waitFor();
  const denied = group.locator('.tool-denied');
  assert.ok(await denied.isVisible(), 'a blocked action is visible while the group is closed');
  assert.match(await denied.innerText(), /Bash blocked[\s\S]*rm -rf build[\s\S]*Denied/);
  assert.equal(await page.getByRole('button', { name: /^(allow|deny|approve)/i }).count(), 0, 'no approval buttons: the controller cannot accept an answer');
  await group.locator('summary').click();
  assert.equal(await group.locator('.tool-steps li').first().innerText().then((text) => /done/.test(text) && /Edit/.test(text)), true);
  assert.match(await group.locator('.tool-steps li').nth(1).innerText(), /Bash blocked[\s\S]*rm -rf build/);
  assert.equal(await page.locator('.message.assistant .message-author').first().innerText().then((text) => /CLAUDE CODE/i.test(text)), true);
  await shot('claude-run');
  await page.locator('#back-to-chats').click();
  await page.getByRole('button', { name: /make a change please/ }).waitFor();
  assert.match(await page.locator('.conversation-row').first().innerText(), /claude code/i);
  await page.locator('.conversation-row').first().click();
  await page.locator('#agent-chip').click();
  assert.equal(await page.locator('#chat-provider').evaluate((node) => node.disabled), true, 'an existing conversation keeps its provider');
  assert.equal(await page.locator('#sheet-options').getByRole('radiogroup', { name: 'Provider' }).count(), 0, 'and is not offered another one');
  assert.match(await page.locator('#sheet-options').innerText(), /This chat stays with Claude Code/);
  await page.locator('#close-model-settings').click();
}, { fixture: { claude: 'ready-stub' } });

await runCase('M3-CODEX-RUN', 'run lifecycle: working status with timestamps, return to task, stop, completion', async ({ page, fixture, base, shot }) => {
  await openDemo(page, base);
  await startChat(page, 'please hold for a moment');
  await status(page, 'Working on VM');
  await page.locator('.message.user .message-time').waitFor();
  assert.equal(await page.locator('.message.user .message-content').first().innerText(), 'please hold for a moment', 'timestamp is outside the message text');
  assert.equal(await page.getByText('Codex is working', { exact: true }).count(), 1);
  await shot('running');
  await menu(page, 'menu-session');
  assert.match(await page.locator('#session-details').innerText(), /Last event\s+\d/);
  assert.match(await page.locator('#chat-updated').innerText(), /^\d/);
  await menu(page, 'files-tab');
  await page.locator('#active-task').waitFor();
  assert.match(await page.locator('#active-task').innerText(), /Task running/);
  await shot('running-elsewhere');
  await page.locator('#return-task').click();
  await status(page, 'Working on VM');
  assert.equal(await page.locator('#active-task').isVisible(), false, 'banner hides once the task is open');
  const stop = page.locator('#stop-turn');
  assert.ok((await stop.boundingBox()).height >= 44, 'Stop is a full-size touch target');
  await stop.click();
  await status(page, 'Stopped');
  assert.equal(fixture.state.interrupts, 1);
  assert.equal(await page.locator('#prompt').isEnabled(), true, 'composer is usable after stop');
  await page.locator('#prompt').fill('now finish quickly');
  await page.locator('#prompt').press('Control+Enter');
  await status(page, 'Completed');
  assert.equal(await page.locator('#jump-latest').isVisible(), false);
  await shot('completed');
});

await runCase('M3-JUMP-LATEST', 'latest button floats over the message list without moving the chat', async ({ page, fixture, base, shot }) => {
  await openDemo(page, base);
  await startChat(page, 'hold for a long answer');
  await status(page, 'Working on VM');
  fixture.emit({ type: 'delta', itemId: 'a-1', text: Array.from({ length: 30 }, (_, i) => `\n\nParagraph ${i + 1}: enough text to wrap and make the conversation scroll on a phone screen.`).join('') });
  await page.getByText('Paragraph 30:').waitFor();
  const list = page.locator('#message-list'), jump = page.locator('#jump-latest');
  const boxes = () => Promise.all(['#message-list', '.message.assistant', '#composer'].map((selector) => page.locator(selector).first().boundingBox()));
  await list.evaluate((node) => { node.scrollTop = node.scrollHeight; });
  await jump.waitFor({ state: 'hidden' });
  await list.evaluate((node) => { node.scrollTop = Math.round(node.scrollHeight / 3); });
  await jump.waitFor();
  const shown = await boxes(), button = await jump.boundingBox();
  await shot('latest-shown');
  // Hide it without scrolling, so both measurements are taken at the same scroll position.
  await jump.evaluate((node) => { node.style.display = 'none'; });
  const hidden = await boxes();
  await jump.evaluate((node) => { node.style.display = ''; });
  assert.deepEqual(shown, hidden, 'showing the button does not move or resize anything');
  const [area, , composer] = shown;
  assert.ok(button.x >= area.x && button.y >= area.y && button.x + button.width <= area.x + area.width && button.y + button.height <= area.y + area.height, 'button lies inside the message list');
  assert.ok(button.y + button.height <= composer.y, 'button does not cover the composer');
  assert.ok(button.height >= 44, 'full-size touch target');
  assert.equal(await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest('button')?.id, { x: button.x + button.width / 2, y: button.y + button.height / 2 }), 'jump-latest', 'button is on top');
  await jump.click();
  await jump.waitFor({ state: 'hidden' });
  assert.ok(await list.evaluate((node) => node.scrollHeight - node.scrollTop - node.clientHeight < 2), 'returns to the bottom');
  fixture.finish();
  await status(page, 'Completed');
});

await runCase('M3-RECOVERY-STATE', 'uncertain session shows recovery controls and blocks new work (stubbed controller response)', async ({ page, context, base, shot, note }) => {
  note('Session and event responses are stubbed at the network layer to reach an UNCERTAIN state deterministically; recovery semantics themselves are covered by pwa/test/session-*.test.mjs.');
  const now = Date.now();
  const session = { id: 'aaaaaaaa-1111-2222-3333-444444444444', requestKey: 'k', workspaceId: 'ws-demo', provider: 'codex', threadId: null, state: 'UNCERTAIN', phase: 'recovery', reason: 'Relay cannot prove the task stopped. New tasks and handoffs are blocked.', createdAt: now - 300000, updatedAt: now - 1000, lastEventId: 1, generation: 1, eventsExpired: false };
  await context.route('**/api/workspaces/ws-demo/sessions', (route) => route.request().method() === 'GET' ? route.fulfill({ json: { sessions: [session] } }) : route.continue());
  await context.route(`**/api/workspaces/ws-demo/sessions/${session.id}`, (route) => route.fulfill({ json: { session } }));
  await context.route(`**/api/workspaces/ws-demo/sessions/${session.id}/events*`, (route) => route.fulfill({ status: 200, headers: { 'Content-Type': 'text/event-stream' }, body: `id: 1\nevent: status\ndata: ${JSON.stringify({ state: 'UNCERTAIN', phase: 'recovery', reason: session.reason })}\n\n` }));
  await page.goto(base);
  await cardFor(page, 'demo-portfolio').getByText('Needs recovery').waitFor();
  await cardFor(page, 'demo-portfolio').getByRole('button', { name: 'Open workspace' }).click();
  await page.locator('#active-task').filter({ hasText: 'needs recovery' }).waitFor();
  await shot('workspace-needs-recovery');
  await page.locator('.session-row.attention').click();
  await page.locator('#session-recovery').waitFor();
  assert.match(await page.locator('#recovery-message').innerText(), /cannot prove/);
  for (const id of ['#recover-recheck', '#recover-terminate']) assert.ok((await page.locator(id).boundingBox()).height >= 44, `${id} is a full-size touch target`);
  assert.equal(await page.locator('#stop-turn').isVisible(), false, 'no Stop for an uncertain task');
  assert.equal(await page.locator('#prompt').isDisabled(), true, 'composer blocked while uncertain');
  assert.equal(await page.locator('#composer').isVisible(), false, 'recovery takes the place of the composer');
  await status(page, 'uncertain');
  await shot('recovery');
  const actions = [];
  await context.route('**/recovery', (route) => { actions.push(route.request().postDataJSON().action); return route.fulfill({ json: { session } }); });
  await page.locator('#recover-terminate').click();
  await page.locator('#confirm-cancel').click();
  assert.deepEqual(actions, [], 'terminating needs a confirmation');
  await page.locator('#recover-recheck').click();
  await page.waitForRequest(/\/events/);
  assert.deepEqual(actions, ['recheck'], 'recheck does not');
  await page.locator('#session-recovery').waitFor();
  await page.locator('#recover-terminate').click();
  await page.locator('#confirm-accept').click();
  await page.waitForRequest(/\/events/);
  assert.deepEqual(actions, ['recheck', 'terminate']);
});

await runCase('M3-RELOAD', 'reload keeps the running task, the chosen tab and the recent-workspace order', async ({ page, base, shot }) => {
  await openDemo(page, base);
  await startChat(page, 'hold while I reload');
  await status(page, 'Working on VM');
  await page.reload();
  await status(page, 'Working on VM');
  assert.equal(await page.locator('.message.user .message-content').filter({ hasText: 'hold while I reload' }).count(), 1);
  await shot('after-reload-running');
  await toHome(page);
  await page.locator('#nav-settings').click();
  await page.locator('#settings-body .setting-card').first().waitFor();
  await page.reload();
  await page.locator('#settings-screen').waitFor({ state: 'visible' });
  await page.locator('#settings-body .setting-card').first().waitFor();
  await page.locator('#nav-home').click();
  await cardFor(page, 'demo-portfolio').getByRole('button', { name: 'Open workspace' }).click();
  await menu(page, 'files-tab');
  await page.getByRole('treeitem', { name: 'README.md' }).waitFor();
  await page.reload();
  await page.getByRole('treeitem', { name: 'README.md' }).waitFor();
  assert.equal(await page.locator('#panel-title').innerText(), 'Files');
  assert.equal(await page.locator('#files-tab').getAttribute('aria-current'), null, 'the menu marks the view when it opens');
  await page.locator('#panel-menu-button').click();
  assert.equal(await page.locator('#files-tab').getAttribute('aria-current'), 'page', 'view restored');
  await page.locator('#close-workspace-menu').click();
  await shot('after-reload-files');
});

await runCase('M3-OFFLINE', 'offline banner, pill, stale list, chat reconnect and recovery of live data', async ({ page, context, base, shot }) => {
  await page.goto(base);
  await cardFor(page, 'demo-portfolio').waitFor();
  await page.locator('#conn-pill[data-state="ok"]').waitFor();
  await context.setOffline(true);
  await page.locator('#net-banner').waitFor({ state: 'visible' });
  assert.match(await page.locator('#net-banner').innerText(), /Offline\. Showing data from/);
  assert.equal(await page.locator('#conn-pill').getAttribute('data-state'), 'offline');
  await page.locator('#health-strip').click();
  await page.locator('#refresh-home').click();
  await page.locator('#sync-line').filter({ hasText: 'Offline data from' }).waitFor({ state: 'visible' });
  await page.locator('#setup-list').filter({ hasText: 'Offline' }).waitFor();
  await page.locator('#close-connection').click();
  await page.locator('.stale-note').waitFor();
  assert.ok(await cardFor(page, 'demo-portfolio').isVisible(), 'last known workspaces stay visible');
  await shot('home-offline');
  await context.setOffline(false);
  await page.locator('#net-banner').waitFor({ state: 'hidden' });
  await page.locator('#conn-pill[data-state="ok"]').waitFor();
  await page.locator('.stale-note').waitFor({ state: 'detached' });
  await cardFor(page, 'demo-portfolio').getByRole('button', { name: 'Open workspace' }).click();
  await startChat(page, 'hold across a network drop');
  await status(page, 'Working on VM');
  await context.setOffline(true);
  await status(page, 'Offline');
  assert.equal(await page.locator('#chat-status').getAttribute('data-state'), 'warn');
  await shot('chat-offline');
  await context.setOffline(false);
  await status(page, 'Working on VM');
  await page.locator('#net-banner').waitFor({ state: 'hidden' });
  await shot('chat-reconnected');
}, { offline: true });

await runCase('M3-FILES-DIFF', 'changes list, diff and file views, protected file, file tree and large-line containment', async ({ page, base, shot }) => {
  await openDemo(page, base);
  assert.equal(await page.locator('#change-count').innerText(), '3', 'the Git button carries the real count');
  await page.locator('#git-status').click();
  await page.locator('.change-row').first().waitFor();
  assert.equal(await page.locator('.change-row').count(), 3);
  assert.ok(await page.locator('.change-row').nth(2).isDisabled(), 'protected file cannot be opened');
  assert.match(await page.locator('.change-row').nth(2).innerText(), /Protected/);
  await page.locator('.change-row').first().click();
  await page.locator('#file-content').filter({ hasText: '+export const title = "Hello"' }).waitFor();
  assert.match(await page.locator('#file-context').innerText(), /\+1[\s\S]*−1/, 'counted from the diff on screen');
  assert.equal(await page.locator('.code-line--add').innerText().then((text) => text.replace(/\s+/g, ' ').trim()), '+ export const title = "Hello";');
  await shot('diff');
  await page.locator('#show-file').click();
  await page.locator('#file-content').filter({ hasText: 'subtitle' }).waitFor();
  const dims = await page.locator('#file-content').evaluate((node) => ({ client: node.clientWidth, scroll: node.scrollWidth }));
  assert.ok(dims.scroll > dims.client, 'long lines scroll inside the viewer');
  assert.ok((await overflow(page)).scrollWidth <= (await overflow(page)).clientWidth, 'viewer does not widen the page');
  await page.locator('#close-file').click();
  await menu(page, 'files-tab');
  await page.getByRole('treeitem', { name: 'src' }).click();
  assert.equal(await page.getByRole('treeitem', { name: 'src' }).evaluate((node) => node === document.activeElement), true, 'opening a folder keeps focus on it');
  await page.getByRole('treeitem', { name: 'app.js' }).waitFor();
  await page.getByRole('treeitem', { name: 'app.js' }).click();
  await page.locator('#file-content').filter({ hasText: 'subtitle' }).waitFor();
  await shot('file-tree-viewer');
  await page.keyboard.press('Escape');
  await menu(page, 'status-tab');
  await page.locator('#status-body').getByText('Git and changes').waitFor();
  assert.match(await page.locator('#status-body').innerText(), /Changed files\s*3/);
  await shot('status');
});

await runCase('M3-EMPTY-ERROR', 'welcome/empty state, controller error with retry, no-changes state', async ({ page, base, fixture, extraFixture, shot }) => {
  const empty = await extraFixture({ empty: true });
  const broken = await extraFixture({ failWorkspaces: true });
  await page.goto(empty.base);
  await page.getByRole('heading', { name: 'Welcome to Relay' }).waitFor();
  assert.match(await page.locator('#workspace-list').innerText(), /No workspaces are registered on this VM yet/);
  assert.match(await page.locator('#workspace-list').innerText(), /without connecting an agent first/);
  await page.getByRole('button', { name: 'Choose a folder' }).waitFor();
  await shot('welcome');
  const strip = page.locator('#health-strip');
  assert.match(await strip.getAttribute('aria-label'), /0 workspaces ready/, 'a genuinely empty list is zero');
  // Held open, so the state before the first answer can be read.
  let release;
  const held = new Promise((done) => { release = done; });
  await page.route('**/api/workspaces', async (route) => { await held; await route.continue(); }, { times: 1 });
  await page.goto(broken.base);
  await strip.getByText('Checking').waitFor();
  assert.doesNotMatch(await strip.getAttribute('aria-label'), /\d+ workspaces? ready/, 'no count before the list is read');
  release();
  await page.locator('.error-state').waitFor();
  assert.match(await page.locator('.error-state').innerText(), /unavailable/i);
  await strip.getByText('Unknown').waitFor();
  assert.match(await strip.getAttribute('aria-label'), /Workspace count unavailable/);
  assert.doesNotMatch(await strip.innerText(), /ready/, 'a failed read is not zero');
  await strip.click();
  assert.match(await page.locator('#setup-list').innerText(), /Workspaces\s+Unknown/);
  assert.doesNotMatch(await page.locator('#setup-list').innerText(), /0 ready|None yet/);
  await page.locator('#close-connection').click();
  await shot('error');
  broken.state.failWorkspaces = false;
  await page.getByRole('button', { name: 'Try again' }).click();
  await cardFor(page, 'demo-portfolio').waitFor();
  assert.match(await strip.getAttribute('aria-label'), /3 workspaces ready/);
  fixture.state.noChanges = true;
  await page.goto(base);
  await cardFor(page, 'demo-portfolio').getByRole('button', { name: 'Open workspace' }).click();
  await menu(page, 'changes-tab');
  await page.getByRole('heading', { name: 'No changed files' }).waitFor();
  await toHome(page);
  await cardFor(page, 'scratch-notes').getByRole('button', { name: 'Open workspace' }).click();
  await menu(page, 'changes-tab');
  await page.getByRole('heading', { name: 'Git is not set up' }).waitFor();
  await shot('no-git');
}, { allowConsole: [/400/] }); // the broken-controller fixture answers 400 on purpose

for (const viewport of VIEWPORTS) {
  await runCase(`M3-OVERFLOW-${viewport.name}`, `no horizontal overflow across every screen at ${viewport.width}px`, async ({ page, base, shot, note }) => {
    const bad = [];
    const check = async (label) => { const metrics = await overflow(page); if (metrics.scrollWidth > metrics.clientWidth || metrics.bodyScroll > metrics.clientWidth) bad.push(`${label}: ${JSON.stringify(metrics)}`); };
    await page.goto(base);
    await cardFor(page, 'demo-portfolio').waitFor();
    await check('home');
    await shot('home');
    await page.locator('#health-strip').click(); await check('connection details'); await page.locator('#close-connection').click();
    await page.locator('#nav-settings').click();
    await page.locator('#settings-body .setting-card').nth(4).waitFor();
    await check('settings');
    await shot('settings');
    await page.locator('#nav-home').click();
    await page.locator('#add-workspace').click();
    await page.getByRole('treeitem', { name: 'alpha-site' }).waitFor();
    await check('folder picker');
    await page.locator('#close-workspace-creator').click();
    await cardFor(page, 'an-extraordinarily-long-workspace-name-without-spaces-0123456789-abcdefghij').getByRole('button', { name: 'Open workspace' }).click();
    await page.locator('#workspace-name').filter({ hasText: 'an-extraordinarily' }).waitFor();
    await check('workspace chats (long name)');
    await shot('workspace-long-name');
    await menu(page, 'changes-tab'); await page.locator('.change-row').first().waitFor(); await check('changes');
    await menu(page, 'files-tab'); await page.getByRole('treeitem', { name: 'README.md' }).waitFor(); await check('files');
    await menu(page, 'status-tab'); await page.locator('#status-body .status-card').first().waitFor(); await check('status');
    await page.locator('#panel-menu-button').click(); await check('overflow menu'); await page.locator('#chats-tab').click();
    await page.locator('#workspace-switch').click(); await check('switcher'); await page.locator('#close-switcher').click();
    await page.locator('#new-chat').click(); await radio(page, 'GPT Test').waitFor(); await check('new chat');
    await toChats(page);
    await startChat(page, 'show me the long output');
    await status(page, 'Completed');
    await check('chat with long unbroken output');
    await shot('chat-long-output');
    await page.locator('#agent-chip').click();
    await check('agent dialog');
    await page.locator('#close-model-settings').click();
    await page.locator('#review-changes').click();
    await page.locator('.change-row').first().click();
    await page.locator('#file-content').filter({ hasText: 'Hello' }).waitFor();
    await check('diff dialog');
    await shot('diff-dialog');
    assert.deepEqual(bad, [], `horizontal overflow at ${viewport.width}px`);
    note(`checked 15 screens at ${viewport.width}x${viewport.height}`);
  }, { viewport: { width: viewport.width, height: viewport.height } });
}

await runCase('M3-OVERFLOW-login', 'login page has no horizontal overflow at 360px', async ({ page, base, shot }) => {
  await page.goto(`${base}/login`);
  const metrics = await overflow(page);
  assert.ok(metrics.scrollWidth <= metrics.clientWidth, JSON.stringify(metrics));
  await shot('login-360');
}, { viewport: { width: 360, height: 740 }, fixture: { accessKey: true } });

await runCase('M3-FOCUS-ORDER', 'keyboard focus order and visible focus indicators (home, workspace, composer)', async ({ page, base, shot }) => {
  await page.goto(base);
  await cardFor(page, 'demo-portfolio').waitFor();
  const stops = [];
  for (let index = 0; index < 14; index += 1) {
    await page.keyboard.press('Tab');
    const info = await focusStyle(page);
    stops.push(info);
    if (index === 0) await shot('first-focus');
  }
  const names = stops.map((stop) => stop.id || stop.label);
  assert.equal(stops[0].label, 'Skip to content');
  const order = ['conn-pill', 'nav-settings', 'add-workspace', 'search-workspaces', 'health-strip'].map((id) => names.indexOf(id));
  assert.ok(order.every((value, index) => value > 0 && (!index || order[index - 1] < value)), `home order ${names.join(' > ')}`);
  assert.ok(stops.some((stop) => /^Open workspace /.test(stop.label)), 'reaches the workspace rows');
  const hidden = stops.filter((stop) => stop.tag !== 'body' && !stop.own && !stop.ring);
  assert.deepEqual(hidden.map((stop) => stop.label), [], 'every focused control shows a visible focus indicator');
  await cardFor(page, 'demo-portfolio').getByRole('button', { name: 'Open workspace' }).click();
  await page.locator('#new-chat').click();
  await page.locator('#prompt').focus();
  const composer = await focusStyle(page);
  assert.ok(composer.ring, 'composer focus ring is visible');
  await shot('composer-focus');
  await page.locator('#chat-menu-button').focus();
  await page.keyboard.press('Enter');
  await page.locator('#workspace-menu').waitFor();
  assert.equal(await page.evaluate(() => document.activeElement.closest('dialog')?.id), 'workspace-menu', 'focus moves into the menu');
  for (let index = 0; index < 20; index += 1) {
    await page.keyboard.press('Tab');
    assert.notEqual(await page.evaluate(() => document.activeElement === document.body ? 'browser' : document.activeElement.closest('dialog')?.id || 'page'), 'page', 'focus never reaches the page behind the menu');
  }
  await page.keyboard.press('Escape');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'chat-menu-button', 'Escape returns focus to the button that opened it');
  await page.keyboard.press('Enter');
  await page.locator('#files-tab').focus();
  await page.keyboard.press('Enter');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'panel-title', 'a new view receives focus on its heading');
});

await runCase('M3-TOUCH-TARGETS', 'controls are at least 44px and have accessible names on every screen', async ({ page, base, shot }) => {
  const offenders = [];
  const audit = async (label) => {
    const found = await page.evaluate(() => {
      const out = [];
      for (const node of document.querySelectorAll('button, a[href], select, input:not([type=file]):not([type=hidden]), summary, [role=treeitem], textarea')) {
        const box = node.getBoundingClientRect(); const style = getComputedStyle(node);
        if (!box.width || !box.height || style.visibility === 'hidden' || node.closest('[hidden], dialog:not([open])') || node.closest('.sr-only') || node.classList.contains('skip-link')) continue;
        // A radio is the whole labelled row; its visible circle is not the target.
        if (node.type === 'radio') { const label = node.closest('label').getBoundingClientRect(); if (label.height < 43.5 || label.width < 43.5) out.push(`radio ${node.name} ${Math.round(label.width)}x${Math.round(label.height)}`); continue; }
        if (node.closest('.search')) { if (node.closest('.search').getBoundingClientRect().height < 43.5) out.push('search field'); continue; }
        if (node.closest('.message-content') || node.classList.contains('codex-link') || node.closest('.reasoning-summary')) continue;
        const name = (node.getAttribute('aria-label') || node.innerText || node.textContent || node.getAttribute('title') || node.labels?.[0]?.textContent || '').trim();
        if (box.height < 43.5 || box.width < 43.5) out.push(`${node.tagName.toLowerCase()}#${node.id || node.className} "${name.slice(0, 24)}" ${Math.round(box.width)}x${Math.round(box.height)}`);
        if (!name) out.push(`UNNAMED ${node.tagName.toLowerCase()}#${node.id || node.className}`);
      }
      return out;
    });
    for (const item of found) offenders.push(`${label}: ${item}`);
  };
  await page.goto(base); await cardFor(page, 'demo-portfolio').waitFor(); await audit('home');
  await page.locator('#health-strip').click(); await audit('connection details'); await page.locator('#close-connection').click();
  await page.locator('#nav-settings').click(); await page.locator('#settings-body .setting-card').nth(4).waitFor(); await audit('settings');
  await page.locator('#nav-home').click();
  await cardFor(page, 'demo-portfolio').getByRole('button', { name: 'Open workspace' }).click();
  await page.locator('#new-chat').waitFor(); await audit('workspace');
  await menu(page, 'changes-tab'); await page.locator('.change-row').first().waitFor(); await audit('changes');
  await menu(page, 'files-tab'); await page.getByRole('treeitem', { name: 'README.md' }).waitFor(); await audit('files');
  await menu(page, 'status-tab'); await page.locator('#status-body .status-card').first().waitFor(); await audit('status');
  await page.locator('#panel-menu-button').click(); await audit('overflow menu'); await page.locator('#chats-tab').click();
  await page.locator('#workspace-switch').click(); await audit('switcher'); await page.locator('#close-switcher').click();
  await page.locator('#new-chat').click(); await radio(page, 'GPT Test').waitFor(); await audit('new chat'); await toChats(page);
  await startChat(page, 'hold for the audit');
  await status(page, 'Working on VM'); await audit('chat running');
  await page.locator('#stop-turn').click(); await status(page, 'Stopped'); await audit('chat stopped');
  await page.locator('#agent-chip').click(); await audit('agent dialog'); await page.locator('#close-model-settings').click();
  await page.locator('#add-menu').click(); await audit('add menu'); await page.locator('#close-composer-menu').click();
  await shot('audit-done');
  assert.deepEqual(offenders, [], 'touch targets / names');
});

await runCase('M3-SERVICE-WORKER', 'service worker registers, caches only the public shell, serves offline launch, offers a user-applied update', async ({ page, context, base, shot, note }) => {
  // A tiny pass-through proxy lets this case ship a "new version" of /service-worker.js without editing files.
  let version = 'a';
  const upstream = new URL(base);
  const proxy = createServer((req, res) => {
    const forward = httpRequest({ host: upstream.hostname, port: upstream.port, path: req.url, method: req.method, headers: req.headers }, (answer) => {
      if (req.url === '/service-worker.js' && version === 'b') {
        const chunks = []; answer.on('data', (chunk) => chunks.push(chunk));
        answer.on('end', () => { const body = Buffer.concat(chunks).toString().replace("'relay-shell-v2-1'", "'relay-shell-v2-2'"); const headers = { ...answer.headers }; delete headers['content-length']; res.writeHead(200, headers); res.end(body); });
        return;
      }
      res.writeHead(answer.statusCode, answer.headers); answer.pipe(res);
    });
    req.pipe(forward);
  });
  await new Promise((done) => proxy.listen(0, '127.0.0.1', done));
  const origin = `http://127.0.0.1:${proxy.address().port}`;
  try {
    await page.goto(origin);
    await cardFor(page, 'demo-portfolio').waitFor();
    await page.evaluate(async () => { await navigator.serviceWorker.ready; });
    await page.reload();
    assert.equal(await page.evaluate(() => Boolean(navigator.serviceWorker.controller)), true, 'worker controls the page after reload');
    const manifest = await (await page.request.get(`${origin}/manifest.webmanifest`)).json();
    assert.equal(manifest.display, 'standalone'); assert.equal(manifest.start_url, '/');
    assert.ok(manifest.icons.some((icon) => icon.sizes === '192x192') && manifest.icons.some((icon) => icon.sizes === '512x512') && manifest.icons.some((icon) => icon.purpose === 'maskable'), 'installable icon set');
    for (const icon of manifest.icons) { const response = await page.request.get(origin + icon.src); assert.equal(response.status(), 200); assert.ok((await response.body()).length > 500, `${icon.src} has content`); }
    await page.evaluate(() => fetch('/api/workspaces').then((r) => r.json()));
    await page.evaluate(() => fetch('/api/providers').then((r) => r.json()));
    const cached = await page.evaluate(async () => { const out = []; for (const name of await caches.keys()) for (const request of await (await caches.open(name)).keys()) out.push(new URL(request.url).pathname); return out; });
    assert.ok(['/app.js', '/ui.js', '/icons.js', '/tokens.css', '/styles.css'].every((file) => cached.includes(file)), `shell cached: ${cached.join(',')}`);
    assert.deepEqual(cached.filter((item) => item.startsWith('/api') || item.includes('login')), [], 'no private/API responses are cached');
    note(`cached shell entries: ${cached.length}`);
    await context.setOffline(true);
    await page.reload();
    await page.locator('#net-banner').waitFor({ state: 'visible' });
    assert.equal(await page.title(), 'Relay');
    assert.equal(await page.locator('#conn-pill').getAttribute('data-state'), 'offline');
    await page.locator('.error-state').waitFor();
    await shot('offline-launch');
    await context.setOffline(false);
    await page.reload();
    await cardFor(page, 'demo-portfolio').waitFor();
    // update flow
    version = 'b';
    await page.evaluate(async () => { const registration = await navigator.serviceWorker.getRegistration(); await registration.update(); });
    await page.locator('#update-banner').waitFor({ state: 'visible', timeout: 15000 });
    assert.equal(await page.evaluate(async () => Boolean((await navigator.serviceWorker.getRegistration()).waiting)), true, 'new worker waits until the user agrees');
    await shot('update-banner');
    await page.locator('#nav-settings').click();
    await page.locator('#settings-body .setting-card').first().waitFor();
    assert.match(await page.locator('#settings-body').innerText(), /Update waiting/);
    const reloaded = page.waitForEvent('load');
    await page.locator('#apply-update').click();
    await reloaded;
    await page.waitForFunction(async () => (await caches.keys()).includes('relay-shell-v2-2'), null, { timeout: 15000 });
    const names = await page.evaluate(() => caches.keys());
    assert.ok(!names.includes('relay-shell-v2-1'), `old cache removed: ${names.join(',')}`);
  } finally { proxy.close(); }
}, { offline: true, allowConsole: [/ERR_INTERNET_DISCONNECTED/] });

await runCase('M3-SMALL-VIEWPORT', 'composer and status stay reachable on a short viewport (virtual-keyboard stand-in)', async ({ page, base, shot, note }) => {
  note('Headless Chromium cannot open a real software keyboard; this shortens the viewport instead. Real keyboard handling (visualViewport) needs physical-device checks.');
  await page.setViewportSize({ width: 360, height: 480 });
  await openDemo(page, base);
  await startChat(page, 'hold on a short screen');
  await status(page, 'Working on VM');
  const box = await page.locator('#stop-turn').boundingBox();
  const composer = await page.locator('#composer').boundingBox();
  assert.ok(box.y + box.height <= 480 && composer.y + composer.height <= 480, 'stop and composer are inside the visible viewport');
  const list = await page.locator('#message-list').boundingBox();
  assert.ok(list.height >= 60, `message list keeps usable height (${list.height})`);
  await shot('short-viewport');
  await page.locator('#stop-turn').click(); await status(page, 'Stopped');
});

await runCase('M3-PROVIDER-STATES', 'signed out, incompatible, no entitlement and unreadable status each say what is wrong and what to do (stubbed provider answers)', async ({ page, base, shot }) => {
  let claude = {};
  const provider = (over) => ({ id: 'claude', label: 'Claude Code', installed: true, compatible: true, version: '2.1.0', auth: { state: 'signed_in' }, login: { command: 'claude auth login', instructions: 'Open a terminal on the VM and sign in there.' },
    capabilities: { models: [{ id: 'default', label: 'Account default', efforts: ['low'] }], efforts: ['low'], login: 'terminal_instructions', approvals: 'blocked' }, ...over });
  await page.route('**/api/providers*', async (route) => {
    const response = await route.fetch(), body = await response.json();
    return route.fulfill({ json: { ...body, providers: [body.providers.find((item) => item.id === 'codex'), provider(claude)] } });
  });
  const cases = [
    ['signed-out', { auth: { state: 'signed_out' } }, /Sign-in needed/, 'Sign in', /Sign in to Claude[\s\S]*claude auth login/],
    ['incompatible', { compatible: false, version: '1.0.0', auth: { state: 'unknown', detail: 'Relay needs a newer version.' } }, /Update needed/, 'How to update', /Relay needs a newer version\.[\s\S]*v1\.0\.0/],
    ['no-entitlement', { auth: { state: 'no_entitlement', detail: 'This account has no active plan.' } }, /No active plan/, 'Details', /This account has no active plan\./],
  ];
  for (const [index, [name, answer, label, action, explanation]] of cases.entries()) {
    claude = answer;
    if (index) await toHome(page); // a reload returns to the last place, so leave from Home
    await openDemo(page, base);
    await page.locator('#new-chat').click();
    const card = intro(page).locator('[data-provider-option="claude"]');
    await card.waitFor();
    assert.match(await card.innerText(), label);
    assert.equal(await radio(page, /Claude/).count(), 0, `${name}: cannot be selected`);
    await card.getByRole('button', { name: new RegExp(`^${action}`) }).click();
    assert.match(await page.locator('#provider-setup').innerText(), explanation);
    await shot(name);
    await page.keyboard.press('Escape');
    assert.equal(await card.getByRole('button').evaluate((node) => node === document.activeElement), true, `${name}: focus returns to the setup button`);
  }
  // Signing in elsewhere and checking again makes the agent selectable without a reload.
  await intro(page).locator('[data-provider-option="claude"]').getByRole('button').click();
  claude = {};
  await page.locator('#provider-recheck').click();
  await radio(page, /Claude/).waitFor();
  assert.equal(await page.locator('#provider-setup').isVisible(), false);
  // A failed status check is not proof of a problem: the agent stays selectable and is not called ready.
  claude = { auth: { state: 'error', detail: 'The sign-in check timed out.' } };
  await toHome(page);
  await openDemo(page, base);
  await page.locator('#new-chat').click();
  await radio(page, /Claude/).waitFor();
  const option = intro(page).locator('label').filter({ hasText: 'Claude Code' });
  assert.match(await option.innerText(), /The sign-in check timed out\.[\s\S]*Status unchecked/);
  assert.doesNotMatch(await option.innerText(), /Ready/);
  await shot('status-error');
});

await runCase('M3-MENU-REACH', 'every action that left the screen is reachable from the overflow menu; no bottom navigation anywhere', async ({ page, base, shot }) => {
  const bottomNav = async (label) => assert.equal(await page.locator('.app-nav, [role=tablist], nav:visible').count(), 0, `${label}: no bottom navigation`);
  await page.goto(base);
  await cardFor(page, 'demo-portfolio').waitFor(); await bottomNav('home');
  await cardFor(page, 'demo-portfolio').getByRole('button', { name: 'Open workspace' }).click();
  await page.locator('#new-chat').waitFor(); await bottomNav('workspace');
  await startChat(page, 'make something'); await status(page, 'Completed'); await bottomNav('chat');
  await page.locator('#chat-menu-button').click();
  for (const id of ['menu-model', 'menu-session', 'hide-chat', 'chats-tab', 'menu-preview', 'changes-tab', 'files-tab', 'status-tab', 'menu-switch', 'menu-settings']) assert.ok(await page.locator(`#${id}`).isVisible(), `${id} is in the menu`);
  await shot('chat-menu');
  await page.locator('#menu-model').click(); await page.locator('#model-settings-dialog').waitFor(); await page.locator('#close-model-settings').click();
  await menu(page, 'menu-preview'); await page.locator('#preview-port').waitFor(); await page.locator('#close-preview').click();
  for (const [id, title] of [['changes-tab', 'Changes'], ['files-tab', 'Files'], ['status-tab', 'Workspace status']]) {
    await menu(page, id);
    assert.equal(await page.locator('#panel-title').innerText(), title); await bottomNav(title);
    await page.locator('#panel-back').click();
    assert.ok(await page.locator('#message-list').isVisible(), `Back from ${title} returns to the chat`);
  }
  await menu(page, 'menu-session');
  assert.match(await page.locator('#session-details').innerText(), /Provider\s+Codex[\s\S]*State\s+Completed/);
  assert.match(await page.locator('#status-body').innerText(), /Codex has full access as the VM user and can read files such as \.env/, 'disclosure stays in the details');
  await page.locator('#panel-back').click();
  await menu(page, 'menu-settings'); await page.locator('#settings-body .setting-card').first().waitFor();
  await page.locator('#nav-home').click();
  assert.ok(await page.locator('#message-list').isVisible(), 'Back from Settings returns to the chat');
  let hidden = 0;
  await page.route('**/conversations/thread-1', (route) => { if (route.request().method() !== 'DELETE') return route.continue(); hidden += 1; return route.fulfill({ status: 204 }); });
  await menu(page, 'hide-chat'); await page.locator('#confirm-cancel').click(); assert.equal(hidden, 0, 'hiding needs a confirmation');
  await menu(page, 'hide-chat'); await page.locator('#confirm-accept').click();
  await page.locator('#new-chat').waitFor(); assert.equal(hidden, 1);
});

await runCase('M3-HOME-LISTS', 'health strip, connection details, workspace search and filters show only real data', async ({ page, base, shot }) => {
  await page.goto(base);
  await cardFor(page, 'demo-portfolio').waitFor();
  await page.locator('#health-strip r-brand[name="claude"]').waitFor();
  assert.match(await page.locator('#health-strip').getAttribute('aria-label'), /Private connection: Online\. Codex: Ready\. Claude Code: Not installed\. 3 workspaces ready/);
  await page.locator('#health-strip').click();
  assert.match(await page.locator('#connection-sheet').innerText(), /Codex\s+Ready[\s\S]*Not installed[\s\S]*3 ready[\s\S]*Synced/);
  await shot('connection');
  await page.keyboard.press('Escape');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'health-strip', 'focus returns to the strip');
  const names = () => page.locator('article.workspace:visible h2').allInnerTexts();
  const filter = (name) => page.locator('#workspace-filters').getByRole('button', { name }).click();
  await filter('Active'); assert.deepEqual(await names(), []); await page.getByText('No task is running.').waitFor();
  await filter('Recent'); assert.deepEqual(await names(), [], 'nothing was opened on this device yet');
  await filter('All'); assert.equal((await names()).length, 4);
  await page.locator('#search-workspaces').click();
  await page.keyboard.type('NOTES'); assert.deepEqual(await names(), ['scratch-notes']);
  await shot('search');
  await page.locator('#workspace-search').fill('zzz'); await page.getByText('No workspace matches').waitFor();
  await page.keyboard.press('Escape'); assert.equal((await names()).length, 4, 'closing the search clears it');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'search-workspaces');
  await cardFor(page, 'demo-portfolio').getByRole('button', { name: 'Open workspace' }).click();
  await startChat(page, 'hold for the active filter'); await status(page, 'Working on VM');
  await toHome(page);
  await page.locator('#resume-card').waitFor();
  await filter('Active'); assert.deepEqual(await names(), ['demo-portfolio']);
  assert.match(await cardFor(page, 'demo-portfolio').innerText(), /1 running/);
  await filter('Recent'); assert.deepEqual(await names(), ['demo-portfolio']);
  await shot('running-home');
  await page.locator('#resume-task').click(); await status(page, 'Working on VM');
});

await runCase('M3-CHATS-SWITCHER', 'chat search and filters, session state on the row, workspace and chat switcher', async ({ page, fixture, base, shot }) => {
  await openDemo(page, base);
  await startChat(page, 'hold for the switcher'); await status(page, 'Working on VM');
  await page.locator('#back-to-chats').click();
  const row = page.locator('.conversation-row');
  await row.first().waitFor();
  assert.equal(await row.count(), 1, 'a running task and its chat are one row');
  assert.match(await row.innerText(), /Running/);
  const filter = (name) => page.locator('#chat-filters').getByRole('button', { name }).click();
  await filter('Saved'); assert.equal(await row.count(), 0); await page.getByText('No saved chats.').waitFor();
  await filter('Running'); assert.equal(await row.count(), 1);
  await filter('All');
  await page.locator('#search-chats').click(); await page.locator('#chat-search').fill('nothing like this'); await page.getByText('No chat matches').waitFor();
  await page.locator('#close-chat-search').click(); assert.equal(await row.count(), 1);
  await row.click(); await status(page, 'Working on VM');
  fixture.finish(); await status(page, 'Completed');
  await page.locator('#chat-switch').click();
  const sheet = page.locator('#switcher');
  await sheet.locator('.switch-chat[aria-current="page"]').filter({ hasText: 'Landing page tweaks' }).waitFor();
  assert.equal(await sheet.locator('.switch-ws').count(), 3, 'only workspaces that can be opened');
  await shot('switcher');
  await page.locator('#switcher-search').fill('scratch');
  assert.equal(await sheet.locator('.switch-ws').count(), 1);
  await sheet.locator('.switch-ws').click();
  await page.locator('#workspace-name').filter({ hasText: 'scratch-notes' }).waitFor();
  await page.locator('#workspace-switch').click();
  await page.locator('#switcher-new-chat').click();
  await radio(page, 'GPT Test').waitFor();
  assert.match(await page.locator('#chat-workspace').innerText(), /scratch-notes/);
});

await runCase('M3-DRAFTS', 'a draft belongs to its chat and survives navigation and reload; it is cleared once sent', async ({ page, base }) => {
  await openDemo(page, base);
  await startChat(page, 'first message'); await status(page, 'Completed');
  await page.locator('#prompt').fill('half a thought');
  await menu(page, 'files-tab'); await page.locator('#panel-back').click();
  assert.equal(await page.locator('#prompt').inputValue(), 'half a thought', 'kept across Files');
  await page.locator('#back-to-chats').click(); await page.locator('#new-chat').click();
  assert.equal(await page.locator('#prompt').inputValue(), '', 'not carried into another chat');
  await page.locator('#prompt').fill('a new idea');
  await page.locator('#back-to-chats').click(); await page.locator('.conversation-row').first().click();
  await page.waitForFunction(() => document.querySelector('#prompt').value === 'half a thought');
  await page.reload(); await status(page, 'Completed');
  assert.equal(await page.locator('#prompt').inputValue(), 'half a thought', 'kept across a reload');
  await page.getByRole('button', { name: 'Send message' }).click(); await status(page, 'Completed');
  await page.waitForFunction(() => document.querySelector('#prompt').value === '' && !document.querySelector('#prompt').disabled);
  await page.locator('#back-to-chats').click(); await page.locator('#new-chat').click();
  assert.equal(await page.locator('#prompt').inputValue(), 'a new idea');
  const before = (await page.locator('#prompt').boundingBox()).height;
  await page.locator('#prompt').fill('1\n2\n3\n4'); const four = (await page.locator('#prompt').boundingBox()).height;
  await page.locator('#prompt').fill('1\n2\n3\n4\n5\n6\n7'); const seven = (await page.locator('#prompt').boundingBox()).height;
  assert.deepEqual([before, four, seven], [44, 116, 116], 'the field grows to four lines and then scrolls');
});

await runCase('M3-CHAT-LAYOUT', 'one 56px header, idle timeline at least 80% of 390x844, disclosure visible before the first message', async ({ page, base, shot }) => {
  await openDemo(page, base);
  await page.locator('#new-chat').click(); await radio(page, 'GPT Test').waitFor();
  for (const size of [PHONE, { width: 320, height: 568 }]) {
    await page.setViewportSize(size);
    const note = await page.locator('#codex-access-note').boundingBox(), field = await page.locator('#composer').boundingBox();
    assert.match(await page.locator('#codex-access-note').innerText(), /Codex has full access as the VM user and can read files such as \.env/);
    assert.ok(note.y > 56 && note.y + note.height <= field.y && field.y + field.height <= size.height, `disclosure is on screen at ${size.width}x${size.height}`);
  }
  await shot('disclosure-320');
  await page.setViewportSize(PHONE);
  await page.locator('#prompt').fill('make something'); await page.locator('#send-message').click(); await status(page, 'Completed');
  assert.equal(await page.locator('.topbar:visible').count(), 1, 'one header');
  assert.equal((await page.locator('.topbar:visible').boundingBox()).height, 56);
  const list = await page.locator('#message-list').boundingBox();
  assert.ok(list.height / 844 >= 0.8, `idle timeline is ${(list.height / 8.44).toFixed(1)}% of the screen`);
  assert.deepEqual(await page.locator('.message-content p').first().evaluate((node) => { const style = getComputedStyle(node.closest('.message')); return [style.fontSize, style.lineHeight]; }), ['16px', '25px'], 'prose is 16/25');
  await shot('idle-chat');
});

await runCase('M3-TOOL-GROUPS', 'consecutive actions share one card, failures are counted on it, unfinished actions are not called done', async ({ page, fixture, base, shot }) => {
  await openDemo(page, base);
  await startChat(page, 'hold for tools'); await status(page, 'Working on VM');
  const tool = (id, phase, name, summary) => fixture.emit({ type: 'tool', phase, toolUseId: id, name, summary });
  tool('a', 'started', 'Read', 'src/app.js'); tool('a', 'completed');
  tool('b', 'started', 'Bash', 'npm test'); tool('b', 'failed');
  tool('c', 'started', 'Edit', 'src/app.js');
  const groups = page.locator('.tool-group');
  await groups.locator('summary').filter({ hasText: '3 actions · 1 running · 1 failed' }).waitFor();
  assert.equal(await groups.count(), 1);
  assert.equal(await groups.locator('.tool-steps').isVisible(), false, 'details stay closed until asked for');
  fixture.emit({ type: 'delta', itemId: 'text-2', text: 'Something in between.' });
  tool('d', 'started', 'Grep', '<img src=x onerror=alert(1)>'); tool('d', 'completed');
  await groups.nth(1).locator('summary').filter({ hasText: '1 action' }).waitFor();
  await groups.nth(1).locator('summary').click();
  assert.match(await groups.nth(1).innerText(), /Grep[\s\S]*<img src=x onerror=alert\(1\)>/, 'provider text is shown as text');
  fixture.finish(); await status(page, 'Completed');
  await groups.first().locator('summary').click();
  assert.match(await groups.first().locator('li').nth(1).innerText(), /Bash failed\s+npm test/);
  assert.match(await groups.first().locator('li').nth(2).innerText(), /Edit no result recorded/);
  await shot('tool-groups');
});

await runCase('M3-DESKTOP-RAIL', 'desktop rail reaches workspaces, chats, new chat, Settings and home', async ({ page, base, shot }) => {
  await openDemo(page, base);
  const rail = page.locator('#rail');
  assert.equal(await rail.locator('.switch-ws[aria-current="true"]').innerText().then((text) => /demo-portfolio/.test(text)), true);
  await startChat(page, 'from the desktop'); await status(page, 'Completed');
  await rail.locator('.switch-chat[aria-current="page"]').filter({ hasText: 'Landing page tweaks' }).waitFor();
  assert.equal((await page.locator('#rail').boundingBox()).width, 288);
  await shot('rail-chat');
  await page.locator('#rail-new-chat').click(); await radio(page, 'GPT Test').waitFor();
  await rail.locator('.switch-chat').first().click(); await status(page, 'Completed');
  await page.locator('#rail-chats').click(); await page.locator('#new-chat').waitFor();
  await rail.locator('.switch-ws').filter({ hasText: 'scratch-notes' }).click();
  await page.locator('#workspace-name').filter({ hasText: 'scratch-notes' }).waitFor();
  await page.locator('#nav-settings').click(); await page.locator('#settings-body .setting-card').first().waitFor();
  await page.locator('#rail-home').click(); await cardFor(page, 'demo-portfolio').waitFor();
  await shot('rail-home');
}, { viewport: { width: 1280, height: 800 }, env: 'desktop browser' });

// ---------------------------------------------------------------------------------------------------------------
await browser.close();
const passed = results.filter((item) => item.status === 'PASS').length;
const summary = { generatedAt: new Date().toISOString(), environment: 'browser-emulated phone', note: 'Headless Chromium with mobile emulation. This is not physical-phone acceptance.', playwright: '1.64.1', total: results.length, passed, failed: results.length - passed, cases: results };
await mkdir(root, { recursive: true });
await writeFile(path.join(root, 'test-results.json'), `${JSON.stringify(summary, null, 2)}\n`);
console.log(`\n${passed}/${results.length} cases passed. Results: ${path.join(root, 'test-results.json')}`);
// Controller timers can keep the loop alive after every fixture is closed; exit explicitly.
process.exit(passed === results.length ? 0 : 1);
