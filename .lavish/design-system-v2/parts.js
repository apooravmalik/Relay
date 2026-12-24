/*
 * Relay Design System v2: shared markup.
 *
 * <div data-part="composer" data-placeholder="Message Claude"></div> is replaced by the matching
 * function below when app.js starts; data-* attributes arrive as the `o` argument.
 * Anything used on more than one screen lives here once. All data is illustrative.
 */
(function () {
  'use strict';

  const icon = (name, cls) => `<r-icon name="${name}"${cls ? ` class="${cls}"` : ''}></r-icon>`;
  const brand = (name) => `<r-brand name="${name}"></r-brand>`;
  const sr = (text) => `<span class="sr-only">${text}</span>`;
  const PROVIDER = { claude: 'Claude Code', codex: 'Codex' };

  /* Run state of a chat. Each state has its own shape and an accessible name. */
  const RUN = {
    running: `<span class="dot dot--running"></span>${sr('Running')}`,
    waiting: `${icon('question', 'tone-warning')}${sr('Waiting for your answer')}`,
    failed: `${icon('failed', 'tone-danger')}${sr('Failed')}`,
    uncertain: `${icon('uncertain', 'tone-warning')}${sr('State uncertain')}`,
    saved: '',
  };

  const WORKSPACES = [
    { name: 'Relay', icon: 'code', branch: 'fix/worker-lease', meta: '2 agents', time: '12m', tags: 'active recent' },
    { name: 'Storefront', icon: 'layers', branch: 'feat/checkout-summary', meta: '3 changes', time: '1h', tags: 'active recent' },
    { name: 'Field Notes', icon: 'notes', branch: 'main', time: '2h', tags: 'recent' },
    { name: 'Design Kit', icon: 'sparkle', branch: 'main', time: 'Yesterday', tags: 'recent' },
    { name: 'API playground', icon: 'terminal', branch: 'feat/auth', time: 'Yesterday', tags: 'recent' },
    { name: 'Docs Site', icon: 'docs', branch: 'main', time: '2d', tags: '' },
    { name: 'Sandbox', icon: 'lab', branch: 'main', time: '2d', tags: '' },
    { name: 'Test Harness', icon: 'bot', branch: 'main', time: '3d', tags: '' },
    { name: 'Notes Importer', icon: 'package', branch: 'chore/batch-import-large-archives', time: '5d', tags: '', paused: true },
    { name: 'Billing Demo', icon: 'layers', branch: 'main', time: '1w', tags: '', paused: true },
  ];

  const CHATS = [
    { title: 'Fix worker lease', provider: 'claude', preview: '2 agents working', time: '11:24', run: 'running' },
    { title: 'Fix recurring Codex sessions', provider: 'codex', preview: 'Recovery and reconnect checks', time: '10:58', run: 'saved' },
    { title: 'Preview link not generating', provider: 'codex', preview: 'Checking proxy routes', time: '10:37', run: 'waiting' },
    { title: 'Improve workspace handoff', provider: 'claude', preview: 'Prepare safe sync plan', time: '09:52', run: 'saved' },
    { title: 'Chat recovery after restart', provider: 'codex', preview: 'Reconnect tests completed', time: '09:16', run: 'saved' },
    { title: 'PWA reliability audit', provider: 'claude', preview: 'Reviewed session storage', time: '08:49', run: 'saved' },
    { title: 'Repository review', provider: 'codex', preview: 'Reading package structure', time: '08:21', run: 'running' },
    { title: 'Mobile UX improvements', provider: 'claude', preview: 'Compact layout proposal', time: '07:58', run: 'saved' },
    { title: 'Refresh dependency lockfile', provider: 'codex', preview: 'Install step failed', time: 'Tue', run: 'failed' },
    { title: 'Claude setup', provider: 'claude', preview: 'CLI detected and signed in', time: 'Tue', run: 'saved' },
  ];

  const chatHref = (c) => (c.run === 'waiting' ? '06-question.html' : '03-main-chat.html');

  const workspaceRow = (w) => `
    <li data-tags="${w.tags}">
      <a class="workspace" href="02-conversations.html">
        <span class="tile">${icon(w.icon)}</span>
        <span class="workspace__body">
          <span class="workspace__line">
            <span class="dot${w.paused ? ' dot--paused' : ''}"></span>
            <span class="workspace__name truncate">${w.name}</span>${sr(w.paused ? ', paused,' : ', ready,')}
            <span class="workspace__meta">${w.meta ? `<span>${w.meta}</span>` : ''}<time>${w.time}</time></span>
          </span>
          <span class="workspace__line workspace__branch">${icon('git')}${sr('Branch')}<span class="truncate">${w.branch}</span></span>
        </span>
        ${icon('forward')}
      </a>
    </li>`;

  const chatRow = (c) => `
    <li data-tags="${c.run === 'running' ? 'running' : 'saved'}">
      <a class="chat" href="${chatHref(c)}">
        ${brand(c.provider)}${sr(PROVIDER[c.provider])}
        <span class="chat__body">
          <span class="chat__line"><span class="chat__title truncate">${c.title}</span>${RUN[c.run]}<time>${c.time}</time></span>
          <span class="chat__preview truncate">${c.preview}</span>
        </span>
      </a>
    </li>`;

  const switchWorkspace = (w, current) => `
    <a class="switch-ws" href="02-conversations.html"${current ? ' aria-current="true"' : ''}>
      ${icon(w.icon)}
      <span class="row__body"><span class="truncate">${w.name}</span><small class="truncate">${sr('Branch ')}${w.branch}</small></span>
      <time>${w.time}</time>
    </a>`;

  const switchChat = (c, current, flat) => `
    <a class="switch-chat${flat ? ' switch-chat--flat' : ''}" href="${chatHref(c)}"${current ? ' aria-current="page"' : ''}>
      ${brand(c.provider)}${sr(PROVIDER[c.provider])}
      <span class="row__body"><span class="truncate">${c.title}</span></span>
      ${RUN[c.run]}<time>${c.time}</time>
    </a>`;

  const health = () => `
    <button class="health" type="button" data-opens="connection" aria-haspopup="dialog" aria-label="Connection details. Private connection secure, Codex ready, Claude Code ready, 8 workspaces ready">
      <span class="health__item tone-accent">${icon('secure')}</span>
      <span class="health__item">${brand('codex')}<span class="dot"></span></span>
      <span class="health__item">${brand('claude')}<span class="dot"></span></span>
      <span class="health__item">${icon('machine')}<span class="num">8 ready</span></span>
      ${icon('forward')}
    </button>`;

  const sheet = (id, title, body, extra) => {
    const x = Object.assign({ icon: '', cls: '', foot: '' }, extra);
    return `
    <dialog class="sheet ${x.cls}" id="${id}" aria-labelledby="${id}-title">
      <div class="sheet__head">${x.icon ? icon(x.icon) : ''}<h2 id="${id}-title" tabindex="-1">${title}</h2>
        <button class="icon-button" type="button" data-close aria-label="Close ${title.toLowerCase()}">${icon('close')}</button></div>
      <div class="sheet__body">${body}</div>${x.foot ? `<div class="sheet__foot">${x.foot}</div>` : ''}
    </dialog>`;
  };

  /* ---------- Provider states ---------- */
  const STATES = {
    'ready': { icon: 'done', tone: 'success', label: 'Ready', note: 'Signed in' },
    'signed-out': { icon: 'key', tone: 'warning', label: 'Signed out', note: 'Sign-in needed', action: 'Sign in' },
    'not-installed': { icon: 'install', tone: 'muted', label: 'Not installed', note: 'CLI not found', action: 'Set up' },
    'incompatible': { icon: 'update', tone: 'warning', label: 'Update needed', note: 'Version too old', action: 'How to update' },
    'error': { icon: 'failed', tone: 'danger', label: 'Check failed', note: 'Couldn’t read status', action: 'Check again' },
  };
  const stateLabel = (s) => `<span class="state tone-${STATES[s].tone}">${icon(STATES[s].icon)}${STATES[s].label}</span>`;

  /* Ready providers are selectable. Every other state offers its own next step instead of an inert option. */
  const providerOption = (o) => {
    const s = STATES[o.state];
    if (o.state === 'ready') {
      return `<label class="option"><input type="radio" name="${o.group || 'provider'}" value="${o.provider}"${o.checked !== undefined ? ' checked' : ''}>
        ${brand(o.provider)}<span class="option__body">${PROVIDER[o.provider]}<small>${s.note}</small></span>${stateLabel('ready')}</label>`;
    }
    return `<div class="rows" data-provider-state="${o.state}"><div class="row">${brand(o.provider)}
        <span class="row__body">${PROVIDER[o.provider]}<small>${s.note}</small></span>${stateLabel(o.state)}</div>
      <button class="row tone-accent" type="button" ${o.state === 'error' ? 'data-recheck' : `data-opens="setup-${o.state}" aria-haspopup="dialog"`}>
        <span class="row__body">${s.action}${sr(` for ${PROVIDER[o.provider]}`)}</span>${o.state === 'error' ? icon('refresh') : icon('forward')}</button></div>`;
  };

  /* Settings block for a provider that is ready; other states reuse providerOption. */
  const providerSettings = (o) => (o.state === 'ready' ? `<div class="rows">
      <div class="row">${brand(o.provider)}<span class="row__body">${PROVIDER[o.provider]}<small>${STATES.ready.note}</small></span>${stateLabel('ready')}</div>
      <a class="row" href="14-usage.html">${icon('usage')}<span class="row__body">Usage${sr(` for ${PROVIDER[o.provider]}`)}</span>${icon('forward')}</a>
      <button class="row" type="button" data-opens="signout" data-provider-name="${PROVIDER[o.provider]}" aria-haspopup="dialog">${icon('signout')}<span class="row__body">Sign out${sr(` of ${PROVIDER[o.provider]}`)}</span></button>
    </div>` : providerOption(o));

  const steps = (items) => `<ol class="rows">${items.map((t, i) => `<li class="row"><span class="file-state tone-muted" aria-hidden="true">${i + 1}</span><span class="row__body" style="font-weight:400">${t}</span></li>`).join('')}</ol>`;
  const setupSheets = () => [
    sheet('setup-signed-out', 'Sign in to Codex', `<div class="stack">
      <p class="lead">The Codex CLI runs its own sign-in on your workspace. Relay never sees or stores your password, tokens or codes.</p>
      ${steps(['Start sign-in. Relay launches the CLI on the workspace.', 'Finish in the provider’s own sign-in page.', 'Relay checks the CLI again and closes this when it reports signed in.'])}
      <p class="state tone-muted" data-signin-status role="status">${icon('info')}Not started</p></div>`,
      { icon: 'key', foot: `<div class="button-row"><button class="button" type="button" data-close>Cancel</button><button class="button button--primary" type="button" data-signin>Start sign-in</button></div>` }),
    sheet('setup-not-installed', 'Set up Codex', `<div class="stack">
      <p class="lead">Relay looks for the CLI on the PATH of the Relay service, which can differ from your shell. It does not install anything for you.</p>
      ${steps(['Install the CLI on the workspace, following the provider’s instructions.', 'Make sure the Relay service user can run it.', 'Come back and check again.'])}</div>`,
      { icon: 'install', foot: '<button class="button button--primary" style="width:100%" type="button" data-close data-toast="Checked again. CLI still not found">Check again</button>' }),
    sheet('setup-incompatible', 'Update Codex', `<div class="stack">
      <p class="lead">The installed CLI is older than the minimum version Relay has tested. Existing chats stay readable.</p>
      <dl class="facts rows" style="padding:0 12px"><div><dt>Installed</dt><dd>Below minimum</dd></div><div><dt>Needed</dt><dd>Minimum tested version, shown here by Relay</dd></div></dl>
      ${steps(['Update the CLI on the workspace.', 'Check again. Running tasks are not interrupted.'])}</div>`,
      { icon: 'update', foot: '<button class="button button--primary" style="width:100%" type="button" data-close data-toast="Checked again. Still needs an update">Check again</button>' }),
  ].join('');

  /* ---------- Chat ---------- */
  const TOOL_EVENTS = [
    ['done', 'Read', 'src/worker/lease.ts', '11:18'],
    ['done', 'Read', 'src/worker/heartbeat.ts', '11:18'],
    ['done', 'Searched', 'lease_expires_at', '11:18'],
    ['done', 'Listed', 'tests/worker', '11:19'],
    ['failed', 'Ran', 'npm test -- lease', '11:20', 'Exited with code 1. The chat continued.'],
    ['done', 'Read', 'tests/worker/fixtures.ts', '11:21'],
    ['done', 'Edited', 'src/worker/lease.ts', '11:22'],
    ['done', 'Ran', 'npm test -- lease', '11:23'],
  ];
  const event = ([state, verb, target, time, note]) => `
    <li class="event">${icon(state, state === 'failed' ? 'tone-danger' : 'tone-success')}
      <span class="event__body"><span>${verb}${state === 'failed' ? ' <span class="tone-danger">failed</span>' : sr(' completed')}</span><code>${target}</code>${note ? `<small class="tone-muted">${note}</small>` : ''}</span>
      <time>${time}</time></li>`;
  const toolGroup = (label, events, open) => `
    <details class="activity"${open ? ' open' : ''}>
      <summary class="activity__row"><span class="glyph glyph--tool">${icon('terminal')}</span><span class="truncate">${label}</span>${icon('expand')}</summary>
      <div class="events"><ul>${events.map(event).join('')}</ul><p class="note">Relay records summaries, not command output.</p></div>
    </details>`;
  const agentRow = (a) => {
    const TERMINAL = {
      running: null,
      completed: ['done', 'success', 'Completed'],
      failed: ['failed', 'danger', 'Failed'],
      stopped: ['stopped', 'muted', 'Stopped by you'],
      cancelled: ['cancelled', 'muted', 'Cancelled'],
      interrupted: ['interrupted', 'warning', 'Interrupted'],
      uncertain: ['uncertain', 'warning', 'Uncertain'],
    }[a.state];
    return `<li class="agent" data-agent="${a.name}">
      <a class="agent__link" href="05-agent-chat.html">${icon('agent')}
        <span class="agent__body"><span class="truncate">${a.name}</span>
          <span class="agent__meta">${brand(a.provider || 'claude')}${sr(PROVIDER[a.provider || 'claude'])}${TERMINAL ? `<span class="state tone-${TERMINAL[1]}">${icon(TERMINAL[0])}${TERMINAL[2]}</span>` : `<span>Read-only</span>${sr('Running')}`}<span aria-hidden="true">·</span><span class="num">${a.time}</span></span></span>
        ${icon('forward')}</a>
      ${TERMINAL ? '' : `<button class="icon-button icon-button--stop" type="button" data-stop-agent="${a.name}" aria-label="Stop ${a.name}">${icon('stop')}</button>`}
    </li>`;
  };

  const historyTurn = () => `
    <section class="turn" aria-label="Earlier messages">
      <div class="message--user">${sr('You said: ')}<p class="clamp" id="long-prompt">Before changing anything, read how the worker takes and renews a lease, then explain it back to me. I want to know who writes the expiry, what happens when the process pauses for longer than the lease, whether two workers can both believe they own the same job, and which tests cover that today. Keep the notes short, point at the files, and don’t edit code in this step. If something looks wrong, tell me before you fix it.</p>
        <button class="show-more" type="button" aria-expanded="false" aria-controls="long-prompt">Show more</button></div>
      ${toolGroup('Read 5 files', [
        ['done', 'Read', 'src/worker/lease.ts', '11:02'], ['done', 'Read', 'src/worker/heartbeat.ts', '11:02'], ['done', 'Read', 'src/worker/queue.ts', '11:03'],
        ['done', 'Read', 'tests/worker/fixtures.ts', '11:03'], ['done', 'Read', 'docs/worker.md', '11:03']])}
      <div class="prose">${sr('Claude said: ')}
        <p>One process owns a job at a time. It writes <code>lease_expires_at</code> when it claims the job, and a heartbeat pushes that time forward.</p>
        <p>The gap is a long pause. If the process sleeps past the expiry, another worker can claim the job, and the first one still renews when it wakes up. Both then believe they own it.</p>
        <p>The current tests cover claiming and normal renewal. Nothing covers renewal after expiry.</p>
      </div>
      <p class="separator">Context compacted</p>
    </section>`;

  const activityRow = (o) => `<button class="activity activity__row" type="button" data-opens="agents" aria-haspopup="dialog"><span class="glyph">${icon('agents')}</span><span class="truncate" data-agent-summary>${o.label || '2 agents working'}</span>${icon('forward')}</button>`;
  const changesRow = () => `<a class="activity activity__row" href="15-changes.html"><span class="glyph">${icon('changes')}</span><span class="truncate">Changes · 4 files</span><span class="num add">${sr('42 lines added')}<span aria-hidden="true">+42</span></span><span class="num del">${sr('6 lines removed')}<span aria-hidden="true">−6</span></span>${icon('forward')}</a>`;

  /* data-marker: "" (activity groups) | question | permission | recovery */
  const currentTurn = (o) => {
    const markers = {
      question: `<button class="activity activity__row" type="button" data-reopen="question" data-marker><span class="glyph tone-warning">${icon('question')}</span><span class="truncate" data-marker-text>Waiting for your answer</span>${icon('forward')}</button>`,
      permission: `<button class="activity activity__row" type="button" data-reopen="permission" data-marker><span class="glyph tone-warning">${icon('permission')}</span><span class="truncate" data-marker-text>Permission requested</span>${icon('forward')}</button>`,
    };
    const groups = toolGroup('8 actions <span class="activity__sep">·</span> <span class="tone-danger">1 failed</span>', TOOL_EVENTS) + activityRow(o.marker === 'recovery' ? { label: '2 agents, status unknown' } : {});
    return `
    <section class="turn turn--current" aria-label="Latest messages">
      <div class="message--user">${sr('You said: ')}Fix the worker lease heartbeat and add a regression test.</div>
      <div class="prose">${sr('Claude said: ')}<p>I found the lease renewal condition. I’m checking failure paths before making the fix.</p></div>
      ${o.marker === 'question' ? markers.question : groups}
      <div class="prose"><p>The heartbeat must check <code>lease_expires_at</code> on the current lease before extending it.</p>
        ${o.marker === 'recovery' ? '' : '<p>I’ll update the worker to verify the lease is still valid, fix the renewal, and add a regression test that covers the expired-lease path.</p>'}</div>
      ${o.marker === 'permission' ? markers.permission : ''}
      ${o.marker ? '' : changesRow()}
      ${o.marker === 'recovery' ? '<p class="separator">Connection lost at 11:31</p><p class="separator" data-reconnected>Reconnected at 11:33</p>' : ''}
      <div data-tail></div>
    </section>`;
  };

  const composer = (o) => `
    <form class="composer" data-composer="${o.key || 'fix-worker-lease'}"${o.simulate !== undefined ? ` data-simulate="${o.simulate}"` : ''}>
      <div data-attachments></div>
      <div class="composer__input">
        <button class="icon-button" type="button" ${o.adds === 'none' ? 'data-toast="Attachments follow what this agent supports"' : 'data-opens="compose" aria-haspopup="dialog"'} aria-label="Add to message">${icon('add')}</button>
        <span class="vr"></span>
        <textarea rows="1" aria-label="${o.placeholder}" placeholder="${o.placeholder}…" enterkeyhint="send">${o.value || ''}</textarea>
        <button class="icon-button icon-button--solid" type="submit" data-send aria-label="Send message">${icon('send')}</button>
        <button class="icon-button icon-button--stop" type="button" data-stop aria-label="Stop this turn">${icon('stop')}</button>
      </div>
      ${o.model ? `<button class="composer__model" type="button" data-opens="compose" aria-haspopup="dialog">${brand(o.provider || 'claude')}<span>${sr('Model and effort: ')}<span data-model-label>${o.model}</span></span>${icon('expand')}</button>` : ''}
    </form>`;

  const CONNECTION = {
    online: `<span class="dot"></span>${sr('Online,')}`,
    degraded: `<span class="tone-warning" data-connection style="display:flex">${icon('alert', 'icon-xs')}</span>${sr('Attention required,')}`,
  };
  const chatHeader = (o) => `
    <header class="topbar">
      <a class="icon-button rail-hides" href="02-conversations.html" aria-label="Back to chats">${icon('back')}</a>
      <h1 class="topbar__heading"><button class="topbar__id" type="button" data-opens="switcher" aria-haspopup="dialog">
        ${brand('claude')}
        <span class="topbar__text"><span class="topbar__title" data-chat-title>Fix worker lease</span>
          <span class="topbar__context">${CONNECTION[o.connection || 'online']}<span class="truncate">Relay · Claude</span></span></span>
        ${sr('. Switch workspace or chat')}
      </button></h1>
      <div class="topbar__actions">
        ${o.attention
          ? `<button class="icon-button tone-warning" type="button" data-reopen="${o.attention}" data-attention aria-label="1 ${o.attention} waiting for you, 2 agents running">${icon(o.attention)}<span class="badge badge--warning" aria-hidden="true">1</span></button>`
          : o.connection ? `<button class="icon-button" type="button" data-opens="agents" aria-haspopup="dialog" aria-label="Background activity, 2 agents unconfirmed">${icon('agents')}</button>`
          : `<button class="icon-button tone-accent" type="button" data-opens="agents" data-agents-button aria-haspopup="dialog" aria-label="Background activity, 2 running">${icon('agents')}<span class="badge" aria-hidden="true">2</span></button>`}
        <button class="icon-button" type="button" data-opens="menu" aria-haspopup="dialog" aria-label="Chat menu">${icon('overflow')}</button>
      </div>
    </header>`;

  const timeline = (o) => `
    <div class="stage">
      <div class="timeline" tabindex="0" role="log" aria-label="Conversation" data-chat="fix-worker-lease"><div class="timeline__inner">
        ${historyTurn()}${currentTurn(o)}
      </div></div>
      <button class="jump" type="button" data-jump>${icon('latest')}Latest</button>
    </div>`;

  /* ---------- Chat overlays ---------- */
  const agentsSheet = (o) => sheet('agents', 'Background activity', `
      <h3 class="group-title group-title--status">${o.connectivity ? `${icon('uncertain', 'tone-warning')}Unconfirmed` : `${icon('spinner', 'tone-accent')}Running`} <span class="num" data-running-count>2</span></h3>
      <ul data-running>${[['Architecture reviewer', '2m'], ['Test reviewer', '1m']].map(([name, time]) => agentRow({ name, time, state: o.connectivity ? 'uncertain' : 'running' })).join('')}</ul>
      <details class="activity finished">
        <summary class="activity__row">${icon('done', 'tone-muted')}<span>Finished <span class="num tone-muted" data-finished-count>2</span></span><span class="tone-danger">1 failed</span>${icon('expand')}</summary>
        <ul data-finished>${agentRow({ name: 'Lease history scan', state: 'completed', time: '3m' })}${agentRow({ name: 'Migration check', state: 'failed', time: '40s' })}</ul>
      </details>`, { icon: 'agents' });

  const item = (ic, label, value, attrs) => {
    const tag = /href=/.test(attrs) ? 'a' : 'button type="button"';
    return `<li><${tag} class="menu__item" ${attrs}>${icon(ic)}<span class="truncate">${label}</span>${value ? `<span class="value">${value}</span>` : ''}</${tag.split(' ')[0]}></li>`;
  };
  const menuSheet = (o) => sheet('menu', 'Chat menu', `
      <h3 class="group-title">Workspace</h3>
      <ul class="menu">
        ${item('files', 'Files', '', 'href="16-files.html"')}
        ${item('changes', 'Changes', '4 files', 'href="15-changes.html"')}
        ${item('preview', 'Preview', '', 'data-close data-toast="Preview would open in a new tab"')}
        ${item('git', 'Git &amp; branch', '', 'href="15-changes.html#branch"')}
        ${item('status', 'Workspace status', o.connectivity ? 'Unconfirmed' : 'Ready', 'href="17-workspace-status.html"')}
      </ul>
      <h3 class="group-title">Session</h3>
      <ul class="menu">
        ${item('agents', 'Background activity', o.connectivity ? 'Unconfirmed' : '2 running', 'data-opens="agents"')}
        ${item('tune', 'Model &amp; effort', '<span data-model-label>Sonnet · High</span>', 'data-opens="compose"')}
        ${item('permission', 'Permission mode', 'Ask first', 'data-opens="permission-mode"')}
        ${item('usage', 'Usage', '', 'href="14-usage.html"')}
        ${item('info', 'Session details', '', 'href="17-workspace-status.html#session"')}
        ${item('rename', 'Rename', '', 'data-opens="rename"')}
        ${item('archive', 'Archive', '', 'data-opens="archive"')}
      </ul>${o.connectivity ? `
      <h3 class="group-title">Connectivity</h3>
      <ul class="menu">${item('refresh', 'Reconnect', '', 'data-close data-recheck-run')}${item('status', 'Diagnostics', '', 'href="12-connection-details.html"')}</ul>` : ''}`, { cls: 'sheet--menu' });

  const radio = (name, value, label, note, checked) => `<label class="option"><input type="radio" name="${name}" value="${value}"${checked ? ' checked' : ''}><span class="option__body">${label}${note ? `<small>${note}</small>` : ''}</span></label>`;
  const effort = (name) => `<fieldset><legend class="group-title">Effort</legend><div class="segments">${['Low', 'Medium', 'High'].map((e) => `<label><input type="radio" name="${name}" value="${e}"${e === 'High' ? ' checked' : ''}>${e}</label>`).join('')}</div></fieldset>`;
  const composeSheet = () => sheet('compose', 'Add to message', `
      <div class="button-row">
        <button class="button" type="button" data-attach="photo">${icon('photo')}Photos</button>
        <button class="button" type="button" data-attach="file">${icon('attach')}Files</button>
      </div>
      <form data-model-form class="stack" style="margin-top:12px">
        <fieldset><legend class="group-title">Model</legend><div class="options">
          ${radio('model', 'Opus', 'Opus', 'Hardest problems, slower')}${radio('model', 'Sonnet', 'Sonnet', 'Everyday coding', true)}${radio('model', 'Haiku', 'Haiku', 'Quick edits')}</div></fieldset>
        ${effort('effort')}
        <p class="note">Applies from your next message. This chat stays with Claude Code.</p>
      </form>`);

  const switcherSheet = () => {
    const chats = CHATS.slice().sort((a, b) => (b.run === 'running' || b.run === 'waiting') - (a.run === 'running' || a.run === 'waiting')).slice(0, 5);
    const more = { Storefront: [{ title: 'Checkout summary copy', provider: 'codex', time: '1h', run: 'saved' }] };
    return sheet('switcher', 'Switch chat', `
      <label class="search">${icon('search')}${sr('Search workspaces and chats')}<input type="search" placeholder="Workspaces and chats" data-search="#switch-list" autocomplete="off"></label>
      <div id="switch-list" style="margin-top:8px">
        ${WORKSPACES.slice(0, 7).map((w, i) => `<div class="switch-group" data-group>
          <div data-item>${switchWorkspace(w)}</div>
          ${(i === 0 ? chats : more[w.name] || []).map((c) => `<div data-item data-parent="${w.name}">${switchChat(c, i === 0 && c.title === 'Fix worker lease')}</div>`).join('')}
        </div>`).join('')}
        <div class="empty" data-empty hidden><strong>No matches</strong>Try a workspace, branch or chat title.</div>
      </div>`, { foot: `<a class="button button--primary" style="width:100%" href="11-new-chat.html">${icon('add')}New chat in Relay</a>` });
  };

  const modal = (id, title, text, action, attrs, danger, field) => `
    <dialog class="modal" id="${id}" aria-labelledby="${id}-title"${text ? ` aria-describedby="${id}-text"` : ''}><form method="dialog">
      <h2 id="${id}-title" tabindex="-1">${title}</h2>${text ? `<p id="${id}-text">${text}</p>` : ''}${field || ''}
      <div class="button-row"><button class="button" type="button" data-close>Cancel</button><button class="button ${danger ? 'button--danger' : 'button--primary'}" type="submit" ${attrs}>${action}</button></div>
    </form></dialog>`;

  const chatOverlays = (o) => agentsSheet(o) + menuSheet(o) + composeSheet() + switcherSheet()
    + sheet('permission-mode', 'Permission mode', `<form class="stack"><fieldset><legend class="sr-only">Permission mode</legend><div class="options">
        ${radio('mode', 'ask', 'Ask first', 'You approve anything outside the workspace', true)}${radio('mode', 'read', 'Read-only', 'The agent can look but not change files')}</div></fieldset>
        <p class="note">Only modes this provider supports are listed. Changes apply from the next message.</p></form>`, { icon: 'permission' })
    + modal('rename', 'Rename chat', '', 'Save', 'data-rename', false, '<label class="field">Chat title<input name="title" value="Fix worker lease" maxlength="80" autocomplete="off" data-focus></label>')
    + modal('archive', 'Archive this chat?', 'It moves out of the list. Nothing is deleted, and running agents keep going.', 'Archive', 'data-go="02-conversations.html"')
    + modal('stop-agent', 'Stop this agent?', 'Only this agent stops. The parent chat and other agents keep running.', 'Stop agent', 'data-confirm-stop', true);

  /* ---------- Connection sheet ---------- */
  const connectionSheet = () => sheet('connection', 'Connection details', `
      <div class="rows"><div class="row">${icon('secure', 'tone-accent')}<span class="row__body">Private connection<small>Signed-in devices only</small></span>
        <span class="state tone-success">${icon('done')}Online</span></div></div>
      <h3 class="group-title">Providers</h3>
      <div class="rows">
        <a class="row" href="13-settings.html">${brand('codex')}<span class="row__body">Codex<small>Signed in</small></span>${stateLabel('ready')}${icon('forward')}</a>
        <a class="row" href="13-settings.html">${brand('claude')}<span class="row__body">Claude Code<small>Signed in</small></span>${stateLabel('ready')}${icon('forward')}</a>
      </div>
      <h3 class="group-title">Workspaces</h3>
      <div class="rows"><div class="row">${icon('machine')}<span class="row__body">8 ready, 2 paused<small>Paused workspaces start when you open them</small></span></div></div>
      <h3 class="group-title">Diagnostics</h3>
      <div class="rows">
        <div class="row">${icon('history')}<span class="row__body">Last sync</span><span class="tone-muted" data-synced>Just now</span></div>
        <button class="row" type="button" data-recheck-connection>${icon('refresh')}<span class="row__body">Check connection again</span></button>
      </div>
      <a class="button" style="width:100%;margin-top:12px" href="13-settings.html">${icon('signout')}Manage sign-in</a>`);

  const addWorkspaceSheet = () => sheet('add-workspace', 'Add workspace', `
      <div class="rows">
        <button class="row" type="button" data-close data-toast="The folder picker would open here">${icon('files')}<span class="row__body">Open a folder<small>Use a project already on the workspace machine</small></span>${icon('forward')}</button>
        <button class="row" type="button" data-close data-toast="A new empty folder would be created">${icon('add')}<span class="row__body">Create a folder<small>Start an empty project</small></span>${icon('forward')}</button>
      </div>`);

  /* ---------- Desktop rail (1024px and up) ---------- */
  const rail = (o) => {
    const group = (title, body, action) => `<h2 class="group-title">${title}${action || ''}</h2>${body}`;
    const active = CHATS.filter((c) => c.run === 'running' || c.run === 'waiting');
    const recent = CHATS.filter((c) => c.run === 'saved' || c.run === 'failed');
    const addChat = `<a class="icon-button" href="11-new-chat.html" aria-label="New chat in Relay">${icon('add')}</a>`;
    let body;
    if (o.view === 'home') {
      body = group('Active chats', active.map((c) => switchChat(c, false, true)).join('')) + '<div style="height:12px"></div>'
        + group('Recent chats', recent.slice(0, 6).map((c) => switchChat(c, false, true)).join(''));
    } else if (o.view === 'chats') {
      body = group('Workspaces', WORKSPACES.map((w, i) => switchWorkspace(w, i === 0)).join(''));
    } else {
      // data-run overrides the open chat's state, e.g. while a decision is waiting
      const open = { ...CHATS[0], run: o.run || CHATS[0].run };
      body = group('Relay', [open, ...CHATS.slice(1, 8)].map((c) => switchChat(c, c === open && o.current !== 'none', true)).join(''), addChat) + '<div style="height:12px"></div>'
        + group('Other workspaces', WORKSPACES.slice(1, 6).map((w) => switchWorkspace(w)).join(''));
    }
    return `<nav class="rail" aria-label="Workspaces and chats">
      <div class="rail__head"><a class="brand" href="01-workspaces.html">${brand('relay')}Relay</a>
        <span class="connection" data-rail-connection><span class="dot"></span>Online</span><a class="icon-button" href="13-settings.html" aria-label="Settings">${icon('settings')}</a></div>
      <div class="rail__body">${body}</div>
      ${o.view === 'home' ? '' : `<div class="rail__foot"><a class="menu__item" href="01-workspaces.html">${icon('workspace')}All workspaces</a></div>`}
    </nav>`;
  };

  /* Header for secondary pages */
  const pageHeader = (o) => `
    <header class="topbar"><a class="icon-button" href="${o.back}" aria-label="${o.backLabel || 'Back'}">${icon('back')}</a>
      <div class="topbar__id"><div class="topbar__text"><h1 class="topbar__title">${o.title}</h1>${o.context ? `<p class="topbar__context"><span class="truncate">${o.context}</span></p>` : ''}</div></div>
      ${o.action ? `<button class="icon-button" type="button" aria-label="${o.actionLabel}" ${o.action}>${icon(o.actionIcon)}</button>` : ''}</header>`;

  const toolbar = (o) => `
    <div class="toolbar" data-toolbar><h1 data-title>${o.title}</h1>
      ${o.addFirst !== undefined ? '' : `<button class="icon-button" type="button" data-search-open aria-expanded="false" aria-label="Search ${o.title.toLowerCase()}">${icon('search')}</button>`}
      ${o.addOpens
        ? `<button class="icon-button icon-button--solid" type="button" data-title data-opens="${o.addOpens}" aria-haspopup="dialog" aria-label="${o.addLabel}">${icon('add')}</button>`
        : `<a class="icon-button icon-button--solid" data-title href="${o.addHref}" aria-label="${o.addLabel}">${icon('add')}</a>`}
      ${o.addFirst !== undefined ? `<button class="icon-button" type="button" data-search-open aria-expanded="false" aria-label="Search ${o.title.toLowerCase()}">${icon('search')}</button>` : ''}
      <label class="search" data-search-field hidden>${icon('search')}${sr(`Search ${o.title.toLowerCase()}`)}<input type="search" placeholder="${o.placeholder}" data-search="${o.list}" autocomplete="off">
        <button class="icon-button" type="button" data-search-close aria-label="Close search">${icon('close')}</button></label></div>`;

  window.RelayParts = {
    rail, health, toolbar, composer, timeline, effort: () => effort('effort'),
    'chat-header': chatHeader, 'chat-overlays': chatOverlays, 'page-header': pageHeader,
    'workspace-list': () => WORKSPACES.map(workspaceRow).join(''),
    'chat-list': () => CHATS.map(chatRow).join(''),
    'connection-sheet': connectionSheet,
    'add-workspace-sheet': addWorkspaceSheet,
    'provider-option': providerOption,
    'provider-settings': providerSettings,
    'provider-state': (o) => stateLabel(o.state),
    'setup-sheets': setupSheets,
    'agents-sheet': agentsSheet,
    'agent-row': agentRow,
    'activity-row': activityRow,
    'changes-row': changesRow,
    'tool-group': (o) => toolGroup(o.label, TOOL_EVENTS.slice(0, +o.count || 8), o.open !== undefined),
    'stop-agent-dialog': () => modal('stop-agent', 'Stop this agent?', 'Only this agent stops. The parent chat and other agents keep running.', 'Stop agent', 'data-confirm-stop', true),
  };
})();
