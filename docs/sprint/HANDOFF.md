# Handoff ledger

## Current state

- Branch: sprint/new-year-beta-2027, pushed. HEAD 6f554cf.
- Draft PR: https://github.com/apooravmalik/Relay/pull/57 (base main).
- Sprint baseline: d917532.
- Interrupted by an Opus usage limit (resets 5am IST).
- Commits (oldest first): 9c2ab8f M0 docs; ec988a9 M2 provider/Claude adapter; 75620ef M4.1 relay-admin plan/provision; ee8d970 M3 PWA redesign; d18c7b5 M1 CLI UX; 755add6 M1 handoff core; 117a20b push resource limits/resumable errors/help/browser harness fixes; e44d440 M4 egress-up/stage-release/runbook; 259f1d6 M1.2 disposable-peer matrix + fixes; 6f554cf pairing mkdir step, opt-in live suites repaired, tag/SQLite policy doc.
- WIP, NOT on the sprint branch: `wip/sprint-w3-perf-reimport` (8423bdd). Partial re-import `checkpoint_mismatch` classification and pending-lock cleanup. Unreviewed and incomplete; interrupted before `main()` wiring and tests.
- Milestone state: see NEW_YEAR_STATUS.md. M1 and M3 PREMATURE (owner acceptance pending). M4.3 BLOCKED. M5 IN_PROGRESS.

## Next actions

1. Verify `git status`. Uncommitted in-tree:
   - WIP perf edits in `relay_lib/{export,import,update}_workspace.py` (also saved on `wip/sprint-w3-perf-reimport`).
   - `scripts/acceptance/m1_matrix.py` (R2 harness update).
   - `scripts/acceptance/m5_browser.mjs` and `scripts/acceptance/m5_controller.mjs` (M5 rehearsal, partial; untracked).
2. Finish and review the perf/re-import work (routed items c, d, f in `docs/sprint/M1_ACCEPTANCE.md`). Then run the full python suite and the M1 matrix, including the M1-INC2 (R2) re-run.
3. Finish the M5 local rehearsal. `docs/sprint/M5_REHEARSAL.md` is not yet written.
4. Deploy:
   - Stage a release from a clean commit.
   - Upgrade the production VM helper (release a9f30aba) with `relay setup-host --vm ALIAS --upgrade-helper /opt/relay/releases/<sha> --yes`. This MUST happen BEFORE the new CLI is distributed, because the new CLI refuses protocol-less helpers.
   - Rollback: `--rollback-helper --yes`.
   - No PWA production switch without the owner.
5. Owner inputs for M4.3 (see below).

## Owner inputs needed

- Tailscale auth key file.
- sudo approval for `relay-admin egress-up` and provision (host changes).
- Firecracker/jailer binary hash pins.
- Tester SSH key.
- An eligible Codex account (real Codex turn, M2 gate).
- Decision on putting Claude Code in the guest image.
- Physical phone testing (M3 acceptance).
- Owner live use of the M1 CLI (M1 acceptance).

## How to resume

1. Verify `git status` and the current branch (sprint/new-year-beta-2027).
2. Read this file, NEW_YEAR_STATUS.md and TEST_MATRIX.md.
3. Do not repeat completed rows.
