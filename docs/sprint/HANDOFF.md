# Handoff ledger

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
