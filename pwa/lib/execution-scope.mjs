import { spawn } from 'node:child_process';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { access, mkdir, open, readFile, readdir, realpath, rmdir, stat, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { SessionError } from './session-store.mjs';

const wrapper = fileURLToPath(new URL('../../relay_lib/session_scope_exec.py', import.meta.url));
const run = promisify(execFile);
export const validBootId = (value) => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
export async function bootId() { return (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim(); }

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

export class ExecutionScopes {
  async currentBoot() { return bootId(); }
  async processIdentity(pid) {
    try {
      const value = await readFile(`/proc/${pid}/stat`, 'utf8');
      const fields = value.slice(value.lastIndexOf(')') + 2).trim().split(/\s+/);
      return { pid: Number(pid), startTicks: fields[19], state: fields[0] };
    } catch (error) { if (['ENOENT', 'ESRCH'].includes(error.code)) return null; throw error; }
  }
  async serviceIdentity(directory) {
    const relative = directory.slice('/sys/fs/cgroup'.length);
    const unit = relative.split('/').findLast((part) => part.endsWith('.service'));
    if (!unit || !/^[a-zA-Z0-9_.@-]+\.service$/.test(unit)) return null;
    const { stdout } = await run('systemctl', ['show', unit, '--property=InvocationID,ControlGroup,KillMode,SendSIGKILL,MainPID,ActiveState'], { timeout: 3000, maxBuffer: 8192 });
    const values = Object.fromEntries(stdout.trim().split('\n').map((line) => { const at = line.indexOf('='); return [line.slice(0, at), line.slice(at + 1)]; }));
    if (values.ControlGroup !== relative || !/^[0-9a-f]{32}$/.test(values.InvocationID || '')) return null;
    return { unit, invocationId: values.InvocationID, controlGroup: values.ControlGroup, killMode: values.KillMode, sendSIGKILL: values.SendSIGKILL, mainPid: Number(values.MainPID), activeState: values.ActiveState };
  }
  async joined(scope) {
    if (!scope.receipt) return false;
    try {
      const value = JSON.parse(await readFile(scope.receipt, 'utf8'));
      return value.version === 1 && value.bootId === scope.bootId && value.directory === scope.directory && value.inode === scope.inode && Number.isSafeInteger(value.pid) && /^\d+$/.test(value.startTicks) ? value : null;
    } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  }
  async membersAbsent(scope) {
    const relative = scope.directory.slice('/sys/fs/cgroup'.length);
    for (const pid of (await readdir('/proc')).filter((entry) => /^\d+$/.test(entry))) {
      let group;
      try { group = await this.processGroup(pid); }
      catch (error) { if (['ENOENT', 'ESRCH'].includes(error.code)) continue; throw error; }
      if (!group) throw new SessionError('Process membership is unreadable. Administrator must inspect procfs permissions.', 409, 'SCOPE_PERMISSION');
      if (group === relative || group.startsWith(`${relative}/`)) return false;
    }
    return true;
  }
  async missing(scope) {
    const fail = (message, code = 'SCOPE_MISSING') => { throw new SessionError(message, 409, code); };
    const receipt = await this.joined(scope);
    if (scope.version !== 2 || !scope.controller?.process || !scope.controller.service || !receipt) fail('The execution cgroup is missing and durable startup or service evidence is incomplete. Keep the guard; use an administrator-controlled reboot or inspect the recovery runbook.');
    const prior = scope.controller.service;
    if (prior.mainPid !== scope.controller.process.pid) fail('Recorded controller identity does not match the systemd main process. Keep the guard and inspect the service invocation.', 'SCOPE_IDENTITY_CHANGED');
    const safePolicy = (service) => ['control-group', 'mixed'].includes(service?.killMode) && service.sendSIGKILL === 'yes';
    const current = await this.serviceIdentity(scope.controller.directory);
    if (!safePolicy(prior) || !safePolicy(current) || current.unit !== prior.unit || current.controlGroup !== prior.controlGroup || current.invocationId === prior.invocationId || current.activeState !== 'active') fail('The missing scope has no verified systemd invocation replacement with descendant termination enabled. Keep the guard and inspect the service policy.', 'SCOPE_INVOCATION_UNVERIFIED');
    const creator = await this.processIdentity(scope.controller.process.pid);
    if (creator && creator.startTicks === scope.controller.process.startTicks && creator.state !== 'Z') fail('The original controller process is still alive. Wait for its finalization before recovery.', 'SCOPE_CONTROLLER_ALIVE');
    const child = await this.processIdentity(receipt.pid);
    if (child && child.startTicks === receipt.startTicks && child.state !== 'Z') fail('The original execution process is still alive outside the missing scope. Keep the guard and inspect its process identity; no unrelated process will be signalled.', 'SCOPE_DESCENDANTS');
    if (!await this.membersAbsent(scope)) fail('Processes still report the missing execution scope. Keep the guard and inspect surviving descendants.', 'SCOPE_DESCENDANTS');
    // Re-read after procfs inspection: replacement must remain the same invocation.
    const stable = await this.serviceIdentity(scope.controller.directory);
    if (JSON.stringify(stable) !== JSON.stringify(current)) fail('Service identity changed during recovery. Retry inspection.', 'SCOPE_IDENTITY_CHANGED');
    return { stopped: true, proof: 'replaced-systemd-invocation', bootId: scope.bootId, priorInvocationId: prior.invocationId, invocationId: current.invocationId, startupFence: 'durable-cgroup-join', processes: 'no-scope-members', killMode: current.killMode };
  }
  async base() {
    const entry = (await readFile('/proc/self/cgroup', 'utf8')).split('\n').find((line) => line.startsWith('0::'));
    if (!entry) throw new SessionError('Linux cgroup v2 is required for task ownership.', 503);
    return path.join('/sys/fs/cgroup', entry.slice(3));
  }
  async available() {
    try { await access(await this.base(), constants.W_OK); }
    catch { throw new SessionError('Task process tracking is not installed. Apply the documented cgroup delegation prerequisite.', 503, 'SCOPE_UNAVAILABLE'); }
  }
  async create(id, { evidenceDirectory } = {}) {
    await this.available();
    const base = await this.base();
    const directory = path.join(base, `relay-task-${id}`);
    await mkdir(directory);
    await access(path.join(directory, 'cgroup.kill'), constants.W_OK);
    const identity = await stat(directory);
    const scope = { version: 2, directory, inode: String(identity.ino), bootId: await this.currentBoot(), controller: { directory: base, inode: String((await stat(base)).ino), process: await this.processIdentity(process.pid), service: null } };
    try { scope.controller.service = await this.serviceIdentity(base); } catch {}
    if (evidenceDirectory) {
      await mkdir(evidenceDirectory, { recursive: true, mode: 0o700 });
      scope.receipt = path.join(await realpath(evidenceDirectory), `${id}.json`);
    }
    return scope;
  }
  async inspectUnlaunched(scope) {
    // Only the live caller that created a scope and has never spawned into it
    // may use this inspection. It is not restart recovery evidence.
    const identity = await this.scopeIdentity(scope);
    if (identity.canonical !== scope.directory || identity.inode !== scope.inode || !/^populated 0$/m.test(identity.events || '')) throw new SessionError('Fresh unlaunched scope identity or emptiness changed.', 409, 'SCOPE_IDENTITY_CHANGED');
    return { empty: true, inode: identity.inode };
  }
  async discardUnlaunched(scope) {
    await this.inspectUnlaunched(scope);
    await rmdir(scope.directory);
  }
  async scopeIdentity(scope) {
    const canonical = await realpath(scope.directory), inode = String((await stat(scope.directory)).ino);
    if (canonical !== scope.directory || inode !== scope.inode) return { canonical, inode };
    return { canonical, inode, events: await readFile(path.join(scope.directory, 'cgroup.events'), 'utf8') };
  }
  async verify(scope) {
    if (!scope) throw new SessionError('No execution scope was recorded. Stop cannot be proven.', 409, 'SCOPE_UNRECORDED');
    const currentBoot = await this.currentBoot();
    if (!validBootId(scope.bootId) || !validBootId(currentBoot)) throw new SessionError('Execution boot identity is missing or malformed. Keep the guard and inspect durable recovery evidence.', 409, 'SCOPE_BOOT_UNVERIFIED');
    if (scope.bootId !== currentBoot) return { stopped: true, proof: 'host-boot-changed' };
    const base = await this.base();
    const parent = scope.version === 2 ? scope.controller?.directory : base;
    if (typeof scope.directory !== 'string' || !parent?.startsWith('/sys/fs/cgroup/') || path.resolve(parent) !== parent || path.resolve(scope.directory) !== scope.directory || path.dirname(scope.directory) !== parent || !/^relay-task-[0-9a-f-]{36}$/.test(path.basename(scope.directory))) throw new SessionError('Unrecognized execution scope. Administrator recovery is required.', 409, 'SCOPE_IDENTITY_CHANGED');
    try {
      const identity = await this.scopeIdentity(scope);
      if (identity.canonical !== scope.directory || identity.inode !== scope.inode) throw new SessionError('Execution scope identity changed. Administrator recovery is required.', 409, 'SCOPE_IDENTITY_CHANGED');
      const events = identity.events;
      if (!/^populated [01]$/m.test(events)) throw new SessionError('Execution scope membership is malformed. Keep the guard and inspect cgroup.events.', 409, 'SCOPE_MEMBERSHIP_UNREADABLE');
      if (/^populated 0$/m.test(events) && scope.version === 2 && !scope.armed && !await this.joined(scope)) throw new SessionError('Startup was not fenced; an empty scope alone cannot prove stop.', 409, 'SCOPE_STARTUP_UNFENCED');
      return { stopped: /^populated 0$/m.test(events), proof: 'verified-cgroup-membership', scope: path.basename(scope.directory) };
    } catch (error) {
      if (error.code === 'ENOENT') return await this.missing(scope);
      if (['EACCES', 'EPERM'].includes(error.code)) throw new SessionError('Execution scope permissions prevent verification. Restore controller cgroup access, then recheck; the guard is retained.', 409, 'SCOPE_PERMISSION');
      throw error;
    }
  }
  spawnOptions(scope) { return { command: 'python3', args: [wrapper, scope.directory, scope.inode, ...(scope.receipt ? ['--receipt', scope.receipt] : []), 'codex', 'app-server', '--listen', 'stdio://'] }; }
  async processGroup(pid) {
    return (await readFile(`/proc/${pid}/cgroup`, 'utf8')).split('\n').find((line) => line.startsWith('0::'))?.slice(3);
  }
  async ownsPort(scope, port) {
    const evidence = await this.verify(scope);
    if (evidence.stopped) return false;
    const { stdout } = await run('ss', ['-ltnpH', `sport = :${port}`], { timeout: 3000, maxBuffer: 65536 });
    const lines = stdout.split('\n').filter((line) => line && !line.includes('%tailscale0:'));
    const pids = lines.flatMap((line) => [...line.matchAll(/pid=(\d+)/g)].map((match) => match[1]));
    if (!lines.length || !pids.length || lines.some((line) => !/pid=\d+/.test(line))) return false;
    const relative = scope.directory.slice('/sys/fs/cgroup'.length);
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
  async withScopeDirectory(scope, work) {
    const handle = await open(scope.directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      if (String((await handle.stat()).ino) !== scope.inode) throw new SessionError('Execution scope identity changed before termination. No process was signalled.', 409, 'SCOPE_IDENTITY_CHANGED');
      // A directory descriptor cannot be redirected to a replacement cgroup
      // between identity verification and the cgroup.kill write.
      return await work(`/proc/self/fd/${handle.fd}`);
    } finally { await handle.close(); }
  }
  async stop(scope) {
    const initial = await this.verify(scope);
    if (initial.stopped) return initial;
    // cgroup.kill covers descendants, including setsid/double-fork children.
    await this.withScopeDirectory(scope, (directory) => writeFile(path.join(directory, 'cgroup.kill'), '1'));
    for (let attempt = 0; attempt < 50; attempt++) {
      const evidence = await this.verify(scope);
      if (evidence.stopped) return evidence;
      await sleep(50);
    }
    throw new SessionError('Task descendants have not been confirmed stopped. Workspace remains blocked.');
  }
  async remove(scope) { try { if ((await this.verify(scope)).stopped && scope.bootId === await bootId()) await rmdir(scope.directory); } catch {} }
}
