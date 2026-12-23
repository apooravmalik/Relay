import { localPreviewPorts } from './local-preview.js';
import { followSession, finishedStates } from './session-client.js';
import { renderMarkdown } from './markdown.js';
import * as shell from './shell.js';
import { MARKS, ToolActivity, confirmAction, copyText, diffTotals, element, facts, group, icon, openSheet, providerMark, renderCode, row, runMark, srOnly, stateLabel, wireSheets, button as makeButton } from './ui.js';
import { createSettings, providerModels, providerStatus, providerUsable } from './settings.js';

const homeScreen = document.querySelector('#home-screen');
const workspaceScreen = document.querySelector('#workspace-screen');
const workspaceList = document.querySelector('#workspace-list');
const conversationList = document.querySelector('#conversation-list');
const changesList = document.querySelector('#changes-list');
const workspaceFiles = document.querySelector('#workspace-files');
const conversationPanel = document.querySelector('#conversation-list-panel');
const chatPanel = document.querySelector('#chat-panel');
const changesPanel = document.querySelector('#changes-panel');
const filesPanel = document.querySelector('#files-panel');
const messageList = document.querySelector('#message-list');
const prompt = document.querySelector('#prompt');
const composer = document.querySelector('#composer');
const fileViewer = document.querySelector('#file-viewer');
const workspaceCreator = document.querySelector('#workspace-creator');
const modelSelect = document.querySelector('#chat-model');
const effortSelect = document.querySelector('#chat-effort');
const uploadInput = document.querySelector('#file-upload');
const addMenu = document.querySelector('#add-menu');
const composerMenu = document.querySelector('#composer-menu');
const modelSettingsDialog = document.querySelector('#model-settings-dialog');
const uploadList = document.querySelector('#upload-list');
const stopTurn = document.querySelector('#stop-turn');
const previewDialog = document.querySelector('#preview-dialog');
const previewPort = document.querySelector('#preview-port');
const previewStatus = document.querySelector('#preview-status');
const previewLink = document.querySelector('#preview-link');

const settingsScreen = document.querySelector('#settings-screen');
const chatIntro = document.querySelector('#chat-intro');
const workspaceMenu = document.querySelector('#workspace-menu');
const switcher = document.querySelector('#switcher');
const connectionSheet = document.querySelector('#connection-sheet');
const providerSetup = document.querySelector('#provider-setup');
const fileContent = document.querySelector('#file-content');
// Moved in and out of the transcript, so it is held by reference rather than looked up by id.
const reviewRow = document.querySelector('#review-changes');
const reviewCount = document.querySelector('#review-count');
const desktop = window.matchMedia('(min-width: 1024px)');
const statusPanel = document.querySelector('#status-panel');
const statusBody = document.querySelector('#status-body');
const providerSelect = document.querySelector('#chat-provider');
const state = { providers: null, providersAt: 0, home: { workspaces: [], listState: 'loading', running: new Map(), filter: 'all', query: '' }, screen: 'home', tab: 'chats', settingsFrom: null, conversations: [], chats: { filter: 'all', query: '' }, lastEventAt: null, following: true, pendingStart: null, session: null, feed: null, view: 0, sessions: [], previewAttempts: new Set(), attachment: null, busy: false, changes: [], conversation: null, fileDirectories: new Map(), filesLoaded: false, models: [], preview: null, projectRoot: null, projectPath: '', turnStatus: null, voiceSupported: false, workspace: null };
let workspacePreviewConfig;

async function api(url, options) {
  let response;
  try {
    response = await fetch(url, { headers: { Accept: 'application/json', ...(options?.headers || {}) }, ...options });
  } catch (cause) {
    if (cause?.name !== 'AbortError') shell.noteController(false);
    const error = new Error(navigator.onLine ? 'Cannot reach the Relay controller.' : 'You are offline.');
    error.network = true;
    throw error;
  }
  shell.noteController(true);
  if (!response.ok) {
    if (response.status === 401 && response.headers.get('X-Relay-Auth') === 'access-key') location.assign('/login');
    const body = await response.json().catch(() => ({}));
    const error = new Error(body.error || 'Relay controller is unavailable.');
    error.status = response.status;
    error.code = body.code;
    throw error;
  }
  return response.status === 204 ? null : response.json();
}

// Rebuilds a list without dropping keyboard focus: controls that carry a data-key get it back.
function swap(container, nodes) {
  const active = container.contains(document.activeElement) ? document.activeElement.dataset.key : null;
  container.replaceChildren(...nodes);
  if (active) container.querySelector(`[data-key="${CSS.escape(active)}"]`)?.focus({ preventScroll: true });
}
// When navigation hides the focused control, focus moves to the new view's heading, never to nowhere.
function rescueFocus(target) {
  const active = document.activeElement;
  if (active && active !== document.body && !active.getClientRects().length) target.focus({ preventScroll: true });
}

function showScreen(name) {
  state.screen = name;
  document.querySelector('#app').dataset.screen = name;
  homeScreen.hidden = name !== 'home';
  settingsScreen.hidden = name !== 'settings';
  workspaceScreen.hidden = name !== 'workspace';
  const gear = document.querySelector('#nav-settings');
  if (name === 'settings') gear.setAttribute('aria-current', 'page'); else gear.removeAttribute('aria-current');
  document.title = name === 'settings' ? 'Settings · Relay' : name === 'workspace' && state.workspace ? `${state.workspace.name} · Relay` : 'Relay';
  if (name === 'settings') rescueFocus(document.querySelector('#settings-title'));
  if (name === 'home') rescueFocus(document.querySelector('#main'));
  renderRail();
}

const atBottom = () => messageList.scrollHeight - messageList.scrollTop - messageList.clientHeight < 80;
const DETAIL_VIEWS = { changes: 'Changes', files: 'Files', status: 'Workspace status' };
function setTab(tab) {
  const detail = DETAIL_VIEWS[tab];
  if (!chatPanel.hidden) state.following = atBottom();
  state.tab = tab;
  document.querySelector('#workspace-header').hidden = Boolean(detail);
  document.querySelector('#panel-header').hidden = !detail;
  document.querySelector('#panel-title').textContent = detail || '';
  document.querySelector('#status-refresh').hidden = tab !== 'status';
  conversationPanel.hidden = tab !== 'chats';
  chatPanel.hidden = true;
  changesPanel.hidden = tab !== 'changes';
  filesPanel.hidden = tab !== 'files';
  statusPanel.hidden = tab !== 'status';
  if (state.workspace) { try { localStorage.setItem('relay-view', JSON.stringify({ workspaceId: state.workspace.id, tab })); } catch {} }
  if (tab === 'files' && !state.filesLoaded) void loadWorkspaceFiles();
  if (tab === 'status') renderStatusPanel();
  rescueFocus(document.querySelector(detail ? '#panel-title' : '#chats-title'));
  renderActiveTask();
  renderRail();
}
function showChat() {
  state.tab = 'chat';
  for (const node of [document.querySelector('#workspace-header'), document.querySelector('#panel-header'), conversationPanel, changesPanel, filesPanel, statusPanel]) node.hidden = true;
  chatPanel.hidden = false;
  if (state.following) messageList.scrollTop = messageList.scrollHeight;
  rescueFocus(messageList.hidden ? chatIntro : messageList);
  renderActiveTask();
  renderRail();
}
// A new chat shows its agent, model and access note in place of an empty transcript.
function showIntro(visible) {
  chatIntro.hidden = !visible;
  // Pinned above the composer, not inside the scrolling options: it is always on screen before a first message.
  document.querySelector('#access-disclosure').hidden = !visible;
  messageList.hidden = visible;
  if (visible) document.querySelector('#jump-latest').hidden = true;
  document.querySelector('#intro-status').textContent = '';
}
// A message about the app itself goes where the user is looking.
function notify(text) {
  if (chatIntro.hidden) appendMessage('system', text);
  else document.querySelector('#intro-status').textContent = text;
}

const RECENT_KEY = 'relay-recent-workspaces';
function readRecents() {
  try { return JSON.parse(localStorage.getItem(RECENT_KEY) || '[]').filter((item) => typeof item?.id === 'string' && Number.isFinite(item.at)).slice(0, 12); } catch { return []; }
}
function rememberWorkspace(id) {
  try { localStorage.setItem(RECENT_KEY, JSON.stringify([{ id, at: Date.now() }, ...readRecents().filter((item) => item.id !== id)].slice(0, 12))); } catch {}
}

// ---------- Shared labels ----------
// Codex reports seconds, Relay's own records milliseconds.
const toMs = (value) => { const number = typeof value === 'number' ? value : Date.parse(value); return Number.isFinite(number) && number > 0 ? (number < 1e12 ? number * 1000 : number) : 0; };
function when(value) {
  const at = toMs(value);
  if (!at) return '';
  const date = new Date(at), days = (Date.now() - at) / 86400000;
  if (date.toDateString() === new Date().toDateString()) return shell.clock(at);
  return date.toLocaleDateString([], days < 6 ? { weekday: 'short' } : { day: 'numeric', month: 'short' });
}
const shortAgo = (value) => shell.ago(value).replace(/^just now$/, 'now').replace(/ min ago$/, 'm').replace(/ h ago$/, 'h').replace(/ d ago$/, 'd');
const isActive = (session) => !finishedStates.has(session.state);
const activeSessions = () => (state.sessions || []).filter(isActive);
const runOf = (session) => (!session ? '' : session.state === 'UNCERTAIN' ? 'uncertain' : isActive(session) ? 'running' : session.state === 'FAILED' ? 'failed' : '');
const RUN_TEXT = { running: 'Working on VM', uncertain: 'Needs recovery', failed: 'Last run failed' };
const providerName = (id) => state.providers?.find((provider) => provider.id === id)?.label || (id === 'claude' ? 'Claude Code' : id === 'codex' ? 'Codex' : id || 'Agent');
const branchText = (workspace) => (workspace.status !== 'ready' ? 'Workspace unavailable' : workspace.gitAvailable ? workspace.branch : 'No Git repository');
const matches = (query, ...texts) => { const needle = query.trim().toLowerCase(); return !needle || texts.some((text) => String(text || '').toLowerCase().includes(needle)); };
const recentMap = () => new Map(readRecents().map((item) => [item.id, item]));
const byRecent = (workspaces) => { const recent = recentMap(); return [...workspaces].sort((a, b) => (recent.get(b.id)?.at || 0) - (recent.get(a.id)?.at || 0)); };

function workspaceRow(workspace, recent) {
  const ready = workspace.status === 'ready';
  const node = element('article', `workspace ${workspace.status}`);
  node.dataset.workspaceId = workspace.id;
  const tile = element('span', 'tile');
  tile.append(icon(workspace.gitAvailable ? 'code' : 'files'));
  const name = element('span', 'workspace__line'), meta = element('span', 'workspace__meta');
  meta.append(element('span', 'workspace-live', ready && workspace.gitAvailable && workspace.changedFileCount ? `${workspace.changedFileCount} change${workspace.changedFileCount === 1 ? '' : 's'}` : ''));
  if (ready && recent) {
    const opened = element('time');
    opened.dateTime = new Date(recent.at).toISOString();
    opened.append(srOnly('Opened '), shortAgo(recent.at));
    meta.append(opened);
  }
  name.append(element('span', `dot${ready ? '' : ' dot--off'}`), element('h2', 'truncate', workspace.name), srOnly(ready ? ', ready' : ', unavailable'), meta);
  const branch = element('span', 'workspace__line workspace__branch');
  if (ready && workspace.gitAvailable) branch.append(icon('git'), srOnly('Branch'));
  branch.append(element('span', 'truncate', branchText(workspace)));
  const body = element('div', 'workspace__body');
  body.append(name, branch);
  const open = makeButton('workspace__open');
  open.setAttribute('aria-label', `Open workspace ${workspace.name}`);
  open.dataset.key = workspace.id;
  open.disabled = !ready;
  open.addEventListener('click', () => openWorkspace(workspace));
  node.append(tile, body, ...(ready ? [icon('forward')] : []), open);
  return node;
}

function setFilter(root, scope, filter) {
  scope.filter = filter;
  for (const node of document.querySelectorAll(`${root} .filter`)) node.setAttribute('aria-pressed', String(node.dataset.filter === filter));
}
function applyWorkspaceFilter() {
  const { filter, query, running, workspaces } = state.home, recent = recentMap();
  let visible = 0;
  for (const node of workspaceList.querySelectorAll('.workspace')) {
    const workspace = workspaces.find((item) => item.id === node.dataset.workspaceId);
    const listed = filter === 'active' ? running.has(workspace?.id) : filter === 'recent' ? recent.has(workspace?.id) : true;
    node.hidden = !workspace || !listed || !matches(query, workspace.name, workspace.branch);
    if (!node.hidden) visible += 1;
  }
  const none = document.querySelector('#workspace-none');
  none.hidden = Boolean(visible) || !workspaceList.querySelector('.workspace');
  none.textContent = query.trim() ? `No workspace matches “${query.trim()}”.` : filter === 'active' ? 'No task is running.' : 'Workspaces you open on this device appear here.';
}

function connectionView() {
  const { online, controller } = shell.net;
  return !online ? ['Offline', 'warn'] : controller === 'down' ? ['Controller unreachable', 'warn'] : controller === 'ok' ? ['Online', 'ok'] : ['Checking', 'idle'];
}
const CODEX_LOGIN = { signed_in: ['Signed in', 'ok'], signed_out: ['Not signed in', 'warn'], pending: ['Waiting for approval', 'run'], cancelled: ['Cancelled', 'idle'], error: ['Needs attention', 'bad'] };
// Without /api/providers the controller offers Codex only, and its sign-in state is all Relay knows.
function agentViews() {
  if (state.providers) return state.providers.map((provider) => { const view = providerStatus(provider); return { id: provider.id, label: provider.label || provider.id, ...view }; });
  const [text, tone] = CODEX_LOGIN[state.codexLogin?.status] || ['Checking', 'idle'];
  return [{ id: 'codex', label: 'Codex', text, tone, usable: tone === 'ok', note: '' }];
}
const dotClass = (tone) => `dot${tone === 'ok' ? '' : tone === 'idle' || tone === 'run' ? ' dot--off' : ' dot--warn'}`;

