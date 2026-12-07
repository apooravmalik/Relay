import { execFile } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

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

// Dev servers are launched by Codex inside the task's execution scope. This
// manager only checks readiness and publishes them; task cleanup owns processes.
export function createPreviewManager({
  run = execFileAsync, wait = sleep, httpFetch = globalThis.fetch,
  initialDelayMs = 1000, pollIntervalMs = 1000, startupTimeoutMs = 60000,
  requestTimeoutMs = 2000, now = () => Date.now(),
} = {}) {
  const opening = new Map();
  const unpublish = (port) => run('tailscale', ['serve', `--https=${port}`, '--yes', 'off'], { timeout: 3000 });

  async function publish(port, { signal, checkOwnership }) {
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
          const hostname = JSON.parse(stdout).Self?.DNSName?.replace(/\.$/, '');
          if (!hostname) throw new Error("Relay could not determine this VM's Tailnet hostname.");
          if (await listener() !== target) { successes = 0; continue; }
          // Mark before invoking Serve: a failed or cancelled command may still
          // have applied its configuration and must be undone before returning.
          publicationAttempted = true;
          await command('tailscale', ['serve', `--https=${port}`, '--bg', '--yes', target]);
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
    async open(portValue, { signal, checkOwnership = async () => true } = {}) {
      const port = portNumber(portValue);
      if (opening.has(port)) throw new Error('Preview publication is already in progress for this port.');
      const controller = new AbortController();
      const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
      const record = { controller };
      opening.set(port, record);
      try {
        record.work = publish(port, { signal: combined, checkOwnership });
        return await record.work;
      } finally { opening.delete(port); }
    },
    async stop(portValue) {
      const port = portNumber(portValue);
      const pending = opening.get(port);
      pending?.controller.abort(new Error('Preview startup was cancelled.'));
      // Wait for any in-flight publication and its rollback before removing it.
      await pending?.work?.catch(() => {});
      await unpublish(port);
      return { port, status: 'stopped' };
    },
  };
}

const previews = createPreviewManager();
export const openPreview = (port, options) => previews.open(port, options);
export const stopPreview = (port) => previews.stop(port);
export async function assertPreviewAvailable(port) {
  const { stdout } = await execFileAsync('tailscale', ['serve', 'status', '--json'], { timeout: 3000, maxBuffer: 1024 * 1024 });
  const config = JSON.parse(stdout);
  if (config.TCP?.[String(port)] || Object.keys(config.Web || {}).some((host) => host.endsWith(`:${port}`))) {
    throw new Error('This port already has a private publication. It will not be replaced by this session.');
  }
}
