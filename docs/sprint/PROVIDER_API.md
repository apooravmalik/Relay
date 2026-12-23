# Relay provider API (M2: Claude Code alongside Codex)

Status: implemented on `sprint/new-year-beta-2027`. This is the contract the PWA builds against.
Every change here is backward compatible: a client that never sends `provider` keeps getting
today's Codex behaviour.

All endpoints use the existing owner authentication (Tailnet login or the test access key) and the
existing cross-origin mutation guard. Error bodies are `{ "error": "<safe message>", "code": "<CODE>" }`.
`code` is new. Old clients only read `error`.

## Provider ids

| id | label | runtime |
| --- | --- | --- |
| `codex` | Codex | `codex app-server --listen stdio://` (JSON-RPC), unchanged |
| `claude` | Claude Code | `claude -p --output-format stream-json` (official headless CLI) |

If a request has no `provider`, or `provider` is `null`, it means `codex`.

## GET /api/providers

Each request runs each provider's read-only probes (`--version`, `codex login status`,
`claude auth status --json`). Results are cached for 5 seconds. Relay parses only the fields named
below and never returns raw CLI output, account email or organisation.

```json
{
  "providers": [
    {
      "id": "claude",
      "label": "Claude Code",
      "installed": true,
      "version": "2.1.357",
      "compatible": true,
      "auth": { "state": "signed_in", "method": "claude.ai", "detail": null },
      "capabilities": {
        "models": [
          { "id": "default", "label": "Account default", "defaultEffort": null, "efforts": [] },
          { "id": "sonnet", "label": "Sonnet", "defaultEffort": null, "efforts": ["low", "medium", "high", "xhigh", "max"] },
          { "id": "opus", "label": "Opus", "defaultEffort": null, "efforts": ["low", "medium", "high", "xhigh", "max"] },
          { "id": "haiku", "label": "Haiku", "defaultEffort": null, "efforts": [] }
        ],
        "efforts": ["low", "medium", "high", "xhigh", "max"],
        "resume": true,
        "interrupt": true,
        "history": "relay",
        "approvals": "supported",
        "defaultPermissionMode": "manual",
        "permissionModes": [{"id":"manual","label":"Ask for approval","detail":"Existing CLI rules apply."}, {"id":"acceptEdits","label":"Accept edits","detail":"Other tools may ask."}, {"id":"plan","label":"Plan","detail":"Plan without ordinary edits."}, {"id":"dontAsk","label":"Do not ask","detail":"Deny requests needing approval."}, {"id":"bypassPermissions","label":"Autonomous","detail":"Requires per-turn authorization; full VM user access."}],
        "approvalsDetail": "Approve or deny individual tool requests in Relay. CLI rules still apply. Autonomous mode requires authorization for each turn.",
        "login": "terminal_instructions",
        "logout": false
      },
      "login": {
        "command": "claude auth login",
        "instructions": "Open a terminal on your Relay guest, run `claude auth login`, and finish sign-in in your browser. Then refresh Relay."
      }
    },
    {
      "id": "codex",
      "label": "Codex",
      "installed": true,
      "version": "0.x.y",
      "compatible": true,
      "auth": { "state": "signed_in", "detail": null },
      "capabilities": {
        "models": [{ "id": "gpt-…", "label": "…", "defaultEffort": "medium", "efforts": ["low", "medium", "high"] }],
        "efforts": ["low", "medium", "high"],
        "resume": true,
        "interrupt": true,
        "history": "native",
        "approvals": "none",
        "approvalsDetail": "Codex runs with approvals disabled inside the private VM workspace.",
        "login": "device_code",
        "logout": true
      }
    }
  ]
}
```

Field rules:

