import { localPreviewPorts, localPreviewUrls, localPreviewUrl, previewTarget } from './local-preview.js?v=preview-reliability-1';
import { followSession, finishedStates } from './session-client.js';
import { renderMarkdown } from './markdown.js?v=workspace-file-links-1';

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

const state = { pendingStart: null, session: null, feed: null, view: 0, sessions: [], attachment: null, busy: false, changes: [], conversation: null, fileDirectories: new Map(), filesLoaded: false, models: [], preview: null, projectRoot: null, projectPath: '', turnStatus: null, voiceSupported: false, workspace: null };
let previewRequest = null;
let previewSource = null;
let previewPortOrigin = 'manual';
let previewPortExplicit = false;

function element(name, className, text) {
  const node = document.createElement(name);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

async function api(url, options) {
  const response = await fetch(url, { headers: { Accept: 'application/json', ...(options?.headers || {}) }, ...options });
  if (!response.ok) {
    if (response.status === 401 && response.headers.get('X-Relay-Auth') === 'access-key') location.assign('/login');
    const body = await response.json().catch(() => ({}));
    const error = new Error(body.error || 'Relay controller is unavailable.');
    error.status = response.status;
    throw error;
  }
  return response.status === 204 ? null : response.json();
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
  if (tab === 'files' && !state.filesLoaded) void loadWorkspaceFiles();
}

function workspaceRow(workspace) {
  const row = element('article', `workspace ${workspace.status}`);
  const status = element('p', 'status', workspace.status === 'ready' ? 'VM online' : 'Workspace unavailable');
  const title = element('h2', '', workspace.name);
  const metrics = element('div', 'metrics');
  if (workspace.status === 'ready') {
    const values = workspace.gitAvailable
      ? [['Branch', workspace.branch], ['Changed files', String(workspace.changedFileCount)]]
      : [['Repository', 'Not initialized']];
    for (const [label, value] of values) {
      const metric = element('div', 'metric');
      metric.append(element('span', '', label), element('strong', '', value));
      metrics.append(metric);
    }
  }
  const detail = element('p', 'handoff', workspace.gitAvailable
    ? (workspace.handoffReady ? 'Last handoff: Mac → VM' : 'No completed handoff yet')
    : 'Ask Codex to initialize Git when you are ready.');
  const button = element('button', 'primary', 'Open workspace');
  button.disabled = workspace.status !== 'ready';
  button.addEventListener('click', () => openWorkspace(workspace));
  row.append(status, title, metrics, detail, button);
  return row;
}

async function loadHome() {
  workspaceList.replaceChildren(element('p', 'loading', 'Loading workspaces…'));
  try {
    const { workspaces } = await api('/api/workspaces');
    workspaceList.replaceChildren(...(workspaces.length ? workspaces.map(workspaceRow) : [element('p', 'loading', 'No workspaces are registered on this VM yet.')]));
  } catch (error) {
    workspaceList.replaceChildren(element('p', 'error', error.message));
  }
}

function renderWorkspaceHeader() {
  if (!state.workspace) return;
  document.querySelector('#workspace-name').textContent = state.workspace.name;
  document.querySelector('#workspace-meta').textContent = `${state.workspace.gitAvailable ? state.workspace.branch : 'Git not initialized'} · VM workspace`;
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
  effortSelect.replaceChildren(...(model?.efforts || []).map((effort) => option(effort.id, effort.id, effort.id === model.defaultEffort)));
  effortSelect.disabled = !model?.efforts?.length;
}

async function loadModels() {
  try {
    const { models } = await api('/api/codex/models');
    state.models = models;
    modelSelect.replaceChildren(...models.map((model) => option(model.id, model.name)));
    modelSelect.disabled = !models.length;
    populateEfforts();
    chatSettings.hidden = !models.length;
  } catch {
    state.models = [];
    chatSettings.hidden = true;
  }
}

function selectConversationModel(conversation) {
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
  const status = element('span', 'conversation-status', conversation.status === 'notLoaded' ? 'Saved' : conversation.status);
  row.append(title, preview, status);
  row.addEventListener('click', () => openConversation(conversation));
  return row;
}

async function loadWorkspaceData() {
  const workspaceId = state.workspace.id;
  const [conversations, changes, sessions] = await Promise.all([
    api(`/api/workspaces/${state.workspace.id}/conversations`),
    api(`/api/workspaces/${state.workspace.id}/changes`),
    api(`/api/workspaces/${state.workspace.id}/sessions`),
  ]);
  if (state.workspace?.id !== workspaceId) return;
  state.sessions = sessions.sessions;
  state.changes = changes.changes;
  document.querySelector('#change-count').textContent = state.changes.length ? String(state.changes.length) : '';
  document.querySelector('#review-count').textContent = `${state.changes.length} file${state.changes.length === 1 ? '' : 's'} changed`;
  document.querySelector('#review-changes').hidden = !state.workspace.gitAvailable;
  conversationList.replaceChildren(...(conversations.conversations.length
    ? conversations.conversations.map(conversationRow)
    : [element('p', 'empty', 'No Relay conversations yet. Start one when you are ready.')]));
  for (const session of state.sessions.filter((candidate) => !finishedStates.has(candidate.state))) {
    const row = element('button', 'conversation-row session-row', `${session.state === 'UNCERTAIN' ? 'Needs recovery' : 'Task running'} · ${session.id.slice(0, 8)}`);
    row.type = 'button'; row.addEventListener('click', () => openSession(session)); conversationList.prepend(row);
  }
  changesList.replaceChildren(...(state.changes.length
    ? state.changes.map(changeRow)
    : [element('p', 'empty', state.workspace.gitAvailable ? 'No changed files on this VM.' : 'Initialize Git in Codex to view Relay changes and handoffs.')]));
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
  messageList.replaceChildren();
  previewPort.value = '3000';
  previewPortOrigin = 'manual'; previewPortExplicit = false;
  state.workspace = workspace;
  state.attachment = null;
  renderAttachment();
  state.conversation = null;
  state.fileDirectories = new Map();
  state.filesLoaded = false;
  state.preview = null;
  renderWorkspaceHeader();
  homeScreen.hidden = true;
  workspaceScreen.hidden = false;
  setTab('chats');
  conversationList.replaceChildren(element('p', 'loading', 'Loading conversations…'));
  changesList.replaceChildren(element('p', 'loading', 'Loading changes…'));
  workspaceFiles.replaceChildren(element('p', 'loading', 'Open Files to browse this workspace.'));
  try {
    await loadWorkspaceData();
  } catch (error) {
    conversationList.replaceChildren(element('p', 'error', error.message));
  }
}

function canPublishPreview() {
  return ['STARTING', 'RUNNING'].includes(state.session?.state) && state.session.phase !== 'finishing';
}

function previewUnavailable() {
  const task = finishedStates.has(state.session?.state) ? 'This task has ended.' : state.session ? 'This task cannot publish previews in its current state.' : 'No Codex task is active.';
  return `${task} Check a saved workspace service. Start a task to create a new temporary preview.`;
}

async function findWorkspacePreview(port, context = state, signal) {
  const workspaceId = context.workspaceId ?? context.workspace?.id;
  if (!workspaceId) return null;
  const query = port === undefined ? '' : `?port=${encodeURIComponent(port)}`;
  return (await api(`/api/workspaces/${workspaceId}/preview${query}`, { signal })).preview;
}

function selectedPreviewPort() {
  const port = Number(previewPort.value);
  return Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : null;
}

function updatePreviewSelection() {
  const port = selectedPreviewPort();
  const origin = { manual: 'manual entry', detected: 'detected in current task', historical: 'historical URL', saved: 'saved workspace preview' }[previewPortOrigin];
  document.querySelector('#preview-selection').textContent = port ? `Selected port ${port} · ${origin}` : 'Enter a port between 1024 and 65535.';
}

function previewMessage(message, port = selectedPreviewPort(), status = 'unchecked') {
  previewStatus.dataset.state = status;
  previewStatus.textContent = port ? `${message} · port ${port}.` : message;
}

function detectedPreviewPorts() {
  const ports = new Map();
  for (const content of messageList.querySelectorAll('.message.assistant .message-content')) {
    const current = content.dataset.previewSession === state.session?.id && content.dataset.previewOrigin === 'current' && canPublishPreview();
    for (const port of localPreviewPorts(content.dataset.previewText || '')) {
      if (!ports.has(port) || current) ports.set(port, current);
    }
  }
  return ports;
}

function renderDetectedPreviewPorts() {
  const detected = document.querySelector('#preview-detected');
  detected.replaceChildren();
  const ports = detectedPreviewPorts();
  for (const current of [true, false]) {
    const entries = [...ports].filter(([, live]) => live === current);
    if (!entries.length) continue;
    const group = element('div', 'preview-detected-group');
    group.append(element('p', 'preview-detected-label', current
      ? 'Detected in current task · not checked'
      : 'Historical localhost URLs · not verified servers'));
    for (const [port] of entries) {
      const row = element('div', 'preview-detected-port');
      row.append(element('span', '', current ? `Port ${port} · availability unverified`
        : `Port ${port} · ${finishedStates.has(state.session?.state) ? 'task ended; ' : 'earlier message; '}availability unverified`));
      const button = element('button', 'text-button', `Check port ${port}`);
      button.type = 'button';
      button.addEventListener('click', () => {
        previewPort.value = String(port);
        resetPreviewPort(current ? 'detected' : 'historical');
        void resolvePreview(port);
      });
      row.append(button); group.append(row);
    }
    detected.append(group);
  }
}

function openPreviewDialog(message) {
  document.querySelector('#preview-workspace').textContent = state.workspace?.name || 'Workspace';
  updatePreviewSelection();
  previewMessage(message ?? (state.preview ? `Preview ready. Server running${state.preview.saved ? ' (workspace service)' : ''}`
    : canPublishPreview() ? 'Enter the development port or check a detected URL. Availability is unverified' : previewUnavailable()),
  selectedPreviewPort(), state.preview ? 'ready' : 'unchecked');
  previewLink.hidden = !state.preview;
  document.querySelector('#stop-preview').disabled = !state.preview || state.preview.saved || !canPublishPreview();
  renderDetectedPreviewPorts();
  if (!previewDialog.open) previewDialog.showModal();
}

function publishPreview(port, context, signal) {
  return api(`/api/workspaces/${context.workspaceId}/preview`, {
    method: 'POST', signal, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ port, sessionId: context.sessionId }),
  });
}

