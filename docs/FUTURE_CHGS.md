# Relay Managed Beta — Infrastructure, Partitioning and Onboarding Research

## Role

Act as the principal infrastructure engineer, security engineer and technical architect for Relay.

This is an evidence-driven engineering research sprint, not a request to immediately build or deploy a production multi-tenant platform.

Your objective is to determine the safest, most cost-efficient and lowest-friction way to onboard the first two external developers using our existing DigitalOcean Droplet.

Do not assume that our previously preferred technology is the best solution. Challenge architectural assumptions, investigate alternatives, conduct reproducible experiments and report limitations honestly.

## 1. Product context

Relay enables developers to continue unfinished development work from their phones using Codex running on a Linux VM, then bring the workspace back to their desktop through verified transfers.

Current architecture:

- Mobile PWA.
- Node.js controller.
- Codex app-server.
- Linux systemd and delegated cgroup v2 task containment.
- SQLite for persistent sessions, workspace guards and transfer reservations.
- Bash desktop CLI.
- Python VM handoff helper.
- SSH and rsync transfers.
- Private Tailscale HTTPS and application previews.
- Encrypted recovery artifacts.
- Plain and Git workspace support.
- Persistent Codex execution after browser disconnection.

The implementation currently follows a single-owner deployment model.

The latest repository audit reported main at dc881eb, while the live deployment uses an a9f30ab release directory. Verify both rather than assuming they remain current.

The audit established:

- The controller initializes successfully from empty state.
- Source archives can be produced reproducibly.
- VM and desktop installation remain substantially manual.
- The current repository contains no verified NPX installer.
- Codex 0.162.1 exposes device-code authentication.
- Tailscale hostname, owner identity and preview configuration are configurable.
- Cross-tenant isolation is unverified.
- The existing service account has Docker group membership, which is a significant privilege concern.
- Fedora desktop and Ubuntu 24.04 VM have the strongest acceptance evidence.
- Share-safe diagnostics are missing.

Read the repository documentation, current open issues, deployment scripts, implementation and relevant Git history before planning changes.

## 2. Business and infrastructure constraints

Current host:

- DigitalOcean Droplet.
- Expected 2 vCPU, 4 GB RAM, 80 GB storage.
- Approximately $24/month.

Potential upgraded host:

- 4 vCPU.
- 8 GB RAM.
- Approximately $48/month.
- Storage may differ depending on resize method.

Verify these configurations.

Target cohort:

- Existing maintainer.
- Developer A.
- Developer B.

Desired resource allocation:

- Maintainer approximately 50% of allocatable resources.
- Developer A approximately 25%.
- Developer B approximately 25%.

Reserve sufficient resources for the host and recovery operations before dividing the remaining capacity.

Prefer elastic CPU allocation with bounded RAM, disk, process counts and other resources.

Do not purchase another VM, resize the existing Droplet or create paid resources without explicit approval.

Do not assume all three developers will run heavy workloads simultaneously. Measure realistic concurrency and determine safe admission limits.

## 3. Development priorities

P0: Partitioning, isolation and resource management.

P0: Automated environment provisioning.

P0: Efficient Tailscale and desktop onboarding.

P0: Each developer authenticates their own Codex account.

P0: Release integrity, recovery and external-tester safety.

P1: Mobile UI improvements and existing non-blocking fixes can continue in independent worktrees.

P2: Central SaaS control plane, billing, provider-independent orchestration and large-scale multi-tenancy.

Do not implement unnecessary abstractions before the infrastructure experiments provide evidence.

## 4. Safety and development rules

Create a dedicated experimental branch and worktree, preferably named:

`lab/managed-beta-infrastructure`

Preserve all existing staged, unstaged and untracked work.

Do not modify the running Relay service or the maintainer's workspace.

Do not reuse production credentials, Codex sessions, Tailscale identity, SSH private keys, age identities or SQLite state.

Start with read-only host inspection.

Before any privileged installation or network change, document the exact intended changes, resource impact, cleanup and rollback procedures. Obtain approval for changes affecting the live host.

Use disposable environments, synthetic projects and test credentials.

Never give experimental tenants access to host administrative sockets, rootful Docker sockets, cloud credentials, host files or unrestricted host networking.

Run only one resource-intensive experiment at a time on the current 4 GB machine.

Stop experiments when host memory, disk or CPU pressure could threaten the existing deployment.

Do not use destructive stress tests against production services.

Do not claim a test passed without actual supporting evidence.

## 5. Phase A — Current host and implementation audit

Inspect:

