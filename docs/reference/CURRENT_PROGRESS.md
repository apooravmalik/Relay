# Relay current progress

**Updated:** 8 November 2026 (Asia/Kolkata)  
**Last pushed implementation:** `870bfe8` on `main` — Add VM workspace imports and PWA testing.

## Overall state

Relay is a working single-owner prototype: a user can create a VM workspace from the phone, work with Codex, preview a loopback web app privately, and import a captured workspace into a new folder on a PC. The user completed a phone-led RAG exercise; the resulting plain workspace and its database snapshot were then imported and tested locally. This is evidence for that journey, not a claim that repeat synchronization, general environment migration, multi-user isolation, or beta onboarding is complete.

## Implemented

### CLI and workspace transfer

- `relay doctor`, `push`, `connect`, and the legacy `pull --project` use an SSH alias or Lima VM. Git push requires a repository with a commit and transfers the base bundle, staged/unstaged patches and untracked files, including Git-ignored project data. Untracked dependency/cache directories are omitted. The legacy pull remains a Git delta based on the previous handoff; it does not include ignored-file updates.
- `relay workspaces` lists registered VM workspace IDs. `relay pull --workspace ID --into DIR` previews or imports to a **new absent** local destination. It captures a private export, transfers it via rsync over SSH, verifies the manifest, reconstructs the project in local staging, and publishes with a no-replace rename. A receipt and pending transfer state support completion lookup and interrupted-transfer resume.
- A plain workspace stays plain. Supported committed, detached, linked-worktree and unborn Git states preserve the captured HEAD where present, index and working files without a synthetic commit. The importer rejects unsupported states such as symlinks, LFS, submodules, nested repositories, Git attributes, sparse/shallow repositories and conflicts. Automated tests cover these and other edge cases; Linux was exercised, but macOS has not been independently validated.
- The current policy includes Git-ignored project files, `.env`, keys, database files, backups and build output. It excludes `.git`, `node_modules`, `.venv`, `venv`, `__pycache__` and `.cache` directories; tracked files within excluded dependency/cache directories block import. Secrets are not automatically redacted or scanned out. [File and database policy](VM_WORKSPACE_DATA_POLICY.md)
- Capture uses before/after comparisons and an import lock, not an atomic filesystem snapshot or a mechanism that pauses external writers. Stop independent writers and create consistent database backups before capture. Exports on the VM are not automatically expired or quota-limited and may contain private data. Existing local destinations are never intentionally merged or replaced; repeat updates and divergence resolution remain unsupported.

### Phone PWA

- The private single-owner controller supports adding/opening registered plain or Git workspaces, chat history, streamed Codex turns, a Stop control, hidden-chat preferences, model/effort selection and speech input where supported. It offers visible-file browsing, changed-file/diff previews and private Tailscale preview links for services bound to loopback.
- The composer can upload a supported file of up to 10 MB to the workspace's `uploads/` directory and passes its relative path to Codex. This is a workspace file upload, not proof of native multimodal image input. The service worker does not provide an offline app cache.
- The reviewed fix for renamed files, staged/unstaged diffs and deleted-file diff previews was deployed to the configured DigitalOcean VM. A temporary VM Git workspace verified rename and staged/unstaged preview behavior. The user reported completing the phone RAG exercise; a full independent mobile accessibility or reconnect audit has not been completed.
- Codex turns use a powerful single-owner VM account with no interactive approval prompts. The PWA service has `NoNewPrivileges=yes`, which prevents `sudo` from elevating inside PWA-launched processes, though the same user has passwordless sudo over SSH. Membership in the Docker group itself gives substantial host access. This deployment is not a multi-tenant security boundary.

## RAG and database test evidence

- The phone-led test created a Python/Qdrant RAG app on the VM. Its reported deterministic-local flow covered ingestion, retrieval, cited excerpts, abstention, and a cold backup/restore; provider calls were mocked. VM Docker Engine and CLI were version 29.1.3. The Compose and Buildx system plugins were missing; the VM test used a temporary Compose executable and Docker's legacy builder.
- After the user finished the phone test, the one-minute monitor was stopped. The application and Qdrant containers were already stopped when the workspace was captured. A plain workspace was imported over SSH into the local `rag-lab-test/` directory. Relay and an independent manifest check verified **101 files / 550,118,683 bytes**, including file modes and directories. The local test workspace and database data are Git-ignored and were not pushed to the public repository.
- The VM and PC Qdrant collection snapshot SHA-256 matched. Restoring that snapshot into a fresh Qdrant v1.16.2 container on the PC produced a green collection with **38 points**; it returned the known observatory and Relay lab answers with citations without re-ingestion. A separate scratch copy of the imported live data also returned the expected answer.
- The imported app's **11 unit tests** passed. A local container build and real ingest/re-ingest, retrieve, cite, source-download and abstention integration check passed. Playwright using local Chrome checked the RAG app at desktop and 390 × 844 mobile sizes. The Browser plugin was unavailable. Temporary test containers were stopped; the imported copy was preserved.
- The unmodified Compose configuration failed on the Fedora PC under rootless Podman/SELinux because Qdrant could not access its bind mount. In a separate scratch copy, SELinux mount labels and an app user mapping allowed the stack and integration/browser tests to pass. Podman's default OCI image build discarded the Dockerfile health check; `--format docker` retained it. These are PC portability findings, not proof of a VM Docker failure. [Test findings](PWA_TEST_PROBLEMS.md)

