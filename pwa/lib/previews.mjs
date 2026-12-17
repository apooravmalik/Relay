import { execFile } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { createServeConfigClient } from './tailscale-config.mjs';

const execFileAsync = promisify(execFile);

export class PreviewError extends Error {
  constructor(message, status = 409, code = 'PREVIEW_RECONCILIATION_FAILED') {
    super(message); this.status = status; this.code = code; this.relayPreviewError = true;
  }
}

function parseServeStatus(stdout) {
  let config;
  try { config = JSON.parse(stdout); } catch { throw new PreviewError('Tailscale Serve returned malformed status. Retry after checking Tailscale.'); }
  const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
  if (!object(config) || Object.keys(config).some((key) => !['TCP', 'Web', 'AllowFunnel', 'Foreground', 'Services', 'ETag'].includes(key))
    || ['TCP', 'Web', 'AllowFunnel', 'Foreground', 'Services'].some((key) => config[key] !== undefined && config[key] !== null && !object(config[key]))
    || Object.values(config.TCP || {}).some((value) => !object(value)) || Object.values(config.Web || {}).some((value) => !object(value))
    || Object.values(config.AllowFunnel || {}).some((value) => typeof value !== 'boolean')) {
    throw new PreviewError('Tailscale Serve status is unsupported. Publication ownership cannot be established.');
  }
  // Foreground configurations have independent lifecycles; never infer absence
  // from a partial view of one, or disable their publications by port.
  if (Object.keys(config.Foreground || {}).length) throw new PreviewError('Tailscale has foreground publications. An administrator must reconcile their ownership.');
  return config;
}

function publication(config, port, expected) {
  const entries = Object.entries(config.Web || {}).filter(([host]) => host.endsWith(`:${port}`));
  const tcp = config.TCP?.[String(port)];
  const conflict = () => { throw new PreviewError('Preview publication ownership changed or cannot be established. The existing publication was preserved.', 409, 'PREVIEW_OWNERSHIP_CONFLICT'); };
  if (Object.entries(config.AllowFunnel || {}).some(([host, enabled]) => enabled && host.endsWith(`:${port}`))) return conflict();
  if (!tcp && !entries.length) return { absent: true };
  if (!expected?.url || !tcp || Object.keys(tcp).length !== 1 || tcp.HTTPS !== true || entries.length !== 1) return conflict();
  let url;
  try { url = new URL(expected.url); } catch { return conflict(); }
  if (url.protocol !== 'https:' || Number(url.port) !== port || entries[0][0] !== url.host || config.AllowFunnel?.[url.host] === true) return conflict();
  const handlers = entries[0][1]?.Handlers;
  if (!handlers || Object.keys(handlers).length !== 1 || !handlers['/'] || Object.keys(handlers['/']).length !== 1) return conflict();
  const target = handlers['/'].Proxy;
  if (![ `http://127.0.0.1:${port}`, `http://[::1]:${port}` ].includes(target) || (expected.target && expected.target !== target)) return conflict();
  return { absent: false, target };
}

function commandFailure(error) {
  // Only controlled metadata: child stderr/arguments may include private data.
  if (error?.killed || error?.signal || error?.code === 'ETIMEDOUT') return 'command timed out';
  if (['EACCES', 'EPERM'].includes(error?.code)) return 'permission denied';
  if (typeof error?.code === 'number') return `command exited with code ${error.code}`;
  if (error?.code === 'PREVIEW_CONFIG_CHANGED') return 'configuration changed concurrently';
  if (error?.code === 'PREVIEW_ETAG_REQUIRED') return 'configuration generation is unavailable';
  return 'command failed';
}

function portNumber(value) {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Preview port must be between 1024 and 65535.');
  return port;
}

function loopbackTarget(output, port) {
  const listeners = output.trim().split('\n').filter(Boolean).map((line) => line.trim().split(/\s+/)[3]);
  if (!listeners.length) return null;
  const isLoopback = (listener) => listener === `127.0.0.1:${port}` || listener === `[::1]:${port}`;
  const isTailnetServe = (listener) => listener.endsWith(`%tailscale0:${port}`);
  const loopback = listeners.filter(isLoopback);
  if (!loopback.length) {
    if (listeners.every(isTailnetServe)) return null;
    throw new Error(`localhost:${port} is not private. Bind the development server to 127.0.0.1 or ::1.`);
  }
  if (!listeners.every((listener) => isLoopback(listener) || isTailnetServe(listener))) {
    throw new Error(`localhost:${port} is not private. Bind the development server to 127.0.0.1 or ::1.`);
  }
  return loopback.includes(`127.0.0.1:${port}`) ? `http://127.0.0.1:${port}` : `http://[::1]:${port}`;
}

