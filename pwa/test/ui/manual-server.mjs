// Local mock Relay for hands-on UI testing in a normal browser.
//
//   node pwa/test/ui/manual-server.mjs [--port 4173]
//
// Runs the REAL createRelayServer (through fixture-server.mjs) with synthetic workspaces, agents and
// scopes. No Codex, Claude, VM, network or account is used, and everything lives in one temporary
// directory that is removed on Ctrl+C or SIGTERM. Restarting gives a fresh copy of the seed data.
// Binds 127.0.0.1 only.
//
// Ports (P = --port, default 4173; --port 0 picks free ports, for tests):
//   P    main: seeded workspaces and chats, Codex signed in, Claude Code ready (stub)
//   P+1  access-key login (the key is printed at start; it is a fixture value, not a secret)
//   P+2  empty: no workspaces
//   P+3  controller error: the workspace list fails until you turn the error off on the control page
//   P+4  Codex signed out, Claude Code not installed
//   P+5  control page (separate origin, not part of the PWA): finish or fail runs, toggle the
//        controller error, complete Codex sign-in, make recovery "Terminate" fail
//
// Triggers: put the word anywhere in the message you type. Words can be combined ("tools hold").
//   (none)     short reply with a code block, completes
//   hold       stays running until Stop, or "Finish" on the control page
//   stream     about 60 seconds of slow incremental text (for the Latest button while running)
//   long       long reply: headings, long lines, code block, table
//   preview    reply mentions http://localhost:5173 and stays running, so a preview link is published
//              (the published address is a placeholder and does not load)
//   tools      Claude Code only: many tool events, one of them failed. Codex never emits tool events.
//   retry      Claude Code only: provider retry message
//   notice     Claude Code only: provider notice message
//   blocked    approval event (Claude: blocked with tool and command; Codex: auto-declined)
//   fail       the turn ends Failed
//   uncertain  Stop cannot be verified at the end: "needs recovery". In recovery, "Recheck" reports
//              it is still not proven stopped, and "Terminate" clears it.
//
// Not reachable, because the backend has no such feature: interactive questions and permission
// approvals. At most two tasks can be running or uncertain per instance (a real controller limit).
import { mkdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ACCESS_KEY, startFixture } from './fixture-server.mjs';
import { createCodexProvider } from '../../lib/providers/codex.mjs';
import { claudeModels, createClaudeProvider, validateClaudeSelection } from '../../lib/providers/claude.mjs';
import { claudeError } from '../../lib/providers/errors.mjs';
import { FixtureScopes } from '../fixtures/session-fixtures.mjs';

const OWNER = 'local-development';
const has = (text, word) => new RegExp(`\\b${word}\\b`, 'i').test(text);

