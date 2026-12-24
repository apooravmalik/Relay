// Deterministic stand-in for the `claude` CLI, used only in tests. Its behaviour is
// selected by the prompt read from stdin, or by FAKE_CLAUDE_* environment variables.
import { appendFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const log = process.env.FAKE_CLAUDE_LOG;
// Let stdout drain before exiting: process.exit() can truncate piped output.
const done = (code) => { process.exitCode = code; };
const out = (message) => process.stdout.write(`${typeof message === 'string' ? message : JSON.stringify(message)}\n`);

if (args[0] === '--version') {
  out(`${process.env.FAKE_CLAUDE_VERSION || '2.1.355'} (Claude Code)`);
  process.exit(0);
}
if (args[0] === 'auth' && args[1] === 'status') {
  const loggedIn = process.env.FAKE_CLAUDE_LOGGED_IN !== '0';
  out({ loggedIn, authMethod: loggedIn ? 'claude.ai' : 'none', email: 'private@example.invalid', orgName: 'private' });
  process.exit(loggedIn ? 0 : 1);
}
if (!args.includes('-p')) { process.stderr.write('fake claude: unsupported invocation\n'); process.exit(2); }

const value = (flag) => { const index = args.indexOf(flag); return index >= 0 ? args[index + 1] : null; };
const requested = value('--session-id') || value('--resume');
let prompt = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { prompt += chunk; });
process.stdin.on('end', () => main(prompt.trim()));

function main(text) {
  if (log) appendFileSync(log, `${JSON.stringify({ args, prompt: text, cwd: process.cwd(), claudecode: process.env.CLAUDECODE ?? null, pid: process.pid })}\n`);
  const session = text === 'mismatch' ? '00000000-0000-4000-8000-000000000000' : requested;
  const init = { type: 'system', subtype: 'init', session_id: session, model: value('--model') || 'claude-default', permissionMode: value('--permission-mode'), uuid: `init-${process.pid}`, tools: ['Read', 'Edit'] };
  const result = (extra = {}) => ({ type: 'result', subtype: 'success', is_error: false, num_turns: 1, duration_ms: 5, result: 'done', session_id: session, total_cost_usd: 0, permission_denials: [], ...extra });
  if (text === 'crash') { process.stderr.write('fatal: something broke\n'); return done(1); }
  if (text === 'hold') {
    // Install the handler before announcing init so an early Stop cannot race it.
    if (process.env.FAKE_CLAUDE_IGNORE_SIGINT === '1') process.on('SIGINT', () => {});
    else if (process.env.FAKE_CLAUDE_SIGINT_SUCCESS === '1') process.on('SIGINT', () => { process.stdout.write(`${JSON.stringify(result())}\n`, () => process.exit(0)); });
    else process.on('SIGINT', () => { process.stdout.write(`${JSON.stringify(result({ subtype: 'error_during_execution', is_error: true, terminal_reason: 'aborted_streaming', errors: ['interrupted'] }))}\n`, () => process.exit(130)); });
  }
  out(init);
  if (text === 'hold') {
    if (process.env.FAKE_CLAUDE_PIDFILE) writeFileSync(process.env.FAKE_CLAUDE_PIDFILE, String(process.pid));
    out({ type: 'stream_event', parent_tool_use_id: null, session_id: session, event: { type: 'message_start', message: { id: 'msg_hold' } } });
    out({ type: 'stream_event', parent_tool_use_id: null, session_id: session, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'working…' } } });
    setInterval(() => {}, 1000);
    return;
  }
  if (text === 'auth' || text === 'billing' || text === 'model') {
    const error = { auth: 'authentication_failed', billing: 'billing_error', model: 'model_not_found' }[text];
    out({ type: 'assistant', parent_tool_use_id: null, session_id: session, error, message: { id: 'msg_err', content: [{ type: 'text', text: 'Request failed.' }] } });
    out(result({ is_error: true }));
    return done(1);
  }
  if (text === 'maxturns') { out(result({ subtype: 'error_max_turns', is_error: true, terminal_reason: 'max_turns' })); return done(1); }
  if (text === 'malformed') { out('{not json'); out('plain text line'); out('[1,2]'); }
  if (text === 'long') {
    out({ type: 'assistant', parent_tool_use_id: null, session_id: session, message: { id: 'msg_long', content: [{ type: 'text', text: 'x'.repeat(300000) }] } });
    out(result());
    return done(0);
  }
  if (text === 'deny') {
    out({ type: 'assistant', parent_tool_use_id: null, session_id: session, message: { id: 'msg_tool', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'npm test' } }] } });
    out({ type: 'system', subtype: 'permission_denied', tool_name: 'Bash', tool_use_id: 'toolu_1', message: 'denied', session_id: session });
    out({ type: 'user', parent_tool_use_id: null, session_id: session, message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_1', is_error: true, content: 'Permission denied' }] } });
    out(result({ permission_denials: [{ tool_name: 'Bash', tool_use_id: 'toolu_1', tool_input: { command: 'npm test' } }] }));
    return done(0);
  }
  // Default: stream a short answer, then write hello.txt with a Write tool call.
  out({ type: 'stream_event', parent_tool_use_id: null, session_id: session, event: { type: 'message_start', message: { id: 'msg_1' } } });
  out({ type: 'stream_event', parent_tool_use_id: null, session_id: session, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Creating ' } } });
  out({ type: 'stream_event', parent_tool_use_id: null, session_id: session, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hello.txt' } } });
  out({ type: 'assistant', parent_tool_use_id: null, session_id: session, message: { id: 'msg_1', content: [{ type: 'text', text: 'Creating hello.txt' }, { type: 'tool_use', id: 'toolu_w', name: 'Write', input: { file_path: path.join(process.cwd(), 'hello.txt'), content: 'relay' } }] } });
  writeFileSync(path.join(process.cwd(), 'hello.txt'), 'relay');
  out({ type: 'user', parent_tool_use_id: null, session_id: session, message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_w', content: 'ok' }] } });
  out(result());
  return done(0);
}
