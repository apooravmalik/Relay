# Relay onboarding checklist

Status checked against repo docs and code, 10 December 2026 (updated after ADR 0001, the Firecracker E2E run and its teardown; see FIRECRACKER_E2E_RESULTS).
Key: `[x]` done and verified per the docs · `[~]` partly built, designed or tested (gap noted) · `[ ]` not started.

## A. Acquisition and authentication
- [ ] A01 — Separate SEO/AEO landing page
- [ ] A02 — PWA-first product onboarding
- [ ] A03 — Google sign-in
- [ ] A04 — GitHub sign-in
- [ ] A05 — Separate authorization for private repositories
- [~] A06 — Secure account linking, sessions and logout. Only a test-only access-key login (`pwa/lib/access-key.mjs`, uncommitted) exists. Production is a single-owner, Tailnet-private PWA (RLY-011, P2).
- [ ] A07 — Resume incomplete onboarding
- [ ] A08 — Optional goal selection without compulsory profiling

## B. Infrastructure and provisioning
- [ ] B01 — Choose Relay-hosted infrastructure or BYOVM. BYOVM is the current path and the fallback.
- [~] B02 — Qualify isolated guest runtime on current infrastructure. **Decided: Firecracker first, QEMU fallback (ADR 0001, 10 Dec).** Firecracker passed persistence (F0), jailer/netns network (F1), guest build, Relay install (service refuses to start without key file) and the Tailscale join. Incus dropped. Open: Relay login, Codex turns and transfer phases P1–P9 have not run inside the guest; no per-guest limits or capacity numbers.
- [x] B03 — Separate guest disk, identity, services and credentials. Two guests ran at once with their own disk, tailnet identity, host key, partition file, access key and SSH key; each refused the other's credentials (campaign, 10 Dec).
- [~] B04 — Enforce CPU, RAM, disk and process limits. Enforced per guest with cgroup caps (1450 MiB, 100% CPU, 256 tasks) and an 8 GiB disk; measured 0.7-0.8 GiB per guest, two guests plus production fit on the 3.9 GiB host (about 2.2 GiB left). Disk-full behaved correctly. OOM and fork-bomb behaviour not tested.
- [~] B05 — Automated, versioned Relay installation. `deploy/relay-admin/relay-admin build` creates a guest from a pinned release in 7 s with no hand edits and verifies the image. The base image (OS, Node, Tailscale, age, Codex) is still built by hand and no release manifest exists.
- [~] B06 — Private networking and secure device enrollment. SSH over `tailscale serve --tcp` and the PWA over `serve --https` both work in userspace mode (10 Dec).  Guest joined the beta tailnet as a tagged node (userspace networking, DERP only, no `tailscale0`) and the desktop pinged it (47–78 ms). `tailscale serve` for the PWA, SSH path and the per-tester enrollment flow are not done.
- [~] B07 — Provisioning progress, health checks, retries and cleanup. Boot progress and health are reported to the console and results disk, a failed build leaves no half-built guest, and teardown is verified. No retry logic and no progress shown to a tester.
- [ ] B08 — Capacity admission and waitlist fallback
- [x] B09 — Start, stop, backup, restore and teardown. All five scripted and exercised (full cycles, a kill/restart, a verified backup and restore, teardowns with no leftovers; fixes after review were exercised on the host only). Backups are not scheduled.
- [x] B10 — Cross-tenant and host-access isolation tests. Default-deny policy applied (10 Dec). With two guests running each saw 0 tailnet peers, could not reach the other guest, the operator, the host gateway, the other slot's proxy or the internet directly, and accepted only its own credentials. Limits: one host; the tailnet probes have no positive control; the other-slot proxy probe was blocked by the guest's own routing, and a per-slot firewall rule added after review enforces it but has not been probed live.
- [ ] B11 — BYOVM installation and diagnostics
- [ ] B12 — Clearly disclose development-only hosted environment policy

