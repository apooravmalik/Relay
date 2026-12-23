// M5 local rehearsal: launch the REAL Relay PWA controller for a disposable tester identity.
//
// This runs pwa/server.mjs's createRelayServer from RELAY_M5_SOURCE (a clean clone of the commit under
// test) with exactly two rehearsal-only injections, both stated in docs/sprint/M5_REHEARSAL.md:
//
//  1. partitionOwnerUid = this uid. Access-key mode requires the partition file to be owned by root.
//     The rehearsal has no root, so the file is owned by the operator user instead. Every other
//     access-key startup check (mode, key file 0600, partition bound to /etc/machine-id, production-unit
//     refusal, no Tailscale login, no local-dev bypass) runs unchanged.
//  2. The Claude provider's child environment keeps the owner's real HOME, so the owner's normal,
//     per-user Claude Code installation and login are used as they are. The controller process itself
//     runs with HOME = the rehearsal's VM-side home, which it shares with the SSH helper (session store,
//     handoff locks, checkpoints, registry). Relay never reads Claude credential files, and neither does
//     this launcher; CLAUDE_CONFIG_DIR is never set.
//
// Everything else (workspaces, sessions, the Codex provider, cgroup execution scopes, auth) is the
// production code path. Listening and shutdown mirror startRelayServer().
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const source = process.env.RELAY_M5_SOURCE;
const ownerHome = process.env.RELAY_M5_OWNER_HOME;
if (!source || !path.isAbsolute(source)) throw new Error('RELAY_M5_SOURCE must be the absolute path of the checkout under test.');
if (!ownerHome || !path.isAbsolute(ownerHome)) throw new Error('RELAY_M5_OWNER_HOME must be the owner\'s absolute home directory.');

const { createRelayServer } = await import(pathToFileURL(path.join(source, 'pwa/server.mjs')).href);
const { createClaudeProvider } = await import(pathToFileURL(path.join(source, 'pwa/lib/providers/claude.mjs')).href);

const claudeEnv = { ...process.env, HOME: ownerHome };
for (const name of Object.keys(claudeEnv)) if (name.startsWith('RELAY_M5_')) delete claudeEnv[name];

const host = process.env.RELAY_PWA_HOST || '127.0.0.1';
const port = Number.parseInt(process.env.RELAY_PWA_PORT || '0', 10);
if (!['127.0.0.1', '::1'].includes(host)) throw new Error('RELAY_PWA_HOST must be loopback.');

let server;
try {
  server = createRelayServer({ partitionOwnerUid: process.getuid(), providers: { claude: createClaudeProvider({ env: claudeEnv }) } });
  await server.sessions.ready;
} catch (error) {
  console.error(error?.code === 'ACCESS_KEY_STARTUP_REFUSED' ? error.message : `Relay controller startup failed: ${error?.message || error}`);
  process.exit(1);
}
let shuttingDown = false;
const shutdown = () => {
  if (shuttingDown) return;
  shuttingDown = true;
  server.sessions.draining = true;
  server.close();
  const drain = setInterval(async () => {
    if (!server.sessions.active.size && !server.sessions.starting.size) { clearInterval(drain); await server.sessions.close(); process.exit(0); }
  }, 250);
};
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);
server.listen(port, host, () => {
  console.log(JSON.stringify({ event: 'relay_m5_controller_ready', host, port: server.address().port, pid: process.pid }));
});
