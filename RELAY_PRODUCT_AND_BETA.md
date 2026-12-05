# Relay product, progress, and beta plan

**Continue work on your own VM from your phone, then bring the unfinished workspace back to your desktop.** Relay combines a private mobile web app for Codex with a desktop CLI for verified workspace handoffs over SSH.

**Status as of December 5, 2026.** The core workflow works on the maintainer’s private setup. The normal phone URL serves the persistent-session controller, the maintainer tested reconnect on a physical phone, and a real Reel Generation project was imported to desktop with all 242 file hashes verified. The next milestone is a reproducible developer beta install and an independent run on a second setup.

**December 6 product direction.** Research an assisted managed pilot for two external developers. Each would get a separate single-owner Relay guest and sign in with their own Codex account. The existing host passed a read-only KVM capability check. Guest boot, isolation and capacity are still qualification gates. [Managed beta recommendation](docs/research/managed-beta/RECOMMENDATION.md)

## Why Relay exists

A developer’s active workspace includes more than a commit. It can contain staged and unstaged changes to the same file, new scripts, configuration, agent instructions, test fixtures, and build artifacts. When the developer leaves their desk, they need a way to continue on another machine and later recover that work with its local state intact.

The original design treated compute as replaceable and workspace state as durable. A developer would push a working directory to a disposable machine, restore its environment and selected service data, work through a phone or terminal, and pull it back. The initial proof targeted a dirty Node project with services such as PostgreSQL and Redis. The longer-term vision includes a portable environment definition, selected persistent data, a service and port manifest, agent configuration, and provider-independent compute. [Original problem statement](docs/reference/relay_problem_statement.md) · [Original product design](docs/reference/relay_prd.md)

The current product starts with a developer-managed Linux VM and makes one workflow reliable. Move a working copy to the VM, continue with Codex from a phone, review the result, then explicitly bring it home for local editing. A project created on the VM can also start with a first import. Relay needs to preserve both sides when they diverge and show when a task or transfer can safely proceed.