function renderSetup() {
  const ready = state.home.workspaces.filter((workspace) => workspace.status === 'ready').length;
  // A count is shown only for a list that was actually read: until then, or after a failed read, it is unknown, not zero.
  const { listState } = state.home, known = listState === 'ok';
  const count = known ? `${ready} ready` : listState === 'error' ? 'Unknown' : 'Checking';
  const [connection, tone] = connectionView(), agents = agentViews();
  const strip = document.querySelector('#health-strip');
  const item = (...content) => { const node = element('span', 'health__item'); node.append(...content); return node; };
  const shield = item(icon(shell.net.online ? 'secure' : 'offline'));
  shield.classList.add(tone === 'ok' ? 'tone-accent' : tone === 'warn' ? 'tone-warning' : 'tone-muted');
  strip.replaceChildren(shield, ...agents.map((agent) => item(providerMark(agent.id), element('span', dotClass(agent.tone)))), item(icon('machine'), element('span', 'num truncate', count)), icon('forward'));
  strip.setAttribute('aria-label', `Connection details. Private connection: ${connection}. ${agents.map((agent) => `${agent.label}: ${agent.text}`).join('. ')}. ${known ? `${ready} workspace${ready === 1 ? '' : 's'} ready` : listState === 'error' ? 'Workspace count unavailable' : 'Checking workspaces'}.`);

  const line = (lead, title, trail, onClick, detail) => { const node = element('li'); const content = row({ lead, title, trail, onClick, detail }); if (onClick) content.dataset.key = title; node.append(content); return node; };
  swap(document.querySelector('#setup-list'), [
    line(icon('secure'), 'Private connection', stateLabel(connection, tone)),
    ...agents.map((agent) => line(providerMark(agent.id), agent.label, stateLabel(agent.text, agent.tone, setupIcon(agent.id)), agent.tone === 'ok' || !state.providers ? null : () => openProviderSetup(agent.id), agent.tone === 'ok' ? '' : agent.note)),
    line(icon('machine'), 'Workspaces', !known ? stateLabel(count, listState === 'error' ? 'warn' : 'idle') : stateLabel(ready ? count : 'None yet', ready ? 'ok' : 'idle'), !known || ready ? null : () => { connectionSheet.close(); void openWorkspaceCreator(); }),
  ]);
}

function openConnection(focus) {
  renderSetup();
  updateSyncLine();
  openSheet(connectionSheet);
  if (focus) document.querySelector(`#${focus}`)?.scrollIntoView({ block: 'center' });
}

// What to do about an agent that cannot run yet. Relay never installs or signs in by itself.
const SETUP = {
  missing: { icon: 'install', title: (name) => `Set up ${name}`, action: 'Set up' },
  outdated: { icon: 'update', title: (name) => `Update ${name}`, action: 'How to update' },
  signed_out: { icon: 'key', title: (name) => `Sign in to ${name}`, action: 'Sign in' },
  other: { icon: 'info', title: (name) => `${name} needs attention`, action: 'Details' },
};
function setupKind(provider) {
  if (!provider) return SETUP.other;
  if (provider.installed === false) return SETUP.missing;
  if (provider.compatible === false) return SETUP.outdated;
  return provider.auth?.state === 'signed_out' ? SETUP.signed_out : SETUP.other;
}
function setupIcon(id) { const provider = providerInfo(id); return provider && !providerUsable(provider) && setupKind(provider) !== SETUP.other ? setupKind(provider).icon : undefined; }
function openProviderSetup(id) {
  const provider = providerInfo(id), kind = setupKind(provider), name = providerName(id);
  if (id === 'codex' && kind === SETUP.signed_out) return openConnection('codex-card');
  providerSetup.dataset.providerId = id;
  document.querySelector('#provider-setup-title').textContent = kind.title(name);
  const steps = (...items) => { const list = element('ol', 'rows steps'); for (const text of items) { const node = element('li', 'row'); node.append(element('span', 'row__body', text)); list.append(node); } return list; };
  const body = [];
  if (kind === SETUP.missing) {
    body.push(element('p', 'lead', `${name} was not found by the Relay service on the VM. Relay does not install it for you.`),
      steps('Install the CLI on the VM, following the provider’s instructions.', 'Make sure the Relay service user can run it.', 'Come back and check again.'));
  } else if (kind === SETUP.outdated) {
    body.push(element('p', 'lead', providerStatus(provider).note), facts([['Installed', provider.version ? `v${provider.version}` : 'Unknown version']]), steps('Update the CLI on the VM.', 'Come back and check again.'));
  } else {
    body.push(element('p', 'lead', (kind === SETUP.signed_out && provider?.login?.instructions) || providerStatus(provider).note || 'Relay could not read the status of this agent.'));
    if (provider?.capabilities?.login === 'terminal_instructions' && provider.login?.command) {
      const copy = makeButton('button', 'Copy command');
      copy.addEventListener('click', () => copyText(copy, 'Copy command', provider.login.command, 'Select the command'));
      body.push(element('code', 'command', provider.login.command), copy);
    }
  }
  const status = element('p', 'note');
  status.id = 'provider-setup-status'; status.setAttribute('role', 'status');
  document.querySelector('#provider-setup-body').replaceChildren(...body, status);
  openSheet(providerSetup);
}
async function recheckProvider() {
  const control = document.querySelector('#provider-recheck'), id = providerSetup.dataset.providerId;
  control.disabled = true;
  await loadProviders(true);
  if (!chatIntro.hidden && !state.conversation?.id) await loadModels();
  control.disabled = false;
  if (state.screen === 'settings') void settings.render();
  if (!providerSetup.open) return;
  if (providerUsable(providerInfo(id))) { providerSetup.close(); return; }
  openProviderSetup(id);
  document.querySelector('#provider-setup-status').textContent = `Checked at ${shell.clock(Date.now())}: ${providerStatus(providerInfo(id)).text.toLowerCase()}.`;
}

function updateSyncLine() {
  const line = document.querySelector('#sync-line');
  const at = shell.net.syncedAt;
  line.textContent = !at ? 'Not synced yet' : shell.net.online && shell.net.controller !== 'down' ? `Synced ${shell.clock(at)}` : `Offline data from ${shell.clock(at)}`;
}

async function refreshRunning() {
  const targets = state.home.workspaces.filter((workspace) => workspace.status === 'ready').slice(0, 24);
  const running = new Map();
  await Promise.all(targets.map(async (workspace) => {
    try {
      const { sessions } = await api(`/api/workspaces/${workspace.id}/sessions`);
      const active = sessions.filter((session) => !finishedStates.has(session.state));
      if (active.length) running.set(workspace.id, active);
    } catch { /* an unreachable controller is reported by the connection indicators */ }
  }));
  state.home.running = running;
  paintRunning();
  renderResumeCard();
}
function paintRunning() {
  const { running } = state.home;
  for (const card of workspaceList.querySelectorAll('.workspace')) {
    const sessions = running.get(card.dataset.workspaceId) || [];
    if (!sessions.length) continue;
    const live = card.querySelector('.workspace-live'), uncertain = sessions.some((session) => session.state === 'UNCERTAIN');
    live.dataset.tone = uncertain ? 'warn' : 'run';
    live.textContent = uncertain ? 'Needs recovery' : `${sessions.length} running`;
  }
  applyWorkspaceFilter();
  renderRail();
}

function newestActive() {
  let best = null;
  for (const [workspaceId, sessions] of state.home.running) for (const session of sessions) {
    if (!best || (session.updatedAt || 0) > (best.session.updatedAt || 0)) best = { workspace: state.home.workspaces.find((item) => item.id === workspaceId), session };
  }
  return best?.workspace ? best : null;
}

function renderResumeCard() {
  const card = document.querySelector('#resume-card');
  const best = newestActive();
  card.hidden = !best;
  if (!best) return;
  const uncertain = best.session.state === 'UNCERTAIN';
  document.querySelector('#resume-title').textContent = uncertain ? 'A task needs recovery' : 'Task running';
  document.querySelector('#resume-meta').textContent = `${best.workspace.name} · started ${shell.ago(best.session.createdAt)}`;
  document.querySelector('#resume-task').textContent = uncertain ? 'Review' : 'Return to task';
  card.querySelector('.dot').className = uncertain ? 'dot dot--warn' : 'dot dot--running';
}

async function returnToTask(best) {
  if (!best) return;
  await openWorkspace(best.workspace);
  await openSession({ id: best.session.id }).catch((error) => conversationList.prepend(element('p', 'error', error.message)));
}

async function loadHome(quiet = false) {
  if (!quiet && !state.home.workspaces.length) workspaceList.replaceChildren(element('p', 'loading', 'Loading workspaces…'));
  const refresh = document.querySelector('#refresh-home');
  refresh.disabled = true;
  try {
    const { workspaces } = await api('/api/workspaces');
    state.home.workspaces = workspaces;
    state.home.listState = 'ok';
    shell.noteSynced();
    const recent = recentMap();
    if (!workspaces.length) {
      const welcome = element('section', 'empty-state');
      const choose = makeButton('button button--primary', 'Choose a folder');
      choose.addEventListener('click', openWorkspaceCreator);
      welcome.append(element('h2', '', 'Welcome to Relay'), element('p', '', 'No workspaces are registered on this VM yet.'), element('p', '', 'Pick a folder on your VM to start. You can browse files and review changes without connecting an agent first.'), choose);
      workspaceList.replaceChildren(welcome);
    } else {
      swap(workspaceList, byRecent(workspaces).map((workspace) => workspaceRow(workspace, recent.get(workspace.id))));
      paintRunning();
    }
    applyWorkspaceFilter();
    void refreshRunning();
  } catch (error) {
    if (state.home.workspaces.length && error.network) {
      // Keep the last known list on screen and say so; never present it as live.
      workspaceList.querySelector('.stale-note')?.remove();
      workspaceList.prepend(element('p', 'stale-note tone-warning', `${error.message} Showing the last list from ${shell.clock(shell.net.syncedAt)}.`));
    } else {
      state.home.listState = 'error';
      const failure = element('section', 'error-state');
      const retry = makeButton('button', 'Try again');
      retry.addEventListener('click', () => loadHome());
      failure.append(element('p', '', error.message), retry);
      workspaceList.replaceChildren(failure);
    }
  } finally {
    refresh.disabled = false;
    updateSyncLine();
    renderSetup();
  }
}

function renderWorkspaceHeader() {
  const { workspace } = state;
  if (!workspace) return;
  const git = document.querySelector('#git-status'), badge = document.querySelector('#change-count');
  const count = workspace.gitAvailable ? (state.workspaceLoadedAt ? state.changes.length : workspace.changedFileCount || 0) : 0;
  const files = `${count} changed file${count === 1 ? '' : 's'}`;
  document.querySelector('#workspace-name').textContent = workspace.name;
  document.querySelector('#workspace-meta').textContent = branchText(workspace);
  document.querySelector('#panel-context').textContent = `${workspace.name} · ${branchText(workspace)}`;
  document.querySelector('#chat-workspace').textContent = workspace.name;
  git.setAttribute('aria-label', workspace.gitAvailable ? `Git: ${files} on ${workspace.branch}. Open changes` : 'Git is not set up in this workspace. Open changes');
  badge.hidden = !count;
  badge.textContent = count > 99 ? '99+' : String(count);
  document.querySelector('#menu-change-count').textContent = workspace.gitAvailable ? `${count} file${count === 1 ? '' : 's'}` : 'No Git';
}

async function refreshWorkspaceMetadata() {
  if (!state.workspace) return;
  const { workspaces } = await api('/api/workspaces');
  const workspace = workspaces.find((candidate) => candidate.id === state.workspace.id);
  if (!workspace) return;
  state.workspace = workspace;
  renderWorkspaceHeader();
}

function option(value, label, selected = false) {
  const node = document.createElement('option');
  node.value = value;
  node.textContent = label;
  node.selected = selected;
  return node;
}

function selectedModel() {
  return state.models.find((model) => model.id === modelSelect.value);
}

function populateEfforts() {
  const model = selectedModel();
  effortSelect.replaceChildren(...[...(model?.optionalEffort ? [option('', 'Default', !model.defaultEffort)] : []), ...(model?.efforts || []).map((effort) => option(effort.id, effort.id, effort.id === model.defaultEffort))]);
  effortSelect.disabled = !model?.efforts?.length;
  updateAgentChip();
}

const idOf = (item) => (typeof item === 'string' ? item : item?.id);
const listOf = (value) => (Array.isArray(value) ? value.filter((item) => idOf(item)) : []);
const activeProviderId = () => providerSelect.value || 'codex';
const providerInfo = (id = activeProviderId()) => state.providers?.find((provider) => provider.id === id) || null;
const providerLabel = () => providerInfo()?.label || (activeProviderId() === 'claude' ? 'Claude' : 'Codex');
const providerCapability = (name) => providerInfo()?.capabilities?.[name];