- `installed: false` means the CLI is not on the controller's `PATH`. `version` is then `null`, `auth.state` is `unknown` and the models list is empty.
- `compatible: false` means the installed CLI is too old for Relay's flags. For Claude that is any version below 2.1.357, the minimum version validated for these permission modes and host approval controls. `auth.detail` explains this. Starts are refused.
- `auth.state` is one of:
  - `signed_in`
  - `signed_out`
  - `no_entitlement`: a run reported a billing, plan or account-on-hold error. This persists until the next successful run or a fresh sign-in check.
  - `unknown`: the CLI is missing or its status could not be parsed.
  - `error`: the status probe failed.
- Codex models come from the live `model/list` catalog. They are fetched only when Codex is signed in. On failure the list is `[]` and the reason is in `auth.detail`.
- The Claude model list is a static alias catalog taken from the official model docs. Relay deliberately leaves out `fable`, because headless runs can bill it to usage credits without asking, and `opusplan`.
  - `default` means "don't pass `--model`", so the account default applies.
  - An effort is valid only when it is listed in that model's `efforts`.
- `history`:
  - `native`: the provider stores history, and Relay reads it (Codex `thread/read`).
  - `relay`: history is rebuilt from Relay's own session events. Event retention is 7 days, so older turns show as incomplete.
- `approvals`:
  - `none`: the provider never asks.
  - `blocked`: anything that needs approval is denied, and the denial is shown as an `approval` event with `state:"blocked"`.
  - `supported`: individual Claude tool approvals in the PWA. This does not override existing CLI allow/deny rules.
- `login`:
  - `device_code`: use the start and cancel endpoints below, then show `verificationUrl` and `userCode`.
  - `terminal_instructions`: Relay cannot sign in for you. Show `login.command` for the owner to run in their own guest terminal.

## GET /api/providers/:id/models

Returns `{ "models": [...] }` in the same shape as `capabilities.models`. Codex still also serves
`GET /api/codex/models` in its legacy shape: `{id,name,defaultEffort,efforts:[{id,description}]}`.

## Provider login

| Method and path | Codex | Claude |
| --- | --- | --- |
| `GET /api/providers/:id/login` | `{status, verificationUrl?, userCode?, expiresAt?, message?}` from `codex login status` | `{status, login:"terminal_instructions", command, message}` from `claude auth status --json` |
| `POST /api/providers/:id/login` | `202`: starts `codex login --device-auth` (one pending login at a time) | `200`: `{status:"action_required", login:"terminal_instructions", command:"claude auth login", message}`. No process is started. |
| `POST /api/providers/:id/login/cancel` | Cancels the pending device login | `200`: no-op, returns the current status |

`status` values:

- Codex: `signed_in`, `signed_out`, `pending`, `cancelled`, `error`, `unknown`.
- Claude: `signed_in`, `signed_out`, `unknown`, `error`, `action_required`.

The legacy `/api/codex/login`, `/api/codex/login/cancel` and `/api/codex/logout` are unchanged.

## Sessions

### POST /api/workspaces/:wid/sessions → 202 `{ session }`

```json
{
  "text": "create hello.txt containing 'relay'",
  "idempotencyKey": "16-100 chars [A-Za-z0-9_-]",
  "createdAt": 1766448000000,
  "provider": "claude",
  "threadId": null,
  "model": "haiku",
  "effort": null
}
```

- `provider` is optional and defaults to `codex`.
- `threadId` is the provider-native conversation id to resume: a Codex thread id, or a Claude Code `session_id`. Use `null` for a new conversation.
- `model` and `effort`: for Codex, both are required together or both omitted, as today. For Claude, both are optional. `model:"default"` or `null` means the account default. `effort` must be one of that model's `efforts`.

Idempotency rules:

- The same `(owner, workspace, idempotencyKey)` with the same request returns the same session and never runs twice.
- The request digest covers `text`, `threadId`, `model`, `effort`, `createdAt` and `provider`. A Codex request (no provider or `"codex"`) keeps exactly the pre-M2 digest. A retry from an old client therefore matches a row written before the upgrade.
- Reusing a key with a different prompt, settings or provider returns `409` `SESSION_CONFLICT`.

Refusals. Nothing runs and no session row is written for any of these:

