import { SessionError } from '../session-store.mjs';

export const claudePermissionModes = [
  { id: 'manual', label: 'Ask for approval', detail: 'Claude asks for tools that require permission. Existing CLI allow/deny rules still apply.' },
  { id: 'acceptEdits', label: 'Accept edits', detail: 'File edits are allowed automatically. Other tools may ask for approval.' },
  { id: 'plan', label: 'Plan', detail: 'Claude plans without making ordinary file edits. Mode changes must be selected in Relay.' },
  { id: 'dontAsk', label: 'Do not ask', detail: 'Requests that would need approval are denied automatically.' },
  { id: 'bypassPermissions', label: 'Autonomous', detail: 'Bypasses Claude permission checks for this turn. Commands can access everything available to the VM user. Workspace locks are not an OS sandbox.' },
];

export function claudePermissions({ permissionMode = 'manual', autonomousAuthorized = false } = {}) {
  if (!claudePermissionModes.some(({ id }) => id === permissionMode)) throw new SessionError('Unsupported Claude permission mode.', 400, 'UNSUPPORTED_SETTING');
  if (typeof autonomousAuthorized !== 'boolean') throw new SessionError('Invalid autonomous authorization.', 400, 'UNSUPPORTED_SETTING');
  if (permissionMode === 'bypassPermissions' && !autonomousAuthorized) throw new SessionError('Authorize autonomous access explicitly for this turn.', 400, 'AUTONOMOUS_AUTHORIZATION_REQUIRED');
  if (autonomousAuthorized && permissionMode !== 'bypassPermissions') throw new SessionError('Autonomous authorization requires autonomous mode.', 400, 'UNSUPPORTED_SETTING');
  return { mode: permissionMode, prompts: ['dontAsk', 'bypassPermissions'].includes(permissionMode) ? 'none' : 'host', autonomousAuthorized };
}
