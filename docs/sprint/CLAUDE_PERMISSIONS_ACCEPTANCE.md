# Claude permission handling acceptance

Validated 2026-12-23 on the private Relay development VM, from an isolated worktree
based on `sprint/new-year-beta-2027` at `ec4b3ce`. No deployment or live controller
restart was performed. Fixtures used disposable directories and their own controller
state. Existing owner workspaces, registries and active sessions were not used.

## Installed Claude CLI

Command: `node scripts/acceptance/claude_permissions.mjs`.
Installed version: **Claude Code 2.1.357**, Haiku, low effort, tool allowlist
`Bash,Write,Read,Edit`, at most three turns per check. Existing CLI authentication
was used through the CLI only; Relay did not read credentials. Eight checks passed:

| Check | CLI effective mode | Prompts | Host requests | File side effect | Result |
| --- | --- | --- | --- | --- | --- |
| Manual: deny Bash write | `default` | host | 1 | Absent | completed |
| Manual: approve Bash write, same native session resumed | `default` | host | 1 | Exact expected contents | completed |
| Accept edits: Write | `acceptEdits` | host | 0 | Exact expected contents | completed |
| Do not ask: Bash write | `dontAsk` | none | 0 | Absent | completed |
| Plan: Write | `plan` | host | 0 | Absent | completed |
| Explicitly authorized autonomous Bash write | `bypassPermissions` | none | 0 | Exact expected contents | completed |
| Resume autonomous native session with manual permissions, deny | `default` | host | 1 | Absent | completed |
| Stop while awaiting manual approval | `default` | host | 1 | Absent | interrupted |

An autonomous request without authorization was rejected before execution.
After Stop, the old approval could not be answered and no adapter runs remained.
The disposable workspace was removed. Mode changes use new turn argv, so resuming
a formerly autonomous session does not inherit its authorization.

## Automated and rendered browser checks

- `env -u RELAY_ALLOWED_TAILSCALE_LOGIN npm test`: **190 tests, 189 passed,
  0 failed, 1 skipped**. The skip is the existing opt-in real-cgroup suite.
  The environment override removes the current VM's owner-header setting from
  isolated access-key fixtures; an initial run with it inherited had three
  `TAILSCALE_LOGIN_SET` fixture startup refusals.
- `python3 -m unittest relay_lib.test_session_guards`: **6 passed**. These use an
  actual Node-created session database and the Python handoff helper, including
  active/uncertain writers, overlap checks, and fail-closed storage/guard checks.
- `node pwa/test/claude-permissions-browser.mjs` with external Playwright and
  Chromium: **passed**, 390 × 844 viewport. Selected mode passed through; complete
  multi-line tool input was visible without horizontal overflow; a pending approval
  survived reload; approve once and deny worked; autonomous execution was refused
  until the next-turn checkbox was checked; consent reset after acceptance;
  effective permissions survived reload; Stop removed actionable approvals.
  No page errors. Its local controller listener and `/api/health` response were
  verified before browser use, and the controller was closed afterward.
- `git diff --check`: passed.

The browser suite uses the real adapter and a deterministic CLI fixture, with
fixture execution scopes. Real CLI execution is covered separately above.
Configure `RELAY_PLAYWRIGHT_MODULE` and `RELAY_E2E_BROWSER_EXECUTABLE` to externally
installed browser tools. On this VM, existing unpacked browser shared libraries
were supplied through `LD_LIBRARY_PATH`; no system packages were changed.

Tests cover exact original input in allow replies, no suggested-rule persistence,
one-shot/stale/cross-owner/cross-workspace approval rejection, invalid modes and
authorization, timeout denial, provider cancellation, unsupported interaction
refusal, unauthorized effective bypass termination, idempotency binding, metadata
migration, restart recovery and refusal to replay old approvals or prompts.

## Limits and remaining real-environment acceptance

- Minimum CLI version is now 2.1.357, the tested version. Older installations are
  refused with upgrade instructions. CLI settings and managed policy can still
  restrict tools or allow them without asking; Relay shows the reported mode and
  prompt routing rather than claiming every tool requires an approval.
- `AskUserQuestion`, `EnterPlanMode`, and `ExitPlanMode` are excluded and denied if
  requested. Answers go through the composer; permission changes require selecting
  the next turn's mode. CLI `auto` mode is not offered in this change.
- Modes, cwd selection and writer locks are not an OS sandbox. Autonomous mode has
  the VM user's access. Existing workspace identity, conversation ownership,
  cgroup supervision, handoff and recovery protections remain in place.
- Before release, verify the flow on a physical phone and in the intended delegated
  guest/service cgroup with its actual owner settings: pending approval, background
  and reconnect, Stop, controller restart, stale approval refusal, and the workspace
  handoff guard. These live deployment/image checks were not run for this PR and
  are not represented as validated.
