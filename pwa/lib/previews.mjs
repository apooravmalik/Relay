import { execFile, spawn } from 'node:child_process';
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

export function createPreviewManager({ run = execFileAsync, wait = sleep, attempts = 30 } = {}) {
  async function tailnetHost() {
    const { stdout } = await run('tailscale', ['status', '--json']);
    const hostname = JSON.parse(stdout).Self?.DNSName?.replace(/\.$/, '');
    if (!hostname) throw new Error('Relay could not determine this VM\'s Tailnet hostname.');
    return hostname;
  }

  return {
    async open(portValue) {
      const port = portNumber(portValue);
      let target;
      for (let attempt = 0; attempt < attempts; attempt += 1) {
        const { stdout } = await run('ss', ['-ltnH', `sport = :${port}`]);
        target = loopbackTarget(stdout, port);
        if (target) break;
        if (attempt + 1 < attempts) await wait(1000);
      }
      if (!target) throw new Error(`Nothing is listening privately on localhost:${port}. Start the development server on the VM first.`);
      await run('tailscale', ['serve', `--https=${port}`, '--bg', '--yes', target]);
      return { port, url: `https://${await tailnetHost()}:${port}/` };
    },
    async stop(portValue) {
      const port = portNumber(portValue);
      await run('tailscale', ['serve', `--https=${port}`, '--yes', 'off']);
      return { port, status: 'stopped' };
    },
  };
}

const previews = createPreviewManager();
export const openPreview = (port) => previews.open(port);
export const stopPreview = (port) => previews.stop(port);
export async function assertPreviewAvailable(port) {
  const { stdout } = await execFileAsync('tailscale', ['serve', 'status', '--json'], { timeout: 3000, maxBuffer: 1024 * 1024 });
  const config = JSON.parse(stdout);
  if (config.TCP?.[String(port)] || Object.keys(config.Web || {}).some((host) => host.endsWith(`:${port}`))) {
    throw new Error('This port already has a private publication. It will not be replaced by this session.');
  }
}

/**
 * Manages a Relay-owned development server process with polling-based HTTP
 * readiness detection, port-conflict protection, and idempotent cleanup.
 */
export function createDevServerPreviewManager({
  run = execFileAsync,
  spawnProcess = spawn,
  wait = sleep,
  httpFetch = globalThis.fetch,
  initialDelayMs = 1000,
  pollIntervalMs = 1000,
  startupTimeoutMs = 60000,
  requestTimeoutMs = 2000,
  now = () => Date.now(),
} = {}) {
  const instances = new Map();

  async function probePort(port) {
    try {
      const { stdout } = await run('ss', ['-ltnH', `sport = :${port}`]);
      return loopbackTarget(stdout, port);
    } catch (error) {
      if (error.message?.includes('is not private')) throw error;
      return null;
    }
  }

  return {
    get(id) {
      return instances.get(id) || null;
    },

    async start(id, { command, args = [], cwd, env, port: portValue, host = '127.0.0.1' } = {}) {
      const port = portNumber(portValue);
      if (host !== '127.0.0.1' && host !== '::1') {
        throw new Error(`Preview host must be a private loopback interface (127.0.0.1 or ::1), got ${host}.`);
      }
      if (instances.has(id)) {
        const existing = instances.get(id);
        if (['starting', 'checking', 'ready'].includes(existing.state)) {
          throw new Error(`Preview ${id} is already ${existing.state}.`);
        }
      }

      // Check for an unrelated listener on the requested port before launching.
      const existingTarget = await probePort(port);
      if (existingTarget) {
        throw new Error(`Port ${port} is already occupied by an unrelated process.`);
      }

      const expectedUrl = host === '::1' ? `http://[::1]:${port}` : `http://127.0.0.1:${port}`;
      const record = {
        id,
        state: 'starting',
        port,
        url: null,
        pid: null,
        error: null,
        cancelled: false,
        cleanupPromise: null,
        child: null,
        stdout: '',
        stderr: '',
        exitCode: null,
        exited: false,
      };
      instances.set(id, record);

      const child = spawnProcess(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
      record.child = child;
      record.pid = child.pid ?? null;

      child.stdout?.on('data', (chunk) => {
        if (record.stdout.length < 16384) record.stdout += String(chunk);
      });
      child.stderr?.on('data', (chunk) => {
        if (record.stderr.length < 16384) record.stderr += String(chunk);
      });
      child.once('exit', (code) => {
        record.exited = true;
        record.exitCode = code;
      });
      child.once('error', (err) => {
        record.exited = true;
        record.error = err.message;
      });

      const killOwnedProcess = async () => {
        if (record.cleanupPromise) return record.cleanupPromise;
        record.cleanupPromise = (async () => {
          if (record.state !== 'failed' && record.state !== 'stopped') {
            record.state = 'stopping';
          }
          if (record.child && !record.exited && record.pid != null) {
            try { record.child.kill('SIGTERM'); } catch {}
            // Give the owned process a brief moment to exit before SIGKILL.
            for (let i = 0; i < 10 && !record.exited; i++) await wait(50);
            if (!record.exited) {
              try { record.child.kill('SIGKILL'); } catch {}
            }
          }
          if (record.state === 'stopping') record.state = 'stopped';
        })();
        return record.cleanupPromise;
      };

      record.stop = async () => {
        record.cancelled = true;
        await killOwnedProcess();
        return { state: record.state, port: record.port, pid: record.pid };
      };

      try {
        // Wait 1 second after launching before beginning readiness checks.
        await wait(initialDelayMs);
        if (record.cancelled) {
          await killOwnedProcess();
          throw new Error('Preview startup was cancelled.');
        }

        record.state = 'checking';
        const deadline = now() + startupTimeoutMs;
        let consecutiveSuccesses = 0;

        while (now() <= deadline) {
          if (record.cancelled) {
            await killOwnedProcess();
            throw new Error('Preview startup was cancelled.');
          }
          if (record.exited) {
            const detail = record.stderr.trim() || record.stdout.trim() || record.error || `exit code ${record.exitCode}`;
            record.state = 'failed';
            record.error = `Development server exited before becoming ready (${detail}).`;
            await killOwnedProcess();
            throw new Error(record.error);
          }

          let ok = false;
          try {
            const res = await httpFetch(expectedUrl, { signal: AbortSignal.timeout(requestTimeoutMs) });
            if (res && res.status < 500) ok = true;
          } catch {
            ok = false;
          }

          if (ok) {
            consecutiveSuccesses += 1;
            if (consecutiveSuccesses >= 2) {
              record.state = 'ready';
              record.url = `${expectedUrl}/`;
              return { state: record.state, port: record.port, url: record.url, pid: record.pid };
            }
          } else {
            consecutiveSuccesses = 0;
          }

          if (now() + pollIntervalMs > deadline) break;
          await wait(pollIntervalMs);
        }

        record.state = 'failed';
        record.error = `Development server on port ${port} did not become ready within ${startupTimeoutMs}ms.`;
        await killOwnedProcess();
        throw new Error(record.error);
      } catch (err) {
        if (record.state !== 'stopped' && record.state !== 'failed') {
          record.state = 'failed';
          record.error = err.message;
        }
        await killOwnedProcess();
        throw err;
      }
    },

    async stop(id) {
      const record = instances.get(id);
      if (!record) return { state: 'stopped' };
      return record.stop();
    },
  };
}
