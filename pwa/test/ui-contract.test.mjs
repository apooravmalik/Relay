import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const stylesheet = await readFile(new URL('../public/styles.css', import.meta.url), 'utf8');
const app = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
const markup = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
const read = (name) => readFile(new URL(`../public/${name}`, import.meta.url), 'utf8');
const [tokens, ui, icons, settings, login, worker] = await Promise.all(['tokens.css', 'ui.js', 'icons.js', 'settings.js', 'login.html', 'service-worker.js'].map(read));

test('mobile layout keeps hidden panels hidden and shrinks long chat content', () => {
  assert.match(stylesheet, /\[hidden\]\s*\{\s*display:\s*none\s*!important;\s*\}/);
  assert.match(stylesheet, /\.message\s*\{[^}]*overflow-wrap:\s*anywhere/s);
  // The field may shrink inside the composer row, starts at one 44px line and stops growing at four.
  assert.match(stylesheet, /\.composer textarea\s*\{[^}]*flex:\s*1;[^}]*min-width:\s*0;[^}]*min-height:\s*44px;[^}]*max-height:\s*116px/s);
});

test('chat UI bounds scrolling and prevents concurrent sends', () => {
  assert.match(stylesheet, /\.message-list\s*\{[^}]*overflow-y:\s*auto/s);
  assert.match(app, /if \(state\.busy \|\| \(!message && !state\.attachment\) \|\| !state\.conversation\) return/);
  assert.match(app, /Math\.min\(Math\.max\(prompt\.scrollHeight, 44\), 116\)/);
  assert.match(app, /setBusy\(true\)/);
  assert.match(app, /followSession/);
  assert.match(app, /detachSession/);
});

test('PWA markup versions its UI assets after a controller deployment', () => {
  for (const asset of ['tokens\\.css', 'styles\\.css', 'app\\.js']) assert.match(markup, new RegExp(`${asset}\\?v=ds-v2-1`));
});

test('chat messages render safe Markdown instead of raw HTML text', () => {
  assert.match(app, /renderMarkdown/);
  assert.match(app, /message-content/);
  assert.match(stylesheet, /\.message-content table/);
});

test('workspace files use the same mobile tree treatment as the project picker', () => {
  assert.match(markup, /id="files-tab"/);
  assert.match(markup, /id="workspace-files"/);
  assert.match(app, /api\/workspaces\/\$\{state\.workspace\.id\}\/files/);
  assert.match(app, /browse-file/);
  assert.match(stylesheet, /\.workspace-file-row\s*\{[^}]*cursor:\s*pointer/s);
});

test('PWA exposes a hierarchical plain-folder picker and per-turn chat model controls', () => {
  assert.match(markup, /id="add-workspace"/);
  assert.match(markup, /id="workspace-creator"/);
  assert.match(markup, /id="open-folder"/);
  assert.match(markup, /Create folder/);
  assert.doesNotMatch(markup, /Git repository/);
  assert.match(stylesheet, /\.directory-children\s*\{[^}]*border-left/s);
  assert.match(stylesheet, /\.child-directory\s*\{[^}]*position:\s*relative/s);
  assert.match(markup, /id="chat-model"/);
  assert.match(markup, /id="chat-effort"/);
  assert.match(app, /api\/project-roots/);
  assert.match(app, /api\/codex\/models/);
  assert.match(app, /const selection = \{ model: modelSelect\.value \|\| undefined, effort: effortSelect\.value \|\| undefined \}/);
});

test('chat composer puts uploads and model settings behind a future-ready add menu', () => {
  assert.match(markup, /id="file-upload"[^>]*accept="[^"]*\.zip/);
  assert.match(markup, /id="add-menu"/);
  assert.match(markup, /id="composer-menu"/);
  assert.match(markup, /id="open-model-settings"/);
  assert.match(markup, /id="model-settings-dialog"/);
  assert.match(markup, /id="git-status"/);
  assert.match(markup, /id="stop-turn"/);
  assert.match(app, /api\/workspaces\/\$\{state\.workspace\.id\}\/uploads/);
  assert.match(app, /Uploaded file: \$\{upload\.path\}/);
  assert.match(app, /uploadInput\.click\(\)/);
  assert.match(app, /composerMenu\.showModal\(\)/);
  // The Git control, the add button and the former tabs share the 44px control sizes.
  assert.match(tokens, /--tap:\s*44px/);
  assert.match(stylesheet, /\.icon-button\s*\{[^}]*width:\s*var\(--tap\);\s*height:\s*var\(--tap\)/s);
  assert.match(stylesheet, /\.menu__item\s*\{[^}]*min-height:\s*var\(--tap\)/s);
  for (const id of ['git-status', 'add-menu']) assert.match(markup, new RegExp(`id="${id}" class="icon-button`));
  for (const id of ['chats-tab', 'changes-tab', 'files-tab', 'status-tab', 'hide-chat', 'menu-preview']) assert.match(markup, new RegExp(`id="${id}" class="menu__item"`));
});

