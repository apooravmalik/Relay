# Relay backend and frontend specification

**Implementation reference:** `main` at `dc881eb`. The deployed controller
and the proposed managed-beta architecture are tracked separately.
[Deployment](deployment.md) · [Product roadmap](future.md)

## Components

```mermaid
flowchart LR
  Phone[Phone browser / PWA] -->|private HTTPS via Tailscale Serve| HTTP[Node controller on VM loopback]
  HTTP --> UI[Static PWA assets]
  HTTP --> SQLite[(Private session SQLite)]
  HTTP --> Codex[Codex app-server child process]
  HTTP --> WS[Registered VM workspaces]
  Desktop[Desktop relay CLI] -->|SSH / rsync| Helper[VM relay-handoff helper]
  Helper --> Guard[(Shared controller SQLite guards)]
  Helper --> WS
  Helper --> Artifacts[(Encrypted retained artifacts)]
```

### PWA frontend

`pwa/public/` contains the static interface, styles, manifest, service worker,
message renderer, and session client. It uses same-origin JSON endpoints and
Server-Sent Events (SSE). The browser retains enough session identity/cursor to
reattach; persisted server events are authoritative. Closing the page closes a
subscriber only. The checked-in service worker is not a full offline data or
execution system.

### Node controller

`pwa/server.mjs` serves static files and the JSON/SSE API. It binds only to
`127.0.0.1` or `::1` (default `127.0.0.1:4388`) and requires the exact configured
Tailnet owner login header supplied by the trusted private proxy. Local
development bypass is only available with `RELAY_ALLOW_LOCAL_DEV=1` and loopback
requests. Mutating cross-origin requests are rejected. Security headers,
path containment, request-size limits, and upload limits are enforced in the
server.

The controller launches the local Codex app-server and translates protocol
notifications into stored events. It exposes no raw shell or app-server
protocol. Codex runs with the VM service user's broad permissions; this is a
single-owner trust model, not a sandbox or tenant boundary.

### Session and process ownership

`pwa/lib/sessions.mjs`, `session-store.mjs`, and `execution-scope.mjs` coordinate
one active task per workspace and at most two across unrelated workspaces.
SQLite stores session identity, request digest/idempotency key, lifecycle,
Codex thread/turn IDs, ordered committed events, recovery audit, and preview
ownership. Database mode is WAL with `synchronous=FULL`; private file modes are
enforced. Terminal event data is retained seven days and session/idempotency and
audit metadata thirty days; active and uncertain evidence is retained. Event
budgets are 64 MiB per session and 1 GiB total.

The intended production process driver uses delegated Linux cgroup v2, without
a process-group fallback. It must persist its startup fence and prove owned
process cleanup before a terminal state releases the workspace guard. If that
proof is missing, the state remains `UNCERTAIN`. The normal deployment was
verified with delegation on 6 December. Candidate runtimes must verify the
same process ownership and cleanup independently. [Deployment](deployment.md)

### Workspace and preview services

