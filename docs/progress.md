# Project progress

**Reviewed 6 December 2026.** `main` and `origin/main` are at `dc881eb`.
The private single-owner deployment has a verified real-project handoff.
The managed beta is in research and release qualification.

## Current state

The repository currently contains the original local workspace CLI, a private
mobile PWA, persistent server-owned Codex sessions, guarded recovery, first
imports, repeat plain/Git handoffs, reviewed Git merge flows, atomic directory
publication, Linux VM writer fencing, and encrypted/bounded recovery artifacts.
The commit history below is the source of truth for how those capabilities
arrived.

The 30 November disconnect incident concerned the older controller. On
6 December, the normal route was verified on `4388` with the persistent
controller and delegated cgroups. The running service uses a release directory
named for `a9f30ab`. Its backend matches both checked revisions, its served
JavaScript matches `dc881eb`, and its preview map is deployment-specific.
[Incident record](reference/RELAY_MOBILE_DISCONNECT_INCIDENT_2026_11_30.md) · [Deployment](deployment.md)

On 5 December, two Reel Generation turns completed in the same Codex thread
with 849 and 153 retained events. The maintainer observed phone reconnect.
The first plain-workspace import verified all 242 files and the VM and desktop
copies of the 42-second MP4 matched by hash. The later 44-second VM composition
changed eight source/configuration files after import and the 42-second MP4
remained in place. The successful import followed a manual increase in the VM
helper's file-descriptor limit. The fence inspects excluded dependencies, so
preview needs to report that cost before capture.
[First-import follow-up](https://github.com/apooravmalik/Relay/issues/6)

### Evidence recorded in repository

- V1.4 local Node, Python, fixture-process, SQLite and rendered Chromium evidence
  is recorded in [`CURRENT_PROGRESS_VM.md`](reference/CURRENT_PROGRESS_VM.md),
  [`RELAY_V1_4_SESSION_E2E_TEST_PLAN.md`](reference/RELAY_V1_4_SESSION_E2E_TEST_PLAN.md),
  and the tests under `pwa/test/` and `relay_lib/`.
- Earlier VM SSH round-trip, import, interrupted transfer, merge, atomic
  publication, writer-fence, and artifact evidence is recorded in
  [`RELAY_OPEN_PROBLEMS.md`](reference/RELAY_OPEN_PROBLEMS.md) and its referenced plans.
- The reports are dated evidence from their listed revisions. They do not prove
  current deployed behavior or physical-phone acceptance.

### Remaining release gates

1. Qualify an isolated runtime with a fresh guest, private access, separate
   credentials and measured capacity before offering external access.
2. Package the matched CLI, controller, PWA and helper and verify clean install,
   compatibility, data restore and rollback.
3. Repeat physical phone reconnect, replay, Stop, crash recovery and private
   preview tests on the exact release and candidate runtime.
4. Verify paired plain/Git repeat handoffs and reviewed merge, interrupted
   transfer recovery and refusal of incompatible helpers.
5. Test cross-guest and host access denial, resource limits, revocation and
   teardown on disposable systems. Verify databases with their native tools.

The controller fresh-state and reproducible source-archive checks passed in
local fixtures. The host audit confirmed KVM device/API availability. Guest
boot, workload sizing and external isolation still need experiments.
[Host audit](research/managed-beta/HOST_CAPABILITY_REPORT.md) ·
[Experiment results](research/managed-beta/EXPERIMENT_RESULTS.md)

The open issue map is in [`open-problems.md`](open-problems.md). No percentage
complete is reported because no weighted project scope or release target exists.

## `main` commit history, oldest first

Each commit is listed individually. Merge commits are called out so the timeline
does not imply that each merge introduced a second independent implementation.

| Commit | Date | Change and outcome |
| --- | --- | --- |
| [`860c1be`](https://github.com/apooravmalik/Relay/commit/860c1be) | 11 Oct 2026 | Initial Relay V0: Bash CLI, early Git workspace transfer, product brief, and problem statement. |
| [`8b99598`](https://github.com/apooravmalik/Relay/commit/8b99598) | 11 Oct 2026 | Pull now returns remote untracked files; CLI and usage documentation updated. |
| [`b4b943e`](https://github.com/apooravmalik/Relay/commit/b4b943e) | 12 Oct 2026 | Push captures non-ignored untracked files; PRD/problem statement updated. |
| [`9318a8b`](https://github.com/apooravmalik/Relay/commit/9318a8b) | 18 Oct 2026 | Added private mobile PWA controller, workspace UI, Codex integration, service, and initial tests. |
| [`2d83f72`](https://github.com/apooravmalik/Relay/commit/2d83f72) | 18 Oct 2026 | Merge commit for PR #1, bringing the private mobile PWA work onto `main`. |
| [`97249bf`](https://github.com/apooravmalik/Relay/commit/97249bf) | 27 Oct 2026 | Added PWA/operations context and open-problems docs; expanded UI, workspace handling, markdown, tests, and product framing. |
| [`7867334`](https://github.com/apooravmalik/Relay/commit/7867334) | 27 Oct 2026 | Merge commit for remote Relay PWA updates; records the integrated branch state. |
| [`aecfaa0`](https://github.com/apooravmalik/Relay/commit/aecfaa0) | 7 Nov 2026 | Improved mobile chat stream handling and UI contract coverage. |
| [`aa44170`](https://github.com/apooravmalik/Relay/commit/aa44170) | 7 Nov 2026 | Reconciled deployed-controller changes; added local previews and expanded Codex, file, and workspace support/tests. |
| [`870bfe8`](https://github.com/apooravmalik/Relay/commit/870bfe8) | 8 Nov 2026 | Added VM workspace import, manifest/publication machinery, transfer policy, PWA test plans, and progress documents. |
| [`ca381f3`](https://github.com/apooravmalik/Relay/commit/ca381f3) | 10 Nov 2026 | Added recoverable plain workspace handoffs, transfer planning, staging, and resume-oriented CLI paths. |
| [`a0c34cc`](https://github.com/apooravmalik/Relay/commit/a0c34cc) | 22 Nov 2026 | Implemented repeat Git workspace handoffs and merge-review support; added end-to-end/build plans. |
| [`1108ca1`](https://github.com/apooravmalik/Relay/commit/1108ca1) | 24 Nov 2026 | Added persistent agent sessions, SQLite session store, cgroup execution scopes, session UI/client, deployment guide, and verification fixtures. |
| [`fe881c6`](https://github.com/apooravmalik/Relay/commit/fe881c6) | 27 Nov 2026 | Hardened PWA recovery and workspace handoffs; added crash, guard, preview, and transfer-readiness scenarios. |
| [`f4281b7`](https://github.com/apooravmalik/Relay/commit/f4281b7) | 27 Nov 2026 | Reserved overlapping workspace handoffs in SQLite across commands; introduced the managed VM helper. |
| [`a7b68a2`](https://github.com/apooravmalik/Relay/commit/a7b68a2) | 27 Nov 2026 | Added atomic exchange publication for multi-file handoffs with preserved originals and recovery state. |
| [`2804cce`](https://github.com/apooravmalik/Relay/commit/2804cce) | 27 Nov 2026 | Merge commit for PR #29, integrating atomic multi-file publication. |
| [`793a30f`](https://github.com/apooravmalik/Relay/commit/793a30f) | 27 Nov 2026 | Added VM writer fencing through handoff acknowledgment using file leases and namespace monitoring. |
| [`2102026`](https://github.com/apooravmalik/Relay/commit/2102026) | 27 Nov 2026 | Merge commit for PR #30, integrating writer-quiescence protection. |
| [`8337907`](https://github.com/apooravmalik/Relay/commit/8337907) | 28 Nov 2026 | Added authenticated age-encrypted, quota-bounded retained transfer/recovery artifacts. |
| [`76d54f7`](https://github.com/apooravmalik/Relay/commit/76d54f7) | 30 Nov 2026 | Merge commit for PR #31 integrates protected transfer artifacts. |
| [`9556621`](https://github.com/apooravmalik/Relay/commit/9556621) and [`a9f30ab`](https://github.com/apooravmalik/Relay/commit/a9f30ab) | 2 Dec 2026 | Current product and operations docs organized, with historical material moved into reference. |
| [`dc881eb`](https://github.com/apooravmalik/Relay/commit/dc881eb) | 5 Dec 2026 | Fixed per-workspace preview links and duplicate working indicators. |

## Working-tree notes

When this documentation pass began, `RELAY_OPEN_PROBLEMS.md` was already
modified and `RELAY_MOBILE_DISCONNECT_INCIDENT_2026_11_30.md` was already
untracked. Those existing user changes are preserved. The incident is included
here as a current release blocker; it is evidence about the deployed endpoint,
not evidence that the candidate implementation failed.

The documentation update itself does not deploy or restart services. Checks run
for this documentation-only task and the resulting working-tree status are
reported with the change summary.
