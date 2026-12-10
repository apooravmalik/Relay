> **Historical.** Proposed 8 Nov 2026 (basis: commit `870bfe8`). Much of Checkpoints A–D has since been implemented; see [V1_3_HANDOFF_PROTOCOL.md](V1_3_HANDOFF_PROTOCOL.md) and [CURRENT_PROGRESS.md](CURRENT_PROGRESS.md) for what exists and [RELAY_OPEN_PROBLEMS.md](RELAY_OPEN_PROBLEMS.md) for what remains.

# Relay V1.3 — Reliable Workspace Handoff & Portable Runtime Data

**Document type:** Product Requirements Document (PRD)  
**Status:** Proposed implementation specification  
**Prepared:** 8 November 2026  
**Basis:** `CURRENT_PROGRESS(1).md`, updated 8 November 2026, last reported pushed `main` commit `870bfe8`  
**Target:** Reliable, repeatable, single-owner local ↔ cloud development handoffs  
**Audience:** Relay developer/operator and Codex implementation agent

> **Core promise:** A developer can work locally or with an agent on a Relay VM, hand off an unfinished workspace without committing it, return to the **same local project**, and repeat this cycle without losing source files, required runtime configuration, or supported application data.

---

## 1. Executive decision

V1.3 prioritizes three things, in this order:

1. **Repeatable, conflict-aware handoffs** between an existing local destination and a VM workspace. This is the **release-defining requirement**.
2. **Secure and usable runtime-file transfer**, *without removing support for `.env`, app credentials, ignored files, or other data required to run an application*. Improve visibility, encryption, authorization, retention, and secret exposure controls—not by silently omitting essential files.
3. **Tested application-data portability**, starting with Qdrant and PostgreSQL plus clearly scoped Docker/Podman interoperability tests. Do not claim arbitrary live-volume or full machine migration.

**Do not build a Mac background polling agent as a dependency.** `relay push` and `relay pull` remain deliberate, user-initiated operations. Agent/editor hooks can be optional later.

**Do not build Firecracker orchestration or multi-tenant hosting in V1.3.** Existing single-owner credentials, VM-side Docker permissions, and PWA control-plane privileges are not a safe tenant boundary.

**Do not prescribe folder structure, code organization, language rewrite, framework, or package layout.** The implementation agent must inspect the current repository and choose a maintainable implementation using the existing tested work.

---

## 2. Evidence-based current baseline (not desired behavior)

The 8 November 2026 progress report establishes the following:

| Capability | Current reported state | V1.3 implication |
|---|---|---|
| `relay push` for Git workspaces | Git base, staged/unstaged patches, untracked and certain ignored project data sent to VM | Preserve existing behavior and tests; verify repeat-push behavior in actual `main` rather than assuming old branches were merged |
| Legacy `relay pull --project` | Git delta based on previous handoff; **does not** capture ignored-file updates | Must not be presented as complete runtime-data synchronization |
| `relay pull --workspace ID --into DIR` | Manifest-verified full import into a **new, absent** local destination | Keep safe fresh import, add a distinct guarded *update of an existing linked destination* |
| Plain workspaces | Import works; no synthetic Git commit; several Git edge states supported | Extend repeat updates without requiring Git or inventing commits |
| Sensitive/runtime files | `.env`, keys, backups, database files, build output may be included; dependency caches excluded | Treat inclusion as intentional; make visibility and storage safer |
| Capture consistency | Before/after samples and import lock; external writers are not atomically paused | Add bounded capture guarantees and explicit database-aware exports |
| Exports | VM exports not automatically expiring or quota-limited | Add retention, disk-space checks, protected cleanup |
| PWA | Single-owner workspace list, Codex sessions, diffs, file upload, private previews | Preserve functional PWA; add optional handoff status, no new public interfaces |
| RAG evidence | 101 files / 550,118,683 bytes imported; matching Qdrant snapshot restored to 38 points | Expand repeatability and validate data portability under controlled conditions |
| Automation | 27 Python and 42 PWA tests passed in last reported run | Preserve and extend; pass on target OS as well as test fixtures |
| Firecracker | Latest report says **not tested**; KVM observed | Separate track; no production isolation assertions |

**Source-of-truth rule:** The actual checked-out implementation and its tests supersede historical PRDs, assistant summaries, or work on isolated branches. In particular, inspect whether previous V1.1 repeat-push and transaction-recovery work has actually landed on the intended branch before reusing it. Do not mark prior capabilities complete from discussion alone.

### 2.1 User-facing limitation to remove

Today a user can perform a first VM → local *import*:

```text
Phone / Codex creates or modifies VM workspace
    → relay pull --workspace W --into ~/Projects/app-new
    → new local folder appears, verified
```

But `~/Projects/app-new` now exists. The current importer deliberately refuses overwriting it. The user cannot simply repeat that import after more Codex activity. The legacy Git-based pull is a different operation and does not reliably update ignored runtime data.

**V1.3 must close precisely this gap, safely.**

---

## 3. Problem statement and target users

### 3.1 Problem