function cancelPreview() {
  previewRequest?.controller.abort();
  previewRequest?.popup?.close();
  previewRequest = null;
  document.querySelector('#preview-form button[type="submit"]').disabled = false;
}

function clearPreview() {
  state.preview = null;
  previewLink.hidden = true;
  previewLink.removeAttribute('href');
  document.querySelector('#stop-preview').disabled = true;
}

function resetPreviewPort(origin = 'manual') {
  cancelPreview();
  clearPreview();
  previewSource = null;
  previewPortOrigin = origin;
  previewPortExplicit = true;
  document.querySelector('#preview-form button[type="submit"]').textContent = 'Check port';
  updatePreviewSelection();
  previewMessage(`Ready to check port ${previewPort.value || '—'}. Availability not checked`, null);
}

function showPreview(preview, selectedPort) {
  const port = selectedPort ?? preview.port;
  state.preview = { ...previewTarget(preview), selectedPort: port, origin: previewPortOrigin };
  previewPort.value = String(port);
  updatePreviewSelection();
  previewStatus.dataset.state = 'ready';
  previewStatus.textContent = `Preview ready · selected port ${port}. Server running.${preview.port !== port ? ` Private link uses port ${preview.port}.` : ''} Tap Open preview if a new tab did not open.`;
  previewLink.href = state.preview.url;
  previewLink.hidden = false;
  document.querySelector('#stop-preview').disabled = Boolean(preview.saved) || !canPublishPreview();
}

