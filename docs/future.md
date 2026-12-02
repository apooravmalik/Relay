# Future work

This is the forward-looking index for decisions and proposals that remain in
the repository. It distinguishes unfinished acceptance of implemented work
from new product capabilities. Each active item should have a GitHub issue; see
[open problems](open-problems.md) for the current map.

## Immediate: finish the current private product

1. **Deploy the persistent-session controller to the normal phone URL.** The
   live route still points to the older disconnect-cancels-turn controller.
   Install/verify cgroup delegation, matching desktop helper, shared guards,
   rollback, and the real normal URL. Finish physical-phone disconnect/replay,
   explicit Stop, and recovery acceptance. Tracked by [RLY-023 / #2](https://github.com/apooravmalik/Relay/issues/2).
2. **Validate real handoff recovery on supported systems.** Exercise plain/Git
   round trips, merge conflict review, crashes at publication boundaries,
   candidate helper compatibility, native macOS/Linux, and physical phone.
   Tracked by [RLY-020 / #23](https://github.com/apooravmalik/Relay/issues/23),
   [RLY-024 / #26](https://github.com/apooravmalik/Relay/issues/26), and related
   handoff issues.
3. **Make repeat pulls incremental and resumable.** Transfer changed files
   without giving up complete manifest verification, encrypted recovery,
   writer fences, and atomic publication. Tracked by [RLY-017 / #20](https://github.com/apooravmalik/Relay/issues/20).
4. **Validate storage and database recovery.** Test quotas, disk exhaustion,
   artifact expiry, key backup/restore, and application-consistent DB snapshots.
   Tracked by [RLY-021 / #24](https://github.com/apooravmalik/Relay/issues/24).
5. **Close small-screen reliability items.** Verify send/reopen feedback and
   recovery controls on physical phones; continue observing the process cleanup
   fixture. See [RLY-022 / #25](https://github.com/apooravmalik/Relay/issues/25),
   [RLY-026 / #27](https://github.com/apooravmalik/Relay/issues/27), and
   [RLY-027 / #28](https://github.com/apooravmalik/Relay/issues/28).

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

## Separate, gated architecture

Multi-user onboarding and shared compute need tenant identity, authorization,
revocation, isolated execution, per-tenant credentials/storage, quotas, audit,
and adversarial isolation tests. Firecracker experiments are lab work and are
not a safe shortcut to a shared service. Keep both behind their dedicated
issues: [RLY-010 / #13](https://github.com/apooravmalik/Relay/issues/13) and
[RLY-011 / #14](https://github.com/apooravmalik/Relay/issues/14).

## Existing planning sources

- [`BETA_ROADMAP.md`](reference/BETA_ROADMAP.md): assisted self-hosted beta sequence
  and exit gates.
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
