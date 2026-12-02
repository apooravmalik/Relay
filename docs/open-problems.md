# Open problems

**Last checked:** 2 December 2026. This page is a concise issue index, not a
claim that every item has reproduced test evidence. The detailed descriptions,
history, and safety notes remain in [`RELAY_OPEN_PROBLEMS.md`](reference/RELAY_OPEN_PROBLEMS.md).

## Issue tracking rule

Some problems are already tracked as GitHub Issues. Every actionable open
problem should have an issue. When investigation finds a new problem without an
existing issue, open one in
[apooravmalik/Relay Issues](https://github.com/apooravmalik/Relay/issues), then
add its link here and to the detailed backlog. Do not leave a newly discovered
problem as an untracked note.

At the time of checking, GitHub showed 23 open issues, and every active problem
listed below maps to an open issue. The 30 November mobile-disconnect incident
is already covered by RLY-023 / issue #2; the incident report says its attempted
GitHub update was rejected with HTTP 403, so no remote comment is claimed.
Recheck GitHub before changing issue status; this file is a dated snapshot.

## Release and safety blockers

| Problem | Status / next evidence | GitHub issue |
| --- | --- | --- |
| Persistent session, normal URL deployment, real Codex/cgroup recovery, phone disconnect/replay, Stop and paired handoff acceptance | Open. Normal URL still reaches the old 4388 service; candidate 4389 is separate. | [RLY-023](https://github.com/apooravmalik/Relay/issues/2) |
| Repeat pull sends too much data and resume/storage identity needs proof | Open. Plain repeat pull can capture a full payload; implement verified incremental transfer and measure real network bytes. | [RLY-017](https://github.com/apooravmalik/Relay/issues/20) |
| File types and filesystem boundaries | Open. Symlinks, special files, some type transitions and cross-filesystem publication are unsupported. | [RLY-019](https://github.com/apooravmalik/Relay/issues/22) |
| Reviewed merge validation for diverged Git histories | Open. Workflow exists; broaden platform and physical-phone acceptance. | [RLY-014](https://github.com/apooravmalik/Relay/issues/17) |
| Plain/Git repeat handoff acceptance | Open. Disposable SSH evidence exists; finish broader native platform and release validation. | [RLY-012](https://github.com/apooravmalik/Relay/issues/15) |
| Release-level transfer crash recovery and platform tests | Open. Exercise transaction boundaries, disk exhaustion, concurrent writers, and supported native systems. | [RLY-020](https://github.com/apooravmalik/Relay/issues/23) |
| Consistent database snapshot and restore | Open. File hashes do not prove a running database is consistent. | [RLY-021](https://github.com/apooravmalik/Relay/issues/24) |
| External writer quiescence on deployed VM | Linux VM file leases and namespace monitoring are implemented; validate deployment/filesystem behavior and unmanaged-writer limits. | [RLY-023](https://github.com/apooravmalik/Relay/issues/2), [RLY-020](https://github.com/apooravmalik/Relay/issues/23) |

## PWA and session behavior

| Problem | Status / next evidence | GitHub issue |
| --- | --- | --- |
| Mobile screen switch interrupts current task on normal URL | Confirmed incident; candidate not implicated, production fix not deployed. Test physical device after deployment. | [RLY-023](https://github.com/apooravmalik/Relay/issues/2); [incident record](reference/RELAY_MOBILE_DISCONNECT_INCIDENT_2026_11_30.md) |
| Send/reopen latency and physical phone behavior | Candidate feedback improvements exist; real-device latency and slow request cases remain. | [RLY-022](https://github.com/apooravmalik/Relay/issues/25) |
| Process cleanup fixture follow-up | Fixture fix was exercised; continue monitoring and keep production cleanup under release acceptance. | [RLY-026](https://github.com/apooravmalik/Relay/issues/27) |
| Recovery buttons with long messages | Fixed in test candidate; physical-device verification remains. | [RLY-027](https://github.com/apooravmalik/Relay/issues/28) |
| Candidate registry/helper and repeat-transfer coverage | Initial plain/Git imports are guarded in candidate; repeat transfers need matching isolated controller evidence. | [RLY-024](https://github.com/apooravmalik/Relay/issues/26) |
| Preview readiness and cleanup | Partial fixture proof; verify success/failure/Stop cleanup and unrelated server preservation on deployed candidate. | [RLY-005](https://github.com/apooravmalik/Relay/issues/8), [RLY-023](https://github.com/apooravmalik/Relay/issues/2) |
| Model/effort changes mid-conversation | Compatibility behavior remains unverified across installed Codex app-server versions. | [RLY-007](https://github.com/apooravmalik/Relay/issues/10) |

## Product capability and portability gaps

| Problem | Status / next work | GitHub issue |
| --- | --- | --- |
| Phone cannot request a safe Mac-to-VM sync | Planned; requires constrained desktop-side service and offline/conflict behavior. | [RLY-001](https://github.com/apooravmalik/Relay/issues/4) |
| No durable single-writer owner across paired copies | Planned beyond managed execution/handoff reservations. | [RLY-002](https://github.com/apooravmalik/Relay/issues/5) |
| First import needs hardening and native platform validation | Implemented with staging/manifests; filesystem race, space and platform evidence remain. | [RLY-003](https://github.com/apooravmalik/Relay/issues/6) |
| Controlled phone terminal | Not implemented; design a bounded workspace/session surface before building. | [RLY-006](https://github.com/apooravmalik/Relay/issues/9) |
| Full environment handoff | Current transfer moves workspace files, not dependencies, external volumes, or machine setup. | [RLY-008](https://github.com/apooravmalik/Relay/issues/11) |
| Secrets in selected workspace data | `.env` and ignored files can transfer; no secret scanner/reference model or automatic redaction. | [RLY-009](https://github.com/apooravmalik/Relay/issues/12) |
| CLI is not packaged for `npx` | Current CLI is a local Bash prototype, not a published versioned package. | [RLY-013](https://github.com/apooravmalik/Relay/issues/16) |

## Explicitly gated beyond private single-owner use

| Problem | Gate | GitHub issue |
| --- | --- | --- |
| Isolated tenant runners/shared compute | Lab-only until host/guest, resource, network, credential, and teardown isolation tests pass. | [RLY-010](https://github.com/apooravmalik/Relay/issues/13) |
| Multi-user onboarding and authorization | Not supported; needs identity, per-user data/execution boundaries, quotas, audit and revocation. | [RLY-011](https://github.com/apooravmalik/Relay/issues/14) |

## Implemented; validation tracked elsewhere

- **RLY-015 / atomic multi-file publication:** implemented; release verification
  tracked by RLY-020 and RLY-023.
- **RLY-016 / Linux VM writer fencing:** implemented; deployment validation and
  unmanaged-writer limits remain under RLY-020/RLY-023.
- **RLY-018 / encrypted and bounded transfer artifacts:** implemented in PR
  [#31](https://github.com/apooravmalik/Relay/pull/31); platform/deployment
  validation remains.
- **RLY-025 / overlapping workspace reservations:** implemented and locally
  verified; candidate rollout and end-to-end validation remain under RLY-023.

These items are not listed as new open GitHub issues because their implementation
is merged; remaining acceptance belongs to the linked open issues. The
[`RELAY_OPEN_PROBLEMS.md`](reference/RELAY_OPEN_PROBLEMS.md) includes the detailed
design notes and evidence. Update both documents when an issue closes or a new
problem is discovered.