## C. Project and desktop onboarding
- [ ] C01 — Import public GitHub repositories
- [ ] C02 — Import private GitHub repositories
- [~] C03 — Import unfinished desktop projects. `relay push` carries staged, unstaged and untracked files; CLI-only, no pairing.
- [x] C04 — Create a new project directly from phone
- [~] C05 — One-command versioned NPX installation. Private tarball and packaging check exist; `npx` open (RLY-013).
- [ ] C06 — Expiring, owner-bound desktop pairing
- [~] C07 — Desktop dependency and connectivity diagnostics. `relay diagnostics` exports an opt-in allowlisted share-safe report of current preflight checks, locally tested; past failures, full release/dependency versions, and the descriptor-limit fixture remain open. `relay preflight` passed live (exit 0, no warnings) in 2 recorded cycles, and `ssh.pinned` caught an overriding `Host *` block in tests. The nologin and changed-host-key cases were only fake-SSH tested.
- [ ] C08 — Project discovery within approved directories
- [~] C09 — Transfer preview, exclusions and estimated size. Preview shows destination, exclusions, blockers; size estimate unconfirmed.
- [~] C10 — Explicit consent before transferring secrets. Push and pull now list sensitive files (names and sizes) and need a typed `yes`; non-interactive runs need `--include-secrets`. Opt-out through `.relayignore` is manual: writing it on one side after pairing causes POLICY_MISMATCH, and on a plain folder a push would delete the file on the VM. Automatic opt-out needs a policy design decision.
- [ ] C11 — Multiple projects within resource limits
- [ ] C12 — Phone-requested sync when desktop is reachable
- [ ] C13 — Optional suggested or scheduled desktop sync (later)

