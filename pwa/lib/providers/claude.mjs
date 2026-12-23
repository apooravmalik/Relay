// Claude Code provider adapter. It uses only the official, installed `claude` CLI:
//   - `claude --version` to check installation and compatibility
//   - `claude auth status --json` to read sign-in state. Only `loggedIn` and `authMethod`
//     are parsed. Relay never reads credential files.
//   - `claude -p --output-format stream-json …` for headless execution, with the prompt on stdin
//   - `--session-id <uuid>` to create a session and `--resume <id>` to continue one
//   - SIGINT, the documented way to end a turn, sent only to the process Relay spawned.
//     It is followed by SIGTERM. The cgroup scope owned by the SessionManager covers descendants.
// Permission prompts use the installed CLI's SDK stdio control protocol.
// Bypass requires explicit authorization on each turn; no permission rules are saved.
import { spawn as nodeSpawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { relayVmDeveloperInstructions } from '../codex.mjs';
import { SessionError } from '../session-store.mjs';
import { claudePermissionModes, claudePermissions } from './claude-permissions.mjs';
import { createClaudeStreamParser } from './claude-stream.mjs';
import { classifyClaudeError, claudeError, ProviderError, providerErrorMessages } from './errors.mjs';

export const MIN_CLAUDE_VERSION = [2, 1, 357];
export const CLAUDE_LOGIN_COMMAND = 'claude auth login';
const efforts = ['low', 'medium', 'high', 'xhigh', 'max'];
// Static alias catalog from the official model-config docs. `fable` is excluded on purpose:
// headless runs bill it to usage credits without asking. `opusplan` is excluded too.
export const claudeModels = [
  { id: 'default', label: 'Account default', defaultEffort: null, efforts },
  { id: 'sonnet', label: 'Sonnet', defaultEffort: 'medium', efforts },
  { id: 'opus', label: 'Opus', defaultEffort: 'medium', efforts },
  { id: 'haiku', label: 'Haiku', defaultEffort: 'medium', efforts },
];
const parentSessionVariables = ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_CHILD_NOTES_DIR',
  'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN', 'CLAUDE_CODE_SESSION_ATTENDED', 'CLAUDE_CODE_EXECPATH', 'CLAUDE_CODE_SSE_PORT', 'CLAUDE_PID'];
const loginInstructions = `Open a terminal on your Relay guest, run \`${CLAUDE_LOGIN_COMMAND}\`, and finish sign-in in your browser. Then refresh Relay.`;
const approvalsDetail = 'Approve or deny individual tool requests in Relay. CLI rules still apply. Autonomous mode bypasses Claude checks only after authorization for that turn; it does not add OS isolation.';

export function parseVersion(text) {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(String(text || ''));
  return match ? { version: match.slice(1, 4).join('.'), parts: match.slice(1, 4).map(Number) } : null;
}
function atLeast(parts, minimum) {
  for (let index = 0; index < minimum.length; index++) {
    if (parts[index] !== minimum[index]) return parts[index] > minimum[index];
  }
  return true;
}
function preview(text) {
  const first = String(text).trim().split('\n')[0];
  return first.length > 80 ? `${first.slice(0, 77)}…` : first;
}
const activeKey = (cwd, sessionId) => `${cwd}\0${sessionId}`;

export function validateClaudeSelection({ model, effort } = {}) {
  if (model != null && !claudeModels.some((candidate) => candidate.id === model)) {
    throw new SessionError('Selected Claude model is not supported. Choose one of the listed models.', 400, 'UNSUPPORTED_SETTING');
  }
  if (effort != null) {
    const selected = claudeModels.find((candidate) => candidate.id === (model ?? 'default'));
    if (!selected.efforts.includes(effort)) throw new SessionError('Selected effort is not supported by this Claude model.', 400, 'UNSUPPORTED_SETTING');
  }
  return { model: model ?? null, effort: effort ?? null };
}

