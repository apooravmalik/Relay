// Codex provider adapter. It wraps the existing App Server integration (../codex.mjs)
// and CodexLogin without changing their behaviour.
import { spawn as nodeSpawn } from 'node:child_process';
import { parseVersion } from './claude.mjs';

export function normalizeCodexModel(model) {
  return {
    id: model.id, label: model.name || model.id, defaultEffort: model.defaultEffort || null,
    efforts: (model.efforts || []).map((effort) => (typeof effort === 'string' ? effort : effort?.id)).filter((id) => typeof id === 'string'),
  };
}

export function createCodexProvider({
  run, interrupt, validateThread = async () => {}, validateInput = async () => {}, listModels = async () => [], login = null,
  command = 'codex', spawn = nodeSpawn, env = process.env, cacheMs = 5000, now = Date.now, commandTimeoutMs = 15000,
} = {}) {
  let probeCache = null;
  function version() {
    return new Promise((resolve) => {
      let stdout = '', settled = false, child;
      const done = (value) => { if (!settled) { settled = true; clearTimeout(timer); resolve(value); } };
      try { child = spawn(command, ['--version'], { env, stdio: ['ignore', 'pipe', 'ignore'] }); }
      catch { resolve({ installed: false, version: null, compatible: false }); return; }
      const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} done({ installed: false, version: null, compatible: false }); }, commandTimeoutMs);
      timer.unref?.();
      child.stdout?.on('data', (chunk) => { stdout = `${stdout}${chunk}`.slice(0, 4096); });
      child.on('error', () => done({ installed: false, version: null, compatible: false }));
      child.on('close', (code) => {
        const parsed = parseVersion(stdout);
        done(code === 0 ? { installed: true, version: parsed?.version || null, compatible: true } : { installed: true, version: null, compatible: false });
      });
    });
  }
  async function probe() {
    if (probeCache && now() - probeCache.at < cacheMs) return probeCache.value;
    const value = await version();
    probeCache = { at: now(), value };
    return value;
  }
  async function authStatus() {
    if (!login) return { state: 'unknown' };
    try {
      const view = await login.status();
      if (view.status === 'signed_in') return { state: 'signed_in' };
      if (view.status === 'pending') return { state: 'signed_out', detail: 'Codex sign-in is pending.' };
      if (view.status === 'error') return { state: 'error', detail: view.message || 'Codex sign-in status could not be checked.' };
      if (view.status === 'signed_out' || view.status === 'cancelled') return { state: 'signed_out' };
      return { state: 'unknown' };
    } catch { return { state: 'error', detail: 'Codex sign-in status could not be checked.' }; }
  }
  async function models() { return (await listModels()).map(normalizeCodexModel); }
  async function describe() {
    const installation = await probe();
    const auth = installation.installed ? await authStatus() : { state: 'unknown', detail: 'Codex is not installed on this machine.' };
    let catalog = [];
    if (installation.installed && auth.state === 'signed_in') {
      try { catalog = await models(); } catch { auth.detail = 'Codex models could not be listed. Refresh to try again.'; }
    }
    return {
      id: 'codex', label: 'Codex', ...installation, auth,
      capabilities: {
        models: catalog, efforts: [...new Set(catalog.flatMap((model) => model.efforts))],
        resume: true, interrupt: true, history: 'native', approvals: 'none',
        approvalsDetail: 'Codex runs with approvals disabled inside the private VM workspace.', login: 'device_code', logout: true,
      },
    };
  }
  return {
    id: 'codex', label: 'Codex', requiresKnownSession: false, historySource: 'native',
    probe, authStatus, describe, models, run, interrupt, validateThread, validateInput,
    login: login && { status: () => login.status(), start: () => login.start(), cancel: () => login.cancel(), startStatusCode: 202 },
  };
}