A remote coding agent can create useful software and persistent project data, but developers need to resume that same work locally and then return to the cloud repeatedly. Today's safe *new-folder import* is a one-shot operation. Replacing folders manually risks losing newer work, secrets, databases, Git index state, and local edits.

### 3.2 Primary persona

A solo developer using Mac or Linux, their normal editor locally, Codex on a single-owner Relay VM, and Relay's phone PWA while away from their computer.

### 3.3 Primary user stories

- **US-01:** As a developer, I can push my locally saved unfinished code and selected runtime files to my VM without making a Git commit.
- **US-02:** I can import a newly created VM-only project into a new local folder.
- **US-03:** On the next day I can **update that same folder**, not create `project-copy-2`.
- **US-04:** If I edited locally while Codex also edited remotely, Relay tells me exactly which files disagree, preserves both originals, and offers safe reconciliation.
- **US-05:** My `.env` and other required development configuration can travel with the workspace under my chosen policy so apps remain runnable.
- **US-06:** Sensitive runtime files do not leak into public Git, accidental logs, PWA previews, analytics, or shared checkpoints.
- **US-07:** A Qdrant or PostgreSQL development database can be exported using a supported, consistent procedure and restored/tested with clear version requirements.
- **US-08:** A network failure or crash cannot cause Relay to claim a successful handoff when local and cloud states are unreconciled.

---

## 4. Product principles and hard constraints

1. **Human-in-the-loop transfer:** No permanent local daemon is required. `push`/`pull` are explicit commands. Optional hooks do not change this default.
2. **No silent data loss:** Never replace an existing destination without a verified plan and a safe recovery point. No `rm -rf` workaround.
3. **One common baseline:** Both endpoints identify the last mutually acknowledged checkpoint. Neither endpoint guesses the other side's latest state.
4. **Worktree fidelity:** Keep tracked, staged, unstaged, untracked, selected ignored files, modes, and supported Git metadata distinct. Plain folders remain plain.
5. **Runtime files are first-class:** `.env`, database backups, uploads, and application artifacts may be essential. Do not turn V1.3 into source-only syncing.
6. **Secrets remain user's choice:** Allow controlled transfer, make exposure visible, protect storage and rendering; do not automatically rewrite application configuration.
7. **Correctness before convenience:** If external writers or unsupported files make capture unsafe, refuse with a concrete remediation.
8. **No false portability claims:** A copied directory, consistent database backup, reconstructed Docker stack, and live VM checkpoint are different capabilities.
9. **Compatibility:** Preserve the existing PWA and legacy CLI paths until replacement flows are demonstrably verified.
10. **Single owner only:** V1.3 does not grant safe multi-tenant resource isolation.

---

## 5. Clear definition of a repeatable handoff

A **handoff** updates an *existing, paired workspace* using a recorded shared checkpoint, not a blind directory copy.

An example timeline:

```text
T0  Cloud: Codex creates project; Mac: no folder
    relay pull --workspace W --into ~/Projects/app
    → shared checkpoint C0; local folder is now paired with W

T1  Cloud: Codex edits app.py and creates tests/
    Mac: unchanged
    relay pull (same workspace and same local folder)
    → review cloud-only delta; apply; new shared checkpoint C1

T2  Mac: developer edits README and .env
    Cloud: unchanged since C1
    relay push
    → review changed runtime files; upload; new shared checkpoint C2

T3  Mac: developer edits app.py
    Cloud: Codex also edits app.py
    relay pull or relay push
    → CONFLICT; keep both versions and checkpoint C2 unchanged
```

### 5.1 States

| State | Meaning | Expected operation |
|---|---|---|
| `IN_SYNC` | Endpoints match their common checkpoint | No-op or fresh capture if differences emerge |
| `LOCAL_AHEAD` | Mac changed, VM matches checkpoint | Safe push candidate |
| `CLOUD_AHEAD` | VM changed, Mac matches checkpoint | Safe pull candidate |
| `BOTH_CHANGED_NON_OVERLAPPING` | Each changed different paths or safely reconcilable content | Preview; guarded reconciliation where verified |
| `CONFLICT` | Same path or related filesystem metadata changed incompatibly | Refuse direct apply; preserve versions and ask user |
| `BUSY` | Capture/apply would race an active writer or unsupported live state | Wait/stop agent or create supported consistent snapshot |
| `TRANSFER_PENDING` | Upload or local publication partially completed | Resume or reconcile from durable journal |
| `RECOVERY_REQUIRED` | One side changed but acknowledgement did not complete | Diagnose from durable artifacts, never guess ownership |
| `UNPAIRED` | Workspace has not established a destination-specific baseline | First safe import/pairing flow |

**Important:** These are transfer-consistency states. V1.3 should not claim to prevent all ordinary user edits while disconnected. It must instead detect divergence and behave safely.

### 5.2 Must-have behaviors

