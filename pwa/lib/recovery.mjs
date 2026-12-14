import { setTimeout as sleep } from 'node:timers/promises';
import { describeReason } from './recovery-reasons.mjs';

const STOPPED_MESSAGES = {
  'host-boot-changed': 'The host rebooted after this task started, so none of its processes can still be running.',
  'cgroup-removed': 'The task\'s isolated scope no longer exists, so none of its processes can still be running.',
  'never-launched': 'The task never started: Relay stopped before any process scope was recorded.',
  'empty-scope-fenced': 'The task scope was empty and has been closed so nothing can start in it.',
  'verified-cgroup-membership': 'The task scope is empty.',
};

function phaseOf(scope, row) {
  if (!scope) return 'unrecorded';
  if (scope.armed || row.turn_id) return 'initialized';
  return typeof scope.phase === 'string' ? scope.phase : 'recorded';
}

function blocked(code, detail, extra) {
  const reason = describeReason(code, detail);
  return { stopped: false, code: reason.code, message: reason.message, nextStep: reason.nextStep, actions: reason.actions, detail: safeDetail(detail), ...extra };
}
function stopped(proof, extra) {
  return { stopped: true, proof, message: STOPPED_MESSAGES[proof] || 'Execution is confirmed stopped.', actions: ['recheck'], ...extra };
}
function safeDetail(detail = {}) {
  const out = {};
  if (Number.isInteger(detail.populated)) out.populated = detail.populated;
  if (typeof detail.errno === 'string' && /^E[A-Z0-9]{2,15}$/.test(detail.errno)) out.errno = detail.errno;
  if (typeof detail.operation === 'string') out.operation = detail.operation;
  return out;
}

async function evaluate({ scopes, row, boot, action, fence }) {
  if (row.boot_id !== boot) return stopped('host-boot-changed', { fenced: true, bootMatch: false, phase: 'any' });
  let scope;
  try { scope = JSON.parse(row.scope || 'null'); }
  catch { return blocked('SCOPE_RECORD_INVALID', {}, { phase: 'invalid' }); }
  const phase = phaseOf(scope, row);
  const extra = { phase, bootMatch: true };
  if (!scope) {
    // The scope record is committed before any launcher is spawned, so no record means no launcher.
    if (fence) await scopes.discardUnrecorded?.(row.id).catch(() => {});
    return stopped('never-launched', { ...extra, fenced: true });
  }
  const context = { sessionId: row.id };
  const joined = phase === 'initialized';
  try {
    let evidence = action === 'terminate' ? await scopes.stop(scope, context) : await scopes.verify(scope, context);
    if (evidence.stopped && !evidence.fenced && !joined) {
      // Empty is not proof by itself: a launcher that has not joined yet could still do so.
      // Only closing the scope (rmdir fails if anything joined first) removes that doubt.
      if (!scopes.fence) return blocked('SCOPE_EMPTY_UNFENCED', {}, extra);
      if (!fence) { await scopes.canFence?.(scope); return blocked('SCOPE_EMPTY_UNFENCED', {}, extra); }
      evidence = await scopes.fence(scope, context);
    }
    return evidence.stopped ? stopped(evidence.proof, { ...extra, fenced: Boolean(evidence.fenced) }) : blocked('SCOPE_POPULATED', { populated: evidence.populated }, extra);
  } catch (error) {
    const detail = { ...(error.detail || {}), errno: error.detail?.errno ?? (typeof error.code === 'string' && /^E[A-Z]+$/.test(error.code) ? error.code : undefined) };
    return blocked(typeof error.code === 'string' ? error.code : 'RECOVERY_CHECK_FAILED', detail, extra);
  }
}

// Bounded reconciliation of one pending session. Never throws, never repeats a prompt,
// and never reports `stopped` without positive evidence. `settle` re-checks a populated
// scope a few times to let a just-killed process tree finish exiting.
export async function reconcile({ scopes, row, boot, action = null, fence = true, settle = 0, timeoutMs = 10000, log = () => {} }) {
  const started = Date.now();
  let timer;
  const deadline = new Promise((resolve) => { timer = setTimeout(() => resolve(blocked('RECONCILE_TIMEOUT')), timeoutMs); });
  let result;
  try {
    result = await Promise.race([(async () => {
      let outcome;
      for (let attempt = 0; attempt <= settle; attempt++) {
        outcome = await evaluate({ scopes, row, boot, action, fence });
        log({ event: 'recovery.attempt', sessionId: row.id, action: action || 'inspect', attempt: attempt + 1 });
        if (outcome.stopped || outcome.code !== 'SCOPE_POPULATED' || attempt === settle) break;
        await sleep(200);
      }
      return outcome;
    })(), deadline]);
  } finally { clearTimeout(timer); }
  result.elapsedMs = Date.now() - started;
  log({ event: 'recovery.result', sessionId: row.id, action: action || 'inspect', stopped: result.stopped, code: result.code, proof: result.proof, fenced: result.fenced,
    phase: result.phase, bootMatch: result.bootMatch, populated: result.detail?.populated, errno: result.detail?.errno, operation: result.detail?.operation, elapsedMs: result.elapsedMs });
  return result;
}
