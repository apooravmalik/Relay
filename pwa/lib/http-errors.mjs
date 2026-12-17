import { SessionError } from './session-store.mjs';
import { CodexLoginError } from './codex-login.mjs';
import { CodexAppServerError } from './codex.mjs';

// Thrown values are not necessarily Errors (and may even have throwing getters).
const field = (value, key) => { try { return value?.[key]; } catch { return undefined; } };
const instance = (value, type) => { try { return value instanceof type; } catch { return false; } };
const publicMessage = (value, fallback) => typeof value === 'string' && value.length > 0 && value.length <= 1000
  ? value.replace(/(?:Bearer\s+\S+|(?:token|password|secret|api[_-]?key|access[_-]?key)\s*[:=]\s*\S+)/gi, '[redacted]') : fallback;

export function normalizeHttpError(error) {
  const code = field(error, 'code');
  const message = field(error, 'message');
  let status = 500, category = 'unexpected', text = 'Request could not be completed. Retry or inspect controller diagnostics.';
  if (instance(error, SessionError) || instance(error, CodexLoginError) || field(error, 'relayPreviewError') === true) {
    const candidate = field(error, 'status');
    status = Number.isInteger(candidate) && candidate >= 400 && candidate <= 599 ? candidate : 409;
    category = 'request'; text = publicMessage(message, text);
  } else if (typeof code === 'string' && code.includes('SQLITE')) {
    status = 503; category = 'storage'; text = 'Session storage is unavailable. Workspace execution remains protected.';
  } else if (code === 'WORKSPACE_BUSY') {
    status = 409; category = 'recovery'; text = 'Workspace is busy. Inspect its active session or recovery status.';
  } else if (instance(error, CodexAppServerError)) {
    status = ['ACTIVE_WRITER', 'NO_ACTIVE_TURN'].includes(code) ? 409 : 502;
    category = 'codex'; text = status === 409 ? publicMessage(message, text) : 'Codex request failed. Retry or inspect its sign-in and controller status.';
  } else if (typeof code === 'number' || field(error, 'killed') === true || typeof field(error, 'signal') === 'string'
      || ['ENOENT', 'EACCES', 'EPERM', 'ETIMEDOUT', 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'].includes(code)) {
    status = 502; category = 'subprocess'; text = 'A required controller command failed. Check command availability and permissions, then retry. Workspace execution remains protected.';
  } else if (instance(error, Error) && code === undefined) {
    status = 400; category = 'validation'; text = publicMessage(message, text);
  }
  // Never log stderr, messages, stack traces, command arguments, request URLs,
  // or object serialization: they can contain tokens and workspace contents.
  const diagnostic = { category, status, thrownType: error === null ? 'null' : typeof error };
  if (typeof code === 'number' && Number.isFinite(code)) diagnostic.exitCode = code;
  else if (typeof code === 'string' && /^(?:SQLITE_[A-Z_]+|ERR_[A-Z_]+|E[A-Z]+|WORKSPACE_BUSY|ACTIVE_WRITER|NO_ACTIVE_TURN)$/.test(code)) diagnostic.code = code;
  if (field(error, 'killed') === true) diagnostic.timedOut = true;
  return { status, message: text, diagnostic };
}
