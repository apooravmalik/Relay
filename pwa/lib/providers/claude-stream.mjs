// Deterministic parser for `claude -p --output-format stream-json` output.
//
// The input is newline-delimited JSON, one SDK message per line. The parser turns it
// into Relay's normalized session events:
// delta, reasoning, tool, approval, retry, notice and result, plus an internal `init`.
// It never stores tool output, and it never returns raw lines that might carry
// account details.
import { StringDecoder } from 'node:string_decoder';

const retryCategories = new Set(['authentication_failed', 'oauth_org_not_allowed', 'account_on_hold', 'billing_error', 'rate_limit', 'overloaded', 'invalid_request', 'model_not_found', 'server_error', 'max_output_tokens', 'cloud_credential_error', 'unknown']);
const str = (value, max = 200) => (typeof value === 'string' ? value.slice(0, max) : null);
const num = (value) => (Number.isFinite(value) ? value : null);

export function summarizeToolInput(name, input) {
  if (!input || typeof input !== 'object') return '';
  const pick = (value, max) => (typeof value === 'string' ? value.split('\n')[0].slice(0, max) : '');
  switch (name) {
    case 'Bash': return pick(input.command, 160);
    case 'Read': case 'Edit': case 'Write': case 'MultiEdit': return pick(input.file_path, 200);
    case 'NotebookEdit': return pick(input.notebook_path, 200);
    case 'Glob': case 'Grep': return pick(input.pattern, 120);
    case 'WebSearch': return pick(input.query, 120);
    default: return '';
  }
}

