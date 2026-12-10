// Test-only "access key" login mode. Off unless RELAY_AUTH_MODE=access-key.
//
// Startup refuses unless the key file, partition file and environment all pass
// evaluateAccessKeyStartup(). Reasons carry codes and file paths only, never
// secret values.
//
// Partition binding: the partition file is JSON { "partition_id", "salt" } where
// partition_id = sha256 hex of UTF-8 (trimmed /etc/machine-id content + salt),
// with no separator. The file must be owned by root (uid 0) and must not be
// group- or world-writable. tools/make-partition-file.mjs writes it.
//
// Production-unit refusal: access-key mode must never run inside the production
// unit relay-pwa.service. Detection uses two independent signals:
//   1. RELAY_SYSTEMD_UNIT, set by the unit file (Environment=RELAY_SYSTEMD_UNIT=<unit>).
//      Refuse when it equals relay-pwa.service.
//   2. /proc/self/cgroup (injectable reader). Refuse when any line's path
//      contains relay-pwa.service. This also catches processes started from
//      inside the production unit's cgroup (for example a child of a session it
//      spawned) and units that do not set RELAY_SYSTEMD_UNIT. It is checked even
//      when RELAY_SYSTEMD_UNIT names another unit, so a wrong or copied env value
//      cannot mask the real cgroup. An unreadable cgroup file is not a refusal.
// INVOCATION_ID is not used: it proves systemd started the process but not
// which unit, and resolving it needs a D-Bus or journal query.
import { createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';

export const AUTH_MODE = 'access-key';
// Default (owner-header) mode: RELAY_AUTH_MODE unset, empty, or "owner".
export const OWNER_AUTH_MODE = 'owner';
export const KNOWN_AUTH_MODES = new Set(['', OWNER_AUTH_MODE, AUTH_MODE]);
export const PRODUCTION_UNIT = 'relay-pwa.service';
export const DEFAULT_CGROUP_FILE = '/proc/self/cgroup';
export const REQUIRED_PARTITION_UID = 0;
export const SESSION_COOKIE = '__Host-relay_test';
export const SESSION_TTL_SECONDS = 7200;
export const ACCESS_KEY_OWNER = 'access-key-test';
export const LOGIN_PATHS = new Set(['/login', '/login.html', '/login.js', '/login.css']);
export const DEFAULT_MACHINE_ID_FILE = '/etc/machine-id';

export const SCRYPT_LIMITS = Object.freeze({
  minN: 2 ** 14, maxN: 2 ** 17,
  minR: 8, maxR: 16,
  minP: 1, maxP: 4,
  minSaltBytes: 16,
  minHashBytes: 32, maxHashBytes: 64,
});
export const DEFAULT_SCRYPT = Object.freeze({ N: 2 ** 15, r: 8, p: 1, saltBytes: 16, hashBytes: 32 });
const MAX_KEY_LENGTH = 1024;
const RATE_WINDOW_MS = 60_000;
const RATE_MAX_ATTEMPTS = 5;
const MAX_LOCKOUT_MS = 15 * 60_000;
const MAX_SESSIONS = 32;
const MAX_TRACKED_CLIENTS = 4096;

const base64Pattern = /^[A-Za-z0-9+/]+={0,2}$/;

function scryptAsync(key, salt, length, params) {
  return new Promise((resolve, reject) => {
    scryptCallback(key, salt, length, { ...params, maxmem: 256 * params.N * params.r + 1024 * 1024 }, (error, derived) => error ? reject(error) : resolve(derived));
  });
}

function decodeBase64(value) {
  if (typeof value !== 'string' || !base64Pattern.test(value) || value.length % 4 !== 0) return null;
  return Buffer.from(value, 'base64');
}

function isPowerOfTwo(value) {
  return Number.isSafeInteger(value) && value > 1 && (value & (value - 1)) === 0;
}

// Parse scrypt$N$r$p$saltb64$hashb64. Returns { ok, record?, reasons }.
export function parseKeyRecord(text) {
  const reasons = [];
  const fail = (code, message) => ({ ok: false, reasons: [...reasons, { code, message }] });
  if (typeof text !== 'string') return fail('KEY_RECORD_MISSING', 'Access key record is empty.');
  const parts = text.trim().split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return fail('KEY_RECORD_FORMAT', 'Access key record must be scrypt$N$r$p$saltb64$hashb64.');
  const [, nText, rText, pText, saltText, hashText] = parts;
  if (![nText, rText, pText].every((value) => /^[1-9]\d{0,9}$/.test(value))) return fail('KEY_RECORD_FORMAT', 'scrypt parameters must be positive integers.');
  const N = Number(nText), r = Number(rText), p = Number(pText);
  const L = SCRYPT_LIMITS;
  if (!isPowerOfTwo(N) || N < L.minN || N > L.maxN) reasons.push({ code: 'KEY_RECORD_WEAK_PARAMS', message: `scrypt N must be a power of two between ${L.minN} and ${L.maxN}.` });
  if (r < L.minR || r > L.maxR) reasons.push({ code: 'KEY_RECORD_WEAK_PARAMS', message: `scrypt r must be between ${L.minR} and ${L.maxR}.` });
  if (p < L.minP || p > L.maxP) reasons.push({ code: 'KEY_RECORD_WEAK_PARAMS', message: `scrypt p must be between ${L.minP} and ${L.maxP}.` });
  const salt = decodeBase64(saltText);
  const hash = decodeBase64(hashText);
  if (!salt || salt.length < L.minSaltBytes) reasons.push({ code: 'KEY_RECORD_SALT', message: `Salt must be base64 of at least ${L.minSaltBytes} bytes.` });
  if (!hash || hash.length < L.minHashBytes || hash.length > L.maxHashBytes) reasons.push({ code: 'KEY_RECORD_HASH', message: `Hash must be base64 of ${L.minHashBytes}-${L.maxHashBytes} bytes.` });
  if (reasons.length) return { ok: false, reasons };
  return { ok: true, record: { N, r, p, salt, hash }, reasons: [] };
}

export async function hashAccessKey(key, { N = DEFAULT_SCRYPT.N, r = DEFAULT_SCRYPT.r, p = DEFAULT_SCRYPT.p, saltBytes = DEFAULT_SCRYPT.saltBytes, hashBytes = DEFAULT_SCRYPT.hashBytes } = {}) {
  if (typeof key !== 'string' || !key.length) throw new Error('Access key must be a non-empty string.');
  const salt = randomBytes(saltBytes);
  const hash = await scryptAsync(key.normalize('NFC'), salt, hashBytes, { N, r, p });
  const record = `scrypt$${N}$${r}$${p}$${salt.toString('base64')}$${hash.toString('base64')}`;
  if (!parseKeyRecord(record).ok) throw new Error('scrypt parameters are below the accepted minimums.');
  return record;
}

export async function verifyAccessKey(key, record) {
  const candidate = typeof key === 'string' && key.length > 0 && key.length <= MAX_KEY_LENGTH ? key.normalize('NFC') : '';
  // Always run scrypt so malformed input costs the same as a wrong key.
  const derived = await scryptAsync(candidate, record.salt, record.hash.length, { N: record.N, r: record.r, p: record.p });
  return timingSafeEqual(derived, record.hash) && candidate.length > 0;
}

export function partitionIdFor(machineId, salt) {
  return createHash('sha256').update(`${String(machineId).trim()}${salt}`, 'utf8').digest('hex');
}

function localDevEnabled(value) {
  return value !== undefined && value !== '' && value !== '0';
}

// Returns a reason when RELAY_AUTH_MODE is set to a value that is not a known mode.
export function authModeReason(env = {}) {
  const mode = env.RELAY_AUTH_MODE;
  if (mode === undefined || KNOWN_AUTH_MODES.has(mode)) return null;
  return { code: 'AUTH_MODE_UNKNOWN', message: 'RELAY_AUTH_MODE must be unset, empty, owner or access-key.' };
}

export function cgroupNamesProductionUnit(cgroup) {
  if (typeof cgroup !== 'string') return false;
  return cgroup.split('\n').some((line) => {
    const index = line.indexOf(':', line.indexOf(':') + 1);
    return index >= 0 && line.slice(index + 1).includes(PRODUCTION_UNIT);
  });
}

// Pure: no I/O. Inputs are snapshots read by loadAccessKeyStartup().
//   keyFile:       { path, mode, isFile, content } | { path, error } | null
//   partitionFile: { path, uid, mode, isFile, content } | { path, error } | null
//   machineId:     string | null
//   cgroup:        /proc/self/cgroup content | null (unreadable)
//   partitionOwnerUid: uid the partition file must be owned by (0; tests inject their own)
export function evaluateAccessKeyStartup({ env = {}, ownerLogin, allowLocalDevelopment = false, keyFile = null, partitionFile = null, machineId = null, cgroup = null, partitionOwnerUid = REQUIRED_PARTITION_UID } = {}) {
  const reasons = [];
  if (env.RELAY_AUTH_MODE !== AUTH_MODE) reasons.push(authModeReason(env) ?? { code: 'AUTH_MODE_NOT_ACCESS_KEY', message: 'RELAY_AUTH_MODE must be access-key.' });
  if (env.RELAY_SYSTEMD_UNIT === PRODUCTION_UNIT) reasons.push({ code: 'PRODUCTION_UNIT', message: 'Access-key mode must not run under the production unit.' });
  else if (cgroupNamesProductionUnit(cgroup)) reasons.push({ code: 'PRODUCTION_UNIT_CGROUP', message: 'Access-key mode must not run inside the production unit cgroup.' });
  if (env.RELAY_ALLOWED_TAILSCALE_LOGIN || ownerLogin) reasons.push({ code: 'TAILSCALE_LOGIN_SET', message: 'RELAY_ALLOWED_TAILSCALE_LOGIN must be unset in access-key mode.' });
  if (allowLocalDevelopment || localDevEnabled(env.RELAY_ALLOW_LOCAL_DEV)) reasons.push({ code: 'LOCAL_DEV_ENABLED', message: 'RELAY_ALLOW_LOCAL_DEV must not be enabled in access-key mode.' });

  let record = null;
  if (!env.RELAY_ACCESS_KEY_FILE) reasons.push({ code: 'KEY_FILE_UNSET', message: 'RELAY_ACCESS_KEY_FILE is required.' });
  else if (!keyFile || keyFile.error) reasons.push({ code: 'KEY_FILE_UNREADABLE', message: 'Access key file could not be read.' });
  else {
    if (!keyFile.isFile) reasons.push({ code: 'KEY_FILE_NOT_REGULAR', message: 'Access key file must be a regular file.' });
    if (typeof keyFile.mode !== 'number' || (keyFile.mode & 0o077) !== 0) reasons.push({ code: 'KEY_FILE_PERMISSIONS', message: 'Access key file must not grant group or world access (use mode 0600 or 0400).' });
    const parsed = parseKeyRecord(keyFile.content);
    if (parsed.ok) record = parsed.record;
    else reasons.push(...parsed.reasons);
  }

  if (!env.RELAY_TEST_PARTITION_FILE) reasons.push({ code: 'PARTITION_FILE_UNSET', message: 'RELAY_TEST_PARTITION_FILE is required.' });
  else if (!partitionFile || partitionFile.error) reasons.push({ code: 'PARTITION_FILE_MISSING', message: 'Partition file could not be read.' });
  else if (partitionFile.isFile !== true) reasons.push({ code: 'PARTITION_FILE_NOT_REGULAR', message: 'Partition file must be a regular file.' });
  else if (partitionFile.uid !== partitionOwnerUid) reasons.push({ code: 'PARTITION_FILE_OWNER', message: 'Partition file must be owned by root.' });
  else if (typeof partitionFile.mode !== 'number' || (partitionFile.mode & 0o022) !== 0) reasons.push({ code: 'PARTITION_FILE_WRITABLE', message: 'Partition file must not be group- or world-writable.' });
  else {
    let partition = null;
    try { partition = JSON.parse(partitionFile.content); } catch { /* reported below */ }
    if (!partition || typeof partition !== 'object' || Array.isArray(partition)) reasons.push({ code: 'PARTITION_FILE_INVALID', message: 'Partition file must be a JSON object.' });
    else if (typeof partition.partition_id !== 'string' || !/^[0-9a-f]{64}$/.test(partition.partition_id)) reasons.push({ code: 'PARTITION_ID_INVALID', message: 'Partition file must contain a lowercase hex sha256 partition_id.' });
    else if (typeof partition.salt !== 'string' || !partition.salt.length) reasons.push({ code: 'PARTITION_SALT_INVALID', message: 'Partition file must contain a non-empty salt string.' });
    else if (typeof machineId !== 'string' || !machineId.trim()) reasons.push({ code: 'MACHINE_ID_UNAVAILABLE', message: 'Machine ID could not be read.' });
    else if (partitionIdFor(machineId, partition.salt) !== partition.partition_id) reasons.push({ code: 'PARTITION_MISMATCH', message: 'Partition file is not bound to this machine.' });
  }
  return reasons.length ? { ok: false, reasons } : { ok: true, reasons: [], record };
}

function snapshotKeyFile(file) {
  if (!file) return null;
  try {
    const stats = statSync(file);
    return { path: file, mode: stats.mode & 0o777, isFile: stats.isFile(), content: stats.isFile() ? readFileSync(file, 'utf8') : '' };
  } catch (error) { return { path: file, error: error.code || 'READ_FAILED' }; }
}

function snapshotPartitionFile(file) {
  if (!file) return null;
  try {
    const stats = statSync(file);
    return { path: file, uid: stats.uid, mode: stats.mode & 0o777, isFile: stats.isFile(), content: stats.isFile() ? readFileSync(file, 'utf8') : '' };
  } catch (error) { return { path: file, error: error.code || 'READ_FAILED' }; }
}

function snapshotFile(file) {
  if (!file) return null;
  try { return { path: file, content: readFileSync(file, 'utf8') }; } catch (error) { return { path: file, error: error.code || 'READ_FAILED' }; }
}

export function defaultReadCgroup() {
  try { return readFileSync(DEFAULT_CGROUP_FILE, 'utf8'); } catch { return null; }
}

export class AccessKeyStartupError extends Error {
  constructor(reasons) {
    super(`Access-key mode refused to start: ${reasons.map((reason) => reason.code).join(', ')}.`);
    this.code = 'ACCESS_KEY_STARTUP_REFUSED';
    this.reasons = reasons;
  }
}

// Reads the files the checks need, then runs the pure evaluation.
// readCgroup and partitionOwnerUid are injectable for tests only.
export function loadAccessKeyStartup({ env = process.env, ownerLogin, allowLocalDevelopment, machineIdFile = DEFAULT_MACHINE_ID_FILE, readCgroup = defaultReadCgroup, partitionOwnerUid = REQUIRED_PARTITION_UID } = {}) {
  const machine = snapshotFile(machineIdFile);
  let cgroup = null;
  try { cgroup = readCgroup(); } catch { cgroup = null; }
  return evaluateAccessKeyStartup({
    env, ownerLogin, allowLocalDevelopment, partitionOwnerUid,
    keyFile: snapshotKeyFile(env.RELAY_ACCESS_KEY_FILE),
    partitionFile: snapshotPartitionFile(env.RELAY_TEST_PARTITION_FILE),
    machineId: machine && !machine.error ? machine.content : null,
    cgroup,
  });
}

export function parseCookies(header) {
  const cookies = new Map();
  if (typeof header !== 'string') return cookies;
  for (const pair of header.split(';')) {
    const index = pair.indexOf('=');
    if (index < 1) continue;
    const name = pair.slice(0, index).trim();
    if (!cookies.has(name)) cookies.set(name, pair.slice(index + 1).trim());
  }
  return cookies;
}

function tokenHash(token) {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export function defaultAuthLog(entry) {
  console.log(JSON.stringify(entry));
}

export class AccessKeyAuth {
  constructor({ record, now = Date.now, log = defaultAuthLog } = {}) {
    if (!record) throw new Error('Access key record is required.');
    this.record = record;
    this.now = now;
    this.log = log;
    this.sessions = new Map(); // sha256(token) -> expiresAt
    this.clients = new Map(); // client -> { attempts: number[], lockouts, lockedUntil, lastLockout }
    this.failures = 0;
  }

  emit(outcome, extra = {}) {
    this.prune();
    try { this.log({ event: 'relay_auth', outcome, active_sessions: this.sessions.size, failures_total: this.failures, ...extra, at: new Date(this.now()).toISOString() }); } catch { /* logging must not break auth */ }
  }

  prune() {
    const now = this.now();
    for (const [hash, expiresAt] of this.sessions) if (expiresAt <= now) this.sessions.delete(hash);
    if (this.clients.size > MAX_TRACKED_CLIENTS) {
      for (const [client, entry] of this.clients) if (entry.lockedUntil <= now && entry.attempts.every((time) => now - time >= RATE_WINDOW_MS)) this.clients.delete(client);
    }
  }

  // Returns { limited: false } after recording the attempt, or { limited: true, retryAfter } seconds.
  takeAttempt(client) {
    const now = this.now();
    let entry = this.clients.get(client);
    if (!entry) { entry = { attempts: [], lockouts: 0, lockedUntil: 0, lastLockout: 0 }; this.clients.set(client, entry); }
    if (entry.lockouts && now - entry.lastLockout > MAX_LOCKOUT_MS * 2) entry.lockouts = 0;
    if (entry.lockedUntil > now) return { limited: true, retryAfter: Math.ceil((entry.lockedUntil - now) / 1000) };
    entry.attempts = entry.attempts.filter((time) => now - time < RATE_WINDOW_MS);
    if (entry.attempts.length >= RATE_MAX_ATTEMPTS) {
      entry.lockouts++;
      entry.lastLockout = now;
      const windowRemaining = RATE_WINDOW_MS - (now - entry.attempts[0]);
      const backoff = Math.min(RATE_WINDOW_MS * 2 ** (entry.lockouts - 1), MAX_LOCKOUT_MS);
      entry.lockedUntil = now + Math.max(windowRemaining, backoff);
      return { limited: true, retryAfter: Math.ceil((entry.lockedUntil - now) / 1000) };
    }
    entry.attempts.push(now);
    return { limited: false };
  }

  // Returns { status: 'ok', cookie } | { status: 'denied' } | { status: 'limited', retryAfter }.
  async login(client, key) {
    const limit = this.takeAttempt(client);
    if (limit.limited) { this.emit('login_rate_limited', { retry_after_s: limit.retryAfter }); return { status: 'limited', retryAfter: limit.retryAfter }; }
    if (!await verifyAccessKey(key, this.record)) {
      this.failures++;
      this.emit('login_denied');
      return { status: 'denied' };
    }
    const entry = this.clients.get(client);
    if (entry) { entry.attempts = []; entry.lockouts = 0; }
    this.prune();
    if (this.sessions.size >= MAX_SESSIONS) {
      const oldest = [...this.sessions.entries()].sort((a, b) => a[1] - b[1])[0];
      this.sessions.delete(oldest[0]);
    }
    const token = randomBytes(32).toString('base64url');
    this.sessions.set(tokenHash(token), this.now() + SESSION_TTL_SECONDS * 1000);
    this.emit('login_ok');
    return { status: 'ok', cookie: `${SESSION_COOKIE}=${token}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${SESSION_TTL_SECONDS}` };
  }

  sessionHash(request) {
    const token = parseCookies(request.headers.cookie).get(SESSION_COOKIE);
    if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
    const hash = tokenHash(token);
    const expiresAt = this.sessions.get(hash);
    if (!expiresAt) return null;
    if (expiresAt <= this.now()) { this.sessions.delete(hash); return null; }
    return hash;
  }

  authenticated(request) {
    return Boolean(this.sessionHash(request));
  }

  logout(request) {
    const hash = this.sessionHash(request);
    if (hash) this.sessions.delete(hash);
    this.emit('logout');
    return this.clearCookie();
  }

  clearCookie() {
    return `${SESSION_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0`;
  }
}

// Returns null when access-key mode is off; throws AccessKeyStartupError if the
// mode value is unknown, or if access-key mode is on but unsafe.
export function createAccessKeyAuth({ env = process.env, ownerLogin, allowLocalDevelopment, machineIdFile, readCgroup, partitionOwnerUid, now, log } = {}) {
  const unknownMode = authModeReason(env);
  if (unknownMode) throw new AccessKeyStartupError([unknownMode]);
  if (env.RELAY_AUTH_MODE !== AUTH_MODE) return null;
  const result = loadAccessKeyStartup({ env, ownerLogin, allowLocalDevelopment, machineIdFile, readCgroup, partitionOwnerUid });
  if (!result.ok) throw new AccessKeyStartupError(result.reasons);
  const auth = new AccessKeyAuth({ record: result.record, now, log });
  auth.emit('startup');
  return auth;
}
