import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, rm, stat, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { bootId, ExecutionScopes } from '../lib/execution-scope.mjs';

async function fixture(work) {
  const base = await mkdtemp(path.join(tmpdir(), 'relay-scope-test-'));
  const directory = path.join(base, 'relay-task-00000000-0000-0000-0000-000000000001');
  await mkdir(directory);
  const logicalBase = '/sys/fs/cgroup/relay-fixture.service';
  const logicalDirectory = path.join(logicalBase, path.basename(directory));
  const scope = { directory: logicalDirectory, backingDirectory: directory, inode: String((await stat(directory)).ino), bootId: await bootId() };
  class FixtureScopes extends ExecutionScopes {
    async base() { return logicalBase; }
    async scopeIdentity() {
      return { canonical: logicalDirectory, inode: String((await stat(directory)).ino), events: await readFile(path.join(directory, 'cgroup.events'), 'utf8').catch((error) => { if (error.code === 'ENOENT') return ''; throw error; }) };
    }
    async withScopeDirectory(value, work) { return super.withScopeDirectory({ ...value, directory }, work); }
  }
  try { await work(new FixtureScopes(), scope); }
  finally { await rm(base, { recursive: true, force: true }); }
}

test('production verify distinguishes populated and empty task scopes', async () => fixture(async (scopes, scope) => {
  for (const populated of [1, 0]) {
    await writeFile(path.join(scope.backingDirectory, 'cgroup.events'), `populated ${populated}\nfrozen 0\n`);
    const evidence = await scopes.verify(scope);
    assert.equal(evidence.stopped, populated === 0);
    assert.equal(evidence.proof, 'verified-cgroup-membership');
  }
}));

test('production verify refuses a changed scope identity', async () => fixture(async (scopes, scope) => {
  await assert.rejects(scopes.verify({ ...scope, inode: '0' }), /identity changed/);
}));

test('production stop kills the scope and waits for positive empty-scope evidence', async () => fixture(async (scopes, scope) => {
  let checks = 0;
  scopes.verify = async () => ({ stopped: ++checks >= 3, proof: 'controlled-scope-evidence' });
  assert.equal((await scopes.stop(scope)).stopped, true);
  assert.equal(checks, 3);
  assert.equal(await readFile(path.join(scope.backingDirectory, 'cgroup.kill'), 'utf8'), '1');
}));

test('production stop refuses to confirm termination after its bounded retry window', async () => fixture(async (scopes, scope) => {
  let checks = 0;
  scopes.verify = async () => { checks++; return { stopped: false }; };
  await assert.rejects(scopes.stop(scope), /not been confirmed stopped/);
  assert.equal(checks, 51); // Initial check plus 50 verification attempts.
}));

for (const code of ['ENOENT', 'ESRCH', 'EACCES']) test(`production port ownership handles procfs ${code}`, async () => {
  const server = createServer((request, response) => response.end('fixture'));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const scopes = new ExecutionScopes();
  scopes.verify = async () => ({ stopped: false });
  let reads = 0;
  scopes.processGroup = async () => { reads++; throw Object.assign(new Error(code), { code }); };
  try {
    const work = scopes.ownsPort({ directory: '/sys/fs/cgroup/fixture' }, server.address().port);
    if (code === 'EACCES') await assert.rejects(work, { code });
    else assert.equal(await work, false);
    assert.ok(reads > 0);
  } finally { await new Promise((resolve) => server.close(resolve)); }
});