async function resolvePreview(port, source = null, popup = null, lookupOnly = false) {
  cancelPreview();
  clearPreview();
  const context = { view: state.view, workspaceId: state.workspace?.id, sessionId: state.session?.id };
  const operation = { controller: new AbortController(), popup };
  previewRequest = operation;
  const { signal } = operation.controller;
  const current = () => previewRequest === operation && context.view === state.view && context.workspaceId === state.workspace?.id && previewDialog.open;
  const submit = document.querySelector('#preview-form button[type="submit"]');
  submit.disabled = true;
  submit.textContent = 'Check port';
  updatePreviewSelection();
  previewMessage('Checking development server', selectedPreviewPort(), 'checking');
  const timeout = setTimeout(() => operation.controller.abort(new Error('Preview check timed out. Retry available.')), 75000);
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        let preview = await findWorkspacePreview(port, context, signal);
        if (!current()) return;
        if (!preview && lookupOnly) { openPreviewDialog(); return; }
        if (!preview) {
          if (!canPublishPreview() || state.session?.id !== context.sessionId) {
            const expired = previewPortOrigin === 'historical' && finishedStates.has(state.session?.state);
            const error = new Error(`Server status is unverified; no authorized saved preview matches this port. ${finishedStates.has(state.session?.state) ? 'This task has ended. ' : ''}Start a task to create a new temporary preview.`);
            error.previewState = expired ? 'expired' : 'unavailable';
            throw error;
          }
          previewMessage('Creating private preview', port, 'creating');
          preview = (await publishPreview(port, context, signal)).preview;
          if (!current()) return;
          if (!canPublishPreview() || state.session?.id !== context.sessionId) throw new Error('Preview expired. This task has ended. Retry with an authorized workspace preview or start a new server task.');
        }
        if (!current()) return;
        if (port === undefined) previewPortOrigin = 'saved';
        const target = previewTarget(preview, source);
        showPreview({ ...target, source: source?.href }, port);
        if (popup && !popup.closed) popup.location.replace(target.url);
        return;
      } catch (error) {
        if (!current() || signal.aborted) throw error;
        if (![404, 503].includes(error.status) || attempt === 2 || lookupOnly) throw error;
        previewMessage('Server starting… Checking again', port, 'starting');
        await new Promise((resolve, reject) => {
          const abort = () => { clearTimeout(timer); reject(signal.reason); };
          const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, 800);
          signal.addEventListener('abort', abort, { once: true });
        });
      }
    }
  } catch (error) {
    popup?.close();
    if (current()) {
      const expired = error?.previewState === 'expired' || error?.status === 410 || /expired/i.test(error?.message || '');
      const unauthorized = [401, 403].includes(error?.status);
      const prefix = unauthorized ? 'Unauthorized. Permission denied' : error?.status === 404 ? 'Server not running'
        : expired ? 'Preview expired' : error?.status === 503 || error?.status === 502 ? 'Server unavailable' : 'Preview unavailable';
      previewStatus.dataset.state = unauthorized ? 'unauthorized' : error?.status === 404 ? 'not-running' : expired ? 'expired' : 'unavailable';
      previewStatus.textContent = `${prefix} · port ${port ?? selectedPreviewPort()}. ${signal.aborted ? 'Preview check timed out.' : error?.message || 'Preview check failed.'} Retry available.`;
      submit.textContent = 'Retry preview';
    }
  } finally {
    clearTimeout(timeout);
    if (previewRequest === operation) { previewRequest = null; submit.disabled = false; }
  }
}

