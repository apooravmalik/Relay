# Open problems

**Last checked 14 December 2026.** This index includes the recovery and preview
reliability candidate; production/device acceptance remains pending. Detailed acceptance criteria and historical evidence remain in
[the validation backlog](reference/RELAY_OPEN_PROBLEMS.md).

## Issue tracking rule

Some problems are already tracked as GitHub Issues. Every actionable open
problem should have an issue. When investigation finds a new problem without an
existing issue, open one in
[apooravmalik/Relay Issues](https://github.com/apooravmalik/Relay/issues), then
add its link here and to the detailed backlog. Do not leave a newly discovered
problem as an untracked note.

The 30 November incident remains part of RLY-023's history. The 6 December
managed-beta updates preserve the original issue bodies and acceptance criteria
and add the current scope. Recheck GitHub before changing issue status.

## Recovery and phone-preview incident — 14 December 2026

All entries remain open pending exact-release delegated-service and physical
Android acceptance. [Root causes, implementation and evidence](reference/RELAY_PWA_RELIABILITY_2026_12_14.md) ·
[Deployment/rollback commands](reference/RELAY_PWA_RELIABILITY_DEPLOYMENT.md).

| Defect | Candidate behavior / remaining gate | GitHub issue |
| --- | --- | --- |
| RLY-030 missing execution cgroup | Durable startup/invocation evidence permits strictly proven same-boot recovery; legacy missing evidence retains guard with actionable reason. Real delegated crash/restart gate remains. | [#49](https://github.com/apooravmalik/Relay/issues/49) |
| RLY-031 malformed error code crashes HTTP | Defensive error normalization and actual HTTP request regression; confirm no unexpected restarts after rollout. | [#50](https://github.com/apooravmalik/Relay/issues/50) |
| RLY-032 stale preview blocks recovery | Verified absence is success; exact owned config removal uses conditional mutation, preserving unrelated routes. Real LocalAPI write permissions/Serve race acceptance remains. | [#51](https://github.com/apooravmalik/Relay/issues/51) |
| RLY-033 localhost URLs on phone | Explicit detected controls, authorized saved preview readiness, visible bounded retries and reachable fallback anchor. Persistent managed-service supervisor remains a designed follow-up; temporary task servers still stop at finalization. | [#52](https://github.com/apooravmalik/Relay/issues/52) |
| RLY-034 Preview modal | Android acceptance of ab85944 confirmed confusing historical vs manual ports. Follow-up labels provenance and selected-port outcomes, clears stale retry/Stop state, and adds completed-session/manual-port Playwright coverage. Repeat Android acceptance remains pending. | [#53](https://github.com/apooravmalik/Relay/issues/53) |
| Codex protocol overflow | Bounded per-message byte parsing and verified fixture recovery are candidates; physical Android acceptance remains. Full-history `thread/read` may still exceed the limit; pagination is separate. | [#55](https://github.com/apooravmalik/Relay/issues/55), [#56](https://github.com/apooravmalik/Relay/issues/56) |

## Managed-beta priorities

| Work | Current target | GitHub issue |
| --- | --- | --- |
| Isolated runtime and capacity research | P0. Compare options, qualify guest/network isolation and limits with disposable evidence, and keep independent VM and BYOVM fallback paths. | [RLY-010](https://github.com/apooravmalik/Relay/issues/13) |
| Independent instance provisioning | P0. Reproducible clean install, independent state, private enrollment, lifecycle, limits, rollback, teardown and onboarding time. | [RLY-028](https://github.com/apooravmalik/Relay/issues/33) |
| Owner-scoped Codex onboarding | P0. Official device authorization, separate credentials, lifecycle and revocation. | [RLY-029](https://github.com/apooravmalik/Relay/issues/34) |
| Desktop pairing and CLI distribution | P0. Versioned launcher or archive, trusted host keys, public-key enrollment, dependencies, compatibility and doctor. | [RLY-013](https://github.com/apooravmalik/Relay/issues/16) |
| Central accounts and shared workspace authorization | P2 platform scope. The immediate pilot uses per-instance ownership, separately tested network/preview authorization and scoped credentials. | [RLY-011](https://github.com/apooravmalik/Relay/issues/14) |

## Release and safety blockers

| Problem | Status / next evidence | GitHub issue |
| --- | --- | --- |
| Persistent sessions, phone, cgroup recovery and paired handoff | The normal route serves the persistent controller. Repeat release-level tests on the exact packaged build and selected isolated runtime. | [RLY-023](https://github.com/apooravmalik/Relay/issues/2) |
| Repeat pull sends too much data and resume/storage identity needs proof | Open. Plain repeat pull can capture a full payload; implement verified incremental transfer and measure real network bytes. | [RLY-017](https://github.com/apooravmalik/Relay/issues/20) |
| File types and filesystem boundaries | Open. Symlinks, special files, some type transitions and cross-filesystem publication are unsupported. | [RLY-019](https://github.com/apooravmalik/Relay/issues/22) |
| Reviewed merge validation for diverged Git histories | Open. Workflow exists; broaden platform and physical-phone acceptance. | [RLY-014](https://github.com/apooravmalik/Relay/issues/17) |
| Plain/Git repeat handoff acceptance | Open. Disposable SSH evidence exists; finish broader native platform and release validation. | [RLY-012](https://github.com/apooravmalik/Relay/issues/15) |
| Release-level transfer crash recovery and platform tests | Exercise transaction boundaries, per-guest disk/staging and process limits, bounded pressure, concurrent writers, and supported native systems. | [RLY-020](https://github.com/apooravmalik/Relay/issues/23) |
| Consistent database snapshot and restore | Open. File hashes do not prove a running database is consistent. | [RLY-021](https://github.com/apooravmalik/Relay/issues/24) |
| External writer quiescence on deployed VM | Linux VM file leases and namespace monitoring are implemented; validate deployment/filesystem behavior and unmanaged-writer limits. | [RLY-023](https://github.com/apooravmalik/Relay/issues/2), [RLY-020](https://github.com/apooravmalik/Relay/issues/23) |

## PWA and session behavior

| Problem | Status / next evidence | GitHub issue |
| --- | --- | --- |
| Mobile screen-switch interruption | Historical incident on the previous controller. Maintainer observed reconnect on the persistent deployment. Run the complete physical-device matrix on the candidate release. | [RLY-023](https://github.com/apooravmalik/Relay/issues/2) · [Incident record](reference/RELAY_MOBILE_DISCONNECT_INCIDENT_2026_11_30.md) |
| Send/reopen latency and physical phone behavior | Candidate feedback improvements exist; real-device latency and slow request cases remain. | [RLY-022](https://github.com/apooravmalik/Relay/issues/25) |
| Process cleanup fixture follow-up | Fixture fix was exercised; continue monitoring and keep production cleanup under release acceptance. | [RLY-026](https://github.com/apooravmalik/Relay/issues/27) |
| Recovery buttons with long messages | Fixed in test candidate; physical-device verification remains. | [RLY-027](https://github.com/apooravmalik/Relay/issues/28) |
| Independent guest state and repeat handoffs | Initial plain/Git imports are guarded in the earlier candidate. Test separate guest state and repeat transfers with each matching helper and checkpoint. | [RLY-024](https://github.com/apooravmalik/Relay/issues/26) |
| Preview readiness and cleanup | Partial fixture proof; verify success/failure/Stop cleanup and unrelated server preservation on deployed candidate. | [RLY-005](https://github.com/apooravmalik/Relay/issues/8), [RLY-023](https://github.com/apooravmalik/Relay/issues/2) |
| Model/effort changes mid-conversation | Compatibility behavior remains unverified across installed Codex app-server versions. | [RLY-007](https://github.com/apooravmalik/Relay/issues/10) |

## Product capability and portability gaps

| Problem | Status / next work | GitHub issue |
| --- | --- | --- |
| Phone cannot request a safe Mac-to-VM sync | Planned; requires constrained desktop-side service and offline/conflict behavior. | [RLY-001](https://github.com/apooravmalik/Relay/issues/4) |
| No durable single-writer owner across paired copies | Planned beyond managed execution/handoff reservations. | [RLY-002](https://github.com/apooravmalik/Relay/issues/5) |
| First import needs hardening and native platform validation | Reel import exposed descriptor exhaustion after successful preview. Add fence/descriptor and disk preflight, actionable diagnostics, and supported-platform validation. | [RLY-003](https://github.com/apooravmalik/Relay/issues/6) |
| Controlled phone terminal | Not implemented; design a bounded workspace/session surface before building. | [RLY-006](https://github.com/apooravmalik/Relay/issues/9) |
| Full environment handoff | Current transfer moves workspace files, not dependencies, external volumes, or machine setup. | [RLY-008](https://github.com/apooravmalik/Relay/issues/11) |
| Secrets in selected workspace data | `.env` and ignored files can transfer; no secret scanner/reference model or automatic redaction. | [RLY-009](https://github.com/apooravmalik/Relay/issues/12) |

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