test('the shared chat panel discloses Codex access before sending a message', () => {
  assert.match(markup, /id="chat-panel"[\s\S]*id="codex-access-note"[^>]*>Codex has full access as the VM user and can read files such as <code>\.env<\/code>[\s\S]*id="composer"/);
});

test('chat controls expose working feedback, concise reasoning summaries, and a real stop route', () => {
  assert.match(markup, /id="stop-turn"/);
  assert.match(markup, /id="git-status"/);
  assert.match(app, /Codex is working/);
  assert.match(app, /reasoning/);
  assert.match(app, /sessions\/\$\{state\.session\.id\}\/stop/);
  assert.match(app, /Edit & resend/);
  assert.match(stylesheet, /\.working-dots\s*\{[^}]*display:\s*inline-flex/s);
});

test('workspace UI offers a private localhost preview link', () => {
  assert.match(markup, /id="open-preview"/);
  assert.match(markup, /id="preview-port"/);
  assert.match(app, /\/preview/);
  assert.match(app, /previewDialog\.showModal/);
});

test('completed Codex replies turn a live localhost address into a phone preview', () => {
  assert.match(app, /localPreviewPorts/);
  assert.match(app, /publishDetectedPreviews/);
  assert.match(app, /Open on this phone/);
  assert.match(stylesheet, /\.preview-open\s*\{[^}]*background:\s*var\(--accent\)/s);
});

test('chat localhost links are opened through Relay instead of the phone loopback', () => {
  assert.match(app, /async function openChatPreview/);
  assert.match(app, /messageList\.addEventListener\('click', openChatPreview\)/);
  assert.match(app, /api\(`\/api\/workspaces\/\$\{state\.workspace\.id\}\/preview`/);
  assert.match(app, /previewWindow\.location\.replace\(target\.href\)/);
});

test('pages work under the strict CSP: no inline styles, scripts or handlers', () => {
  for (const [name, html] of [['index.html', markup], ['login.html', login]]) {
    assert.doesNotMatch(html, /\sstyle\s*=/i, `${name}: style attribute`);
    assert.doesNotMatch(html, /<style/i, `${name}: style element`);
    assert.doesNotMatch(html, /\son[a-z]+\s*=/i, `${name}: inline handler`);
    assert.doesNotMatch(html, /<script(?![^>]*\ssrc=)/i, `${name}: inline script`);
  }
  // Only the static icon registry writes markup; everything else goes in as text.
  for (const [name, source] of [['app.js', app], ['ui.js', ui], ['settings.js', settings]]) assert.doesNotMatch(source, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/, name);
});

test('every module and stylesheet of the shell is available offline', async () => {
  const shell = /const SHELL = \[([^\]]+)\]/.exec(worker)[1];
  const imported = [app, ui, settings, await read('shell.js')].flatMap((source) => [...source.matchAll(/(?:from|import) '\.(\/[a-z-]+\.js)'/g)].map((match) => match[1]));
  for (const file of new Set(['/tokens.css', '/styles.css', '/app.js', ...imported])) assert.ok(shell.includes(`'${file}'`), `${file} is in SHELL`);
});

test('every icon and mark in use exists in the registry', () => {
  const known = new Set([...icons.matchAll(/^  '?([a-z]+)'?: (?:'|\{)/gm)].map((match) => match[1]));
  const used = [...markup.matchAll(/<r-(?:icon|brand)[^>]* name="([a-z]+)"/g), ...[app, ui, settings].flatMap((source) => [...source.matchAll(/\bicon\('([a-z]+)'/g)])].map((match) => match[1]);
  assert.ok(used.length > 40);
  assert.deepEqual([...new Set(used)].filter((name) => !known.has(name)), []);
});

test('there is no bottom navigation and nothing without backend support is offered', () => {
  assert.doesNotMatch(markup, /app-nav|role="tablist"/);
  assert.doesNotMatch(markup, />\s*(Allow|Deny|Rename|Archive|Usage|Permission mode|Background activity)\b/);
});
