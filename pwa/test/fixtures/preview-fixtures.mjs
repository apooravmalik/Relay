import { createPreviewManager } from '../../lib/previews.mjs';

export function previewFixture(options = {}) {
  const calls = [], waits = [];
  let clock = 0;
  const manager = createPreviewManager({
    wait: async (ms, _, { signal }) => { signal.throwIfAborted(); clock += ms; waits.push(ms); },
    now: () => clock,
    httpFetch: async () => ({ status: 200 }),
    run: async (file, args) => {
      calls.push([file, args]);
      if (file === 'ss') return { stdout: 'LISTEN 0 511 127.0.0.1:3000 0.0.0.0:*\n' };
      if (args[0] === 'status') return { stdout: JSON.stringify({ Self: { DNSName: 'relay.example.ts.net.' } }) };
      return { stdout: '' };
    },
    ...options,
  });
  return { manager, calls, waits };
}
