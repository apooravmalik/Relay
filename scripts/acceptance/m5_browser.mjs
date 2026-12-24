// M5 local rehearsal: Playwright driver for the tester's phone, controlled by m5_rehearsal.py.
//
// Protocol: one JSON request per stdin line {id, op, args}; one JSON reply per stdout line
// {id, ok, result} or {id, ok:false, error}. Everything the tester does goes through the real UI of the
// real controller; page.request is used only for assertions (counting events, probing guards) and
// carries the same cookie as the page. Cookie values are never returned or logged.
//
// Needs RELAY_PLAYWRIGHT_MODULE (an externally installed Playwright, as pwa/test/ui/lib.mjs).
import { createInterface } from 'node:readline';
import { mkdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const DEFAULT_PLAYWRIGHT = '/home/apooravmalik/.npm/_npx/13ab0715f9f30c2e/node_modules/playwright/index.mjs';
const modulePath = process.env.RELAY_PLAYWRIGHT_MODULE || (existsSync(DEFAULT_PLAYWRIGHT) ? DEFAULT_PLAYWRIGHT : null);
if (!modulePath) throw new Error('Set RELAY_PLAYWRIGHT_MODULE to an externally installed Playwright module.');
const { chromium } = await import(pathToFileURL(modulePath).href);
const browser = await chromium.launch({ headless: true, ...(process.env.RELAY_E2E_BROWSER_EXECUTABLE ? { executablePath: process.env.RELAY_E2E_BROWSER_EXECUTABLE } : {}), args: ['--no-sandbox'] });
const PHONE = { width: 390, height: 844 };

let base = null;
let ctx = null; // { context, page, dir, label, video, requests, console, shots }

const cardFor = (page, name) => page.locator('article.workspace').filter({ has: page.getByRole('heading', { name, exact: true }) });

async function shot(name) {
  const file = path.join(ctx.dir, `${String(ctx.shots.length + 1).padStart(2, '0')}-${name}.png`);
  await ctx.page.screenshot({ path: file });
  ctx.shots.push(file);
  return file;
}

// The app restores the last screen after a navigation, so "home" is reached through the app's own back buttons.
async function goHome() {
  await ctx.page.goto(base);
  const visible = (id) => ctx.page.locator(id).isVisible().catch(() => false);
  for (let attempt = 0; attempt < 8; attempt++) {
    await ctx.page.waitForTimeout(300);
    if (await visible('#panel-back')) { await ctx.page.locator('#panel-back').click(); continue; }
    if (await visible('#back-to-chats')) { await ctx.page.locator('#back-to-chats').click(); continue; }
    if (await visible('#back-home')) { await ctx.page.locator('#back-home').click(); continue; }
    if (await visible('#workspace-list')) return;
  }
  await ctx.page.locator('#workspace-list').waitFor({ state: 'visible' });
}

async function statusText() { return (await ctx.page.locator('#chat-status').textContent().catch(() => '')) || ''; }

async function waitStatus(pattern, timeout = 120000) {
  const re = new RegExp(pattern, 'i');
  const end = Date.now() + timeout;
  let last = '';
  while (Date.now() < end) {
    last = await statusText();
    if (re.test(last)) return last;
    await ctx.page.waitForTimeout(250);
  }
  throw new Error(`chat status did not match /${pattern}/ within ${timeout} ms (last: ${JSON.stringify(last)})`);
}

async function apiJson(method, url, body) {
  const options = { headers: { Accept: 'application/json' }, failOnStatusCode: false };
  if (body !== undefined) options.data = body;
  const response = await ctx.page.request.fetch(new URL(url, base).href, { method, ...options });
  let json = null;
  try { json = await response.json(); } catch {}
  return { status: response.status(), json };
}

// Count SSE events of a session without a browser page (reads the replay and stops at the cursor).
async function sessionEvents(workspaceId, sessionId) {
  const response = await ctx.page.request.get(new URL(`/api/workspaces/${workspaceId}/sessions/${sessionId}`, base).href, { failOnStatusCode: false });
  if (response.status() !== 200) return { status: response.status() };
  const { session } = await response.json();
  const terminal = ['COMPLETED', 'FAILED', 'INTERRUPTED', 'UNCERTAIN'].includes(session.state);
  if (!terminal) return { session: redact(session), terminal: false };
  const events = await ctx.page.evaluate(async ({ workspaceId, sessionId }) => {
    const res = await fetch(`/api/workspaces/${workspaceId}/sessions/${sessionId}/events?after=0`);
    const text = await res.text();
    const out = [];
    for (const frame of text.split('\n\n')) {
      const type = frame.match(/^event: (.*)$/m)?.[1];
      const data = frame.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n');
      if (!type || !data) continue;
      let parsed = null; try { parsed = JSON.parse(data); } catch {}
      out.push({ type, state: parsed?.state, code: parsed?.code, phase: parsed?.phase, name: parsed?.name, toolPhase: parsed?.type === 'tool' ? parsed?.phase : undefined, subtype: parsed?.subtype, terminalReason: parsed?.terminalReason });
    }
    return out;
  }, { workspaceId, sessionId });
  const counts = {};
  for (const event of events) counts[event.type] = (counts[event.type] || 0) + 1;
  return { session: redact(session), terminal: true, counts, statuses: events.filter((e) => e.type === 'status').map((e) => e.state),
    tools: events.filter((e) => e.type === 'tool').map((e) => `${e.name}:${e.toolPhase ?? e.phase}`), errors: events.filter((e) => e.type === 'error').map((e) => e.code),
    result: events.filter((e) => e.type === 'result').map((e) => ({ subtype: e.subtype, terminalReason: e.terminalReason })) };
}

const short = (value) => (typeof value === 'string' && value.length > 8 ? `${value.slice(0, 8)}…` : value);
function redact(session) {
  if (!session) return session;
  return { id: short(session.id), provider: session.provider, providerSessionId: short(session.providerSessionId), threadId: short(session.threadId), model: session.model, effort: session.effort,
    state: session.state, phase: session.phase, reason: session.reason, createdAt: session.createdAt, updatedAt: session.updatedAt, lastEventId: session.lastEventId };
}

const ops = {
  async setBase({ url }) { base = url; return { base }; },

  async newContext({ label, dir, video = true }) {
    await mkdir(dir, { recursive: true });
    const context = await browser.newContext({ viewport: PHONE, deviceScaleFactor: 2, isMobile: true, hasTouch: true, ...(video ? { recordVideo: { dir, size: PHONE } } : {}) });
    context.setDefaultTimeout(20000);
    await context.tracing.start({ screenshots: true, snapshots: true });
    const page = await context.newPage();
    const state = { context, page, dir, label, video: page.video(), requests: [], console: [], shots: [] };
    page.on('console', (message) => { if (message.type() === 'error') state.console.push(message.text().slice(0, 300)); });
    page.on('pageerror', (error) => state.console.push(`pageerror: ${error.message}`.slice(0, 300)));
    context.on('request', (request) => {
      const url = new URL(request.url());
      if (url.pathname.startsWith('/api/')) state.requests.push({ at: Date.now(), method: request.method(), path: url.pathname.replace(/sessions\/[0-9a-f-]{36}/, 'sessions/<id>') });
    });
    ctx = state;
    return { label };
  },

  async closeContext() {
    const { context, dir, video, shots, console: errors, requests } = ctx;
    await context.tracing.stop({ path: path.join(dir, 'trace.zip') });
    await context.close();
    const videoPath = video ? await video.path() : null;
    const sizes = {};
    for (const [kind, file] of Object.entries({ trace: path.join(dir, 'trace.zip'), video: videoPath })) sizes[kind] = file ? (await stat(file).catch(() => ({ size: 0 }))).size : 0;
    ctx = null;
    return { trace: path.join(dir, 'trace.zip'), video: videoPath, sizes, screenshots: shots, consoleErrors: errors, apiRequests: requests.length };
  },

  async shot({ name }) { return { file: await shot(name) }; },

  async goto({ url = '/' }) {
    const response = await ctx.page.goto(new URL(url, base).href);
    return { url: ctx.page.url(), status: response?.status() ?? null };
  },

  async login({ key }) {
    await ctx.page.goto(base);
    await ctx.page.waitForURL('**/login');
    await shot('login');
    await ctx.page.locator('#access-key').fill(key);
    await ctx.page.locator('#login-submit').click();
    await ctx.page.waitForURL(`${base}/`);
    const cookie = (await ctx.context.cookies()).find((item) => item.name.startsWith('__Host-'));
    const scriptVisible = await ctx.page.evaluate(() => document.cookie);
    return { cookie: cookie ? { name: cookie.name, httpOnly: cookie.httpOnly, secure: cookie.secure, sameSite: cookie.sameSite } : null, readableByScript: scriptVisible !== '' };
  },

  async loginRejected({ key }) {
    await ctx.page.goto(new URL('/login', base).href);
    await ctx.page.locator('#access-key').fill(key);
    await ctx.page.locator('#login-submit').click();
    await ctx.page.locator('#login-error').filter({ hasText: /not accepted|Too many/ }).waitFor();
    return { error: await ctx.page.locator('#login-error').innerText() };
  },

  async expectEmpty() {
    await ctx.page.getByRole('heading', { name: 'Welcome to Relay' }).waitFor();
    const text = await ctx.page.locator('#workspace-list').innerText();
    await shot('empty-state');
    return { text: text.slice(0, 400) };
  },

  async settingsProviders() {
    await goHome();
    await ctx.page.locator('#nav-settings').click();
    const claude = ctx.page.locator('[data-provider="claude"]');
    const codex = ctx.page.locator('[data-provider="codex"]');
    await claude.waitFor(); await codex.waitFor();
    // Wait for the probe to finish rendering (no "Checking" placeholder).
    await ctx.page.waitForFunction(() => !/Checking/i.test(document.querySelector('[data-provider="claude"]')?.innerText || ''), null, { timeout: 30000 }).catch(() => {});
    const result = { claude: (await claude.innerText()).slice(0, 600), codex: (await codex.innerText()).slice(0, 600) };
    await shot('settings-agents');
    await ctx.page.locator('#nav-home').click();
    return result;
  },

  async addWorkspace({ name, display = name }) {
    await ctx.page.locator('#add-workspace').click();
    await ctx.page.getByRole('treeitem', { name }).waitFor();
    await shot('folder-picker');
    await ctx.page.getByRole('treeitem', { name }).click();
    await ctx.page.locator('#open-folder').click();
    await ctx.page.locator('#chat-workspace').filter({ hasText: display }).waitFor(); // it opens on its first chat
    await shot('workspace-opened');
    return { opened: display };
  },

  async home() { await goHome(); return {}; },

  async openWorkspace({ name }) {
    await goHome();
    await cardFor(ctx.page, name).getByRole('button', { name: 'Open workspace' }).click();
    await ctx.page.locator('#new-chat').waitFor();
    return {};
  },

  async newChat({ provider, model, effort, text }) {
    await ctx.page.locator('#new-chat').click();
    // A new chat shows its agent, model and effort as radios (a native select for long model lists).
    const intro = ctx.page.locator('#intro-options');
    const pick = (name, value) => intro.locator(`input[name="intro-${name}"][value="${value}"]`).check();
    await intro.locator('input').first().waitFor();
    if (provider) await pick('provider', provider);
    if (model) { const list = intro.locator('select'); if (await list.count()) await list.selectOption(model); else await pick('model', model); }
    if (effort !== undefined) await pick('effort', effort ?? '');
    const options = { models: await ctx.page.locator('#chat-model option').allTextContents(), efforts: await ctx.page.locator('#chat-effort option').allTextContents() };
    await shot(`agent-${provider || 'default'}`);
    const chip = await ctx.page.locator('#agent-chip-text').textContent();
    await ctx.page.locator('#prompt').fill(text);
    const clickedAt = Date.now();
    await ctx.page.getByRole('button', { name: 'Send message' }).click();
    return { chip, clickedAt, ...options };
  },

  async send({ text }) {
    await ctx.page.locator('#prompt').fill(text);
    const clickedAt = Date.now();
    await ctx.page.getByRole('button', { name: 'Send message' }).click();
    return { clickedAt };
  },

  // timeout is in seconds.
  async waitStatus({ pattern, timeout = 120 }) { const text = await waitStatus(pattern, timeout * 1000); return { status: text }; },
  async status() { return { status: await statusText(), state: await ctx.page.locator('#chat-status').getAttribute('data-state').catch(() => null) }; },

  async offline({ value }) { await ctx.context.setOffline(Boolean(value)); return { offline: Boolean(value) }; },
  async reload() { await ctx.page.reload(); return { url: ctx.page.url() }; },

  async stop() {
    const stop = ctx.page.locator('#stop-turn');
    await stop.waitFor({ state: 'visible' });
    const at = Date.now();
    await stop.click();
    return { clickedAt: at };
  },

  async userMessages({ contains }) {
    const texts = await ctx.page.locator('.message.user .message-content').allInnerTexts();
    return { total: texts.length, matching: contains ? texts.filter((text) => text.includes(contains)).length : undefined };
  },

  async backToChats() { await ctx.page.locator('#back-to-chats').click(); await ctx.page.locator('.conversation-row').first().waitFor(); return {}; },

  async openConversation({ contains }) {
    const row = ctx.page.locator('.conversation-row').filter({ hasText: contains }).first();
    await row.waitFor();
    const text = await row.innerText();
    await row.click();
    await ctx.page.locator('#prompt').waitFor();
    return { row: text.slice(0, 200) };
  },

  async composerEnabled() { return { enabled: await ctx.page.locator('#prompt').isEnabled(), stopVisible: await ctx.page.locator('#stop-turn').isVisible() }; },

  async api({ method = 'GET', url, body }) { return apiJson(method, url, body); },

  async sessionEvents({ workspaceId, sessionId }) { return sessionEvents(workspaceId, sessionId); },

  async requests({ since = 0, method, pathPattern }) {
    const re = pathPattern ? new RegExp(pathPattern) : null;
    return { requests: ctx.requests.filter((item) => item.at >= since && (!method || item.method === method) && (!re || re.test(item.path))) };
  },

  async text({ selector }) { return { text: (await ctx.page.locator(selector).first().innerText().catch(() => '')).slice(0, 1000) }; },

  async quit() { await browser.close(); setImmediate(() => process.exit(0)); return {}; },
};

const lines = createInterface({ input: process.stdin });
for await (const line of lines) {
  if (!line.trim()) continue;
  let request;
  try { request = JSON.parse(line); } catch { process.stdout.write(`${JSON.stringify({ id: null, ok: false, error: 'bad json' })}\n`); continue; }
  const handler = ops[request.op];
  try {
    if (!handler) throw new Error(`unknown op ${request.op}`);
    const result = await handler(request.args || {});
    process.stdout.write(`${JSON.stringify({ id: request.id, ok: true, result })}\n`);
  } catch (error) {
    let file = null;
    try { if (ctx) file = await shot(`failure-${request.op}`); } catch {}
    process.stdout.write(`${JSON.stringify({ id: request.id, ok: false, error: String(error?.message || error).split('\n').slice(0, 6).join('\n'), screenshot: file })}\n`);
  }
}
await browser.close().catch(() => {});