- Host architecture and kernel.
- Available CPU and memory.
- Current memory usage and pressure.
- Swap configuration.
- Available disk and filesystem type.
- `/dev/kvm` availability and permissions.
- CPU virtualization flags.
- Nested virtualization capability.
- Cgroup version and available controllers.
- Systemd delegation.
- Existing container runtimes.
- Existing Firecracker experiments.
- Current Tailscale configuration and network interfaces.
- Existing listeners and port conflicts.
- Current service-user privileges.
- Current deployed release identity.
- Existing resource limits and recovery storage usage.

Find previous infrastructure experiments in repository documentation, branches, Git history and explicitly accessible lab directories.

Establish whether a previous Firecracker guest boot can actually be reproduced.

Capture a sanitized baseline without collecting tokens, private keys, project content or raw sensitive logs.

Deliver a host capability matrix with PASS, FAIL and UNVERIFIED statuses.

## 6. Phase B — Isolation runtime research

Investigate at least:

1. Incus virtual machines.
2. Microsandbox.
3. Firecracker.
4. Direct QEMU/KVM.
5. gVisor.
6. Kata Containers.
7. Incus unprivileged system containers.
8. Other actively maintained sandbox runtimes discovered during research.

Use official documentation, repositories, release histories, issue trackers and compatibility reports.

For each candidate, evaluate:

- Whether it can run on the existing DigitalOcean Droplet.
- KVM and nested virtualization requirements.
- Guest kernel versus shared host kernel.
- Security boundary for arbitrary developer-controlled code.
- Memory and CPU overhead.
- Minimum practical guest memory.
- Persistent workspace storage.
- Disk quotas.
- CPU weights and ceilings.
- Memory and process limits.
- Network isolation.
- Guest SSH access.
- Tailscale compatibility.
- Full Ubuntu userspace compatibility.
- Systemd compatibility.
- Delegated cgroup v2 support.
- Codex app-server compatibility.
- Docker and rootless container compatibility.
- Filesystem semantics required by Relay transfers.
- Snapshots and recovery.
- Provisioning and lifecycle APIs.
- Licensing.
- Maintenance activity.
- Operational complexity.

Explicitly distinguish full virtual machines from containers and application sandboxes.

Ordinary Docker containers, Linux users and cgroups alone should not be considered sufficient isolation for unrelated developers.

Do not install every runtime. Use the research and host capability matrix to eliminate unsuitable options.

Select the strongest two or three candidates for experiments.

## 7. Phase C — Disposable isolation experiments

Begin with the highest-ranked viable runtime.

Provision a fresh Ubuntu 24.04 guest or equivalent environment with:

- Independent filesystem.
- Unique machine identity.
- Separate service user.
- Resource limits.
- Independent networking.
- Fresh SSH host keys.
- No inherited maintainer credentials.

Initially target a guest with 1–2 GB RAM.

Measure:

- Guest creation time.
- Cold boot time.
- Warm restart time.
- Idle memory.
- Idle CPU.
- Initial storage consumption.
- Actual host overhead.
- Memory usage while running Relay.
- Memory usage while running Codex.
- CPU usage during development tasks.
- Host responsiveness.

Install the current Relay implementation into the disposable guest using existing documented installation steps.

Determine which steps fail, which require elevated privileges and which assume direct VM access.

Run a complete teardown and verify that the experimental runtime leaves no unexpected processes, interfaces, routes or mounted storage.

Repeat for other shortlisted runtimes when safe and feasible.

## 8. Phase D — Relay compatibility acceptance

For each viable runtime, test the actual Relay stack rather than a simplified mock application.

Verify:

- Node and Python compatibility.
- Controller initializes from empty state.
- Workspace creation.
- Codex app-server lifecycle.
- Systemd service restart.
- Delegated task cgroups.
- Persistent sessions after client disconnection.
- Event replay.
- Duplicate request protection.
- Explicit Stop.
- Task-owned subprocess cleanup.
- UNCERTAIN recovery after an interrupted controller.
- Private application preview.
- Preview readiness and cleanup.
- Shared controller/helper SQLite guards.
- SSH helper compatibility.
- First import.
- Repeat push and pull.
- Git index and working-tree preservation.
- Conflict refusal and reviewed merge.
- Recovery artifact encryption.
- Interrupted transfer recovery.
- Filesystem atomic publication.

Use a disposable Git fixture containing:

- A committed file.
- Staged and unstaged edits to the same file.
- An untracked file.
- A renamed file.
- A deleted file.
- An intentionally included ignored configuration fixture.
- Excluded dependency files.

