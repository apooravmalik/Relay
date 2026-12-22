// Settings screen: keeps PWA connectivity, agent execution, auth, transfer and recovery state
// in separate cards and builds a share-safe diagnostics block (no paths, names, keys or tokens).
import { ago, cacheSummary, clock, net, probe, serviceWorkerInfo } from './shell.js';

function el(name, className, text) {
  const node = document.createElement(name);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
function row(label, value, tone) {
  const wrapper = el('div');
  const dd = el('dd', '', value);
  if (tone) dd.dataset.tone = tone;
  wrapper.append(el('dt', '', label), dd);
  return wrapper;
}
function chip(text, tone) { const node = el('span', 'status-chip', text); node.dataset.tone = tone; return node; }
function card(title, badge) {
  const section = el('section', 'setting-card');
  const heading = el('h2', '', title);
  if (badge) heading.append(badge);
  section.append(heading);
  return section;
}
function list(rows) { const dl = el('dl', 'kv'); dl.append(...rows); return dl; }

// Interprets one GET /api/providers entry (docs/sprint/PROVIDER_API.md). `usable` means Relay should
// let the owner start a run with it; the controller still re-checks and refuses on its own.
export function providerStatus(provider) {
  if (!provider) return { usable: false, tone: 'idle', text: 'Unknown', note: '' };
  if (provider.installed === false) return { usable: false, tone: 'bad', text: 'Not installed', note: `${provider.label || provider.id} is not installed on the VM.` };
  if (provider.compatible === false) return { usable: false, tone: 'warn', text: 'Update needed', note: provider.auth?.detail || `${provider.label || provider.id} on the VM is too old for Relay.` };
  switch (provider.auth?.state) {
    case 'signed_in': return { usable: true, tone: 'ok', text: 'Ready', note: '' };
    case 'signed_out': return { usable: false, tone: 'warn', text: 'Sign-in needed', note: `${provider.label || provider.id} needs to be signed in on the VM.` };
    case 'no_entitlement': return { usable: false, tone: 'warn', text: 'No active plan', note: provider.auth?.detail || 'The account has no active plan or its billing is on hold.' };
    case 'error': return { usable: true, tone: 'warn', text: 'Status unchecked', note: provider.auth?.detail || 'Sign-in status could not be checked.' };
    default: return { usable: true, tone: 'idle', text: 'Sign-in unverified', note: provider.auth?.detail || '' };
  }
}
export const providerUsable = (provider) => providerStatus(provider).usable;

const effortIds = (value) => (Array.isArray(value) ? value.map((item) => (typeof item === 'string' ? item : item?.id)).filter(Boolean) : []);
export function providerModels(provider) {
  const rawModels = Array.isArray(provider?.capabilities?.models) ? provider.capabilities.models : [];
  return rawModels.filter((model) => model?.id).map((model) => ({ id: model.id, name: model.label || model.name || model.id, efforts: effortIds(model.efforts), defaultEffort: model.defaultEffort || null }));
}

function capabilityChips(provider) {
  const c = provider.capabilities || {};
  const models = providerModels(provider);
  const chips = [];
  chips.push(chip(models.length ? `${models.length} model${models.length === 1 ? '' : 's'}` : 'No model list', models.length ? 'ok' : 'idle'));
  const efforts = effortIds(c.efforts);
  chips.push(chip(efforts.length ? `Effort: ${efforts.join(', ')}` : 'No effort levels', efforts.length ? 'ok' : 'idle'));
  chips.push(chip(c.resume ? 'Resume' : 'No resume', c.resume ? 'ok' : 'idle'));
  chips.push(chip(c.interrupt === false ? 'No stop' : 'Stop', c.interrupt === false ? 'warn' : 'ok'));
  chips.push(chip(c.approvals === 'supported' ? 'Approvals supported' : c.approvals === 'blocked' ? 'Approvals blocked' : 'No approvals', c.approvals === 'blocked' ? 'warn' : c.approvals === 'supported' ? 'ok' : 'idle'));
  if (c.history) chips.push(chip(c.history === 'relay' ? 'History: Relay record' : 'History: native', 'idle'));
  return chips;
}

export function diagnosticsText(context, extra) {
  const sw = serviceWorkerInfo();
  const lines = [
    'Relay diagnostics (share-safe: no paths, names, keys or tokens)',
    `Generated: ${new Date().toISOString()}`,
    `UI version: ${context.assetVersion}`,
    `Display mode: ${context.displayMode}`,
    `Network: ${net.online ? 'online' : 'offline'}`,
    `Controller: ${net.controller}${net.latencyMs !== null ? ` (${net.latencyMs} ms)` : ''}`,
    `Last list sync: ${net.syncedAt ? new Date(net.syncedAt).toISOString() : 'never'}`,
    `Service worker: ${sw.supported ? `${sw.registered ? 'registered' : 'not registered'}, ${sw.state}, controlled=${sw.controlled}, update waiting=${sw.waiting}` : 'unsupported'}`,
    `Shell cache entries: ${extra.cache.entries}`,
    `Provider API: ${context.providers ? 'present' : 'absent (Codex only)'}`,
  ];
  for (const provider of context.providers || [{ id: 'codex', installed: true, auth: { state: context.codexLogin?.status || 'unknown' }, version: undefined }]) {
    lines.push(`Agent ${provider.id}: installed=${provider.installed}${provider.version ? ` v${provider.version}` : ''}, auth=${provider.auth?.state ?? 'unknown'}`);
  }
  lines.push(`Workspaces: ${context.workspaces.length} (${context.workspaces.filter((w) => w.status === 'ready').length} ready)`);
  lines.push(`Active tasks: ${extra.active}, needing recovery: ${extra.recovery}`);
  return lines.join('\n');
}

export function createSettings({ root, api, getContext, openTask, goHome, signOut }) {
  let token = 0;
  async function render() {
    const mine = ++token;
    const context = getContext();
    root.replaceChildren(el('p', 'loading', 'Checking…'));
    const [health, cache, tasks] = await Promise.all([probe(), cacheSummary(), activeTasks(context.workspaces)]);
    if (mine !== token) return;
    const sw = serviceWorkerInfo();
    const cards = [];

    const connectivity = card('Connectivity', chip(net.online && health.reachable ? 'Reachable' : net.online ? 'No controller' : 'Offline', net.online && health.reachable ? 'ok' : 'warn'));
    connectivity.append(list([
      row('Network', net.online ? 'Online' : 'Offline'),
      row('Controller', health.reachable ? `Reachable${net.latencyMs !== null ? ` · ${net.latencyMs} ms` : ''}` : 'Unreachable'),
      row('Last workspace sync', net.syncedAt ? `${clock(net.syncedAt)} (${ago(net.syncedAt)})` : 'Not synced'),
      row('Installed app', context.displayMode === 'browser' ? 'Running in a browser tab' : 'Installed (standalone)'),
      row('Service worker', !sw.supported ? 'Unsupported' : sw.registered ? `${sw.waiting ? 'Update waiting' : 'Active'}${sw.controlled ? '' : ' · not controlling yet'}` : 'Not registered'),
      row('Offline shell', cache.supported ? `${cache.entries} static files cached` : 'Unsupported'),
      row('UI version', context.assetVersion),
    ]));
    connectivity.append(el('p', 'card-note', 'The offline shell holds only the app itself. Workspace data, chats and keys are never cached.'));
    cards.push(connectivity);

    const providers = context.providers;
    const agents = card('Agent execution');
    if (providers) {
      for (const provider of providers) {
        const view = providerStatus(provider);
        const block = el('div', 'provider-card');
        block.dataset.provider = provider.id;
        const header = el('header');
        header.append(el('strong', '', provider.label || provider.id), chip(view.text, view.tone));
        block.append(header);
        block.append(list([
          row('Install', provider.installed === false ? 'Not installed on the VM' : `Installed${provider.version ? ` · v${provider.version}` : ''}`),
          row('Sign-in', provider.auth?.state ?? 'unknown'),
        ]));
        if (view.note) block.append(el('p', 'card-note', view.note));
        if (provider.installed !== false) { const chips = el('div', 'chips'); chips.append(...capabilityChips(provider)); block.append(chips); }
        if (provider.capabilities?.approvalsDetail && provider.installed !== false) block.append(el('p', 'card-note', provider.capabilities.approvalsDetail));
        const actions = el('div', 'card-actions');
        if (provider.id === 'codex' && provider.installed !== false) {
          const manage = el('button', 'secondary-action', 'Manage Codex sign-in'); manage.type = 'button'; manage.addEventListener('click', () => goHome('codex-card')); actions.append(manage);
        } else if (provider.installed !== false && provider.capabilities?.login === 'terminal_instructions' && provider.auth?.state !== 'signed_in') {
          block.append(el('p', 'card-note', provider.login?.instructions || 'Sign in from a terminal on the VM. Relay cannot do this for you.'));
          if (provider.login?.command) {
            const command = el('code', 'login-command', provider.login.command);
            const copy = el('button', 'secondary-action', 'Copy command'); copy.type = 'button';
            copy.addEventListener('click', async () => { try { await navigator.clipboard.writeText(provider.login.command); copy.textContent = 'Copied'; } catch { copy.textContent = 'Select the command'; } setTimeout(() => { copy.textContent = 'Copy command'; }, 2000); });
            block.append(command); actions.append(copy);
          }
        }
        if (actions.childElementCount) block.append(actions);
        agents.append(block);
      }
    } else {
      const login = context.codexLogin?.status;
      agents.append(list([row('Agent', 'Codex'), row('Sign-in', login === 'signed_in' ? 'Signed in' : login === 'signed_out' ? 'Not signed in' : login ? login : 'Unknown')]));
      agents.append(el('p', 'card-note', 'This controller offers Codex only. Other agents appear here when the controller supports them.'));
      const manage = el('button', 'secondary-action', 'Manage Codex sign-in'); manage.type = 'button'; manage.addEventListener('click', () => goHome('codex-card'));
      const actions = el('div', 'card-actions'); actions.append(manage); agents.append(actions);
    }
    cards.push(agents);

    const auth = card('Access');
    const owner = health.body?.owner;
    auth.append(list([row('Signed in as', owner ? (owner === 'access-key-test' ? 'Test access key' : owner) : (health.reachable ? 'Private network owner' : 'Unknown')), row('Boundary', owner === 'access-key-test' ? 'Cookie, expires after 2 h' : 'Private Tailnet identity')]));
    if (owner === 'access-key-test') {
      const out = el('button', 'secondary-action', 'Sign out'); out.type = 'button'; out.addEventListener('click', signOut);
      const actions = el('div', 'card-actions'); actions.append(out); auth.append(actions);
    }
    cards.push(auth);

    const transfer = card('Transfer');
    if (!context.workspaces.length) transfer.append(el('p', 'card-note', 'No workspaces yet.'));
    else transfer.append(list(context.workspaces.map((w) => row(w.name, w.status !== 'ready' ? 'Unavailable' : !w.gitAvailable ? 'No Git repository' : `${w.handoffReady ? 'Handoff done' : 'No handoff yet'} · ${w.changedFileCount} changed`, w.status !== 'ready' ? 'warn' : undefined))));
    transfer.append(el('p', 'card-note', 'From the last workspace sync. Transfers run from your own machine with the Relay CLI.'));
    cards.push(transfer);

    const recovery = card('Recovery', chip(tasks.recovery.length ? `${tasks.recovery.length} need attention` : tasks.running.length ? `${tasks.running.length} running` : 'Clear', tasks.recovery.length ? 'warn' : tasks.running.length ? 'run' : 'ok'));
    if (!tasks.running.length && !tasks.recovery.length) recovery.append(el('p', 'card-note', 'No running tasks and nothing waiting for recovery.'));
    for (const item of [...tasks.recovery, ...tasks.running]) {
      const open = el('button', 'secondary-action', `${item.session.state === 'UNCERTAIN' ? 'Recover' : 'Return to'} task in ${item.workspace.name}`);
      open.type = 'button'; open.addEventListener('click', () => openTask(item.workspace, item.session));
      const actions = el('div', 'card-actions'); actions.append(open); recovery.append(actions);
    }
    cards.push(recovery);

    const diagnostics = card('Diagnostics');
    const text = diagnosticsText(context, { cache, active: tasks.running.length, recovery: tasks.recovery.length });
    const pre = el('pre', 'diag', text); pre.id = 'diag-text'; pre.tabIndex = 0;
    const copy = el('button', 'secondary-action', 'Copy diagnostics'); copy.type = 'button';
    copy.addEventListener('click', async () => { try { await navigator.clipboard.writeText(text); copy.textContent = 'Copied'; } catch { copy.textContent = 'Select the text to copy'; } setTimeout(() => { copy.textContent = 'Copy diagnostics'; }, 2000); });
    const actions = el('div', 'card-actions'); actions.append(copy);
    diagnostics.append(pre, actions);
    cards.push(diagnostics);
    root.replaceChildren(...cards);
  }
  async function activeTasks(workspaces) {
    const running = [], recovery = [];
    await Promise.all(workspaces.filter((w) => w.status === 'ready').slice(0, 8).map(async (workspace) => {
      try {
        const { sessions } = await api(`/api/workspaces/${workspace.id}/sessions`);
        for (const session of sessions) {
          if (session.state === 'UNCERTAIN') recovery.push({ workspace, session });
          else if (!['COMPLETED', 'FAILED', 'INTERRUPTED'].includes(session.state)) running.push({ workspace, session });
        }
      } catch { /* the controller card already reports reachability */ }
    }));
    return { running, recovery };
  }
  return { render };
}
