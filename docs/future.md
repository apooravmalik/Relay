# Future work

This is the forward-looking index for decisions and proposals that remain in
the repository. It distinguishes unfinished acceptance of implemented work
from new product capabilities. Each active item should have a GitHub issue; see
[open problems](open-problems.md) for the current map.

## P0 — Research and qualify the managed beta

The goal is to onboard two external developers with independent single-owner
Relay instances and their own Codex accounts. Evaluate isolated guests on the
existing Droplet first. Separate VMs, tester-provided VMs and hosted sandboxes
are comparison options. Each architecture must pass the same Relay,
isolation, recovery and cost gates.

| Stage | Required evidence |
| --- | --- |
| Host and runtime | Record the live version, sanitized resource baseline and KVM capability. Shortlist runtimes that can run the full Ubuntu, systemd, delegated-cgroup, Codex and SSH stack. |
| Disposable proof | Start with one synthetic guest. Measure boot, idle and workload costs, then exercise the actual phone, Codex and handoff flow. Qualify independent filesystems, private networking and teardown before increasing concurrency. |
| Isolation and capacity | Verify cross-guest and host access denials, separate identities and state, and bounded resource use. Reserve host and recovery headroom before modeling 50/25/25. |
| Provisioning and onboarding | Define a small operator provisioner, private guest enrollment, trusted desktop pairing and owner-only Connect Codex. Use assisted CLI device login as a fallback. |
| Release and pilot | Package the matched build, verify clean install, backup and rollback, exercise share-safe diagnostics, and onboard one tester before expanding to two. |

The existing 4 GiB host is a measured baseline. The 8 GiB host and concurrent
tester capacity are estimates until tested. The live service remains the
maintainer's single-owner environment. Runtime installation, networking
changes, host resizing, or moving the maintainer's state require a separate
review of commands, resource impact and rollback.

See the [recommendation](research/managed-beta/RECOMMENDATION.md),
[experiment plan](research/managed-beta/EXPERIMENT_PLAN.md),
[release gates](research/managed-beta/BETA_RELEASE_GATES.md), and
[issue map](open-problems.md).

## P1 — Continue independent reliability and UI work

- Exercise send/reopen latency, recovery controls and preview readiness on
  physical phones. Continue monitoring the process cleanup fixture.
  [RLY-022](https://github.com/apooravmalik/Relay/issues/25) · [RLY-026](https://github.com/apooravmalik/Relay/issues/27) · [RLY-027](https://github.com/apooravmalik/Relay/issues/28)
- Make repeat pulls incremental and resumable with the existing manifest,
  writer fence, publication and recovery guarantees. [RLY-017](https://github.com/apooravmalik/Relay/issues/20)
- Expand database, storage recovery and native desktop coverage. Preserve
  application-consistent database backup/restore as its own acceptance test.
  [RLY-021](https://github.com/apooravmalik/Relay/issues/24)

## Next product capabilities

- **Durable workspace ownership and phone-requested desktop sync.** Design a
  constrained desktop endpoint that does not grant the VM arbitrary shell or
  filesystem access. Handle the desktop being asleep/offline and conflict
  resolution. See [RLY-001 / #4](https://github.com/apooravmalik/Relay/issues/4)
  and [RLY-002 / #5](https://github.com/apooravmalik/Relay/issues/5).
- **File and environment portability.** Define supported file types, native
  platform behavior, environment manifests, dependency reconstruction, and
  secret references. See [RLY-003 / #6](https://github.com/apooravmalik/Relay/issues/6),
  [RLY-008 / #11](https://github.com/apooravmalik/Relay/issues/11), and
  [RLY-009 / #12](https://github.com/apooravmalik/Relay/issues/12).
- **Model/settings compatibility and preview readiness.** Version-gate live
  Codex settings changes; make private previews report listener/readiness and
  cleanup clearly. See [RLY-005 / #8](https://github.com/apooravmalik/Relay/issues/8)
  and [RLY-007 / #10](https://github.com/apooravmalik/Relay/issues/10).
- **Controlled phone terminal.** Only design after defining explicit session
  choice and writer exclusion; it must not expose an unrestricted raw shell.
  See [RLY-006 / #9](https://github.com/apooravmalik/Relay/issues/9).
- **Package the desktop CLI.** Publish a versioned CLI and enrollment/update
  path instead of asking users to run a local Bash checkout. See
  [RLY-013 / #16](https://github.com/apooravmalik/Relay/issues/16).

## P2 — Central platform

Centralized multi-user accounts, a cross-tenant workspace API, billing, and
provider-independent orchestration remain later product work. The pilot uses
instance-specific owners and credentials. The isolation research is P0, while
the centralized authorization design remains P2.
[Isolation research](https://github.com/apooravmalik/Relay/issues/13) ·
[Centralized onboarding](https://github.com/apooravmalik/Relay/issues/14)

## Existing planning sources

- The [managed-beta research plan](research/managed-beta/RECOMMENDATION.md)
  records the current direction and qualification work.
- [`BETA_ROADMAP.md`](reference/BETA_ROADMAP.md) preserves the earlier assisted
  bring-your-own-VM plan and its fallback gates.
- [`PWA_NEXT_STEPS.md`](reference/PWA_NEXT_STEPS.md): detailed mobile UX/streaming
  checklist.
- [`RELAY_GIT_HANDOFF_BUILD_PLAN.md`](reference/RELAY_GIT_HANDOFF_BUILD_PLAN.md):
  repeat Git transfer phases.
- [`RELAY_V1_4_PERSISTENT_AGENT_SESSIONS_PLAN.md`](reference/RELAY_V1_4_PERSISTENT_AGENT_SESSIONS_PLAN.md):
  session implementation/acceptance plan.
- [`RELAY_V1_4_SESSION_E2E_TEST_PLAN.md`](reference/RELAY_V1_4_SESSION_E2E_TEST_PLAN.md):
  detailed test matrix.
- [`RELAY_OPEN_PROBLEMS.md`](reference/RELAY_OPEN_PROBLEMS.md): historical detailed
  backlog and original evidence. The shorter docs version is the navigation
  index; the historical file is retained for its investigation detail.

Do not convert a proposal into a completion claim. Keep new discovered problems
in GitHub Issues and add the issue link here or in `open-problems.md`.
