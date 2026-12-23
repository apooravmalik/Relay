# New Year beta sprint status

Index for the sprint. Plan: [NEW_YEAR_BETA_PLAN.md](NEW_YEAR_BETA_PLAN.md). Decisions: [DECISIONS.md](DECISIONS.md). Test matrix: [TEST_MATRIX.md](TEST_MATRIX.md). Resume ledger: [HANDOFF.md](HANDOFF.md).

## Checkpoint (2026-12-23)

- Branch `sprint/new-year-beta-2027` pushed; HEAD 6f554cf. Draft PR https://github.com/apooravmalik/Relay/pull/57 (base main).
- Commits (oldest first): 9c2ab8f M0 docs; ec988a9 M2 provider/Claude adapter; 75620ef M4.1 relay-admin plan/provision; ee8d970 M3 PWA redesign; d18c7b5 M1 CLI UX (blockers 1,2,3,5); 755add6 M1 handoff core (blockers 4,6, progress); 117a20b push resource limits/resumable errors/help/browser harness fixes; e44d440 M4 egress-up/stage-release/runbook; 259f1d6 M1.2 disposable-peer matrix + disk-full/host-key/update-error fixes; 6f554cf pairing mkdir step, opt-in live suites repaired, tag/SQLite policy doc.
- Latest full suites (at 259f1d6): `npm test` 184 tests, 183 pass, 1 skipped; python 246 OK (2 skipped); `check-cli-package` PASS.
- WIP, unreviewed and incomplete, NOT on the sprint branch: `wip/sprint-w3-perf-reimport` (8423bdd). Partial re-import `checkpoint_mismatch` classification and pending-lock cleanup; interrupted before `main()` wiring and tests.
- Overall M1 status: PREMATURE, pending owner live use.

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
| M0 | Baseline, triage, sprint docs | IMPLEMENTED |
| M1.1a | Writer-fence descriptor diagnostics, resource preflight, helper fd budget | IMPLEMENTED |
| M1.1b | Release/compatibility handshake, stale-helper refusal, atomic upgrade/rollback, release manifest | IMPLEMENTED |
| M1.1c | Phase progress, heartbeat, stable JSON contract | IMPLEMENTED |
| M1.1d | VM profile/alias resolver (replace silent `relay-v0` default) | IMPLEMENTED |
| M1.1e | UNPAIRED guidance and assisted pairing path | IMPLEMENTED |
| M1.1f | Secrets consent clarity and opt-out (#41) | IMPLEMENTED |
| M1.1g | Commit approval / plan-binding UX, stale-plan diagnostics | IMPLEMENTED |
| M1.2 | Acceptance matrix on disposable SSH peer, benchmarks | IMPLEMENTED (20 PASS / 3 FAIL of 23 at 259f1d6; see TEST_MATRIX.md) |
| M2.1 | Provider-neutral interface + Claude Code adapter (backend) | IMPLEMENTED (real Claude run PASS locally) |
| M2.2 | Provider user flow in PWA | IMPLEMENTED (browser-emulated only) |
| M3 | Mobile PWA redesign + Playwright journey suite | IMPLEMENTED (PREMATURE: pending physical phone) |
| M4.1 | `relay-admin provision` (plan/doctor/ledger/resume) | IMPLEMENTED (91 unit tests, host mocked) |
| M4.2 | Self-service tester procedure | IMPLEMENTED (runbook: docs/sprint/OPERATOR_RUNBOOK.md) |
| M4.3 | Live qualification on approved KVM host | BLOCKED |
| M5 | External-user dress rehearsal runner and release gate | LOCAL REHEARSAL PASS (8/8 cases, 107 checks, real Claude + Codex turns; stand-in host, not a live guest). Live rehearsal BLOCKED on M4.3. See M5_REHEARSAL.md |

M2 gate: BLOCKED on a real Codex turn (entitlement unverified) and on Claude Code in a guest image.

## Evidence

Raw artifacts live in the gitignored `.relay-sprint-artifacts/run-20261223/<milestone>/<case>/`. Relative paths are listed here as they are produced.

- M1.2 matrix details: `docs/sprint/M1_ACCEPTANCE.md`
- M3 before/after screenshots: `.relay-sprint-artifacts/run-20261223/M3/`
- M4.2 runbook: `docs/sprint/OPERATOR_RUNBOOK.md`
- Writer-fence behaviour (D5): `docs/writer-fence.md`

## Blockers

- M4.3 BLOCKED on owner inputs (Tailscale auth key file, sudo approval for egress-up/provision, binary hash pins, tester SSH key). See HANDOFF.md, "Owner inputs needed".
- M5 live rehearsal BLOCKED on M4.3.

## Open findings (from M5 local rehearsal)

- Product gap, needs owner decision: a project that exists only on the tester's desktop cannot be onboarded (`relay push --project` is refused on a managed guest; github.com is not on the guest egress allowlist).
- `pull --update` during a running session returns `update_failed` with `reason: null`; should be a typed `source_busy` (relay_lib/update_workspace.py).
- Controller restart/upgrade/key rotation signs every tester out (in-memory access-key sessions); document in the tester guide.
- Cosmetic: tool rows show long absolute VM paths on a 390 px screen.
- Re-run the rehearsal on the commit that lands the in-flight relay_lib changes.

## Uncommitted / unreviewed work

- relay_lib/{export,import,update}_workspace.py and scripts/acceptance/m1_matrix.py: partial performance and R2 harness work, unreviewed; not part of the evidence above.
- R2 harness re-check pending.
- M2 gate BLOCKED: real Codex turn (entitlement unverified); Claude Code in guest image (owner decision).
- Deployment ordering: the production VM helper (release a9f30aba) must be upgraded with `relay setup-host --vm ALIAS --upgrade-helper /opt/relay/releases/<sha> --yes` BEFORE the new CLI is distributed, because the new CLI refuses protocol-less helpers.
- Performance, not resolved: an incremental pull on a 24k-file tree is ~30% slower than baseline (32.6 s vs 25 s; the fence is walked about 4x), and a 13-path push takes 100–120 s. Optimisation WIP is on `wip/sprint-w3-perf-reimport`, not on the sprint branch.
