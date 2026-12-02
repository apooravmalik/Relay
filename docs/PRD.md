# Relay product requirements

**Document status:** Current product framing, grounded in the implementation on
`main` as of 2 December 2026. The roadmap is aspirational where marked.

## Product summary

Relay lets one developer continue work on a VM workspace from a phone and move
that workspace between the VM and a desktop. The VM runs the project and Codex;
the phone PWA is a private controller and review surface; a desktop CLI moves
workspace state over SSH. Relay coordinates transfer and recovery. It does not
provide a hosted compute control plane or provision cloud machines.

## User and problem

The initial user is a developer who owns a desktop, a Linux VM, and a private
Tailnet. They want to leave an active coding task on the VM, check or continue
Codex work from a phone, inspect changes, and later bring work back to the
desktop without manually copying folders or silently overwriting either side.

The hardest product requirement is preservation of user work across disconnects,
conflicting edits, interrupted transfers, and controller restarts. The UI must
show the difference between completed, failed, interrupted, and uncertain work.
Relay must refuse an unsafe handoff instead of claiming success.

## Product goals

- Continue an existing VM Codex workspace from a private phone interface.
- Present saved conversations, session status, workspace files, changed files,
  and text diffs in a small-screen UI.
- Keep server-owned turns and retained output independent of a browser stream.
- Move a selected workspace between paired desktop and VM endpoints with
  preflight, verification, conflict handling, and recoverable publication.
- Make transfer inclusion, retained artifacts, and known limitations legible.
- Keep the supported deployment private to one trusted owner until separate
  identity and isolation work is complete.

## Current scope

The current prototype includes:

- A loopback-bound Node PWA controller that reads registered workspaces and
  starts Codex through its local app-server process interface.
- Persistent session/event state in SQLite, replay, idempotency, explicit Stop,
  and conservative `UNCERTAIN` recovery.
- Workspace creation/opening, conversation list and history, file browsing,
  changed-file/diff views, small uploads, and private preview routes.
- A local Bash/Python CLI for first transfer/import, repeat plain and eligible
  Git handoffs, reviewed merge flows, and artifact inspection/restore.
- SSH transport, manifests and hashes, durable handoff reservations, complete
  staged replacements, atomic directory exchange, writer checks, and encrypted
  recovery archives.

See [the implementation specification](spec.md) for boundaries and detail.

## Non-goals for this milestone

- Shared hosted service, multi-user tenancy, billing, or tenant isolation.
- Automatic cloud VM provisioning or environment reconstruction.
- A browser IDE, general shell/terminal, or replacement for SSH/Termius.
- Automatic phone-triggered desktop sync or a desktop background agent.
- Collaborative editing, CRDTs, multi-agent orchestration, or a source editor.
- Automatic database backup/restore or transfer of external volumes.
- `npx relay` distribution; the checked-in CLI is not a published package.

## Trust and product constraints

Codex tasks run as the VM service user with broad filesystem access and no
interactive command approval. The Tailnet owner is trusted with that VM access.
Tailscale Serve is the expected private entry point. This boundary is suitable
only for the owner's private deployment; same-user SSH code and privileged VM
users are outside the managed transfer guards.

Workspace transfers intentionally include runtime files such as `.env` and
Git-ignored project data unless `.relayignore` excludes them. Dependencies,
external volumes, and all machine configuration are not reproduced. Running
database directories are not guaranteed consistent; use native snapshots or
backups and stop writers when required.

## Product acceptance gates

Release acceptance requires all of the following on the deployed candidate:

1. A physical phone can start work, background/lock or lose connectivity, then
   reopen the same URL and recover retained output without duplicating a prompt.
2. A real Codex task is tracked and stopped using verified per-task process
   ownership; uncertain execution continues to block handoffs.
3. Updated paired desktop helpers complete plain and Git handoffs, conflicts,
   interruption recovery, and acknowledgment under shared durable guards.
4. The actual normal URL serves the intended matching frontend/backend and
   private owner authorization; deployment and rollback are evidenced.
5. Recovery storage, retention, database backup/restore, disk limits, and
   supported-platform boundaries are validated on disposable systems.

These gates are not all met. See [current progress](progress.md) and
[open problems](open-problems.md).

## Success measures

Measure a complete phone-to-VM-to-desktop journey rather than counting features:
successful reconnect/replay, zero duplicate turns, handoffs that either verify
or preserve both copies, and recovery that never unlocks a workspace without
stop evidence. Set latency, capacity, and reliability targets from measured
baselines before claiming a beta service level.

## Source material

The earlier broad cloud-compute concept is retained in [`relay_prd.md`](reference/relay_prd.md).
The initial problem statement is [`relay_problem_statement.md`](reference/relay_problem_statement.md).
This PRD narrows those ideas to the system that actually exists in this repo.
