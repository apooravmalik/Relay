# New Year beta sprint status

Index for the sprint. Plan: [NEW_YEAR_BETA_PLAN.md](NEW_YEAR_BETA_PLAN.md). Decisions: [DECISIONS.md](DECISIONS.md). Test matrix: [TEST_MATRIX.md](TEST_MATRIX.md). Resume ledger: [HANDOFF.md](HANDOFF.md).

## Production consequences / known issues (deployed 2026-12-23)

### What went live (2026-12-23, about 01:40 UTC)

- Release `9194d75cdaa64e88994bf7e2fdbbd39c143a0bbc` (sprint/new-year-beta-2027, PR #57, not merged) installed root-owned at `/opt/relay/releases/9194d75…` on the Relay VM via `relay-admin stage-release` from a clean worktree (integrity "manifest+tree-pin"; manifest sha256 b6514599…, tree sha256 bc5ae41f…). Unreviewed working-tree edits (`relay_lib/{export,import,update}_workspace.py`, `scripts/acceptance/m1_matrix.py`) were NOT deployed.
- PWA service `relay-pwa` switched from 640eeab (plus bind-mounted codex.mjs hotfix) to 9194d75 by editing `/etc/systemd/system/relay-pwa.service.d/90-relay-release.conf` (backup `/etc/relay-hotfix/90-relay-release.conf.pre-9194d75cdaa64e88994bf7e2fdbbd39c143a0bbc.bak`), then daemon-reload and restart. No Codex/Claude process was running during the restart.
- The production-only Codex frame-buffer hotfix (`/etc/relay-hotfix/640eeab/codex.mjs`, issue #55) was committed into source as 9194d75, byte-identical. The `96-protocol-buffer.conf` drop-in still bind-mounts onto the 640eeab path only; it stays so a rollback to 640eeab remains hotfixed.
- VM helper `~/.relay-v0/bin/relay-handoff`: a9f30aba → ee6b54c → 9194d75 (protocol 2, integrity verified, selftest ok). `.previous` points at ee6b54c. History: `~/.relay-v0/bin/relay-handoff.history`.
- Desktop CLI: packed 9194d75 CLI installed in `~/.local/share/relay-cli`; `~/.local/bin/relay` now execs it (old checkout-running wrapper: `~/.local/bin/relay.pre-sprint-9194d75.bak`). Default VM saved as `relay-do-v0` (`~/.config/relay/profile.json`). `git relay-pull` uses this CLI.

### Verification done

- `relay preflight --vm relay-do-v0`: warn (only `ssh.pinned not_strict`), helper_version match, 10 workspaces listed.
- Read-only `relay pull --dry-run` on the 26,271-file workspace: no blockers, fence resources ok.
- Unauthenticated loopback requests to the controller: all 401. Private Tailscale Serve URL: `/`, `/styles.css`, `/api/providers`, `/api/workspaces` return 200.
- `/api/providers`: codex installed (0.162.1), signed_in, device_code login; claude installed=false, auth unknown.
- Playwright at 390 px against the live URL: 200, no console errors, no horizontal overflow, service worker registered. Browser-emulated only.

### Rollback

- PWA: `sudo cp -p /etc/relay-hotfix/90-relay-release.conf.pre-9194d75cdaa64e88994bf7e2fdbbd39c143a0bbc.bak /etc/systemd/system/relay-pwa.service.d/90-relay-release.conf && sudo systemctl daemon-reload && sudo systemctl restart relay-pwa` (back to 640eeab with its hotfix drop-in). The session DB change is additive (provider columns, user_version still 3), so 640eeab can read it.
- Helper: `relay setup-host --vm relay-do-v0 --rollback-helper --yes` goes back one step (to ee6b54c only). To return to a9f30aba, on the VM as user relay: `ln -sfn /opt/relay/releases/a9f30aba1a220f3be3283b3c7d222de29beb00f4/deploy/relay-handoff ~/.relay-v0/bin/relay-handoff`. The new CLI refuses that helper, so roll back the desktop CLI too.
- Desktop CLI: `cp -p ~/.local/bin/relay.pre-sprint-9194d75.bak ~/.local/bin/relay`.

### Known issues / live but unverified (owner to fix)

1. No physical-phone test of the redesigned PWA (keyboard, safe areas, install/update, airplane mode, app switch, lock). Browser-emulated only.
2. Performance regression: an incremental pull on a ~24k-file tree is ~30% slower (32.6 s vs 25 s; tree fenced ~4x per pull), and a 13-path push takes 100–120 s. The optimisation is unfinished (`wip/sprint-w3-perf-reimport`, unreviewed).
3. A controller restart signs testers out (access-key sessions do not survive a restart).
4. Desktop-only onboarding: pairing needs the desktop CLI (`relay setup-host` / `relay vm use`); there is no phone-only path.
5. `source_busy` (busy writer during capture) is not surfaced as a typed, actionable error everywhere.
6. The Claude adapter loads the owner's Claude Code settings (permission allow rules, hooks). Decide whether to pass `--setting-sources`.
7. The egress core proxy allows 32 concurrent connections across all guests (527 CONCURRENCY_LIMIT denials in the Dec log). Fix before a second guest.
8. Claude Code is not installed on the production VM or in the guest base image; the PWA shows Claude as "not installed". To enable: install Claude Code for user relay on the relay-pwa service PATH, run `claude auth login` as relay (owner OAuth), then reload the providers list.
9. No real Codex turn has run on a guest. Production Codex is 0.162.1 (desktop 0.174.0); untested with this release beyond the providers check.
10. Helper compatibility: CLIs from this release refuse protocol-less helpers. Upgrade any VM or guest on an old helper first: `relay setup-host --vm ALIAS --upgrade-helper /opt/relay/releases/<sha> --yes`. Older CLIs on other machines are untested against the new helper.
11. Other release dirs on the VM (0ad0f2b, 6f1bdd4, ab85944) report helper_version 0.1.0-alpha.1 and may hold work not on this branch (e.g. draft PR #54). They were not live; the deployed release reports 0.1.0-alpha.0.
12. PR #57 is not merged: production runs a sprint-branch commit, and main is behind production.
13. The VM `~/.bashrc` `ulimit -n 131072` workaround is still present; the new helper no longer needs it. Removing it is an owner decision.
14. The checkout `~/Documents/Relay` still has unreviewed WIP edits in its working tree. The desktop CLI no longer runs from the checkout, so they do not affect `relay`.
15. Skipped (owner inputs missing): live Firecracker provisioning (M4.3: Tailscale auth key, hash pins, tester key), egress-up on the host, installing Claude on the VM, and the PR merge.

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