- Pair VM workspace ID with canonical local destination and a stable **local installation identity**, not just the folder's display name. Moving/renaming a folder must not silently pair it with the wrong project.
- Support multiple local destinations only with **separate per-destination acknowledged baselines**; do not use a single global `refs/relay/synced` to claim all devices are synchronized.
- Preserve fresh import to an absent directory.
- Add a **guarded update-to-existing-directory** path for a previously paired destination. Do not silently change the meaning of `--into` to overwrite arbitrary folders.
- Provide a dry-run/preview that lists adds, modifications, deletions, renames, file sizes, ignored/runtime files, conflicts, and estimated transfer volume.
- Use a versioned common checkpoint as the reference for both sides; include Git and non-Git files.
- Permit clean cloud-only or local-only updates.
- Permit safe disjoint reconciliation **only if** a deterministic plan is verified against current source/destination manifests. Otherwise refuse; text merges are optional within V1.3 if risk remains high.
- Treat binary files, `.env`, keys, database snapshots, and ignored files as **whole-file conflict units**, never line-merge them by default.
- If a file was deleted on one side and modified on the other, report `modify/delete` conflict; never silently delete the modified version.
- Never assume directory renames/symlinks/submodules/LFS are supported if the current importer rejects them. Return explicit `UNSUPPORTED` outcomes with guidance.
- Preserve the index/staged-versus-unstaged distinction for supported Git states or fail with an explicit limitation if a proposed path cannot round-trip it faithfully. Never claim Git fidelity while flattening stage state silently.
- A successful update advances the relevant shared checkpoint **only after** destination publication and validation.

### 5.3 Conflicts: user experience

Example:

```text
$ relay pull
Workspace: rag-lab (W-007)
Shared checkpoint: C-014

Cloud only:
  M src/retriever.py
  A tests/test_retriever.py

Local only:
  M README.md

Conflicts:
  M .env              (changed on both sides; protected whole-file)
  M storage/qdrant.db (database state; restore decision required)

No files changed. Checkpoint unchanged.
Options: relay diff | relay export --into NEW_FOLDER | resolve explicitly
```

Commands and exact flags above illustrate desired behavior; Codex may choose CLI names consistent with existing implementation. **No implied auto-overwrite or auto-merge.**

---

## 6. Checkpoint and transaction architecture

### 6.1 Checkpoint identity

Each acknowledged handoff should reference a durable checkpoint containing at least:

- workspace ID; local endpoint identity and canonical destination
- checkpoint ID and parent ID / last acknowledged common base
- source and destination endpoint fingerprints
- Git state category: committed, unborn, detached, linked-worktree, or plain
- Git HEAD where meaningful, branch, index tree, staged/unstaged metadata
- manifest of included and excluded files with relative path, type, mode, size and content digest
- separate flags or classes for `runtime-config`, `secret-sensitive`, `application-data`, `generated`, `source`
- optional referenced application-consistent database snapshot IDs and version metadata
- timestamp, transfer origin, policy version, verification outcome
- exact acknowledged export/import receipt and transfer journal reference

A checksum proves the captured bytes matched the manifest. It does **not** prove an application/database was in a logically consistent state.

### 6.2 Two-phase transfer and durable journal

Required logical phases:

```text
PLAN
  → PREPARE_SNAPSHOT
  → UPLOAD / DOWNLOAD_TO_STAGING
  → VERIFY
  → VERIFY_DESTINATION_PRECONDITIONS
  → PUBLISH_DESTINATION
  → VERIFY_PUBLISHED_STATE
  → ACKNOWLEDGE_CHECKPOINT
  → GC_ELIGIBLE
```

- All mutations should be staged outside the authoritative destination where possible.
- Use locks or leases to coordinate Relay-controlled writers; **also** detect or explicitly refuse external writers that bypass them.
- Check free space before capture, temporary transfer, publication and restoration; reserve headroom for both old and new states.
- If source changes between capture and commit, mark operation stale. Do not claim success.
- A network retry must be idempotent by operation ID and checkpoint ID.
- Journal/receipt must survive process restart. Support `resume`, `inspect`, and safe `abort` semantics (exact commands discretionary).
- If publication succeeded but acknowledgment failed, detect the published destination's fingerprint, then safely reconcile the pending operation rather than applying the same delta twice.
- Keep a recovery copy until the new checkpoint is verified and acknowledged. Never delete the only known-good copy as an early cleanup step.
- Report `SUCCESS`, `NO_OP`, `CONFLICT`, `BUSY`, `UNSUPPORTED`, `FAILED_RECOVERABLE`, and `RECOVERY_REQUIRED` distinctly.

### 6.3 Ownership / concurrency

- Maintain one logical **transfer authority** at a time, while accepting that editors can still write locally outside Relay. Use divergence detection to remain safe.
- On VM, Codex/PWA operations should cooperate with a transfer lease where available.
- A read-only pull may use a verified stable capture with idle tmux sessions, subject to race safeguards.
- An atomic replacement **push** must refuse if active processes are using the target workspace unless a verified process-aware handoff protocol exists.
- Never treat two timestamp samples as equivalent to an atomic filesystem or database snapshot.
- When user has both local and remote unsaved work, report the problem. Do not destroy one side.

---

## 7. Runtime files, `.env` and sensitive-data policy

### 7.1 Intentional product requirement