OpenAI already offers mobile Codex control and Remote SSH. Mutagen covers continuous, conflict-aware file sync, and modern Git can move a stash across repositories and attempt to restore its index. Relay’s product hypothesis is that a coordinated, reviewable handoff with task checks and recovery is easier than assembling those steps manually. The beta should test that with developers who bring work back to a local editor regularly. [Codex remote work](https://openai.com/index/work-with-codex-from-anywhere/) · [Mutagen synchronization](https://mutagen.io/documentation/synchronization/) · [Git stash](https://git-scm.com/docs/git-stash)

## What Relay does today

| Area | Capabilities |
| --- | --- |
| Phone workspace | Create or open a registered plain or Git workspace. Browse conversations, files, changed paths, and text diffs. Review staged and unstaged Git changes, renamed paths, and deletions. |
| Codex | Start or resume a conversation, choose a supported model and effort, stream output, and stop an active turn. The composer supports optional browser speech input and uploads a supported workspace file up to 10 MiB. Uploads become files Codex can reference by path. |
| Reconnect and recovery | A turn runs on the VM independently of a browser connection. The phone can reopen the session and replay retained events. A retried send reuses its request identity. Relay distinguishes working, completed, failed, interrupted, and uncertain execution. |
| Private previews | Open an HTTP preview for a validated loopback service via Tailscale. The controller tracks task-owned previews and cleans up their routes and processes during finalization. |
| Desktop handoff | Discover VM workspaces, preview a transfer, import into a new desktop directory, and run repeat pushes and pulls for paired plain or supported Git workspaces. Git handoffs preserve the index and working tree separately. Eligible untracked files and selected in-tree data can travel with the work. |
| Divergence and recovery | Checkpoints record the baseline for a pair. Relay can refuse an unsafe transfer, present a Git merge for review, and use retained journals and artifacts to inspect, resume, roll back, or restore work. |

On the phone, the usual path is **workspace → conversation → changes or preview**. Closing the browser detaches the viewer. The Stop control requests cancellation. If Relay cannot verify that execution has stopped, it keeps the workspace guarded and offers recovery. The UI is designed for narrow screens, long output, an anchored composer, and accessible status and recovery controls. [PWA design](docs/design.md) · [Implementation specification](docs/spec.md)

## How it works

```text
Phone PWA ── private HTTPS / Tailscale Serve ──┐
                                               ▼
                                         Node controller ── Codex app-server
                                               │                   │
                                               │              Linux task cgroups
                                               ▼                   │
Desktop CLI ── SSH / rsync ── VM helper ── shared SQLite state      │
                                │                                  │
                                └──── registered VM workspaces ────┘
                                                  │
                                         encrypted recovery artifacts
```

- **Server-owned execution.** SQLite stores the request identity, Codex thread and turn IDs, committed events, session state, and guards. The PWA replays ordered events from its last cursor. Linux cgroup v2 lets Relay verify cleanup of task-owned processes. An ambiguous controller restart leaves the workspace `UNCERTAIN`, with new tasks and managed transfers blocked until recovery establishes stop evidence. The controller never automatically resends a prompt after restart.
- **Verified handoffs.** The desktop Bash CLI and Python VM helper exchange manifests and payloads over SSH. Managed transfers reserve overlapping paths in the same SQLite state as the controller. A replacement is staged and verified before atomic directory exchange on a supported local filesystem. Linux VM writer checks use file leases and namespace monitoring through acknowledgment. The prior tree and operation journal provide a recovery path.
- **Retention.** Terminal session events are retained for seven days and session, idempotency, and recovery metadata for 30 days. Active and uncertain evidence is kept. The controller allows one managed task per workspace and two across unrelated workspaces. Persisted event budgets are 64 MiB per session and 1 GiB total. Encrypted transfer artifacts default to 14 days, 8 GiB per endpoint, and a 16 MiB minimum free-space reserve. Codex conversation history follows its own retention.
- **Trust boundary.** This is a single-owner deployment. A loopback controller accepts the configured owner identity from private Tailscale Serve. Codex runs with broad permissions as the VM service user and without interactive approval. Relay’s managed guards coordinate the PWA and compatible helpers. Independent editors, same-user SSH, and privileged VM processes require separate coordination. [System design and recovery](docs/deployment.md) · [Session and transfer specification](docs/spec.md)

### What travels with a workspace

Ordinary files can transfer even when Git ignores them. This includes hidden project files, build output, project skills, `.env` files, and database or backup files inside the workspace. Review the manifest and configure `.relayignore` before moving sensitive data. `exclude` omits data from transfer and takes precedence over `protect`. The latter hides content from scoped controller views and AI requests. The transfer path treats secret files as ordinary files and relies on the owner’s selection policy.

Dependency and cache directories such as `node_modules`, Python virtual environments, and `__pycache__` are omitted. Reinstall dependencies from checked-in manifests and lockfiles. Supported Git imports reconstruct the relevant Git state, including the index and working tree, without copying `.git` as a directory. Complex Git states such as submodules, nested repositories, sparse or shallow working copies, and Git LFS are outside the supported transfer path. Symlinks, special files, and cross-filesystem publication also have restrictions.

Use native database backups or stop writers before capturing database files. A verified file hash establishes byte equality. Application consistency requires a database-aware backup or restore check. Docker volumes outside the workspace, running processes, unrecorded environment variables, and machine configuration need their own migration steps. Keep private age identities separate from workspace files and back them up securely. [Workspace data policy](docs/reference/VM_WORKSPACE_DATA_POLICY.md) · [Current transfer specification](docs/spec.md#transfer-data-policy)

## Progress and evidence

| Milestone | What was accomplished |
| --- | --- |
| **October 2026, V0** | A Mac working copy went to a DigitalOcean VM, work continued from a phone through SSH, tmux, and Codex, and changes came back to the Mac. The GeM project built in Docker, returned HTTP 200 in a loopback smoke test, and returned a new file created from the phone. [V0 run](docs/reference/V0_STATUS_REPORT.md) |
| **October–November, phone PWA and first imports** | Relay added a mobile web workspace and chat interface, file and diff review, and private application previews. First imports added a manifest, safe staging, and verified publication for VM-created plain and Git workspaces. [Development history](docs/progress.md) |
| **November, RAG workspace** | A phone-led Python/Qdrant app was imported with 101 files and 550,118,683 bytes verified. A cold Qdrant snapshot restored 38 points and answered known queries without re-ingestion. The imported app passed 11 unit tests. A fresh local container also passed ingestion and retrieval checks after adapting its configuration for Fedora’s rootless Podman and SELinux. A subsequent plain-workspace cycle pushed five changes and pulled back three with matching checkpoints. The database transfer used a stopped service and a native snapshot. [RAG evidence](docs/reference/CURRENT_PROGRESS.md#rag-and-database-test-evidence) |
| **November, repeat Git and recovery** | Relay added paired Git and plain transfers, reviewed merges, durable reservations, atomic publication, Linux writer fencing, and encrypted retained artifacts. Disposable Linux SSH runs exercised both Git and plain paths. [Development history](docs/progress.md) · [SSH verification](docs/reference/RELAY_V1_4_SESSION_E2E_TEST_PLAN.md#exit-criteria-and-results) |
| **November, persistent sessions** | A real VM candidate continued Codex across 120 seconds with no browser subscriber and replayed matching output across two browsers. Candidate tests also exercised explicit Stop, transfer blocking while active, private preview cleanup, and recovery after a controller crash. On November 30 the normal phone URL was still on the older controller, where a closing stream could interrupt execution. [Candidate results](docs/reference/RELAY_V1_4_SESSION_E2E_TEST_PLAN.md#exit-criteria-and-results) · [November incident](docs/reference/RELAY_MOBILE_DISCONNECT_INCIDENT_2026_11_30.md) |
| **December 5, live deployment and Reel Generation** | The normal phone route served the persistent-session controller. The VM journal showed its cgroup prerequisite check passed. Two real Codex turns completed in the same Reel project thread. The maintainer also tested reconnect on a physical phone. The deployment and transfer evidence are detailed below. |

The November V1.4 run recorded **63 Node tests passed with one skipped** and **76 Python tests passed with two skipped**. It also exercised a 390 × 844 Chromium fixture for replay, duplicate-free history, Stop, and recovery. These results apply to the tested revisions. The December planning spot check passed targeted tests but left the full Node suite unverified in a restricted environment and found a guard fixture that rejected its invalid transfer ID before exercising the expected busy response. Full suites should run against the packaged beta candidate. [Historical verification matrix](docs/reference/RELAY_V1_4_SESSION_E2E_TEST_PLAN.md#exit-criteria-and-results)

### Reel Generation, the latest real project

The project is a Remotion prototype for an original portrait reel. Codex created a seven-scene composition, a project schema, reusable SVG characters and props, a script and storyboard, validation and render commands, review stills, and project-scoped Remotion skills. Relay supplied the workspace, persistent execution, private Studio preview, and transfer. Remotion produced the video.

All times below are **December 5, 2026, IST**. The evidence comes from the live service journal and session database, the Codex turn log, the transfer manifest and acknowledged desktop checkpoint, and matching MP4 hashes.

| Time | Result |
| --- | --- |
| **12:10 a.m.** | The normal private phone route reached the controller with `Delegate=yes`. The running backend matched commit `a9f30ab`. The served frontend included the working-notes UI changes from the local working tree, so the deployed combination needs to be captured in a tagged release. |
| **12:13–12:21 a.m.** | The first Reel turn completed with **849 retained events**, including a private Studio preview and a terminal `COMPLETED` event. The rollout recorded validation, type checking, tests, and review frames. The first H.264 MP4 was **42 seconds, 1080 × 1920, and 30 fps**. |
| **12:34 a.m.** | Relay acknowledged the first desktop import of this plain workspace. The checkpoint contained **242 files, 120 directories, and 18,211,064 file bytes**. Every desktop file matched its checkpoint hash, and the 15,712,816-byte MP4 matched on the VM and desktop. The snapshot contained source, skills, configuration, review stills, and the render. |
| **9:09–9:11 p.m.** | A second turn in the same Codex thread completed with its own turn ID, a private preview, and **153 retained events**. It added the two-second title card **“When the past follows us”**. The VM composition is **44 seconds**, and eight files from the original import have changed there. The latest turn reviewed a title frame. The existing MP4 on both endpoints is still the original 42-second render. |

The first dry run passed, then capture failed with `writer_unverified`. The VM tree contained **15,352 files**. Relay omitted `node_modules` from the payload, but the writer fence still inspected excluded files. Raising the VM helper’s descriptor limit from **1,024 to 32,768** cleared this run. A small fixture reproduced descriptor exhaustion with one exported file, 100 files under `node_modules`, and a limit of 64. Preview should surface the helper’s descriptor limit and the number of files the fence will inspect. The CLI should also distinguish descriptor exhaustion from other writer-check failures, preserve SSH stderr when the helper response cannot be parsed, and explain how the import destination is resolved. [RLY-003](https://github.com/apooravmalik/Relay/issues/6)

The server records establish completed turns and retained output. The physical-phone reconnect is the maintainer’s observed result because the service journal lacks individual disconnect and reattach events. The Reel evidence covers a first plain-workspace pull. Earlier RAG and SSH runs establish repeat plain and Git coverage on their tested setups.

## Developer beta and distribution

**First audience.** Two external developers who regularly bring unfinished work back to a local editor. Research separately provisioned Ubuntu guests on the existing Droplet. Each tester gets their own Relay owner context, private network access, SSH pairing, state, and Codex account. Start with one tester after qualification and expand to two after measuring capacity. If the shared host cannot satisfy the safety or resource gates, use independent VMs or an assisted bring-your-own-VM pilot. Fedora desktop and Ubuntu 24.04 guest are the first candidate platform pair.

**Distribution.** Build one versioned bundle from a tag with the desktop CLI, VM helper, controller, frontend, checksums, a compatibility manifest, and install, upgrade, rollback, and uninstall instructions. The operator provisions the managed guest and the tester connects their own Codex account. Compare authenticated prerelease or archive distribution and a versioned desktop launcher. The source repository is public and has no tracked license file, so set tester usage and redistribution terms before handing out a bundle. [GitHub releases](https://docs.github.com/en/repositories/releasing-projects-on-github/about-releases) · [GitHub licensing](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/licensing-a-repository)

| Stage | Work and exit evidence |
| --- | --- |
| **0. Qualify a guest boundary** | Compare Incus VM, direct QEMU/KVM, Firecracker and alternatives. Prove full Relay compatibility, private access, cross-guest and host denials, bounded resource use and cleanup before onboarding. [RLY-010](https://github.com/apooravmalik/Relay/issues/13) |
| **1. Capture the working build** | Commit and tag the matching controller, frontend, and helper. Show release identity in the PWA and `relay doctor`. Validate the actual private route, delegated cgroup, and owner authorization. Keep a tested backup and rollback path. [RLY-023](https://github.com/apooravmalik/Relay/issues/2) |
| **2. Make enrollment and first install diagnosable** | Automate guest provisioning, private enrollment and trusted desktop pairing. Offer owner-scoped Codex device authentication. Verify versions, SSH, cgroup delegation, disk, descriptor limits, encryption dependencies and workspace layout. [RLY-028](https://github.com/apooravmalik/Relay/issues/33) · [RLY-029](https://github.com/apooravmalik/Relay/issues/34) · [RLY-013](https://github.com/apooravmalik/Relay/issues/16) |
| **3. Reproduce the round trip** | Use a disposable Git repo with different staged and unstaged edits to the same file plus an untracked file. Push to the VM, continue from a physical phone, background or lose connectivity, reconnect to one turn, and pull back. Verify both Git diffs and the untracked file. Also exercise Stop, controlled restart, incompatible helpers, interrupted transfer recovery, disk pressure, and a conflict that leaves both copies recoverable. [RLY-020](https://github.com/apooravmalik/Relay/issues/23) · [RLY-024](https://github.com/apooravmalik/Relay/issues/26) |
| **4. Invite and measure** | Give testers the bundle, fixture repo, walkthrough, and one private support channel. Record time to first round trip, setup blockers, conflict outcomes, and independent repeat use. Capture the build and platform in redacted diagnostics. Pause expansion on lost work, a duplicate turn, or unauthorized access. |

Measure time to private login, first phone-to-desktop round trip, failure recovery and independent repeat use. Treat the current 4 GiB host and any 8 GiB upgrade as separate capacity cases. Reserve resources for the host and recovery before evaluating the proposed 50/25/25 allocation. Central SaaS, billing and provider-independent orchestration remain later work. [Managed-beta gates](docs/research/managed-beta/BETA_RELEASE_GATES.md)

### Beyond the first beta

- Make repeat pulls incremental while retaining manifest verification and recovery. Broaden support for filesystems, Git layouts, native desktop platforms, and workspace size. Improve preview readiness, small-screen latency and accessibility, working-notes display, and model-setting compatibility. [Incremental transfer](https://github.com/apooravmalik/Relay/issues/20) · [Filesystem boundaries](https://github.com/apooravmalik/Relay/issues/22) · [Preview readiness](https://github.com/apooravmalik/Relay/issues/8)
- Add native database and volume workflows, portable environment manifests, and managed secret references. Explore explicit ownership across paired copies and a constrained desktop agent for phone-requested handoffs. Those extend the original workspace-portability idea. [Environment portability](https://github.com/apooravmalik/Relay/issues/11) · [Database recovery](https://github.com/apooravmalik/Relay/issues/24) · [Phone-requested handoff](https://github.com/apooravmalik/Relay/issues/4)
- The longer-term design includes provider-independent provisioning, keeping workspace data across VM teardown with volumes or object storage, provider snapshots, and eventually checkpointing where justified. A hosted or team version needs tenant identity and revocation, isolated compute and storage, per-tenant credentials, quotas, audit, and independent isolation tests. Other agents, a constrained browser terminal, and collaboration are future product choices. [Original product design](docs/reference/relay_prd.md) · [Tenant isolation](https://github.com/apooravmalik/Relay/issues/13) · [Multi-user onboarding](https://github.com/apooravmalik/Relay/issues/14)

## Run the current checkout

### Prerequisites and private VM setup

- **Desktop.** Bash, Python 3, Git for Git workspaces, OpenSSH, `rsync`, `age`, and `age-keygen`. Keep `relay` and `relay_lib/` together. The documented Fedora desktop used Python 3.14 and age 1.3.2. The Ubuntu 24.04 VM used Python 3.12 and age 1.1.1. This revision expects a native X25519 `age1…` recipient from the default `age-keygen` invocation. [Age key-generation change](https://github.com/FiloSottile/age/releases/tag/v1.4.0)
- **VM.** Linux with cgroup v2, systemd with delegation for the controller, Node `>=22.18.0 <23`, Python 3, Codex signed in as the VM service user, Git, OpenSSH server, `rsync`, `flock`, `ss`, `age`, and `age-keygen`. Use a local filesystem suitable for SQLite WAL and atomic directory exchange, and reserve room for staged trees and recovery archives.
- **Network and service.** Bind the controller to loopback and put it behind private Tailscale Serve. Configure the exact owner login. Install `deploy/relay-pwa.service` and the delegated-cgroup drop-in from `deploy/relay-pwa-v14.conf` through a separate admin connection. Keep local development mode disabled on the VM.
- **Shared state.** Set the controller and managed helper to the same `RELAY_CONTROLLER_STATE_DIR`, `RELAY_WORKSPACE_REGISTRY_FILE`, and `RELAY_WORKSPACE_ROOTS`. Set `RELAY_ALLOWED_TAILSCALE_LOGIN`, `RELAY_PREFERENCES_FILE`, and optional `RELAY_PROJECT_ROOTS` in the controller’s private environment. Install the matching `deploy/relay-handoff` under the VM service account and grant the desktop SSH key access to that account. Verify the SSH host key when pairing. Use `RELAY_REMOTE_HELPER` on the desktop if the helper uses a custom absolute VM path.
- **Validation and recovery.** Run `node deploy/check-v14-prerequisites.mjs` in the service context. Verify that the listener is loopback-only, owner access works through the normal private route, and an unauthorized health request returns `401`. Give a candidate unit its own state, registry, workspaces, preferences, and helper. Drain work before deployment, back up session state with SQLite’s backup API or while drained, and retain the matching app and state for rollback. Keep journals, checkpoint files, and age identities available until recovery is verified. [Deployment runbook](docs/reference/RELAY_V1_4_DEPLOYMENT.md)

### First import and repeat handoff

On a configured VM, register a disposable workspace in the PWA, then discover its ID from the desktop. Set `vm` to your SSH alias and replace `WORKSPACE_ID` with the listed ID. On a first import, `--into` is an existing parent directory. Relay creates the named child inside it. Use a fresh child name.

```bash
vm=relay-vm
workspace_id=WORKSPACE_ID
parent="$HOME/Projects"
install -d "$parent"

./relay workspaces --vm "$vm" --json
./relay pull --workspace "$workspace_id" --into "$parent" --name demo --vm "$vm" --dry-run --json
./relay pull --workspace "$workspace_id" --into "$parent" --name demo --vm "$vm" --json
```

For a repeat pull, `--into` is the paired directory itself. Run the preview first. The apply example below uses `--expect` for a Git pair. Set `plan_id` to the preview’s plan ID. For a plain pair, apply with `--update` and omit `--expect`. A repeat push uses `relay push --workspace ID --project PATH --dry-run` to preview and the same command without `--dry-run` to apply. Git pushes can also use `--expect`. When an eligible Git source commit advances, approve it explicitly with `--commit` and its full ID. If the endpoints diverge, inspect the merge plan or recover the pending transfer before retrying.

```bash
destination="$parent/demo"
./relay pull --workspace "$workspace_id" --into "$destination" --update --vm "$vm" --dry-run --json

plan_id=PLAN_ID_FROM_PREVIEW
./relay pull --workspace "$workspace_id" --into "$destination" --update --vm "$vm" --expect "$plan_id" --json
```

For recovery, repeat pulls support `--inspect-update`, `--resume-update`, and `--abort-update` with the original destination. First imports use `--resume` or `--abort-import` with the original transfer ID when the journal permits. Preserve the original helper configuration and checkpoint. `relay artifacts list` and `relay artifacts restore` provide access to retained recovery data. Pause independent writers before capture. The older `--project` pull workflow remains available for Git patch export. [CLI reference](docs/spec.md#desktop-cli-and-workspace-handoffs)

### Local development and checks

```bash
RELAY_ALLOW_LOCAL_DEV=1 RELAY_WORKSPACE_ROOTS="$PWD" npm run pwa:dev

npm test
python3 -m unittest discover -s relay_lib -p 'test_*.py'
```

The local listener defaults to `http://127.0.0.1:4388`. Real SSH, delegated-cgroup, Codex, and physical-device checks require a configured disposable test deployment. Historical suites and the observed owner run provide evidence for their specific revisions and environments. The beta still needs a clean repeat on the exact artifact that testers receive. [Release test matrix](docs/reference/RELAY_V1_4_SESSION_E2E_TEST_PLAN.md)
