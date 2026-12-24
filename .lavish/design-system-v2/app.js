/*
 * Relay Design System v2: shared behaviour for the static screens.
 * Everything here is a local simulation. Nothing talks to a controller or a provider.
 */
(function () {
  'use strict';

  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));
  const embedded = window.top !== window;
  const visible = (el) => Boolean(el && el.isConnected && el.getClientRects().length);
  const icon = (name, cls) => `<r-icon name="${name}" class="${cls || ''}"></r-icon>`;
  const el = (html) => { const t = document.createElement('template'); t.innerHTML = html.trim(); return t.content.firstElementChild; };

  if (embedded) document.documentElement.classList.add('is-embedded');

  /* ---------- Expand shared markup ---------- */
  for (let node; (node = $('[data-part]'));) {
    node.outerHTML = window.RelayParts[node.dataset.part]({ ...node.dataset });
  }
  $$('[data-fill]').forEach((n) => { n.innerHTML = window.RelayParts[n.dataset.fill]({ ...n.dataset }); });

  /* ---------- Storage: per chat, never shared, off in gallery previews ---------- */
  const store = {
    get(area, key) { if (embedded) return null; try { return window[area].getItem('relay-ds2.' + key); } catch { return null; } },
    set(area, key, value) {
      if (embedded) return;
      try { if (value) window[area].setItem('relay-ds2.' + key, value); else window[area].removeItem('relay-ds2.' + key); } catch { /* storage unavailable */ }
    },
  };

  /* ---------- Toast ---------- */
  const toastEl = document.body.appendChild(el('<div class="toast" role="status"></div>'));
  let toastTimer;
  const toast = (text) => {
    toastEl.textContent = text;
    toastEl.classList.add('is-visible');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove('is-visible'), 2400);
  };

  /* ---------- Sheets and dialogs ---------- */
  const openers = new WeakMap();
  const openDialog = (id, opener) => {
    const dialog = document.getElementById(id);
    if (!dialog || dialog.open) return;
    // One overlay at a time, except stopping an agent, which confirms over the agent list.
    let returnTo = opener;
    if (id !== 'stop-agent') {
      const current = opener && opener.closest('dialog');
      if (current) { returnTo = openers.get(current) || $$(`[data-opens="${current.id}"]`).find((n) => !n.closest('dialog')); openers.delete(current); closeDialog(current, true); }
    }
    if (returnTo) openers.set(dialog, returnTo);
    if (embedded) { dialog.setAttribute('open', ''); return; }
    dialog.showModal(); // focuses the title, which is first in every dialog
    const first = $('[data-focus]', dialog);
    if (first) first.focus();
  };
  const closeDialog = (dialog, silent) => {
    dialog.dataset.silent = silent ? '1' : '';
    if (dialog.matches(':modal')) dialog.close(); else dialog.removeAttribute('open');
  };
  $$('dialog').forEach((dialog) => {
    dialog.addEventListener('close', () => {
      if (dialog.dataset.silent) return;
      const target = [openers.get(dialog), ...$$(`[data-opens="${dialog.id}"]`)].find(visible);
      if (target) target.focus();
    });
    dialog.addEventListener('pointerdown', (e) => {
      if (e.target !== dialog) return;
      const r = dialog.getBoundingClientRect();
      if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) closeDialog(dialog);
    });
  });

  /* ---------- Timeline and jump to latest ---------- */
  const timeline = $('.timeline');
  const jump = $('[data-jump]');
  const fromEnd = () => timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight;
  const toLatest = (smooth) => timeline.scrollTo({ top: timeline.scrollHeight, behavior: smooth && !matchMedia('(prefers-reduced-motion: reduce)').matches ? 'smooth' : 'instant' });
  if (timeline) {
    const key = 'scroll.' + timeline.dataset.chat;
    const saved = store.get('sessionStorage', key);
    if (saved) timeline.scrollTop = Number(saved); else toLatest();
    let stick = fromEnd() < 48;
    const update = () => {
      const away = fromEnd() > 120;
      if (jump) jump.classList.toggle('is-visible', away);
      stick = fromEnd() < 48;
      store.set('sessionStorage', key, stick ? '' : String(Math.round(timeline.scrollTop)));
    };
    timeline.addEventListener('scroll', update, { passive: true });
    // Composer growth, the keyboard and docks resize the timeline. Stay at the end only if already there.
    new ResizeObserver(() => { if (stick) toLatest(); update(); }).observe(timeline);
    if (jump) jump.addEventListener('click', () => { toLatest(true); timeline.focus({ preventScroll: true }); });
  }

  /* Track the visual viewport so the composer stays above the on-screen keyboard. */
  if (window.visualViewport) {
    const fit = () => {
      const covered = innerHeight - visualViewport.height > 80 && visualViewport.scale === 1;
      if (covered) document.documentElement.style.setProperty('--app-height', visualViewport.height + 'px');
      else document.documentElement.style.removeProperty('--app-height');
    };
    visualViewport.addEventListener('resize', fit);
  }

  /* ---------- Composer ---------- */
  const appendToChat = (html) => {
    const tail = $$('[data-tail]').pop();
    const node = el(html);
    tail.before(node);
    toLatest();
    return node;
  };
  $$('[data-composer]').forEach((form) => {
    const input = $('textarea', form);
    const key = 'draft.' + form.dataset.composer;
    const grow = () => {
      input.style.height = '0px';
      const full = input.scrollHeight;
      input.style.height = Math.min(Math.max(full, 44), 116) + 'px'; // four 24px lines plus padding
      input.style.overflowY = full > 116 ? 'auto' : 'hidden';
    };
    const draft = store.get('localStorage', key);
    if (draft) input.value = draft;
    grow();
    input.addEventListener('input', () => { grow(); store.set('localStorage', key, input.value); });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && matchMedia('(hover: hover) and (pointer: fine)').matches) { e.preventDefault(); form.requestSubmit(); }
    });
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const text = input.value.trim();
      if (!text) { input.focus(); return; }
      if (form.dataset.simulate === 'open-chat') { store.set('localStorage', key, ''); location.href = '03-main-chat.html'; return; }
      if (!timeline) return;
      input.value = '';
      grow();
      store.set('localStorage', key, '');
      $('[data-attachments]', form).replaceChildren();
      const bubble = el('<div class="message--user"></div>');
      bubble.textContent = text;
      if (form.dataset.simulate === 'queue') {
        // Directed message to one agent. Relay may only claim "delivered" from a provider event, so this stops at queued.
        const turn = $('.turn--current');
        $('[data-tail]', turn).before(bubble);
        const status = appendToChat(`<p class="delivery tone-muted" role="status">${icon('spinner')}Sending</p>`);
        setTimeout(() => { status.classList.replace('tone-muted', 'tone-warning'); status.innerHTML = `${icon('queued')}Queued`; }, 900);
      } else {
        const turn = el('<section class="turn turn--current" aria-label="Latest messages"><p class="state tone-muted" data-working></p><div data-tail></div></section>');
        turn.prepend(bubble);
        $('[data-working]', turn).innerHTML = `${icon('spinner', 'tone-accent')}Working`;
        const previous = $('.turn--current');
        previous.after(turn);
        previous.classList.remove('turn--current');
        form.classList.add('is-running');
      }
      toLatest();
    });
    $('[data-stop]', form).addEventListener('click', () => {
      form.classList.remove('is-running');
      const working = $$('[data-working]').pop();
      if (working) working.innerHTML = `${icon('stopped')}Stopped by you`;
      input.focus();
    });
  });

  /* New chat: models and the prompt follow the chosen provider */
  document.addEventListener('change', (e) => {
    if (e.target.name !== 'provider') return;
    $$('[data-for]').forEach((n) => { n.hidden = n.dataset.for !== e.target.value; });
    const input = $('[data-composer] textarea');
    const label = e.target.value === 'codex' ? 'Message Codex' : 'Message Claude';
    input.placeholder = label + '…';
    input.setAttribute('aria-label', label);
  });

  /* Model and effort */
  $$('[data-model-form]').forEach((form) => form.addEventListener('change', () => {
    const v = Object.fromEntries(new FormData(form));
    if (v.model && v.effort) $$('[data-model-label]').forEach((n) => { n.textContent = `${v.model} · ${v.effort}`; });
  }));

  /* ---------- Search and filters ---------- */
  const lists = new Map();
  const applyList = (list) => {
    const s = lists.get(list);
    const q = s.query.trim().toLowerCase();
    let shown = 0;
    const items = $$('[data-item]', list).length ? $$('[data-item]', list) : $$('li', list);
    items.forEach((n) => {
      const text = `${n.textContent} ${n.dataset.parent || ''}`.toLowerCase();
      const ok = (!q || text.includes(q)) && (!s.filter || (n.dataset.tags || '').split(' ').includes(s.filter));
      n.hidden = !ok;
      if (ok) shown += 1;
    });
    $$('[data-group]', list).forEach((g) => { g.hidden = !$$('[data-item]', g).some((n) => !n.hidden); });
    const empty = $('[data-empty]', list) || $(`[data-empty="#${list.id}"]`);
    if (empty) empty.hidden = shown > 0;
    const count = $(`[data-count="#${list.id}"]`);
    if (count) count.textContent = `${shown} shown`;
  };
  const listState = (sel) => { const list = $(sel); if (!lists.has(list)) lists.set(list, { query: '', filter: '' }); return [list, lists.get(list)]; };
  $$('[data-search]').forEach((input) => input.addEventListener('input', () => {
    const [list, s] = listState(input.dataset.search); s.query = input.value; applyList(list);
  }));
  $$('[data-filters]').forEach((bar) => bar.addEventListener('click', (e) => {
    const b = e.target.closest('[data-filter]');
    if (!b) return;
    $$('[data-filter]', bar).forEach((n) => n.setAttribute('aria-pressed', String(n === b)));
    const [list, s] = listState(bar.dataset.filters); s.filter = b.dataset.filter; applyList(list);
  }));
  $$('[data-toolbar]').forEach((bar) => {
    const open = $('[data-search-open]', bar), field = $('[data-search-field]', bar), input = $('input', field);
    const toggle = (on) => {
      field.hidden = !on; open.hidden = on; open.setAttribute('aria-expanded', String(on));
      $$('[data-title]', bar).forEach((n) => { n.hidden = on; });
      if (on) input.focus(); else { input.value = ''; input.dispatchEvent(new Event('input')); open.focus(); }
    };
    open.addEventListener('click', () => toggle(true));
    $('[data-search-close]', bar).addEventListener('click', () => toggle(false));
    input.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); toggle(false); } });
  });

  /* ---------- Decision docks: question, permission, recovery ---------- */
  const composerForm = $('.dock-area > [data-composer]');
  const showDock = (dock, on, focus) => {
    dock.hidden = !on;
    if (composerForm) composerForm.hidden = on;
    if (!focus) return;
    const target = on ? $('h2', dock) : $('[data-marker]') || (composerForm && $('textarea', composerForm));
    if (target) target.focus({ preventScroll: true });
  };
  /* A resolved decision leaves a record in the timeline and hands the header back to routine activity. */
  const resolve = (dock, iconName, tone, text) => {
    const marker = $('[data-marker]');
    const row = el(`<div class="activity activity__row" tabindex="-1" role="status"><span class="glyph ${tone}">${icon(iconName)}</span><span></span></div>`);
    row.lastElementChild.textContent = text;
    if (marker) marker.replaceWith(row);
    const attention = $('[data-attention]');
    if (attention) attention.replaceWith(el(`<button class="icon-button tone-accent" type="button" data-opens="agents" aria-haspopup="dialog" aria-label="Background activity, 2 running">${icon('agents')}<span class="badge" aria-hidden="true">2</span></button>`));
    showDock(dock, false);
    row.focus({ preventScroll: true });
    dock.remove();
  };
  const initialDock = $('[data-dock]');
  if (initialDock) { showDock(initialDock, true); if (timeline) toLatest(); }
  const question = $('[data-dock="question"]');
  if (question) {
    const send = $('[data-answer]', question), custom = $('[data-custom]', question), customText = $('textarea', custom);
    const check = () => {
      const choice = $('input:checked', question);
      custom.hidden = !(choice && choice.value === 'custom');
      send.disabled = !choice || (choice.value === 'custom' && !customText.value.trim());
    };
    if (location.hash === '#unanswered') $$('input', question).forEach((n) => { n.checked = false; });
    question.addEventListener('input', check);
    question.addEventListener('change', (e) => { check(); if (!custom.hidden && e.target.value === 'custom') { customText.focus(); } });
    question.addEventListener('submit', (e) => {
      e.preventDefault();
      const choice = $('input:checked', question);
      resolve(question, 'done', 'tone-success', 'Answered: ' + (choice.value === 'custom' ? customText.value.trim() : choice.value));
    });
    $('[data-skip]', question).addEventListener('click', () => resolve(question, 'cancelled', 'tone-muted', 'You skipped this question'));
    check();
  }
  const permission = $('[data-dock="permission"]');
  if (permission) {
    const left = $('[data-expiry]', permission);
    let seconds = Number(left.dataset.expiry);
    const timer = setInterval(() => {
      if (!permission.isConnected) { clearInterval(timer); return; }
      seconds -= 1;
      left.textContent = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
      if (seconds <= 0) { clearInterval(timer); resolve(permission, 'queued', 'tone-muted', 'Request expired. Nothing was run'); }
    }, 1000);
    $('[data-deny]', permission).addEventListener('click', () => resolve(permission, 'cancelled', 'tone-danger', 'You denied git push'));
    $('[data-allow]', permission).addEventListener('click', () => resolve(permission, 'done', 'tone-success', 'You allowed git push once'));
  }

  /* Connection loss, then an uncertain turn. States: #offline, #reconnecting, default uncertain. */
  const recovery = $('[data-dock="recovery"]');
  const setConnection = (state) => {
    const banner = $('[data-banner]');
    const copy = {
      offline: ['offline', 'You’re offline', 'Showing messages saved at 11:31', '<button class="button" type="button" data-retry>Retry</button>'],
      reconnecting: ['spinner', 'Reconnecting', 'Your draft is kept', ''],
    }[state];
    banner.hidden = !copy;
    if (copy) banner.innerHTML = `<span class="tone-warning" style="display:flex">${icon(copy[0])}</span><p>${copy[1]}<small>${copy[2]}</small></p>${copy[3]}`;
    $('[data-reconnected]').hidden = Boolean(copy);
    const railState = $('[data-rail-connection]');
    railState.className = 'connection' + (copy ? ' tone-warning' : '');
    railState.innerHTML = copy ? `${icon(copy[0], 'icon-sm')}${state === 'offline' ? 'Offline' : 'Connecting'}` : '<span class="dot"></span>Online';
    showDock(recovery, !copy);
    $('[data-send]', composerForm).disabled = Boolean(copy);
    if (state === 'reconnecting') setTimeout(() => setConnection('uncertain'), 1600);
  };
  if (recovery) {
    setConnection(location.hash.slice(1) || 'uncertain');
    window.addEventListener('hashchange', () => setConnection(location.hash.slice(1) || 'uncertain'));
    toLatest();
  }
  const recheckRun = () => {
    const status = $('[data-recovery-status]');
    if (!status || !visible(status)) { toast('Checking connection'); return; }
    status.innerHTML = `${icon('spinner')}Checking the workspace`;
    setTimeout(() => { status.innerHTML = `${icon('uncertain', 'tone-warning')}Still uncertain. Checked just now`; }, 1200);
  };

  /* ---------- Agents ---------- */
  let stopping = '';
  const stopAgent = () => {
    const row = $(`[data-running] [data-agent="${stopping}"]`);
    if (row) {
      const time = $('.num', row).textContent;
      row.remove();
      $('[data-finished]').prepend(el(window.RelayParts['agent-row']({ name: stopping, state: 'stopped', time })));
      const running = $$('[data-running] [data-agent]').length;
      $('[data-running-count]').textContent = running;
      $('[data-finished-count]').textContent = $$('[data-finished] [data-agent]').length;
      const words = running === 1 ? '1 agent working' : 'No agents working';
      $$('[data-agent-summary]').forEach((n) => { n.textContent = words; });
      $$('[data-agents-button]').forEach((n) => {
        n.setAttribute('aria-label', running ? `Background activity, ${running} running` : 'Background activity');
        const badge = $('.badge', n);
        if (running) badge.textContent = running; else if (badge) badge.remove();
      });
      $('#agents-title').focus();
    }
    const single = $('[data-agent-state]');
    if (single) {
      single.textContent = 'Stopped by you';
      $('[data-stop-agent]').remove();
      composerForm.replaceWith(el('<p class="note" style="padding:12px 8px" tabindex="-1" data-ended>This agent has stopped. Its messages stay here to read.</p>'));
      $('[data-ended]').focus();
    }
    toast(`${stopping} stopped`);
  };

  /* ---------- Diffs and code ---------- */
  const line = (kind, no, sign, text) => {
    const row = el(`<div class="code-line code-line--${kind}"><span class="ln" aria-hidden="true">${no}</span><span class="sign" aria-hidden="true">${sign}</span></div>`);
    const label = { add: 'Added: ', del: 'Removed: ' }[kind];
    if (label) row.append(el(`<span class="sr-only">${label}</span>`));
    row.append(Object.assign(document.createElement('code'), { textContent: text || ' ' }));
    return row;
  };
  const codeBlock = (label) => {
    const box = el('<div class="code-block" tabindex="0" role="region"><div></div></div>');
    box.setAttribute('aria-label', label);
    return box;
  };
  $$('[data-diff]').forEach((src) => {
    const box = codeBlock('Diff of ' + src.dataset.diff);
    let oldNo = 0, newNo = 0;
    src.textContent.replace(/^\n|\n$/g, '').split('\n').forEach((raw) => {
      const hunk = raw.match(/^@@ -(\d+)\S* \+(\d+)\S* @@ ?(.*)/);
      if (hunk) { oldNo = +hunk[1]; newNo = +hunk[2]; const h = el('<div class="code-line code-line--hunk"></div>'); h.textContent = `Line ${hunk[2]}${hunk[3] ? '  ' + hunk[3] : ''}`; box.firstChild.append(h); return; }
      const text = raw.slice(1);
      if (raw[0] === '+') box.firstChild.append(line('add', newNo++, '+', text));
      else if (raw[0] === '-') box.firstChild.append(line('del', oldNo++, '−', text));
      else { box.firstChild.append(line('ctx', newNo++, '', text)); oldNo++; }
    });
    src.replaceWith(box);
  });

  /* Files: folders are sections, file contents are templates on the page. */
  const showFolder = (path) => {
    const folders = $$('[data-folder]');
    if (!folders.length) return;
    const target = folders.find((f) => f.dataset.folder === path) || folders[0];
    folders.forEach((f) => { f.hidden = f !== target; });
    const parts = target.dataset.folder.split('/').filter(Boolean);
    const crumbs = $('[data-crumbs]');
    crumbs.replaceChildren();
    ['', ...parts].forEach((name, i) => {
      const full = parts.slice(0, i).join('/');
      if (i) crumbs.append(el('<span aria-hidden="true">/</span>'));
      const crumb = i === parts.length ? el('<span aria-current="page"></span>') : el(`<button type="button" data-folder-open="${full}"></button>`);
      crumb.textContent = name || 'Relay';
      crumbs.append(crumb);
    });
  };
  showFolder(decodeURIComponent(location.hash.slice(1)));
  const showFile = (path, opener) => {
    const tpl = $(`template[data-file="${path}"]`);
    $('#file-title').textContent = path.split('/').pop();
    $('[data-file-path]').textContent = path;
    const body = $('[data-file-body]');
    if (tpl) {
      const box = codeBlock('Contents of ' + path);
      tpl.content.textContent.replace(/^\n|\n$/g, '').split('\n').forEach((t, i) => box.firstChild.append(line('ctx', i + 1, '', t)));
      body.replaceChildren(box);
    } else body.replaceChildren(el('<p class="empty"><strong>No preview</strong>This sample only includes a few files.</p>'));
    openDialog('file', opener);
  };

  /* ---------- Codex state chosen by URL hash (new chat, settings) ---------- */
  const slot = $('[data-codex-slot]');
  const renderSlot = () => {
    if (!slot) return;
    const state = location.hash.slice(1) || slot.dataset.default;
    slot.innerHTML = window.RelayParts[slot.dataset.codexSlot]({ provider: 'codex', state });
  };
  renderSlot();
  if (slot) window.addEventListener('hashchange', renderSlot);
  const target = !slot && !recovery && location.hash && document.getElementById(location.hash.slice(1));
  if (target) target.scrollIntoView();

  /* ---------- One click handler for declarative actions ---------- */
  document.addEventListener('click', (e) => {
    const t = e.target.closest('button, a');
    if (!t) return;
    const d = t.dataset;
    if (d.toast) toast(d.toast);
    if ('close' in d) closeDialog(t.closest('dialog'));
    if (d.opens) openDialog(d.opens, t);
    if (d.reopen) { const dock = $(`[data-dock="${d.reopen}"]`); if (dock) showDock(dock, true, true); }
    if ('minimise' in d) showDock(t.closest('[data-dock]'), false, true);
    if (d.stopAgent) { stopping = d.stopAgent; $('#stop-agent-title').textContent = `Stop ${stopping}?`; openDialog('stop-agent', t); }
    if ('confirmStop' in d) { e.preventDefault(); closeDialog(t.closest('dialog'), true); stopAgent(); }
    if ('confirmTerminate' in d) { e.preventDefault(); closeDialog(t.closest('dialog'), true); $('[data-reconnected]').after(el('<div data-marker></div>')); resolve(recovery, 'stopped', 'tone-muted', 'You terminated this run'); }
    if ('rename' in d) { e.preventDefault(); const v = $('#rename input').value.trim(); if (v) $$('[data-chat-title]').forEach((n) => { n.textContent = v; }); closeDialog($('#rename')); }
    if (d.providerName) $('#signout-title').textContent = `Sign out of ${d.providerName}?`;
    if (d.go) { e.preventDefault(); location.href = d.go; }
    if (d.attach) {
      const photo = d.attach === 'photo';
      const chip = el(`<div class="attachment">${icon(photo ? 'photo' : 'file')}<span class="truncate">${photo ? 'screenshot.png' : 'worker-log.txt'}</span><button class="icon-button" type="button" data-detach aria-label="Remove attachment">${icon('close')}</button></div>`);
      $('[data-attachments]', $('[data-composer]')).replaceChildren(chip);
      closeDialog(t.closest('dialog'));
    }
    if ('detach' in d) { const form = t.closest('form'); t.closest('.attachment').remove(); $('textarea', form).focus(); }
    if ('retry' in d) setConnection('reconnecting');
    if ('recheckRun' in d) recheckRun();
    if ('recheckConnection' in d) { const s = $('[data-synced]'); s.textContent = 'Checking'; setTimeout(() => { s.textContent = 'Just now'; toast('Connection is healthy'); }, 900); }
    if ('recheck' in d) { $('.row__body', t).textContent = 'Checking'; setTimeout(() => { $('.row__body', t).textContent = 'Check again'; toast('Still can’t read the CLI status'); }, 900); }
    if ('signin' in d) { t.disabled = true; $('[data-signin-status]').innerHTML = `${icon('spinner', 'tone-accent')}Waiting for the CLI to report sign-in`; }
    if ('folderOpen' in d) { showFolder(d.folderOpen); $('[data-crumbs]').scrollIntoView({ block: 'nearest' }); }
    if (d.fileOpen) showFile(d.fileOpen, t);
    if (t.matches('.show-more')) {
      const clamp = document.getElementById(t.getAttribute('aria-controls'));
      const open = clamp.classList.toggle('is-open');
      t.setAttribute('aria-expanded', String(open));
      t.textContent = open ? 'Show less' : 'Show more';
    }
    if (d.show) {
      $$('[data-show]', t.parentElement).forEach((n) => { n.setAttribute('aria-pressed', String(n === t)); $(n.dataset.show).hidden = n !== t; });
    }
  });

  if (document.body.dataset.open) openDialog(document.body.dataset.open);
})();