function renderProviderSelect() {
  const field = document.querySelector('#provider-field');
  field.hidden = !state.providers;
  if (!state.providers) { providerSelect.replaceChildren(); return; }
  const previous = providerSelect.value || localStorage.getItem('relay-provider') || '';
  providerSelect.replaceChildren(...state.providers.map((provider) => {
    const view = providerStatus(provider);
    const node = option(provider.id, `${provider.label || provider.id}${view.tone === 'ok' ? '' : ` · ${view.text.toLowerCase()}`}`);
    node.disabled = !providerUsable(provider);
    return node;
  }));
  const fallback = state.providers.find(providerUsable) || state.providers[0];
  const choice = state.providers.find((provider) => provider.id === previous && providerUsable(provider)) || fallback;
  if (choice) providerSelect.value = choice.id;
}

async function loadProviders(force = false) {
  if (!force && state.providersAt && Date.now() - state.providersAt < 60000) return state.providers;
  try {
    const result = await api('/api/providers');
    state.providers = Array.isArray(result?.providers) ? result.providers : null;
    state.providersAt = Date.now();
  } catch (error) {
    // 404 means a Codex-only controller. Any other failure keeps what we knew and retries next time.
    if (error.status === 404) { state.providers = null; state.providersAt = Date.now(); }
  }
  renderProviderSelect();
  renderSetup();
  return state.providers;
}

function updateAccessNote() {
  const note = document.querySelector('#codex-access-note');
  const blocked = providerCapability('approvals') === 'blocked';
  if (activeProviderId() === 'codex' || !state.providers) {
    note.replaceChildren('Codex has full access as the VM user and can read files such as ', Object.assign(document.createElement('code'), { textContent: '.env' }), '.');
  } else {
    note.replaceChildren(`${providerLabel()} runs on the VM as your user and can read files in this workspace, such as `, Object.assign(document.createElement('code'), { textContent: '.env' }), '.');
  }
  if (blocked) note.append(` ${providerInfo()?.capabilities?.approvalsDetail || 'Actions that need approval are blocked, not asked.'}`);
  if (providerCapability('interrupt') === false) note.append(' This agent cannot be stopped from Relay.');
  document.querySelector('label[for="prompt"]').textContent = `Message ${providerLabel()}`;
  prompt.placeholder = `Message ${providerLabel().replace(/ Code$/, '')}…`;
}

const effortLabel = (id) => (id ? id[0].toUpperCase() + id.slice(1) : 'Default');
const selectionSummary = () => [selectedModel()?.name, effortSelect.value].filter(Boolean);

function updateAgentChip() {
  const chip = document.querySelector('#agent-chip');
  const configurable = Boolean(state.providers) || state.models.length > 0;
  chip.hidden = !configurable || !chatIntro.hidden;
  document.querySelector('#open-model-settings').hidden = !configurable;
  document.querySelector('#menu-model').hidden = !configurable;
  const summary = selectionSummary();
  const text = document.querySelector('#agent-chip-text');
  text.replaceChildren(...(summary.length ? [srOnly(`${providerLabel()} · `)] : [providerLabel()]));
  summary.forEach((part, index) => text.append(index ? ' · ' : '', element('span', part === effortSelect.value ? 'effort-name' : '', part)));
  chip.setAttribute('aria-label', `Model and effort for the next message: ${[providerLabel(), ...summary].join(', ')}`);
  for (const mark of [document.querySelector('#agent-chip-mark'), document.querySelector('#chat-mark')]) { mark.hidden = !MARKS.includes(activeProviderId()); mark.setAttribute('name', activeProviderId()); }
  document.querySelector('#chat-provider-name').textContent = `${providerLabel()}: `;
  providerSelect.disabled = Boolean(state.conversation?.id);
  updateAccessNote();
  renderAgentOptions(document.querySelector('#intro-options'), 'intro');
  renderAgentOptions(document.querySelector('#sheet-options'), 'sheet');
}

// Radios and segments drawn from the hidden selects, which stay the single source of what is sent.
function choose(select, value) {
  if (select.value === value) return;
  select.value = value;
  select.dispatchEvent(new Event('change'));
}
function radio(name, scope, select, option, selected) {
  const input = element('input');
  input.type = 'radio'; input.name = `${scope}-${name}`; input.value = option.value; input.checked = selected;
  input.dataset.key = `${scope}-${name}-${option.value}`;
  input.addEventListener('change', () => choose(select, option.value));
  return input;
}
const labelled = (title, className, ...content) => { const node = element('div'); const box = element('div', className); box.setAttribute('role', 'radiogroup'); box.setAttribute('aria-label', title); box.append(...content); node.append(element('h2', 'group-title', title), box); return node; };
function providerOption(provider, scope) {
  const view = providerStatus(provider), name = provider.label || provider.id;
  if (view.usable) {
    const node = element('label', 'option'), body = element('span', 'option__body', name);
    if (view.note) body.append(element('small', '', view.note));
    node.append(radio('provider', scope, providerSelect, { value: provider.id }, providerSelect.value === provider.id), providerMark(provider.id), body, stateLabel(view.text, view.tone));
    return node;
  }
  // Not selectable: show why, and the real next step instead of an inert option.
  const node = element('div', 'rows');
  const setup = row({ title: setupKind(provider).action, onClick: () => { modelSettingsDialog.close(); openProviderSetup(provider.id); }, className: 'tone-accent' });
  setup.dataset.key = `${scope}-setup-${provider.id}`;
  setup.querySelector('.row__body').append(srOnly(`for ${name}`));
  node.append(row({ lead: providerMark(provider.id), title: name, detail: view.note, trail: stateLabel(view.text, view.tone, setupIcon(provider.id)) }), setup);
  node.dataset.providerOption = provider.id;
  return node;
}
function renderAgentOptions(container, scope) {
  const existing = Boolean(state.conversation?.id), blocks = [];
  if (state.providers && !existing) {
    const block = labelled('Provider', 'options', ...state.providers.map((provider) => providerOption(provider, scope)));
    block.append(element('p', 'note option-note', 'A chat keeps its provider once it starts.'));
    blocks.push(block);
  }
  const models = [...modelSelect.options];
  if (models.length > 6) {
    const proxy = modelSelect.cloneNode(true), field = element('label', 'field', 'Model');
    proxy.removeAttribute('id'); proxy.dataset.key = `${scope}-model`; proxy.value = modelSelect.value;
    proxy.addEventListener('change', () => choose(modelSelect, proxy.value));
    field.append(proxy); blocks.push(field);
  } else if (models.length) {
    blocks.push(labelled('Model', 'options', ...models.map((option) => { const node = element('label', 'option'); node.append(radio('model', scope, modelSelect, option, option.value === modelSelect.value), element('span', 'option__body', option.textContent)); return node; })));
  }
  const efforts = [...effortSelect.options];
  if (efforts.length) blocks.push(labelled('Effort', 'segments', ...efforts.map((option) => { const node = element('label'); node.append(radio('effort', scope, effortSelect, option, option.value === effortSelect.value), element('span', '', effortLabel(option.value))); return node; })));
  if (existing) blocks.push(element('p', 'note', `This chat stays with ${providerLabel()}.`));
  swap(container, blocks);
}

async function loadModels(preferredProvider) {
  await loadProviders();
  if (preferredProvider && providerInfo(preferredProvider)) providerSelect.value = preferredProvider;
  const id = activeProviderId();
  const info = providerInfo(id);
  if (info) {
    // Contract: capabilities.models = [{ id, label, defaultEffort, efforts: [string] }].
    // Efforts are optional for non-Codex providers, so they get an explicit "Default" choice.
    state.models = providerModels(info).map((model) => ({ id: model.id, name: model.name, defaultEffort: model.defaultEffort, optionalEffort: id !== 'codex' && model.efforts.length > 0, efforts: model.efforts.map((effort) => ({ id: effort })) }));
  } else {
    try {
      const { models } = await api('/api/codex/models');
      state.models = models;
    } catch { state.models = []; }
  }
  modelSelect.replaceChildren(...state.models.map((model) => option(model.id, model.name)));
  modelSelect.disabled = !state.models.length;
  populateEfforts();
}

function selectConversationModel(conversation) {
  if (conversation?.provider && providerSelect.querySelector(`option[value="${CSS.escape(conversation.provider)}"]`)) providerSelect.value = conversation.provider;
  if (!conversation?.model || !state.models.some((model) => model.id === conversation.model)) return;
  modelSelect.value = conversation.model;
  populateEfforts();
}

function projectPathLabel() {
  return state.projectPath ? `Home / ${state.projectPath}` : 'Home';
}

function treeRow(entry, level) {
  const directory = entry.kind !== 'file';
  const node = makeButton(`directory-row child-directory${directory ? '' : ' file-entry'}`, icon(directory ? 'files' : 'file'), element('span', '', entry.name));
  node.setAttribute('role', 'treeitem');
  node.setAttribute('aria-level', String(level));
  node.dataset.key = entry.path;
  return node;
}

function workspaceFileRow(entry) {
  const node = treeRow(entry, entry.path.split('/').length);
  node.classList.add('workspace-file-row');
  if (entry.kind === 'directory') {
    node.setAttribute('aria-expanded', String(state.fileDirectories.get(entry.path)?.expanded === true));
    node.append(icon('expand'));
    node.addEventListener('click', () => toggleWorkspaceDirectory(entry.path));
  } else {
    for (const type of ['pointerenter', 'pointerdown', 'focus']) node.addEventListener(type, () => prefetchWorkspaceFile(entry.path));
    node.addEventListener('click', () => openWorkspaceFile(entry.path));
  }
  return node;
}

function renderWorkspaceFiles() {
  const root = state.fileDirectories.get('');
  document.querySelector('#file-location').textContent = state.workspace?.name || '';
  if (!root) return workspaceFiles.replaceChildren(element('p', 'loading', 'Loading workspace files…'));
  const entriesOf = (directory) => (directory.entries.length ? directory.entries.map((entry) => {
    const node = workspaceFileRow(entry), open = entry.kind === 'directory' && state.fileDirectories.get(entry.path);
    if (!open?.expanded) return node;
    const wrapper = element('div', 'workspace-file-branch'), children = element('div', 'directory-children');
    children.setAttribute('role', 'group');
    children.append(...entriesOf(open));
    wrapper.append(node, children);
    return wrapper;
  }) : [element('p', 'empty', directory.loading ? 'Loading…' : 'No visible files here.')]);
  swap(workspaceFiles, entriesOf(root));
}

async function loadWorkspaceFiles(directory = '') {
  if (!state.workspace) return;
  if (!state.fileDirectories.has(directory)) state.fileDirectories.set(directory, { entries: [], loading: true });
  renderWorkspaceFiles();
  try {
    const result = await api(`/api/workspaces/${state.workspace.id}/files?path=${encodeURIComponent(directory)}`);
    state.fileDirectories.set(directory, { entries: result.entries, expanded: directory ? state.fileDirectories.get(directory)?.expanded : true });
    state.filesLoaded = true;
    renderWorkspaceFiles();
  } catch (error) {
    workspaceFiles.replaceChildren(element('p', 'error', error.message));
  }
}

async function toggleWorkspaceDirectory(directory) {
  const current = state.fileDirectories.get(directory);
  if (current?.expanded) {
    current.expanded = false;
    renderWorkspaceFiles();
    return;
  }
  if (current) {
    current.expanded = true;
    renderWorkspaceFiles();
    return;
  }
  state.fileDirectories.set(directory, { entries: [], expanded: true, loading: true });
  await loadWorkspaceFiles(directory);
}

function projectDirectoryRow(directory) {
  const node = treeRow(directory, 1);
  node.append(icon('forward'));
  node.addEventListener('click', () => loadProjectDirectories(directory.path));
  return node;
}

async function loadProjectDirectories(nextPath = '') {
  const location = document.querySelector('#project-location');
  const list = document.querySelector('#project-directories');
  if (!state.projectRoot) return;
  list.replaceChildren(element('p', 'loading', 'Loading folders…'));
  try {
    const result = await api(`/api/project-roots/${state.projectRoot}/directories?path=${encodeURIComponent(nextPath)}`);
    state.projectPath = result.path;
    location.textContent = projectPathLabel();
    document.querySelector('#folder-create-location').textContent = `Create in ${projectPathLabel()}`;
    document.querySelector('#up-folder').disabled = !state.projectPath;
    swap(list, result.directories.length ? result.directories.map(projectDirectoryRow) : [element('p', 'empty', 'No visible subfolders here.')]);
  } catch (error) {
    list.replaceChildren(element('p', 'error', error.message));
  }
}

async function openWorkspaceCreator() {
  const status = document.querySelector('#project-creator-status');
  status.textContent = '';
  document.querySelector('#folder-browser').hidden = false;
  document.querySelector('#folder-creator').hidden = true;
  document.querySelector('#folder-picker-title').textContent = 'Choose project folder';
  openSheet(workspaceCreator);
  try {
    const { roots } = await api('/api/project-roots');
    state.projectRoot = roots[0]?.id || null;
    state.projectPath = '';
    if (state.projectRoot) await loadProjectDirectories();
    else document.querySelector('#project-directories').replaceChildren(element('p', 'empty', 'The VM home folder is not available.'));
  } catch (error) {
    status.textContent = error.message;
  }
}

function showFolderCreator() {
  document.querySelector('#folder-browser').hidden = true;
  document.querySelector('#folder-creator').hidden = false;
  document.querySelector('#folder-picker-title').textContent = 'New folder';
  document.querySelector('#project-creator-status').textContent = '';
  document.querySelector('#project-name').value = '';
  document.querySelector('#project-name').focus();
}

function hideFolderCreator() {
  document.querySelector('#folder-creator').hidden = true;
  document.querySelector('#folder-browser').hidden = false;
  document.querySelector('#folder-picker-title').textContent = 'Choose project folder';
}