| HTTP | code | when |
| --- | --- | --- |
| 400 | `UNSUPPORTED_PROVIDER` | `provider` is not `codex` or `claude` |
| 400 | `UNSUPPORTED_SETTING` | Claude model not in the catalog, or the effort is not supported by that model |
| 503 | `PROVIDER_UNAVAILABLE` | CLI not installed or incompatible version |
| 409 | `AUTH_REQUIRED` | Claude reports signed out. The message names `claude auth login`. |
| 409 | `CROSS_PROVIDER` | `threadId` belongs to a conversation of the other provider. Start a new chat with this provider instead. |
| 404 | `CONVERSATION_NOT_FOUND` | Claude `threadId` is not a Claude session that Relay started in this workspace for this owner |
| 409 | `SESSION_CONFLICT` / `WORKSPACE_BUSY` | another task of **any** provider is active or uncertain in this or an overlapping workspace, or a handoff is pending. This is the single-writer guard and it does not depend on the provider. |
| 410 | `STALE_REQUEST` | `createdAt` is more than a day old |

### Session object

```json
{
  "id": "uuid",
  "requestKey": "…",
  "workspaceId": "…",
  "provider": "claude",
  "providerSessionId": "native session id or null",
  "threadId": "same as providerSessionId (kept for old clients)",
  "turnId": "…",
  "model": "haiku",
  "effort": null,
  "state": "STARTING|RUNNING|CANCEL_REQUESTED|COMPLETED|FAILED|INTERRUPTED|UNCERTAIN",
  "phase": "starting|working|stopping|finishing|finished|recovery",
  "reason": "safe text or null",
  "createdAt": 0, "updatedAt": 0, "lastEventId": 7, "generation": 7, "eventsExpired": false
}
```

Rows written before M2 read back as `provider:"codex"`, with `providerSessionId` equal to their `threadId`.

For a new Claude conversation, `providerSessionId` is set before the CLI starts. Relay picks a UUID
and passes it with `--session-id`, then checks that the CLI's `system/init` reports the same id.
On a mismatch the run stops with `SESSION_MISMATCH`. A resume passes `--resume <id>`, and the
reported id must equal the requested one.

### Stop, recovery and restart

These work exactly as before, for both providers:

- `POST …/sessions/:id/stop`. Codex receives `turn/interrupt`. Claude receives `SIGINT`, which is the documented way to end the turn, sent only to the CLI process Relay spawned. Claude then gets `SIGTERM` after 5 seconds. After 30 seconds the cgroup scope kills everything it owns.
- `GET/POST …/sessions/:id/recovery` is unchanged.
- After a controller crash or restart, unfinished rows become `INTERRUPTED` with cgroup or boot evidence, or `UNCERTAIN` otherwise. A prompt is **never** re-sent automatically, for any provider.

### GET …/sessions/:id/events?after=N (SSE)

This is the same cursor and replay contract as before: `id:` is the event cursor, and `Last-Event-ID` or `?after=` resumes from it. Events are normalized across providers:

| type | payload | providers |
| --- | --- | --- |
| `input` | `{text}` | both |
| `status` | `{state, phase, reason}` | both |
| `phase` | `{phase}` | both |
| `conversation` | `{conversation:{id, name, preview, model, provider}}` | both |
| `turn` | `{threadId, turnId}` | both |
| `delta` | `{text, itemId}`: assistant text. Long text arrives as several deltas with the same `itemId`. | both |
| `reasoning` | `{text, itemId}` | both (Claude: thinking deltas, when the model emits them) |
| `approval` | Codex: `{}`, an auto-declined request. Claude: `{requestId?, state:"pending"\|"approved"\|"denied"\|"cancelled"\|"blocked", tool, toolUseId?, input?, summary?, message}` | both |
| `permissions` | `{requestedMode, effectiveMode, prompts, autonomousAuthorized}` from CLI init. `manual` is reported as `default` on 2.1.357. | claude |
| `tool` | `{phase:"started"\|"completed"\|"failed", toolUseId, name, summary}`. `summary` is a short, truncated description such as a file path or command. Tool output is never stored. | claude |
| `retry` | `{attempt, maxRetries, delayMs, error}` from `system/api_retry` | claude |
| `notice` | `{code, message}`: for example `MALFORMED_OUTPUT` or `OVERSIZED_OUTPUT`, after the parser skipped bad lines | claude |
| `error` | `{code, message}`: the classified provider error, emitted just before a `FAILED` status | claude |
| `result` | `{subtype, isError, numTurns, durationMs, terminalReason}` | claude |
| `preview` | `{port, url}` | both |