async function listenerIdentity(pid) {
  const bootId = (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
  const ticks = async () => {
    const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
    if (['Z', 'X'].includes(fields[0]) || !/^\d+$/.test(fields[19] || '')) throw new Error('Listener process is unavailable');
    return fields[19];
  };
  const startTicks = await ticks();
  const cwd = await realpath(`/proc/${pid}/cwd`);
  if (await ticks() !== startTicks) throw new Error('Listener process identity changed');
  return { pid, bootId, startTicks, cwd };
}

async function verifySavedListener(output, port, workspace, pin, { readListenerIdentity, canonicalPath }) {
  const rows = output.trim().split('\n').filter(Boolean).filter((line) => {
    const address = line.trim().split(/\s+/)[3];
    return address === `127.0.0.1:${port}` || address === `[::1]:${port}`;
  });
  const pids = new Set();
  for (const row of rows) {
    const owners = [...row.matchAll(/\bpid=(\d+)\b/g)].map((match) => Number(match[1]));
    if (!owners.length) throw new PreviewError('Saved preview listener ownership is unavailable. Ask the administrator to verify procfs permissions and service ownership.', 403);
    for (const pid of owners) pids.add(pid);
  }
  if (!pids.size) throw new PreviewError('Saved preview has no verifiable listener process.', 403);
  if (pin !== undefined && (!pin || !Number.isSafeInteger(pin.pid) || pin.pid <= 0 || typeof pin.bootId !== 'string' || !pin.bootId
    || typeof pin.startTicks !== 'string' || !/^\d+$/.test(pin.startTicks))) throw new PreviewError('Saved preview listener pin is malformed. Ask the administrator to register its boot, PID and process start identity.', 403);
  let directory, identities;
  try {
    directory = await canonicalPath(workspace.path);
    identities = await Promise.all([...pids].sort((a, b) => a - b).map((pid) => readListenerIdentity(pid)));
  } catch { throw new PreviewError('Saved preview process identity could not be verified. Restore its supervised service or update its listener pin, then retry.', 403); }
  if (pin) {
    if (identities.length !== 1 || identities[0].pid !== pin.pid || identities[0].bootId !== pin.bootId || identities[0].startTicks !== pin.startTicks) throw new PreviewError('Saved preview listener identity expired or its PID was reused. Ask the administrator to verify and update its listener pin.', 403);
  } else if (identities.some((identity) => typeof identity.cwd !== 'string' || (identity.cwd !== directory && !identity.cwd.startsWith(`${directory}${path.sep}`)))) {
    throw new PreviewError('Saved preview listener belongs outside this workspace. External services require an administrator-verified listener pin.', 403);
  }
  return identities;
}

// Dev servers are launched by Codex inside the task's execution scope. This
// manager only checks readiness and publishes them; task cleanup owns processes.
export function createPreviewManager({
  run = execFileAsync, wait = sleep, httpFetch = globalThis.fetch,
  initialDelayMs = 1000, pollIntervalMs = 1000, startupTimeoutMs = 60000,
  requestTimeoutMs = 2000, now = () => Date.now(),
  serveConfig = createServeConfigClient(),
} = {}) {
  const opening = new Map();
  const stopping = new Map(), owned = new Map();
  const status = async () => {
    try {
      const { stdout, etag } = await serveConfig.read();
      return { config: parseServeStatus(stdout), etag };
    } catch (error) {
      if (error instanceof PreviewError) throw error;
      throw new PreviewError(`Preview status could not be verified (${commandFailure(error)}). The workspace remains protected.`);
    }
  };
  async function unpublish(port, expected = owned.get(port)) {
    const { config, etag } = await status();
    if (publication(config, port, expected).absent) { owned.delete(port); return; }
    const next = structuredClone(config);
    delete next.TCP[String(port)]; delete next.Web[new URL(expected.url).host];
    if (next.AllowFunnel) delete next.AllowFunnel[new URL(expected.url).host];
    let removalError;
    try { await serveConfig.write(next, etag); }
    catch (error) { removalError = error; }
    let remaining;
    try { remaining = publication((await status()).config, port, expected); }
    catch (error) {
      if (removalError) throw new PreviewError(`Preview removal ${commandFailure(removalError)}; absence could not be verified. Retry recovery after checking Tailscale.`);
      throw error;
    }
    if (!remaining.absent) throw new PreviewError(`Preview removal ${removalError ? commandFailure(removalError) : 'was not confirmed'}; the publication remains. Retry recovery after checking Tailscale.`);
    owned.delete(port);
  }

  async function publish(port, { signal, checkOwnership, expected }) {
    const deadline = now() + startupTimeoutMs;
    let publicationAttempted = false;
    const check = () => {
      signal.throwIfAborted();
      if (now() >= deadline) throw new Error(`Development server on port ${port} did not become ready within ${startupTimeoutMs}ms.`);
    };
    const command = async (file, args) => {
      check();
      const result = await run(file, args, { signal, timeout: Math.max(1, Math.min(3000, deadline - now())), maxBuffer: 1024 * 1024 });
      check();
      return result;
    };
    async function listener() {
      const { stdout } = await command('ss', ['-ltnH', `sport = :${port}`]);
      const target = loopbackTarget(stdout, port);
      if (target && !await checkOwnership()) throw new Error('This listener is not owned by the active task.');
      check();
      return target;
    }
    try {
      check();
      await wait(Math.min(initialDelayMs, startupTimeoutMs), undefined, { signal });
      let successes = 0, previousTarget;
      while (true) {
        check();
        const target = await listener();
        let ok = false;
        if (target) {
          let response;
          try {
            response = await httpFetch(target, {
              // A redirect is a response, not permission to probe another host.
              redirect: 'manual',
              signal: AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, Math.min(requestTimeoutMs, deadline - now())))]),
            });
            ok = response.status >= 200 && response.status < 500;
          } catch { /* Connection errors and request timeouts reset readiness. */ }
          finally { await response?.body?.cancel(); }
          check();
        }
        successes = ok ? (previousTarget === target ? successes + 1 : 1) : 0;
        previousTarget = target;
        if (successes >= 2 && await listener() === target) {
          const { stdout } = await command('tailscale', ['status', '--json']);
          const dnsName = JSON.parse(stdout).Self?.DNSName;
          const hostname = typeof dnsName === 'string' ? dnsName.replace(/\.$/, '') : '';
          if (!/^[a-z0-9.-]+\.ts\.net$/i.test(hostname)) throw new Error("Relay could not determine this VM's Tailnet hostname.");
          if (await listener() !== target) { successes = 0; continue; }
          const { config, etag } = await status();
          check();
          if (await listener() !== target) { successes = 0; continue; }
          const current = publication(config, port, expected || owned.get(port));
          if (!current.absent) {
            if (expected?.url && current.target === target) return { port, url: expected.url };
            throw new PreviewError('This port already has a private publication. It will not be replaced by this session.');
          }
          // Mark before invoking Serve: a failed or cancelled command may still
          // have applied its configuration and must be undone before returning.
          publicationAttempted = true;
          owned.set(port, { url: `https://${hostname}:${port}/`, target });
          const next = structuredClone(config);
          (next.TCP ??= {})[String(port)] = { HTTPS: true };
          (next.Web ??= {})[`${hostname}:${port}`] = { Handlers: { '/': { Proxy: target } } };
          try { await serveConfig.write(next, etag); }
          catch (error) {
            if (['PREVIEW_CONFIG_CHANGED', 'PREVIEW_ETAG_REQUIRED', 'EACCES', 'EPERM'].includes(error?.code)) { publicationAttempted = false; owned.delete(port); }
            throw new PreviewError(`Private preview publication ${commandFailure(error)}. Retry after checking Tailscale.`, 503);
          }
          if (await listener() !== target) throw new Error('Preview listener changed during publication.');
          check();
          return { port, url: `https://${hostname}:${port}/` };
        }
        await wait(Math.min(pollIntervalMs, Math.max(1, deadline - now())), undefined, { signal });
      }
    } catch (error) {
      if (publicationAttempted) await unpublish(port);
      throw error;
    }
  }

  return {
    async open(portValue, { signal, checkOwnership = async () => true, expected } = {}) {
      const port = portNumber(portValue);
      if (opening.has(port) || stopping.has(port)) throw new Error('Preview publication or cleanup is already in progress for this port.');
      const controller = new AbortController();
      const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
      const record = { controller };
      opening.set(port, record);
      try {
        record.work = publish(port, { signal: combined, checkOwnership, expected });
        return await record.work;
      } finally { opening.delete(port); }
    },
    async stop(portValue, expected) {
      const port = portNumber(portValue);
      if (stopping.has(port)) return stopping.get(port);
      const pending = opening.get(port);
      pending?.controller.abort(new Error('Preview startup was cancelled.'));
      // Wait for any in-flight publication and its rollback before removing it.
      const work = (async () => {
        await pending?.work?.catch(() => {});
        await unpublish(port, expected?.url ? expected : owned.get(port));
        return { port, status: 'stopped' };
      })();
      stopping.set(port, work);
      try { return await work; } finally { stopping.delete(port); }
    },
  };
}