`.env` and related project-local runtime files may be necessary for tests, database connections, pipeline execution and reproducibility. **V1.3 must continue supporting their transfer** under an explicit workspace policy. The solution is **safe handling**, not automatic blanket exclusion.

### 7.2 Separate kinds of sensitive material

| Category | Examples | V1.3 behavior |
|---|---|---|
| Project runtime configuration | `.env`, `.env.local`, config files | Eligible for transfer; visible in preflight as sensitive; keep values masked in logs/UI |
| Project-specific app keys/certificates | Dev/test PEM, local service tokens | Supported under deliberate, visible policy; require specific review for first inclusion/high-risk files |
| Agent account credentials | Codex/Claude sign-in caches | Not captured from system user home or CLI credentials by workspace sync; use provider-supported authentication on remote |
| Host/cloud administrative credentials | SSH private keys, DO tokens, cloud root keys | Never auto-discover outside selected project; reject implicit transfer of host credentials and allow only explicitly justified project-scoped credentials under a separate high-risk confirmation |
| Database/application data | Qdrant snapshots, Postgres dumps, user uploads | Supported with consistency checks and sensitive-data treatment |
| Build/runtime caches | `node_modules`, virtualenv, package caches | Keep current documented exclusions unless user explicitly switches to a supported selected-data workflow |

**Compatibility requirement:** Do not silently change the set of currently included project files on existing single-owner workspaces. If upgrading introduces a sensitive-file inclusion review, show the proposed set, allow the owner to confirm the policy once per workspace/version, and fail safely rather than quietly dropping required files.

### 7.3 Required safeguards

- **Preflight inventory:** Show sensitive filenames/categories and estimated sizes **without displaying values**.
- **No value leakage:** Redact `.env` contents and known sensitive files in CLI logs, controller logs, history, telemetry, exception traces, terminal status, PWA previews and diff rendering by default. Show file presence/mode/hash metadata only when appropriate.
- **No public Git upload:** Local runtime transfer does not imply `git add`, GitHub push, or storing secret bytes in a public repository.
- **Transport security:** Use authenticated encrypted transport (the current SSH/Tailscale path can be reused); verify destination host identity. Prevent fallback to insecure plaintext copies.
- **At-rest controls:** Private permissions and owner-scoped access on VM; encrypted durable export/checkpoint artifacts if they persist beyond the workspace or leave the host. Consider envelope encryption with per-workspace keys when introducing object storage or multi-tenant operations.
- **Separate metadata from content:** Logs/manifests must not contain secret values. Content hashes themselves can disclose information about low-entropy files; restrict sensitive manifests as private artifacts.
- **Retention:** Temp exports must have TTL, quotas, clean-up receipts and safe deletion that cannot touch active workspaces. Never expire the last acknowledged recovery point without an explicit retention policy.
- **Destination safety:** Keep imported credentials in the selected local workspace with appropriate file permissions; warn when a destination is on a shared/untrusted machine.
- **Provider/API policy:** Do not move third-party CLI authentication material in violation of provider-supported flows. Project API credentials remain under the user's deliberate transfer choice.

### 7.4 Better long-term alternative: runtime secret injection

Support two policies conceptually:

**Mode A — Portable file mode (V1.3 baseline):** `.env`/project-local credentials are transferred like selected protected workspace files, encrypted in transit and protected in storage. This provides immediate compatibility with existing projects.

**Mode B — Reference/injection mode (optional V1.3 feasibility, later product):** Users register secret values or external secret references once. Relay resolves/injects them into the remote runtime when needed, and may materialize short-lived local files if the application expects `.env`. Keep these values outside general source snapshots; require user-scoped authorization and rotation controls. Docker Compose secrets or external secret-manager integrations are possible building blocks, but do not assume every app supports them transparently.

**Decision:** Build Mode A reliably now. Document and prototype Mode B only if it does not delay repeatable handoffs.

### 7.5 Threat model / scope

The initial single-owner VM has a powerful Codex account and Docker-group access. Even careful encryption of transfer artifacts does **not** prevent a process running with the same VM user privileges from reading project `.env` values. That is a deliberate trusted-workspace assumption, not a multi-tenant security guarantee. Public hosting requires separate guest isolation and access control in P2.

---

## 8. Application data and environment portability

### 8.1 Data portability categories

| Tier | Data | V1.3 promise |
|---|---|---|
| Tier 0 | Saved source files, selected ignored files, uploads | Repeatable hash-verified transfer |
| Tier 1 | Cold/offline database snapshot files | Byte-for-byte transfer plus explicit restore test |
| Tier 2 | Supported **application-consistent** Qdrant/Postgres exports | Capture through documented database tools; test restoration |
| Tier 3 | Selected Docker volumes / external data folders | Scoped experiment and documented limitations; do not claim general support |
| Tier 4 | Running processes, memory, open sockets, active agent turn | **Not V1.3** |

### 8.2 Qdrant adapter — required validation

