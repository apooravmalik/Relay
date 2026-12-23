// Shared fixture for the M3 browser journeys. It runs the REAL createRelayServer with injected,
// synthetic workspace/Codex dependencies (same pattern as pwa/test/session-browser.mjs). Nothing
// here talks to a live Codex, the production VM or a real account.
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createRelayServer } from '../../server.mjs';
import { createCodexProvider } from '../../lib/providers/codex.mjs';
import { createClaudeProvider } from '../../lib/providers/claude.mjs';
import { FixtureScopes, deferred } from '../fixtures/session-fixtures.mjs';
import { SESSION_COOKIE, hashAccessKey, partitionIdFor } from '../../lib/access-key.mjs';

export const ACCESS_KEY = 'm3-fixture-access-key-not-a-secret';
const MACHINE_ID = 'f1e2d3c4b5a6978877665544332211aa\n';

// claude: 'missing' runs the REAL Claude adapter against a non-existent binary (a genuine not-installed
// state). 'ready-stub' is a contract-shaped test double used only to exercise provider-selection UI;
// it is never reported as a real Claude run.
// Opt-in only (used by manual-server.mjs): `port` fixes the loopback port, and `overrides({ directory })`
// returns createRelayServer dependencies that replace the synthetic ones below.
export async function startFixture({ accessKey = false, empty = false, failWorkspaces = false, models = true, claude = 'missing', codexSignedIn = true, port = 0, overrides = null } = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), 'relay-m3-'));
  const ready = { id: 'ws-demo', name: 'demo-portfolio', path: directory, status: 'ready', gitAvailable: true, branch: 'main', changedFileCount: 3, handoffReady: true };
  const plain = { id: 'ws-plain', name: 'scratch-notes', path: directory, status: 'ready', gitAvailable: false, changedFileCount: 0, handoffReady: false };
  const long = { id: 'ws-long', name: 'an-extraordinarily-long-workspace-name-without-spaces-0123456789-abcdefghij', path: directory, status: 'ready', gitAvailable: true, branch: 'feature/a-very-long-branch-name-that-must-not-widen-the-page', changedFileCount: 12, handoffReady: false };
  const gone = { id: 'ws-gone', name: 'moved-project', path: directory, status: 'unavailable', gitAvailable: false, changedFileCount: 0 };
  let workspaces = empty ? [] : [ready, plain, long, gone];
  const state = { noChanges: false, codexSignedIn, claudeStarts: [], starts: 0, interrupts: 0, holds: [], failWorkspaces, created: 0 };
  let emit, complete, turn = 0, lastText = '', lastReply = '';
  const run = async ({ text, onEvent }) => {
    state.starts++; turn++; lastText = text; emit = onEvent; complete = deferred();
    // A Stop that races the start (status RUNNING before this stub exists) must still stop the run.
    const preempted = state.pendingInterrupt; state.pendingInterrupt = false;
    onEvent({ type: 'conversation', conversation: { id: 'thread-1', name: 'Landing page tweaks' } });
    onEvent({ type: 'turn', threadId: 'thread-1', turnId: `turn-${turn}` });
    onEvent({ type: 'reasoning', text: 'Reading the workspace.', itemId: `r-${turn}`, summaryIndex: 0 });
    lastReply = /long/i.test(text)
      ? `${'x'.repeat(220)}\n\n\`\`\`\n${'y'.repeat(320)}\n\`\`\`\n\n| a | b |\n|---|---|\n| ${'z'.repeat(160)} | 1 |\n`
      : 'Updated `src/app.js`.\n\n```js\nconsole.log("ok");\n```\n';
    onEvent({ type: 'delta', text: lastReply, itemId: `a-${turn}` });
    if (/hold/i.test(text)) { if (preempted) complete.resolve({ status: 'interrupted' }); return complete.promise; }
    return { status: 'completed' };
  };
  const fileText = 'export const title = "Hello";\nexport const subtitle = "A long line that should scroll inside the viewer rather than widen the page ......................................";\n';
  const catalog = models ? [{ id: 'gpt-test', name: 'GPT Test', efforts: [{ id: 'low' }, { id: 'high' }], defaultEffort: 'low' }] : [];
  let context = {};
  if (accessKey) {
    const keyFile = path.join(directory, 'access-key.record'), partitionFile = path.join(directory, 'partition.json'), machineIdFile = path.join(directory, 'machine-id');
    await writeFile(keyFile, `${await hashAccessKey(ACCESS_KEY, { N: 2 ** 14, r: 8, p: 1 })}\n`); await chmod(keyFile, 0o600);
    const salt = randomBytes(16).toString('hex');
    await writeFile(partitionFile, JSON.stringify({ partition_id: partitionIdFor(MACHINE_ID, salt), salt })); await chmod(partitionFile, 0o644);
    await writeFile(machineIdFile, MACHINE_ID);
    context = { authEnv: { RELAY_AUTH_MODE: 'access-key', RELAY_ACCESS_KEY_FILE: keyFile, RELAY_TEST_PARTITION_FILE: partitionFile }, machineIdFile, partitionOwnerUid: process.getuid(), readCgroup: () => '0::/user.slice/user-1000.slice/session-1.scope\n' };
  }
  const codexLogin = { status: async () => ({ status: state.codexSignedIn ? 'signed_in' : 'signed_out' }), start: async () => ({ status: 'signed_out' }), cancel: async () => ({ status: 'cancelled' }), logout: async () => ({ status: 'signed_out' }) };
  const fakeSpawn = () => { const child = new EventEmitter(); child.stdout = new EventEmitter(); setImmediate(() => { child.stdout.emit('data', 'codex-cli 0.99.0\n'); child.emit('close', 0); }); return child; };
  let claudeProvider = createClaudeProvider({ command: '/nonexistent/relay-m3-ui-fixture/claude' });
  if (claude === 'ready-stub') {
    const claudeModels = [{ id: 'default', label: 'Account default', defaultEffort: null, efforts: [] }, { id: 'sonnet', label: 'Sonnet', defaultEffort: null, efforts: ['low', 'medium', 'high'] }];
    claudeProvider = {
      id: 'claude', label: 'Claude Code', requiresKnownSession: false, historySource: 'relay',
      describe: async () => ({ id: 'claude', label: 'Claude Code', installed: true, version: '2.1.355', compatible: true, auth: { state: 'signed_in', method: 'claude.ai', detail: null },
        capabilities: { models: claudeModels, efforts: ['low', 'medium', 'high'], resume: true, interrupt: true, history: 'relay', approvals: 'blocked', approvalsDetail: 'Runs headless; anything that needs approval is denied and shown as blocked.', login: 'terminal_instructions', logout: false },
        login: { command: 'claude auth login', instructions: 'Open a terminal on your Relay guest, run `claude auth login`, then refresh Relay.' } }),
      models: async () => claudeModels, validateInput: async () => {}, validateThread: async () => {}, interrupt: async () => {},
      run: async ({ text, onEvent }) => {
        state.claudeStarts.push(text);
        onEvent({ type: 'conversation', conversation: { id: 'claude-thread-1', name: text.slice(0, 40), preview: '', model: 'sonnet', provider: 'claude' } });
        onEvent({ type: 'turn', threadId: 'claude-thread-1', turnId: 'c-turn-1' });
        onEvent({ type: 'tool', phase: 'started', toolUseId: 't1', name: 'Edit', summary: 'src/app.js' });
        onEvent({ type: 'tool', phase: 'completed', toolUseId: 't1', name: 'Edit', summary: 'src/app.js' });
        onEvent({ type: 'approval', state: 'blocked', tool: 'Bash', toolUseId: 't2', summary: 'rm -rf build', message: 'Denied: needs approval.' });
        onEvent({ type: 'delta', text: 'Stub reply from the contract test double.', itemId: 'c-a1' });
        return { status: 'completed', threadId: 'claude-thread-1', turnId: 'c-turn-1' };
      },
    };
  }
  const server = createRelayServer({
    allowLocalDevelopment: !accessKey, ...context, codexLogin,
    providers: { codex: createCodexProvider({ run, interrupt: async () => { state.interrupts++; if (complete) complete.resolve({ status: 'interrupted' }); else state.pendingInterrupt = true; }, validateThread: async () => {}, validateInput: async () => {}, listModels: async () => catalog, login: codexLogin, spawn: fakeSpawn }), claude: claudeProvider },
    sessionOptions: { stateDirectory: path.join(directory, 'controller'), scopes: new FixtureScopes() },
    findWorkspace: async (id) => workspaces.find((item) => item.id === id) || null,
    listWorkspaces: async () => { if (state.failWorkspaces) throw new Error('Relay controller is unavailable.'); return workspaces; },
    listModels: async () => catalog,
    listProjectRoots: async () => [{ id: 'root-1', name: 'Projects' }],
    listProjectDirectories: async (_root, p) => ({ path: p || '', directories: p ? [] : [{ name: 'alpha-site', path: 'alpha-site' }, { name: 'notes', path: 'notes' }] }),
    openDirectory: async () => { state.created++; const item = { ...ready, id: `ws-new-${state.created}`, name: 'alpha-site', changedFileCount: 0 }; workspaces = [...workspaces, item]; return item; },
    createDirectory: async ({ name }) => { state.created++; const item = { ...ready, id: `ws-new-${state.created}`, name, changedFileCount: 0, handoffReady: false }; workspaces = [...workspaces, item]; return item; },
    listConversations: async () => (state.starts ? [{ id: 'thread-1', name: 'Landing page tweaks', preview: 'Make the hero shorter', status: 'idle' }] : []),
    readConversation: async () => ({ conversation: { id: 'thread-1', name: 'Landing page tweaks' }, messages: state.starts ? [{ role: 'user', text: lastText, turnId: `turn-${turn}`, itemId: 'u' }, { role: 'assistant', text: lastReply, turnId: `turn-${turn}`, itemId: `a-${turn}` }] : [] }),
    workspaceChanges: async () => state.noChanges ? [] : [{ path: 'src/app.js', status: ' M', previewAllowed: true }, { path: 'notes.md', status: '??', previewAllowed: true }, { path: '.env', status: ' M', previewAllowed: false }],
    listWorkspaceFiles: async (_root, p) => ({ entries: p ? [{ kind: 'file', name: 'app.js', path: 'src/app.js' }] : [{ kind: 'directory', name: 'src', path: 'src' }, { kind: 'file', name: 'README.md', path: 'README.md' }] }),
    workspaceBrowseFile: async () => ({ content: fileText }),
    workspaceDiff: async () => ({ diff: `@@ -1,2 +1,2 @@\n-export const title = "Hi";\n+export const title = "Hello";\n ${fileText}` }),
    workspaceFile: async () => ({ content: fileText }),
    streamNewTurn: run, streamTurn: run,
    interruptTurn: async () => { state.interrupts++; if (complete) complete.resolve({ status: 'interrupted' }); else state.pendingInterrupt = true; },
    openPreview: async (port) => ({ port, url: `https://preview.example.invalid:${port}/` }), stopPreview: async () => {},
    assertPreviewAvailable: async () => {},
    ...overrides?.({ directory }),
  });
  await server.sessions.ready;
  try {
    await new Promise((done, failed) => { server.once('error', failed); server.listen(port, '127.0.0.1', () => { server.off('error', failed); done(); }); });
  } catch (error) {
    await server.sessions.close(); await rm(directory, { recursive: true, force: true });
    throw error;
  }
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base, state, directory, server, cookieName: SESSION_COOKIE,
    emit: (event) => emit?.(event),
    finish: (status = 'completed') => complete?.resolve({ status }),
    async close() { await new Promise((done) => server.close(done)); await server.sessions.close(); await rm(directory, { recursive: true, force: true }); },
  };
}