Verify manifests and file hashes on both endpoints.

Test supported native database backups separately. Do not confuse file-level integrity with database consistency.

Record exact runtime, operating system, Relay commit, Codex version and commands used.

Mark physical-device tests as pending if a real phone is unavailable.

## 9. Phase E — Security and tenant isolation

Create a threat model in which a tester controls arbitrary commands inside their assigned environment and may unintentionally or deliberately exhaust resources.

Test only against authorized disposable lab fixtures.

Use two synthetic tenant environments where resources permit.

Verify that tenant A cannot access tenant B's:

- Workspace files.
- SQLite state.
- Codex credentials.
- Recovery artifacts.
- SSH identities.
- Controller endpoints.
- Preview endpoints.
- Processes.

Verify that neither tenant can access:

- Maintainer workspace files.
- Host administrative services.
- Cloud metadata or credentials.
- Host container-runtime sockets.
- Host management interfaces.
- Other tenants' private network routes.

Check that spoofed owner headers cannot bypass trusted proxy authentication.

Verify actual network enforcement, not just application-level owner checks.

Assess the consequences of guest-root access, shared-kernel vulnerabilities, guest networking and host management privileges.

Test bounded resource exhaustion using safe synthetic fixtures:

- Memory pressure.
- CPU pressure.
- Disk quotas.
- Process limits.
- File descriptor limits.
- Transfer staging overhead.
- Recovery artifact retention.

A tenant exceeding its limits must not cause uncontrolled failures in the maintainer's environment or another tenant.

Document residual risks and administrator access to guest credentials and data.

Do not recommend external tester access if the security boundary remains unverified.

## 10. Phase F — Automated provisioning design

Design a minimal operator-only provisioning layer.

Proposed command interface, subject to revision:

```bash
relay-admin doctor
relay-admin provision --tenant beta-a --runtime <runtime>
relay-admin status --tenant beta-a
relay-admin start --tenant beta-a
relay-admin stop --tenant beta-a
relay-admin revoke --tenant beta-a
relay-admin destroy --tenant beta-a
```

These commands are proposed, not existing capabilities.

Prefer a small Bash or Python implementation unless evidence supports a different language.

Avoid building an administrative web dashboard.

The provisioner should eventually handle:

- Environment creation.
- Resource limits.
- Dependency installation.
- Relay release installation.
- Service-user creation.
- Systemd configuration.
- Cgroup delegation.
- Controller and helper configuration.
- Workspace and recovery directories.
- SSH host identity.
- Tailscale enrollment.
- Health checks.
- Readiness status.
- Explicit lifecycle management.
- Backup, restore and rollback.
- Offboarding.

Separate runtime-specific operations from the common Relay installer.

Introduce only the smallest useful runtime abstraction.

Make provisioning idempotent, resumable and safe to retry after partial failure.

Secrets must never appear in command output, shell history, logs or onboarding manifests.

Implement a disposable proof of concept only after runtime selection is justified.

## 11. Phase G — Tailscale onboarding

Investigate and compare:

A. Each developer manages their own Tailnet.

B. A dedicated Relay beta Tailnet with individual machine sharing.

C. Operator-managed enrollment using scoped auth keys.

D. Tailscale invitations and other supported onboarding mechanisms.

Compare security, plan restrictions, revocation, operational effort and tester friction.

Determine whether the existing Tailscale Serve identity-based owner check works for externally shared machines.

Test using disposable nodes and distinct identities.

Verify independently:

- PWA access.
- SSH access.
- Private application preview access.
- Owner authorization.
- Cross-tenant denial.
- Host denial.
- Invitation acceptance.
- Phone and desktop reconnection.
- Revocation.
- Device removal.

Keep Tailscale credentials unique to each environment.

Never use Tailscale Funnel as a shortcut around private access.

Do not automatically disable host-key verification or weaken network policies.

Target tester experience:

1. Install Tailscale.
2. Sign in and accept invitation.
3. Open assigned Relay URL.
4. Connect Codex.
5. Start coding.

Identify every remaining manual step and investigate whether it can be eliminated safely.

## 12. Phase H — Connect Codex

Each tester must authenticate their own eligible ChatGPT/Codex account inside their assigned environment.

Relay must not provide a shared Codex account or collect user passwords.

Inspect the installed Codex app-server schema and current official authentication documentation.

Evaluate:

- Official device-code authentication.
- Supported app-server account authentication methods.
- Official Sign in with ChatGPT integration, if applicable and eligible.
- CLI device authentication as an assisted fallback.

Determine the supported and appropriate integration path for a hosted beta.