Clients must ignore unknown event types.

Provider error codes, used in `error` events and in `reason` text:

- `AUTH_REQUIRED`
- `NO_ENTITLEMENT`
- `RATE_LIMITED`
- `UNSUPPORTED_MODEL`
- `MAX_TURNS`
- `SESSION_MISMATCH`
- `PROVIDER_ERROR`
- `PROVIDER_UNAVAILABLE`

## Conversations

| Method and path | Behaviour |
| --- | --- |
| `GET /api/workspaces/:wid/conversations?provider=codex\|claude` | Defaults to `codex`, which is the old behaviour. Items gain `provider`. Claude items come from Relay's own session rows: one per `providerSessionId`, newest first, `name` = the first prompt (truncated). |
| `GET /api/workspaces/:wid/conversations/:id?provider=claude` | `{conversation, messages:[{role,text,turnId}], historySource:"relay", historyIncomplete}` |
| `POST /api/workspaces/:wid/conversations/:id/turns` | Legacy streaming endpoint. The body may carry `provider`, and it gets the same cross-provider checks. |
| `DELETE /api/workspaces/:wid/conversations/:id?provider=claude` | Hides a Claude conversation the same way as a Codex one |

## Claude headless invocation (for reviewers)

```
claude -p --output-format stream-json --verbose --include-partial-messages
       --input-format stream-json --permission-prompt-tool stdio
       --disallowed-tools AskUserQuestion,EnterPlanMode,ExitPlanMode
       --permission-mode <selected mode> --permission-prompts <host|none>
       --append-system-prompt <Relay VM instructions>
       [--model <alias>] [--effort <level>] [--max-turns N]
       (--session-id <new uuid> | --resume <session id>)
```

- The prompt is a JSON user message on stdin, never argv. Stdin stays open for control responses and closes after the terminal result. Relay sends the SDK `initialize` control request before the prompt.
- Each run is launched through `relay_lib/session_scope_exec.py` inside the task's own delegated cgroup, so Stop and recovery act only on processes Relay owns.
- `bypassPermissions` requires explicit `autonomousAuthorized:true` on that turn. `--dangerously-skip-permissions` is not used.
- Relay never reads or writes Claude credential files.
- Variables that would link the run to a parent interactive Claude Code session are removed from the child environment: `CLAUDECODE`, `CLAUDE_CODE_SESSION_ID`, `CLAUDE_CODE_MESSAGING_*`, `CLAUDE_CODE_ENTRYPOINT` and similar. These exist only if the controller was itself started from a Claude Code session. Owner configuration such as `ANTHROPIC_*` or `CLAUDE_CODE_EFFORT_LEVEL` passes through unchanged.

Configuration:

- `RELAY_CLAUDE_MAX_TURNS` (optional) adds `--max-turns N`. It is unset by default, matching Codex, which has no turn cap.
- The adapter also accepts an optional `tools` allowlist (`--tools`). The permission acceptance harness uses `['Bash','Read','Write','Edit']`. Production leaves it unset; the selected mode applies to the default tool set, except the unsupported interaction and mode-change tools excluded above.

If Stop arrives after the CLI has already written a successful `result`, the session is recorded as
`COMPLETED`, matching Codex, whose turn reports `completed`. Otherwise it is `INTERRUPTED`.

## Durable schema (sessions.sqlite)

