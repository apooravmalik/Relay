import { DatabaseSync } from 'node:sqlite';
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { constants } from 'node:fs';
import { bootId, ExecutionScopes } from './execution-scope.mjs';
import { reconcile } from './recovery.mjs';
import { describeReason } from './recovery-reasons.mjs';

// Read-only evidence gathering for sessions that are not proven stopped. It opens SQLite
// read-only, never selects prompts, events or request digests, never signals, removes or
// creates anything, and classifies with the same code the controller uses, so the verdict
// here is the verdict the PWA shows.
const SESSION_COLUMNS = 'id,state,phase,reason,last_event,boot_id,scope,turn_id,created_at,updated_at,terminal_at';

async function maybe(work) { try { return await work(); } catch (error) { return { error: typeof error?.code === 'string' ? error.code : 'ERROR' }; } }

// A live database has a non-empty WAL holding committed rows, so it needs a normal read-only
// open. A quiescent one is opened immutable so that SQLite creates no -wal/-shm files at all.
function openReadOnly(file) {
  const live = existsSync(`${file}-wal`) && statSync(`${file}-wal`).size > 0;
  return live ? new DatabaseSync(file, { readOnly: true }) : new DatabaseSync(`${pathToFileURL(file).href}?immutable=1`, { readOnly: true });
}

export async function diagnose({ stateDirectory, scopes = new ExecutionScopes(), caller = {} } = {}) {
  const boot = await bootId();
  const db = openReadOnly(path.join(stateDirectory, 'sessions', 'sessions.sqlite'));
  try {
    const rows = db.prepare(`SELECT ${SESSION_COLUMNS} FROM sessions WHERE terminal_at IS NULL ORDER BY created_at`).all();
    const guards = db.prepare('SELECT workspace_id,session_id FROM workspace_guards').all();
    const base = await maybe(() => scopes.base());
    const access = typeof base === 'string' ? await maybe(() => scopes.fs.access(base, constants.W_OK)) : { error: 'UNAVAILABLE' };
    const report = { bootId: boot, controllerCgroupBase: base, caller, baseDirectoryWritableByCaller: !access?.error, guards: guards.length, sessions: [] };
    for (const row of rows) {
      let record = null, recordError = null;
      try { record = JSON.parse(row.scope || 'null'); } catch { recordError = 'SCOPE_RECORD_INVALID'; }
      const entry = { id: row.id, state: row.state, lastEvent: row.last_event, bootMatches: row.boot_id === boot, hasTurn: Boolean(row.turn_id),
        startupFence: !record ? 'none-recorded' : record.armed ? 'initialized' : record.phase || 'recorded', scope: null };
      if (record && !recordError && typeof record.directory === 'string') {
        const identity = await maybe(() => scopes.fs.lstat(record.directory));
        const parent = await maybe(() => scopes.fs.lstat(path.dirname(record.directory)));
        const events = await maybe(() => scopes.fs.readFile(path.join(record.directory, 'cgroup.events'), 'utf8'));
        const procs = await maybe(() => scopes.fs.readFile(path.join(record.directory, 'cgroup.procs'), 'utf8'));
        entry.scope = {
          name: path.basename(record.directory), parentIsController: path.dirname(record.directory) === base, exists: !identity.error,
          inodeRecorded: record.inode, inodeActual: identity.error ? null : String(identity.ino), inodeMatches: identity.error ? null : String(identity.ino) === record.inode,
          populated: typeof events === 'string' ? /^populated 1$/m.test(events) : null,
          memberPids: typeof procs === 'string' ? procs.split('\n').filter(Boolean).slice(0, 20).map(Number) : null,
          directoryOwnerUid: identity.error ? null : identity.uid ?? null, parentOwnerUid: parent.error ? null : parent.uid ?? null, parentMode: parent.error || parent.mode === undefined ? null : (parent.mode & 0o7777).toString(8),
        };
      }
      const verdict = await reconcile({ scopes, row, boot, action: null, fence: false, timeoutMs: 5000 });
      entry.verdict = { stopped: verdict.stopped, code: verdict.code ?? null, proof: verdict.proof ?? null, message: verdict.message, nextStep: verdict.nextStep ?? null, detail: verdict.detail ?? {} };
      if (recordError) entry.verdict.code = recordError;
      report.sessions.push(entry);
    }
    return report;
  } finally { db.close(); }
}

export function summarize(report) {
  const lines = [`host boot id: ${report.bootId}`, `controller cgroup base: ${typeof report.controllerCgroupBase === 'string' ? report.controllerCgroupBase : 'unavailable'}`, `guards held: ${report.guards}`];
  for (const session of report.sessions) {
    const reason = session.verdict.code ? describeReason(session.verdict.code, session.verdict.detail) : null;
    lines.push('', `session ${session.id} state=${session.state} startup-fence=${session.startupFence} same-boot=${session.bootMatches}`,
      `  verdict: ${session.verdict.stopped ? `STOPPED (${session.verdict.proof})` : `BLOCKED ${session.verdict.code}`}`, `  ${session.verdict.message}`);
    if (reason) lines.push(`  next: ${reason.nextStep}`);
  }
  if (!report.sessions.length) lines.push('', 'No pending sessions.');
  return lines.join('\n');
}
