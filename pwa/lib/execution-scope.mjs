import { spawn } from 'node:child_process';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as realFs from 'node:fs/promises';
import { mkdir, readFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { SessionError } from './session-store.mjs';
import { RecoveryError } from './recovery-reasons.mjs';

const wrapper = fileURLToPath(new URL('../../relay_lib/session_scope_exec.py', import.meta.url));
const run = promisify(execFile);
export async function bootId() { return (await realFs.readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim(); }

export async function acquireLock(directory, name, { waitSeconds = 0 } = {}) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const mode = waitSeconds > 0 ? ['-w', String(waitSeconds)] : ['-n'];
  const child = spawn('flock', [...mode, path.join(directory, `${name}.lock`), 'sh', '-c', 'printf ready; cat >/dev/null'], { stdio: ['pipe', 'pipe', 'ignore'] });
  child.stdin.on('error', () => {});
  return new Promise((resolve, reject) => {
    const failed = () => reject(new SessionError('Workspace or controller is busy.', 409, 'WORKSPACE_BUSY'));
    child.once('error', failed); child.once('exit', failed);
    child.stdout.once('data', () => {
      let released = false;
      resolve({
        alive: () => !released && child.exitCode === null && child.signalCode === null,
        release: () => new Promise((done) => {
          released = true;
          if (child.exitCode !== null || child.signalCode !== null) return done();
          child.once('exit', done); child.stdin.end();
        }),
      });
    });
  });
}

const CGROUP2_SUPER_MAGIC = 0x63677270;
const DENIED = new Set(['EACCES', 'EPERM', 'EROFS']);
const GONE = new Set(['ENOENT', 'ENOTDIR']);
function classify(error, operation) {
  if (error instanceof SessionError) return error;
  return new RecoveryError(DENIED.has(error?.code) ? 'SCOPE_PERMISSION_DENIED' : 'SCOPE_IO_ERROR', { operation, errno: typeof error?.code === 'string' ? error.code : undefined });
}

export class ExecutionScopes {
  // `root` is the cgroup v2 mount point. `baseDirectory` pins the delegated parent
  // (tests, hybrid hosts); by default it is the controller's own cgroup. `fs` can be
  // replaced to exercise permission and race failures deterministically.
  constructor({ root = process.env.RELAY_CGROUP_ROOT || '/sys/fs/cgroup', baseDirectory = null, fs = realFs } = {}) {
    this.root = root; this.baseDirectory = baseDirectory; this.fs = fs;
  }
  async base() {
    if (this.baseDirectory) return this.baseDirectory;
    const entry = (await this.fs.readFile('/proc/self/cgroup', 'utf8')).split('\n').find((line) => line.startsWith('0::'));
    if (!entry) throw new SessionError('Linux cgroup v2 is required for task ownership.', 503);
    return path.resolve(this.root, `.${entry.slice(3)}`); // normalized: '0::/' must not yield a trailing slash
  }
  async available() {
    try { await this.fs.access(await this.base(), constants.W_OK); }
    catch { throw new SessionError('Task process tracking is not installed. Apply the documented cgroup delegation prerequisite.', 503, 'SCOPE_UNAVAILABLE'); }
  }
  async create(id) {
    await this.available();
    const directory = path.join(await this.base(), `relay-task-${id}`);
    await this.fs.mkdir(directory);
    await this.fs.access(path.join(directory, 'cgroup.kill'), constants.W_OK);
    const identity = await this.fs.stat(directory);
    // The record is persisted before any launcher exists; `phase` then advances to
    // 'launching' (a launcher may exist) and `armed` (Codex acknowledged initialize).
    return { id, directory, inode: String(identity.ino), bootId: await bootId(), phase: 'prepared' };
  }
  async populatedCount(scope) {
    try { return (await this.fs.readFile(path.join(scope.directory, 'cgroup.procs'), 'utf8')).split('\n').filter(Boolean).length; }
    catch { return undefined; }
  }
  // Non-mutating proof. Returns { stopped, proof, fenced } or throws a RecoveryError
  // whose code says exactly which piece of evidence is missing.
  async verify(scope, { sessionId } = {}) {
    if (!scope || typeof scope.directory !== 'string' || typeof scope.inode !== 'string' || typeof scope.bootId !== 'string') throw new RecoveryError('SCOPE_RECORD_INVALID');
    if (scope.bootId !== await bootId()) return { stopped: true, proof: 'host-boot-changed', fenced: true };
    const name = path.basename(scope.directory);
    const expected = sessionId ?? scope.id;
    if (!/^relay-task-[0-9a-f-]{36}$/.test(name) || (expected !== undefined && name !== `relay-task-${expected}`)) throw new RecoveryError('SCOPE_RECORD_INVALID');
    const base = await this.base();
    if (path.dirname(scope.directory) !== base) throw new RecoveryError('SCOPE_BASE_MISMATCH');
    let identity;
    try { identity = await this.fs.lstat(scope.directory); }
    catch (error) {
      if (!GONE.has(error?.code)) throw classify(error, 'inspect');
      // A control group can only be removed once it has no processes, and a removed
      // path cannot be joined. That is proof, provided the cgroup2 mount is really visible.
      let mount;
      try { mount = await this.fs.statfs(base); } catch { throw new RecoveryError('SCOPE_MOUNT_UNAVAILABLE'); }
      if (mount.type !== CGROUP2_SUPER_MAGIC) throw new RecoveryError('SCOPE_MOUNT_UNAVAILABLE');
      return { stopped: true, proof: 'cgroup-removed', fenced: true, scope: name };
    }
    if (!identity.isDirectory() || await this.fs.realpath(scope.directory) !== scope.directory || String(identity.ino) !== scope.inode) {
      throw new RecoveryError('SCOPE_IDENTITY_CHANGED', { inodeMatch: false });
    }
    let events;
    try { events = await this.fs.readFile(path.join(scope.directory, 'cgroup.events'), 'utf8'); }
    catch (error) { throw classify(error, 'inspect'); }
    const stopped = /^populated 0$/m.test(events);
    return { stopped, proof: 'verified-cgroup-membership', fenced: false, scope: name, ...(stopped ? {} : { populated: await this.populatedCount(scope) }) };
  }
  // Non-mutating: closing a scope needs write access to its delegated parent. Lets a bare
  // inspection report a permission problem instead of promising a fence that will fail.
  async canFence(scope) {
    try { await this.fs.access(path.dirname(scope.directory), constants.W_OK); }
    catch (error) { throw classify(error, 'remove'); }
  }
  // Atomic startup fence. rmdir succeeds only for an empty cgroup, and once the
  // directory is gone no launcher can ever join it (a racing join either lands first,
  // making rmdir fail with EBUSY, or fails with ENOENT/ENODEV). Identity is re-verified
  // immediately before, so a replaced cgroup is never removed.
  async fence(scope, { sessionId } = {}) {
    const evidence = await this.verify(scope, { sessionId });
    if (!evidence.stopped) throw new RecoveryError('SCOPE_POPULATED', { populated: await this.populatedCount(scope) });
    if (evidence.fenced) return evidence;
    try { await this.fs.rmdir(scope.directory); }
    catch (error) {
      if (GONE.has(error?.code)) return { ...evidence, proof: 'cgroup-removed', fenced: true };
      if (error?.code === 'EBUSY' || error?.code === 'ENOTEMPTY') {
        const again = await this.verify(scope, { sessionId });
        if (!again.stopped) throw new RecoveryError('SCOPE_POPULATED', { populated: await this.populatedCount(scope) });
        throw new RecoveryError('SCOPE_FENCE_BUSY');
      }
      throw classify(error, 'remove');
    }
    return { stopped: true, proof: 'empty-scope-fenced', fenced: true, scope: evidence.scope };
  }
  // A crash can leave an empty, never-recorded scope directory behind (it is created
  // just before its record is committed). Nothing can have run in it; remove it quietly.
  async discardUnrecorded(id) {
    try { await this.fs.rmdir(path.join(await this.base(), `relay-task-${id}`)); } catch {}
  }
  spawnOptions(scope) { return { command: 'python3', args: [wrapper, scope.directory, scope.inode, this.root, 'codex', 'app-server', '--listen', 'stdio://'] }; }
  async processGroup(pid) {
    return (await readFile(`/proc/${pid}/cgroup`, 'utf8')).split('\n').find((line) => line.startsWith('0::'))?.slice(3);
  }
  async ownsPort(scope, port) {
    await this.verify(scope);
    const { stdout } = await run('ss', ['-ltnpH', `sport = :${port}`], { timeout: 3000, maxBuffer: 65536 });
    const lines = stdout.split('\n').filter((line) => line && !line.includes('%tailscale0:'));
    const pids = lines.flatMap((line) => [...line.matchAll(/pid=(\d+)/g)].map((match) => match[1]));
    if (!lines.length || !pids.length || lines.some((line) => !/pid=\d+/.test(line))) return false;
    const relative = scope.directory.slice(this.root.length);
    for (const pid of pids) {
      let group;
      try {
        group = await this.processGroup(pid);
      } catch (error) {
        if (error.code === 'ENOENT' || error.code === 'ESRCH') return false;
        throw error;
      }
      if (group !== relative && !group?.startsWith(`${relative}/`)) return false;
    }
    return true;
  }
  async stop(scope, { sessionId } = {}) {
    const initial = await this.verify(scope, { sessionId });
    if (initial.stopped) return initial;
    // cgroup.kill covers descendants, including setsid/double-fork children. It is only
    // written after verify() has matched this scope's recorded identity.
    try { await this.fs.writeFile(path.join(scope.directory, 'cgroup.kill'), '1'); }
    catch (error) {
      if (!GONE.has(error?.code)) throw classify(error, 'kill');
    }
    for (let attempt = 0; attempt < 50; attempt++) {
      const evidence = await this.verify(scope, { sessionId });
      if (evidence.stopped) return evidence;
      await sleep(50);
    }
    throw new RecoveryError('SCOPE_KILL_TIMEOUT', { populated: await this.populatedCount(scope) });
  }
  async remove(scope) { try { if ((await this.verify(scope)).stopped && scope.bootId === await bootId()) await this.fs.rmdir(scope.directory); } catch {} }
}
