// Provider errors carry a stable code and a message that is safe to show the
// owner. Raw CLI output, stderr, paths or account details never go in `message`.
export class ProviderError extends Error {
  constructor(message, code = 'PROVIDER_ERROR', status = 502) {
    super(message);
    this.name = 'ProviderError';
    this.code = code;
    this.status = status;
  }
}

export const providerErrorMessages = {
  AUTH_REQUIRED: 'Claude Code is not signed in. Run `claude auth login` in your Relay guest terminal, then try again.',
  NO_ENTITLEMENT: 'Claude Code reported a plan, billing or account restriction. Check your Claude subscription, then try again.',
  RATE_LIMITED: 'Claude Code hit a usage or rate limit. Wait and try again.',
  UNSUPPORTED_MODEL: 'The selected Claude model is not available to this account. Choose another model.',
  MAX_TURNS: 'Claude Code stopped at the turn limit before finishing.',
  SESSION_MISMATCH: 'Claude Code reported a different session than Relay requested. The run was stopped.',
  PROVIDER_UNAVAILABLE: 'Claude Code is not installed on this machine.',
  PROVIDER_ERROR: 'Claude Code execution failed. Inspect the session events and status.',
};

// Maps the documented SDKAssistantMessageError / api_retry `error` categories.
export function classifyClaudeError(category) {
  switch (category) {
    case 'authentication_failed':
    case 'oauth_org_not_allowed':
      return 'AUTH_REQUIRED';
    case 'billing_error':
    case 'account_on_hold':
      return 'NO_ENTITLEMENT';
    case 'rate_limit':
      return 'RATE_LIMITED';
    case 'model_not_found':
      return 'UNSUPPORTED_MODEL';
    case 'max_turns':
      return 'MAX_TURNS';
    default:
      return 'PROVIDER_ERROR';
  }
}

export function claudeError(code) {
  return new ProviderError(providerErrorMessages[code] || providerErrorMessages.PROVIDER_ERROR, code in providerErrorMessages ? code : 'PROVIDER_ERROR');
}