- Discover the running Qdrant service only from explicit user-provided connection/configuration or securely validated workspace settings; do not probe arbitrary network hosts.
- Use Qdrant's documented collection snapshot API for consistent logical transfer, rather than copying a live storage directory while writers run.
- Record Qdrant version, collection, snapshot ID, size, digest, restore mode and destination compatibility restrictions.
- Verify snapshot bytes on both endpoints.
- Restore into a fresh isolated destination or newly named collection, not over an existing user database without explicit consent.
- Validate collection health and deterministic retrieval with known test vectors.
- Test a negative version-compatibility case and correct refusal.
- Preserve the already-proven cold Qdrant experiment as a regression fixture, not as proof that arbitrary live captures are safe.

Qdrant's official documentation specifies snapshot and restore APIs and version compatibility constraints: https://qdrant.tech/documentation/snapshots/

### 8.3 PostgreSQL adapter — required validation

- Use a documented consistent logical export (for example `pg_dump`) for a development database, not a raw live copy of PostgreSQL data files.
- Record database engine version, dump format, size, SHA-256, tool version, extensions/collation prerequisites and restore outcome.
- Restore into a fresh disposable destination, verify schema and row counts, then run an application-level read/write smoke test if safe.
- Never delete or replace an existing database without explicit confirmation and a recovery copy.
- Treat passwords and connection strings as secret metadata; avoid logging them.
- Clearly document limitations for roles, global objects, extensions, database clusters and versions.

PostgreSQL documents that `pg_dump` can create consistent exports while a database is being used; it is not equivalent to a complete server or production disaster-recovery backup: https://www.postgresql.org/docs/current/app-pgdump.html

### 8.4 Docker, volumes and target environment

- Capture **definitions and requirements**, not host-specific binary caches, as the default portability model.
- Detect Dockerfile, Compose files, runtime/lockfiles, image versions, ports and declared named/bind volumes where feasible.
- For selected external volumes, require an explicit capture method: stop/quiesce writer, application-aware export, or verified filesystem snapshot. No blind live-volume rsync guarantee.
- Test at least one Docker → Docker restore, and one Fedora rootless Podman/SELinux compatibility path (the latter as a documented platform-specific requirement, not automatic silent magic).
- Where Docker Compose/Buildx are missing, provide a clear preflight error or approved setup path. The PWA must not silently elevate host privileges to install system packages.
- Detect architecture, runtime and image/version incompatibility and surface a **portability report**.
- Preserve a non-portable workspace intact and provide remediation steps instead of converting it destructively.
- Do not claim process, image layer, Docker daemon, or OS migration in this release.

### 8.5 Portability report

Each supported export/import or test should be able to report:

```text
Source: Ubuntu 24.04 / Docker
Destination: Fedora / rootless Podman
Source files: verified
Runtime config: transferred; sensitive content masked
Qdrant snapshot: verified; restore passed
Node/Python dependencies: rebuild required
Compose volume label: manual/approved adjustment required
Running processes: not transferred
Status: RESTORED_WITH_ENVIRONMENT_ACTIONS
```

---

## 9. Transfer inventory, previews and UX

No large PWA redesign is needed. Prefer a readable CLI workflow and small optional PWA status surfaces.

### 9.1 Proposed user experience

First connection:

```text
relay workspaces
relay pull --workspace W --into ./my-project
    → fresh, verified import + checkpoint C0 + local pairing
```

Later:

```text
cd ./my-project
relay status
    → paired W; local changes; cloud changes; last C0
relay pull --dry-run
    → delta plan, conflicts, runtime-file warning
relay pull --apply
    → safe update into existing paired directory; checkpoint C1
```

Later after local edits:

```text
relay push --dry-run
relay push
    → safe update to paired cloud workspace; checkpoint C2
```

Exact option names must align with the existing CLI; no need to introduce duplicate commands if current commands can be extended without surprising legacy users.

### 9.2 `status` should answer

- Which workspace ID is this folder paired with?
- Which checkpoint is shared and acknowledged?
- Which endpoint is ahead?
- Are there unresolved conflicts, pending transfers or stale locks?
- Are runtime config and database snapshots included under the user's policy?
- Which files need review, including deleted/renamed/ignored files?
- Is an active Codex turn or other writer making capture unsafe?

### 9.3 PWA constraints

- Continue to support phone-first Codex sessions, file browsing, private previews and history.
- Optional handoff panel may display checkpoint ID, last direction, pending sync, conflicts and masked sensitive-file indicators.
- Do not let the PWA remotely execute arbitrary commands on the developer's Mac.
- Do not build an always-on local polling agent for this release.
- Keep high-privilege host actions out of a silently elevated PWA controller.

---

## 10. Scope / out of scope

### In V1.3

- Existing-paired-destination repeatable pull.
- Safe repeatable push for the new import/pairing workflow where eligible, reconciling with any verified legacy push functionality.
- Destination-specific shared checkpoints and durable transfer history.
- Manifest-diff plan, conflict detection, explicit refusal and safe recovery.
- Controlled inclusion of `.env` and required ignored/project data.
- Redacted previews, private transfers, export retention and disk/size controls.
- Qdrant and PostgreSQL backup/restore validation.
- Docker/Podman environment compatibility reporting.
- Verified Mac and Linux cross-platform tests where available.

### Explicitly not in V1.3