async function addProject(action) {
  const status = document.querySelector('#project-creator-status');
  const create = document.querySelector('#create-project');
  const open = document.querySelector('#open-folder');
  if (!state.projectRoot) return;
  create.disabled = true;
  open.disabled = true;
  status.textContent = action === 'create' ? 'Creating folder…' : 'Opening folder…';
  try {
    const body = action === 'create'
      ? { action, rootId: state.projectRoot, parentPath: state.projectPath, name: document.querySelector('#project-name').value.trim() }
      : { action: 'open', rootId: state.projectRoot, path: state.projectPath };
    const { workspace } = await api('/api/projects', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    workspaceCreator.close();
    await openWorkspace(workspace);
    await createConversation();
  } catch (error) {
    status.textContent = error.message;
  } finally {
    create.disabled = false;
    open.disabled = false;
  }
}

// One row per chat. An active run belongs to its chat; a run whose chat is not listed yet gets its own row.
function chatEntries() {
  const sessions = state.sessions || [], listed = new Set(state.conversations.map((conversation) => conversation.id));
  const chats = state.conversations.map((conversation) => {
    const session = sessions.find((candidate) => candidate.threadId === conversation.id), run = runOf(session);
    const title = conversation.name || 'Untitled chat', preview = String(conversation.preview || '').trim();
    const repeats = !preview || preview.startsWith(title.replace(/(…|\.{3})$/, '')) || title.startsWith(preview);
    const who = [providerName(conversation.provider), conversation.model].filter(Boolean).join(' · ');
    return { key: `chat-${conversation.id}`, id: conversation.id, provider: conversation.provider, title, run, session, preview: RUN_TEXT[run] || (repeats ? who : preview), at: Math.max(toMs(conversation.updatedAt), session?.updatedAt || 0), open: () => openConversation(conversation) };
  });
  const orphans = sessions.filter((session) => isActive(session) && !listed.has(session.threadId)).map((session) => {
    const run = runOf(session);
    return { key: `session-${session.id}`, id: session.threadId, provider: session.provider || 'codex', title: run === 'uncertain' ? 'Needs recovery' : 'Task running', run, session, preview: `Started ${shell.ago(session.createdAt)}`, at: session.updatedAt || session.createdAt, open: () => openSession(session) };
  });
  const urgent = (entry) => Number(['running', 'uncertain'].includes(entry.run));
  return [...orphans, ...chats].sort((a, b) => urgent(b) - urgent(a) || b.at - a.at);
}
const isOpenChat = (entry) => state.tab === 'chat' && (entry.id ? entry.id === state.conversation?.id : entry.session?.id === state.session?.id);
function openEntry(entry) {
  void Promise.resolve(entry.open()).catch((error) => { if (!state.session) setBusy(false); if (state.tab === 'chat') notify(error.message); else conversationList.prepend(element('p', 'error', error.message)); });
}

function conversationRow(entry) {
  const urgent = ['running', 'uncertain'].includes(entry.run);
  const line = element('span', 'chat__line'), body = element('span', 'chat__body');
  line.append(element('strong', 'truncate', entry.title));
  if (entry.run) line.append(runMark(entry.run), srOnly(entry.run === 'uncertain' ? 'State uncertain' : entry.run === 'failed' ? 'Failed' : 'Running'));
  if (entry.at) { const time = element('time', '', when(entry.at)); time.dateTime = new Date(entry.at).toISOString(); line.append(time); }
  body.append(line, element('span', 'chat__preview truncate', entry.preview));
  const node = makeButton(`conversation-row${urgent ? ' session-row' : ''}${entry.run === 'uncertain' ? ' attention' : ''}`, providerMark(entry.provider), srOnly(`${providerName(entry.provider)}: `), body);
  node.dataset.key = entry.key;
  node.addEventListener('click', () => openEntry(entry));
  return node;
}

function renderConversations() {
  const { filter, query } = state.chats, entries = chatEntries();
  if (!entries.length) { conversationList.replaceChildren(emptyState('No Relay conversations yet', 'Start one when you are ready. Your work stays on the VM.')); document.querySelector('#conversation-none').hidden = true; return; }
  const visible = entries.filter((entry) => (filter === 'all' || (filter === 'running') === ['running', 'uncertain'].includes(entry.run)) && matches(query, entry.title, entry.preview, providerName(entry.provider)));
  swap(conversationList, visible.map(conversationRow));
  const none = document.querySelector('#conversation-none');
  none.hidden = Boolean(visible.length);
  none.textContent = query.trim() ? `No chat matches “${query.trim()}”.` : filter === 'running' ? 'Nothing is running in this workspace.' : 'No saved chats.';
}

// ---------- Switcher and desktop rail ----------
function switchWorkspaceRow(workspace, current) {
  const body = element('span', 'row__body'), recent = recentMap().get(workspace.id), sessions = state.home.running.get(workspace.id) || [];
  body.append(element('span', 'truncate', workspace.name), element('small', 'truncate tone-muted', branchText(workspace)));
  const node = makeButton('switch-ws', icon(workspace.gitAvailable ? 'code' : 'files'), body);
  if (sessions.length) { const uncertain = sessions.some((session) => session.state === 'UNCERTAIN'); node.append(runMark(uncertain ? 'uncertain' : 'running'), srOnly(uncertain ? 'Needs recovery' : 'Task running')); }
  if (recent) node.append(element('time', '', shortAgo(recent.at)));
  if (current) node.setAttribute('aria-current', 'true');
  node.disabled = workspace.status !== 'ready';
  node.dataset.key = `ws-${workspace.id}`;
  node.addEventListener('click', () => { switcher.close(); if (state.screen === 'workspace' && workspace.id === state.workspace?.id) backToChats(); else void openWorkspace(workspace); });
  return node;
}
function switchChatRow(entry) {
  const body = element('span', 'row__body');
  body.append(element('span', 'truncate', entry.title));
  const node = makeButton('switch-chat', providerMark(entry.provider), srOnly(`${providerName(entry.provider)}: `), body);
  if (entry.run) node.append(runMark(entry.run), srOnly(entry.run === 'uncertain' ? 'State uncertain' : entry.run === 'failed' ? 'Failed' : 'Running'));
  if (entry.at) node.append(element('time', '', when(entry.at)));
  if (isOpenChat(entry)) node.setAttribute('aria-current', 'page');
  node.dataset.key = entry.key;
  node.addEventListener('click', () => { switcher.close(); openEntry(entry); });
  return node;
}
const readyWorkspaces = () => byRecent(state.home.workspaces).filter((workspace) => workspace.status === 'ready');
function renderSwitcher() {
  const query = document.querySelector('#switcher-search').value, current = state.workspace;
  const others = readyWorkspaces().filter((workspace) => workspace.id !== current?.id);
  const groups = (current ? [current, ...others] : others).map((workspace) => {
    const own = workspace.id === current?.id, hit = matches(query, workspace.name, workspace.branch);
    const chats = own ? chatEntries().filter((entry) => hit || matches(query, entry.title)) : [];
    if (!hit && !chats.length) return null;
    const node = element('div', 'switch-group');
    node.append(switchWorkspaceRow(workspace, false), ...chats.map(switchChatRow));
    return node;
  }).filter(Boolean);
  swap(document.querySelector('#switcher-body'), groups);
  document.querySelector('#switcher-none').hidden = Boolean(groups.length);
}
function openSwitcher() {
  document.querySelector('#switcher-search').value = '';
  document.querySelector('#switcher-new-chat').setAttribute('aria-label', `New chat in ${state.workspace.name}`);
  renderSwitcher();
  openSheet(switcher);
}
let railKey = '';
function renderRail() {
  const rail = document.querySelector('#rail-body');
  if (!desktop.matches) return;
  const inWorkspace = state.screen === 'workspace' && state.workspace;
  const inChat = inWorkspace && state.tab !== 'chats';
  const entries = inWorkspace ? chatEntries() : [];
  const others = readyWorkspaces().filter((workspace) => !inChat || workspace.id !== state.workspace.id);
  // Built from the data that is shown, so live events do not rebuild the rail under the pointer.
  const key = JSON.stringify([state.screen, state.tab, state.workspace?.id, state.conversation?.id, state.session?.id, entries.map((entry) => [entry.key, entry.title, entry.run, when(entry.at)]), others.map((workspace) => [workspace.id, workspace.name, workspace.branch, recentMap().get(workspace.id) && shortAgo(recentMap().get(workspace.id).at)]), [...state.home.running].map(([id, sessions]) => [id, sessions.map((session) => session.id + session.state)])]);
  if (key === railKey) return;
  railKey = key;
  const blocks = [];
  if (inChat) {
    const title = element('h2', 'group-title', state.workspace.name), add = makeButton('icon-button', icon('add'));
    add.id = 'rail-new-chat'; add.setAttribute('aria-label', `New chat in ${state.workspace.name}`); add.addEventListener('click', createConversation);
    title.append(add);
    const all = makeButton('menu__item', icon('history'), element('span', '', 'All chats'));
    all.id = 'rail-chats'; all.addEventListener('click', backToChats);
    blocks.push(title, all, ...entries.map(switchChatRow));
  } else if (!inWorkspace && state.home.running.size) {
    blocks.push(element('h2', 'group-title', 'Running now'));
    for (const [id, sessions] of state.home.running) {
      const workspace = state.home.workspaces.find((item) => item.id === id);
      if (workspace) for (const session of sessions) blocks.push(switchChatRow({ key: `run-${session.id}`, provider: session.provider || 'codex', title: `Task in ${workspace.name}`, run: runOf(session), at: session.createdAt, open: () => returnToTask({ workspace, session }) }));
    }
  }
  if (others.length) blocks.push(element('h2', 'group-title', inChat ? 'Other workspaces' : 'Workspaces'), ...others.map((workspace) => switchWorkspaceRow(workspace, inWorkspace && workspace.id === state.workspace.id)));
  swap(rail, blocks);
}

async function loadWorkspaceData() {
  const workspaceId = state.workspace.id;
  await loadProviders();
  // Conversations are listed per provider; a failure of an optional provider must not hide Codex chats.
  const listIds = state.providers ? state.providers.filter((provider) => provider.installed !== false).map((provider) => provider.id) : [null];
  const [lists, changes, sessions] = await Promise.all([
    Promise.all(listIds.map((id) => api(`/api/workspaces/${workspaceId}/conversations${id ? `?provider=${id}` : ''}`).catch((error) => { if (!id || id === 'codex') throw error; return { conversations: [] }; }))),
    api(`/api/workspaces/${workspaceId}/changes`),
    api(`/api/workspaces/${workspaceId}/sessions`),
  ]);
  const conversations = { conversations: lists.flatMap((list, index) => list.conversations.map((conversation) => ({ provider: listIds[index] || 'codex', ...conversation }))) };
  if (state.workspace?.id !== workspaceId) return;
  state.sessions = sessions.sessions;
  state.changes = changes.changes;
  state.workspaceLoadedAt = Date.now();
  state.conversations = conversations.conversations;
  renderConversations();
  changesList.replaceChildren(...(state.changes.length
    ? state.changes.map(changeRow)
    : [emptyState(state.workspace.gitAvailable ? 'No changed files' : 'Git is not set up', state.workspace.gitAvailable ? 'Nothing has changed on this VM since the last handoff.' : 'Initialize Git in your agent to view Relay changes and handoffs.')]));
  renderWorkspaceHeader();
  renderReviewRow();
  renderActiveTask();
  renderRail();
  if (!statusPanel.hidden) renderStatusPanel();
}

function emptyState(title, text) {
  const box = element('div', 'empty-state');
  box.append(element('h2', '', title), element('p', '', text));
  return box;
}

function renderActiveTask() {
  const banner = document.querySelector('#active-task');
  const active = activeSessions();
  banner.hidden = !state.workspace || !active.length || !chatPanel.hidden;
  if (banner.hidden) return;
  const uncertain = active.some((session) => session.state === 'UNCERTAIN');
  document.querySelector('#active-task-mark').replaceChildren(runMark(uncertain ? 'uncertain' : 'running'));
  document.querySelector('#active-task-text').textContent = uncertain ? 'A task needs recovery' : `Task running · started ${shell.ago(active[0].createdAt)}`;
  document.querySelector('#return-task').textContent = uncertain ? 'Review' : 'Return to task';
}

// The change count belongs to the workspace, so it is shown only after a run ended and was re-read.
function renderReviewRow() {
  const count = state.changes.length, show = !state.busy && Boolean(state.conversation?.id) && state.workspace?.gitAvailable && count > 0;
  const follow = atBottom();
  reviewRow.hidden = !show;
  reviewCount.textContent = `Changes · ${count} file${count === 1 ? '' : 's'}`;
  if (show) messageList.append(reviewRow); else reviewRow.remove();
  if (follow) messageList.scrollTop = messageList.scrollHeight;
}

function statusCard(title, ...content) {
  const node = group(title, ...content);
  node.classList.add('status-card');
  return node;
}

function renderStatusPanel() {
  const workspace = state.workspace;
  if (!workspace) return;
  const active = activeSessions(), recent = (state.sessions || []).slice(0, 4), { session, conversation } = state;
  const [connection, tone] = connectionView();
  const rows = (...items) => { const node = element('div', 'rows'); node.append(...items); return node; };
  const readable = (value) => value[0] + value.slice(1).toLowerCase().replaceAll('_', ' ');
  const cards = [statusCard('Workspace', rows(
    row({ lead: icon('machine'), title: 'Workspace machine', detail: state.workspaceLoadedAt ? `Checked ${shell.clock(state.workspaceLoadedAt)} (${shell.ago(state.workspaceLoadedAt)})` : 'Not checked yet', trail: stateLabel(workspace.status === 'ready' ? 'Ready' : 'Unavailable', workspace.status === 'ready' ? 'ok' : 'warn') }),
    row({ lead: icon('secure'), title: 'Private connection', trail: stateLabel(connection, tone) }),
    row({ lead: icon('preview'), title: 'Private preview', detail: state.preview ? `Port ${state.preview.port}` : 'None open', onClick: openPreviewSheet }),
  ))];
  if (conversation || session) {
    const details = [['Chat', document.querySelector('#chat-title').textContent || 'New chat'], ['Provider', providerLabel(), conversation?.id ? 'Fixed for this chat' : '']];
    const model = [selectedModel()?.name, effortSelect.value && `${effortSelect.value} effort`].filter(Boolean).join(', ');
    if (model) details.push(['Next message', model]);
    details.push(['State', document.querySelector('#chat-status').textContent]);
    if (session) details.push(['Started', `${when(session.createdAt)} (${shell.ago(session.createdAt)})`], ['Last event', '']);
    const list = facts(details);
    if (session) { const last = list.lastElementChild.querySelector('dd'); last.id = 'chat-updated'; last.textContent = lastEventText(); }
    const card = statusCard('Session details', list);
    card.id = 'session-details';
    cards.push(card);
  }
  const git = statusCard('Git and changes', facts([
    ['Git', workspace.gitAvailable ? 'Ready' : 'Not initialized', workspace.gitAvailable ? '' : 'Ask your agent to initialize Git when you are ready.'],
    ['Branch', workspace.gitAvailable ? workspace.branch : '—'],
    ['Changed files', String(workspace.gitAvailable ? state.changes.length : 0)],
    ['Last handoff', workspace.handoffReady ? 'Mac → VM done' : 'Not completed', 'Transfers are started from your own machine.'],
    ['Writer lock', active.length ? 'Held by running task' : 'Free', active.length ? 'New tasks and transfers wait until it ends.' : ''],
  ]));
  const runs = statusCard('Agent runs', facts([
    ['Active task', active.length ? (active.some((item) => item.state === 'UNCERTAIN') ? 'Needs recovery' : `Running · ${shell.ago(active[0].createdAt)}`) : 'None'],
    ...recent.map((item) => [item.id.slice(0, 8), readable(item.state), `${providerName(item.provider || 'codex')} · ${shell.ago(item.createdAt)}`]),
  ]));
  const security = element('div', 'disclosure'), text = element('p');
  text.append(...[...document.querySelector('#codex-access-note').childNodes].map((node) => node.cloneNode(true)), ' Relay stores messages and action summaries, not command output.');
  security.append(icon('secure'), text);
  cards.push(git, runs, statusCard('Security', security));
  swap(statusBody, cards);
}
async function refreshStatus() {
  const control = document.querySelector('#status-refresh');
  control.disabled = true;
  try { await refreshWorkspaceMetadata(); await loadWorkspaceData(); } catch { /* the connection row says why */ }
  control.disabled = false;
  renderStatusPanel();
}

// Porcelain XY: X is the index, Y the working tree.
const CHANGE_NAMES = { M: 'Modified', A: 'Added', D: 'Deleted', R: 'Renamed', C: 'Copied', T: 'Type changed', U: 'Conflicted' };
function changeView(status) {
  if (status.includes('?')) return ['U', 'success', 'Untracked'];
  const staged = status[0]?.trim(), working = status[1]?.trim(), letter = working || staged || 'M';
  const conflict = status.includes('U');
  const tone = conflict || letter === 'D' ? 'danger' : letter === 'A' ? 'success' : 'warning';
  return [conflict ? '!' : letter, tone, `${conflict ? 'Conflicted' : CHANGE_NAMES[letter] || 'Changed'}${conflict ? '' : staged ? (working ? ' · partly staged' : ' · staged') : ''}`];
}
function changeRow(change) {
  const [letter, tone, text] = changeView(change.status), parts = change.path.split('/'), name = parts.pop();
  const mark = element('span', `file-state tone-${tone}`, letter);
  mark.setAttribute('aria-hidden', 'true');
  const body = element('span', 'row__body');
  body.append(element('strong', '', name), element('small', '', [parts.join('/'), change.previewAllowed ? text : `${text} · Protected`].filter(Boolean).join(' · ')));
  const node = makeButton('change-row', mark, body, icon(change.previewAllowed ? 'forward' : 'protected'));
  node.dataset.key = change.path;
  if (change.previewAllowed) node.addEventListener('click', () => openFile(change.path, text));
  else node.disabled = true;
  return node;
}

async function openWorkspace(workspace) {
  detachSession();
  state.workspace = workspace;
  state.attachment = null;
  renderAttachment();
  state.conversation = null;
  state.fileDirectories = new Map();
  state.filesLoaded = false;
  state.preview = null;
  state.workspaceLoadedAt = null;
  state.sessions = [];
  state.conversations = [];
  state.changes = [];
  state.lastEventAt = null;
  closeSearch('chat');
  setFilter('#chat-filters', state.chats, 'all');
  document.querySelector('#conversation-none').hidden = true;
  rememberWorkspace(workspace.id);
  renderWorkspaceHeader();
  showScreen('workspace');
  setTab('chats');
  conversationList.replaceChildren(element('p', 'loading', 'Loading conversations…'));
  changesList.replaceChildren(element('p', 'loading', 'Loading changes…'));
  workspaceFiles.replaceChildren(element('p', 'loading', 'Open Files to browse this workspace.'));
  try {
    await loadWorkspaceData();
  } catch (error) {
    conversationList.replaceChildren(element('p', 'error', error.message));
    changesList.replaceChildren(element('p', 'error', error.message));
  }
}

function canPublishPreview() {
  return ['STARTING', 'RUNNING'].includes(state.session?.state) && state.session.phase !== 'finishing';
}

function previewUnavailable() {
  return finishedStates.has(state.session?.state)
    ? 'This task has ended. Start a new task with a running VM server to open a preview.'
    : 'Start a task with a running VM server to open a preview.';
}

async function findWorkspacePreview(port) {
  const workspaceId = state.workspace?.id;
  if (!workspaceId) return null;
  workspacePreviewConfig ??= api('/workspace-previews.json').catch(() => ({}));
  const saved = (await workspacePreviewConfig)?.[workspaceId];
  if (!Number.isInteger(saved?.port) || saved.port < 1024 || saved.port > 65535) return null;
  const sourcePorts = Array.isArray(saved.sourcePorts) ? saved.sourcePorts : [];
  if (port !== undefined && saved.port !== Number(port) && !sourcePorts.includes(Number(port))) return null;
  const target = new URL(location.origin);
  target.port = saved.port;
  if (typeof saved.path === 'string' && saved.path.startsWith('/')) target.pathname = saved.path;
  return { port: saved.port, url: target.href, saved: true };
}

function openPreviewDialog(message) {
  previewStatus.textContent = message ?? (state.preview ? `Private link ready on port ${state.preview.port}.`
    : canPublishPreview() ? 'Enter the port used by the development server on this VM.' : previewUnavailable());
  previewLink.hidden = !state.preview;
  document.querySelector('#stop-preview').disabled = !state.preview || state.preview.saved;
  if (!previewDialog.open) previewDialog.showModal();
}

function publishPreview(port) {
  return api(`/api/workspaces/${state.workspace.id}/preview`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ port, sessionId: state.session.id }),
  });
}

