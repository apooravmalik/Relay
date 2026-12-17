import { ExecutionScopes } from '../pwa/lib/execution-scope.mjs';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

export async function checkPrerequisites({ scopes = new ExecutionScopes(), log = console.log } = {}) {
  let scope;
  try {
    await scopes.available();
    scope = await scopes.create(randomUUID());
    // This caller has never launched a process into the newly created scope.
    // Inspect creation/identity without claiming a restart termination proof.
    await scopes.inspectUnlaunched(scope);
    log('PASS: cgroup v2 task directory creation and identity verification.');
    log('Run the opt-in VM tests before declaring child cleanup verified.');
  } finally { if (scope) await scopes.discardUnlaunched(scope); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await checkPrerequisites(); }
  catch {
    console.error('FAIL: run this check as the controller user inside the candidate service with the V1.4 delegation configuration. See RELAY_V1_4_DEPLOYMENT.md.');
    process.exitCode = 1;
  }
}
