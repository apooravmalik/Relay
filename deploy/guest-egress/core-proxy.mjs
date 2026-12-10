#!/usr/bin/env node
// Restricted egress core proxy for the Firecracker test guest.
//
// Path: guest eth0 -> tap rlab0 -> netns relaylab -> front-relay.mjs
// (192.168.253.1:3128) -> this proxy (host netns, unix socket only).
//
// Rules:
//   - Listens ONLY on a unix socket path (--socket or PROXY_SOCKET). A TCP port,
//     a relative path or a numeric value is refused at startup.
//   - Accepts only "CONNECT host:443 HTTP/1.x". Any other method gets 405.
//   - The hostname must exactly match the allowlist (PROXY_ALLOWLIST, default
//     allowlist.txt next to this file): exact lowercase names, or "re:" lines
//     whose regex must be anchored with ^ and $. Denied hosts are logged and
//     never added automatically.
//   - The name is resolved on the host with dns.promises.lookup({ all: true }).
//     If ANY resolved address is in a denied range (DENIED_RANGES below, plus
//     every IPv6 address outside 2000::/3) the request is denied.
//   - The upstream socket connects to the vetted IP literal, never the name, so
//     a second DNS answer (rebinding) cannot change the target.
//   - Limits: 60 s idle, 30 min total, 32 concurrent connections, 10 s to send
//     the CONNECT header, 8 KiB header size, 10 s DNS and 10 s TCP connect.
//
// Log: one JSON line per connection to PROXY_LOG (--log):
//   { ts, conn, host, port, ips, group, decision, reason, bytes_up, bytes_down, ms }
// decision is the policy decision (allow|deny). For deny, reason is one of
// BAD_REQUEST, BAD_METHOD, BAD_PORT, NOT_ALLOWLISTED, RESOLVE_FAILED,
// PRIVATE_ADDRESS, CONCURRENCY_LIMIT, CLIENT_CLOSED. For allow, reason is how
// the tunnel ended: CLOSED, IDLE_TIMEOUT, TOTAL_TIMEOUT, UPSTREAM_CONNECT_FAILED,
// UPSTREAM_ERROR, CLIENT_ERROR, SHUTDOWN. Headers, paths and bodies are never
// logged; host is logged only when it is a syntactically valid DNS name, and
// is null for non-CONNECT requests.
//
// Log cap rule: before a line is appended, if the current file size plus the
// line would exceed 20 MiB, the file is renamed to "<log>.1" (replacing any
// older .1) and a new empty file is started. At most two files exist, each at
// most 20 MiB (40 MiB on disk in total). If the rename fails, the file is
// truncated to zero instead.
//
// Test hooks: createCoreProxyForTests() accepts an injected resolver and
// dialer. It refuses to run unless NODE_TEST_CONTEXT is set (node --test sets
// it). The production entry point (main below) and createCoreProxy() never
// accept hooks. Production deploys must not call createCoreProxyForTests.
import { appendFileSync, chmodSync, lstatSync, readFileSync, realpathSync, renameSync, statSync, truncateSync, unlinkSync } from 'node:fs';
import { lookup } from 'node:dns/promises';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';

export const DEFAULT_ALLOWLIST_FILE = fileURLToPath(new URL('./allowlist.txt', import.meta.url));
export const LOG_MAX_BYTES = 20 * 1024 * 1024;
export const DEFAULT_LIMITS = Object.freeze({
  maxConnections: 32,
  idleMs: 60_000,
  totalMs: 30 * 60_000,
  headerMs: 10_000,
  maxHeaderBytes: 8192,
  resolveMs: 10_000,
  connectMs: 10_000,
});
export const ALLOWED_PORT = 443;
const SOCKET_MODE = 0o660;

// ---------------------------------------------------------------------------
// Address parsing and CIDR matching (BigInt, no dependencies).

export function parseIPv4(text) {
  if (typeof text !== 'string') return null;
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
  if (!match) return null;
  let value = 0n;
  for (const part of match.slice(1)) {
    if (part.length > 1 && part[0] === '0') return null;
    const octet = Number(part);
    if (octet > 255) return null;
    value = (value << 8n) | BigInt(octet);
  }
  return value;
}

