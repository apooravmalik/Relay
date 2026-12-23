import { localPreviewPorts } from './local-preview.js';
import { followSession, finishedStates } from './session-client.js';
import { renderMarkdown } from './markdown.js';
import * as shell from './shell.js';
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
const chatSettings = document.querySelector('#new-chat-settings');
const permissionSelect = document.querySelector('#chat-permission-mode');
const autonomousAuthorized = document.querySelector('#autonomous-authorized');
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
const statusPanel = document.querySelector('#status-panel');
const statusBody = document.querySelector('#status-body');
const providerSelect = document.querySelector('#chat-provider');
const state = { providers: null, providersAt: 0, home: { workspaces: [], running: new Map() }, screen: 'home', pendingStart: null, session: null, feed: null, view: 0, sessions: [], previewAttempts: new Set(), attachment: null, busy: false, changes: [], conversation: null, fileDirectories: new Map(), filesLoaded: false, models: [], preview: null, projectRoot: null, projectPath: '', turnStatus: null, voiceSupported: false, workspace: null };
let workspacePreviewConfig;

function element(name, className, text) {
  const node = document.createElement(name);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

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

function showScreen(name) {
  state.screen = name;
  homeScreen.hidden = name !== 'home';
  settingsScreen.hidden = name !== 'settings';
  workspaceScreen.hidden = name !== 'workspace';
  document.querySelector('#home-nav').hidden = name === 'workspace';
  document.querySelector('#workspace-tabs').hidden = name !== 'workspace';
  for (const [id, active] of [['nav-home', name === 'home'], ['nav-settings', name === 'settings']]) {
    const button = document.querySelector(`#${id}`);
    if (active) button.setAttribute('aria-current', 'page'); else button.removeAttribute('aria-current');
  }
  document.title = name === 'settings' ? 'Settings · Relay' : name === 'workspace' && state.workspace ? `${state.workspace.name} · Relay` : 'Relay';
  window.scrollTo(0, 0);
}

function setTab(tab) {
  const chats = tab === 'chats';
  for (const button of document.querySelectorAll('.tab')) {
    const selected = button.id === `${tab}-tab`;
    button.classList.toggle('selected', selected);
    button.setAttribute('aria-selected', String(selected));
    button.tabIndex = selected ? 0 : -1;
  }
  conversationPanel.hidden = !chats;
  chatPanel.hidden = true;
  changesPanel.hidden = tab !== 'changes';
  filesPanel.hidden = tab !== 'files';
  statusPanel.hidden = tab !== 'status';
  if (state.workspace) { try { localStorage.setItem('relay-view', JSON.stringify({ workspaceId: state.workspace.id, tab })); } catch {} }
  if (tab === 'files' && !state.filesLoaded) void loadWorkspaceFiles();
  if (tab === 'status') renderStatusPanel();
  renderActiveTask();
}

const RECENT_KEY = 'relay-recent-workspaces';
function readRecents() {
  try { return JSON.parse(localStorage.getItem(RECENT_KEY) || '[]').filter((item) => typeof item?.id === 'string' && Number.isFinite(item.at)).slice(0, 12); } catch { return []; }
}
function rememberWorkspace(id) {
  try { localStorage.setItem(RECENT_KEY, JSON.stringify([{ id, at: Date.now() }, ...readRecents().filter((item) => item.id !== id)].slice(0, 12))); } catch {}
}

function badge(text, tone, extra = '') {
  const node = element('span', `status-chip ${extra}`.trim(), text);
  node.dataset.tone = tone;
  return node;
}

function workspaceRow(workspace, recent, top = false) {
  const row = element('article', `workspace ${workspace.status}${recent && top ? ' recent' : ''}`);
  row.dataset.workspaceId = workspace.id;
  const head = element('div', 'workspace-head');
  head.append(element('h2', '', workspace.name), element('p', 'status', workspace.status === 'ready' ? 'VM online' : 'Workspace unavailable'));
  const meta = element('p', 'workspace-meta');
  if (workspace.status === 'ready') {
    meta.append(...(workspace.gitAvailable
      ? [element('span', '', `Branch ${workspace.branch}`), element('span', '', `${workspace.changedFileCount} changed`)]
      : [element('span', '', 'Repository not initialized')]));
    if (recent) meta.append(element('span', '', `Opened ${shell.ago(recent.at)}`));
  }
  const detail = element('p', 'workspace-meta', workspace.gitAvailable
    ? (workspace.handoffReady ? 'Last handoff: Mac → VM' : 'No completed handoff yet')
    : 'Ask Codex to initialize Git when you are ready.');
  const live = element('div', 'chips workspace-live');
  const button = element('button', 'primary', 'Open workspace');
  button.disabled = workspace.status !== 'ready';
  button.addEventListener('click', () => openWorkspace(workspace));
  row.append(head, meta, detail, live, button);
  return row;
}

function renderSetup() {
  const list = document.querySelector('#setup-list');
  const view = shell.net;
  const ready = state.home.workspaces.filter((workspace) => workspace.status === 'ready').length;
  const connection = !view.online ? ['Offline', 'warn'] : view.controller === 'down' ? ['Controller unreachable', 'warn'] : view.controller === 'ok' ? ['Reachable', 'ok'] : ['Checking', 'idle'];
  let agent = ['Checking', 'idle'];
  if (state.providers) {
    const usable = state.providers.filter(providerUsable);
    agent = usable.length ? [`${usable.map((provider) => provider.label || provider.id).join(', ')} ready`, 'ok'] : ['No agent ready', 'warn'];
  } else if (state.codexLogin) {
    const status = state.codexLogin.status;
    agent = status === 'signed_in' ? ['Codex signed in', 'ok'] : status === 'pending' ? ['Waiting for approval', 'run'] : status === 'error' ? ['Needs attention', 'bad'] : ['Codex not connected (optional)', 'idle'];
  }
  const items = [
    ['Private connection', connection, null],
    ['AI agent', agent, agent[1] === 'ok' ? null : ['Settings', () => openSettings()]],
    ['Workspace', ready ? [`${ready} ready`, 'ok'] : ['None yet', 'idle'], ready ? null : ['Add', openWorkspaceCreator]],
  ];
  list.replaceChildren(...items.map(([label, [text, tone], action]) => {
    const item = element('li');
    item.append(element('span', '', label));
    const right = element('span', 'chips');
    right.append(badge(text, tone));
    if (action) { const button = element('button', 'text-button strong', action[0]); button.type = 'button'; button.addEventListener('click', action[1]); right.append(button); }
    item.append(right);
    return item;
  }));
}

function updateSyncLine() {
  const line = document.querySelector('#sync-line');
  const at = shell.net.syncedAt;
  line.textContent = !at ? 'Not synced yet' : shell.net.online && shell.net.controller !== 'down' ? `Synced ${shell.clock(at)}` : `Offline data from ${shell.clock(at)}`;
}

async function refreshRunning() {
  const targets = state.home.workspaces.filter((workspace) => workspace.status === 'ready').slice(0, 6);
  const running = new Map();
  await Promise.all(targets.map(async (workspace) => {
    try {
      const { sessions } = await api(`/api/workspaces/${workspace.id}/sessions`);
      const active = sessions.filter((session) => !finishedStates.has(session.state));
      if (active.length) running.set(workspace.id, active);
    } catch { /* an unreachable controller is reported by the connection indicators */ }
  }));
  state.home.running = running;
  for (const card of workspaceList.querySelectorAll('.workspace')) {
    const live = card.querySelector('.workspace-live');
    const sessions = running.get(card.dataset.workspaceId) || [];
    live.replaceChildren(...(sessions.length ? [sessions.some((session) => session.state === 'UNCERTAIN') ? badge('Needs recovery', 'warn') : badge(`${sessions.length} task${sessions.length === 1 ? '' : 's'} running`, 'run')] : []));
  }
  renderResumeCard();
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
  document.querySelector('#resume-task').textContent = uncertain ? 'Review recovery' : 'Return to task';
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
    shell.noteSynced();
    const recent = new Map(readRecents().map((item) => [item.id, item]));
    const ordered = [...workspaces].sort((a, b) => (recent.get(b.id)?.at || 0) - (recent.get(a.id)?.at || 0));
    if (!workspaces.length) {
      const welcome = element('section', 'empty-state');
      const choose = element('button', 'primary', 'Choose a folder');
      choose.type = 'button';
      choose.addEventListener('click', openWorkspaceCreator);
      welcome.append(element('h2', '', 'Welcome to Relay'), element('p', '', 'No workspaces are registered on this VM yet.'), element('p', '', 'Pick a folder on your VM to start. You can browse files and review changes without connecting an agent first.'), choose);
      workspaceList.replaceChildren(welcome);
    } else {
      workspaceList.replaceChildren(...ordered.map((workspace, index) => workspaceRow(workspace, recent.get(workspace.id), index === 0)));
    }
    void refreshRunning();
  } catch (error) {
    if (state.home.workspaces.length && error.network) {
      // Keep the last known list on screen and say so; never present it as live.
      workspaceList.querySelector('.stale-note')?.remove();
      workspaceList.prepend(element('p', 'stale-note error', `${error.message} Showing the last list from ${shell.clock(shell.net.syncedAt)}.`));
    } else {
      const failure = element('section', 'error-state');
      const retry = element('button', 'secondary-action', 'Try again');
      retry.type = 'button';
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
  if (!state.workspace) return;
  document.querySelector('#workspace-name').textContent = state.workspace.name;
  document.querySelector('#workspace-meta').textContent = `${state.workspace.gitAvailable ? state.workspace.branch : 'Git not initialized'}${state.workspaceLoadedAt ? ` · synced ${shell.clock(state.workspaceLoadedAt)}` : ' · VM workspace'}`;
  const gitStatus = document.querySelector('#git-status');
  gitStatus.className = `git-status ${state.workspace.gitAvailable ? 'active' : 'inactive'}`;
  gitStatus.textContent = state.workspace.gitAvailable ? 'Git ✓' : 'Git ×';
  gitStatus.title = state.workspace.gitAvailable ? 'Git is ready in this workspace.' : 'Git is not set up in this workspace.';
  gitStatus.setAttribute('aria-label', gitStatus.title);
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
  effortSelect.closest('label').hidden = !model?.efforts?.length;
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
  const note = document.querySelector('#provider-note');
  const info = providerInfo();
  const view = providerStatus(info);
  note.hidden = !info || !view.note;
  note.textContent = view.note;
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
  renderPermissions();
  renderSetup();
  return state.providers;
}

function renderPermissions() {
  const modes = providerCapability('permissionModes') || [];
  const previous = permissionSelect.value;
  permissionSelect.replaceChildren(...modes.map((mode) => option(mode.id, mode.label)));
  permissionSelect.value = modes.some((mode) => mode.id === previous) ? previous : providerCapability('defaultPermissionMode') || '';
  autonomousAuthorized.checked = false;
  document.querySelector('#permission-field').hidden = !modes.length;
  updatePermissionSelection();
}
function updatePermissionSelection() {
  const mode = (providerCapability('permissionModes') || []).find((mode) => mode.id === permissionSelect.value);
  const detail = document.querySelector('#permission-detail');
  detail.hidden = !mode; detail.textContent = mode?.detail || '';
  document.querySelector('#autonomous-field').hidden = mode?.id !== 'bypassPermissions';
}
function showEffectivePermissions() {
  const node = document.querySelector('#effective-permissions');
  const session = state.session;
  node.hidden = session?.provider !== 'claude';
  if (node.hidden) return;
  const p = session.permissions;
  node.textContent = p?.effectiveMode
    ? `This turn · effective permissions: ${p.effectiveMode} · prompts: ${p.prompts}. ${p.effectiveMode === 'bypassPermissions' ? 'Claude permission checks bypassed. ' : ''}CLI rules and VM user access apply; workspace locks are not an OS sandbox.`
    : `This turn · requested permissions: ${p?.requestedMode || 'unknown'} · effective permissions not reported${finishedStates.has(session.state) ? ' (historical or failed startup)' : ' yet'}.`;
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
  prompt.placeholder = `Ask ${providerLabel()} or use /commands`;
}

function updateAgentChip() {
  const chip = document.querySelector('#agent-chip');
  const configurable = Boolean(state.providers) || state.models.length > 0;
  chip.hidden = !configurable || chatPanel.hidden;
  document.querySelector('#open-model-settings').hidden = !configurable;
  const model = selectedModel();
  const parts = [providerLabel(), model?.name, effortSelect.value].filter(Boolean);
  document.querySelector('#agent-chip-text').textContent = parts.join(' · ');
  chip.setAttribute('aria-label', `Agent settings for the next message: ${parts.join(', ')}`);
  providerSelect.disabled = Boolean(state.conversation?.id);
  updateAccessNote();
}

async function loadModels(preferredProvider) {
  await loadProviders();
  if (preferredProvider && providerInfo(preferredProvider)) providerSelect.value = preferredProvider;
  renderPermissions();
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
  modelSelect.closest('label').hidden = !state.models.length;
  populateEfforts();
  chatSettings.hidden = !state.models.length && !state.providers;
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

function folderIcon() {
  const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  icon.setAttribute('viewBox', '0 0 24 24');
  icon.setAttribute('aria-hidden', 'true');
  const outline = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  outline.setAttribute('d', 'M3 6.5h6l2 2h10v9.5A2 2 0 0 1 19 20H5a2 2 0 0 1-2-2z');
  icon.append(outline);
  return icon;
}

function fileIcon() {
  const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  icon.setAttribute('viewBox', '0 0 24 24');
  icon.setAttribute('aria-hidden', 'true');
  const outline = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  outline.setAttribute('d', 'M6 2h8l4 4v16H6zM14 2v5h5');
  icon.append(outline);
  return icon;
}

function workspaceFileRow(entry) {
  const directory = entry.kind === 'directory';
  const row = element('button', `directory-row workspace-file-row child-directory${directory ? '' : ' file-entry'}`);
  row.type = 'button';
  row.setAttribute('role', 'treeitem');
  row.setAttribute('aria-level', String(entry.path.split('/').length + 1));
  row.append(directory ? folderIcon() : fileIcon(), element('span', '', entry.name));
  if (directory) {
    const expanded = state.fileDirectories.get(entry.path)?.expanded === true;
    row.setAttribute('aria-expanded', String(expanded));
    row.append(element('span', 'directory-chevron', expanded ? '⌄' : '›'));
    row.addEventListener('click', () => toggleWorkspaceDirectory(entry.path));
  } else {
    for (const type of ['pointerenter', 'pointerdown', 'focus']) row.addEventListener(type, () => prefetchWorkspaceFile(entry.path));
    row.addEventListener('click', () => openWorkspaceFile(entry.path));
  }
  return row;
}

function renderWorkspaceFiles() {
  const root = state.fileDirectories.get('');
  document.querySelector('#file-location').textContent = state.workspace?.name ? `${state.workspace.name} / workspace` : '';
  if (!root) return workspaceFiles.replaceChildren(element('p', 'loading', 'Loading workspace files…'));
  const branch = (directory) => {
    const children = element('div', 'directory-children');
    children.setAttribute('role', 'group');
    children.append(...(directory.entries.length ? directory.entries.map((entry) => {
      const row = workspaceFileRow(entry);
      if (entry.kind !== 'directory' || !state.fileDirectories.get(entry.path)?.expanded) return row;
      const wrapper = element('div', 'workspace-file-branch');
      wrapper.append(row, branch(state.fileDirectories.get(entry.path)));
      return wrapper;
    }) : [element('p', 'empty', 'No visible files here.')]));
    return children;
  };
  const current = element('div', 'directory-row current-directory');
  current.setAttribute('role', 'treeitem');
  current.setAttribute('aria-level', '1');
  current.setAttribute('aria-expanded', 'true');
  current.append(folderIcon(), element('span', '', 'Workspace'), element('span', 'directory-chevron', '⌄'));
  workspaceFiles.replaceChildren(current, branch(root));
}

async function loadWorkspaceFiles(directory = '') {
  if (!state.workspace) return;
  if (!state.fileDirectories.has(directory)) state.fileDirectories.set(directory, { entries: [] });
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
  state.fileDirectories.set(directory, { entries: [], expanded: true });
  await loadWorkspaceFiles(directory);
}

function projectDirectoryRow(directory) {
  const row = element('button', 'directory-row child-directory');
  row.type = 'button';
  row.setAttribute('role', 'treeitem');
  row.setAttribute('aria-level', '2');
  row.append(folderIcon(), element('span', '', directory.name), element('span', 'directory-chevron', '›'));
  row.addEventListener('click', () => loadProjectDirectories(directory.path));
  return row;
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
    const current = element('div', 'directory-row current-directory');
    current.setAttribute('role', 'treeitem');
    current.setAttribute('aria-level', '1');
    current.setAttribute('aria-expanded', 'true');
    current.append(folderIcon(), element('span', '', state.projectPath.split('/').at(-1) || 'Home'), element('span', 'directory-chevron', '⌄'));
    const children = element('div', 'directory-children');
    children.setAttribute('role', 'group');
    children.append(...(result.directories.length ? result.directories.map(projectDirectoryRow) : [element('p', 'empty', 'No visible subfolders here.')]));
    list.replaceChildren(current, children);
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
  workspaceCreator.showModal();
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

function conversationRow(conversation) {
  const row = element('button', 'conversation-row');
  row.type = 'button';
  const title = element('strong', '', conversation.name);
  const preview = element('span', '', conversation.preview || 'No messages yet');
  const status = element('span', 'conversation-status', `${conversation.status === 'notLoaded' ? 'Saved' : conversation.status}${state.providers?.filter((provider) => provider.installed !== false).length > 1 ? ` · ${state.providers.find((provider) => provider.id === conversation.provider)?.label || conversation.provider}` : ''}`);
  row.append(title, preview, status);
  row.addEventListener('click', () => openConversation(conversation));
  return row;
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
  document.querySelector('#change-count').textContent = state.changes.length ? String(state.changes.length) : '';
  document.querySelector('#review-count').textContent = `${state.changes.length} file${state.changes.length === 1 ? '' : 's'} changed`;
  document.querySelector('#review-changes').hidden = !state.workspace.gitAvailable;
  conversationList.replaceChildren(...(conversations.conversations.length
    ? conversations.conversations.map(conversationRow)
    : [emptyState('No Relay conversations yet', 'Start one when you are ready. Your work stays on the VM.')]));
  for (const session of state.sessions.filter((candidate) => !finishedStates.has(candidate.state))) {
    const uncertain = session.state === 'UNCERTAIN';
    const row = element('button', `conversation-row session-row${uncertain ? ' attention' : ''}`);
    row.append(element('strong', '', `${uncertain ? 'Needs recovery' : 'Task running'} · ${session.id.slice(0, 8)}`), element('span', '', `Started ${shell.ago(session.createdAt)}${session.provider ? ` · ${session.provider}` : ''}`), element('span', 'conversation-status', uncertain ? 'Recovery required' : 'Running'));
    row.type = 'button'; row.addEventListener('click', () => openSession(session)); conversationList.prepend(row);
  }
  changesList.replaceChildren(...(state.changes.length
    ? state.changes.map(changeRow)
    : [emptyState(state.workspace.gitAvailable ? 'No changed files' : 'Git is not set up', state.workspace.gitAvailable ? 'Nothing has changed on this VM since the last handoff.' : 'Initialize Git in your agent to view Relay changes and handoffs.')]));
  renderWorkspaceHeader();
  renderActiveTask();
  if (!statusPanel.hidden) renderStatusPanel();
}

function emptyState(title, text) {
  const box = element('div', 'empty-state');
  box.append(element('h2', '', title), element('p', '', text));
  return box;
}

function renderActiveTask() {
  const banner = document.querySelector('#active-task');
  const active = (state.sessions || []).filter((session) => !finishedStates.has(session.state));
  banner.hidden = !state.workspace || !active.length || !chatPanel.hidden;
  if (banner.hidden) return;
  const uncertain = active.some((session) => session.state === 'UNCERTAIN');
  const chipNode = banner.querySelector('.status-chip');
  chipNode.dataset.tone = uncertain ? 'warn' : 'run';
  chipNode.querySelector('.working-dots').hidden = uncertain;
  document.querySelector('#active-task-text').textContent = uncertain ? 'A task needs recovery' : `Task running · started ${shell.ago(active[0].createdAt)}`;
  document.querySelector('#return-task').textContent = uncertain ? 'Review' : 'Return to task';
}

function statusCard(title, rows, note, actions) {
  const section = element('section', 'status-card');
  section.append(element('h2', '', title));
  const dl = element('dl', 'kv');
  for (const [label, value] of rows) { const wrapper = element('div'); wrapper.append(element('dt', '', label), element('dd', '', value)); dl.append(wrapper); }
  section.append(dl);
  if (note) section.append(element('p', 'card-note', note));
  if (actions) { const box = element('div', 'card-actions'); box.append(...actions); section.append(box); }
  return section;
}

function renderStatusPanel() {
  const workspace = state.workspace;
  if (!workspace) return;
  const active = (state.sessions || []).filter((session) => !finishedStates.has(session.state));
  const recent = (state.sessions || []).slice(0, 4);
  const refresh = element('button', 'secondary-action', 'Refresh');
  refresh.type = 'button';
  refresh.addEventListener('click', async () => { refresh.disabled = true; try { await refreshWorkspaceMetadata(); await loadWorkspaceData(); } catch {} refresh.disabled = false; renderStatusPanel(); });
  const preview = element('button', 'secondary-action', 'Open preview');
  preview.type = 'button';
  preview.addEventListener('click', () => document.querySelector('#open-preview').click());
  const cards = [
    statusCard('Agent run', [
      ['Active task', active.length ? (active.some((session) => session.state === 'UNCERTAIN') ? 'Needs recovery' : `Running · ${shell.ago(active[0].createdAt)}`) : 'None'],
      ...recent.map((session) => [`${session.id.slice(0, 8)} · ${shell.ago(session.createdAt)}`, session.state.toLowerCase().replace('_', ' ')]),
    ], active.length ? 'A running task is the workspace writer. New tasks and transfers wait until it ends.' : null, active.length ? [(() => { const open = element('button', 'secondary-action', 'Return to task'); open.type = 'button'; open.addEventListener('click', () => openSession(active[0])); return open; })()] : null),
    statusCard('Git and changes', [
      ['Git', workspace.gitAvailable ? 'Ready' : 'Not initialized'],
      ['Branch', workspace.gitAvailable ? workspace.branch : '—'],
      ['Changed files', String(workspace.gitAvailable ? state.changes.length : 0)],
    ]),
    statusCard('Transfer', [
      ['Last handoff', workspace.handoffReady ? 'Mac → VM done' : 'Not completed'],
      ['Writer lock', active.length ? 'Held by running task' : 'Free'],
    ], 'Shown from the last sync. Transfers are started from your own machine.'),
    statusCard('Private preview', [['Link', state.preview ? `Port ${state.preview.port}` : 'None open']], null, [preview]),
    statusCard('Freshness', [['Workspace data', state.workspaceLoadedAt ? `${shell.clock(state.workspaceLoadedAt)} (${shell.ago(state.workspaceLoadedAt)})` : 'Not loaded'], ['Connection', !navigator.onLine ? 'Offline' : shell.net.controller === 'down' ? 'Controller unreachable' : 'Online']], null, [refresh]),
  ];
  statusBody.replaceChildren(...cards);
}

function changeRow(change) {
  const row = element('button', 'change-row');
  row.type = 'button';
  const status = element('span', `file-status ${change.status.includes('?') ? 'new' : 'edited'}`, change.status.includes('?') ? '+' : '•');
  const path = element('strong', '', change.path);
  const stateText = element('span', '', change.previewAllowed ? (change.status.includes('?') ? 'Untracked' : 'Modified') : 'Protected');
  row.append(status, path, stateText);
  if (change.previewAllowed) row.addEventListener('click', () => openFile(change.path));
  else row.disabled = true;
  return row;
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
}

function markUpdated() {
  document.querySelector('#chat-updated').textContent = `Last event ${shell.clockSeconds(Date.now())}`;
}

function appendMessage(role, text, at) {
  const follow = messageList.scrollHeight - messageList.scrollTop - messageList.clientHeight < 80;
  const message = element('article', `message ${role}`);
  const content = element('div', 'message-content');
  renderMarkdown(content, text);
  if (role !== 'system') {
    const author = element('span', 'message-author', role === 'user' ? 'You' : providerLabel());
    if (at) { const time = element('time', 'message-time', shell.clock(at)); time.dateTime = new Date(at).toISOString(); author.append(time); }
    message.append(author);
  }
  message.append(content);
  if (role === 'user') {
    const edit = element('button', 'edit-message', 'Edit & resend');
    edit.type = 'button';
    edit.addEventListener('click', () => {
      prompt.value = text;
      resizePrompt();
      prompt.focus();
    });
    message.append(edit);
  }
  messageList.append(message);
  if (follow) messageList.scrollTop = messageList.scrollHeight;
  return content;
}

function appendPreviewLink(preview) {
  const message = element('article', 'message assistant preview-message');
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
  message.append(element('span', 'message-author', providerLabel()));
  let indicator;
  if (showIndicator) {
    indicator = element('div', 'message-content', providerLabel() === 'Codex' ? 'Codex is working' : `${providerLabel()} is working`);
    const dots = element('span', 'working-dots');
    dots.setAttribute('aria-label', 'Generating');
    dots.append(element('i'), element('i'), element('i'));
    indicator.append(dots);
    message.append(indicator);
  }
  const panel = element('details', 'reasoning-summary');
  panel.open = true;
  panel.append(element('summary', '', 'Working notes'));
  message.append(panel);
  messageList.append(message);
  messageList.scrollTop = messageList.scrollHeight;
  return { indicator, panel, notes: new Map() };
}

// Tool, approval and retry events are rendered only when the controller emits them (Claude today).
// Tool output is never stored by the backend, so only the name and a short summary appear here.
const TOOL_PHASES = { started: ['running', 'run'], completed: ['done', 'ok'], failed: ['failed', 'bad'] };
function toolGroup(tools) {
  if (tools.group?.isConnected) return tools.group;
  const follow = messageList.scrollHeight - messageList.scrollTop - messageList.clientHeight < 80;
  const group = element('details', 'message tool-group');
  group.open = true;
  group.append(element('summary'), element('ul', 'tool-steps'));
  messageList.append(group);
  tools.group = group;
  if (follow) messageList.scrollTop = messageList.scrollHeight;
  return group;
}
function refreshToolSummary(group) {
  const steps = group.querySelectorAll('li').length, blocked = group.querySelectorAll('li[data-tone="warn"]').length, pending = group.querySelectorAll('li[data-approval-state="pending"]').length;
  group.querySelector('summary').textContent = `Tool activity · ${steps} step${steps === 1 ? '' : 's'}${pending ? ` · ${pending} awaiting approval` : ''}${blocked ? ` · ${blocked} blocked or denied` : ''}`;
}
function appendToolEvent(tools, event) {
  const key = event.toolUseId || event.itemId || `tool-${event.id}`;
  const group = toolGroup(tools);
  let item = tools.items.get(key);
  if (!item) { item = element('li'); tools.items.set(key, item); group.querySelector('ul').append(item); }
  const [label, tone] = TOOL_PHASES[event.phase] || ['update', 'idle'];
  item.dataset.tone = tone;
  item.replaceChildren(badge(label, tone), element('code', '', event.name || 'tool'), ...(event.summary ? [element('span', 'tool-summary', event.summary)] : []));
  refreshToolSummary(group);
}
function appendApprovalEvent(tools, event) {
  const group = toolGroup(tools);
  let item = [...group.querySelectorAll('[data-approval-id]')].find((node) => node.dataset.approvalId === event.requestId);
  if (!item) { item = element('li'); group.querySelector('ul').append(item); }
  if (event.requestId) item.dataset.approvalId = event.requestId;
  item.dataset.approvalState = event.state || 'declined';
  item.dataset.tone = ['blocked', 'denied', 'declined'].includes(event.state) ? 'warn' : 'idle';
  item.replaceChildren(badge(event.state || 'declined', 'warn'), element('code', '', event.tool || 'approval'));
  item.append(element('span', 'tool-summary', event.message || event.summary || 'Approval declined.'));
  if (event.input) item.append(element('pre', 'approval-input', JSON.stringify(event.input, null, 2)));
  const session = state.session, workspaceId = state.workspace?.id, view = state.view;
  if (event.state === 'pending') group.open = true;
  if (event.state === 'pending') for (const [decision, label] of [['allow', 'Approve once'], ['deny', 'Deny']]) {
    const button = element('button', 'secondary-action', label);
    button.type = 'button'; button.dataset.approvalAction = decision;
    button.disabled = !session || !['STARTING', 'RUNNING'].includes(session.state) || session.phase === 'finishing';
    button.addEventListener('click', async () => {
      for (const node of item.querySelectorAll('button')) node.disabled = true;
      try {
        const result = await api(`/api/workspaces/${workspaceId}/sessions/${session.id}/approvals`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ requestId: event.requestId, decision }) });
        if (view === state.view && state.session?.id === session.id) appendApprovalEvent(tools, { ...event, state: result.state });
      } catch (error) {
        if (view !== state.view || state.session?.id !== session.id) return;
        item.append(element('span', '', error.message));
        // A lost response is resolved by replay. Do not resend an approval automatically.
      }
    });
    item.append(button);
  }
  refreshToolSummary(group);
}

function appendAssistantDelta(content, text) {
  const follow = messageList.scrollHeight - messageList.scrollTop - messageList.clientHeight < 80;
  content.dataset.markdown = `${content.dataset.markdown || ''}${text}`;
  renderMarkdown(content, content.dataset.markdown);
  if (follow) messageList.scrollTop = messageList.scrollHeight;
}

function appendReasoningSummary(working, event) {
  const follow = messageList.scrollHeight - messageList.scrollTop - messageList.clientHeight < 80;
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
  prompt.style.height = 'auto';
  prompt.style.height = `${Math.min(Math.max(prompt.scrollHeight, 22), 140)}px`;
}

function setBusy(busy) {
  state.busy = busy;
  composer.setAttribute('aria-busy', String(busy));
  prompt.disabled = busy;
  composer.querySelector('[type="submit"]').disabled = busy;
  addMenu.disabled = busy;
  uploadInput.disabled = busy;
  stopTurn.hidden = !busy;
  stopTurn.disabled = false;
  // Navigation is available while a server-owned task runs.
  document.querySelector('#hide-chat').disabled = false;
  if (state.voiceSupported) document.querySelector('#voice-button').disabled = busy;
}

function renderAttachment() {
  if (!state.attachment) return uploadList.replaceChildren();
  const chip = element('span', 'upload-chip');
  chip.append(element('span', '', state.attachment.name));
  const remove = element('button', '', '×');
  remove.type = 'button';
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
  if (conversation.id) {
    const result = await api(`/api/workspaces/${state.workspace.id}/sessions`);
    const latest = result.sessions.find((session) => session.threadId === conversation.id);
    if (latest) return openSession(latest);
  }
  state.conversation = conversation;
  conversationPanel.hidden = true;
  chatPanel.hidden = false;
  changesPanel.hidden = true;
  document.querySelector('#chat-title').textContent = conversation.name;
  document.querySelector('#hide-chat').hidden = !conversation.id;
  setChatStatus('Loading saved chat…');
  messageList.replaceChildren();
  chatSettings.hidden = true;
  await loadModels(conversation.id && state.providers ? conversation.provider || 'codex' : undefined);
  selectConversationModel(conversation);
  updateAgentChip();
  renderActiveTask();
  if (!conversation.id) {
    appendMessage('system', 'New chat. Tell Codex what you want to work on.');
    setChatStatus('Ready');
    return;
  }
  try {
    const result = await api(`/api/workspaces/${state.workspace.id}/conversations/${conversation.id}${providerQuery(conversation.provider)}`);
    if (result.historyIncomplete) appendMessage('system', 'Older turns are missing: this agent’s history comes from Relay’s own record, which is kept for 7 days.');
    result.messages.forEach((message) => appendMessage(message.role, message.text));
    if (!result.messages.length) appendMessage('system', 'This conversation is ready. Ask Codex what you need.');
    setChatStatus('Saved on VM');
  } catch (error) {
    appendMessage('system', error.message);
    setChatStatus('Unavailable');
  }
}

async function createConversation() {
  const button = document.querySelector('#new-chat');
  button.disabled = true;
  button.textContent = 'Creating…';
  try {
    await openConversation({ id: null, name: 'New chat', preview: '', status: 'draft' });
  } catch (error) {
    conversationList.prepend(element('p', 'error', error.message));
  } finally {
    button.disabled = false;
    button.textContent = 'New chat';
  }
}

function detachSession() {
  state.feed?.abort(); state.feed = null; state.view += 1; state.session = null;
  showEffectivePermissions();
  clearPreview();
  setBusy(false);
  shell.setReconnecting(false);
  document.querySelector('#session-recovery').hidden = true;
}

// Keep the workspace-level session list (active-task banner, status tab) in step with the open session.
function trackSession(session) {
  const known = state.sessions || (state.sessions = []);
  const index = known.findIndex((item) => item.id === session.id);
  if (index >= 0) known[index] = { ...known[index], ...session }; else known.unshift(session);
  renderActiveTask();
  if (!statusPanel.hidden) renderStatusPanel();
}

function sessionStatus() {
  showEffectivePermissions();
  if (!['STARTING', 'RUNNING'].includes(state.session?.state) || state.session?.phase === 'finishing') for (const item of messageList.querySelectorAll('[data-approval-state="pending"]')) {
    item.dataset.approvalState = 'cancelled';
    item.querySelector('.status-chip').textContent = 'expired';
    for (const button of item.querySelectorAll('button')) button.disabled = true;
    refreshToolSummary(item.closest('.tool-group'));
  }
  const session = state.session;
  if (!session) return;
  trackSession(session);
  const labels = { STARTING: 'Starting on VM…', RUNNING: 'Working on VM…', CANCEL_REQUESTED: 'Stopping…', COMPLETED: 'Completed', INTERRUPTED: 'Stopped', FAILED: 'Failed', UNCERTAIN: 'Execution uncertain — recovery required' };
  setChatStatus(!navigator.onLine && !finishedStates.has(session.state)
    ? 'Offline — reconnect to see VM progress.'
    : session.phase === 'finishing' ? 'Finishing and stopping task servers…' : labels[session.state]);
  setBusy(!finishedStates.has(session.state));
  stopTurn.hidden = finishedStates.has(session.state) || session.state === 'UNCERTAIN' || providerCapability('interrupt') === false;
  stopTurn.disabled = session.state === 'CANCEL_REQUESTED' || session.phase === 'finishing';
  document.querySelector('#session-recovery').hidden = session.state !== 'UNCERTAIN';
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
  conversationPanel.hidden = true; chatPanel.hidden = false; changesPanel.hidden = true; filesPanel.hidden = true;
  document.querySelector('#chat-title').textContent = 'VM session';
  document.querySelector('#hide-chat').hidden = !session.threadId;
  messageList.replaceChildren();
  if (optimistic) messageList.append(optimistic.message);
  try { localStorage.setItem('relay-session-selection', JSON.stringify({ workspaceId, sessionId: session.id })); } catch {}
  await loadModels(state.providers ? session.provider || 'codex' : undefined);
  if (view !== state.view) return;
  updateAgentChip();
  renderActiveTask();
  if (session.model) { modelSelect.value = session.model; populateEfforts(); if (session.effort) effortSelect.value = session.effort; }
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
  if (session.eventsExpired) { appendMessage('system', 'Detailed session events expired; saved Codex history is shown.'); return; }
  const originallyFinished = finishedStates.has(session.state) || session.state === 'UNCERTAIN';
  const assistants = new Map(), renderedPreviews = new Set(), tools = { group: null, items: new Map() };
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
        tools.group = null;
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
        tools.group = null;
        const key = event.itemId || 'assistant';
        if (!assistants.has(key)) assistants.set(key, appendMessage('assistant', '', originallyFinished ? undefined : Date.now()));
        const content = assistants.get(key);
        appendAssistantDelta(content, event.text);
        if (!originallyFinished) void publishDetectedPreviews(content.dataset.markdown);
      }
      // Tool progress is rendered only when the backend emits it; nothing is synthesised.
      if (event.type === 'tool') appendToolEvent(tools, event);
      if (event.type === 'approval') appendApprovalEvent(tools, event);
      if (event.type === 'permissions') { state.session.permissions = event; showEffectivePermissions(); }
      if (event.type === 'retry') appendMessage('system', `Provider is retrying · attempt ${event.attempt} of ${event.maxRetries}.`);
      if (event.type === 'notice' || event.type === 'error') appendMessage('system', event.message || 'The provider reported a problem.');
      if (event.type === 'preview' && !renderedPreviews.has(event.port)) { renderedPreviews.add(event.port); appendPreviewLink(event); }
      if (event.type === 'phase') state.session.phase = event.phase;
      if (event.type === 'status') {
        // Replaying old statuses must not republish a terminal session's previews.
        state.session = { ...state.session, state: event.state, phase: event.phase, reason: event.reason };
        if (finishedStates.has(event.state) || event.state === 'UNCERTAIN') {
          working?.indicator?.remove();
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
    appendMessage('system', `${providerLabel()} is not available on this VM. Choose another agent from the agent chip, or check Settings.`);
    return;
  }
  setBusy(true);
  messageList.querySelector('[data-pending-send="failed"]')?.remove();
  const content = appendMessage('user', message || 'Please inspect the uploaded file.', Date.now());
  const pendingMessage = content.closest('article');
  pendingMessage.dataset.pendingSend = 'sending';
  const label = element('span', 'conversation-status', 'Sending…');
  pendingMessage.append(label);
  const optimistic = { message: pendingMessage, content, label };
  setChatStatus('Sending…');
  let body, workspaceId = state.workspace.id;
  try {
    const upload = await uploadAttachment();
    const text = upload ? `${message || 'Please inspect the uploaded file.'}\n\nUploaded file: ${upload.path}` : message;
    if (upload) renderMarkdown(content, text);
    const selection = { model: modelSelect.value || undefined, effort: effortSelect.value || undefined };
    if (activeProviderId() === 'claude') {
      selection.permissionMode = permissionSelect.value || 'manual';
      selection.autonomousAuthorized = selection.permissionMode === 'bypassPermissions' && autonomousAuthorized.checked;
      if (selection.permissionMode === 'bypassPermissions' && !selection.autonomousAuthorized) throw new Error('Open next-turn settings and explicitly authorize autonomous access for this turn.');
    }
    // Only a controller that advertises /api/providers receives a provider; Codex-only controllers get the legacy body.
    const providerField = state.providers && providerSelect.value ? { provider: providerSelect.value } : {};
    try { if (providerSelect.value) localStorage.setItem('relay-provider', providerSelect.value); } catch {}
    const pending = state.pendingStart?.workspaceId === workspaceId ? state.pendingStart : null;
    body = { text, ...selection, ...providerField, threadId: state.conversation.id || undefined, idempotencyKey: pending?.idempotencyKey || crypto.randomUUID(), createdAt: pending?.createdAt || Date.now() };
    state.pendingStart = { workspaceId, idempotencyKey: body.idempotencyKey, createdAt: body.createdAt };
    try { localStorage.setItem('relay-pending-start', JSON.stringify(state.pendingStart)); } catch {}
    const { session } = await api(`/api/workspaces/${workspaceId}/sessions`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    autonomousAuthorized.checked = false;
    label.textContent = 'Accepted · loading…';
    state.pendingStart = null; try { localStorage.removeItem('relay-pending-start'); } catch {}
    prompt.value = ''; resizePrompt(); state.attachment = null; uploadInput.value = ''; renderAttachment();
    await openSession(session, optimistic);
  } catch (error) {
    // A lost start response is resolved by discovery, never a fresh POST/key.
    if (body) {
      try {
        const result = await api(`/api/workspaces/${workspaceId}/sessions`);
        const latest = result.sessions.find((session) => session.requestKey === body.idempotencyKey);
        if (latest) { state.pendingStart = null; try { localStorage.removeItem('relay-pending-start'); } catch {} label.textContent = 'Accepted · loading…'; await openSession(latest, optimistic); return; }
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

async function openFile(filePath) {
  document.querySelector('#file-title').textContent = filePath;
  fileViewer.dataset.path = filePath;
  fileViewer.dataset.mode = 'change';
  document.querySelector('#file-actions').hidden = false;
  document.querySelector('#file-content').textContent = 'Loading diff…';
  fileViewer.showModal();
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
  document.querySelector('#file-title').textContent = filePath;
  fileViewer.dataset.path = filePath;
  fileViewer.dataset.mode = 'workspace';
  document.querySelector('#file-actions').hidden = true;
  document.querySelector('#file-content').textContent = 'Loading file…';
  fileViewer.showModal();
  try {
    const result = await browseFile(filePath);
    document.querySelector('#file-content').textContent = result.content;
  } catch (error) {
    document.querySelector('#file-content').textContent = error.message;
  }
}

async function loadFile(kind) {
  const path = fileViewer.dataset.path;
  document.querySelector('#show-diff').classList.toggle('selected', kind === 'diff');
  document.querySelector('#show-file').classList.toggle('selected', kind === 'file');
  try {
    const result = await api(`/api/workspaces/${state.workspace.id}/${kind}?path=${encodeURIComponent(path)}`);
    document.querySelector('#file-content').textContent = result[kind === 'diff' ? 'diff' : 'content'];
  } catch (error) {
    document.querySelector('#file-content').textContent = error.message;
  }
}

function setupVoice() {
  const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  const button = document.querySelector('#voice-button');
  if (!Recognition) {
    button.disabled = true;
    button.title = 'Voice dictation is not supported by this browser.';
    return;
  }
  state.voiceSupported = true;
  const recognition = new Recognition();
  recognition.interimResults = false;
  recognition.onresult = (event) => {
    prompt.value = `${prompt.value}${prompt.value ? ' ' : ''}${event.results[0][0].transcript}`;
    prompt.focus();
  };
  recognition.onend = () => {
    button.classList.remove('listening');
    button.setAttribute('aria-pressed', 'false');
  };
  recognition.onerror = () => {
    button.classList.remove('listening');
    button.setAttribute('aria-pressed', 'false');
    button.title = 'Voice dictation could not start. You can type your message instead.';
  };
  button.addEventListener('click', () => {
    if (state.busy) return;
    button.classList.add('listening');
    button.setAttribute('aria-pressed', 'true');
    try {
      recognition.start();
    } catch {
      button.classList.remove('listening');
      button.setAttribute('aria-pressed', 'false');
    }
  });
}

function goHome(scrollTo) {
  detachSession();
  try { localStorage.removeItem('relay-session-selection'); localStorage.removeItem('relay-view'); } catch {}
  showScreen('home');
  if (location.hash) history.replaceState(null, '', location.pathname + location.search);
  void loadHome();
  if (scrollTo) document.querySelector(`#${scrollTo}`)?.scrollIntoView({ block: 'center' });
}
function pushScreen(name) { if (location.hash !== `#${name}`) history.pushState({ screen: name }, '', `#${name}`); }
const settings = createSettings({
  root: document.querySelector('#settings-body'),
  api,
  getContext: () => ({
    workspaces: state.home.workspaces, providers: state.providers, codexLogin: state.codexLogin,
    assetVersion: new URL(document.querySelector('script[type="module"]').src).searchParams.get('v') || 'unknown',
    displayMode: window.matchMedia('(display-mode: standalone)').matches ? 'standalone' : 'browser',
  }),
  openTask: async (workspace, session) => { await openWorkspace(workspace); await openSession({ id: session.id }).catch(() => {}); },
  goHome,
  signOut: async () => { try { await api('/api/auth/logout', { method: 'POST' }); } catch {} location.assign('/login'); },
});
async function openSettings() {
  if (state.screen !== 'settings') pushScreen('settings');
  showScreen('settings');
  await loadProviders(true);
  await settings.render();
}
document.querySelector('#back-home').addEventListener('click', () => goHome());
document.querySelector('#settings-back').addEventListener('click', () => goHome());
document.querySelector('#settings-refresh').addEventListener('click', () => settings.render());
document.querySelector('#nav-home').addEventListener('click', () => goHome());
document.querySelector('#nav-settings').addEventListener('click', openSettings);
document.querySelector('#conn-pill').addEventListener('click', openSettings);
document.querySelector('#refresh-home').addEventListener('click', () => loadHome());
document.querySelector('#resume-task').addEventListener('click', () => returnToTask(newestActive()));
document.querySelector('#return-task').addEventListener('click', () => { const active = (state.sessions || []).find((session) => !finishedStates.has(session.state)); if (active) void openSession(active).catch((error) => conversationList.prepend(element('p', 'error', error.message))); });
document.querySelector('#agent-chip').addEventListener('click', () => { if (state.models.length || state.providers) modelSettingsDialog.showModal(); });
providerSelect.addEventListener('change', async () => { await loadModels(); updateAgentChip(); });
effortSelect.addEventListener('change', updateAgentChip);
window.addEventListener('popstate', () => { if (state.screen !== 'home' && !location.hash) goHome(); else if (location.hash === '#settings' && state.screen !== 'settings') void openSettings(); });
document.querySelector('#jump-latest').addEventListener('click', () => { messageList.scrollTo({ top: messageList.scrollHeight }); });
messageList.addEventListener('scroll', () => {
  document.querySelector('#jump-latest').hidden = messageList.scrollHeight - messageList.scrollTop - messageList.clientHeight < 140;
}, { passive: true });
document.querySelector('#chats-tab').addEventListener('click', () => setTab('chats'));
document.querySelector('#changes-tab').addEventListener('click', () => setTab('changes'));
document.querySelector('#files-tab').addEventListener('click', () => setTab('files'));
document.querySelector('#status-tab').addEventListener('click', () => setTab('status'));
for (const [index, button] of [...document.querySelectorAll('.tab')].entries()) {
  button.addEventListener('keydown', (event) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const tabs = [...document.querySelectorAll('.tab')];
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : (index + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
    tabs[next].focus();
    setTab(tabs[next].id.replace(/-tab$/, ''));
  });
}
document.querySelector('#review-changes').addEventListener('click', () => setTab('changes'));
document.querySelector('#git-status').addEventListener('click', () => {
  if (!state.workspace?.gitAvailable && state.conversation) appendMessage('system', 'Git is not set up. Ask Codex to initialize Git in this workspace, or initialize it from your own machine.');
});
document.querySelector('#add-workspace').addEventListener('click', openWorkspaceCreator);
document.querySelector('#open-preview').addEventListener('click', async () => {
  const view = state.view;
  openPreviewDialog(state.preview ? undefined : 'Checking for a private preview…');
  if (state.preview) return;
  const saved = await findWorkspacePreview();
  if (view !== state.view || !previewDialog.open) return;
  if (saved) showPreview(saved);
  else openPreviewDialog();
});
document.querySelector('#close-preview').addEventListener('click', () => previewDialog.close());
document.querySelector('#preview-form').addEventListener('submit', createPreview);
document.querySelector('#stop-preview').addEventListener('click', stopPreview);
document.querySelector('#close-workspace-creator').addEventListener('click', () => workspaceCreator.close());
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
permissionSelect.addEventListener('change', () => { autonomousAuthorized.checked = false; updatePermissionSelection(); });
modelSelect.addEventListener('change', populateEfforts);
prompt.addEventListener('keydown', (event) => { if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); composer.requestSubmit(); } });
addMenu.addEventListener('click', () => {
  addMenu.setAttribute('aria-expanded', 'true');
  composerMenu.showModal();
});
document.querySelector('#close-composer-menu').addEventListener('click', () => composerMenu.close());
composerMenu.addEventListener('close', () => addMenu.setAttribute('aria-expanded', 'false'));
document.querySelector('#choose-file').addEventListener('click', () => {
  composerMenu.close();
  uploadInput.click();
});
document.querySelector('#open-model-settings').addEventListener('click', () => {
  composerMenu.close();
  if (!state.models.length && !state.providers) return;
  modelSettingsDialog.showModal();
});
document.querySelector('#close-model-settings').addEventListener('click', () => modelSettingsDialog.close());
document.querySelector('#new-chat').addEventListener('click', createConversation);
document.querySelector('#back-to-chats').addEventListener('click', () => {
  detachSession();
  state.conversation = null;
  chatPanel.hidden = true;
  conversationPanel.hidden = false;
});
document.querySelector('#hide-chat').addEventListener('click', async () => {
  if (!state.conversation || !window.confirm('Hide this conversation from Relay? It will stay saved in Codex and the workspace will not change.')) return;
  try {
    await api(`/api/workspaces/${state.workspace.id}/conversations/${state.conversation.id}${providerQuery(state.conversation.provider)}`, { method: 'DELETE' });
    state.conversation = null;
    chatPanel.hidden = true;
    conversationPanel.hidden = false;
    await loadWorkspaceData();
  } catch (error) {
    appendMessage('system', error.message);
    setChatStatus('Needs attention');
  }
});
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
prompt.addEventListener('input', resizePrompt);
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
  const status = login?.status || 'unknown';
  state.codexLogin = login || null;
  renderSetup();
  const labels = { signed_in: 'Signed in', signed_out: 'Not signed in', pending: 'Waiting for approval', cancelled: 'Cancelled', error: 'Needs attention', unknown: 'Checking…' };
  const messages = {
    signed_in: 'AI coding is available in your workspaces.',
    signed_out: 'Connect your Codex account to run AI tasks. You can still browse and review files without it.',
    cancelled: 'Sign-in was cancelled. Connect again when ready.',
  };
  codexCard.hidden = false;
  codexCard.dataset.status = status;
  const stateLabel = document.querySelector('#codex-state');
  stateLabel.textContent = labels[status] || labels.unknown;
  stateLabel.dataset.status = status;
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
document.querySelector('#codex-signout').addEventListener('click', () => codexAction('/api/codex/logout'));
document.querySelector('#codex-copy').addEventListener('click', async (event) => {
  try { await navigator.clipboard.writeText(document.querySelector('#codex-code').textContent); event.currentTarget.textContent = 'Copied'; } catch { event.currentTarget.textContent = 'Select the code'; }
  setTimeout(() => { event.currentTarget.textContent = 'Copy code'; }, 2000);
});
refreshCodex();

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
  try {
    const { session } = await api(`/api/workspaces/${state.workspace.id}/sessions/${state.session.id}/recovery`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, generation: state.session.generation }) });
    await openSession(session);
  } catch (error) { document.querySelector('#recovery-message').textContent = error.message; }
});

// Keep the home screen fresh without hammering the controller: only while visible and online.
setInterval(() => { if (state.screen === 'home' && !document.hidden && navigator.onLine) void loadHome(true); }, 20000);
document.addEventListener('visibilitychange', () => { if (!document.hidden && state.screen === 'home' && navigator.onLine) void loadHome(true); });
