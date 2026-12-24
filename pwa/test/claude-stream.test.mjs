import assert from 'node:assert/strict';
import test from 'node:test';
import { createClaudeStreamParser, summarizeToolInput } from '../lib/providers/claude-stream.mjs';

const line = (message) => `${JSON.stringify(message)}\n`;
function parse(chunks, options) {
  const events = [];
  const parser = createClaudeStreamParser({ onEvent: (event) => events.push(event), ...options });
  for (const chunk of chunks) parser.push(chunk);
  return { events, state: parser.end() };
}

test('init, streamed deltas and the duplicate assistant message are normalized once', () => {
  const { events, state } = parse([
    line({ type: 'system', subtype: 'init', session_id: 'sess-1', model: 'claude-haiku', permissionMode: 'acceptEdits', uuid: 'u1', email: 'private@example.invalid' }),
    line({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { id: 'msg_a' } } }),
    line({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Plan.' } } }),
    line({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Hel' } } }),
    line({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'lo' } } }),
    line({ type: 'assistant', parent_tool_use_id: null, message: { id: 'msg_a', content: [{ type: 'thinking', thinking: 'Plan.' }, { type: 'text', text: 'Hello' }] } }),
    line({ type: 'result', subtype: 'success', is_error: false, num_turns: 1, duration_ms: 9, session_id: 'sess-1', permission_denials: [] }),
  ]);
  assert.deepEqual(events.map((event) => event.type), ['init', 'reasoning', 'delta', 'delta', 'result']);
  assert.deepEqual(events[0], { type: 'init', sessionId: 'sess-1', model: 'claude-haiku', permissionMode: 'acceptEdits', uuid: 'u1' });
  assert.equal(events.filter((event) => event.type === 'delta').map((event) => event.text).join(''), 'Hello');
  assert.equal(events[2].itemId, 'msg_a:1');
  assert.deepEqual(events.at(-1), { type: 'result', subtype: 'success', isError: false, numTurns: 1, durationMs: 9, terminalReason: null });
  assert.equal(state.sessionId, 'sess-1');
  assert.ok(!JSON.stringify(events).includes('private@example.invalid'));
});

test('tool_use, tool_result and permission denial become tool and blocked-approval events without tool output', () => {
  const { events, state } = parse([
    line({ type: 'assistant', parent_tool_use_id: null, message: { id: 'msg_t', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'npm test\nsecond line' } }, { type: 'tool_use', id: 'toolu_2', name: 'Write', input: { file_path: '/w/hello.txt', content: 'secret content' } }] } }),
    line({ type: 'system', subtype: 'permission_denied', tool_name: 'Bash', tool_use_id: 'toolu_1', decision_reason: 'raw reason', message: 'denied' }),
    line({ type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_1', is_error: true, content: 'Permission denied' }, { type: 'tool_result', tool_use_id: 'toolu_2', content: 'secret output' }] } }),
    line({ type: 'assistant', parent_tool_use_id: 'toolu_agent', message: { id: 'msg_sub', content: [{ type: 'text', text: 'subagent text' }, { type: 'tool_use', id: 'toolu_3', name: 'Read', input: { file_path: '/w/a.js' } }] } }),
  ]);
  assert.deepEqual(events[0], { type: 'tool', phase: 'started', toolUseId: 'toolu_1', name: 'Bash', summary: 'npm test' });
  assert.deepEqual(events[1], { type: 'tool', phase: 'started', toolUseId: 'toolu_2', name: 'Write', summary: '/w/hello.txt' });
  assert.equal(events[2].type, 'approval'); assert.equal(events[2].state, 'blocked'); assert.equal(events[2].tool, 'Bash'); assert.equal(events[2].summary, 'npm test');
  assert.match(events[2].message, /cannot show approval prompts/);
  assert.deepEqual(events[3], { type: 'tool', phase: 'failed', toolUseId: 'toolu_1', name: 'Bash', summary: 'npm test' });
  assert.deepEqual(events[4], { type: 'tool', phase: 'completed', toolUseId: 'toolu_2', name: 'Write', summary: '/w/hello.txt' });
  assert.deepEqual(events[5], { type: 'tool', phase: 'started', toolUseId: 'toolu_3', name: 'Read', summary: '/w/a.js', parentToolUseId: 'toolu_agent' });
  assert.equal(events.length, 6, 'subagent text is not shown as main assistant output');
  const serialized = JSON.stringify(events);
  for (const secret of ['secret content', 'secret output', 'raw reason', 'second line']) assert.ok(!serialized.includes(secret));
  assert.equal(state.denials.length, 1);
});