// ---------------------------------------------------------------- seed data (all invented)
const workspaceSeed = [
  // id, name, branch (null = no Git), changed files, handed off, unavailable
  ['ws-demo', 'demo portfolio', 'main', 3, true],
  ['ws-shop', 'sample storefront', 'feature/checkout-summary', 14, true],
  ['ws-long', 'an-extraordinarily-long-workspace-name-without-spaces-0123456789-abcdefghij', 'feature/a-very-long-branch-name-that-must-not-widen-the-page-or-push-the-buttons-away', 120, false],
  ['ws-notes', 'scratch notes', null, null, false],
  ['ws-docs', 'docs site', 'docs/getting-started', 0, true],
  ['ws-api', 'weather api', 'main', 1, false],
  ['ws-game', 'puzzle game', 'experiment/new-levels', 7, false],
  ['ws-cli', 'toy cli', 'detached HEAD', 2, true],
  ['ws-blog', 'recipe blog', 'main', 0, false],
  ['ws-data', 'chart playground', 'fix/axis-labels', 5, true],
  ['ws-empty', 'blank starter', 'main', 0, false],
  ['ws-gone', 'moved project', null, null, false, true],
];
const titles = ['Tighten the hero copy', 'Fix the footer spacing on phones', 'Add a dark theme toggle', 'Write a README section about setup', 'Rename the price helper', 'Sort the product list by name', 'Add empty state to the cart', 'Explain the build script', 'Update the contact form labels', 'Remove unused styles', 'Add alt text to images', 'Cache the forecast response', 'Draft release notes for the next version of the storefront, including every change to checkout'];
const sourceLine = 'export const subtitle = "A long line that should scroll inside the viewer rather than widen the page ......................................................................";';
const longReply = (heading) => `# ${heading}

Here is a walk through the change, long enough to scroll on a phone and on a desktop.

## What changed

${Array.from({ length: 10 }, (_, index) => `${index + 1}. Step ${index + 1}: the layout keeps its width while the content grows, and nothing moves sideways when new text arrives.`).join('\n')}

## Code

\`\`\`js
${sourceLine}
${Array.from({ length: 30 }, (_, index) => `export function step${index}(items) { return items.filter(Boolean).map((item) => item.name); }`).join('\n')}
\`\`\`

## Comparison

| Screen | Before | After | Notes |
|---|---|---|---|
| Phone | wraps badly | wraps well | ${'a-rather-long-unbroken-token-'.repeat(4)} |
| Tablet | fine | fine | no change |
| Desktop | too wide | centred | keeps a readable measure |

### A long unbroken line

${'x'.repeat(220)}

${Array.from({ length: 8 }, (_, index) => `### Detail ${index + 1}\n\nThis paragraph exists to make the chat tall. Scroll up and the Latest button should appear without shifting the page.`).join('\n\n')}
`;

const filesTree = {
  '': ['src/', 'docs/', 'public/', 'README.md', 'package.json'],
  src: ['src/components/', 'src/styles/', 'src/app.js', 'src/a-file-with-a-very-long-name-that-should-truncate-or-wrap-cleanly-in-the-list.js'],
  'src/components': ['src/components/forms/', 'src/components/Header.js', 'src/components/Footer.js'],
  'src/components/forms': ['src/components/forms/ContactForm.js', 'src/components/forms/SearchBox.js'],
  'src/styles': ['src/styles/base.css', 'src/styles/theme.css'],
  docs: ['docs/setup.md', 'docs/usage.md'],
  public: Array.from({ length: 30 }, (_, index) => `public/image-${String(index + 1).padStart(2, '0')}.svg`),
};
const fileContent = (file) => (file.endsWith('.md') ? longReply(file) : `// ${file}\n${sourceLine}\n${Array.from({ length: 60 }, (_, index) => `const line${index} = ${index};`).join('\n')}\n`);
function changesFor(workspace) {
  if (!workspace.gitAvailable || !workspace.changedFileCount) return [];
  const fixed = [{ path: 'src/app.js', status: ' M', previewAllowed: true }, { path: 'docs/notes.md', status: '??', previewAllowed: true }, { path: '.env', status: ' M', previewAllowed: false }];
  const more = Array.from({ length: Math.max(0, workspace.changedFileCount - 3) }, (_, index) => ({ path: index ? `src/components/Panel${index}.js` : 'src/components/a-very-long-component-file-name-that-must-not-widen-the-changes-list.js', status: index % 3 ? ' M' : '??', previewAllowed: true }));
  return [...fixed, ...more].slice(0, workspace.changedFileCount);
}
const diffFor = (file) => `@@ -1,6 +1,8 @@\n // ${file}\n-export const title = "Hi";\n+export const title = "Hello";\n+${sourceLine}\n ${Array.from({ length: 40 }, (_, index) => `const line${index} = ${index};`).join('\n ')}\n-const removed = true;\n+const added = true;\n`;

// ---------------------------------------------------------------- one mock Relay instance
// Verified stop can be made to fail, which drives the real UNCERTAIN path in SessionManager.
class ManualScopes extends FixtureScopes {
  constructor() { super(); this.stubborn = new Set(); }
  spawnOptions(scope) { return { scopeId: scope.id }; }
  async stop(scope) {
    if (this.stubborn.delete(scope.id)) throw new Error('Mock: stop could not be verified.');
    return super.stop(scope);
  }
}

