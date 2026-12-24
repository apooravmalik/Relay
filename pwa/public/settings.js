// Settings screen: keeps providers, PWA connectivity, access, handoff and recovery state
// in separate groups and builds a share-safe diagnostics block (no paths, names, keys or tokens).
import { ago, cacheSummary, clock, net, probe, serviceWorkerInfo } from './shell.js';
import { button, copyText, element as el, facts, group, icon, providerMark, row, srOnly, stateLabel } from './ui.js';

function card(title, ...content) {
  const section = group(title, ...content);
  section.classList.add('setting-card');
  return section;
}
function rows(...content) { const node = el('div', 'rows'); node.append(...content); return node; }

// Interprets one GET /api/providers entry (docs/sprint/PROVIDER_API.md). `usable` means Relay should
// let the owner start a run with it; the controller still re-checks and refuses on its own.
export function providerStatus(provider) {
  if (!provider) return { usable: false, tone: 'idle', text: 'Unknown', note: '' };
  if (provider.installed === false) return { usable: false, tone: 'idle', text: 'Not installed', note: `${provider.label || provider.id} is not installed on the VM.` };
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

// What the provider reports it can do. Unsupported things are named, so nothing looks merely missing.
function capabilityFacts(provider) {
  const c = provider.capabilities || {}, models = providerModels(provider), efforts = effortIds(c.efforts);
  const details = el('details', 'capabilities'), summary = el('summary', 'row');
  summary.append(icon('info'), el('span', 'row__body', 'Capabilities'), icon('expand'));
  const list = facts([
    ['Models', models.length ? models.map((model) => model.name).join(', ') : 'No model list'],
    ['Effort', efforts.length ? efforts.join(', ') : models.some((model) => model.efforts.length) ? 'Set per model' : 'No effort levels'],
    ['Resume', c.resume ? 'Yes' : 'No'],
    ['Stop', c.interrupt === false ? 'No' : 'Yes'],
    ['Approvals', c.approvals === 'supported' ? 'Supported' : c.approvals === 'blocked' ? 'Blocked, not asked' : 'None', c.approvalsDetail || ''],
    ...(c.history ? [['History', c.history === 'relay' ? 'Relay’s own record' : 'Kept by the provider']] : []),
  ]);
  list.classList.remove('rows');
  details.append(summary, list);
  return details;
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
  lines.push(context.workspacesKnown ? `Workspaces: ${context.workspaces.length} (${context.workspaces.filter((w) => w.status === 'ready').length} ready)` : 'Workspaces: unknown (list not read)');
  lines.push(`Active tasks: ${extra.active}, needing recovery: ${extra.recovery}`);
  return lines.join('\n');
}

export function createSettings({ root, api, getContext, openTask, openConnection, openProviderSetup, recheck, signOut }) {
  let token = 0;
  function providerBlock(provider) {
    const view = providerStatus(provider), name = provider.label || provider.id, installed = provider.installed !== false;
    const detail = [installed && provider.version ? `v${provider.version}` : '', view.note || (view.tone === 'ok' ? 'Signed in' : '')].filter(Boolean).join(' · ');
    const block = rows(row({ lead: providerMark(provider.id), title: name, detail, trail: stateLabel(view.text, view.tone, installed ? undefined : 'install') }));
    block.dataset.provider = provider.id;
    if (installed) block.append(capabilityFacts(provider));
    if (provider.id === 'codex' && installed) block.append(row({ lead: icon('key'), title: 'Manage Codex sign-in', onClick: () => openConnection('codex-card') }));
    else if (view.tone !== 'ok') {
      const setup = row({ title: !installed ? 'Set up' : provider.compatible === false ? 'How to update' : provider.auth?.state === 'signed_out' ? 'Sign in' : 'Details', className: 'tone-accent', onClick: () => openProviderSetup(provider.id) });
      setup.querySelector('.row__body').append(srOnly(`for ${name}`));
      block.append(setup);
    }
    return block;
  }
  async function render() {
    const mine = ++token;
    if (!root.childElementCount) root.replaceChildren(el('p', 'loading', 'Checking…'));
    const [health, cache, tasks] = await Promise.all([probe(), cacheSummary(), activeTasks(getContext().workspaces)]);
    if (mine !== token) return;
    const context = getContext(), sw = serviceWorkerInfo(), cards = [];

    const check = button('button', icon('refresh'), 'Check providers again');
    check.id = 'settings-refresh';
    check.addEventListener('click', async () => { check.disabled = true; await recheck(); await render(); document.querySelector('#settings-refresh')?.focus({ preventScroll: true }); });
    if (context.providers) cards.push(card('Providers', ...context.providers.map(providerBlock), check));
    else {
      const login = context.codexLogin?.status;
      const block = rows(row({ lead: providerMark('codex'), title: 'Codex', trail: stateLabel(login === 'signed_in' ? 'Signed in' : login === 'signed_out' ? 'Not signed in' : login || 'Unknown', login === 'signed_in' ? 'ok' : login === 'signed_out' ? 'warn' : 'idle') }),
        row({ lead: icon('key'), title: 'Manage Codex sign-in', onClick: () => openConnection('codex-card') }));
      cards.push(card('Providers', block, el('p', 'note', 'This controller offers Codex only. Other agents appear here when the controller supports them.'), check));
    }

    const reachable = net.online && health.reachable;
    cards.push(card('Connection', rows(row({ lead: icon('secure'), title: 'Private connection', detail: reachable && net.latencyMs !== null ? `Controller answered in ${net.latencyMs} ms` : '', trail: stateLabel(reachable ? 'Online' : net.online ? 'No controller' : 'Offline', reachable ? 'ok' : 'warn'), onClick: () => openConnection() })), facts([
      ['Last sync', net.syncedAt ? `${clock(net.syncedAt)} (${ago(net.syncedAt)})` : 'Not synced'],
      ['App', context.displayMode === 'browser' ? 'Running in a browser tab' : 'Installed (standalone)'],
      ['Service worker', !sw.supported ? 'Unsupported' : sw.registered ? `${sw.waiting ? 'Update waiting' : 'Active'}${sw.controlled ? '' : ' · not controlling yet'}` : 'Not registered'],
      ['Offline shell', cache.supported ? `${cache.entries} static files cached` : 'Unsupported', 'Only the app itself. Workspace data, chats and keys are never cached.'],
      ['UI version', context.assetVersion],
    ])));

    const owner = health.body?.owner, keyed = owner === 'access-key-test';
    const access = card('Access', facts([['Signed in as', owner ? (keyed ? 'Test access key' : owner) : health.reachable ? 'Private network owner' : 'Unknown'], ['Boundary', keyed ? 'Cookie, expires after 2 h' : 'Private Tailnet identity']]));
    if (keyed) access.append(rows(row({ lead: icon('signout'), title: 'Sign out', onClick: signOut })));
    cards.push(access);

    const handoffs = context.workspaces.map((w) => [w.name, w.status !== 'ready' ? 'Unavailable' : !w.gitAvailable ? 'No Git repository' : `${w.handoffReady ? 'Handoff done' : 'No handoff yet'} · ${w.changedFileCount} changed`]);
    const source = handoffs.length ? 'From the last workspace sync.' : context.workspacesKnown ? 'No workspaces yet.' : 'The workspace list could not be read.';
    cards.push(card('Handoffs', ...(handoffs.length ? [facts(handoffs)] : []), el('p', 'note', `${source} Handoffs run from your own machine with the Relay CLI.`)));

    const open = [...tasks.recovery, ...tasks.running];
    cards.push(card('Running and recovery', rows(...(open.length ? open.map((item) => row({ lead: providerMark(item.session.provider || 'codex'), title: `${item.session.state === 'UNCERTAIN' ? 'Recover' : 'Return to'} task in ${item.workspace.name}`, detail: `Started ${ago(item.session.createdAt)}`, onClick: () => openTask(item.workspace, item.session) })) : [row({ lead: icon('status'), title: 'No running tasks', detail: 'Nothing is waiting for recovery', trail: stateLabel('Clear', 'ok') })]))));

    const text = diagnosticsText(context, { cache, active: tasks.running.length, recovery: tasks.recovery.length });
    const pre = el('pre', 'diag', text); pre.id = 'diag-text'; pre.tabIndex = 0;
    const copy = button('button', 'Copy diagnostics');
    copy.addEventListener('click', () => copyText(copy, 'Copy diagnostics', text, 'Select the text to copy'));
    cards.push(card('Diagnostics', pre, copy));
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