## D. Workspace continuity and reliability
- [x] D01 — Preserve committed, staged, unstaged and untracked files
- [x] D02 — Preserve selected ignored runtime/configuration files
- [~] D03 — Verified plain and Git round-trip handoffs. Exercised over SSH; on the Firecracker guest (10 Dec): plain pull and push and a Git pull verified by hash, conflict refusal verified. Repeat Git handoff and release-level acceptance open.
- [~] D04 — Atomic publication, checkpoints and durable writer ownership. Atomic exchange and SQLite reservations merged; the writer fence refused a pull during live writes on a real guest (10 Dec). Deployment validation under a live Codex turn pending.
- [~] D05 — Conflict detection and reviewed merge recovery. Reviewed history workflow exists; plain repeat pulls refuse divergence.
- [ ] D06 — Incremental, resumable transfers (RLY-017 planned)
- [~] D07 — Encrypted recovery artifacts and safe rollback. Merged in PR #31; deployment/platform validation remains.
- [x] D08 — Fix staged-blob stale-offset failure (#39). Fixed locally 7 Dec 2026 with regression test.
- [~] D09 — Test network interruptions, disk exhaustion and concurrent writers. Live on a guest: disk full (push fails clearly, workspace intact, `--resume` completes after space is freed) and a concurrent writer (pull refused with `writer_conflict`, nothing partial left). Network interruption not tested live.
- [~] D10 — Validate native Linux and macOS; qualify Windows support. Linux only.
- [ ] D11 — Consistent supported database backup and restoration (RLY-021)
- [ ] D12 — Export workspace and environment manifest
- [ ] D13 — Complete physical-phone and isolated-guest acceptance

## E. Environment preparation
- [ ] E01 — Detect runtime versions and project requirements
- [ ] E02 — Node dependency and lockfile setup
- [ ] E03 — Python dependencies and virtual environment setup
- [ ] E04 — Detect container and external service requirements
- [ ] E05 — Show dependency installation progress and failure reasons
- [ ] E06 — Research safe automatic repair and retry policy
- [ ] E07 — Workspace-level environment variable management
- [ ] E08 — Detect missing required environment variables
- [ ] E09 — Preserve imported work even if setup fails
- [ ] E10 — Explain unsupported system dependencies, services and volumes (RLY-008)

## F. Agents and development interface
- [~] F01 — Owner-scoped Connect Codex flow. Built (`5d11575`, PWA home-screen card) and used for a real device login on the Firecracker guest (10 Dec). The account had no Codex entitlement, so no AI turn has run.
- [~] F02 — Official device-code authentication, cancellation and retry. Device-code login completed through the PWA on the guest; cancel, retry, expiry and sign-out are covered by unit tests but not yet exercised by a person on the guest.
- [~] F03 — Bring-your-own AI credentials; no bundled inference
- [ ] F04 — Manual coding and terminal without Codex authentication
- [ ] F05 — AI coding gated on appropriate provider authentication. Finding: the card reports "Signed in" for an account that cannot use Codex; add an entitlement check before enabling AI tasks.
- [ ] F06 — Import selected skills, instructions, preferences and MCP settings
- [ ] F07 — Separate secure agent credential migration policy
- [~] F08 — Persistent sessions with reconnect and recovery. V1.4 implemented; acceptance (RLY-023) open.
- [~] F09 — Session inspection, Stop and approvals. Stop exists; no approval prompts.
- [~] F10 — Correct requested/applied model and effort settings (RLY-007 unverified)
- [~] F11 — Mobile file browsing, editing, logs, attachments and diffs. Browsing, diffs, 10 MB uploads exist; editing and logs not documented.
- [ ] F12 — Secure guest-scoped terminal with writer coordination (RLY-006)
- [~] F13 — Private preview readiness and process cleanup. Partially proven (RLY-005); polling readiness landed in #37.
- [ ] F14 — Validate GitHub, Supabase, CI and deployment workflows
- [ ] F15 — Research Claude Code compatibility

## G. Free-tier and resource lifecycle
- [ ] G01 — Five hours of active hosted development usage
- [ ] G02 — Start clock on first qualifying task, not provisioning or sign-in
- [ ] G03 — Count useful background execution even with phone disconnected
- [ ] G04 — Exclude idle system activity from active-usage quota
- [ ] G05 — Host-authoritative resource and usage ledger
- [ ] G06 — Usage dashboard and quota-expiry warnings
- [ ] G07 — Verify saved workspace state before releasing compute
- [ ] G08 — Two-hour cooldown after free allowance is consumed
- [ ] G09 — Restore environment after cooldown subject to capacity
- [ ] G10 — No Relay-hosted compute quota for BYOVM
- [ ] G11 — Compress dormant free workspaces for 60-day retention
- [ ] G12 — Recurring reminder emails before expiry
- [ ] G13 — Export during dormancy/cooldown without using development allowance
- [~] G14 — Secure deletion, revocation and residual artifact cleanup. `relay-admin destroy` removes disks, backups, jail and proxy slot, and the serial, journal and boot logs were scanned for secrets (none found; the VMM log is now kept so it can be scanned next run). Ephemeral tailnet nodes stay listed offline for a long time, and reusable auth keys need manual revocation.

## H. Activation, retention and rewards
- [ ] H01 — Ask users what they want to accomplish
- [ ] H02 — Recommend relevant, optional first milestone
- [ ] H03 — Validate meaningful task completion using real evidence
- [ ] H04 — Measure first successful remote development action
- [ ] H05 — Measure first verified desktop round trip separately
- [ ] H06 — Suggest subsequent goals based on actual usage
- [ ] H07 — Award bonus usage for validated milestones
- [ ] H08 — Bonus usage wallet with later redemption
- [ ] H09 — Capacity-aware redemption and anti-abuse rules
- [ ] H10 — Measure time to value, setup failures and return usage
- [ ] H11 — Distinguish organic retention from reward-driven activity

## I. WhatsApp integration
- [x] I01 — Locate and audit existing WhatsApp implementation. None exists in the repo.
- [ ] I02 — Keep WhatsApp optional; PWA remains primary
- [ ] I03 — Evaluate supported messaging integration and account policy
- [ ] I04 — Securely link messaging identity to Relay owner
- [ ] I05 — Send Relay task/status updates to WhatsApp
- [ ] I06 — Receive authorized instructions from WhatsApp
- [ ] I07 — Select correct workspace and persistent agent session
- [ ] I08 — Synchronize PWA and WhatsApp conversation state
- [ ] I09 — Notify on task completion, failure, tests and PR creation
- [ ] I10 — Authenticated PWA approvals for sensitive actions
- [ ] I11 — Message deduplication, ordering, retry and replay protection
- [ ] I12 — Disconnect/revoke WhatsApp access
- [ ] I13 — Prevent secret, token and private source leakage
- [ ] I14 — Verify behavior across disconnection and VM/controller restart
- [ ] I15 — Validate messaging policy, privacy and operational cost

## J. Beta release and validation
- [ ] J01 — Establish fresh main-branch test baseline (last recorded, Nov: 27 Python / 42 PWA tests; stale)
- [~] J02 — Deploy reviewed release and verify rollback path. Upgrade and rollback were exercised between two copies of the same release (service switched each time); data-unchanged was not proven by that run. Production deployment not exercised.
- [x] J03 — Provision two independent disposable test environments. Two guests (slots 0 and 1) provisioned, run together, killed, restarted and destroyed.
- [x] J04 — Test access boundaries using independent credentials. Each guest refused the other's access key, session cookie and SSH key; host keys differ.
- [ ] J05 — Complete real phone-to-VM-to-desktop workflow
- [~] J06 — Confirm no silent data loss in supported handoffs. Hash and Git-state checks matched in 2 recorded cycles, and the disk-full and writer cases behaved correctly; repeat Git handoff and merge not run.
- [ ] J07 — Test export, restore and offboarding
- [ ] J08 — Onboard one or two external developer testers
- [ ] J09 — Observe onboarding friction and genuine repeat usage
- [ ] J10 — Measure infrastructure cost per active user
- [ ] J11 — Validate willingness to pay before finalizing pricing
