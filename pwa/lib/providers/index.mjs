// Provider registry. Each provider exposes this explicit interface:
//   id, label, requiresKnownSession, historySource ('native' | 'relay')
//   probe()        -> { installed, version, compatible }
//   authStatus()   -> { state, method?, detail? }
//   describe()     -> the GET /api/providers entry
//   models()       -> [{ id, label, defaultEffort, efforts }]
//   validateInput(input), validateThread(cwd, threadId)
//   run({ cwd, text, threadId, model, effort, spawnOptions, onEvent }) -> { status, threadId, turnId }
//   interrupt({ cwd, threadId })
//   login?: { status(), start(), cancel(), startStatusCode }
// Errors are either SessionError, which has a status and code, or ProviderError.
import { SessionError } from '../session-store.mjs';

export const DEFAULT_PROVIDER = 'codex';

export class ProviderRegistry {
  constructor(providers, { cacheMs = 5000, now = Date.now } = {}) {
    this.providers = providers; this.cacheMs = cacheMs; this.now = now; this.cache = null;
  }
  ids() { return Object.keys(this.providers); }
  get(id) {
    const provider = Object.hasOwn(this.providers, id) ? this.providers[id] : null;
    if (!provider) throw new SessionError('Provider not found.', 404, 'UNSUPPORTED_PROVIDER');
    return provider;
  }
  async describeAll() {
    if (this.cache && this.now() - this.cache.at < this.cacheMs) return this.cache.value;
    const value = await Promise.all(this.ids().map(async (id) => {
      try { return await this.providers[id].describe(); }
      catch { return { id, label: this.providers[id].label || id, installed: false, version: null, compatible: false, auth: { state: 'error', detail: 'Provider status could not be checked.' }, capabilities: { models: [], efforts: [], resume: false, interrupt: false, history: 'none', approvals: 'none', login: 'none', logout: false } }; }
    }));
    this.cache = { at: this.now(), value };
    return value;
  }
  invalidate() { this.cache = null; }
}