export function createClaudeStreamParser({ onEvent = () => {}, onControl = () => {}, maxLineChars = 8 * 1024 * 1024, chunkChars = 16000 } = {}) {
  const decoder = new StringDecoder('utf8');
  const state = {
    sessionId: null, model: null, init: null, result: null, assistantError: null, lastRetryError: null,
    lines: 0, malformed: 0, oversized: 0, denials: [], tools: new Map(), streamed: new Set(), notices: new Set(),
  };
  let buffer = '', discarding = false, current = null, streamCount = 0;
  const emit = (event) => onEvent(event);
  const notice = (code, message) => {
    if (state.notices.has(code)) return;
    state.notices.add(code);
    emit({ type: 'notice', code, message });
  };
  const text = (type, value, itemId) => {
    if (typeof value !== 'string' || !value) return;
    for (let index = 0; index < value.length; index += chunkChars) emit({ type, text: value.slice(index, index + chunkChars), itemId });
  };

  function system(message) {
    if (message.subtype === 'init') {
      state.sessionId = str(message.session_id);
      state.model = str(message.model);
      state.init = { sessionId: state.sessionId, model: state.model, permissionMode: str(message.permissionMode, 40), uuid: str(message.uuid, 80) };
      emit({ type: 'init', ...state.init });
    } else if (message.subtype === 'api_retry') {
      const error = retryCategories.has(message.error) ? message.error : 'unknown';
      state.lastRetryError = error;
      emit({ type: 'retry', attempt: num(message.attempt), maxRetries: num(message.max_retries), delayMs: num(message.retry_delay_ms), error });
    } else if (message.subtype === 'permission_denied') {
      const tool = str(message.tool_name, 80) || 'a tool';
      const toolUseId = str(message.tool_use_id, 120);
      const summary = state.tools.get(toolUseId)?.summary || '';
      state.denials.push({ tool, toolUseId });
      emit({ type: 'approval', state: 'blocked', tool, toolUseId, summary,
        message: `Claude Code needed approval to use ${tool}. The request was denied by the effective permission policy or approval handler.` });
    }
  }

  function streamEvent(message) {
    const event = message.event;
    if (!event || typeof event !== 'object') return;
    if (event.type === 'message_start') {
      current = str(event.message?.id, 120) || `stream-${++streamCount}`;
      state.streamed.add(current);
    } else if (event.type === 'content_block_delta' && current) {
      const itemId = `${current}:${Number.isInteger(event.index) ? event.index : 0}`;
      if (event.delta?.type === 'text_delta') text('delta', event.delta.text, itemId);
      else if (event.delta?.type === 'thinking_delta') text('reasoning', event.delta.thinking, itemId);
    }
  }

  function assistant(message, main) {
    const body = message.message && typeof message.message === 'object' ? message.message : {};
    if (typeof message.error === 'string') state.assistantError = message.error;
    const id = str(body.id, 120);
    const streamed = Boolean(id && state.streamed.has(id));
    const content = Array.isArray(body.content) ? body.content : [];
    content.forEach((block, index) => {
      if (!block || typeof block !== 'object') return;
      if (block.type === 'text' && main && !streamed) text('delta', block.text, `${id || 'assistant'}:${index}`);
      else if (block.type === 'thinking' && main && !streamed) text('reasoning', block.thinking, `${id || 'assistant'}:${index}`);
      else if (block.type === 'tool_use') {
        const toolUseId = str(block.id, 120), name = str(block.name, 80) || 'tool';
        const summary = summarizeToolInput(name, block.input);
        if (toolUseId) state.tools.set(toolUseId, { name, summary });
        emit({ type: 'tool', phase: 'started', toolUseId, name, summary, ...(main ? {} : { parentToolUseId: str(message.parent_tool_use_id, 120) }) });
      }
    });
  }

  function user(message) {
    const content = Array.isArray(message.message?.content) ? message.message.content : [];
    for (const block of content) {
      if (block?.type !== 'tool_result') continue;
      const toolUseId = str(block.tool_use_id, 120), known = state.tools.get(toolUseId);
      emit({ type: 'tool', phase: block.is_error ? 'failed' : 'completed', toolUseId, name: known?.name || null, summary: known?.summary || '' });
    }
  }

  function result(message) {
    state.result = {
      subtype: str(message.subtype, 60) || 'unknown', isError: Boolean(message.is_error), numTurns: num(message.num_turns),
      durationMs: num(message.duration_ms), terminalReason: str(message.terminal_reason, 60), apiErrorStatus: num(message.api_error_status),
      sessionId: str(message.session_id), denials: Array.isArray(message.permission_denials) ? message.permission_denials.length : 0,
    };
    const { subtype, isError, numTurns, durationMs, terminalReason } = state.result;
    emit({ type: 'result', subtype, isError, numTurns, durationMs, terminalReason });
  }

  function handle(message) {
    const main = message.parent_tool_use_id == null;
    switch (message.type) {
      case 'control_request': case 'control_response': case 'control_cancel_request': return onControl(message);
      case 'system': return system(message);
      case 'stream_event': return main ? streamEvent(message) : undefined;
      case 'assistant': return assistant(message, main);
      case 'user': return user(message);
      case 'result': return result(message);
      default: return undefined; // Unknown and future message types are ignored.
    }
  }

  function line(raw) {
    const trimmed = raw.trim();
    if (!trimmed) return;
    state.lines++;
    let message;
    try { message = JSON.parse(trimmed); } catch { message = null; }
    if (!message || typeof message !== 'object' || Array.isArray(message) || typeof message.type !== 'string') {
      state.malformed++;
      notice('MALFORMED_OUTPUT', 'Relay skipped provider output it could not read.');
      return;
    }
    handle(message);
  }

  function consume(data) {
    let start = 0;
    for (let end = data.indexOf('\n'); end >= 0; end = data.indexOf('\n', start)) {
      const piece = data.slice(start, end);
      start = end + 1;
      if (discarding) { discarding = false; continue; }
      const whole = buffer + piece;
      buffer = '';
      if (whole.length > maxLineChars) { oversized(); continue; }
      line(whole);
    }
    if (start < data.length && !discarding) {
      buffer += data.slice(start);
      if (buffer.length > maxLineChars) { buffer = ''; discarding = true; oversized(); }
    }
  }
  function oversized() {
    state.oversized++;
    notice('OVERSIZED_OUTPUT', 'Relay skipped a provider message that exceeded the size limit.');
  }

  return {
    state,
    push(chunk) { consume(typeof chunk === 'string' ? chunk : decoder.write(chunk)); },
    end() {
      const rest = decoder.end();
      if (rest) consume(rest);
      if (buffer && !discarding) line(buffer);
      buffer = ''; discarding = false;
      return state;
    },
  };
}