- Continuous background sync, local Mac polling daemon, editor-close hooks.
- Mobile-initiated laptop commands while laptop is asleep.
- Universal three-way auto-merge for binary or secret-bearing files.
- Broad support for unsupported Git structures (LFS, submodules, nested repos, etc.) unless separately scoped.
- Firecracker multi-tenant scheduler, guest gateway or public beta onboarding.
- Full arbitrary Docker-volume migration, full image migration, live process/memory checkpointing.
- Production-grade backups of every possible database engine.
- General multi-user authentication, billing, GPU allocation or organizational RBAC.
- Codebase restructure or framework rewrite merely for architectural aesthetics.

---

## 11. Engineering milestones and dependencies

### Checkpoint A — Baseline audit, safety and contract

**Goal:** Verify actual current code and command semantics before implementation.

Work:

- Check working branch, recent `main`, current CLI/PWA tests and previously isolated V1.1 commits.
- Document which operations already exist: first push, legacy pull, new import, repeat-push or transaction journal if actually merged.
- Establish a canonical workspace ID + local destination pairing and shared checkpoint identity.
- Record sensitive-file policy and legacy compatibility behavior.
- Create a disposable test VM workspace and local fixture; leave GeM and the working PWA alone.

**Exit:** Reproducible existing behavior, fixed input/output contract, and explicit unimplemented list.

### Checkpoint B — Repeat pull into existing paired directory

**Goal:** Update the *same* local directory safely after the first import.

Work:

- Preview deltas relative to destination-specific baseline.
- Handle changed, added, removed, renamed and selected ignored files.
- Stage a candidate update; validate source and destination before publication.
- Report local-only, cloud-only and conflict cases; preserve both originals.
- Journal interrupted updates and verify post-publication checkpoint acknowledgment.
- Keep unrelated existing directories protected.

**Exit:** VM changes can be pulled repeatedly into the same linked folder without duplicate folders or loss.

### Checkpoint C — Return trip: local → same VM workspace

**Goal:** After importing, developer edits locally and can hand changes back.

Work:

- Pair local edits with correct VM workspace/checkpoint.
- Detect cloud changes since the shared checkpoint.
- Apply safe local-only delta to VM; refuse or explicitly reconcile divergence.
- Respect live Codex/process safety; no atomic workspace replacement beneath a live writer.
- Preserve supported staging/unstaged state and selected runtime files.

**Exit:** At least three complete `pull → edit local → push → edit cloud → pull` cycles pass.

### Checkpoint D — Sensitive/runtime data handling and retention

**Goal:** Keep `.env` usability while reducing accidental exposure.

Work:

- Preflight category inventory and explicit policy for first inclusion.
- Transport/host identity checks, owner-only permissions, sensitive-log redaction, masked PWA previews.
- Encrypt durable exported payloads where persisted, or document defensible single-owner limitations if encrypted store is not yet available.
- Add TTL/quotas/cleanup for temporary exports, without deleting acknowledged recovery artifacts.
- Test large files, out-of-space behavior, and secret-file conflicts.

**Exit:** Same app remains runnable after transfer; secrets are not displayed in logs/history/previews, and transient artifacts are bounded.

### Checkpoint E — Database and environment portability test track

**Goal:** Prove supported restoration, not generic machine cloning.

Work:

- Qdrant snapshot/restore adapter and health/data test.
- PostgreSQL consistent export/restore adapter and schema/data smoke test.
- Docker ↔ Docker baseline and Fedora rootless Podman compatibility reporting.
- Capture application/service versions and actionable failures.
- Verify data handling when a database is active vs properly snapshotted.

**Exit:** A representative Qdrant app and Postgres app restore deterministically on a fresh destination; unsupported cases refuse clearly.

### Checkpoint F — Real-device acceptance and release review

**Goal:** Prove daily usability and regression safety.

Work:

- Full suite on a clean local test environment; independent native macOS test; Linux test.
- Disposable DigitalOcean end-to-end test of repeated handoffs and recovery.
- Check PWA workspace list, Codex continuity, private previews and healthy service after changes.
- Review tests below, capture timings and transfer sizes, write known limitations.
- Commit/push only after operator review. Do not deploy to personal production workspace or publish packages without approval.

**Exit:** All critical requirements and negative tests pass with reproducible evidence.

---

## 12. Test matrix (minimum)

Each test should report setup, operation, observed state, file/content hashes, checkpoint IDs, journal state and whether either endpoint was modified.