function clearPreview() {
  state.preview = null;
  previewLink.hidden = true;
  previewLink.removeAttribute('href');
  document.querySelector('#stop-preview').disabled = true;
}

function showPreview(preview) {
  state.preview = preview;
  previewPort.value = String(preview.port);
  previewStatus.textContent = `Private link ready on port ${preview.port}.`;
  previewLink.href = preview.url;
  previewLink.hidden = false;
  document.querySelector('#stop-preview').disabled = Boolean(preview.saved);
}

async function createPreview(event) {
  event.preventDefault();
  const view = state.view;
  const port = previewPort.value;
  const submit = document.querySelector('#preview-form button[type="submit"]');
  submit.disabled = true;
  previewStatus.textContent = 'Checking the VM port…';
  previewLink.hidden = true;
  try {
    const saved = await findWorkspacePreview(port);
    if (view !== state.view) return;
    if (saved) { showPreview(saved); return; }
    if (!canPublishPreview()) { previewStatus.textContent = previewUnavailable(); return; }
    const { preview } = await publishPreview(port);
    if (view !== state.view) return;
    if (canPublishPreview()) showPreview(preview);
    else previewStatus.textContent = previewUnavailable();
  } catch (error) {
    if (view === state.view) previewStatus.textContent = error.message;
  } finally {
    submit.disabled = false;
  }
}

async function stopPreview() {
  if (!state.preview || state.preview.saved) return;
  const button = document.querySelector('#stop-preview');
  button.disabled = true;
  previewStatus.textContent = 'Removing private link…';
  try {
    await api(`/api/workspaces/${state.workspace.id}/preview?port=${state.preview.port}`, { method: 'DELETE' });
    previewStatus.textContent = 'Private link removed. Your local development server is still running.';
    clearPreview();
  } catch (error) {
    previewStatus.textContent = error.message;
    button.disabled = false;
  }
}

// Codex is the controller default, so only other providers need an explicit query.
const providerQuery = (provider) => (provider && provider !== 'codex' ? `?provider=${encodeURIComponent(provider)}` : '');

function setChatStatus(text, kind) {
  const node = document.querySelector('#chat-status');
  node.textContent = text;
  node.dataset.state = kind ?? (/fail|unavailable|needs attention|not confirmed/i.test(text) ? 'bad' : /offline|reconnecting|uncertain|stopping|needs/i.test(text) ? 'warn' : /working|starting|sending|saving|loading|finishing|accepted/i.test(text) ? 'running' : /^completed$/i.test(text) ? 'done' : 'idle');
  const mark = { running: () => element('span', 'dot'), warn: () => icon('alert', 'tone-warning'), bad: () => icon('failed', 'tone-danger') }[node.dataset.state];
  document.querySelector('#chat-state-mark').replaceChildren(...(mark ? [mark()] : []));
}

const lastEventText = () => (state.lastEventAt ? shell.clockSeconds(state.lastEventAt) : 'None received yet');
function markUpdated() {
  state.lastEventAt = Date.now();
  const node = document.querySelector('#chat-updated');
  if (node) node.textContent = lastEventText();
}

function appendMessage(role, text, at) {
  const follow = atBottom();
  const message = element('article', `message ${role}`);
  const content = element('div', 'message-content');
  renderMarkdown(content, text);
  if (role !== 'system') message.append(element('span', 'message-author sr-only', role === 'user' ? 'You' : providerLabel()));
  message.append(content);
  if (role === 'user') {
    const edit = makeButton('icon-button edit-message', icon('edit'));
    edit.setAttribute('aria-label', 'Edit & resend');
    edit.title = 'Edit & resend';
    edit.addEventListener('click', () => {
      prompt.value = text;
      resizePrompt();
      saveDraft();
      prompt.focus();
    });
    const meta = element('span', 'message-meta');
    if (at) { const time = element('time', 'message-time', shell.clock(at)); time.dateTime = new Date(at).toISOString(); meta.append(time); }
    message.append(edit, meta);
  }
  messageList.append(message);
  if (follow) messageList.scrollTop = messageList.scrollHeight;
  return content;
}

function appendPreviewLink(preview) {
  const message = element('article', 'message preview-message');
  const title = element('p', 'preview-title', `Preview ready · port ${preview.port}`);
  const link = element('a', 'preview-open', 'Open on this phone');
  link.href = preview.url;
  link.target = '_blank';
  link.rel = 'noopener';
  message.append(title, link);
  messageList.append(message);
  messageList.scrollTop = messageList.scrollHeight;
}

async function publishDetectedPreviews(text) {
  const view = state.view;
  for (const port of localPreviewPorts(text)) {
    if (view !== state.view) return;
    if (!canPublishPreview() || state.previewAttempts.has(port)) continue;
    state.previewAttempts.add(port);
    if (await findWorkspacePreview(port) || view !== state.view || !canPublishPreview()) continue;
    // A persisted event shows success. Explicit preview actions show any error.
    await publishPreview(port).catch(() => {});
  }
}