`pwa/lib/workspaces.mjs` handles configured/registered roots, creation/opening,
workspace IDs, Git metadata, file browsing, changes, diffs, policy filtering,
and uploads. `.relayignore` `protect` rules hide contents from scoped views and
AI requests; `exclude` rules omit data from transfer, with exclude taking
precedence. Task preview publication waits one second, then polls the loopback HTTP
endpoint every second for up to 60 seconds. Two consecutive responses below
HTTP 500 are required; redirects are not followed. Listener privacy and task
cgroup ownership are rechecked before publication through Tailscale. Stop,
preview removal, and task completion cancel pending publication; a cancelled
or failed Serve command is rolled back. Dev servers remain in their existing
task cgroup so task finalization stops all descendants before releasing the
workspace guard. Removing a preview removes its route; it does not stop the
whole task. Session-owned preview routes are cleaned
up before task completion. An operator can configure separately managed
workspace preview routes. Those routes use the preview application's own
lifecycle and Tailnet policy. [Preview setup](deployment.md#service-and-private-access)

### Desktop transfer CLI and VM helper

`relay` is a local Bash entry point. Python modules under `relay_lib/` implement
capture/import, manifests, plain and Git handoffs, merge review, publication,
writer fencing, and artifact handling. The desktop uses SSH (and rsync for
payload movement) to invoke a compatible VM helper. Managed operations reserve
overlapping workspace paths in shared SQLite state. A helper must use the same
controller state, registry, and workspace roots as the PWA.

## PWA API surface

All API calls require owner authorization. JSON calls use same-origin requests.
Session event streams are SSE with numeric event IDs and `after`/`Last-Event-ID`
replay cursors.

| Method and path | Purpose |
| --- | --- |
| `GET /api/health` | Controller health and authenticated owner identity |
| `GET /api/workspaces` | List registered workspaces |
| `GET /api/project-roots` | List allowed roots |
| `GET /api/project-roots/:root/directories?path=` | Browse a configured root |
| `POST /api/projects` | Create or register/open a workspace |
| `GET /api/codex/models` | List supported Codex models/settings |
| `GET /api/workspaces/:id/changes` | Changed paths and status |
| `GET /api/workspaces/:id/files?path=` | Browse visible workspace files |
| `GET /api/workspaces/:id/file?path=` | Read an allowed text file |
| `GET /api/workspaces/:id/browse-file?path=` | File metadata/preview response |
| `GET /api/workspaces/:id/diff?path=` | Read a changed-file diff |
| `POST /api/workspaces/:id/uploads` | Save one upload (maximum 10 MiB) |
| `POST` / `DELETE /api/workspaces/:id/preview` | Publish/remove an active task preview |
| `GET /api/workspaces/:id/conversations` | List visible Codex conversations |
| `GET /api/workspaces/:id/conversations/:thread` | Read conversation history |
| `DELETE /api/workspaces/:id/conversations/:thread` | Hide from Relay UI; does not delete Codex history |
| `GET /api/workspaces/:id/sessions` | List retained Relay sessions |
| `POST /api/workspaces/:id/sessions` | Start or idempotently retrieve a session |
| `GET /api/workspaces/:id/sessions/:sid` | Read session state |
| `GET /api/workspaces/:id/sessions/:sid/events?after=` | Replay/subscribe to durable events |
| `POST /api/workspaces/:id/sessions/:sid/stop` | Request explicit Stop |
| `GET` / `POST /api/workspaces/:id/sessions/:sid/recovery` | Inspect or perform audited recovery |

Legacy conversation `turns` routes remain for frontend compatibility and are
backed by the session manager. Starting a turn requires an idempotency key,
creation timestamp, prompt, and optional thread/model/effort. Reusing a key with
different input is rejected. The server does not automatically repeat prompts.

## Session lifecycle contract

```text
STARTING → RUNNING → COMPLETED
    │          ├──→ FAILED
    │          ├──→ INTERRUPTED
    │          └──→ CANCEL_REQUESTED → terminal only with stop evidence
    └──→ UNCERTAIN (guard retained; audited recovery required)
```

Browser loss does not request cancellation in the V1.4 implementation. A
terminal transition requires stop evidence and cleanup of session-owned
descendants/previews. On restart, Relay never resends a prompt. It marks a
session interrupted only when evidence proves the old execution ended;
otherwise it remains uncertain and blocks managed writes and handoffs.

## Desktop CLI and workspace handoffs

See [PC setup for Relay VM pulls](relay-setup.md) for package dependencies,
SSH prerequisites, and first-time pairing.

Supported command families include `doctor`, `first-push`, `push`, `connect`,
`pull`, `merge`, and `artifacts`. `push`/`pull` support an initial Git workflow
and a registered workspace workflow. The registered workflow supports first import of plain or
eligible Git workspaces, repeat plain/Git handoffs, dry runs, identity-bound
plans, recovery, and explicit merge review. It is not a general filesystem
sync service.

Legacy first Git handoff for an unmanaged VM:

```bash
./relay doctor --vm relay-v0
./relay push --project /absolute/path/to/project --vm relay-v0
./relay connect --project /absolute/path/to/project --vm relay-v0
./relay pull --project /absolute/path/to/project --vm relay-v0 > remote.patch
./relay pull --project /absolute/path/to/project --vm relay-v0 --apply
```

First import of a VM-created workspace (destination must not already exist):

```bash
./relay workspaces --vm relay-do-v0
./relay pull --workspace WORKSPACE_ID --into ~/Projects --vm relay-do-v0 --dry-run
./relay pull --workspace WORKSPACE_ID --into ~/Projects --vm relay-do-v0
```

First push of an existing desktop project into a new registered VM workspace:

```bash
# Discover the allowed destination roots, then select a returned ROOT_ID.
./relay first-push --project /absolute/copied-project --vm relay-do-v0 --dry-run
./relay first-push --project /absolute/copied-project --vm relay-do-v0 \
  --root-id ROOT_ID --name relay-demo --dry-run
./relay first-push --project /absolute/copied-project --vm relay-do-v0 \
  --root-id ROOT_ID --name relay-demo --apply --expect PLAN_ID
```

Review the included/excluded inventory, sizes and sensitive-file warnings before
applying the returned plan ID. The plan binds the source and destination; changed
state requires a new review. The installed helper reserves the destination,
verifies encrypted staging, publishes without replacement, registers the phone
workspace, and pairs matching desktop/VM checkpoints before reporting success.
Use `relay first-push --inspect OPERATION_ID`, `--resume OPERATION_ID`, or
`--abort OPERATION_ID` for recovery. Abort is supported before publication;
after publication, resume preserves the workspace and finishes the operation.

This release requires Linux capture/verification, CLI and helper
`0.1.0-alpha.1`, protocol 1, and the matching controller with session-store
schema 3. Implementation and local tests passed; real desktop → VM → phone
acceptance remains pending. See the [managed first-push guide](MANAGED_FIRST_PUSH.md)
for exact configuration, project limits, retention and the manual checklist.

Repeat handoff uses the same registered workspace and paired desktop path. Use
the dry-run plan ID for guarded application:

```bash
./relay push --workspace ID --project PATH --vm relay-do-v0 --dry-run --json
./relay push --workspace ID --project PATH --vm relay-do-v0 --json
./relay pull --workspace ID --into PATH --update --vm relay-do-v0 --dry-run --json
./relay pull --workspace ID --into PATH --update --vm relay-do-v0 --json
```

Git handoffs preserve the index and worktree separately. A file handoff keeps
the current commit; transferring a source commit requires explicit `--commit`
approval and descendant checks. `relay merge` prepares a review plan for
diverged changes; approve only after inspecting the endpoint versions and
conflict actions. Pending operations support inspect/resume/rollback or the
corresponding import/update recovery command; reuse the original helper and
operation identity.

The Bash CLI runs directly from the checkout or from the private desktop
tarball built with `npm pack`. See the [CLI quick start](../README.md#local-cli-quick-start)
for installation. The legacy `--project` pull emits a patch and does not
include Git-ignored changes. Use the registered workspace workflow for ignored
runtime data and repeat transfers.

Managed publication stages and verifies a complete replacement, then exchanges
the directory atomically on supported Linux filesystems. Original and proposed
trees remain recoverable until acknowledgment. Linux VM helpers fence writers
with file leases and namespace monitoring; unmanaged external writers still
need to be paused. File type and cross-filesystem support are limited; unsupported
states must fail safely. Repeat plain pulls currently capture a full payload in
some paths; incremental/resumable efficiency is tracked by RLY-017 / issue #20.

Recovery archives are authenticated age-encrypted archives with a 14-day
default TTL, 8 GiB endpoint quota, and 16 MiB free-space reserve. Each endpoint
needs its private age identity. The identity must be backed up separately and
must never be committed or transferred as project data.

## Transfer data policy

- Git ignored project files and runtime data may intentionally transfer,
  including `.env`, unless `.relayignore` excludes them.
- Dependencies/cache directories are omitted according to the transfer rules;
  `.git` internals are not copied as part of plain first import.
- Secrets are transferred as files; there is no secret scanner or secret
  reference system.
- Running databases are not automatically backed up and may be inconsistent.
- Data outside the workspace, including external Docker volumes, is not moved.
- Symlinks, nested repositories, submodules, sparse/shallow and some other Git
  states are unsupported in current import/handoff paths.

Detailed user-facing steps and policy are in [`VM_WORKSPACE_DATA_POLICY.md`](reference/VM_WORKSPACE_DATA_POLICY.md),
[`RELAY_WORKSPACE_HANDOFF.md`](reference/RELAY_WORKSPACE_HANDOFF.md), and the
[root README](../README.md) (this specification is the current overview).
