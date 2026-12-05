# Relay product requirements

**Updated 6 December 2026.** Current implementation is single-owner. The next
product milestone is a research-gated managed pilot for two external developers.

## Product summary

Relay lets one developer continue work on a VM workspace from a phone and move
that workspace between the VM and a desktop. The VM runs the project and Codex;
the phone PWA is a private controller and review surface; a desktop CLI moves
workspace state over SSH. Relay coordinates transfer and recovery. Today the
operator supplies the VM and configures Relay and Codex manually.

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

## Next milestone — assisted managed beta

The maintainer and two external developers are the target cohort. Each tester
would get an independently provisioned Linux guest, a single-owner Relay
controller, private network and SSH access, their own Codex account, and separate
workspace, session, transfer and recovery state. The first tester starts only
after the isolation and release gates pass. The second starts after workload
measurements support the additional capacity.

The research will compare isolated guests on the existing Droplet against
separate VMs, tester-provided VMs, and hosted or hybrid options. Reserve host and
recovery headroom before testing the proposed 50/25/25 allocation. Use weighted
CPU with hard ceilings where needed and bounded memory, disk, processes, and
transfer staging. Keep a bring-your-own-VM fallback if the shared host cannot
meet the isolation, capacity, or cost requirements.

The target journey is to accept a private invitation, open the assigned Relay
URL, connect a personal Codex account, work from a phone, and pair a desktop
for the verified handoff. P0 covers isolation and capacity, provisioning,
private enrollment and desktop pairing, per-owner Codex authentication, and
release and recovery. Mobile UI work can continue independently at P1. The
[managed-beta roadmap](future.md) records the decision and release gates.

## Later product scope

- Central SaaS control plane, shared multi-user tenancy, billing, and
  provider-independent orchestration.
- General environment reconstruction and automatic cloud lifecycle management.
- A browser IDE, general shell/terminal, or replacement for SSH/Termius.
- Automatic phone-triggered desktop sync or a desktop background agent.
- Collaborative editing, CRDTs, multi-agent orchestration, or a source editor.
- Automatic database backup/restore or transfer of external volumes.

A versioned desktop launcher or release archive is part of the pilot. An NPX
launcher is a distribution option under evaluation. The current `relay`
executable runs from a checkout and the Node package is private.

## Trust and product constraints

Codex tasks run with the VM service user's broad filesystem privileges and no
interactive command approval. The Tailnet owner is trusted with that access.
Tailscale Serve is the private entry point. The managed pilot requires a tested
guest and network boundary around each tester. Guest code must be isolated from
other instances, the maintainer's data, and host administrative resources.
Same-user SSH and privileged VM users operate outside Relay's transfer guards.
Disclose infrastructure administrators' potential access to guest data and
credentials to testers.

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

The maintainer deployment has a real reconnect and plain import result. For
external onboarding, additionally verify fresh state and separate credentials
in two disposable instances, private access and revocation, host protection
under bounded resource pressure, a reproducible release, and share-safe
diagnostics. See [current progress](progress.md) and the
[managed-beta release gates](research/managed-beta/BETA_RELEASE_GATES.md).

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
