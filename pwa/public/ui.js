// Presentation helpers shared by app.js and settings.js. Nothing here talks to the controller.
// Every string from the controller, a file or a provider goes in through textContent.
import './icons.js';

export function element(name, className, text) {
  const node = document.createElement(name);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
export function icon(name, className) {
  const node = element('r-icon', className);
  node.setAttribute('name', name);
  return node;
}
export const srOnly = (text) => element('span', 'sr-only', text);
export const MARKS = ['claude', 'codex'];
export function providerMark(id) {
  if (!MARKS.includes(id)) return icon('terminal');
  const node = element('r-brand');
  node.setAttribute('name', id);
  return node;
}
export function button(className, ...content) {
  const node = element('button', className);
  node.type = 'button';
  node.append(...content);
  return node;
}

// One shape per state, so colour is never the only signal.
export const TONES = { ok: ['done', 'success'], warn: ['alert', 'warning'], bad: ['failed', 'danger'], run: ['spinner', 'accent'], idle: ['info', 'muted'] };
export function stateLabel(text, tone, iconName) {
  const [glyph, colour] = TONES[tone] || TONES.idle;
  const node = element('span', `state tone-${colour}`);
  node.dataset.tone = tone;
  node.append(icon(iconName || glyph), element('span', '', text));
  return node;
}
export function runMark(state) {
  if (state === 'running') return element('span', 'dot dot--running');
  if (state === 'uncertain') return icon('uncertain', 'tone-warning');
  if (state === 'failed') return icon('failed', 'tone-danger');
  return element('span', 'dot dot--idle');
}
export function facts(rows) {
  const list = element('dl', 'facts rows');
  for (const [label, value, note] of rows) {
    const row = element('div');
    const dd = element('dd', '', value);
    if (note) dd.append(element('small', '', note));
    row.append(element('dt', '', label), dd);
    list.append(row);
  }
  return list;
}
export function row({ lead, title, detail, trail, onClick, className = '' }) {
  const body = element('span', 'row__body');
  body.append(element('span', '', title));
  if (detail) body.append(element('small', '', detail));
  const node = element(onClick ? 'button' : 'div', `row ${className}`.trim());
  if (onClick) { node.type = 'button'; node.addEventListener('click', onClick); }
  node.append(...[lead, body, trail, onClick ? icon('forward') : null].filter(Boolean));
  return node;
}
export function group(title, ...content) {
  const node = element('section');
  node.append(element('h2', 'group-title', title), ...content);
  return node;
}
export async function copyText(control, label, text, fallback) {
  const set = (value) => { (control.querySelector('.row__body') || control).textContent = value; };
  try { await navigator.clipboard.writeText(text); set('Copied'); } catch { set(fallback); }
  setTimeout(() => set(label), 2000);
}

// ---------- Sheets ----------
// Native <dialog> traps focus, closes on Escape and returns focus to the control that opened it.
export function wireSheets() {
  for (const dialog of document.querySelectorAll('dialog')) {
    // Only a press that starts and ends on the backdrop closes it, so selecting text cannot.
    let pressed = false;
    const outside = (event) => { const box = dialog.getBoundingClientRect(); return event.target === dialog && (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom); };
    dialog.addEventListener('pointerdown', (event) => { pressed = outside(event); });
    dialog.addEventListener('click', (event) => { if ((pressed && outside(event)) || event.target.closest('[data-close]')) dialog.close(); });
  }
}
export function openSheet(dialog) { if (!dialog.open) dialog.showModal(); }

export function confirmAction({ title, text, action, danger = false }) {
  const dialog = document.querySelector('#confirm-dialog');
  const accept = dialog.querySelector('#confirm-accept');
  dialog.querySelector('#confirm-title').textContent = title;
  dialog.querySelector('#confirm-text').textContent = text;
  accept.textContent = action;
  accept.className = `button ${danger ? 'button--danger' : 'button--primary'}`;
  dialog.returnValue = 'cancel';
  dialog.showModal();
  return new Promise((resolve) => dialog.addEventListener('close', () => resolve(dialog.returnValue === 'accept'), { once: true }));
}

// ---------- Tool activity ----------
// Consecutive tool events share one card. The controller stores a name and a short summary, never
// output, so that is all this can show. Denied actions stay visible while the card is closed.
const TOOL_STATES = {
  running: ['spinner', 'accent', 'running'], done: ['done', 'success', 'done'], failed: ['failed', 'danger', 'failed'],
  blocked: ['permission', 'warning', 'blocked'], declined: ['permission', 'warning', 'declined'], unknown: ['interrupted', 'muted', 'no result recorded'],
};
const PHASES = { started: 'running', completed: 'done', failed: 'failed' };
export class ToolActivity {
  constructor(append) { this.append = append; this.items = new Map(); this.card = null; }
  endGroup() { this.card = null; }
  currentCard() {
    if (this.card?.node.isConnected) return this.card;
    const node = element('section', 'activity tool-group');
    node.setAttribute('aria-label', 'Tool activity');
    const details = element('details'), summary = element('summary', 'activity__row');
    const glyph = element('span', 'glyph glyph--tool'), label = element('span', 'truncate');
    glyph.append(icon('terminal'));
    summary.append(glyph, label, icon('expand'));
    const steps = element('ul', 'tool-steps'), events = element('div', 'events'), denied = element('ul', 'events tool-denied');
    events.append(steps, element('p', 'note', 'Relay records summaries, not command output.'));
    details.append(summary, events);
    denied.hidden = true;
    node.append(details, denied);
    this.card = { node, label, steps, denied, items: [] };
    this.append(node);
    return this.card;
  }
  update(key, patch) {
    let item = this.items.get(key);
    if (!item) {
      const card = this.currentCard();
      item = { card, node: element('li', 'event') };
      card.items.push(item); card.steps.append(item.node); this.items.set(key, item);
    }
    // A denied action also reports a failed tool result. It stays "blocked": it never ran.
    const denied = ['blocked', 'declined'].includes(item.state);
    for (const [name, value] of Object.entries(patch)) if (value && !(denied && ['state', 'summary', 'message'].includes(name))) item[name] = value;
    item.node.replaceChildren(...this.describe(item));
    item.node.classList.toggle('event--nested', Boolean(item.nested));
    this.summarise(item.card);
  }
  describe(item) {
    const [glyph, tone, label] = TOOL_STATES[item.state] || TOOL_STATES.unknown;
    const body = element('span', 'event__body'), title = element('span');
    title.append(element('span', '', item.name || 'Tool'), ' ', element('span', ['done', 'running'].includes(item.state) ? 'sr-only' : `tone-${tone}`, label));
    body.append(title);
    if (item.summary) body.append(element('code', '', item.summary));
    if (item.message) body.append(element('small', 'tone-muted', item.message));
    return [icon(glyph, `tone-${tone}`), body];
  }
  summarise(card) {
    const count = (...states) => card.items.filter((item) => states.includes(item.state)).length;
    const denied = card.items.filter((item) => ['blocked', 'declined'].includes(item.state));
    card.label.replaceChildren(`${card.items.length} action${card.items.length === 1 ? '' : 's'}`);
    for (const [number, word, tone] of [[count('running'), 'running', 'accent'], [count('failed'), 'failed', 'danger'], [count('blocked'), 'blocked', 'warning'], [count('declined'), 'declined', 'warning']]) {
      if (number) card.label.append(element('span', 'activity__sep', ' · '), element('span', `tone-${tone}`, `${number} ${word}`));
    }
    card.denied.hidden = !denied.length;
    card.denied.replaceChildren(...denied.map((item) => { const node = element('li', 'event'); node.append(...this.describe(item)); return node; }));
  }
  tool(event) {
    this.update(event.toolUseId || event.itemId || `tool-${event.id}`, { state: PHASES[event.phase] || 'unknown', name: event.name, summary: event.summary, nested: event.parentToolUseId });
  }
  approval(event) {
    const blocked = event.state === 'blocked';
    this.update(event.toolUseId || `approval-${event.id}`, {
      state: blocked ? 'blocked' : 'declined', name: event.tool || 'Approval request', summary: event.summary,
      message: event.message || (blocked ? 'This action needed approval and was denied. Relay cannot approve it.' : 'Relay declined this request automatically.'),
    });
  }
  // The run ended: an action without a result is unknown, not successful and not still running.
  settle() { for (const [key, item] of this.items) if (item.state === 'running') this.update(key, { state: 'unknown' }); }
}

// ---------- Code and diffs ----------
const MAX_STYLED_LINES = 4000;
export function diffTotals(text) {
  let added = 0, removed = 0, inHunk = false;
  for (const line of text.split('\n')) {
    if (line.startsWith('@@')) inHunk = true;
    else if (/^(diff --git|Staged changes:|Unstaged changes:)/.test(line)) inHunk = false;
    else if (inHunk && line.startsWith('+')) added += 1;
    else if (inHunk && line.startsWith('-')) removed += 1;
  }
  return { added, removed };
}
function codeLine(kind, number, sign, text) {
  const node = element('div', `code-line${kind ? ` code-line--${kind}` : ''}`);
  if (kind !== 'hunk') {
    const gutter = element('span', 'ln');
    if (number) gutter.dataset.line = number;
    node.append(gutter, element('span', 'sign', sign));
  }
  node.append(element('code', '', text));
  return node;
}
export function renderCode(container, text, { diff = false } = {}) {
  const lines = text.replace(/\n$/, '').split('\n');
  container.scrollTo(0, 0);
  if (lines.length > MAX_STYLED_LINES) { container.replaceChildren(element('div', 'code-plain', text)); return; }
  const block = element('div', 'code-lines');
  let before = 0, after = 0, inHunk = !diff;
  lines.forEach((line, index) => {
    if (!diff) return block.append(codeLine('', index + 1, '', line));
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line);
    if (hunk) { before = Number(hunk[1]); after = Number(hunk[2]); inHunk = true; return block.append(codeLine('hunk', 0, '', line)); }
    if (/^(diff --git|Staged changes:|Unstaged changes:)/.test(line)) inHunk = false;
    if (!inHunk || line.startsWith('\\')) return line && block.append(codeLine('hunk', 0, '', line));
    if (line.startsWith('+')) return block.append(codeLine('add', after++, '+', line.slice(1)));
    if (line.startsWith('-')) return block.append(codeLine('del', before++, '-', line.slice(1)));
    before += 1;
    return block.append(codeLine('', after++, ' ', line.startsWith(' ') ? line.slice(1) : line));
  });
  container.replaceChildren(block);
}
