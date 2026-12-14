#!/usr/bin/env node
// Read-only V1.4 recovery diagnosis. Safe to run while the controller is up.
//   node deploy/relay-v14-diagnose.mjs [--state DIR] [--unit relay-pwa.service | --base CGROUP_DIR] [--json]
// It never edits SQLite, signals a process, or creates/removes a cgroup. Run it as the service user
// (e.g. `sudo -u relay`) so permission findings match the controller. Output contains ids, states,
// counts and reason codes only: no prompts, events, tokens or paths outside the cgroup tree.
import path from 'node:path';
import { homedir } from 'node:os';
import { diagnose, summarize } from '../pwa/lib/recovery-diagnose.mjs';
import { ExecutionScopes } from '../pwa/lib/execution-scope.mjs';

const args = process.argv.slice(2);
const option = (name) => { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined; };
const root = process.env.RELAY_CGROUP_ROOT || '/sys/fs/cgroup';
const unit = option('--unit');
const baseDirectory = option('--base') || (unit ? path.join(root, 'system.slice', unit) : null);
const stateDirectory = option('--state') || process.env.RELAY_CONTROLLER_STATE_DIR || path.join(homedir(), '.relay-v0/controller');
try {
  const report = await diagnose({ stateDirectory, scopes: new ExecutionScopes({ root, baseDirectory }), caller: { uid: process.getuid?.(), euid: process.geteuid?.() } });
  console.log(args.includes('--json') ? JSON.stringify(report, null, 2) : summarize(report));
  process.exitCode = report.sessions.some((session) => !session.verdict.stopped) ? 2 : 0;
} catch (error) {
  console.error(`diagnosis failed: ${typeof error?.code === 'string' ? error.code : 'unexpected error'}`);
  process.exitCode = 1;
}