function mockRelay({ empty = false, failing = false, signedOut = false }) {
  const scopes = new ManualScopes();
  const runs = new Map(); // live runs, for Stop and the control page
  const chats = new Map(); // Codex history: workspace path -> [{ conversation, messages }]
  const seeds = new Map(); // seeded prompt -> reply (bypasses triggers)
  const hidden = new Set();
  const state = { failing, signIn: signedOut ? 'signed_out' : 'signed_in' };
  let counter = 0, workspaces = [], root = '', server;

  const login = () => (state.signIn === 'pending' ? { status: 'pending', verificationUrl: 'https://example.invalid/device', userCode: 'MOCK-CODE', expiresAt: Date.now() + 600000 } : { status: state.signIn });
  const codexLogin = {
    status: async () => login(),
    start: async () => { if (state.signIn !== 'signed_in') state.signIn = 'pending'; return login(); },
    cancel: async () => { if (state.signIn === 'pending') state.signIn = 'signed_out'; return { status: 'cancelled' }; },
    logout: async () => { state.signIn = 'signed_out'; return login(); },
  };
  const models = [
    { id: 'mock-codex', name: 'Mock Codex', defaultEffort: 'medium', efforts: [{ id: 'low' }, { id: 'medium' }, { id: 'high' }] },
    { id: 'mock-codex-mini-with-a-long-model-name', name: 'Mock Codex mini with a rather long model name', defaultEffort: 'low', efforts: [{ id: 'low' }] },
  ];

  async function perform(provider, { cwd, text, threadId, spawnOptions, onEvent }) {
    const seeded = seeds.get(text);
    const on = (word) => !seeded && has(text, word);
    const claude = provider === 'claude';
    const id = threadId || `${provider}-chat-${++counter}`;
    const turnId = `${provider}-turn-${++counter}`;
    const name = text.length > 60 ? `${text.slice(0, 57)}...` : text;
    const run = { key: `${cwd}\0${id}`, label: `${claude ? 'Claude Code' : 'Codex'}: ${name}`, scopeId: spawnOptions.scopeId, status: null };
    const waiters = new Set();
    run.end = (status) => { run.status ??= status; for (const wake of waiters) wake(); };
    // Returns after `ms`, or as soon as the run is stopped or finished. No `ms` waits for that.
    const pause = (ms) => new Promise((resolve) => {
      if (run.status) return resolve();
      let timer;
      const wake = () => { clearTimeout(timer); waiters.delete(wake); resolve(); };
      waiters.add(wake);
      if (ms) timer = setTimeout(wake, ms);
    });
    runs.set(turnId, run); // before the turn event, so an early Stop is not lost

    let record, answer;
    if (!claude) {
      const list = chats.get(cwd) || chats.set(cwd, []).get(cwd);
      record = list.find((item) => item.conversation.id === id);
      if (!record) { record = { conversation: { id, name, preview: text.slice(0, 200), status: 'idle' }, messages: [] }; list.unshift(record); }
      record.messages.push({ role: 'user', text, turnId, itemId: `u-${turnId}` });
      answer = { role: 'assistant', text: '', turnId, itemId: `a-${turnId}` };
      record.messages.push(answer);
    }
    const say = (chunk) => { if (answer) answer.text += chunk; onEvent({ type: 'delta', text: chunk, itemId: `a-${turnId}` }); };
    try {
      if (!threadId) onEvent({ type: 'conversation', conversation: { id, name, preview: text.slice(0, 200), ...(claude && { model: 'sonnet', provider: 'claude' }) } });
      onEvent({ type: 'turn', threadId: id, turnId });
      onEvent({ type: 'reasoning', text: 'Reading the workspace.', itemId: `r-${turnId}`, summaryIndex: 0 });
      if (seeded) say(seeded);
      if (on('retry') && claude) onEvent({ type: 'retry', attempt: 1, maxRetries: 3, delayMs: 1000, error: 'overloaded' });
      if (on('notice') && claude) onEvent({ type: 'notice', code: 'OVERSIZED_OUTPUT', message: 'Some provider output was too large and was skipped.' });
      if (on('tools')) {
        if (!claude) say('Codex does not report tool events. Switch the agent to Claude Code and send "tools" again.\n\n');
        else for (let index = 1; index <= 24 && !run.status; index++) {
          const tool = { toolUseId: `${turnId}-tool-${index}`, name: ['Read', 'Edit', 'Grep', 'Bash'][index % 4], summary: index % 5 ? `src/components/Panel${index}.js` : 'npm run a-long-command -- --with many --flags --that-keep-going-and-going-and-going' };
          onEvent({ type: 'tool', phase: 'started', ...tool });
          await pause(150);
          onEvent({ type: 'tool', phase: index === 7 ? 'failed' : 'completed', ...tool });
        }
      }
      if (on('blocked')) onEvent(claude ? { type: 'approval', state: 'blocked', tool: 'Bash', toolUseId: `${turnId}-blocked`, summary: 'rm -rf build', message: 'Denied: this action needs approval.' } : { type: 'approval' });
      if (on('long')) say(longReply('A long reply'));
      else if (on('preview')) say('The dev server is listening on http://localhost:5173 now.\n');
      else if (on('stream')) {
        for (let index = 1; index <= 120 && !run.status; index++) {
          say(`${index % 10 === 1 ? `\n\n## Part ${Math.ceil(index / 10)}\n\n` : ''}Sentence ${index} arrives slowly so the chat keeps growing while you scroll. `);
          await pause(500);
        }
      } else if (!seeded) say('Updated `src/app.js`.\n\n```js\nconsole.log("ok");\n```\n');
      if (on('hold') || on('preview')) await pause();
      const status = run.status || (on('fail') ? 'failed' : 'completed');
      if (on('uncertain') && status === 'completed') run.uncertain = true;
      if (run.uncertain) scopes.stubborn.add(run.scopeId);
      if (status === 'failed' && claude) {
        const error = claudeError('PROVIDER_ERROR');
        onEvent({ type: 'error', code: error.code, message: error.message });
        throw error;
      }
      return { status, threadId: id, turnId };
    } finally { runs.delete(turnId); }
  }
  const interrupt = async ({ cwd, threadId }) => { for (const run of runs.values()) if (run.key === `${cwd}\0${threadId}`) run.end('interrupted'); };

  const version = () => ({ installed: true, version: '2.1.355', compatible: true });
  const claudeReady = {
    id: 'claude', label: 'Claude Code', requiresKnownSession: true, historySource: 'relay',
    describe: async () => ({ id: 'claude', label: 'Claude Code', ...version(), auth: { state: 'signed_in', method: 'claude.ai', detail: null },
      capabilities: { models: claudeModels, efforts: claudeModels[0].efforts, resume: true, interrupt: true, history: 'relay', approvals: 'blocked', approvalsDetail: 'Runs headless; anything that needs approval is denied and shown as blocked.', login: 'terminal_instructions', logout: false },
      login: { command: 'claude auth login', instructions: 'Open a terminal on your Relay guest, run `claude auth login`, then refresh Relay.' } }),
    models: async () => claudeModels, validateInput: async (input) => { validateClaudeSelection(input); }, validateThread: async () => {},
    interrupt, run: (input) => perform('claude', input),
  };
  const fakeSpawn = () => {
    const listeners = {};
    const child = { stdout: { on: (event, listener) => { listeners.stdout = listener; } }, on: (event, listener) => { listeners[event] = listener; }, kill() {} };
    setImmediate(() => { listeners.stdout?.('codex-cli 0.99.0\n'); listeners.close?.(0); });
    return child;
  };

  const find = (id) => workspaces.find((item) => item.id === id) || null;
  const visible = ({ path: _path, ...item }) => item;
  const byPath = (directory) => workspaces.find((item) => item.path === directory);
  function addWorkspace([id, name, branch, changed, handoffReady, unavailable]) {
    const directory = path.join(root, id);
    mkdirSync(directory, { recursive: true });
    const item = unavailable
      ? { id, name, path: directory, changedFileCount: null, handoffReady: false, status: 'unavailable', error: 'Workspace is unavailable on this VM.' }
      : { id, name, path: directory, branch, changedFileCount: changed, gitAvailable: branch !== null, handoffReady, status: 'ready' };
    workspaces.push(item);
    return item;
  }

  return {
    state, runs, scopes,
    get server() { return server; },
    async start({ port, accessKey }) {
      const fixture = await startFixture({
        port, accessKey,
        overrides: ({ directory }) => {
          root = path.join(directory, 'workspaces');
          mkdirSync(root);
          if (!empty) workspaceSeed.forEach(addWorkspace);
          return {
            codexLogin,
            providers: {
              codex: createCodexProvider({ run: (input) => perform('codex', input), interrupt, listModels: async () => models, login: codexLogin, spawn: fakeSpawn, cacheMs: 0 }),
              claude: signedOut ? createClaudeProvider({ command: '/nonexistent/relay-manual/claude' }) : claudeReady,
            },
            sessionOptions: { stateDirectory: path.join(directory, 'controller'), scopes },
            findWorkspace: async (id) => find(id),
            listWorkspaces: async () => { if (state.failing) throw new Error('Relay controller is unavailable.'); return workspaces.map(visible); },
            listModels: async () => models,
            listProjectRoots: async () => [{ id: 'root-1', name: 'Projects' }],
            listProjectDirectories: async (rootId, relative = '') => ({ root: { id: rootId, name: 'Projects' }, path: relative, directories: relative ? [] : ['alpha-site', 'notes', 'a-folder-with-a-long-name-to-check-wrapping-in-the-picker'].map((name) => ({ name, path: name })) }),
            openDirectory: async ({ path: relative }) => visible(addWorkspace([`ws-new-${++counter}`, path.basename(relative || 'projects'), 'main', 0, true])),
            createDirectory: async ({ name }) => visible(addWorkspace([`ws-new-${++counter}`, String(name || 'new project'), 'main', 0, false])),
            workspaceChanges: async (directory) => changesFor(byPath(directory)),
            listWorkspaceFiles: async (_directory, relative = '') => ({ path: relative, entries: (filesTree[relative] || []).map((entry) => ({ kind: entry.endsWith('/') ? 'directory' : 'file', name: path.basename(entry), path: entry.replace(/\/$/, '') })) }),
            workspaceBrowseFile: async (_directory, file) => ({ path: file, content: fileContent(file) }),
            workspaceFile: async (_directory, file) => { if (file === '.env') throw new Error('Sensitive files are not available in Relay.'); return { path: file, content: fileContent(file) }; },
            workspaceDiff: async (_directory, file) => { if (file === '.env') throw new Error('Sensitive files are not available in Relay.'); return { path: file, diff: diffFor(file) }; },
            listConversations: async (directory) => (chats.get(directory) || []).map((item) => item.conversation),
            readConversation: async (directory, id) => {
              const record = chats.get(directory)?.find((item) => item.conversation.id === id);
              if (!record) throw new Error('Conversation not found.');
              return { conversation: record.conversation, messages: record.messages };
            },
            hiddenThreadIds: async () => hidden,
            hideThread: async (_login, id) => { hidden.add(id); },
            openPreview: async (previewPort) => ({ port: previewPort, url: `https://preview.example.invalid:${previewPort}/` }),
            stopPreview: async () => {},
            assertPreviewAvailable: async () => {},
          };
        },
      });
      server = fixture.server;
      this.base = fixture.base;
      this.close = async () => {
        for (const run of runs.values()) run.end('interrupted');
        for (let waited = 0; server.sessions.active.size && waited < 100; waited++) await new Promise((done) => setTimeout(done, 50));
        server.closeAllConnections();
        await fixture.close();
      };
      return this;
    },
    // Saved history for the main instance. Claude history is rebuilt by Relay from real sessions.
    async seed() {
      for (const item of workspaces.filter((candidate) => candidate.status === 'ready' && !['ws-empty', 'ws-docs'].includes(candidate.id))) {
        const many = item.id === 'ws-demo';
        chats.set(item.path, (many ? ['Long walkthrough of the layout changes', ...titles] : titles.slice(0, 2)).map((title, index) => ({
          conversation: { id: `saved-${item.id}-${index}`, name: title, preview: title, status: 'idle' },
          messages: Array.from({ length: many && !index ? 4 : 1 }, (_, turn) => [
            { role: 'user', text: turn ? `And part ${turn + 1}?` : title, turnId: `s-${item.id}-${index}-${turn}`, itemId: `su-${turn}` },
            { role: 'assistant', text: many && !index ? longReply(`Part ${turn + 1}`) : `Done: ${title.toLowerCase()}. See \`src/app.js\`.`, turnId: `s-${item.id}-${index}-${turn}`, itemId: `sa-${turn}` },
          ]).flat(),
        })));
      }
      const demo = find('ws-demo');
      let threadId;
      const send = async (text, reply, continuing) => {
        seeds.set(text, reply);
        const now = Date.now();
        const session = await server.sessions.start(OWNER, demo, { text, provider: 'claude', threadId: continuing || undefined, idempotencyKey: `seed-${String(++counter).padStart(20, '0')}`, createdAt: now });
        await server.sessions.active.get(session.id)?.work;
        seeds.delete(text);
        return server.sessions.store.get(session.id, OWNER, demo.id).threadId;
      };
      for (const title of titles.slice(0, 11)) await send(`${title} (Claude Code)`, `Done: ${title.toLowerCase()}.`);
      for (let turn = 1; turn <= 3; turn++) threadId = await send(turn === 1 ? 'Long walkthrough with Claude Code' : `Continue with part ${turn}`, longReply(`Part ${turn}`), threadId);
    },
  };
}

// ---------------------------------------------------------------- control page (its own origin)
function controlServer(relays) {
  const main = relays.main;
  const escape = (value) => String(value).replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`);
  const actions = {
    finish: () => endAll((run) => run.end('completed')),
    'finish-failed': () => endAll((run) => run.end('failed')),
    'finish-uncertain': () => endAll((run) => { run.uncertain = true; run.end('completed'); }),
    'terminate-fails': () => { for (const relay of Object.values(relays)) relay.scopes.failStop = true; },
    'terminate-works': () => { for (const relay of Object.values(relays)) relay.scopes.failStop = false; },
    'error-off': () => { relays.error.state.failing = false; },
    'error-on': () => { relays.error.state.failing = true; },
    'main-error-on': () => { main.state.failing = true; },
    'main-error-off': () => { main.state.failing = false; },
    'codex-sign-in': () => { relays.signedout.state.signIn = 'signed_in'; },
    'codex-sign-out': () => { relays.signedout.state.signIn = 'signed_out'; },
  };
  function endAll(act) { for (const relay of Object.values(relays)) for (const run of relay.runs.values()) act(run); }
  const button = (action, label) => `<form method="post" action="/${action}"><button>${label}</button></form>`;
  const page = () => {
    const live = Object.entries(relays).flatMap(([name, relay]) => [...relay.runs.values()].map((run) => `<li>${name}: ${escape(run.label)}</li>`));
    return `<!doctype html><meta charset="utf-8"><title>Mock Relay controls</title><h1>Mock Relay controls</h1><p>Test tool only. Not part of Relay. Reload to refresh.</p>
<h2>Running tasks</h2><ul>${live.join('') || '<li>none</li>'}</ul>
${button('finish', 'Finish running tasks')}${button('finish-failed', 'Fail running tasks')}${button('finish-uncertain', 'End running tasks as uncertain (simulate recovery)')}
<h2>Recovery</h2><p>Terminate currently ${main.scopes.failStop ? 'FAILS (ordinary tasks will also end uncertain)' : 'works'}.</p>${button('terminate-fails', 'Make Terminate fail')}${button('terminate-works', 'Make Terminate work')}
<h2>Controller error</h2><p>Error instance: ${relays.error.state.failing ? 'failing' : 'working'}. Main: ${main.state.failing ? 'failing' : 'working'}.</p>
${button('error-off', 'Error instance: recover')}${button('error-on', 'Error instance: fail')}${button('main-error-on', 'Main: fail')}${button('main-error-off', 'Main: recover')}
<h2>Codex sign-in (signed-out instance)</h2><p>State: ${relays.signedout.state.signIn}</p>${button('codex-sign-in', 'Complete sign-in')}${button('codex-sign-out', 'Sign out')}`;
  };
  const server = createServer((request, response) => {
    const { port } = server.address();
    const reply = (status, body, headers = {}) => { response.writeHead(status, { 'Cache-Control': 'no-store', 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "default-src 'none'; form-action 'self'; frame-ancestors 'none'", ...headers }); response.end(body); };
    const host = request.headers.host;
    if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(host)) return reply(403, 'Forbidden host.');
    if (request.method === 'GET' && request.url === '/') return reply(200, page());
    if (request.method !== 'POST') return reply(404, 'Not found.');
    if (request.headers.origin !== `http://${host}` || request.headers['sec-fetch-site'] === 'cross-site') return reply(403, 'Cross-origin requests are not allowed.');
    const action = request.url.slice(1);
    if (!Object.hasOwn(actions, action)) return reply(404, 'Not found.');
    actions[action]();
    return reply(303, '', { Location: '/' });
  });
  return server;
}

