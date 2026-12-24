import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClaudeProvider } from '../../lib/providers/claude.mjs';

const fixture = fileURLToPath(new URL('./fake-claude.mjs', import.meta.url));

// Creates a temporary `claude` executable that runs the deterministic fake CLI.
export async function fakeClaude(extraEnv = {}, options = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), 'relay-fake-claude-'));
  const command = path.join(directory, 'claude');
  await writeFile(command, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fixture)} "$@"\n`);
  await chmod(command, 0o755);
  const log = path.join(directory, 'invocations.jsonl');
  const env = { ...process.env, FAKE_CLAUDE_LOG: log, CLAUDECODE: '1', ...extraEnv };
  const provider = createClaudeProvider({ command, env, cacheMs: 0, interruptGraceMs: 2000, exitDrainMs: 500, ...options });
  return {
    directory, command, env, provider, log,
    invocations: async () => { try { return (await readFile(log, 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse); } catch { return []; } },
    cleanup: () => rm(directory, { recursive: true, force: true }),
  };
}