| ID | Scenario | Required result |
|---|---|---|
| SYNC-01 | First import to absent folder | Verified copy, stable pairing, checkpoint |
| SYNC-02 | Second/third pull into same paired folder | Works safely; no duplicate folder |
| SYNC-03 | Mac-only edits then push | Remote receives exactly intended delta |
| SYNC-04 | Cloud-only edits then pull | Local receives intended delta |
| SYNC-05 | Different text files edited both sides | Deterministic preview and safe reconciliation or explicit refusal |
| SYNC-06 | Same text file edited both sides | Conflict; originals preserved |
| SYNC-07 | `.env` changed on both sides | Whole-file conflict, no value leaked |
| SYNC-08 | Binary database/snapshot changed on both sides | Conflict; no auto-merge |
| SYNC-09 | Add/delete/rename/mode change | Correct treatment or explicit unsupported error |
| SYNC-10 | Git staged + unstaged + untracked | Faithful round-trip or explicit unsupported limitation |
| SYNC-11 | Plain non-Git folder | Repeat transfer without synthetic commits |
| SYNC-12 | Detached/unborn Git states | Preserve supported state without corrupting HEAD/index |
| SYNC-13 | Wrong local directory or workspace ID | Never overwrite/pair automatically |
| SYNC-14 | VM changes during capture | Refusal or retry with unmodified checkpoint |
| SYNC-15 | Local changes during import preparation | Guarded refusal, no silent overwrite |
| SYNC-16 | Active Codex writer on VM | Unsafe push refused; pull consistency protected |
| SYNC-17 | Idle tmux / Codex | Stable read-only pull allowed when safe |
| SYNC-18 | Connection lost during download | Journal supports safe resume/retry |
| SYNC-19 | Crash after destination publish, before acknowledgment | Recovery recognizes partial commit; no duplicate apply |
| SYNC-20 | Corrupt or missing transfer artifact | Hash verification fails; prior state protected |
| SYNC-21 | Low disk, file > quota, high temp usage | Clear preflight refusal and safe cleanup |
| SEC-01 | `.env` explicitly included | Runtime functions; contents not logged or previewed by default |
| SEC-02 | Project key/certificate transfer | Deliberate inclusion; private permissions; no accidental exposure |
| SEC-03 | Host SSH/agent credentials outside project | Not auto-transferred |
| SEC-04 | Export TTL and garbage collection | Only eligible temp artifacts removed; last safe recovery retained |
| DB-01 | Qdrant cold snapshot fixture | Reproduces known points/results |
| DB-02 | Qdrant supported live snapshot | Official snapshot path; restore validated |
| DB-03 | Qdrant incompatible version | Explicit compatibility error |
| DB-04 | PostgreSQL active consistent export | Restore validates schema/rows and sample query |
| DB-05 | Raw live DB directory requested | Reject or require approved consistent capture method |
| ENV-01 | Ubuntu Docker → fresh Ubuntu Docker | Builds and runs with selected config/data |
| ENV-02 | Ubuntu Docker → Fedora rootless Podman | Reports needed SELinux/UID/mount corrections |
| ENV-03 | Compose/Buildx unavailable | Actionable preflight; no silent privileged PWA install |
| CROSS-01 | Native macOS round trip | Verified independently; record limitations |
| REG-01 | Existing PWA test suite | No regression; controller remains private |

Tests involving secrets should use non-production fixtures and synthetic credentials only.

---

## 13. Release-level acceptance criteria

V1.3 is complete only when:

1. A VM-only project can be imported to a new Mac/Linux folder **and subsequently updated there** multiple times.
2. The same paired folder can send further local changes to the same VM workspace and receive later cloud changes back.
3. Conflicts across source, ignored files and database artifacts are surfaced, not silently resolved through replacement.
4. Each successful transfer has a verified, destination-specific common checkpoint; failures never advance it incorrectly.
5. Crash/retry recovery handles the case where a destination was modified but acknowledgement failed.
6. `.env`/required project-local secrets can be transferred intentionally, and a test application successfully reads them at the destination.
7. Secrets remain masked in control-plane logs, transfer history and default file/diff previews; private transfer and storage permissions are enforced.
8. Temporary exports have bounded lifetime and storage usage while useful recovery artifacts remain recoverable.
9. Qdrant and PostgreSQL supported export/restore workflows pass representative integration tests, with stated version and data-consistency limits.
10. Cross-platform behavior is tested and documented; macOS cannot be marked verified solely on Linux tests.
11. Existing `push`, legacy Git pull, new-folder import and PWA behavior remain intact or are migrated explicitly with regression tests.
12. No public VM access, new user onboarding, live personal-workspace mutation, or multi-tenant hosting is introduced implicitly.

### 13.1 Reliability / product metrics to collect

These are **measurement definitions**, not fabricated performance promises:

- Successful verified handoffs / attempted eligible handoffs.
- Correctly rejected unsafe transfers / injected unsafe-transfer tests.
- Recovery success after forced interruption at each transaction boundary.
- Incorrect checkpoint advancement count (release blocker if nonzero in controlled tests).
- Data-integrity failures after transfer/restore (release blocker if unexplained).
- P50/P95 transfer duration by payload size and file count.
- Temp export storage bytes, quota enforcement and expiry success.
- Time to resume a workspace and a representative app on destination.
- Platform-specific success rate (native macOS, Ubuntu/Linux, Fedora/Podman).

---

## 14. Risks, mitigations and decision gates