export function createClaudeProvider({
  command = 'claude', spawn = nodeSpawn, env = process.env, maxTurns = Number.parseInt(process.env.RELAY_CLAUDE_MAX_TURNS || '', 10) || null,
  instructions = relayVmDeveloperInstructions, tools = null, cacheMs = 5000, now = Date.now, interruptGraceMs = 5000, exitDrainMs = 2000, commandTimeoutMs = 15000, approvalTimeoutMs = 10 * 60 * 1000,
} = {}) {
  const active = new Map();
  const cache = new Map();
  let entitlementBlocked = false;
  // Relay's runs are not children of any interactive Claude Code session. Variables that would
  // link a run to a parent session (present only when the controller itself is started from one)
  // are removed. Owner configuration such as ANTHROPIC_* or CLAUDE_CODE_EFFORT_LEVEL passes through.
  const childEnv = () => { const copy = { ...env }; for (const name of parentSessionVariables) delete copy[name]; return copy; };

  // Runs a read-only CLI command. It returns the exit code and stdout (capped). stderr is discarded.
  function runCommand(args) {
    return new Promise((resolve) => {
      let stdout = '', settled = false, child;
      const done = (result) => { if (!settled) { settled = true; clearTimeout(timer); resolve(result); } };
      try { child = spawn(command, args, { env: childEnv(), stdio: ['ignore', 'pipe', 'ignore'] }); }
      catch (error) { resolve({ code: -1, stdout: '', missing: error?.code === 'ENOENT' }); return; }
      const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} done({ code: -1, stdout: '', timedOut: true }); }, commandTimeoutMs);
      timer.unref?.();
      child.stdout?.on('data', (chunk) => { stdout = `${stdout}${chunk}`.slice(0, 65536); });
      child.on('error', (error) => done({ code: -1, stdout: '', missing: error?.code === 'ENOENT' }));
      child.on('close', (code) => done({ code: code ?? -1, stdout }));
    });
  }
  async function cached(key, work) {
    const hit = cache.get(key);
    if (hit && now() - hit.at < cacheMs) return hit.value;
    const value = await work();
    cache.set(key, { at: now(), value });
    return value;
  }
  const invalidate = () => cache.clear();

  const probe = () => cached('probe', async () => {
    const { code, stdout, missing } = await runCommand(['--version']);
    if (missing || code === -1) return { installed: false, version: null, compatible: false };
    const parsed = parseVersion(stdout);
    if (code !== 0 || !parsed) return { installed: true, version: null, compatible: false };
    return { installed: true, version: parsed.version, compatible: atLeast(parsed.parts, MIN_CLAUDE_VERSION) };
  });

  const authStatus = () => cached('auth', async () => {
    const installation = await probe();
    if (!installation.installed) return { state: 'unknown', detail: providerErrorMessages.PROVIDER_UNAVAILABLE };
    const { code, stdout } = await runCommand(['auth', 'status', '--json']);
    let parsed = null;
    try { parsed = JSON.parse(stdout); } catch {}
    if (parsed && typeof parsed.loggedIn === 'boolean') {
      const method = typeof parsed.authMethod === 'string' ? parsed.authMethod.slice(0, 40) : undefined;
      if (!parsed.loggedIn) return { state: 'signed_out', detail: `Run \`${CLAUDE_LOGIN_COMMAND}\` in your Relay guest terminal.` };
      if (entitlementBlocked) return { state: 'no_entitlement', ...(method && { method }), detail: providerErrorMessages.NO_ENTITLEMENT };
      return { state: 'signed_in', ...(method && { method }) };
    }
    return code === -1 ? { state: 'error', detail: 'Claude Code sign-in status could not be checked.' } : { state: 'unknown', detail: 'Claude Code sign-in status could not be read.' };
  });

  async function describe() {
    const installation = await probe();
    const auth = { ...(await authStatus()) };
    if (installation.installed && !installation.compatible) auth.detail = `Claude Code ${MIN_CLAUDE_VERSION.join('.')} or later is required. Run \`claude update\` in your Relay guest terminal.`;
    return {
      id: 'claude', label: 'Claude Code', ...installation, auth,
      capabilities: {
        models: installation.installed ? claudeModels : [], efforts: installation.installed ? efforts : [],
        resume: true, interrupt: true, history: 'relay', approvals: 'supported', permissionModes: claudePermissionModes, defaultPermissionMode: 'manual', approvalsDetail, login: 'terminal_instructions', logout: false,
      },
      login: { command: CLAUDE_LOGIN_COMMAND, instructions: loginInstructions },
    };
  }

  async function validateInput(input) {
    validateClaudeSelection(input);
    claudePermissions(input);
    const installation = await probe();
    if (!installation.installed) throw new SessionError(providerErrorMessages.PROVIDER_UNAVAILABLE, 503, 'PROVIDER_UNAVAILABLE');
    if (!installation.compatible) throw new SessionError(`Claude Code ${MIN_CLAUDE_VERSION.join('.')} or later is required. Run \`claude update\` in your Relay guest terminal.`, 503, 'PROVIDER_UNAVAILABLE');
    const auth = await authStatus();
    if (auth.state === 'signed_out') throw new SessionError(providerErrorMessages.AUTH_REQUIRED, 409, 'AUTH_REQUIRED');
  }

  function buildArgs({ sessionId, resume, model, effort, ...selection }) {
    const permissions = claudePermissions(selection);
    const args = ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
      '--input-format', 'stream-json', '--permission-prompt-tool', 'stdio',
      '--disallowed-tools', 'AskUserQuestion,EnterPlanMode,ExitPlanMode',
      '--permission-mode', permissions.mode, '--permission-prompts', permissions.prompts, '--append-system-prompt', instructions];
    if (model && model !== 'default') args.push('--model', model);
    if (effort) args.push('--effort', effort);
    if (maxTurns) args.push('--max-turns', String(maxTurns));
    // Optional built-in tool allowlist (`--tools`). It is unset by default, so the CLI's default set applies.
    if (Array.isArray(tools) && tools.length) args.push('--tools', tools.join(','));
    args.push(resume ? '--resume' : '--session-id', sessionId);
    return args;
  }

  function run({ cwd, text, threadId = null, model = null, effort = null, permissionMode, autonomousAuthorized, spawnOptions = {}, onEvent = () => {} }) {
    const permissions = claudePermissions({ permissionMode, autonomousAuthorized });
    const sessionId = threadId || randomUUID();
    const args = buildArgs({ sessionId, resume: Boolean(threadId), model, effort, permissionMode, autonomousAuthorized });
    if (!threadId) onEvent({ type: 'conversation', conversation: { id: sessionId, name: preview(text), preview: preview(text), model, provider: 'claude' } });
    const launch = typeof spawnOptions.wrap === 'function' ? spawnOptions.wrap([command, ...args]) : { command, args };
    return new Promise((resolve, reject) => {
      let child, settled = false, concluded = false, interruptRequested = false, failure = null, turnId = null, initialized = false, stderr = '', exited = false, graceTimer, drainTimer;
      const key = activeKey(cwd, sessionId);
      const pending = new Map();
      const write = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
      const approvalEvent = (requestId, entry, state, message) => onEvent({ type: 'approval', requestId, state,
        tool: entry.tool, toolUseId: entry.toolUseId, input: entry.input, message });
      const answer = (requestId, decision, message = decision === 'allow' ? 'Approved once in Relay.' : 'Denied in Relay.') => {
        const entry = pending.get(requestId);
        if (!entry || settled || exited || failure || interruptRequested) throw new SessionError('This approval is no longer pending.', 409, 'STALE_APPROVAL');
        // Persist the decision before letting the CLI execute. Never apply suggested permission rules.
        approvalEvent(requestId, entry, decision === 'allow' ? 'approved' : 'denied', message);
        pending.delete(requestId); clearTimeout(entry.timer);
        write({ type: 'control_response', response: { subtype: 'success', request_id: requestId,
          response: decision === 'allow' ? { behavior: 'allow', updatedInput: entry.input } : { behavior: 'deny', message } } });
      };
      const finish = (error, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(graceTimer); clearTimeout(drainTimer);
        for (const entry of pending.values()) clearTimeout(entry.timer);
        pending.clear();
        if (active.get(key)?.child === child) active.delete(key);
        if (error) reject(error); else resolve(value);
      };
      const stopChild = (signal = 'SIGTERM') => { try { if (!exited) child.kill(signal); } catch {} };
      const fail = (error) => { if (!failure) failure = error; stopChild(); };
      const parser = createClaudeStreamParser({
        onControl: (message) => {
          if (failure || settled || exited) return;
          try {
            if (message.type === 'control_cancel_request') {
              const entry = pending.get(message.request_id);
              if (entry) { approvalEvent(message.request_id, entry, 'cancelled', 'Claude cancelled this request.'); clearTimeout(entry.timer); pending.delete(message.request_id); }
              return;
            }
            if (message.type !== 'control_request') return;
            const requestId = message.request_id, request = message.request;
            if (typeof requestId !== 'string' || !requestId || requestId.length > 200 || pending.has(requestId)) throw new Error('Invalid Claude control request.');
            if (request?.subtype !== 'can_use_tool') {
              write({ type: 'control_response', response: { subtype: 'error', request_id: requestId, error: 'Relay does not support this control request.' } });
              return;
            }
            const entry = { tool: request.tool_name, toolUseId: request.tool_use_id, input: request.input };
            if (typeof entry.tool !== 'string' || entry.tool.length > 100 || (entry.toolUseId != null && (typeof entry.toolUseId !== 'string' || entry.toolUseId.length > 200)) || !entry.input || typeof entry.input !== 'object' || Array.isArray(entry.input)) throw new Error('Invalid Claude approval request.');
            // Question forms and mode changes need richer UI semantics. Fail closed until supported.
            if (['AskUserQuestion', 'ExitPlanMode', 'EnterPlanMode'].includes(entry.tool) || JSON.stringify(entry.input).length > 32000 || pending.size >= 16 || permissions.prompts !== 'host' || interruptRequested) {
              write({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response: { behavior: 'deny', message: 'Relay cannot approve this request. Select a permission mode for a new turn if needed.' } } });
              onEvent({ type: 'approval', state: 'blocked', tool: entry.tool, message: 'Unsupported interaction, permission policy, or oversized request; denied. Select next-turn permissions in Relay for mode changes.' });
              return;
            }
            pending.set(requestId, entry);
            entry.timer = setTimeout(() => { try { answer(requestId, 'deny', 'Approval expired after ten minutes.'); } catch (error) { fail(error); } }, approvalTimeoutMs);
            entry.timer.unref?.();
            approvalEvent(requestId, entry, 'pending', 'Review the complete tool input. Approval applies to this call only.');
          } catch (error) { fail(error); }
        },
        onEvent: (event) => {
          if (failure) return;
          try {
            if (event.type === 'init') {
              if (event.sessionId !== sessionId) return fail(claudeError('SESSION_MISMATCH'));
              onEvent({ type: 'permissions', requestedMode: permissions.mode, effectiveMode: event.permissionMode || null, prompts: permissions.prompts, autonomousAuthorized: permissions.autonomousAuthorized });
              if (permissions.mode !== 'bypassPermissions' && event.permissionMode === 'bypassPermissions') return fail(new SessionError('Claude reported an unauthorized permission bypass. Execution stopped.'));
              if (!turnId) { turnId = event.uuid || randomUUID(); onEvent({ type: 'turn', threadId: sessionId, turnId }); }
              return undefined;
            }
            const result = onEvent(event);
            if (event.type === 'result') child.stdin.end();
            return result;
          } catch (error) { return fail(error); }
        },
      });
      try {
        child = spawn(launch.command, launch.args, { cwd, env: childEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
      } catch (error) {
        return finish(error?.code === 'ENOENT' ? claudeError('PROVIDER_UNAVAILABLE') : claudeError('PROVIDER_ERROR'));
      }
      active.set(key, {
        child, answer,
        interrupt() {
          for (const [requestId, entry] of pending) { approvalEvent(requestId, entry, 'cancelled', 'Task stopped.'); clearTimeout(entry.timer); }
          pending.clear();
          interruptRequested = true;
          stopChild('SIGINT');
          clearTimeout(graceTimer);
          graceTimer = setTimeout(() => stopChild('SIGTERM'), interruptGraceMs);
          graceTimer.unref?.();
        },
      });
      child.stdin.on('error', () => { if (!exited && !parser.state.result) fail(claudeError('PROVIDER_ERROR')); });
      write({ type: 'control_request', request_id: 'relay-initialize', request: { subtype: 'initialize' } });
      write({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null, session_id: sessionId });
      child.stdout.on('data', (chunk) => {
        if (!initialized) { initialized = true; try { spawnOptions.onInitialized?.(); } catch (error) { fail(error); } }
        parser.push(chunk);
      });
      child.stderr.on('data', (chunk) => { stderr = `${stderr}${chunk}`.slice(-4096); });
      child.on('error', (error) => { exited = true; finish(error?.code === 'ENOENT' ? claudeError('PROVIDER_UNAVAILABLE') : claudeError('PROVIDER_ERROR')); });
      const conclude = (code, signal) => {
        if (concluded) return undefined;
        concluded = true;
        parser.end();
        const exit = { code, signal };
        if (failure) { failure.exit ??= exit; return finish(failure); }
        const { result, assistantError, lastRetryError } = parser.state;
        if (result?.sessionId && result.sessionId !== sessionId) return finish(Object.assign(claudeError('SESSION_MISMATCH'), { exit }));
        // A turn that finished successfully before the interrupt arrived is reported as completed.
        if (result && result.subtype === 'success' && !result.isError && code === 0) {
          if (entitlementBlocked) { entitlementBlocked = false; invalidate(); }
          return finish(null, { status: 'completed', threadId: sessionId, turnId, exit });
        }
        if (interruptRequested) return finish(null, { status: 'interrupted', threadId: sessionId, turnId, exit });
        let reason = 'PROVIDER_ERROR';
        if (result?.subtype === 'error_max_turns' || result?.terminalReason === 'max_turns') reason = 'MAX_TURNS';
        else if (assistantError) reason = classifyClaudeError(assistantError);
        else if (result?.isError && lastRetryError) reason = classifyClaudeError(lastRetryError);
        else if (/not logged in|please run \/login|authentication/i.test(stderr)) reason = 'AUTH_REQUIRED';
        if (reason === 'NO_ENTITLEMENT') entitlementBlocked = true;
        if (reason === 'AUTH_REQUIRED' || reason === 'NO_ENTITLEMENT') invalidate();
        const error = claudeError(reason);
        error.exit = exit;
        try { onEvent({ type: 'error', code: error.code, message: error.message }); } catch {}
        return finish(error);
      };
      child.on('exit', (code, signal) => {
        exited = true;
        // Wait briefly for stdout to drain. A descendant that inherited stdout must not
        // hold the run open. The cgroup scope still owns that descendant.
        drainTimer = setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); conclude(code, signal); }, exitDrainMs);
        drainTimer.unref?.();
        child.once('close', () => { clearTimeout(drainTimer); conclude(code, signal); });
      });
    });
  }

  async function interrupt({ cwd, threadId }) {
    const entry = active.get(activeKey(cwd, threadId));
    if (!entry) throw new ProviderError('No active Claude Code run is available to stop.', 'NO_ACTIVE_TURN', 409);
    entry.interrupt();
  }

  async function loginStatus() {
    const auth = await authStatus();
    return { status: auth.state === 'no_entitlement' ? 'signed_in' : auth.state, login: 'terminal_instructions', command: CLAUDE_LOGIN_COMMAND,
      message: auth.state === 'signed_in' ? 'Claude Code is signed in.' : loginInstructions };
  }

  return {
    id: 'claude', label: 'Claude Code', requiresKnownSession: true, historySource: 'relay',
    probe, authStatus, describe, validateInput, run, interrupt, buildArgs,
    respondApproval({ cwd, threadId, requestId, decision }) {
      const entry = active.get(activeKey(cwd, threadId));
      if (!entry) throw new SessionError('This approval is no longer pending.', 409, 'STALE_APPROVAL');
      if (!['allow', 'deny'].includes(decision)) throw new SessionError('Choose allow or deny.', 400);
      entry.answer(requestId, decision);
    },
    models: async () => claudeModels,
    validateThread: async () => {},
    activeRuns: () => active.size,
    login: {
      status: loginStatus,
      start: async () => {
        const current = await loginStatus();
        return current.status === 'signed_in' ? current : { ...current, status: 'action_required', message: loginInstructions };
      },
      cancel: loginStatus,
      startStatusCode: 200,
    },
  };
}