## Verification summary

- Latest local Relay run: **27 Python tests and 42 PWA tests passed**. RAG app unit and integration results are separate, above.
- Existing-destination refusal, interrupted/corrupt transfers, a simulated crash after publication, staged/unstaged changes, unborn/detached Git and large staged files are covered by local automated tests. A real VM plain-workspace import and committed-Git import were also exercised. Not every adversarial race, disk-full case, and platform combination has been proven.
- Firecracker was **not** tested; the observed VM reported KVM. A real paid model-provider call, SQL Server `.bak` restore, browser reconnect recovery, and a native macOS/Windows run remain unverified.

## Open work

1. Fix cramped PWA chat tables, and decide how the PWA should handle system-level setup such as Compose/Buildx without silently changing the service privilege model.
2. Address RAG test-app portability and usability issues: `.backups/` in its build context, rootless Podman/SELinux mounts, missing favicon, mobile toast overlap and VM-specific README paths. Keep the imported test data private.
3. Implement conflict-aware repeat handoffs, destination-specific checkpoints and durable ownership; keep existing destinations protected.
4. Add database-aware consistent export/restore and selected external data/volume workflows, along with bounded secure export retention and better resource/space checks.
5. Verify reconnect/stream recovery, mobile accessibility, macOS behavior and any later Firecracker guest independently. Do not infer them from the RAG smoke test.

See [PWA test problems](PWA_TEST_PROBLEMS.md), [open problems](RELAY_OPEN_PROBLEMS.md), [PWA next steps](PWA_NEXT_STEPS.md), and [RAG test plan](PWA_RAG_VM_TEST_PLAN.md). The older V0 report and planning PRDs are historical; current code and this progress record govern current behavior.

## V1.3 checkpoint foundation — local development update

The experimental plain-folder repeat pull now journals publication and coordinates destination-specific, generation-numbered checkpoint prepare/acknowledgment with the VM. It retains the prior folder, supports inspect/resume and conservative pre-publication abort, and refuses local divergence. Local fault-injection fixtures cover interrupted transfer, preparation/publication, local metadata failure and a lost remote acknowledgment response. The real disposable-VM test, reliable detection of occupied workspaces, exhaustive crash testing, Git repeat pulls, push, retention/encryption and native macOS validation remain open. Treat this as experimental; see `V1_3_HANDOFF_AUDIT.md` for the protocol and limits.

The experimental recovery inspection now lists transfer files verified, missing or damaged by hash, and works offline for local journal inspection. Before first acknowledgment Relay rechecks the VM snapshot; detected changes stop acknowledgment and retain both local copies. Hash checks do not lock editors or databases, so pause independent writers; Checkpoint A and a real disposable-VM run remain open.

On 9 November 2026, an explicitly selected single-file push was added for paired plain folders. It verifies the original import receipt, both file inventories, a VM open-file check, and shared checkpoint acknowledgment; it keeps the previous VM file for recovery. A synthetic temporary workspace passed import → push → pull over real SSH on the existing VM. The RAG lab UI change was then pushed and its endpoint hashes and checkpoint matched. This is limited to one existing file per push and does not establish general repeat-push support or control arbitrary writers. The two-minute RAG health monitor is running for the phone session.

On 10 November, a journaled plain-folder multi-file push and preserved-local-exclusion pull completed an actual RAG handoff: five local changes pushed, three separate VM changes pulled back, and endpoint checkpoint metadata matched. A real-SSH temporary fixture also exercised an 11 MiB file and synthetic `.env`. The app and Qdrant remained stopped. This is one observed cycle, not release-level proof; see `V1_3_MULTIFILE_HANDOFF_PLAN.md` for recovery behavior and unsupported cases.