| Risk | Mitigation / release gate |
|---|---|
| Secret exposure in exports | Private transfer, redacted metadata, explicit inclusion policy, encrypted durable storage/controlled retention |
| Concurrent agent writes | Cooperative lease where possible; verify source capture; refuse unsafe external writers |
| Incomplete two-phase publication | Durable journal + destination fingerprint + idempotent recovery |
| Multiple local destinations disagree | Destination-specific base and identity; never global overwrite |
| Large data fills VM disk | Preflight usage/quota, temp reservation, max export size, cleanup |
| Live DB copied inconsistently | Qdrant snapshots, PostgreSQL logical dumps, or explicit cold capture only |
| Binary/ignored-file merge ambiguity | Whole-file conflict; preserve both and require user choice |
| Linux/macOS modes and special file types | Explicit supported type matrix and native testing |
| Fedora Podman/SELinux incompatibilities | Environment report and safe, targeted migration guidance |
| Untrusted code on single-owner VM | No multi-user onboarding; Firecracker P2 separate |
| Earlier branch features absent in `main` | Audit implementation and tests before planning; cherry-pick/reimplement only after review |

**Stop-ship conditions:** silent loss or overwrite of developer data; inconsistent checkpoint acknowledgement; failed recovery that pretends to succeed; unintended disclosure of `.env` content through logs or PWA; accidental public exposure of personal VM; false claims of safe live DB or multi-tenant migration.

---

## 15. Costs / infrastructure

Use existing personal, private DigitalOcean VM and disposable test workspaces where safe. **No new cloud provider or Firecracker host is required solely to implement V1.3.**

Potential incremental costs to budget before activation:

- Extra VM disk/volume capacity for staging and preserved recovery points.
- Snapshot/object storage if encrypted durable exports are stored off-host.
- Egress during repeated ~hundreds-of-MB database transfers.
- A *separate disposable* test VM if isolation from personal Codex/workspaces is needed.

Do not assume storage, snapshot or bandwidth is free. Measure artifacts first; pick provider and retention economics once representative transfer sizes are known.

---

## 16. Later releases, not blockers for V1.3

- Opt-in Codex/Cursor hooks for suggested/automatic **checkpoints** (not silent cloud ownership changes).
- Optional secret reference/injection integrations and credential rotation.
- More database adapters and container-volume capture plugins.
- Workspace checkpoint history UI / restore-by-checkpoint.
- Broader file-type/Git support and better merge tools.
- Persistent agent process supervision and controlled stop/resume.
- Firecracker multi-tenant compute, scheduler, tenant gateway, isolated credentials and billing.

---

## 17. Implementation handoff to Codex

Use this prompt with the document:

> Read `relay_v1_3_reliable_workspace_handoff_prd.md` and inspect the **actual current `main` branch, tests, and existing CLI/PWA behavior**. Do not assume earlier V1.1 work is merged. Preserve all working paths, including the new-folder VM import and the deliberate transfer of `.env` and required ignored project data. First explain the delta between current implementation and V1.3 requirements. Then implement **Checkpoint A**, followed by **Checkpoint B (repeat pull into an existing paired directory)**, and validate it against disposable fixtures before proceeding. Keep transfers human-initiated, avoid silent overwrites, use destination-specific checkpoints and durable recovery, and do not add Firecracker, a Mac background daemon, arbitrary remote Mac commands, or a codebase rewrite. Choose implementation structure yourself. Do not deploy or publish anything without explicit approval.

---

## 18. References and assumptions

### Current Relay evidence

- User-provided `CURRENT_PROGRESS(1).md` (8 November 2026, reported `main` commit `870bfe8`).
- Linked repository notes referenced but **not supplied in this PRD input**: `VM_WORKSPACE_DATA_POLICY.md`, `PWA_TEST_PROBLEMS.md`, `RELAY_OPEN_PROBLEMS.md`, `PWA_NEXT_STEPS.md`, `PWA_RAG_VM_TEST_PLAN.md`. Codex must inspect them in the actual repository; this PRD does not claim to have read them.

### External documentation used for technical options

- [Docker Compose secrets](https://docs.docker.com/compose/how-tos/use-secrets) — per-service secret file access; optional injection strategy, not universal environment portability.
- [Docker build secrets](https://docs.docker.com/build/building/secrets) — avoid embedding build credentials in images.
- [PostgreSQL `pg_dump`](https://www.postgresql.org/docs/current/app-pgdump.html) — consistent logical export, with stated scope and limitations.
- [Qdrant snapshots](https://qdrant.tech/documentation/snapshots/) — collection snapshot and restore semantics/version compatibility.
- [Git `merge-tree`](https://git-scm.com/docs/git-merge-tree) — possible plumbing for safe three-way Git-content planning, not a substitute for non-Git/runtime-file conflict logic.

### Explicit assumptions

- V1.3 continues the **trusted single-owner** execution model.
- The developer deliberately chooses to move workspace files, potentially including application secrets, between trusted devices.
- Local-only unsaved editor buffers cannot be captured without a local editor integration; `relay push` captures saved filesystem state.
- Source/runtime portability is achievable for supported configurations, while process-state portability is not promised.

---

**Release statement:** V1.3 is a success when Relay can safely and repeatedly synchronize **the same development workspace**, including supported runtime configuration and app data, across laptop and cloud—without destructive replacement, surprising secret omission, or pretending an unverified database copy is a consistent snapshot.