async function createPreview(event) {
  event.preventDefault();
  const port = Number(previewPort.value);
  const source = previewSource;
  await resolvePreview(port, source);
}

async function stopPreview() {
  if (!state.preview || state.preview.saved || !canPublishPreview()) return;
  cancelPreview();
  const view = state.view, workspaceId = state.workspace?.id, preview = state.preview;
  const operation = { controller: new AbortController() };
  previewRequest = operation;
  const current = () => previewRequest === operation && view === state.view && state.preview === preview && previewDialog.open;
  const button = document.querySelector('#stop-preview');
  button.disabled = true;
  previewMessage('Removing private link', preview.selectedPort, 'stopping');
  try {
    await api(`/api/workspaces/${workspaceId}/preview?port=${preview.port}`, { method: 'DELETE', signal: AbortSignal.any([operation.controller.signal, AbortSignal.timeout(12000)]) });
    if (!current()) return;
    clearPreview();
    previewMessage('Private link removed. Server status is unverified', preview.selectedPort, 'unchecked');
  } catch (error) {
    if (current()) {
      if ([401, 403, 404, 410].includes(error.status)) clearPreview();
      previewMessage(`${[404, 410].includes(error.status) ? 'Preview expired; no active publication' : 'Preview unavailable'}. ${error.message} Retry available`, preview.selectedPort, 'unavailable');
      button.disabled = !state.preview || !canPublishPreview();
    }
  } finally { if (previewRequest === operation) previewRequest = null; }
}