async function openChatPreview(event) {
  const link = event.target.closest('.message-content a');
  if (!link || !state.workspace) return;
  const source = new URL(link.href);
  const port = Number(source.port);
  if (!['http:', 'https:'].includes(source.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(source.hostname) || port < 1024) return;
  event.preventDefault();
  previewPort.value = String(port);
  const view = state.view;
  const previewWindow = window.open('', '_blank');
  if (previewWindow) previewWindow.opener = null;
  try {
    const saved = await findWorkspacePreview(port);
    if (view !== state.view || (!saved && !canPublishPreview())) {
      previewWindow?.close();
      if (view === state.view) openPreviewDialog(previewUnavailable());
      return;
    }
    const preview = saved ?? (await publishPreview(port)).preview;
    if (view !== state.view || (!saved && !canPublishPreview())) {
      previewWindow?.close();
      if (view === state.view) openPreviewDialog(previewUnavailable());
      return;
    }
    const target = new URL(preview.url);
    if (!saved || source.pathname !== '/') target.pathname = source.pathname;
    target.search = source.search;
    target.hash = source.hash;
    showPreview({ ...preview, url: target.href });
    if (previewWindow) previewWindow.location.replace(target.href);
    else openPreviewDialog();
  } catch (error) {
    previewWindow?.close();
    if (view === state.view) openPreviewDialog(error.message);
  }
}

function appendWorkingMessage(showIndicator) {
  const message = element('article', 'message assistant');
  message.append(element('span', 'message-author sr-only', providerLabel()));
  let indicator;
  if (showIndicator) {
    indicator = element('div', 'message-content working', providerLabel() === 'Codex' ? 'Codex is working' : `${providerLabel()} is working`);
    const dots = element('span', 'working-dots');
    dots.setAttribute('aria-hidden', 'true');
    dots.append(element('i'), element('i'), element('i'));
    indicator.append(dots);
    message.append(indicator);
  }
  const panel = element('details', 'reasoning-summary');
  panel.open = true;
  const summary = element('summary', '', 'Working notes');
  summary.append(icon('expand'));
  panel.append(summary);
  message.append(panel);
  messageList.append(message);
  messageList.scrollTop = messageList.scrollHeight;
  return { indicator, panel, notes: new Map() };
}

function appendAssistantDelta(content, text) {
  const follow = atBottom();
  content.dataset.markdown = `${content.dataset.markdown || ''}${text}`;
  renderMarkdown(content, content.dataset.markdown);
  if (follow) messageList.scrollTop = messageList.scrollHeight;
}

function appendReasoningSummary(working, event) {
  const follow = atBottom();
  const key = JSON.stringify([event.itemId, event.summaryIndex]);
  if (!working.notes.has(key)) {
    const note = element('p');
    working.notes.set(key, note);
    working.panel.append(note);
  }
  working.notes.get(key).textContent += event.text;
  if (follow) messageList.scrollTop = messageList.scrollHeight;
}

function resizePrompt() {
  // Four 24px lines plus padding; longer drafts scroll inside the field.
  prompt.style.height = 'auto';
  prompt.style.height = `${Math.min(Math.max(prompt.scrollHeight, 44), 116)}px`;
}

// Drafts belong to one chat. sessionStorage keeps them through a reload and drops them with the tab.
const DRAFTS_KEY = 'relay-drafts';
const draftKey = () => (state.workspace && state.conversation ? `${state.workspace.id}:${state.conversation.id || (state.session ? `session-${state.session.id}` : 'new')}` : null);
function readDrafts() { try { return JSON.parse(sessionStorage.getItem(DRAFTS_KEY)) || {}; } catch { return {}; } }
function saveDraft(key = draftKey(), text = prompt.value) {
  if (!key) return;
  const drafts = readDrafts();
  delete drafts[key];
  if (text) drafts[key] = text;
  try { sessionStorage.setItem(DRAFTS_KEY, JSON.stringify(Object.fromEntries(Object.entries(drafts).slice(-20)))); } catch { /* private mode: the draft lives in the field only */ }
}
function loadDraft() { prompt.value = readDrafts()[draftKey()] || ''; resizePrompt(); }

function setBusy(busy) {
  state.busy = busy;
  composer.setAttribute('aria-busy', String(busy));
  prompt.disabled = busy;
  composer.querySelector('[type="submit"]').disabled = busy;
  addMenu.disabled = busy;
  uploadInput.disabled = busy;
  showStop(busy && Boolean(state.session));
  stopTurn.disabled = false;
  // Navigation is available while a server-owned task runs.
  document.querySelector('#hide-chat').disabled = false;
  if (state.voiceSupported) document.querySelector('#voice-button').disabled = busy;
  renderReviewRow();
}
// Send and Stop share one place, so the button under the thumb never means two things at once.
function showStop(visible) {
  stopTurn.hidden = !visible;
  document.querySelector('#send-message').hidden = visible;
}

function renderAttachment() {
  if (!state.attachment) return uploadList.replaceChildren();
  const chip = element('div', 'attachment');
  chip.append(icon('attach'), element('span', 'truncate', state.attachment.name));
  const remove = makeButton('icon-button', icon('close'));
  remove.setAttribute('aria-label', `Remove ${state.attachment.name}`);
  remove.addEventListener('click', () => {
    state.attachment = null;
    uploadInput.value = '';
    renderAttachment();
  });
  chip.append(remove);
  uploadList.replaceChildren(chip);
}

async function uploadAttachment() {
  const file = state.attachment;
  if (!file) return null;
  if (file.size > 10 * 1024 * 1024) throw new Error('Files must be 10 MB or smaller.');
  setChatStatus('Saving file to VM…');
  const response = await fetch(`/api/workspaces/${state.workspace.id}/uploads`, {
    method: 'POST',
    headers: { 'X-Relay-Upload-Name': encodeURIComponent(file.name), 'Content-Type': file.type || 'application/octet-stream' },
    body: file,
  });
  if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || 'Could not upload the file.');
  return (await response.json()).upload;
}

async function openConversation(conversation) {
  detachSession();
  const view = state.view, workspaceId = state.workspace.id;
  if (conversation.id) {
    const result = await api(`/api/workspaces/${workspaceId}/sessions`);
    if (view !== state.view) return; // another chat was opened meanwhile
    const latest = result.sessions.find((session) => session.threadId === conversation.id);
    if (latest) return openSession(latest);
  }
  state.conversation = conversation;
  state.lastEventAt = null;
  document.querySelector('#chat-title').textContent = conversation.name;
  document.querySelector('#hide-chat').hidden = !conversation.id;
  setChatStatus(conversation.id ? 'Loading saved chat…' : 'Loading…');
  messageList.replaceChildren();
  state.following = true;
  showIntro(!conversation.id);
  showChat();
  loadDraft();
  await loadModels(conversation.id && state.providers ? conversation.provider || 'codex' : undefined);
  if (view !== state.view) return;
  selectConversationModel(conversation);
  updateAgentChip();
  renderActiveTask();
  if (!conversation.id) {
    setChatStatus('Ready');
    return;
  }
  try {
    const result = await api(`/api/workspaces/${workspaceId}/conversations/${conversation.id}${providerQuery(conversation.provider)}`);
    if (view !== state.view) return;
    if (result.historyIncomplete) appendMessage('system', 'Older turns are missing: this agent’s history comes from Relay’s own record, which is kept for 7 days.');
    result.messages.forEach((message) => appendMessage(message.role, message.text));
    if (!result.messages.length) appendMessage('system', `This conversation is ready. Ask ${providerLabel()} what you need.`);
    renderReviewRow();
    setChatStatus('Saved on VM');
  } catch (error) {
    if (view !== state.view) return;
    appendMessage('system', error.message);
    setChatStatus('Unavailable');
  }
}

async function createConversation() {
  const button = document.querySelector('#new-chat');
  button.disabled = true;
  try {
    await openConversation({ id: null, name: 'New chat', preview: '', status: 'draft' });
  } catch (error) {
    notify(error.message);
  } finally {
    button.disabled = false;
  }
}

function detachSession() {
  state.feed?.abort(); state.feed = null; state.view += 1; state.session = null;
  clearPreview();
  setBusy(false);
  shell.setReconnecting(false);
  showRecovery(false);
}
function showRecovery(visible) {
  document.querySelector('#session-recovery').hidden = !visible;
  composer.hidden = visible;
}

// Keep the workspace-level session list (active-task banner, status tab) in step with the open session.
function trackSession(session) {
  const known = state.sessions || (state.sessions = []);
  const index = known.findIndex((item) => item.id === session.id), before = known[index]?.state;
  if (index >= 0) known[index] = { ...known[index], ...session }; else known.unshift(session);
  if (before === session.state) return;
  renderActiveTask();
  renderRail();
  if (!statusPanel.hidden) renderStatusPanel();
}

function sessionStatus() {
  const session = state.session;
  if (!session) return;
  trackSession(session);
  const labels = { STARTING: 'Starting on VM…', RUNNING: 'Working on VM…', CANCEL_REQUESTED: 'Stopping…', COMPLETED: 'Completed', INTERRUPTED: 'Stopped', FAILED: 'Failed', UNCERTAIN: 'State uncertain, needs recovery' };
  setChatStatus(!navigator.onLine && !finishedStates.has(session.state)
    ? 'Offline — reconnect to see VM progress.'
    : session.phase === 'finishing' ? 'Finishing and stopping task servers…' : labels[session.state]);
  setBusy(!finishedStates.has(session.state));
  showStop(isActive(session) && session.state !== 'UNCERTAIN' && providerCapability('interrupt') !== false);
  stopTurn.disabled = session.state === 'CANCEL_REQUESTED' || session.phase === 'finishing';
  showRecovery(session.state === 'UNCERTAIN');
  document.querySelector('#recovery-message').textContent = session.reason || 'Relay cannot prove this task stopped. New tasks and handoffs are blocked.';
}

async function openSession(selected, optimistic = null) {
  detachSession();
  setBusy(true);
  const view = state.view, workspaceId = state.workspace.id;
  const { session } = await api(`/api/workspaces/${workspaceId}/sessions/${selected.id}`);
  if (view !== state.view) return;
  state.session = session; state.previewAttempts = new Set();
  state.conversation = { id: session.threadId, name: 'VM session', provider: session.provider };
  state.lastEventAt = null;
  document.querySelector('#chat-title').textContent = 'VM session';
  document.querySelector('#hide-chat').hidden = !session.threadId;
  messageList.replaceChildren();
  if (optimistic) messageList.append(optimistic.message);
  state.following = true;
  showIntro(false);
  showChat();
  loadDraft();
  try { localStorage.setItem('relay-session-selection', JSON.stringify({ workspaceId, sessionId: session.id })); } catch {}
  await loadModels(state.providers ? session.provider || 'codex' : undefined);
  if (view !== state.view) return;
  updateAgentChip();
  renderActiveTask();
  if (session.model) { modelSelect.value = session.model; populateEfforts(); if (session.effort) effortSelect.value = session.effort; updateAgentChip(); }
  if (session.threadId) {
    try {
      const history = await api(`/api/workspaces/${workspaceId}/conversations/${session.threadId}${providerQuery(session.provider)}`);
      if (view !== state.view) return;
      if (history.historyIncomplete) appendMessage('system', 'Older turns are missing: this agent’s history comes from Relay’s own record, which is kept for 7 days.');
      state.conversation = { provider: session.provider, ...history.conversation };
      document.querySelector('#chat-title').textContent = history.conversation.name;
      for (const message of history.messages) {
        if (!session.eventsExpired && message.turnId && message.turnId === session.turnId) continue;
        const content = appendMessage(message.role, message.text);
        if (message.turnId) content.closest('article').dataset.historyTurn = message.turnId;
        if (optimistic) messageList.insertBefore(content.closest('article'), optimistic.message);
      }
    } catch { if (view === state.view) appendMessage('system', 'Saved history could not be loaded. Session output is available below.'); }
  }
  if (view !== state.view) return;
  sessionStatus();
  if (session.eventsExpired) { appendMessage('system', 'Detailed session events expired; saved history is shown.'); return; }
  const originallyFinished = finishedStates.has(session.state) || session.state === 'UNCERTAIN';
  const assistants = new Map(), renderedPreviews = new Set(), tools = new ToolActivity((node) => { const follow = atBottom(); messageList.append(node); if (follow) messageList.scrollTop = messageList.scrollHeight; });
  let working;
  const abort = new AbortController(); state.feed = abort;
  void followSession(`/api/workspaces/${workspaceId}/sessions/${session.id}/events`, {
    signal: abort.signal,
    onConnection(connected) { if (view === state.view) { shell.setReconnecting(!connected && navigator.onLine); if (connected || !navigator.onLine) sessionStatus(); else setChatStatus('Reconnecting… Task status will refresh from the VM.'); } },
    onEvent(event) {
      if (view !== state.view) return;
      state.session.generation = event.id; state.session.lastEventId = event.id;
      markUpdated();
      if (event.type === 'input') {
        tools.endGroup();
        if (optimistic) {
          renderMarkdown(optimistic.content, event.text);
          optimistic.label.remove();
          optimistic.message.removeAttribute('data-pending-send');
          optimistic = null;
        } else appendMessage('user', event.text, event.at);
      }
      if (event.type === 'conversation') {
        state.conversation = event.conversation; state.session.threadId = event.conversation.id;
        document.querySelector('#chat-title').textContent = event.conversation.name;
        document.querySelector('#hide-chat').hidden = false;
      }
      if (event.type === 'turn') {
        state.session.turnId = event.turnId;
        for (const node of messageList.querySelectorAll('[data-history-turn]')) if (node.dataset.historyTurn === event.turnId) node.remove();
      }
      if (event.type === 'reasoning') {
        working ??= appendWorkingMessage(!originallyFinished);
        appendReasoningSummary(working, event);
      }
      if (event.type === 'delta') {
        tools.endGroup();
        const key = event.itemId || 'assistant';
        if (!assistants.has(key)) assistants.set(key, appendMessage('assistant', '', originallyFinished ? undefined : Date.now()));
        const content = assistants.get(key);
        appendAssistantDelta(content, event.text);
        if (!originallyFinished) void publishDetectedPreviews(content.dataset.markdown);
      }
      // Tool progress is rendered only when the backend emits it; nothing is synthesised.
      if (event.type === 'tool' || event.type === 'approval') {
        const follow = atBottom();
        tools[event.type](event);
        if (follow) messageList.scrollTop = messageList.scrollHeight;
      }
      if (event.type === 'retry') appendMessage('system', `Provider is retrying · attempt ${event.attempt} of ${event.maxRetries}.`);
      if (event.type === 'notice' || event.type === 'error') appendMessage('system', event.message || 'The provider reported a problem.');
      if (event.type === 'preview' && !renderedPreviews.has(event.port)) { renderedPreviews.add(event.port); appendPreviewLink(event); }
      if (event.type === 'phase') state.session.phase = event.phase;
      if (event.type === 'status') {
        // Replaying old statuses must not republish a terminal session's previews.
        state.session = { ...state.session, state: event.state, phase: event.phase, reason: event.reason };
        if (finishedStates.has(event.state) || event.state === 'UNCERTAIN') {
          working?.indicator?.remove();
          tools.settle();
          if (!state.preview?.saved) clearPreview();
          if (previewDialog.open) openPreviewDialog();
          for (const link of messageList.querySelectorAll('.preview-open')) { link.removeAttribute('href'); link.textContent = 'Task preview ended'; }
          void loadWorkspaceData().catch(() => {});
        }
      }
      sessionStatus();
    },
  }).catch((error) => { if (view === state.view) { appendMessage('system', error.message); setChatStatus('Session connection needs attention'); } });
}

