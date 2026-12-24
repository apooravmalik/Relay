// Connectivity, freshness, service-worker lifecycle and on-screen keyboard handling.
// This module never stores or reads credentials and never caches API responses.
const subscribers = new Set();
export const net = { online: navigator.onLine, controller: 'unknown', reconnecting: false, lastContactAt: null, syncedAt: null, latencyMs: null, checkedAt: null };
let probeTimer = null;

export const clock = (value) => value ? new Date(value).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
export const clockSeconds = (value) => value ? new Date(value).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '';
export function ago(value, now = Date.now()) {
  if (!value) return 'never';
  const seconds = Math.max(0, Math.round((now - value) / 1000));
  if (seconds < 45) return 'just now';
  if (seconds < 3600) return `${Math.max(1, Math.round(seconds / 60))} min ago`;
  if (seconds < 86400) return `${Math.round(seconds / 3600)} h ago`;
  return `${Math.round(seconds / 86400)} d ago`;
}
export function onNetChange(callback) { subscribers.add(callback); return () => subscribers.delete(callback); }

function status() {
  if (!net.online) return { state: 'offline', pill: 'Offline', banner: `Offline. ${net.syncedAt ? `Showing data from ${clock(net.syncedAt)}. ` : ''}Reconnect to see VM progress.` };
  if (net.controller === 'down') return { state: 'down', pill: 'No controller', banner: `Can't reach your Relay controller. ${net.syncedAt ? `Showing data from ${clock(net.syncedAt)}. ` : ''}Checking again shortly.` };
  if (net.reconnecting) return { state: 'busy', pill: 'Reconnecting', banner: '' };
  if (net.controller === 'ok') return { state: 'ok', pill: 'Online', banner: '' };
  return { state: 'busy', pill: 'Checking', banner: '' };
}

export function render() {
  const view = status();
  const banner = document.querySelector('#net-banner');
  banner.hidden = !view.banner;
  document.querySelector('#net-banner-text').textContent = view.banner;
  const pill = document.querySelector('#conn-pill');
  pill.dataset.state = view.state;
  document.querySelector('#conn-pill-text').textContent = view.pill;
  document.documentElement.dataset.net = view.state;
  for (const callback of subscribers) callback(net, view);
}

export function noteController(ok) {
  const before = net.controller;
  net.controller = ok ? 'ok' : 'down';
  if (ok) { net.lastContactAt = Date.now(); clearTimeout(probeTimer); probeTimer = null; }
  else if (net.online) scheduleProbe();
  if (before !== net.controller) render();
}
export function noteSynced(at = Date.now()) { net.syncedAt = at; render(); }
export function setReconnecting(flag) { if (net.reconnecting !== flag) { net.reconnecting = flag; render(); } }

export async function probe() {
  const started = performance.now();
  try {
    // Any HTTP answer means the controller is reachable; auth is handled by api() in app.js.
    const response = await fetch('/api/health', { cache: 'no-store', headers: { Accept: 'application/json' } });
    net.latencyMs = Math.round(performance.now() - started);
    net.checkedAt = Date.now();
    noteController(true);
    return { reachable: true, status: response.status, body: response.ok ? await response.json().catch(() => null) : null };
  } catch {
    net.checkedAt = Date.now();
    noteController(false);
    return { reachable: false };
  }
}
function scheduleProbe() {
  if (probeTimer) return;
  probeTimer = setTimeout(async () => { probeTimer = null; if (navigator.onLine) await probe(); }, 8000);
}

window.addEventListener('offline', () => { net.online = false; render(); });
window.addEventListener('online', () => { net.online = true; render(); void probe(); });

// Service worker: register, surface a waiting update, apply it only on user request.
let applyRequested = false;
const sw = { supported: 'serviceWorker' in navigator, registered: false, waiting: false, state: 'none', error: null, scope: null };
export function serviceWorkerInfo() { return { ...sw, controlled: Boolean(navigator.serviceWorker?.controller) }; }
export async function cacheSummary() {
  if (!('caches' in window)) return { supported: false, names: [], entries: 0 };
  const names = await caches.keys();
  let entries = 0;
  for (const name of names) entries += (await (await caches.open(name)).keys()).length;
  return { supported: true, names, entries };
}
export async function registerServiceWorker(onUpdate) {
  if (!sw.supported) return;
  try {
    const registration = await navigator.serviceWorker.register('/service-worker.js', { scope: '/' });
    sw.registered = true; sw.scope = registration.scope;
    const track = (worker) => { if (!worker) return; sw.state = worker.state; worker.addEventListener('statechange', () => {
      sw.state = worker.state;
      if (worker.state === 'installed' && navigator.serviceWorker.controller) { sw.waiting = true; onUpdate(registration); }
    }); };
    track(registration.installing || registration.waiting || registration.active);
    if (registration.waiting && navigator.serviceWorker.controller) { sw.waiting = true; onUpdate(registration); }
    registration.addEventListener('updatefound', () => track(registration.installing));
    document.addEventListener('visibilitychange', () => { if (!document.hidden) registration.update().catch(() => {}); });
    navigator.serviceWorker.addEventListener('controllerchange', () => { if (applyRequested) location.reload(); });
    return registration;
  } catch (error) { sw.error = error.message; }
}
export function applyUpdate(registration) {
  applyRequested = true;
  (registration?.waiting)?.postMessage({ type: 'SKIP_WAITING' });
}

// Keyboard handling: follow the visual viewport so the composer stays above the keyboard.
export function watchViewport() {
  const root = document.documentElement, viewport = window.visualViewport;
  if (!viewport) return;
  const editing = () => ['TEXTAREA', 'INPUT', 'SELECT'].includes(document.activeElement?.tagName);
  const update = () => {
    root.style.setProperty('--app-h', `${Math.round(viewport.height)}px`);
    const open = editing() && window.innerHeight - viewport.height > 120;
    root.classList.toggle('kb-open', open);
    if (open && viewport.offsetTop) window.scrollTo(0, 0);
  };
  viewport.addEventListener('resize', update);
  document.addEventListener('focusin', update);
  document.addEventListener('focusout', () => setTimeout(update, 50));
  update();
}