test('error, retry and result events are captured for classification', () => {
  const { events, state } = parse([
    line({ type: 'system', subtype: 'api_retry', attempt: 1, max_retries: 10, retry_delay_ms: 500, error_status: 529, error: 'overloaded' }),
    line({ type: 'system', subtype: 'api_retry', attempt: 2, max_retries: 10, retry_delay_ms: 900, error: 'something-new' }),
    line({ type: 'assistant', parent_tool_use_id: null, error: 'authentication_failed', message: { id: 'msg_e', content: [{ type: 'text', text: 'Not logged in' }] } }),
    line({ type: 'result', subtype: 'error_during_execution', is_error: true, num_turns: 0, duration_ms: 1, errors: ['/home/private/path'], terminal_reason: 'api_error' }),
  ]);
  assert.deepEqual(events[0], { type: 'retry', attempt: 1, maxRetries: 10, delayMs: 500, error: 'overloaded' });
  assert.equal(events[1].error, 'unknown');
  assert.equal(state.assistantError, 'authentication_failed');
  assert.equal(state.result.subtype, 'error_during_execution'); assert.equal(state.result.isError, true); assert.equal(state.result.terminalReason, 'api_error');
  assert.ok(!JSON.stringify(events).includes('/home/private/path'));
});

test('malformed lines, blank lines and unknown types are skipped with a single notice', () => {
  const { events, state } = parse(['{not json\n', '\n', 'plain text\n', '[1,2]\n', line({ type: 'rate_limit_event', info: {} }), line({ type: 'system', subtype: 'hook_started' }), '{"type":"result","subtype":"success","is_error":false}']);
  assert.equal(state.malformed, 3);
  assert.deepEqual(events.filter((event) => event.type === 'notice'), [{ type: 'notice', code: 'MALFORMED_OUTPUT', message: 'Relay skipped provider output it could not read.' }]);
  assert.equal(events.at(-1).type, 'result', 'a final line without a newline is parsed at end()');
});

test('long output is chunked, split UTF-8 and split lines reassemble, and oversized lines are dropped', () => {
  const long = `${'é'.repeat(20000)}🙂${'z'.repeat(15000)}`;
  const payload = Buffer.from(line({ type: 'assistant', parent_tool_use_id: null, message: { id: 'msg_l', content: [{ type: 'text', text: long }] } }));
  const pieces = [];
  for (let index = 0; index < payload.length; index += 997) pieces.push(payload.subarray(index, index + 997));
  const { events } = parse(pieces, { chunkChars: 16000 });
  const deltas = events.filter((event) => event.type === 'delta');
  assert.equal(deltas.length, Math.ceil(long.length / 16000));
  assert.equal(deltas.map((event) => event.text).join(''), long);
  assert.ok(deltas.every((event) => event.itemId === 'msg_l:0'));

  const huge = line({ type: 'assistant', message: { id: 'big', content: [{ type: 'text', text: 'y'.repeat(5000) }] } });
  const oversized = parse([huge.slice(0, 2500), huge.slice(2500), line({ type: 'result', subtype: 'success', is_error: false })], { maxLineChars: 1000 });
  assert.equal(oversized.state.oversized, 1);
  assert.deepEqual(oversized.events.map((event) => event.type), ['notice', 'result']);
  assert.equal(oversized.events[0].code, 'OVERSIZED_OUTPUT');
});

test('tool summaries are short and only use non-content fields', () => {
  assert.equal(summarizeToolInput('Bash', { command: `${'a'.repeat(400)}` }).length, 160);
  assert.equal(summarizeToolInput('Edit', { file_path: '/w/x.js', old_string: 'secret' }), '/w/x.js');
  assert.equal(summarizeToolInput('mcp__x__y', { token: 'secret' }), '');
  assert.equal(summarizeToolInput('Bash', null), '');
});