Design a minimal owner-only authentication experience:

- Detect unauthenticated state.
- Display Connect Codex.
- Initiate official authentication.
- Display a short-lived verification code when required.
- Confirm authentication completion.
- Unlock normal coding functionality.

Support:

- Cancellation.
- Expiry.
- Retry.
- Concurrent login attempts.
- Controller restart during authentication.
- Authentication policy restrictions.
- Authentication failure.
- Logout.
- Revocation and offboarding.
- Minimal connected-account status.

Keep authentication credentials outside workspace roots and transfer artifacts.

Never log device codes, access tokens or refresh tokens.

Ensure that each guest has a separate Codex configuration and credential location.

Use mock app-server fixtures for automated testing. A real sign-in requires an authorized account owner.

Disclose that the infrastructure administrator may have privileged access to the guest. Do not promise administrator-proof credential privacy.

Do not implement token metering or model billing for the initial beta.

## 13. Phase I — Desktop CLI onboarding

Inspect RLY-013 and existing CLI architecture.

Determine whether the Bash/Python implementation can be distributed through a minimal versioned launcher without rewriting the transfer protocol.

Compare:

- Versioned release archive.
- Verified shell installer.
- NPX launcher.
- Native package distribution.

Target workflow:

```bash
npx relay-cli@<version> setup
```

Treat this as a design goal rather than an existing command.

The setup flow should handle:

- Platform detection.
- Dependency checks.
- Relay version compatibility.
- VM hostname or pairing information.
- SSH identity creation.
- Trusted SSH host-key verification.
- Secure public-key enrollment.
- Encryption identity generation.
- Controller/helper compatibility.
- `relay doctor`.
- First workspace selection.
- Clear next actions.

Investigate a short-lived, owner-bound pairing mechanism without transmitting private SSH keys.

Do not bypass SSH host verification.

Do not publish an npm package or GitHub release without approval.

Start with Fedora/Linux acceptance. Validate macOS separately. Treat Windows and WSL as unsupported until tested.

## 14. Phase J — Resource allocation and practical workloads

Benchmark representative workloads instead of relying on idle VM memory alone.

Use small synthetic projects representing:

- React/Vite.
- Node.js API.
- Python/FastAPI.
- Lightweight database.
- Dependency installation.
- Git operations.
- Large workspace transfer.
- Remotion or browser-based rendering, only within safe limits.

Measure:

- Peak memory.
- CPU utilization.
- Disk usage.
- Process count.
- Codex execution latency.
- Preview startup latency.
- Transfer staging overhead.
- Recovery storage usage.

Determine feasibility for:

A. Existing 4 GB host with one lightweight tester.

B. Potential 8 GB host with the maintainer and two lightweight testers.

C. Two active users and one idle user.

D. Three simultaneously active users.

E. A single heavy workload while other users are idle.

Use measurements from the existing host to estimate upgraded-host capacity, but clearly identify estimates. Do not claim that 8 GB concurrency was verified on a 4 GB machine.

Investigate CPU borrowing, guest idle policies, admission control, disk quotas and persistent storage across guest restarts.

Produce minimum, recommended and worst-case resource budgets.

Determine whether the proposed 50/25/25 allocation is practical.

## 15. Phase K — Alternative architectures

Compare the selected runtime against:

- Two small independent Droplets.
- One upgraded Droplet with isolated guests.
- Tester-provided VM.
- Self-hosted sandbox runtime.
- Hosted sandbox provider.
- A hybrid model.

Consider actual monthly cost, additional storage, licensing, administration, isolation strength, developer experience and migration complexity.

Do not recommend the shared-host solution merely because we started with that preference.

If no shared-host option is sufficiently safe or affordable, explicitly recommend deferring managed external access or using a BYOVM pilot.

## 16. Phase L — Release and diagnostics

Investigate how to package an exact, reproducible Relay release containing:

- Desktop CLI.
- VM helper.
- Controller.
- PWA.
- Compatible dependency manifest.
- Checksums.
- Installation instructions.
- Upgrade instructions.
- Rollback instructions.
- Uninstall instructions.

Record release identity in the PWA and `relay doctor`.

Add or propose share-safe diagnostics using an allowlist of:

- Release version.
- Operating system.
- Dependency versions.
- Stable error codes.
- Failed onboarding step.
- Sanitized resource checks.
- Runtime capability status.

Exclude source files, prompts, raw logs, local file paths, account identifiers, tokens and secrets.

Investigate the descriptor-exhaustion problem associated with writer fencing over excluded dependency files.

