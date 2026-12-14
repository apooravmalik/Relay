// Opt-in: needs a delegated cgroup v2 subtree (see docs/reference/RELAY_V1_4_DEPLOYMENT.md).
//   RELAY_TEST_DELEGATED_CGROUP=1 [RELAY_CGROUP_ROOT=/sys/fs/cgroup] node --test pwa/test/session-recovery-cgroup.test.mjs
// Everything runs inside a throwaway child cgroup this file creates and removes. Never point it at a
// production task scope. The permission test additionally needs root, `setpriv` and an unprivileged user.
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { chmod, cp, mkdir, mkdtemp, readFile, rm, rmdir, writeFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { SessionManager } from '../lib/sessions.mjs';
import { SessionStore } from '../lib/session-store.mjs';
import { bootId, ExecutionScopes } from '../lib/execution-scope.mjs';

const enabled = process.env.RELAY_TEST_DELEGATED_CGROUP === '1';
const root = process.env.RELAY_CGROUP_ROOT || '/sys/fs/cgroup';
const lib = fileURLToPath(new URL('../lib/', import.meta.url));
const managerModule = new URL('../lib/sessions.mjs', import.meta.url).href;
const scopeModule = new URL('../lib/execution-scope.mjs', import.meta.url).href;
const wrapperPath = fileURLToPath(new URL('../../relay_lib/session_scope_exec.py', import.meta.url));
const opts = { skip: !enabled && 'set RELAY_TEST_DELEGATED_CGROUP=1 on a delegated cgroup v2 subtree', timeout: 60000 };

async function until(work, what = 'condition') { for (let n = 0; n < 300; n++) { const value = await work().catch(() => null); if (value) return value; await sleep(25); } throw new Error(`Timed out waiting for ${what}`); }
const alive = (pid) => { try { process.kill(pid, 0); return !/^Z/.test(execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim()); } catch { return false; } };

// A disposable delegated parent, plus a workspace and the helpers each scenario needs.
async function environment(work) {
  const probe = new ExecutionScopes({ root });
  const base = path.join(await probe.base(), `relay-recovery-test-${randomUUID().slice(0, 8)}`);
  await mkdir(base);
  const directory = await mkdtemp(path.join(tmpdir(), 'relay-recovery-cg-'));
  await writeFile(path.join(directory, 'edited.txt'), 'interrupted edit\n');
  const scopes = new ExecutionScopes({ root, baseDirectory: base });
  const children = [], managers = [];
  const env = {
    base, directory, scopes, workspace: { id: 'w1', path: directory }, children,
    spawnTracked(...args) { const child = spawn(...args); children.push(child); return child; },
    async controller(options = {}) {
      return until(async () => { const m = new SessionManager({ stateDirectory: path.join(directory, 'controller'), scopes, log: () => {}, run: async () => { throw new Error('A recovered session must never re-run its prompt.'); }, ...options }); try { await m.ready; managers.push(m); return m; } catch { await m.close().catch(() => {}); return null; } }, 'controller restart');
    },
  };
  try { await work(env); }
  finally {
    for (const child of children) { try { process.kill(-child.pid, 'SIGKILL'); } catch {} try { child.kill('SIGKILL'); } catch {} }
    for (const manager of managers) await manager.close().catch(() => {});
    try { await writeFile(path.join(base, 'cgroup.kill'), '1'); } catch {}
    for (let n = 0; n < 40; n++) { try { for (const entry of execFileSync('ls', [base], { encoding: 'utf8' }).split('\n').filter((name) => name.startsWith('relay-task-'))) await rmdir(path.join(base, entry)).catch(() => {}); await rmdir(base); break; } catch { await sleep(50); } }
    await rm(directory, { recursive: true, force: true });
  }
}

// A controller in its own process whose run() launches the REAL wrapper into the REAL scope, then
// reports the session id. `mode` decides where it stops so the parent can SIGKILL it.
function controllerSource() {
  return `import { SessionManager } from ${JSON.stringify(managerModule)};
    import { ExecutionScopes } from ${JSON.stringify(scopeModule)};
    import { spawn } from 'node:child_process';
    import fs from 'node:fs';
    const [directory, root, base, mode, fifo, marker] = process.argv.slice(1);
    const scopes = new ExecutionScopes({ root, baseDirectory: base });
    const orphan = "const {spawn}=require('node:child_process');spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore'}).unref();require('fs').writeFileSync(process.argv[1],String(process.pid));setInterval(()=>{},1000)";
    const manager = new SessionManager({ stateDirectory: directory + '/controller', scopes, log: () => {}, run: async ({ spawnOptions }) => {
      const [wrapper, scope, inode, cgroupRoot] = spawnOptions.args;
      if (mode === 'prejoin') {
        // The launcher is alive but has NOT joined yet: it blocks on a FIFO, then runs the real wrapper.
        const stall = "import sys,runpy;open(sys.argv[1]).read();sys.argv=sys.argv[2:];sys.exit(runpy.run_path(sys.argv[0],run_name='relay_stall')['main'](sys.argv[1:]))";
        const child = spawn('python3', ['-c', stall, fifo, wrapper, scope, inode, cgroupRoot, 'touch', marker], { stdio: ['ignore', 'ignore', 'inherit'] });
        fs.writeFileSync(directory + '/launcher.pid', String(child.pid));
      } else {
        const child = spawn('python3', [wrapper, scope, inode, cgroupRoot, process.execPath, '-e', orphan, directory + '/orphan.pid'], { stdio: 'ignore' });
        const events = scope + '/cgroup.events';
        for (let n = 0; n < 400 && !fs.readFileSync(events, 'utf8').includes('populated 1'); n++) await new Promise((r) => setTimeout(r, 10));
        if (mode === 'initialized') spawnOptions.onInitialized();
      }
      console.log(JSON.stringify({ ready: true }));
      return new Promise(() => {});
    }, interrupt: async () => {} });
    await manager.ready;
    const session = await manager.start('owner', { id: 'w1', path: directory }, { text: 'real cgroup crash', idempotencyKey: crypto.randomUUID(), createdAt: Date.now() });
    console.log(JSON.stringify({ id: session.id })); setInterval(() => {}, 1000);`;
}
async function crashController(env, mode) {
  const fifo = path.join(env.directory, 'go.fifo'), marker = path.join(env.directory, 'task-code-ran');
  if (mode === 'prejoin') execFileSync('mkfifo', [fifo]);
  const child = env.spawnTracked(process.execPath, ['--input-type=module', '-e', controllerSource(), env.directory, root, env.base, mode, fifo, marker], { stdio: ['ignore', 'pipe', 'inherit'] });
  let buffer = ''; const lines = []; child.stdout.on('data', (chunk) => { buffer += chunk; while (buffer.includes('\n')) { lines.push(JSON.parse(buffer.slice(0, buffer.indexOf('\n')))); buffer = buffer.slice(buffer.indexOf('\n') + 1); } });
  const id = (await until(async () => lines.find((line) => line.id), 'session id')).id;
  await until(async () => lines.find((line) => line.ready), 'launch');
  const exit = once(child, 'exit'); child.kill('SIGKILL'); await exit;
  return { id, fifo, marker };
}
const inspect = (manager, id) => manager.recovery('owner', 'w1', id);
const orphanPid = async (env) => Number(await readFile(path.join(env.directory, 'orphan.pid'), 'utf8'));

for (const mode of ['initialized', 'uninitialized']) test(`controller SIGKILL (${mode} task): live orphan blocks with SCOPE_POPULATED; terminate kills the whole scope and recovers`, opts, async () => environment(async (env) => {
  const { id } = await crashController(env, mode);
  const pid = await until(async () => orphanPid(env), 'orphan pid');
  assert.ok(alive(pid), 'the orphan survives the controller crash');
  const manager = await env.controller();
  assert.equal(manager.store.raw(id).state, 'UNCERTAIN');
  assert.match(manager.store.raw(id).reason, /still running/);
  const inspection = await inspect(manager, id);
  assert.equal(inspection.evidence.code, 'SCOPE_POPULATED'); assert.ok(inspection.evidence.detail.populated >= 2, 'descendants in the scope are counted');
  assert.ok(alive(pid), 'inspection never signals');
  const recovered = await manager.recovery('owner', 'w1', id, 'terminate', inspection.session.generation);
  assert.equal(recovered.session.state, 'INTERRUPTED');
  // Joined (initialized) tasks are proven by membership; a task that never initialized needs the atomic fence.
  assert.equal(recovered.evidence.proof, mode === 'initialized' ? 'verified-cgroup-membership' : 'empty-scope-fenced');
  assert.equal(alive(pid), false, 'cgroup.kill reached the orphan and its setsid descendant');
  await assert.rejects(access(path.join(env.base, `relay-task-${id}`)), { code: 'ENOENT' });
  assert.equal(await readFile(path.join(env.directory, 'edited.txt'), 'utf8'), 'interrupted edit\n');
  assert.ok(manager.store.events(id).some((event) => event.type === 'input'), 'history is preserved');
  assert.equal(manager.store.db.prepare('SELECT COUNT(*) AS n FROM workspace_guards').get().n, 0);
}));

test('pre-join wrapper crash: startup closes the empty scope, so a surviving launcher can never join it', opts, async () => environment(async (env) => {
  const { id, fifo, marker } = await crashController(env, 'prejoin');
  const launcher = Number(await readFile(path.join(env.directory, 'launcher.pid'), 'utf8'));
  assert.ok(alive(launcher), 'the pre-join launcher outlived its controller');
  const manager = await env.controller();
  assert.equal(manager.store.raw(id).state, 'INTERRUPTED', 'an empty, never-joined scope is fenced and released at startup');
  await assert.rejects(access(path.join(env.base, `relay-task-${id}`)), { code: 'ENOENT' });
  // The stalled launcher now tries to join: it must fail closed and must not run task code.
  const done = alive(launcher) ? await new Promise((resolve) => { const fd = spawn('sh', ['-c', `echo go > ${fifo}`]); fd.on('exit', () => resolve(true)); }) : false;
  assert.ok(done);
  await until(async () => !alive(launcher), 'launcher exit');
  await assert.rejects(access(marker), { code: 'ENOENT' }, 'task code never ran after the fence');
}));

test('missing cgroup: removal is positive proof and recovers at startup', opts, async () => environment(async (env) => {
  const { id } = await crashController(env, 'initialized');
  await env.scopes.stop({ ...JSON.parse(new SessionStore(path.join(env.directory, 'controller/sessions')).raw(id).scope) });
  await rmdir(path.join(env.base, `relay-task-${id}`));
  const manager = await env.controller();
  assert.equal(manager.store.raw(id).state, 'INTERRUPTED');
  assert.equal(JSON.parse(manager.store.db.prepare("SELECT evidence FROM recovery_audit WHERE action='INTERRUPTED'").get().evidence).proof, 'cgroup-removed');
}));

test('reused identity: a recreated cgroup with the same name is neither signaled nor removed', opts, async () => environment(async (env) => {
  const { id } = await crashController(env, 'initialized');
  const scope = JSON.parse(new SessionStore(path.join(env.directory, 'controller/sessions')).raw(id).scope);
  await env.scopes.stop(scope); await rmdir(scope.directory);
  await mkdir(scope.directory);
  const bystander = env.spawnTracked('sleep', ['300'], { stdio: 'ignore' });
  await writeFile(path.join(scope.directory, 'cgroup.procs'), String(bystander.pid));
  const manager = await env.controller();
  assert.equal(manager.store.raw(id).state, 'UNCERTAIN');
  const inspection = await inspect(manager, id);
  assert.equal(inspection.evidence.code, 'SCOPE_IDENTITY_CHANGED');
  await assert.rejects(manager.recovery('owner', 'w1', id, 'terminate', inspection.session.generation), { code: 'SCOPE_IDENTITY_CHANGED' });
  assert.ok(alive(bystander.pid), 'a process in a cgroup Relay did not create is never killed');
  await access(scope.directory);
}));

test('host reboot: a previous boot ID recovers without trusting anything on the cgroup filesystem', opts, async () => environment(async (env) => {
  const { id } = await crashController(env, 'initialized');
  const pid = await until(async () => orphanPid(env), 'orphan pid');
  const store = new SessionStore(path.join(env.directory, 'controller/sessions')); store.db.prepare('UPDATE sessions SET boot_id=? WHERE id=?').run('00000000-previous-boot', id); store.close();
  const manager = await env.controller();
  assert.equal(manager.store.raw(id).state, 'INTERRUPTED');
  assert.equal(JSON.parse(manager.store.db.prepare("SELECT evidence FROM recovery_audit WHERE action='INTERRUPTED'").get().evidence).proof, 'host-boot-changed');
  assert.ok(alive(pid), 'this test only proves the decision logic; a real reboot is what actually ends the orphan');
}));

test('permission failure (real EACCES as an unprivileged user): classified, guarded, nothing signaled', { ...opts, skip: opts.skip || (process.getuid?.() !== 0 && 'needs root to drop privileges') }, async () => environment(async (env) => {
  const { id } = await crashController(env, 'initialized');
  const pid = await until(async () => orphanPid(env), 'orphan pid');
  const sandbox = await mkdtemp(path.join(tmpdir(), 'relay-recovery-nobody-'));
  await cp(lib, sandbox, { recursive: true }); await chmod(sandbox, 0o755);
  execFileSync('chmod', ['-R', 'a+rX', sandbox]);
  const scope = JSON.parse(new SessionStore(path.join(env.directory, 'controller/sessions')).raw(id).scope);
  const script = `import { ExecutionScopes } from ${JSON.stringify(path.join(sandbox, 'execution-scope.mjs'))};
    const scopes = new ExecutionScopes({ root: ${JSON.stringify(root)}, baseDirectory: ${JSON.stringify(env.base)} });
    const scope = ${JSON.stringify(scope)}; const out = {};
    out.verify = (await scopes.verify(scope)).stopped;
    for (const op of ['stop', 'fence', 'canFence']) out[op] = await scopes[op](scope).then(() => 'ok', (e) => ({ code: e.code, operation: e.detail?.operation, errno: e.detail?.errno }));
    console.log(JSON.stringify(out));`;
  const output = execFileSync('setpriv', ['--reuid=65534', '--regid=65534', '--clear-groups', process.execPath, '--input-type=module', '-e', script], { encoding: 'utf8' });
  const result = JSON.parse(output.trim().split('\n').pop());
  assert.equal(result.verify, false, 'reading cgroup.events works, so the populated scope is reported accurately');
  assert.deepEqual(result.stop, { code: 'SCOPE_PERMISSION_DENIED', operation: 'kill', errno: 'EACCES' });
  assert.deepEqual(result.fence, { code: 'SCOPE_POPULATED' }, 'a populated scope is reported populated, not as a permission problem');
  assert.deepEqual(result.canFence, { code: 'SCOPE_PERMISSION_DENIED', operation: 'remove', errno: 'EACCES' });
  assert.ok(alive(pid), 'the failed kill left the orphan running and the guard in place');
  await rm(sandbox, { recursive: true, force: true });
}));

test('launcher fails closed with a structured code when its scope is missing or replaced', opts, async () => environment(async (env) => {
  const scope = await env.scopes.create(randomUUID());
  const run = (dir, inode) => { try { execFileSync('python3', [wrapperPath, dir, inode, root, 'touch', path.join(env.directory, 'ran')], { stdio: 'pipe' }); return { status: 0 }; } catch (error) { return { status: error.status, stderr: String(error.stderr) }; } };
  await rmdir(scope.directory);
  assert.deepEqual(run(scope.directory, scope.inode), { status: 71, stderr: 'relay-scope-exec: code=SCOPE_MISSING\n' });
  await mkdir(scope.directory);
  assert.deepEqual(run(scope.directory, scope.inode), { status: 72, stderr: 'relay-scope-exec: code=SCOPE_IDENTITY\n' });
  await assert.rejects(access(path.join(env.directory, 'ran')), { code: 'ENOENT' });
  await rmdir(scope.directory);
}));