async function sendPrompt(event) {
  event.preventDefault();
  const message = prompt.value.trim();
  if (state.busy || (!message && !state.attachment) || !state.conversation) return;
  if (state.providers && !providerUsable(providerInfo())) {
    notify(`${providerLabel()} is not ready on this VM. Choose another agent, or finish its setup first.`);
    return;
  }
  const sentDraft = draftKey();
  showIntro(false);
  setBusy(true);
  updateAgentChip();
  messageList.querySelector('[data-pending-send="failed"]')?.remove();
  const content = appendMessage('user', message || 'Please inspect the uploaded file.', Date.now());
  const pendingMessage = content.closest('article');
  pendingMessage.dataset.pendingSend = 'sending';
  const label = element('span', 'conversation-status', 'Sending…');
  pendingMessage.querySelector('.message-meta').append(label);
  const optimistic = { message: pendingMessage, content, label };
  setChatStatus('Sending…');
  let body, workspaceId = state.workspace.id;
  try {
    const upload = await uploadAttachment();
    const text = upload ? `${message || 'Please inspect the uploaded file.'}\n\nUploaded file: ${upload.path}` : message;
    if (upload) renderMarkdown(content, text);
    const selection = { model: modelSelect.value || undefined, effort: effortSelect.value || undefined };
    // Only a controller that advertises /api/providers receives a provider; Codex-only controllers get the legacy body.
    const providerField = state.providers && providerSelect.value ? { provider: providerSelect.value } : {};
    try { if (providerSelect.value) localStorage.setItem('relay-provider', providerSelect.value); } catch {}
    const pending = state.pendingStart?.workspaceId === workspaceId ? state.pendingStart : null;
    body = { text, ...selection, ...providerField, threadId: state.conversation.id || undefined, idempotencyKey: pending?.idempotencyKey || crypto.randomUUID(), createdAt: pending?.createdAt || Date.now() };
    state.pendingStart = { workspaceId, idempotencyKey: body.idempotencyKey, createdAt: body.createdAt };
    try { localStorage.setItem('relay-pending-start', JSON.stringify(state.pendingStart)); } catch {}
    const { session } = await api(`/api/workspaces/${workspaceId}/sessions`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    label.textContent = 'Accepted · loading…';
    state.pendingStart = null; try { localStorage.removeItem('relay-pending-start'); } catch {}
    saveDraft(sentDraft, ''); prompt.value = ''; resizePrompt(); state.attachment = null; uploadInput.value = ''; renderAttachment();
    await openSession(session, optimistic);
  } catch (error) {
    // A lost start response is resolved by discovery, never a fresh POST/key.
    if (body) {
      try {
        const result = await api(`/api/workspaces/${workspaceId}/sessions`);
        const latest = result.sessions.find((session) => session.requestKey === body.idempotencyKey);
        if (latest) { state.pendingStart = null; try { localStorage.removeItem('relay-pending-start'); } catch {} saveDraft(sentDraft, ''); label.textContent = 'Accepted · loading…'; await openSession(latest, optimistic); return; }
      } catch {}
    }
    if (error.status === 410) {
      state.pendingStart = null;
      try { localStorage.removeItem('relay-pending-start'); } catch {}
    }
    appendMessage('system', `${error.message} Review saved sessions before sending again.`);
    pendingMessage.dataset.pendingSend = 'failed';
    label.textContent = 'Not confirmed';
    setChatStatus('Send needs attention');
    setBusy(false);
  }
}

function showFile(filePath, mode, context) {
  document.querySelector('#file-title').textContent = filePath;
  document.querySelector('#file-context').textContent = context;
  fileViewer.dataset.path = filePath;
  fileViewer.dataset.mode = mode;
  document.querySelector('#file-actions').hidden = mode !== 'change';
  fileContent.replaceChildren(element('p', 'loading', 'Loading…'));
  fileViewer.showModal();
}
async function openFile(filePath, context) {
  showFile(filePath, 'change', context);
  await loadFile('diff');
}

// Reads are side-effect free, so the request starts on pointer-down and is reused for a few seconds.
const filePrefetch = new Map();
function browseFile(filePath) {
  for (const [key, entry] of filePrefetch) if (Date.now() - entry.at > 5000) filePrefetch.delete(key);
  const cached = filePrefetch.get(filePath);
  if (cached && Date.now() - cached.at < 5000) return cached.promise;
  const promise = api(`/api/workspaces/${state.workspace.id}/browse-file?path=${encodeURIComponent(filePath)}`);
  filePrefetch.set(filePath, { at: Date.now(), promise });
  promise.catch(() => filePrefetch.delete(filePath));
  return promise;
}
function prefetchWorkspaceFile(filePath) {
  // Sweeping a pointer over a long list must not turn into a request storm.
  if ([...filePrefetch.values()].filter((entry) => Date.now() - entry.at < 1000).length >= 4) return;
  void browseFile(filePath).catch(() => {});
}

async function openWorkspaceFile(filePath) {
  showFile(filePath, 'workspace', 'Read-only');
  try {
    const result = await browseFile(filePath);
    if (fileViewer.dataset.path === filePath) renderCode(fileContent, result.content);
  } catch (error) {
    fileContent.replaceChildren(element('p', 'error', error.message));
  }
}

async function loadFile(kind) {
  const path = fileViewer.dataset.path;
  const context = document.querySelector('#file-context');
  document.querySelector('#show-diff').setAttribute('aria-pressed', String(kind === 'diff'));
  document.querySelector('#show-file').setAttribute('aria-pressed', String(kind === 'file'));
  const current = () => fileViewer.dataset.path === path && document.querySelector(`#show-${kind}`).getAttribute('aria-pressed') === 'true';
  try {
    const result = await api(`/api/workspaces/${state.workspace.id}/${kind}?path=${encodeURIComponent(path)}`);
    if (!current()) return;
    const text = result[kind === 'diff' ? 'diff' : 'content'], created = kind === 'diff' && text.startsWith(`New file: ${path}\n`);
    renderCode(fileContent, created ? text.slice(text.indexOf('\n\n') + 2) : text, { diff: kind === 'diff' && !created });
    if (kind !== 'diff') return;
    // Counted from the diff on screen; the list endpoint has no line counts.
    const { added, removed } = diffTotals(text);
    if (created) context.textContent = 'New file';
    else if (added || removed) context.replaceChildren(element('span', 'num add', `+${added}`), element('span', 'num del', `−${removed}`), srOnly('lines added and removed'));
  } catch (error) {
    if (current()) fileContent.replaceChildren(element('p', 'error', error.message));
  }
}

function setupVoice() {
  const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  const button = document.querySelector('#voice-button'), status = document.querySelector('#voice-status');
  button.hidden = !Recognition;
  if (!Recognition) return;
  state.voiceSupported = true;
  const recognition = new Recognition();
  recognition.interimResults = false;
  const listening = (on) => { status.hidden = !on; button.setAttribute('aria-pressed', String(on)); };
  recognition.onresult = (event) => {
    prompt.value = `${prompt.value}${prompt.value ? ' ' : ''}${event.results[0][0].transcript}`;
    resizePrompt();
    saveDraft();
    prompt.focus();
  };
  recognition.onend = () => listening(false);
  recognition.onerror = () => { listening(false); notify('Voice dictation could not start. You can type your message instead.'); };
  document.querySelector('#stop-voice').addEventListener('click', () => recognition.stop());
  button.addEventListener('click', () => {
    composerMenu.close();
    if (state.busy) return;
    listening(true);
    try { recognition.start(); } catch { listening(false); }
  });
}

function goHome() {
  detachSession();
  try { localStorage.removeItem('relay-session-selection'); localStorage.removeItem('relay-view'); } catch {}
  showScreen('home');
  if (location.hash) history.replaceState(null, '', location.pathname + location.search);
  void loadHome();
}
function pushScreen(name) { if (location.hash !== `#${name}`) history.pushState({ screen: name }, '', `#${name}`); }
const settings = createSettings({
  root: document.querySelector('#settings-body'),
  api,
  getContext: () => ({
    workspaces: state.home.workspaces, workspacesKnown: state.home.listState === 'ok', providers: state.providers, codexLogin: state.codexLogin,
    assetVersion: new URL(document.querySelector('script[type="module"]').src).searchParams.get('v') || 'unknown',
    displayMode: window.matchMedia('(display-mode: standalone)').matches ? 'standalone' : 'browser',
  }),
  openTask: async (workspace, session) => { await openWorkspace(workspace); await openSession({ id: session.id }).catch(() => {}); },
  openConnection, openProviderSetup, recheck: () => loadProviders(true),
  signOut: async () => { try { sessionStorage.removeItem(DRAFTS_KEY); } catch {} try { await api('/api/auth/logout', { method: 'POST' }); } catch {} location.assign('/login'); },
});
async function openSettings() {
  if (state.screen !== 'settings') { state.settingsFrom = state.screen; pushScreen('settings'); }
  showScreen('settings');
  await loadProviders(true);
  await settings.render();
}
function leaveSettings() {
  if (state.settingsFrom !== 'workspace' || !state.workspace) return goHome();
  if (location.hash) history.replaceState(null, '', location.pathname + location.search);
  showScreen('workspace');
}
function backToChats() {
  if (state.conversation) { detachSession(); state.conversation = null; }
  showScreen('workspace');
  setTab('chats');
  renderConversations();
}
// Back from Changes, Files or Status returns to the chat it was opened from.
function leavePanel() { if (state.conversation) showChat(); else setTab('chats'); }

function openMenu() {
  const inChat = state.tab === 'chat' || Boolean(state.conversation);
  document.querySelector('#menu-chat-group').hidden = !inChat;
  document.querySelector('#workspace-menu-title').textContent = inChat ? 'Chat menu' : 'Workspace menu';
  for (const id of ['chats', 'changes', 'files', 'status']) {
    const item = document.querySelector(`#${id}-tab`);
    if (state.tab === id) item.setAttribute('aria-current', 'page'); else item.removeAttribute('aria-current');
  }
  openSheet(workspaceMenu);
}
const fromMenu = (id, action) => document.querySelector(id).addEventListener('click', () => { workspaceMenu.close(); void action(); });

function openSearch(scope) {
  const bar = document.querySelector(`#${scope}-search-bar`), toolbar = document.querySelector(scope === 'chat' ? '#chats-toolbar' : '#home-toolbar');
  bar.hidden = false; toolbar.hidden = true;
  document.querySelector(`#${scope}-search`).focus();
}
function closeSearch(scope) {
  const bar = document.querySelector(`#${scope}-search-bar`), toolbar = document.querySelector(scope === 'chat' ? '#chats-toolbar' : '#home-toolbar');
  const focused = bar.contains(document.activeElement), target = scope === 'chat' ? state.chats : state.home;
  bar.hidden = true; toolbar.hidden = false;
  document.querySelector(`#${scope}-search`).value = '';
  target.query = '';
  if (focused) document.querySelector(scope === 'chat' ? '#search-chats' : '#search-workspaces').focus();
}
for (const [scope, open, target, apply] of [['workspace', '#search-workspaces', state.home, applyWorkspaceFilter], ['chat', '#search-chats', state.chats, renderConversations]]) {
  const input = document.querySelector(`#${scope}-search`);
  document.querySelector(open).addEventListener('click', () => openSearch(scope));
  document.querySelector(`#close-${scope}-search`).addEventListener('click', () => { closeSearch(scope); apply(); });
  input.addEventListener('input', () => { target.query = input.value; apply(); });
  input.addEventListener('keydown', (event) => { if (event.key === 'Escape') { event.preventDefault(); closeSearch(scope); apply(); } });
  for (const node of document.querySelectorAll(scope === 'chat' ? '#chat-filters .filter' : '#workspace-filters .filter')) node.addEventListener('click', () => { setFilter(scope === 'chat' ? '#chat-filters' : '#workspace-filters', target, node.dataset.filter); apply(); });
}

wireSheets();
desktop.addEventListener('change', () => { railKey = ''; renderRail(); });
document.querySelector('#back-home').addEventListener('click', () => goHome());
document.querySelector('#rail-home').addEventListener('click', () => goHome());
document.querySelector('#nav-home').addEventListener('click', leaveSettings);
document.querySelector('#nav-settings').addEventListener('click', openSettings);
for (const id of ['#conn-pill', '#health-strip']) document.querySelector(id).addEventListener('click', () => openConnection());
document.querySelector('#connection-settings').addEventListener('click', () => { connectionSheet.close(); void openSettings(); });
document.querySelector('#refresh-home').addEventListener('click', () => { void loadHome(); void loadProviders(true); void refreshCodex(); });
document.querySelector('#net-retry').addEventListener('click', async () => { const { reachable } = await shell.probe(); if (reachable && state.screen === 'home') void loadHome(true); });
document.querySelector('#provider-recheck').addEventListener('click', recheckProvider);
for (const node of document.querySelectorAll('[data-opens-menu]')) node.addEventListener('click', openMenu);
for (const id of ['#workspace-switch', '#chat-switch']) document.querySelector(id).addEventListener('click', openSwitcher);
document.querySelector('#switcher-search').addEventListener('input', renderSwitcher);
document.querySelector('#switcher-home').addEventListener('click', () => { switcher.close(); goHome(); });
document.querySelector('#switcher-new-chat').addEventListener('click', () => { switcher.close(); void createConversation(); });
document.querySelector('#panel-back').addEventListener('click', leavePanel);
document.querySelector('#status-refresh').addEventListener('click', refreshStatus);
document.querySelector('#resume-task').addEventListener('click', () => returnToTask(newestActive()));
document.querySelector('#return-task').addEventListener('click', () => { const active = (state.sessions || []).find((session) => !finishedStates.has(session.state)); if (active) void openSession(active).catch((error) => conversationList.prepend(element('p', 'error', error.message))); });
document.querySelector('#agent-chip').addEventListener('click', () => { if (state.models.length || state.providers) openSheet(modelSettingsDialog); });
providerSelect.addEventListener('change', async () => { await loadModels(); updateAgentChip(); });
effortSelect.addEventListener('change', updateAgentChip);
window.addEventListener('popstate', () => { if (state.screen === 'settings' && !location.hash) leaveSettings(); else if (state.screen !== 'home' && !location.hash) goHome(); else if (location.hash === '#settings' && state.screen !== 'settings') void openSettings(); });
document.querySelector('#jump-latest').addEventListener('click', () => { messageList.scrollTo({ top: messageList.scrollHeight }); });
messageList.addEventListener('scroll', () => {
  document.querySelector('#jump-latest').hidden = messageList.scrollHeight - messageList.scrollTop - messageList.clientHeight < 140;
}, { passive: true });
fromMenu('#chats-tab', backToChats);
fromMenu('#changes-tab', () => setTab('changes'));
fromMenu('#files-tab', () => setTab('files'));
fromMenu('#status-tab', () => setTab('status'));
fromMenu('#menu-session', () => { setTab('status'); document.querySelector('#session-details')?.scrollIntoView({ block: 'start' }); });
fromMenu('#menu-preview', openPreviewSheet);
fromMenu('#menu-model', () => openSheet(modelSettingsDialog));
fromMenu('#menu-switch', openSwitcher);
fromMenu('#menu-settings', openSettings);
fromMenu('#hide-chat', hideChat);
reviewRow.addEventListener('click', () => setTab('changes'));
document.querySelector('#git-status').addEventListener('click', () => setTab('changes'));
document.querySelector('#add-workspace').addEventListener('click', openWorkspaceCreator);
async function openPreviewSheet() {
  const view = state.view;
  openPreviewDialog(state.preview ? undefined : 'Checking for a private preview…');
  if (state.preview) return;
  const saved = await findWorkspacePreview();
  if (view !== state.view || !previewDialog.open) return;
  if (saved) showPreview(saved);
  else openPreviewDialog();
}
document.querySelector('#open-preview').addEventListener('click', openPreviewSheet);
document.querySelector('#preview-form').addEventListener('submit', createPreview);
document.querySelector('#stop-preview').addEventListener('click', stopPreview);
document.querySelector('#up-folder').addEventListener('click', () => {
  if (!state.projectPath) return;
  loadProjectDirectories(state.projectPath.split('/').slice(0, -1).join('/'));
});
document.querySelector('#show-folder-creator').addEventListener('click', showFolderCreator);
document.querySelector('#cancel-folder-creator').addEventListener('click', hideFolderCreator);
document.querySelector('#folder-creator').addEventListener('submit', (event) => {
  event.preventDefault();
  addProject('create');
});
document.querySelector('#open-folder').addEventListener('click', () => addProject('open'));
modelSelect.addEventListener('change', populateEfforts);
prompt.addEventListener('keydown', (event) => { if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); composer.requestSubmit(); } });
addMenu.addEventListener('click', () => {
  addMenu.setAttribute('aria-expanded', 'true');
  composerMenu.showModal();
});
composerMenu.addEventListener('close', () => addMenu.setAttribute('aria-expanded', 'false'));
document.querySelector('#choose-file').addEventListener('click', () => {
  composerMenu.close();
  uploadInput.click();
});
document.querySelector('#open-model-settings').addEventListener('click', () => {
  composerMenu.close();
  if (!state.models.length && !state.providers) return;
  openSheet(modelSettingsDialog);
});
document.querySelector('#new-chat').addEventListener('click', createConversation);
document.querySelector('#back-to-chats').addEventListener('click', backToChats);
async function hideChat() {
  if (!state.conversation?.id) return;
  const { id, provider } = state.conversation;
  if (!await confirmAction({ title: 'Hide this chat?', text: `It leaves this list but stays saved on the VM. ${providerName(provider || 'codex')} and your workspace files do not change.`, action: 'Hide chat' })) return;
  try {
    await api(`/api/workspaces/${state.workspace.id}/conversations/${id}${providerQuery(provider)}`, { method: 'DELETE' });
    saveDraft(draftKey(), '');
    backToChats();
    await loadWorkspaceData();
  } catch (error) {
    notify(error.message);
    setChatStatus('Needs attention');
  }
}
document.querySelector('#close-file').addEventListener('click', () => fileViewer.close());
document.querySelector('#show-diff').addEventListener('click', () => loadFile('diff'));
document.querySelector('#show-file').addEventListener('click', () => loadFile('file'));
messageList.addEventListener('click', openChatPreview);
stopTurn.addEventListener('click', async () => {
  if (!state.busy || !state.workspace || !state.session) return;
  stopTurn.disabled = true;
  setChatStatus(`Stopping ${providerLabel()}…`);
  try {
    const { session } = await api(`/api/workspaces/${state.workspace.id}/sessions/${state.session.id}/stop`, { method: 'POST' });
    // The live feed may already have delivered a newer (even terminal) state than this stop snapshot.
    if (state.session?.id === session.id && (session.lastEventId ?? 0) >= (state.session.lastEventId ?? 0) && !finishedStates.has(state.session.state)) state.session = { ...state.session, ...session };
    sessionStatus();
  } catch (error) {
    stopTurn.disabled = false;
    appendMessage('system', error.message);
  }
});
composer.addEventListener('submit', sendPrompt);
window.addEventListener('offline', () => {
  if (!state.session) return;
  state.feed?.abort(); state.feed = null;
  sessionStatus();
});
window.addEventListener('online', () => {
  if (state.screen === 'home') void loadHome(true);
  if (!state.workspace || !state.session || finishedStates.has(state.session.state) || state.session.state === 'UNCERTAIN') return;
  const id = state.session.id, workspaceId = state.workspace.id;
  const reopening = openSession({ id }), view = state.view;
  void reopening.catch(() => { if (view === state.view && workspaceId === state.workspace?.id) setChatStatus('Session connection needs attention'); });
});
prompt.addEventListener('input', () => { resizePrompt(); saveDraft(); });
for (const wrapper of document.querySelectorAll('.composer-input')) wrapper.addEventListener('click', (event) => { if (event.target === wrapper && !prompt.disabled) prompt.focus(); });
uploadInput.addEventListener('change', () => {
  const [file] = uploadInput.files;
  if (!file) return;
  state.attachment = file;
  renderAttachment();
});
void shell.registerServiceWorker((registration) => {
  document.querySelector('#update-banner').hidden = false;
  document.querySelector('#apply-update').onclick = () => shell.applyUpdate(registration);
});
shell.watchViewport();
shell.onNetChange(() => { updateSyncLine(); renderSetup(); });
shell.render();
void shell.probe();
// Connect Codex: owner-scoped device-code sign-in (RLY-029). The controller runs the
// official Codex device login; this card only shows its state, link and code.
const codexCard = document.querySelector('#codex-card');
let codexTimer = null;
function renderCodex(login) {
  const status = login?.status || 'unknown', before = state.codexLogin?.status;
  state.codexLogin = login || null;
  // Signing in or out changes whether Codex can run, so ask again instead of waiting for the cache.
  if (before && before !== status && [before, status].includes('signed_in')) void loadProviders(true).then(() => { if (!state.conversation?.id && !chatIntro.hidden) return loadModels(); });
  renderSetup();
  const messages = {
    signed_in: 'AI coding is available in your workspaces.',
    signed_out: 'Connect your Codex account to run AI tasks. You can still browse and review files without it.',
    cancelled: 'Sign-in was cancelled. Connect again when ready.',
  };
  codexCard.hidden = false;
  codexCard.dataset.status = status;
  const [label, tone] = CODEX_LOGIN[status] || ['Checking…', 'idle'];
  const mark = stateLabel(label, tone, status === 'signed_out' ? 'key' : undefined);
  mark.id = 'codex-state';
  mark.dataset.status = status;
  document.querySelector('#codex-state').replaceWith(mark);
  document.querySelector('#codex-message').textContent = login?.message || messages[status] || '';
  const device = document.querySelector('#codex-device');
  const showDevice = status === 'pending' && login.verificationUrl && login.userCode;
  device.hidden = !showDevice;
  if (showDevice) {
    const link = document.querySelector('#codex-link');
    link.href = login.verificationUrl;
    link.textContent = login.verificationUrl;
    document.querySelector('#codex-code').textContent = login.userCode;
    const minutes = login.expiresAt ? Math.max(0, Math.round((login.expiresAt - Date.now()) / 60000)) : null;
    document.querySelector('#codex-expiry').textContent = minutes === null ? '' : `Code expires in about ${minutes} minute${minutes === 1 ? '' : 's'}.`;
  }
  document.querySelector('#codex-connect').hidden = !['signed_out', 'cancelled', 'error'].includes(status);
  document.querySelector('#codex-cancel').hidden = status !== 'pending';
  document.querySelector('#codex-signout').hidden = status !== 'signed_in';
  clearTimeout(codexTimer);
  if (status === 'pending') codexTimer = setTimeout(refreshCodex, 3000);
}
async function refreshCodex() {
  try { renderCodex(await api('/api/codex/login')); } catch (error) { renderCodex({ status: 'error', message: error.message }); }
}
async function codexAction(url) {
  try { renderCodex(await api(url, { method: 'POST' })); } catch (error) { renderCodex({ status: 'error', message: error.message }); }
}
document.querySelector('#codex-connect').addEventListener('click', () => codexAction('/api/codex/login'));
document.querySelector('#codex-cancel').addEventListener('click', () => codexAction('/api/codex/login/cancel'));
document.querySelector('#codex-signout').addEventListener('click', async () => {
  if (await confirmAction({ title: 'Sign out of Codex?', text: 'New Codex tasks cannot start until you sign in again. Chats and files stay where they are.', action: 'Sign out', danger: true })) await codexAction('/api/codex/logout');
});
document.querySelector('#codex-copy').addEventListener('click', (event) => copyText(event.currentTarget, 'Copy code', document.querySelector('#codex-code').textContent, 'Select the code'));
refreshCodex();
void loadProviders();

