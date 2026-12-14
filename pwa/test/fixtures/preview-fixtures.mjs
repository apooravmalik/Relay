import { createPreviewManager } from '../../lib/previews.mjs';

// Exercise the same ETag contract without changing the VM's real Serve config.
export function serveConfigFixture(run) {
  let config = {}, revision = 1;
  return {
    read: async () => ({ stdout: JSON.stringify(config), etag: String(revision) }),
    write: async (next, etag) => {
      if (etag !== String(revision)) throw Object.assign(new Error('Configuration changed'), { code: 'PREVIEW_CONFIG_CHANGED' });
      const added = Object.keys(next.TCP || {}).find((port) => !config.TCP?.[port]);
      const removed = Object.keys(config.TCP || {}).find((port) => !next.TCP?.[port]);
      config = structuredClone(next); revision++;
      if (added) {
        const web = Object.entries(next.Web).find(([host]) => host.endsWith(`:${added}`))[1];
        await run('tailscale', ['serve', `--https=${added}`, '--bg', '--yes', web.Handlers['/'].Proxy]);
      }
      if (removed) await run('tailscale', ['serve', `--https=${removed}`, '--yes', 'off']);
    },
  };
}

export function previewFixture(options = {}) {
  const calls = [], waits = [];
  let clock = 0;
  const run = options.run || (async (file, args) => {
    calls.push([file, args]);
    if (file === 'ss') return { stdout: 'LISTEN 0 511 127.0.0.1:3000 0.0.0.0:*\n' };
    if (args[0] === 'status') return { stdout: JSON.stringify({ Self: { DNSName: 'relay.example.ts.net.' } }) };
    return { stdout: '' };
  });
  const manager = createPreviewManager({
    wait: async (ms, _, { signal }) => { signal.throwIfAborted(); clock += ms; waits.push(ms); },
    now: () => clock,
    httpFetch: async () => ({ status: 200 }),
    serveConfig: serveConfigFixture(run),
    ...options, run,
  });
  return { manager, calls, waits };
}
