# New Year beta sprint plan

Source spec: the owner's "Relay — Autonomous New Year beta-readiness sprint".
Target: 1 Jan 2027 IST, private beta for one external developer.

## Deliverables

| ID | Scope | Priority | Depends | Owner | Status |
| --- | --- | --- | --- | --- | --- |
| M0 | Baseline, triage, sprint docs | P0 | - | astra | IMPLEMENTED |
| M1.1a | Writer-fence descriptor diagnostics (EMFILE/ENFILE/watch/permission/fs), per-workspace resource preflight, helper fd budget | P0 | M0 | sol (handoff core) | IMPLEMENTED |
| M1.1b | Release/compatibility handshake, stale-helper refusal, atomic helper upgrade/rollback, release manifest | P0 | M0 | sol (handoff core) | IMPLEMENTED |
| M1.1c | Phase progress, heartbeat, stable JSON contract | P0 | M1.1a | sol (handoff core) | IMPLEMENTED |
| M1.1d | VM profile/alias resolver (replace silent `relay-v0` default) | P0 | M0 | terra (CLI UX) | IMPLEMENTED |
| M1.1e | UNPAIRED guidance and assisted pairing path | P0 | M1.1d | terra (CLI UX) | IMPLEMENTED |
| M1.1f | Secrets consent clarity and opt-out (#41) | P1 | M0 | terra (CLI UX) | IMPLEMENTED |
| M1.1g | Commit approval / plan-binding UX, stale-plan diagnostics | P1 | M0 | terra (CLI UX) | IMPLEMENTED |
| M1.2 | Acceptance matrix on disposable SSH peer, benchmarks | P0 | M1.1* | astra + sol | IMPLEMENTED |
| M2.1 | Provider-neutral interface + Claude Code adapter (backend) | P0 | M0 | sol (provider) | IMPLEMENTED |
| M2.2 | Provider user flow in PWA | P1 | M2.1, M3 | terra (mobile UI) | IMPLEMENTED |
| M3 | Mobile PWA redesign + Playwright journey suite | P1 | M0 | terra (mobile UI) | IMPLEMENTED (PREMATURE: pending physical phone) |
| M4.1 | `relay-admin provision` (plan/doctor/ledger/resume) | P1 | M0 | sol (infra) | IMPLEMENTED |
| M4.2 | Self-service tester procedure | P1 | M4.1 | astra | IMPLEMENTED |
| M4.3 | Live qualification on approved KVM host | P1 | M4.1 | astra | BLOCKED |
| M5 | External-user dress rehearsal runner and release gate | P0 | M1–M4 | astra | IN_PROGRESS |

## Branch/PR strategy

- Integration branch: `sprint/new-year-beta-2027`, cut from `feat/managed-beta-firecracker` at d917532 (which contains main 640eeab).
- Small reviewed commits.
- A draft PR against main, never auto-merged.

## Status vocabulary

- NOT_STARTED, IN_PROGRESS, IMPLEMENTED, BLOCKED: meanings not defined in the source spec.
- PREMATURE: agent verification is done; awaiting owner physical acceptance.
- MATURE: only after owner hand-testing.