setupVoice();
resizePrompt();
loadHome().then(async () => {
  try {
    state.pendingStart = JSON.parse(localStorage.getItem('relay-pending-start') || 'null');
    if (location.hash === '#settings') { await openSettings(); return; }
    const view = JSON.parse(localStorage.getItem('relay-view') || 'null');
    const selected = JSON.parse(localStorage.getItem('relay-session-selection') || 'null') || (state.pendingStart ? { workspaceId: state.pendingStart.workspaceId } : null) || (view?.workspaceId ? { workspaceId: view.workspaceId } : null);
    if (!selected) return;
    const { workspaces } = await api('/api/workspaces');
    const workspace = workspaces.find((item) => item.id === selected.workspaceId);
    if (workspace) {
      // Restore the selected session independently of the conversation list.
      // A slow list request must not hold the transcript and live feed back.
      void openWorkspace(workspace);
      if (!selected.sessionId && view?.workspaceId === workspace.id && ['changes', 'files', 'status'].includes(view.tab)) setTab(view.tab);
      if (state.pendingStart?.workspaceId === workspace.id) {
        const { sessions } = await api(`/api/workspaces/${workspace.id}/sessions`);
        const accepted = sessions.find((session) => session.requestKey === state.pendingStart.idempotencyKey);
        if (accepted) { state.pendingStart = null; localStorage.removeItem('relay-pending-start'); await openSession(accepted); return; }
        conversationList.prepend(element('p', 'notice', 'A start response was lost. Retry with the original prompt and settings; Relay will reuse the request key.'));
      }
      if (selected.sessionId) await openSession({ id: selected.sessionId });
    }
  } catch {}
});
for (const [id, action] of [['recover-recheck', 'recheck'], ['recover-terminate', 'terminate']]) document.querySelector(`#${id}`).addEventListener('click', async () => {
  if (!state.session) return;
  if (action === 'terminate' && !await confirmAction({ title: 'Terminate this run?', text: 'Relay stops the task it owns on the VM. Work already written to files stays.', action: 'Terminate run', danger: true })) return;
  if (!state.session) return;
  try {
    const { session } = await api(`/api/workspaces/${state.workspace.id}/sessions/${state.session.id}/recovery`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, generation: state.session.generation }) });
    await openSession(session);
  } catch (error) { document.querySelector('#recovery-message').textContent = error.message; }
});

// Keep the home screen fresh without hammering the controller: only while visible and online.
setInterval(() => {
  if (document.hidden || !navigator.onLine) return;
  if (state.screen === 'home' || desktop.matches) void loadHome(true); // the desktop rail shows the same list
  // A chat list that says "Running" has to notice when the run ends.
  if (state.screen === 'workspace' && state.tab === 'chats' && activeSessions().length) void loadWorkspaceData().catch(() => {});
}, 20000);
document.addEventListener('visibilitychange', () => { if (!document.hidden && state.screen === 'home' && navigator.onLine) void loadHome(true); });