- `sessions` gains a nullable `permissions TEXT` JSON column (requested mode, CLI-reported effective mode, prompt routing, per-turn authorization), plus `provider TEXT NOT NULL DEFAULT 'codex'` and `provider_session_id TEXT`, plus the index `(owner, workspace_id, provider_session_id)`. `owner` and `workspace_id` already existed.
- Additive migrations are detected by column presence. Existing rows become `provider='codex'`, and `provider_session_id` is backfilled from `thread_id`. Events, guards and audit rows are untouched.
- `PRAGMA user_version` deliberately stays `3`, because `relay_lib/export_workspace.py` refuses any other version for handoff guards. If a future change bumps it, update both sides together.
- The workspace guard (`workspace_guards` plus overlap and identity checks plus the per-workspace `flock`) has no provider dimension. Codex and Claude therefore share one writer slot per workspace, and handoffs see either provider's task as active.

## Limitations

- Claude history is rebuilt from Relay's own events. Events are kept for 7 days, and session rows for 30 days. After 30 days a Claude conversation can no longer be resumed through Relay, because resume requires a Relay-known session id. Relay does not read Claude's transcript files.
- Question forms and in-tool mode switches are unsupported and denied. Use the composer for answers and select a new mode for the next turn. Existing CLI settings (including allow/deny rules and managed policy) still apply. Permission modes and writer locks do not create an OS filesystem sandbox; autonomous commands have the service user's access.
- Claude login cannot be done from the phone. The owner runs `claude auth login` in a guest terminal.
- `no_entitlement` is inferred from a run's billing or account error. A status check alone cannot detect it.
- If the owner runs `claude --resume <same id>` in a terminal while Relay runs that session, Relay's writer guard doesn't see it. Relay guards only the runs it launches.

## Claude permission selection and approvals

Session POST bodies accept `permissionMode` and `autonomousAuthorized` only for Claude.
Modes: `manual` (default), `acceptEdits`, `plan`, `dontAsk`, `bypassPermissions`.
`manual`, `acceptEdits`, and `plan` use `--permission-prompts host`; the other two use `none`.
`bypassPermissions` requires the boolean `autonomousAuthorized:true` for each new turn, including resumes.
Unknown modes and inconsistent authorization are rejected before reservation/spawn. These fields are bound
into the idempotency digest when supplied. Legacy retries retain their digest. Consent does not carry
from an earlier turn and is never saved as a reusable PWA preference.

`GET /api/workspaces/:wid/sessions/:id` and list rows include `permissions`. Old rows have `null`,
which the PWA labels unknown rather than inventing effective permissions. Before CLI init,
`effectiveMode` is null. Once reported, metadata survives event expiration and controller restart.

`POST /api/workspaces/:wid/sessions/:id/approvals` accepts
`{"requestId":"<pending id>","decision":"allow"}` or `"deny"`. The route uses the same owner,
workspace and cross-origin checks as starts. Only the matching live session can respond. Invalid,
resolved, cancelled, timed-out or recovered requests return 409 (`STALE_APPROVAL`); malformed bodies
return 400. Relay persists the decision before writing the control response. An approval supplies
only the original tool input and applies once; suggested rules or permission-mode updates are never saved.

Pending events contain the complete tool input, with a 32,000-character input limit and at most
16 simultaneous requests. Unsupported or excessive requests are denied. Pending requests expire by
denial after ten minutes. Stop cancels them. Browser disconnect/reload preserves the live request
through durable event replay. Controller restart retains the writer/recovery guards, never repeats
the prompt or replays an approval; recovered tasks cannot accept stale approvals.

The wire format follows the official [Agent SDK permission handler](https://github.com/anthropics/claude-agent-sdk-python/blob/main/src/claude_agent_sdk/_internal/permissions.py)
and [control protocol](https://github.com/anthropics/claude-agent-sdk-python/blob/main/src/claude_agent_sdk/_internal/query.py),
verified against installed CLI 2.1.357. See [permission acceptance evidence](CLAUDE_PERMISSIONS_ACCEPTANCE.md).
