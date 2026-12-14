import { SessionError } from './session-store.mjs';

// Structured reasons for a session that cannot be proven stopped. Every reason has a
// stable code, a plain-language explanation and the next step for the person looking
// at the PWA. `actions` lists which recovery buttons can make progress; an empty
// `terminate` means Relay will refuse to signal anything for that reason.
// Messages must never contain prompts, owners, thread ids or filesystem error text.
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 'es'}`;
const ADMIN = 'Ask an administrator to follow the V1.4 recovery runbook. Do not clear guards manually.';

export const RECOVERY_REASONS = {
  SCOPE_POPULATED: {
    message: ({ populated }) => Number.isInteger(populated) && populated > 0
      ? `${plural(populated, 'process')} still running inside this task's isolated scope.`
      : 'Processes are still running inside this task\'s isolated scope.',
    nextStep: 'Use "Terminate owned task and recover". Only processes inside this task\'s own scope are stopped.',
    actions: ['recheck', 'terminate'],
  },
  SCOPE_KILL_TIMEOUT: {
    message: () => 'Task descendants have not been confirmed stopped. Workspace remains blocked.',
    nextStep: 'The processes did not exit after the kill signal (they may be stuck in uninterruptible I/O). Wait a minute and press Recheck or Terminate again; if this persists, ask an administrator to inspect the scope.',
    actions: ['recheck', 'terminate'],
  },
  SCOPE_EMPTY_UNFENCED: {
    message: () => 'The task scope is empty, but Relay cannot yet rule out a task launcher that has not joined it.',
    nextStep: 'Press "Recheck execution". Relay will remove the empty scope so nothing can join it later, then release the workspace.',
    actions: ['recheck'],
  },
  SCOPE_FENCE_BUSY: {
    message: () => 'The task scope has no processes but cannot be removed because it still contains sub-groups.',
    nextStep: ADMIN,
    actions: ['recheck'],
  },
  SCOPE_IDENTITY_CHANGED: {
    message: () => 'The recorded task scope path now refers to a different control group than the one Relay created.',
    nextStep: `Relay will not signal or remove a control group it did not create. ${ADMIN}`,
    actions: ['recheck'],
  },
  SCOPE_BASE_MISMATCH: {
    message: () => 'This task was started in a different service control group than the one the controller is running in.',
    nextStep: 'Start the controller from the same systemd unit that started the task, then press Recheck. ' + ADMIN,
    actions: ['recheck'],
  },
  SCOPE_RECORD_INVALID: {
    message: () => 'The recorded task scope is incomplete or not recognized by this controller.',
    nextStep: ADMIN,
    actions: ['recheck'],
  },
  SCOPE_PERMISSION_DENIED: {
    message: ({ operation }) => `The controller is not permitted to ${operation === 'kill' ? 'signal' : operation === 'remove' ? 'remove' : 'inspect'} this task scope.`,
    nextStep: 'The cgroup delegation prerequisite is missing or was reset. An administrator must re-apply deploy/relay-pwa-v14.conf (Delegate=yes, writable unit cgroup), then press Recheck.',
    actions: ['recheck'],
  },
  SCOPE_MOUNT_UNAVAILABLE: {
    message: () => 'cgroup v2 is not visible to the controller, so task termination cannot be checked.',
    nextStep: 'Check that the controller runs inside its systemd unit with ProtectControlGroups=no, then press Recheck. ' + ADMIN,
    actions: ['recheck'],
  },
  SCOPE_IO_ERROR: {
    message: () => 'Reading the task scope failed unexpectedly.',
    nextStep: 'Press Recheck. If it fails again, see the controller log entry for this session (code SCOPE_IO_ERROR) and contact an administrator.',
    actions: ['recheck'],
  },
  RECONCILE_TIMEOUT: {
    message: () => 'Checking the task scope took too long.',
    nextStep: 'Press Recheck.',
    actions: ['recheck'],
  },
  PREVIEW_CLEANUP_PENDING: {
    message: () => 'The task has stopped, but its published preview still needs to be closed.',
    nextStep: 'Press "Recheck execution" to close the preview and release the workspace.',
    actions: ['recheck'],
  },
  RECOVERY_CHECK_FAILED: {
    message: () => 'The recovery check failed for an unexpected reason.',
    nextStep: 'Press Recheck. If it fails again, contact an administrator and quote this code.',
    actions: ['recheck'],
  },
  // Reasons recorded when a live task becomes uncertain (not a recheck result).
  LOCK_LOST: {
    message: () => 'Execution lock ownership was lost while the task was running.',
    nextStep: 'Open recovery and press Recheck or Terminate.',
    actions: ['recheck', 'terminate'],
  },
  STOP_DEADLINE: {
    message: () => 'Stop was requested but the task was not confirmed stopped within the deadline.',
    nextStep: 'Open recovery and press Terminate.',
    actions: ['recheck', 'terminate'],
  },
  FINALIZATION_FAILED: {
    message: () => 'Task cleanup or durable finalization could not be verified. Workspace handoffs remain blocked.',
    nextStep: 'Open recovery and press Recheck or Terminate.',
    actions: ['recheck', 'terminate'],
  },
  CHILD_EXIT_UNCONFIRMED: {
    message: () => 'The task process was told to exit but its exit was never confirmed.',
    nextStep: 'Open recovery and press Recheck or Terminate.',
    actions: ['recheck', 'terminate'],
  },
};

