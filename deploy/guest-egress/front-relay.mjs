#!/usr/bin/env node
// Front relay for the Firecracker test guest egress path.
//
// Runs inside netns relaylab and listens on FRONT_LISTEN (default
// 192.168.253.1:3128). Every accepted TCP connection is piped byte for byte to
// the core proxy unix socket (PROXY_SOCKET). It has no policy of its own: all
// checks and logging happen in core-proxy.mjs. Its only logic is a connection
// cap (FRONT_MAX_CONNECTIONS, default 64). The cap is set above the core
// proxy's 32 so that excess connections normally reach the core proxy and are
// logged there as CONCURRENCY_LIMIT; this cap is only a file-descriptor backstop.
//
// Startup refuses (exit 2) unless the listen address is an IPv4 host address
// inside 192.168.253.0/24 and is one of the two host addresses of its /30 (.1/.2,
// .5/.6, ...; network and broadcast addresses are refused). That rules out loopback, wildcard, other private and public
// addresses, IPv6 and hostnames.
import net from 'node:net';
import path from 'node:path';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { cidrContains, parseCidr, parseIPv4 } from './core-proxy.mjs';

export const DEFAULT_FRONT_LISTEN = '192.168.253.1:3128';
// One /30 per guest slot (relay-admin): only the two host addresses of a /30 inside the lab /24 are accepted.
export const FRONT_NETWORK = parseCidr('192.168.253.0/24', 'relay-lab-links');
export const DEFAULT_FRONT_MAX_CONNECTIONS = 64;

export class FrontListenRefused extends Error {
  constructor(message) {
    super(message);
    this.code = 'FRONT_LISTEN_REFUSED';
  }
}

// Returns { host, port } or throws FrontListenRefused.
export function parseFrontListen(value = DEFAULT_FRONT_LISTEN) {
  const match = /^(\d{1,3}(?:\.\d{1,3}){3}):(\d{1,5})$/.exec(String(value));
  if (!match) throw new FrontListenRefused(`FRONT_LISTEN must be <ipv4>:<port> inside 192.168.253.0/24, got ${JSON.stringify(String(value))}.`);
  const [, host, portText] = match;
  const parsed = parseIPv4(host);
  const port = Number(portText);
  if (parsed === null) throw new FrontListenRefused(`FRONT_LISTEN host is not a valid IPv4 address: ${host}.`);
  if (!cidrContains(FRONT_NETWORK, { family: 4, value: parsed })) throw new FrontListenRefused(`FRONT_LISTEN host ${host} is outside 192.168.253.0/24.`);
  const hostPart = parsed & 3n;
  if (hostPart === 0n || hostPart === 3n) throw new FrontListenRefused(`FRONT_LISTEN host ${host} is the network or broadcast address of its /30.`);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new FrontListenRefused(`FRONT_LISTEN port must be 1-65535, got ${portText}.`);
  return { host, port };
}

function buildFrontRelay({ host, port }, { socketPath, maxConnections = DEFAULT_FRONT_MAX_CONNECTIONS }) {
  if (typeof socketPath !== 'string' || !path.isAbsolute(socketPath)) throw new Error('PROXY_SOCKET must be an absolute unix socket path.');
  const active = new Set();
  const server = net.createServer({ allowHalfOpen: true }, (client) => {
    client.on('error', () => {});
    if (active.size >= maxConnections) { client.destroy(); return; }
    active.add(client);
    const core = net.connect({ path: socketPath, allowHalfOpen: true });
    core.on('error', () => { client.destroy(); core.destroy(); });
    client.on('error', () => { client.destroy(); core.destroy(); });
    let closed = 0;
    const closedOne = (other) => () => {
      closed += 1;
      if (closed === 2) { active.delete(client); return; }
      other.end();
      setTimeout(() => other.destroy(), 5000).unref();
    };
    client.on('close', closedOne(core));
    core.on('close', closedOne(client));
    client.pipe(core);
    core.pipe(client);
  });
  return {
    server,
    get activeConnections() { return active.size; },
    async listen() {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen({ host, port, exclusive: true }, () => { server.removeListener('error', reject); resolve(); });
      });
      return server.address();
    },
    async close() {
      for (const socket of active) socket.destroy();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

// Production factory: the listen address is always validated.
export function createFrontRelay({ listen = DEFAULT_FRONT_LISTEN, socketPath, maxConnections } = {}) {
  return buildFrontRelay(parseFrontListen(listen), { socketPath, maxConnections });
}

// Test-only factory: binds an arbitrary address (for example 127.0.0.1:0)
// because 192.168.253.1 does not exist on test machines. Refuses to run
// outside node --test. The CLI never calls it.
export function createFrontRelayForTests({ host = '127.0.0.1', port = 0, socketPath, maxConnections } = {}) {
  if (!process.env.NODE_TEST_CONTEXT) throw new Error('createFrontRelayForTests is only available under node --test.');
  return buildFrontRelay({ host, port }, { socketPath, maxConnections });
}

async function main() {
  try {
    const maxText = process.env.FRONT_MAX_CONNECTIONS;
    const maxConnections = maxText === undefined || maxText === '' ? DEFAULT_FRONT_MAX_CONNECTIONS : Number(maxText);
    if (!Number.isInteger(maxConnections) || maxConnections < 1 || maxConnections > 1024) throw new Error('FRONT_MAX_CONNECTIONS must be an integer 1-1024.');
    const relay = createFrontRelay({ listen: process.env.FRONT_LISTEN || DEFAULT_FRONT_LISTEN, socketPath: process.env.PROXY_SOCKET, maxConnections });
    const address = await relay.listen();
    process.stdout.write(`${JSON.stringify({ event: 'front_relay_listening', address: `${address.address}:${address.port}`, socket: process.env.PROXY_SOCKET })}\n`);
    const stop = () => { relay.close().finally(() => process.exit(0)); };
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
  } catch (error) {
    process.stderr.write(`${JSON.stringify({ event: 'front_relay_refused', code: error.code || 'ERROR', message: error.message })}\n`);
    process.exit(2);
  }
}

function isMain() {
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
}

if (isMain()) main();