export function parseIPv6(text) {
  if (typeof text !== 'string') return null;
  let s = text.toLowerCase();
  const zone = s.indexOf('%');
  if (zone !== -1) s = s.slice(0, zone);
  if (!net.isIPv6(s)) return null;
  const lastColon = s.lastIndexOf(':');
  const tail = s.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = parseIPv4(tail);
    if (v4 === null) return null;
    s = `${s.slice(0, lastColon + 1)}${(v4 >> 16n).toString(16)}:${(v4 & 0xffffn).toString(16)}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  let words;
  if (halves.length === 1) {
    words = head;
  } else {
    const rest = halves[1] ? halves[1].split(':') : [];
    const fill = 8 - head.length - rest.length;
    if (fill < 1) return null;
    words = [...head, ...Array(fill).fill('0'), ...rest];
  }
  if (words.length !== 8) return null;
  let value = 0n;
  for (const word of words) {
    if (!/^[0-9a-f]{1,4}$/.test(word)) return null;
    value = (value << 16n) | BigInt(parseInt(word, 16));
  }
  return value;
}

// Returns { family: 4|6, value: bigint } or null.
export function parseAddress(text) {
  const v4 = parseIPv4(text);
  if (v4 !== null) return { family: 4, value: v4 };
  const v6 = parseIPv6(text);
  if (v6 !== null) return { family: 6, value: v6 };
  return null;
}

export function parseCidr(text, name = text) {
  const slash = text.lastIndexOf('/');
  if (slash === -1) throw new Error(`CIDR needs a prefix length: ${text}`);
  const address = parseAddress(text.slice(0, slash));
  const bitsText = text.slice(slash + 1);
  if (!address || !/^\d{1,3}$/.test(bitsText)) throw new Error(`Invalid CIDR: ${text}`);
  const bits = Number(bitsText);
  const width = address.family === 4 ? 32 : 128;
  if (bits > width) throw new Error(`Invalid CIDR prefix: ${text}`);
  const shift = BigInt(width - bits);
  return Object.freeze({ name, cidr: text, family: address.family, bits, base: (address.value >> shift) << shift });
}

export function cidrContains(range, address) {
  if (!address || address.family !== range.family) return false;
  const shift = BigInt((range.family === 4 ? 32 : 128) - range.bits);
  return (address.value >> shift) === (range.base >> shift);
}

const V4_DENIED = [
  ['0.0.0.0/8', 'this-network'],
  ['127.0.0.0/8', 'loopback'],
  ['10.0.0.0/8', 'private'],
  ['172.16.0.0/12', 'private'],
  ['192.168.0.0/16', 'private'],
  ['100.64.0.0/10', 'cgnat-tailscale'],
  ['169.254.0.0/16', 'link-local-metadata'],
  ['224.0.0.0/4', 'multicast'],
  ['240.0.0.0/4', 'reserved-broadcast'],
  // Extra special-purpose ranges that are never valid public targets.
  ['192.0.0.0/24', 'ietf-protocol'],
  ['192.0.2.0/24', 'documentation'],
  ['198.18.0.0/15', 'benchmarking'],
  ['198.51.100.0/24', 'documentation'],
  ['203.0.113.0/24', 'documentation'],
];

const V6_DENIED = [
  ['::1/128', 'loopback'],
  ['::/128', 'unspecified'],
  ['fc00::/7', 'unique-local'],
  ['fe80::/10', 'link-local'],
  ['ff00::/8', 'multicast'],
  ['fd7a:115c:a1e0::/48', 'tailnet'],
  // Extra special-purpose ranges.
  ['::/96', 'ipv4-compatible'],
  ['100::/64', 'discard'],
  ['2001::/32', 'teredo'],
  ['2001:db8::/32', 'documentation'],
  ['fec0::/10', 'site-local'],
  ['64:ff9b:1::/48', 'nat64-local'],
];

// IPv6 encodings that embed an IPv4 address: IPv4-mapped (::ffff:0:0/96),
// NAT64 well-known prefix (64:ff9b::/96) and 6to4 (2002::/16).
function embeddedV4Ranges([cidr, name]) {
  const range = parseCidr(cidr);
  return [
    parseCidr(`${formatV6((0xffffn << 32n) | range.base)}/${96 + range.bits}`, `${name} (ipv4-mapped)`),
    parseCidr(`${formatV6((0x64ff9bn << 96n) | range.base)}/${96 + range.bits}`, `${name} (nat64)`),
    parseCidr(`${formatV6((0x2002n << 112n) | (range.base << 80n))}/${16 + range.bits}`, `${name} (6to4)`),
  ];
}

function formatV6(value) {
  const words = [];
  for (let index = 7; index >= 0; index -= 1) words.push(((value >> BigInt(index * 16)) & 0xffffn).toString(16));
  return words.join(':');
}

export const DENIED_RANGES = Object.freeze([
  ...V4_DENIED.map(([cidr, name]) => parseCidr(cidr, name)),
  ...V6_DENIED.map(([cidr, name]) => parseCidr(cidr, name)),
  ...V4_DENIED.flatMap(embeddedV4Ranges),
]);
const GLOBAL_UNICAST_V6 = parseCidr('2000::/3', 'global-unicast');

// Returns the name of the denied range an address falls in, or null when the
// address is an acceptable public target. Unparseable input is denied.
export function deniedRangeFor(text) {
  const address = parseAddress(text);
  if (!address) return 'unparseable';
  for (const range of DENIED_RANGES) {
    if (cidrContains(range, address)) return range.name;
  }
  if (address.family === 6 && !cidrContains(GLOBAL_UNICAST_V6, address)) return 'non-global-ipv6';
  return null;
}

// ---------------------------------------------------------------------------
// Allowlist.

const LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const HOSTNAME_PATTERN = new RegExp(`^(?=.{1,253}$)${LABEL}(?:\\.${LABEL})+$`);

export function isValidHostname(host) {
  return typeof host === 'string' && HOSTNAME_PATTERN.test(host) && !/^[\d.]+$/.test(host);
}

// Format: one entry per line. "# ..." lines and blank lines are ignored.
// "[name]" starts a group used in the log. "re:<regex>" lines are regexes that
// must start with ^ and end with $. Other lines are exact lowercase hostnames.
export function parseAllowlist(text) {
  const exact = new Map();
  const patterns = [];
  let group = 'default';
  String(text).split('\n').forEach((raw, index) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    const where = `allowlist line ${index + 1}`;
    const section = /^\[([a-z0-9_-]+)\]$/.exec(line);
    if (section) { group = section[1]; return; }
    if (line.startsWith('re:')) {
      const source = line.slice(3);
      if (!source.startsWith('^') || !source.endsWith('$')) throw new Error(`${where}: regex must be anchored with ^ and $.`);
      patterns.push({ re: new RegExp(source), source, group });
      return;
    }
    if (!isValidHostname(line)) throw new Error(`${where}: not a lowercase hostname: ${JSON.stringify(line)}`);
    exact.set(line, group);
  });
  return { exact, patterns };
}

export function loadAllowlist(file = DEFAULT_ALLOWLIST_FILE) {
  return parseAllowlist(readFileSync(file, 'utf8'));
}

// Returns the group name when host is allowed, otherwise null.
export function matchAllowlist(allowlist, host) {
  if (!isValidHostname(host)) return null;
  if (allowlist.exact.has(host)) return allowlist.exact.get(host);
  for (const { re, group } of allowlist.patterns) {
    if (re.test(host)) return group;
  }
  return null;
}

// ---------------------------------------------------------------------------
// JSON-line logger with a size cap (see "Log cap rule" at the top).

export function createJsonLineLogger({ file, maxBytes = LOG_MAX_BYTES, onError = defaultLogError } = {}) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) throw new Error('Proxy log path must be absolute.');
  let size = 0;
  try { size = statSync(file).size; } catch { size = 0; }
  const rotate = () => {
    try { renameSync(file, `${file}.1`); } catch { truncateSync(file, 0); }
    size = 0;
  };
  return {
    file,
    write(record) {
      const line = `${JSON.stringify(record)}\n`;
      const bytes = Buffer.byteLength(line);
      try {
        if (size > 0 && size + bytes > maxBytes) rotate();
        appendFileSync(file, line, { mode: 0o640 });
        size += bytes;
      } catch (error) {
        onError(error);
      }
    },
  };
}

function defaultLogError(error) {
  process.stderr.write(`${JSON.stringify({ event: 'proxy_log_write_failed', code: error.code || 'ERROR' })}\n`);
}

// ---------------------------------------------------------------------------
// Proxy.

const STATUS_TEXT = { 200: 'Connection Established', 400: 'Bad Request', 403: 'Forbidden', 405: 'Method Not Allowed', 408: 'Request Timeout', 431: 'Request Header Fields Too Large', 502: 'Bad Gateway', 503: 'Service Unavailable' };
const DENY_STATUS = { BAD_REQUEST: 400, BAD_METHOD: 405, BAD_PORT: 403, NOT_ALLOWLISTED: 403, PRIVATE_ADDRESS: 403, RESOLVE_FAILED: 502, CONCURRENCY_LIMIT: 503 };

function statusLine(status) {
  return `HTTP/1.1 ${status} ${STATUS_TEXT[status]}\r\n`;
}

function withTimeout(promise, ms, code) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error(code), { code })), ms); }),
  ]).finally(() => clearTimeout(timer));
}

async function productionResolve(host) {
  return lookup(host, { all: true, verbatim: true });
}

function productionDial(ip, port) {
  return net.connect({ host: ip, port, allowHalfOpen: true });
}

function parseRequestLine(header) {
  const line = header.slice(0, header.indexOf('\r\n') === -1 ? header.length : header.indexOf('\r\n'));
  const match = /^([A-Za-z]+) (\S+) HTTP\/1\.[01]$/.exec(line);
  if (!match) return { error: 'BAD_REQUEST' };
  const [, method, target] = match;
  if (method !== 'CONNECT') return { error: 'BAD_METHOD' };
  const colon = target.lastIndexOf(':');
  if (colon <= 0) return { error: 'BAD_REQUEST' };
  const portText = target.slice(colon + 1);
  if (!/^\d{1,5}$/.test(portText)) return { error: 'BAD_REQUEST' };
  const port = Number(portText);
  const rawHost = target.slice(0, colon).toLowerCase();
  const host = isValidHostname(rawHost) ? rawHost : null;
  if (port !== ALLOWED_PORT) return { error: 'BAD_PORT', host, port };
  if (!host) return { error: 'NOT_ALLOWLISTED', host: '<invalid>', port };
  return { host, port };
}

function buildCoreProxy({ allowlist, logger, limits = {} }, { resolve, dial }) {
  if (!allowlist || !(allowlist.exact instanceof Map)) throw new Error('allowlist is required (use loadAllowlist).');
  if (!logger || typeof logger.write !== 'function') throw new Error('logger is required (use createJsonLineLogger).');
  const config = { ...DEFAULT_LIMITS, ...limits };
  const runId = randomBytes(3).toString('hex');
  let counter = 0;
  const active = new Set();
  const server = net.createServer({ allowHalfOpen: true, pauseOnConnect: false });

  server.on('connection', (client) => {
    counter += 1;
    const started = Date.now();
    const record = { conn: `${runId}-${counter}`, host: null, port: null, ips: [], group: null, decision: 'deny', reason: null, bytes_up: 0, bytes_down: 0 };
    let upstream = null;
    let finished = false;
    const timers = [];
    const entry = { client, stop: (reason) => endTunnel(reason) };

    client.on('error', () => {});
    const finish = (reason) => {
      if (finished) return;
      finished = true;
      record.reason = record.reason || reason;
      for (const timer of timers) clearTimeout(timer);
      active.delete(entry);
      logger.write({ ts: new Date().toISOString(), conn: record.conn, host: record.host, port: record.port, ips: record.ips, group: record.group, decision: record.decision, reason: record.reason, bytes_up: record.bytes_up, bytes_down: record.bytes_down, ms: Date.now() - started });
    };
    const deny = (reason) => {
      record.decision = 'deny';
      const status = DENY_STATUS[reason];
      if (status && !client.destroyed) {
        // Drain (and discard) whatever the client still sends so its FIN is
        // seen and the socket closes; destroy it after 1 s regardless.
        client.removeAllListeners('data');
        client.resume();
        client.end(`${statusLine(status)}Connection: close\r\nContent-Length: 0\r\n\r\n`);
        setTimeout(() => client.destroy(), 1000);
      } else {
        client.destroy();
      }
      finish(reason);
    };
    const endTunnel = (reason) => {
      if (finished) return;
      record.reason = record.reason || reason;
      client.destroy();
      if (upstream) upstream.destroy();
      finish(reason);
    };

    if (active.size >= config.maxConnections) { deny('CONCURRENCY_LIMIT'); return; }
    active.add(entry);

    // Phase 1: read the CONNECT header.
    let buffered = Buffer.alloc(0);
    const headerTimer = setTimeout(() => deny('BAD_REQUEST'), config.headerMs);
    timers.push(headerTimer);
    const onClose = () => { if (!upstream) finish('CLIENT_CLOSED'); };
    client.on('close', onClose);
    const onData = (chunk) => {
      buffered = Buffer.concat([buffered, chunk]);
      const end = buffered.indexOf('\r\n\r\n');
      if (end === -1) {
        if (buffered.length > config.maxHeaderBytes) { client.removeListener('data', onData); clearTimeout(headerTimer); deny('BAD_REQUEST'); }
        return;
      }
      client.removeListener('data', onData);
      client.pause();
      clearTimeout(headerTimer);
      if (end > config.maxHeaderBytes) { deny('BAD_REQUEST'); return; }
      const head = buffered.subarray(end + 4);
      const request = parseRequestLine(buffered.subarray(0, end).toString('latin1'));
      if (request.host !== undefined) record.host = request.host;
      if (request.port !== undefined) record.port = request.port;
      if (request.error) { deny(request.error); return; }
      authorize(request.host, request.port, head).catch(() => { if (!finished) deny('RESOLVE_FAILED'); });
    };
    client.on('data', onData);

    // Phase 2: allowlist, resolve, vet every address.
    async function authorize(host, port, head) {
      const group = matchAllowlist(allowlist, host);
      if (!group) { deny('NOT_ALLOWLISTED'); return; }
      record.group = group;
      let answers;
      try {
        answers = await withTimeout(Promise.resolve().then(() => resolve(host)), config.resolveMs, 'RESOLVE_TIMEOUT');
      } catch {
        if (!finished) deny('RESOLVE_FAILED');
        return;
      }
      if (finished) return;
      const ips = Array.isArray(answers) ? answers.map((answer) => (typeof answer === 'string' ? answer : answer && answer.address)).filter((ip) => typeof ip === 'string') : [];
      record.ips = ips;
      if (!ips.length) { deny('RESOLVE_FAILED'); return; }
      if (ips.some((ip) => deniedRangeFor(ip) !== null)) { deny('PRIVATE_ADDRESS'); return; }
      record.decision = 'allow';
      const ordered = [...ips.filter((ip) => parseIPv4(ip) !== null), ...ips.filter((ip) => parseIPv4(ip) === null)];
      connectUpstream(ordered, port, head);
    }

    // Phase 3: connect to a vetted IP literal (never the hostname) and splice.
    function connectUpstream(ips, port, head, index = 0) {
      if (finished) return;
      if (index >= ips.length) {
        record.reason = 'UPSTREAM_CONNECT_FAILED';
        client.resume();
        if (!client.destroyed) client.end(`${statusLine(502)}Connection: close\r\nContent-Length: 0\r\n\r\n`);
        setTimeout(() => client.destroy(), 1000);
        finish('UPSTREAM_CONNECT_FAILED');
        return;
      }
      const socket = dial(ips[index], port);
      const connectTimer = setTimeout(() => socket.destroy(), config.connectMs);
      const failed = () => { clearTimeout(connectTimer); socket.destroy(); connectUpstream(ips, port, head, index + 1); };
      socket.once('error', failed);
      socket.once('connect', () => {
        clearTimeout(connectTimer);
        socket.removeListener('error', failed);
        if (finished) { socket.destroy(); return; }
        splice(socket, head);
      });
    }

    function splice(socket, head) {
      upstream = socket;
      client.removeListener('close', onClose);
      const idleTimer = setTimeout(() => endTunnel('IDLE_TIMEOUT'), config.idleMs);
      timers.push(idleTimer, setTimeout(() => endTunnel('TOTAL_TIMEOUT'), config.totalMs));
      let closed = 0;
      const closedOne = (other) => () => {
        closed += 1;
        if (closed === 2) { finish('CLOSED'); return; }
        other.end();
        timers.push(setTimeout(() => other.destroy(), 5000));
      };
      upstream.on('error', () => endTunnel('UPSTREAM_ERROR'));
      client.on('error', () => endTunnel('CLIENT_ERROR'));
      upstream.on('close', closedOne(client));
      client.on('close', closedOne(upstream));
      client.on('data', (chunk) => { record.bytes_up += chunk.length; if (!finished) idleTimer.refresh(); });
      upstream.on('data', (chunk) => { record.bytes_down += chunk.length; if (!finished) idleTimer.refresh(); });
      client.write(`${statusLine(200)}\r\n`);
      if (head.length) { record.bytes_up += head.length; upstream.write(head); }
      client.pipe(upstream);
      upstream.pipe(client);
      client.resume();
    }
  });

  return {
    server,
    get activeConnections() { return active.size; },
    async listen(socketPath) {
      if (typeof socketPath !== 'string' || !path.isAbsolute(socketPath) || /^\d+$/.test(socketPath)) {
        throw new Error('Core proxy listens only on an absolute unix socket path; TCP is refused.');
      }
      try {
        const existing = lstatSync(socketPath);
        if (!existing.isSocket()) throw new Error(`Refusing to replace non-socket file at ${socketPath}.`);
        unlinkSync(socketPath);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      await new Promise((resolveListen, rejectListen) => {
        server.once('error', rejectListen);
        server.listen({ path: socketPath }, () => { server.removeListener('error', rejectListen); resolveListen(); });
      });
      if (typeof server.address() !== 'string') { server.close(); throw new Error('Core proxy bound to something other than a unix socket.'); }
      chmodSync(socketPath, SOCKET_MODE);
      return socketPath;
    },
    async close() {
      for (const entry of [...active]) entry.stop('SHUTDOWN');
      await new Promise((resolveClose) => server.close(() => resolveClose()));
    },
  };
}

const HOOK_KEYS = ['resolve', 'dial', 'resolver', 'lookup'];

// Production factory: real DNS, real dialer. Hooks are refused.
export function createCoreProxy(options = {}) {
  for (const key of HOOK_KEYS) {
    if (key in options) throw new Error(`createCoreProxy does not accept "${key}"; test hooks exist only in createCoreProxyForTests.`);
  }
  return buildCoreProxy(options, { resolve: productionResolve, dial: productionDial });
}

// Test-only factory. Refuses to run outside the node --test runner.
export function createCoreProxyForTests(options = {}, { resolve = productionResolve, dial = productionDial } = {}) {
  if (!process.env.NODE_TEST_CONTEXT) throw new Error('createCoreProxyForTests is only available under node --test.');
  return buildCoreProxy(options, { resolve, dial });
}

// ---------------------------------------------------------------------------
// CLI: node core-proxy.mjs --socket <path> --log <path> [--allowlist <path>]
// Env fallbacks: PROXY_SOCKET, PROXY_LOG, PROXY_ALLOWLIST.

export function parseCoreArgs(argv, env = process.env) {
  const options = { socket: env.PROXY_SOCKET, log: env.PROXY_LOG, allowlist: env.PROXY_ALLOWLIST || DEFAULT_ALLOWLIST_FILE };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (!['--socket', '--log', '--allowlist'].includes(flag) || value === undefined) throw new Error(`Unknown or incomplete argument: ${flag}`);
    options[flag.slice(2)] = value;
    index += 1;
  }
  if (!options.socket) throw new Error('PROXY_SOCKET (or --socket) is required.');
  if (!options.log) throw new Error('PROXY_LOG (or --log) is required.');
  return options;
}

async function main() {
  let options;
  try {
    options = parseCoreArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${JSON.stringify({ event: 'core_proxy_refused', message: error.message })}\n`);
    process.exit(2);
  }
  try {
    const proxy = createCoreProxy({ allowlist: loadAllowlist(options.allowlist), logger: createJsonLineLogger({ file: options.log }) });
    await proxy.listen(options.socket);
    process.stdout.write(`${JSON.stringify({ event: 'core_proxy_listening', socket: options.socket, allowlist: options.allowlist })}\n`);
    const stop = () => {
      proxy.close().finally(() => {
        try { unlinkSync(options.socket); } catch {}
        process.exit(0);
      });
    };
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
  } catch (error) {
    process.stderr.write(`${JSON.stringify({ event: 'core_proxy_refused', message: error.message })}\n`);
    process.exit(2);
  }
}

function isMain() {
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
}

if (isMain()) main();