// ---------------------------------------------------------------- startup and shutdown
export async function startManualServers({ port = 4173 } = {}) {
  // Nothing from the caller's environment or home directory reaches the mock.
  for (const name of Object.keys(process.env)) if (name.startsWith('RELAY_')) delete process.env[name];
  const previous = { HOME: process.env.HOME, TMPDIR: process.env.TMPDIR };
  const root = await mkdtemp(path.join(tmpdir(), 'relay-manual-'));
  process.env.HOME = root; process.env.TMPDIR = root;
  const relays = {
    main: mockRelay({}), login: mockRelay({}), empty: mockRelay({ empty: true }),
    error: mockRelay({ failing: true }), signedout: mockRelay({ signedOut: true }),
  };
  const started = [];
  let control;
  const close = async () => {
    control?.closeAllConnections();
    control?.close();
    for (const relay of started) await relay.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
    for (const [name, value] of Object.entries(previous)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  };
  let wanted = port;
  try {
    let offset = 0;
    for (const [name, relay] of Object.entries(relays)) {
      wanted = port && port + offset++;
      started.push(await relay.start({ port: wanted, accessKey: name === 'login' }));
    }
    await relays.main.seed();
    wanted = port && port + offset;
    const server = controlServer(relays);
    await new Promise((done, failed) => { server.once('error', failed); server.listen(wanted, '127.0.0.1', done); });
    control = server;
  } catch (error) {
    await close();
    if (error.code === 'EADDRINUSE') throw new Error(`Port ${wanted} is already in use. Stop whatever holds it, or pass --port <number> (6 consecutive ports are needed).`);
    throw error;
  }
  const urls = Object.fromEntries(Object.entries(relays).map(([name, relay]) => [name, relay.base]));
  urls.control = `http://127.0.0.1:${control.address().port}`;
  return { urls, close };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const port = args.length ? Number(args[1]) : 4173;
  if (args.length && (args[0] !== '--port' || args.length !== 2 || !Number.isInteger(port) || port < 0 || port > 65530)) {
    console.error('Usage: node pwa/test/ui/manual-server.mjs [--port 4173]');
    process.exit(2);
  }
  let manual, stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    setTimeout(() => process.exit(1), 10000).unref();
    void (async () => { await manual?.close(); console.log('\nMock Relay stopped; temporary files removed.'); process.exit(0); })();
  };
  try {
    manual = await startManualServers({ port });
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, shutdown);
    const { urls } = manual;
    console.log(`Mock Relay (local test data only)

  main           ${urls.main}
  access-key     ${urls.login}   key: ${ACCESS_KEY}
  empty          ${urls.empty}
  error          ${urls.error}
  signed out     ${urls.signedout}
  controls       ${urls.control}

Type a word in a message: hold, stream, long, preview, tools*, retry*, notice*, blocked, fail, uncertain
(* Claude Code only). Press Ctrl+C to stop.`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