function appendMessage(role, text) {
  const follow = messageList.scrollHeight - messageList.scrollTop - messageList.clientHeight < 80;
  const message = element('article', `message ${role}`);
  const content = element('div', 'message-content');
  renderMarkdown(content, text);
  if (role === 'assistant') publishDetectedPreviews(text, content);
  if (role !== 'system') message.append(element('span', 'message-author', role === 'user' ? 'You' : 'Codex'));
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

function publishDetectedPreviews(text, content) {
  // Detection never publishes in the background: every failure belongs to a
  // visible, cancellable action, and each click can retry a transient failure.
  if (!content) return;
  content.dataset.previewText = text;
  const controls = element('div', 'local-preview-controls');
  for (const url of localPreviewUrls(text)) {
    const button = element('button', 'preview-open', `Open Preview · port ${url.port}`);
    button.type = 'button';
    button.dataset.localPreview = url.href;
    button.title = url.href;
    controls.append(button);
  }
  if (controls.childElementCount) content.append(controls);
  if (previewDialog.open) renderDetectedPreviewPorts();
}

async function openChatPreview(event) {
  const control = event.target.closest('[data-local-preview], .message-content a');
  if (!control || !state.workspace) return;
  const source = localPreviewUrl(control.dataset.localPreview || control.href);
  if (!source) return;
  event.preventDefault();
  previewPort.value = source.port;
  const content = control.closest('.message-content');
  const current = content?.dataset.previewOrigin === 'current' && content?.dataset.previewSession === state.session?.id && canPublishPreview();
  resetPreviewPort(current ? 'detected' : 'historical');
  previewSource = source;
  openPreviewDialog('Checking development server');
  // Reserve during the user gesture. Installed PWAs may block this; the modal
  // always retains a normal anchor once the asynchronous check completes.
  let previewWindow = null;
  try {
    previewWindow = window.open('', '_blank');
    if (previewWindow) previewWindow.opener = null;
  } catch { previewWindow?.close(); previewWindow = null; }
  await resolvePreview(Number(source.port), source, previewWindow);
}

function appendWorkingMessage(showIndicator) {
  const message = element('article', 'message assistant');
  message.append(element('span', 'message-author', 'Codex'));
  let indicator;
  if (showIndicator) {
    indicator = element('div', 'message-content', 'Codex is working');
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

function appendAssistantDelta(content, text) {
  const follow = messageList.scrollHeight - messageList.scrollTop - messageList.clientHeight < 80;
  content.dataset.markdown = `${content.dataset.markdown || ''}${text}`;
  renderMarkdown(content, content.dataset.markdown, {
    workspaceRoot: state.workspace?.path,
    onOpenFile: (path) => { setTab('files'); void openWorkspaceFile(path); },
  });
  publishDetectedPreviews(content.dataset.markdown, content);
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
  document.querySelector('#chat-status').textContent = 'Saving file to VM…';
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
  document.querySelector('#chat-status').textContent = 'Loading saved chat…';
  messageList.replaceChildren();
  chatSettings.hidden = true;
  await loadModels();
  selectConversationModel(conversation);
  if (!conversation.id) {
    appendMessage('system', 'New chat. Tell Codex what you want to work on.');
    document.querySelector('#chat-status').textContent = 'Ready';
    return;
  }
  try {
    const result = await api(`/api/workspaces/${state.workspace.id}/conversations/${conversation.id}`);
    result.messages.forEach((message) => appendMessage(message.role, message.text));
    if (!result.messages.length) appendMessage('system', 'This conversation is ready. Ask Codex what you need.');
    document.querySelector('#chat-status').textContent = 'Saved on VM';
  } catch (error) {
    appendMessage('system', error.message);
    document.querySelector('#chat-status').textContent = 'Unavailable';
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
  cancelPreview();
  previewDialog.close();
  previewSource = null;
  state.feed?.abort(); state.feed = null; state.view += 1; state.session = null;
  clearPreview();
  setBusy(false);
  document.querySelector('#session-recovery').hidden = true;
}

function sessionStatus() {
  const session = state.session;
  if (!session) return;
  const labels = { STARTING: 'Starting on VM…', RUNNING: 'Working on VM…', CANCEL_REQUESTED: 'Stopping…', COMPLETED: 'Completed', INTERRUPTED: 'Stopped', FAILED: 'Failed', UNCERTAIN: 'Execution uncertain — recovery required' };
  document.querySelector('#chat-status').textContent = !navigator.onLine && !finishedStates.has(session.state)
    ? 'Offline — reconnect to see VM progress.'
    : session.phase === 'finishing' ? 'Finishing and stopping task servers…' : labels[session.state];
  setBusy(!finishedStates.has(session.state));
  stopTurn.hidden = finishedStates.has(session.state) || session.state === 'UNCERTAIN';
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
  state.session = session;
  state.conversation = { id: session.threadId, name: 'VM session' };
  conversationPanel.hidden = true; chatPanel.hidden = false; changesPanel.hidden = true; filesPanel.hidden = true;
  document.querySelector('#chat-title').textContent = 'VM session';
  document.querySelector('#hide-chat').hidden = !session.threadId;
  messageList.replaceChildren();
  if (optimistic) messageList.append(optimistic.message);
  try { localStorage.setItem('relay-session-selection', JSON.stringify({ workspaceId, sessionId: session.id })); } catch {}
  await loadModels();
  if (view !== state.view) return;
  if (session.model) { modelSelect.value = session.model; populateEfforts(); if (session.effort) effortSelect.value = session.effort; }
  if (session.threadId) {
    try {
      const history = await api(`/api/workspaces/${workspaceId}/conversations/${session.threadId}`);
      if (view !== state.view) return;
      state.conversation = history.conversation;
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
  const assistants = new Map(), renderedPreviews = new Set();
  let working;
  const abort = new AbortController(); state.feed = abort;
  void followSession(`/api/workspaces/${workspaceId}/sessions/${session.id}/events`, {
    signal: abort.signal,
    onConnection(connected) { if (view === state.view) { if (connected || !navigator.onLine) sessionStatus(); else document.querySelector('#chat-status').textContent = 'Reconnecting… Task status will refresh from the VM.'; } },
    onEvent(event) {
      if (view !== state.view) return;
      state.session.generation = event.id; state.session.lastEventId = event.id;
      if (event.type === 'input') {
        if (optimistic) {
          renderMarkdown(optimistic.content, event.text);
          optimistic.label.remove();
          optimistic.message.removeAttribute('data-pending-send');
          optimistic = null;
        } else appendMessage('user', event.text);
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
        const key = event.itemId || 'assistant';
        if (!assistants.has(key)) assistants.set(key, appendMessage('assistant', ''));
        const content = assistants.get(key);
        content.dataset.previewOrigin = originallyFinished ? 'history' : 'current';
        content.dataset.previewSession = selected.id;
        appendAssistantDelta(content, event.text);
      }
      if (event.type === 'preview' && !renderedPreviews.has(event.port)) { renderedPreviews.add(event.port); appendPreviewLink(event); }
      if (event.type === 'phase') {
        state.session.phase = event.phase;
        if (previewDialog.open) {
          renderDetectedPreviewPorts();
          document.querySelector('#stop-preview').disabled = !state.preview || state.preview.saved || !canPublishPreview();
        }
      }
      if (event.type === 'status') {
        // Replaying old statuses must not republish a terminal session's previews.
        state.session = { ...state.session, state: event.state, phase: event.phase, reason: event.reason };
        if (finishedStates.has(event.state) || event.state === 'UNCERTAIN') {
          working?.indicator?.remove();
          if (!state.preview?.saved) clearPreview();
          if (previewDialog.open) openPreviewDialog();
          for (const link of messageList.querySelectorAll('a.preview-open')) { link.removeAttribute('href'); link.textContent = 'Task preview ended'; }
          void loadWorkspaceData().catch(() => {});
        }
      }
      sessionStatus();
    },
  }).catch((error) => { if (view === state.view) { appendMessage('system', error.message); document.querySelector('#chat-status').textContent = 'Session connection needs attention'; } });
}

async function sendPrompt(event) {
  event.preventDefault();
  const message = prompt.value.trim();
  if (state.busy || (!message && !state.attachment) || !state.conversation) return;
  setBusy(true);
  messageList.querySelector('[data-pending-send="failed"]')?.remove();
  const content = appendMessage('user', message || 'Please inspect the uploaded file.');
  const pendingMessage = content.closest('article');
  pendingMessage.dataset.pendingSend = 'sending';
  const label = element('span', 'conversation-status', 'Sending…');
  pendingMessage.append(label);
  const optimistic = { message: pendingMessage, content, label };
  document.querySelector('#chat-status').textContent = 'Sending…';
  let body, workspaceId = state.workspace.id;
  try {
    const upload = await uploadAttachment();
    const text = upload ? `${message || 'Please inspect the uploaded file.'}\n\nUploaded file: ${upload.path}` : message;
    if (upload) renderMarkdown(content, text);
    const selection = { model: modelSelect.value || undefined, effort: effortSelect.value || undefined };
    const pending = state.pendingStart?.workspaceId === workspaceId ? state.pendingStart : null;
    body = { text, ...selection, threadId: state.conversation.id || undefined, idempotencyKey: pending?.idempotencyKey || crypto.randomUUID(), createdAt: pending?.createdAt || Date.now() };
    state.pendingStart = { workspaceId, idempotencyKey: body.idempotencyKey, createdAt: body.createdAt };
    try { localStorage.setItem('relay-pending-start', JSON.stringify(state.pendingStart)); } catch {}
    const { session } = await api(`/api/workspaces/${workspaceId}/sessions`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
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
    document.querySelector('#chat-status').textContent = 'Send needs attention';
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

async function openWorkspaceFile(filePath) {
  document.querySelector('#file-title').textContent = filePath;
  fileViewer.dataset.path = filePath;
  fileViewer.dataset.mode = 'workspace';
  document.querySelector('#file-actions').hidden = true;
  document.querySelector('#file-content').textContent = 'Loading file…';
  fileViewer.showModal();
  try {
    const result = await api(`/api/workspaces/${state.workspace.id}/browse-file?path=${encodeURIComponent(filePath)}`);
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

document.querySelector('#back-home').addEventListener('click', () => {
  detachSession();
  try { localStorage.removeItem('relay-session-selection'); } catch {}
  workspaceScreen.hidden = true;
  homeScreen.hidden = false;
  loadHome();
});
document.querySelector('#chats-tab').addEventListener('click', () => setTab('chats'));
document.querySelector('#changes-tab').addEventListener('click', () => setTab('changes'));
document.querySelector('#files-tab').addEventListener('click', () => setTab('files'));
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
document.querySelector('#open-preview').addEventListener('click', () => {
  const previous = state.preview;
  previewSource = previous?.source ? localPreviewUrl(previous.source) : null;
  if (previous) previewPortOrigin = previous.origin;
  document.querySelector('#preview-form button[type="submit"]').textContent = 'Check port';
  openPreviewDialog('Checking development server');
  void resolvePreview(previous?.selectedPort ?? (previewPortExplicit ? selectedPreviewPort() : undefined), previewSource, null, !previous);
});
document.querySelector('#close-preview').addEventListener('click', () => previewDialog.close());
previewDialog.addEventListener('close', cancelPreview);
previewDialog.addEventListener('cancel', cancelPreview);
previewPort.addEventListener('input', () => resetPreviewPort());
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
modelSelect.addEventListener('change', populateEfforts);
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
  if (!state.models.length) return;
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
    await api(`/api/workspaces/${state.workspace.id}/conversations/${state.conversation.id}`, { method: 'DELETE' });
    state.conversation = null;
    chatPanel.hidden = true;
    conversationPanel.hidden = false;
    await loadWorkspaceData();
  } catch (error) {
    appendMessage('system', error.message);
    document.querySelector('#chat-status').textContent = 'Needs attention';
  }
});
document.querySelector('#close-file').addEventListener('click', () => fileViewer.close());
document.querySelector('#show-diff').addEventListener('click', () => loadFile('diff'));
document.querySelector('#show-file').addEventListener('click', () => loadFile('file'));
messageList.addEventListener('click', openChatPreview);
stopTurn.addEventListener('click', async () => {
  if (!state.busy || !state.workspace || !state.session) return;
  stopTurn.disabled = true;
  document.querySelector('#chat-status').textContent = 'Stopping Codex…';
  try {
    const { session } = await api(`/api/workspaces/${state.workspace.id}/sessions/${state.session.id}/stop`, { method: 'POST' });
    state.session = session; sessionStatus();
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
  if (!state.workspace || !state.session || finishedStates.has(state.session.state) || state.session.state === 'UNCERTAIN') return;
  const id = state.session.id, workspaceId = state.workspace.id;
  const reopening = openSession({ id }), view = state.view;
  void reopening.catch(() => { if (view === state.view && workspaceId === state.workspace?.id) document.querySelector('#chat-status').textContent = 'Session connection needs attention'; });
});
prompt.addEventListener('input', resizePrompt);
uploadInput.addEventListener('change', () => {
  const [file] = uploadInput.files;
  if (!file) return;
  state.attachment = file;
  renderAttachment();
});
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/service-worker.js');
// Connect Codex: owner-scoped device-code sign-in (RLY-029). The controller runs the
// official Codex device login; this card only shows its state, link and code.
const codexCard = document.querySelector('#codex-card');
let codexTimer = null;
function renderCodex(login) {
  const status = login?.status || 'unknown';
  const labels = { signed_in: 'Signed in', signed_out: 'Not signed in', pending: 'Waiting for approval', cancelled: 'Cancelled', error: 'Needs attention', unknown: 'Checking…' };
  const messages = {
    signed_in: 'AI coding is available in your workspaces.',
    signed_out: 'Connect your Codex account to run AI tasks. You can still browse and review files without it.',
    cancelled: 'Sign-in was cancelled. Connect again when ready.',
  };
  codexCard.hidden = false;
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
    const selected = JSON.parse(localStorage.getItem('relay-session-selection') || 'null') || (state.pendingStart ? { workspaceId: state.pendingStart.workspaceId } : null);
    if (!selected) return;
    const { workspaces } = await api('/api/workspaces');
    const workspace = workspaces.find((item) => item.id === selected.workspaceId);
    if (workspace) {
      // Restore the selected session independently of the conversation list.
      // A slow list request must not hold the transcript and live feed back.
      void openWorkspace(workspace);
      if (state.pendingStart?.workspaceId === workspace.id) {
        const { sessions } = await api(`/api/workspaces/${workspace.id}/sessions`);
        const accepted = sessions.find((session) => session.requestKey === state.pendingStart.idempotencyKey);
        if (accepted) { state.pendingStart = null; localStorage.removeItem('relay-pending-start'); await openSession(accepted); return; }
        conversationList.prepend(element('p', 'status', 'A start response was lost. Retry with the original prompt and settings; Relay will reuse the request key.'));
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