const serveConfigClient = createServeConfigClient();
const previews = createPreviewManager({ serveConfig: serveConfigClient });
export const openPreview = (port, options) => previews.open(port, options);
export const stopPreview = (port, expected) => previews.stop(port, expected);
export async function assertPreviewAvailable(port) {
  const { stdout } = await serveConfigClient.read();
  const config = parseServeStatus(stdout);
  if (config.TCP?.[String(port)] || Object.keys(config.Web || {}).some((host) => host.endsWith(`:${port}`))) {
    throw new Error('This port already has a private publication. It will not be replaced by this session.');
  }
}

// Administrator mappings authorize existing independently supervised services.
// This read-only path neither adopts a task process nor changes Serve config.
export function createWorkspacePreviewResolver({ readConfig, run = execFileAsync, httpFetch = globalThis.fetch, readListenerIdentity = listenerIdentity, canonicalPath = realpath } = {}) {
  return async (workspace, requestedPort) => {
    const workspaceId = workspace.id;
    let mappings;
    try { mappings = JSON.parse(await readConfig()); }
    catch { throw new PreviewError('Saved preview configuration could not be read. Ask the administrator to verify it.'); }
    if (!mappings || typeof mappings !== 'object' || Array.isArray(mappings)) throw new PreviewError('Saved preview configuration is malformed.');
    const saved = Object.hasOwn(mappings, workspaceId) ? mappings[workspaceId] : null;
    if (!saved) return null;
    let port;
    try { port = portNumber(saved.port); } catch { throw new PreviewError('Saved preview port is invalid.'); }
    if (!Number.isInteger(saved.port) || (saved.sourcePorts !== undefined && (!Array.isArray(saved.sourcePorts) || saved.sourcePorts.some((value) => !Number.isInteger(value) || value < 1024 || value > 65535)))) throw new PreviewError('Saved preview ports are malformed.');
    if (requestedPort !== undefined && ![port, ...(saved.sourcePorts || [])].includes(portNumber(requestedPort))) return null;
    const authorizedPorts = [port, ...(saved.sourcePorts || [])];
    if (Object.entries(mappings).some(([id, value]) => id !== workspaceId && [value?.port, ...(Array.isArray(value?.sourcePorts) ? value.sourcePorts : [])].some((value) => authorizedPorts.includes(value)))) throw new PreviewError('Saved preview ports are registered to multiple workspaces. Ask the administrator to resolve ownership.', 403);
    let config, hostname;
    try {
      const state = await run('tailscale', ['serve', 'status', '--json'], { timeout: 3000, maxBuffer: 1024 * 1024 });
      config = parseServeStatus(state.stdout);
      const host = await run('tailscale', ['status', '--json'], { timeout: 3000, maxBuffer: 1024 * 1024 });
      hostname = JSON.parse(host.stdout).Self?.DNSName?.replace(/\.$/, '');
      if (typeof hostname !== 'string' || !/^[a-z0-9.-]+\.ts\.net$/i.test(hostname)) throw new Error('Invalid hostname');
    } catch (error) {
      if (error instanceof PreviewError) throw error;
      throw new PreviewError(`Private preview status is unavailable (${commandFailure(error)}). Retry after checking Tailscale.`, 503);
    }
    const host = `${hostname}:${port}`, tcp = config.TCP?.[port], web = config.Web?.[host];
    if (!tcp || !web) throw new PreviewError('Saved private preview has expired. Ask the administrator to restore its publication.', 409);
    const handler = web.Handlers?.['/'];
    if (tcp.HTTPS !== true || Object.keys(tcp).length !== 1 || config.AllowFunnel?.[host] === true
      || !handler || Object.keys(handler).length !== 1 || Object.keys(web.Handlers).length !== 1) throw new PreviewError('Saved preview publication ownership is not private or cannot be verified.', 403);
    let target;
    try { target = new URL(handler.Proxy); } catch { throw new PreviewError('Saved preview target is invalid.', 403); }
    const permitted = [port, ...(saved.sourcePorts || [])];
    if (target.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(target.hostname) || !permitted.includes(Number(target.port))
      || target.username || target.password || target.pathname !== '/' || target.search || target.hash) throw new PreviewError('Saved preview target is not an authorized loopback service.', 403);
    const targetPort = Number(target.port);
    let listener, identities;
    try {
      const { stdout } = await run('ss', ['-ltnHp', `sport = :${targetPort}`], { timeout: 3000, maxBuffer: 1024 * 1024 });
      listener = loopbackTarget(stdout, targetPort);
      if (listener) identities = await verifySavedListener(stdout, targetPort, workspace, saved.listener, { readListenerIdentity, canonicalPath });
    } catch (error) { if (error instanceof PreviewError) throw error; throw new PreviewError('Saved preview listener privacy or permissions could not be verified.', 403); }
    if (!listener) throw new PreviewError('Development server is not running. Start its workspace service, then retry.', 404);
    if (listener !== target.origin) throw new PreviewError('Saved preview listener does not match its configured target.', 403);
    let response;
    try {
      response = await httpFetch(target.origin, { redirect: 'manual', signal: AbortSignal.timeout(2000) });
      if (response.status < 200 || response.status >= 500) throw new Error('Not ready');
    } catch { throw new PreviewError('Development server is starting or unavailable. Retry when it is ready.', 503); }
    finally { await response?.body?.cancel(); }
    // Readiness is asynchronous. Recheck the exact route and listener afterward.
    try {
      const state = await run('tailscale', ['serve', 'status', '--json'], { timeout: 3000, maxBuffer: 1024 * 1024 });
      const current = parseServeStatus(state.stdout);
      if (JSON.stringify(current.TCP?.[port]) !== JSON.stringify(tcp) || JSON.stringify(current.Web?.[host]) !== JSON.stringify(web)
        || current.AllowFunnel?.[host] === true) throw new PreviewError('Saved preview changed while readiness was checked. Retry to inspect the current service.');
      const { stdout } = await run('ss', ['-ltnHp', `sport = :${targetPort}`], { timeout: 3000, maxBuffer: 1024 * 1024 });
      if (loopbackTarget(stdout, targetPort) !== listener) throw new PreviewError('Development server changed while readiness was checked. Retry when it is ready.');
      const currentIdentities = await verifySavedListener(stdout, targetPort, workspace, saved.listener, { readListenerIdentity, canonicalPath });
      if (JSON.stringify(currentIdentities) !== JSON.stringify(identities)) throw new PreviewError('Saved preview listener process changed during readiness. Retry after verifying its service identity.', 403);
    } catch (error) {
      if (error instanceof PreviewError) throw error;
      throw new PreviewError('Saved preview could not be verified after readiness. Retry when it is ready.', 503);
    }
    let pathname = saved.path ?? '/';
    if (typeof pathname !== 'string' || !pathname.startsWith('/') || pathname.startsWith('//') || pathname.includes('\\')) throw new PreviewError('Saved preview path is invalid.');
    const url = new URL(`https://${host}/`); url.pathname = pathname;
    return { port, url: url.href, saved: true };
  };
}