const WRAPPER_FAILURES = {
  SCOPE_MISSING: 'The task could not start because its process scope no longer existed. No task code ran.',
  SCOPE_IDENTITY: 'The task could not start because its process scope was replaced. No task code ran.',
  SCOPE_PERMISSION: 'The task could not start because the controller may not move processes into its scope. Check the cgroup delegation prerequisite.',
  SCOPE_MEMBERSHIP: 'The task could not start because its membership in the process scope could not be verified. No task code ran.',
  SCOPE_ARGUMENTS: 'The task could not start because the launcher arguments were invalid.',
};
export function wrapperFailure(stderrText) {
  const code = /relay-scope-exec: code=([A-Z_]+)/.exec(String(stderrText ?? ''))?.[1];
  return code && WRAPPER_FAILURES[code] ? { code, message: WRAPPER_FAILURES[code] } : null;
}

export function describeReason(code, detail = {}) {
  const entry = RECOVERY_REASONS[code] || RECOVERY_REASONS.RECOVERY_CHECK_FAILED;
  return { code: RECOVERY_REASONS[code] ? code : 'RECOVERY_CHECK_FAILED', message: entry.message(detail), nextStep: entry.nextStep, actions: [...entry.actions] };
}

// Thrown by ExecutionScopes. `detail` holds only allowlisted, non-sensitive facts.
export class RecoveryError extends SessionError {
  constructor(code, detail = {}) {
    super(describeReason(code, detail).message, 409, code);
    this.detail = detail;
  }
}

// Each log field accepts only its own legal shape, so free text (a prompt, a path, raw
// error text) cannot reach the log even if it is passed by mistake.
const LOG_FIELDS = {
  event: /^[a-z]+\.[a-z]+$/, sessionId: /^[0-9a-f-]{36}$/, code: /^[A-Z][A-Z0-9_]{2,40}$/, wrapperCode: /^[A-Z][A-Z0-9_]{2,40}$/,
  proof: /^[a-z][a-z0-9-]{1,40}$/, action: /^(inspect|recheck|terminate)$/, phase: /^[a-z]{1,20}$/, operation: /^[a-z]{1,12}$/,
  errno: /^E[A-Z0-9]{2,15}$/, scope: /^relay-task-[0-9a-f-]{36}$/, state: /^[A-Z_]{3,20}$/,
};
const LOG_NUMBERS = ['populated', 'attempt', 'elapsedMs'];
const LOG_FLAGS = ['stopped', 'fenced', 'bootMatch', 'inodeMatch'];
export function safeLogEntry(fields) {
  const entry = { ts: new Date().toISOString() };
  for (const [key, shape] of Object.entries(LOG_FIELDS)) if (typeof fields[key] === 'string' && shape.test(fields[key])) entry[key] = fields[key];
  for (const key of LOG_NUMBERS) if (Number.isSafeInteger(fields[key]) && fields[key] >= 0) entry[key] = fields[key];
  for (const key of LOG_FLAGS) if (typeof fields[key] === 'boolean') entry[key] = fields[key];
  return entry;
}
export function defaultLog(fields) { try { process.stderr.write(`${JSON.stringify(safeLogEntry(fields))}\n`); } catch {} }
