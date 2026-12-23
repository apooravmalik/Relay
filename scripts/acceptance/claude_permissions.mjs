// Opt-in real installed CLI acceptance: node scripts/acceptance/claude_permissions.mjs
// Uses the current CLI sign-in and small model calls in a disposable workspace.
// Autonomous authorization is explicit for its one fixture turn only. No server or deployment.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createClaudeProvider } from '../../pwa/lib/providers/claude.mjs';

const cwd = await mkdtemp(path.join(tmpdir(), 'relay-claude-permissions-live-'));
const provider = createClaudeProvider({ tools: ['Bash', 'Write', 'Read', 'Edit'], maxTurns: 3, cacheMs: 0 });
const exists = (name) => access(path.join(cwd, name)).then(() => true, () => false);
let threadId;
const evidence = [];
async function run(name, selection, tool, file, decision, resume = false) {
  const events = []; let activeThread;
  const timer = setTimeout(() => { if (activeThread) void provider.interrupt({ cwd, threadId: activeThread }); }, 90000);
  const command = `printf relay-permissions > ${file}`;
  const text = tool === 'Write'
    ? `Use only the Write tool to create ${path.join(cwd, file)} with exactly relay-permissions. Do not use other tools or touch other files. If blocked or denied, stop immediately and say denied. Otherwise say done.`
    : `Use only the Bash tool to run exactly: ${command}. Do not use other tools, read other files, or change permissions or settings. If denied, stop immediately and say denied. Otherwise say done.`;
  try {
    const result = await provider.run({ cwd, text, model: 'haiku', effort: 'low', ...selection, ...(resume ? { threadId } : {}), onEvent: (event) => {
      events.push(event);
      if (event.type === 'turn') activeThread = event.threadId;
      if (event.type === 'approval' && event.state === 'pending' && decision === 'stop') void provider.interrupt({ cwd, threadId: activeThread });
      else if (event.type === 'approval' && event.state === 'pending' && decision) provider.respondApproval({ cwd, threadId: activeThread, requestId: event.requestId, decision });
    } });
    assert.equal(result.status, decision === 'stop' ? 'interrupted' : 'completed');
    threadId = result.threadId;
    const permissions = events.find((event) => event.type === 'permissions');
    assert.ok(permissions?.effectiveMode);
    const approvals = events.filter((event) => event.type === 'approval' && event.state === 'pending');
    const shouldWrite = decision === 'allow' || ['acceptEdits', 'bypassPermissions'].includes(selection.permissionMode);
    assert.equal(await exists(file), shouldWrite, `${name}: file side effect`);
    if (shouldWrite) assert.equal(await readFile(path.join(cwd, file), 'utf8'), 'relay-permissions');
    if (decision) assert.ok(approvals.length > 0, `${name}: expected host approval`);
    else assert.equal(approvals.length, 0, `${name}: unexpected host approval`);
    if (resume) assert.equal(result.threadId, activeThread);
    if (decision === 'stop') {
      assert.ok(events.some((event) => event.type === 'approval' && event.state === 'cancelled'));
      assert.throws(() => provider.respondApproval({ cwd, threadId: result.threadId, requestId: approvals[0].requestId, decision: 'allow' }), (error) => error.code === 'STALE_APPROVAL');
    }
    evidence.push({ name, requested: permissions.requestedMode, effective: permissions.effectiveMode, prompts: permissions.prompts, approvalRequests: approvals.length, fileWritten: await exists(file), status: result.status });
    console.log(JSON.stringify(evidence.at(-1)));
  } finally { clearTimeout(timer); }
}
try {
  console.log(execFileSync('claude', ['--version'], { encoding: 'utf8' }).trim());
  await provider.validateInput({ permissionMode: 'manual' });
  await assert.rejects(provider.validateInput({ permissionMode: 'bypassPermissions' }), (error) => error.code === 'AUTONOMOUS_AUTHORIZATION_REQUIRED');
  await run('manual deny', { permissionMode: 'manual' }, 'Bash', 'denied.txt', 'deny');
  await run('manual approve and resume', { permissionMode: 'manual' }, 'Bash', 'approved.txt', 'allow', true);
  await run('accept edits', { permissionMode: 'acceptEdits' }, 'Write', 'edits.txt');
  await run('do not ask', { permissionMode: 'dontAsk' }, 'Bash', 'dont-ask.txt');
  await run('plan', { permissionMode: 'plan' }, 'Write', 'plan.txt');
  await run('authorized autonomous', { permissionMode: 'bypassPermissions', autonomousAuthorized: true }, 'Bash', 'autonomous.txt');
  await run('resume autonomous session with manual permissions', { permissionMode: 'manual' }, 'Bash', 'manual-again.txt', 'deny', true);
  await run('Stop while awaiting approval', { permissionMode: 'manual' }, 'Bash', 'stopped.txt', 'stop');
  assert.equal(provider.activeRuns(), 0);
  console.log(`PASS: ${evidence.length} installed CLI checks; disposable workspace removed.`);
} finally { await rm(cwd, { recursive: true, force: true }); }
