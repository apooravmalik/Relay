# New Year beta sprint status

Index for the sprint. Plan: [NEW_YEAR_BETA_PLAN.md](NEW_YEAR_BETA_PLAN.md). Decisions: [DECISIONS.md](DECISIONS.md). Test matrix: [TEST_MATRIX.md](TEST_MATRIX.md). Resume ledger: [HANDOFF.md](HANDOFF.md).

## Baseline (2026-12-23)

- Baseline SHA d917532 (branch feat/managed-beta-firecracker; main 640eeab is an ancestor; 0 commits behind main).
- `npm test`: 153 tests, 152 pass, 0 fail, 1 skipped.
- `python3 -m unittest discover -s relay_lib -p 'test_*.py'`: 146 tests OK (2 skipped), 327 s.
- `bash scripts/check-cli-package.sh`: passed.
- Local tools: Node v22.23.4 (README range >=22.18.0 <23 holds), Python 3.14.8, Claude Code 2.1.355, codex-cli 0.174.0, Tailscale 1.102.5, Playwright 1.64.1 (npx cache, chromium headless shell 1248), no Firecracker binary on the desktop, /dev/kvm present on the desktop.
- Relay VM (read-only probe): 2 vCPU, 3.9 GiB RAM (~2.5 GiB available), root disk 69% used, nofile soft 131072 (the owner's manual bashrc change from the incident). The installed `relay-handoff` helper still resolves to release a9f30aba (no #39 fix), while releases 640eeab and others are present. This reproduces the stale-helper drift from the incident in the real environment.
- Open PRs: #32, #43, #44, #45, #46, #54 (draft). Relevant issues: #2, #6, #15, #16, #20, #23, #24, #33, #34, #35, #39, #41, #55, #56.

## Milestone summary

| ID | Scope | Status |
| --- | --- | --- |
| M0 | Baseline, triage, sprint docs | IN_PROGRESS |
| M1.1a | Writer-fence descriptor diagnostics, resource preflight, helper fd budget | IN_PROGRESS |
| M1.1b | Release/compatibility handshake, stale-helper refusal, atomic upgrade/rollback, release manifest | IN_PROGRESS |
| M1.1c | Phase progress, heartbeat, stable JSON contract | IN_PROGRESS |
| M1.1d | VM profile/alias resolver (replace silent `relay-v0` default) | IN_PROGRESS |
| M1.1e | UNPAIRED guidance and assisted pairing path | IN_PROGRESS |
| M1.1f | Secrets consent clarity and opt-out (#41) | IN_PROGRESS |
| M1.1g | Commit approval / plan-binding UX, stale-plan diagnostics | IN_PROGRESS |
| M1.2 | Acceptance matrix on disposable SSH peer, benchmarks | NOT_STARTED |
| M2.1 | Provider-neutral interface + Claude Code adapter (backend) | IN_PROGRESS |
| M2.2 | Provider user flow in PWA | NOT_STARTED |
| M3 | Mobile PWA redesign + Playwright journey suite | IN_PROGRESS |
| M4.1 | `relay-admin provision` (plan/doctor/ledger/resume) | IN_PROGRESS |
| M4.2 | Self-service tester procedure | NOT_STARTED |
| M4.3 | Live qualification on approved KVM host | NOT_STARTED |
| M5 | External-user dress rehearsal runner and release gate | NOT_STARTED |

## Evidence

Raw artifacts live in the gitignored `.relay-sprint-artifacts/run-20261223/<milestone>/<case>/`. Relative paths are listed here as they are produced.

_None yet._

## Blockers

_None._