Reproduce it safely using a small fixture rather than exhausting production file descriptors.

Preserve existing transfer safety guarantees while evaluating possible optimizations.

## 17. GitHub backlog update

Repository: apooravmalik/Relay.

Inspect existing issue titles, bodies, comments and labels before editing.

Preserve historical context and acceptance criteria. Add a dated managed-beta scope section rather than overwriting useful evidence.

Update:

- #13 / RLY-010: Promote isolation runtime research and shared-host experiments from P2 to P0.
- #14 / RLY-011: Separate immediate isolated-instance onboarding from future centralized multi-tenancy.
- #16 / RLY-013: Include automated desktop pairing, installation and compatibility checks.
- #2 / RLY-023: Include isolated-runtime and release-level acceptance.
- #6 / RLY-003: Include descriptor exhaustion, diagnostic improvements and resource preflight.
- #23 / RLY-020: Include per-tenant resource pressure and transfer recovery.
- #26 / RLY-024: Verify independent guest state and repeat handoffs.

Create the following issues only if equivalent issues do not already exist:

**RLY-028 — Automated isolated environment provisioning for managed beta (P0)**

Acceptance criteria: fresh instance setup, repeatable installation, independent state, private network enrollment, resource limits, health checks, lifecycle management, rollback, clean teardown and measured onboarding time.

**RLY-029 — Owner-scoped Connect Codex onboarding (P0)**

Acceptance criteria: official authentication, separate user accounts, owner-only authorization, secure credential handling, authentication lifecycle, logout, revocation and independently verified tenant isolation.

Check that issue identifiers remain unique.

Use existing labels where appropriate.

Update RELAY_OPEN_PROBLEMS.md if it remains the canonical backlog document, preserving consistency with GitHub.

Use the authenticated GitHub CLI only if authorized.

Never publish sensitive host details, credentials, personal information or raw diagnostic output to the public repository.

Do not close any issue without acceptance evidence.

Report actual issue URLs and mutation results.

If GitHub write permissions are unavailable, produce a ready-to-apply issue update document instead.

## 18. Required deliverables

Create a research directory such as:

`docs/research/managed-beta/`

Produce:

- `HOST_CAPABILITY_REPORT.md`
- `RUNTIME_COMPARISON.md`
- `EXPERIMENT_PLAN.md`
- `EXPERIMENT_RESULTS.md`
- `SECURITY_THREAT_MODEL.md`
- `RESOURCE_BENCHMARKS.md`
- `ONBOARDING_DESIGN.md`
- `CODEX_AUTH_DESIGN.md`
- `PROVISIONER_DESIGN.md`
- `BETA_RELEASE_GATES.md`
- `RECOMMENDATION.md`

Keep evidence, scripts and sanitized test fixtures in an appropriately isolated lab directory.

Every experiment result should include:

- Hypothesis.
- Environment.
- Exact versions.
- Reproduction steps.
- Expected result.
- Observed result.
- PASS, FAIL, BLOCKED or NOT RUN.
- Caveats.
- Cleanup result.
- Recommended next action.

Distinguish measured evidence from predictions and assumptions.

## 19. Agent orchestration

If the installed coding environment supports subagents, use the established Relay agent roles.

- Sol High: architecture, security decisions, hard planning and final review.
- Terra: bounded implementation and reproducible experiments.
- Luna Medium: documentation, cosmetic changes and report organization.

Use parallel agents for read-only research and independent codebase analysis.

Do not allow multiple agents to make simultaneous privileged changes to the same VM.

The main agent owns the experiment ledger and approves each transition between phases.

Avoid giving every subagent the full conversation when a scoped task and file references suffice.

## 20. Execution order

Begin with Phase A and Phase B.

Perform the read-only host and codebase audit, research alternatives, retrieve existing GitHub issues and produce the shortlist.

Run existing local tests and safe disposable experiments where prerequisites are already available.

Before installing a privileged runtime, resizing the Droplet, modifying production networking or migrating the maintainer's environment, present a decision checkpoint with:

- Recommended runtime.
- Alternatives rejected and reasons.
- Expected costs.
- Resource availability.
- Exact proposed commands.
- Risks.
- Rollback.
- Remaining uncertainties.

After that checkpoint, implement and test the approved experimental path.

Do not prematurely implement a full production control plane.

The final objective is not to demonstrate that a VM can boot. It is to establish that two external developers can safely and efficiently use Relay, with their own Codex accounts and projects, on infrastructure we can afford.

Start by inspecting the current repository and host. Report evidence and blockers rather than assuming feasibility.