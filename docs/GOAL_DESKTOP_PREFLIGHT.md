# Goal: desktop onboarding preflight (`relay preflight` + assisted SSH host setup)

## 1. Aim and why

Give a tester one command, `relay preflight --vm NAME [--json]`, that says whether this desktop can use a managed-beta guest and, if it cannot, exactly what to fix. Add one assisted, consent-gated way to create the SSH Host block and pinned known-hosts entry that the CLI needs.
Why: the Firecracker E2E run (`docs/research/managed-beta/FIRECRACKER_E2E_RESULTS.md`, friction table) lost two boots to SSH (item 9: `nologin` shell, socket-activated sshd, no host keys, per-guest helper env). The CLI finds hosts only through `~/.ssh/config` aliases, so setup was manual (item 10). The first pull copied `.env` without consent (item 11). The existing `relay doctor` is legacy: it requires `scp`/`tar`, probes `tmux`, and does not check `age`, the helper, or the managed guest.

## 2. Context to inject (read first)

- `AGENTS.md`: repo instructions. Do not run `git relay-pull` unless asked.
- `docs/ONBOARDING_CHECKLIST.md`, section C: real item text. C05 is versioned NPX install, C07 is dependency and connectivity diagnostics, C09 is transfer preview, C10 is `.env` consent. Statuses must match this text.
- `docs/ONBOARDING_P0_P1_PLAN.md`, Phase 5: scope source (preflight with stable check IDs incl. `age`, helper probe, disk; assisted `relay setup`; operator-delivered fingerprint).
- `docs/research/managed-beta/ONBOARDING_DESIGN.md`: slices 1-3 that Phase 5 refers to.
- `docs/research/managed-beta/FIRECRACKER_E2E_RESULTS.md`: friction items 9-11 (motivation and expected error texts).
- `docs/research/managed-beta/TAILSCALE_BETA_SETUP.md` section 16: how the real guest was reached (alias `relay-beta-1`, `serve --tcp=2222`, separate known-hosts file, fingerprint from the guest console, "This account is currently not available").
- `docs/research/managed-beta/PROVISIONER_DESIGN.md`: what the operator side will deliver (host keys, fingerprint, helper env). Preflight must fit that design, not duplicate it.
- `docs/relay-setup.md`: user-facing dependencies and the install guide. Line ~38 calls `relay doctor` legacy.
- `relay` (bash dispatcher): `usage()`, `command_doctor`, `run_python`, and the final `case` dispatch.
- `relay_lib/import_workspace.py`: `ssh_command(vm)` (alias or `~/.lima/<vm>/ssh.config`), `remote_command`/`remote` (helper selection: `RELAY_REMOTE_HELPER`, `$HOME/.relay-v0/bin/relay-handoff`, or the embedded helper), and `fail()` JSON error shape (`schema_version`, `error`, `message`).
- `relay_lib/export_workspace.py` (~line 2056): the helper `list` action that returns `{"schema_version": 1, "workspaces": [{id, name}]}`. There is no `version` action today.
- `deploy/relay-handoff`: installed helper wrapper (sources `relay-handoff.env`, runs `export_workspace.py`).
- `relay_lib/test_import_workspace.py` `setUp`: fake-`ssh` shim on `PATH`, temp `HOME`, and `RELAY_WORKSPACE_REGISTRY_FILE`. Copy this pattern.
- `package.json` (`files`, `scripts.test`) and `scripts/check-cli-package.sh` (the packed tarball must contain exactly `files`; smoke-runs `--help` per command).
- `README.md`: doc index table and the test commands (around line 116).

## 3. Scope and non-goals

In scope: a new Python module and tests under `relay_lib/`, dispatcher and usage wiring, packaging, docs, and checklist status lines. A small additive helper `version` action is allowed if needed for compatibility.
Not in scope:
- No live infrastructure: no SSH to real hosts, no guest boots, no Tailscale or tailnet changes, no `sudo`.
- No production, controller, or deploy changes. Do not edit the PWA unless a test needs it.
- Never read or edit the user's real `~/.ssh/config` or `~/.ssh/known_hosts`. All tests use a temp `HOME`.
- Do not remove or rewrite `relay doctor`. At most, point its help text at `preflight`.
- Do not push, open PRs, or touch `main`. Do not commit this goal file.
- No provisioner work (RLY-028), NPX publishing (RLY-013), or pairing (C06).

## 4. Deliverables

1. **`relay_lib/preflight.py` + `relay preflight --vm NAME [--json]`**
   - Local checks with stable IDs: `local.ssh`, `local.python3`, `local.git`, `local.age`, `local.age_keygen` (blocking), `local.rsync` (warning only).
   - `ssh.alias`: uses the same resolution as `ssh_command()`, reused and not copied. A missing Lima config with no matching Host block (detectable via `ssh -G NAME`, where hostname equals the alias and no explicit `UserKnownHostsFile`) gives `no_alias` with a fix that names `relay setup-host`.
   - `ssh.connect`: one probe with `-o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=5` (do not override the alias's `UserKnownHostsFile`). It classifies stderr and exit codes into distinct codes, each with a one-line fix: `host_key_unknown`, `host_key_changed` (REMOTE HOST IDENTIFICATION HAS CHANGED; tell the user to verify out-of-band, never to delete the line blindly), `auth_refused` (Permission denied), `unreachable` (timeout / connection refused / no route / name resolution), `account_unavailable` ("This account is currently not available", nologin; this points at the operator, see friction 9), and `ssh_failed` for anything else.
   - Remote checks run only if connect passes: `remote.python3`, `remote.git`, `remote.helper` (installed `relay-handoff` present, or embedded fallback, reported as which), `remote.helper_list` (`list` returns JSON with `schema_version == 1` and a `workspaces` list), `remote.helper_version` (helper vs CLI `package.json` version; a missing version action gives a warning, not a failure), `remote.disk_free` (warn below a named constant, e.g. 1 GiB free in `$HOME`), `workspaces.registered` (at least one workspace, otherwise a warning with a hint).
   - Exit codes: 0 all pass, 1 any blocking failure, 2 warnings only. Later checks that depend on a failed one are reported `skipped`, not run.
   - `--json` prints exactly one object: `{"schema_version":1,"vm":...,"cli_version":...,"status":"ok|warn|fail","checks":[{"id","status":"pass|warn|fail|skipped","code","message","fix"}]}`. Add keys, never rename them. Human output is one line per check plus a summary.
   - Never print secrets: no private keys, no `authorized_keys`, no env-file contents, no access keys. Messages that echo remote stderr are trimmed and redacted. One test asserts this.
   - `--help` works without SSH or network access.
2. **Helper version probe (only if needed for compatibility):** additive `version` action in `relay_lib/export_workspace.py` returning `{"schema_version":1,"helper_version":...}`. The existing actions and `list` output stay byte-for-byte the same, and the existing helper tests still pass.
3. **`relay setup-host --vm ALIAS --host H --port P --user U --identity PATH --fingerprint SHA256:...`**
   - Prints the exact Host block and the target files, then writes only after an interactive `yes`, or with `--yes` when stdin is not a TTY. The default is a dry run.
   - Writes the pinned key to a separate file (e.g. `~/.ssh/relay_known_hosts`) and adds `UserKnownHostsFile` + `StrictHostKeyChecking yes` to the block. It appends to `~/.ssh/config` with a `# relay setup-host` marker, keeps a backup, and refuses if a Host block for that alias already exists. It never rewrites other lines.
   - The fingerprint must be supplied out-of-band. The command fetches the host key with `ssh-keyscan` (it is injectable in tests) and refuses unless its SHA256 matches `--fingerprint`. Mismatch exits 1 and writes nothing.
   - Files get mode 0600 and directories 0700. It never prints or copies private key material.
   - If the owner prefers a documented manual procedure instead of a command, stop and report rather than choosing. The default is the command.
4. **Wiring and packaging:** `relay` usage lines + `case` entries (`preflight`, `setup-host`) via `run_python`; new modules added to `package.json` `files`; `scripts/check-cli-package.sh` smoke-runs `preflight --help` and `setup-host --help`.
5. **Docs:**
   - `docs/relay-setup.md` gets a "Preflight and host setup" section with the commands, the check table (ID, meaning, fix) and the exit codes. It marks `relay doctor` as legacy/Lima-only.
   - The `README.md` doc-index row for CLI usage mentions preflight.
   - Update the `docs/ONBOARDING_CHECKLIST.md` C07 note, and C05/C09 only if honestly changed. Expected: C07 stays `[~]` until live verification, with "preflight implemented and fake-SSH tested; live guest run pending". C05 and C09 do not change, because NPX and the size estimate are untouched.
   - Add a short note in `FIRECRACKER_E2E_RESULTS.md` friction row 10 or in `docs/progress.md` if that is the repo's convention.
6. **Stretch, C10 `.env` consent (only if separable):** if the first-pull path in `import_workspace.py`/`export_workspace.py` can take a consent flag without changing the transfer protocol or manifest schema, add a prompt or `--include-secrets/--exclude-secrets` with tests. Otherwise leave the code alone and write in the Report why it is out of scope.

## 5. Definition of Done (all must be true)

- [ ] `python3 -m unittest discover -s relay_lib -p 'test_*.py'` passes (full suite, from repo root).
- [ ] `npm test` (`node --test pwa/test/*.test.mjs`) passes.
- [ ] `scripts/check-cli-package.sh` passes and prints `CLI package smoke test passed`.
- [ ] New `relay_lib/test_preflight.py` (fake `ssh`/`age`/`ssh-keyscan` shims on `PATH`, temp `HOME`, a scenario chosen by env var) covers at least:
  `test_all_checks_pass_exit_0`, `test_rsync_missing_is_warning_exit_2`, `test_age_missing_blocks_exit_1`, `test_age_keygen_missing_blocks`, `test_no_alias`, `test_lima_config_resolves`, `test_host_key_unknown`, `test_host_key_changed`, `test_auth_refused`, `test_unreachable_timeout`, `test_account_unavailable_nologin`, `test_remote_python_missing`, `test_helper_list_invalid_json`, `test_helper_list_wrong_schema`, `test_helper_version_mismatch_warns`, `test_helper_without_version_action_warns`, `test_low_disk_warns`, `test_no_workspaces_registered_warns`, `test_dependent_checks_skipped_after_connect_failure`, `test_json_schema_stable_keys`, `test_output_never_contains_secret_markers` (seeded `PRIVATE KEY`/access-key strings in shim stderr), `test_ssh_invoked_with_batchmode_strict_timeout`, `test_help_needs_no_ssh`.
- [ ] Setup tests (in the same file or `test_setup_host.py`): `test_dry_run_writes_nothing`, `test_requires_confirmation`, `test_fingerprint_mismatch_refuses`, `test_existing_alias_refuses`, `test_writes_block_and_separate_known_hosts_0600`, `test_backup_created_and_other_lines_untouched`, `test_preflight_passes_alias_after_setup`.
- [ ] Docs updated: `docs/relay-setup.md`, `README.md` index, `docs/ONBOARDING_CHECKLIST.md` C07 (and C05/C09/C10 only with honest reasons).
- [ ] Commits on `feat/managed-beta-firecracker`, one per topic (e.g. preflight core+tests; helper version action; setup-host+tests; wiring/packaging; docs/checklist; optional C10). Each ends with `Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>`. Nothing pushed. This file is not committed.
- [ ] The Report section below is filled in.

## 6. Verification

Agent alone (required): every DoD item above, plus `./relay preflight --help`, `./relay setup-host --help`, and `./relay preflight --vm does-not-exist --json` run with `HOME` set to a temp directory, showing `no_alias` and exit 1.

### Live verification (owner, later; NOT required for completion)

```bash
relay preflight --vm relay-beta-1                 # expect exit 0 (or 2 with only warnings) on the running guest
relay preflight --vm relay-beta-1 --json | python3 -m json.tool
relay setup-host --vm relay-beta-2 --host <guest>.ts.net --port 2222 --user relay \
  --identity ~/.ssh/relay_beta_ed25519 --fingerprint SHA256:<from operator>   # dry run, then confirm
relay preflight --vm relay-beta-2 && relay workspaces --vm relay-beta-2 --json
```

Negative check: with the guest's `relay` shell set back to `nologin`, preflight reports `account_unavailable`.

## 7. Guardrails and stop conditions

- Do not weaken, skip, or delete existing tests or assertions to get green. If an existing test fails before your change, record it in the Report with the command and output and continue only if it is unrelated.
- Report failures as they are. Do not mark checklist items `[x]` without live evidence.
- Stop and report instead of guessing when:
  - any change to the transfer protocol, manifest schema, or helper output of existing actions seems required;
  - the helper version contract needs a product decision;
  - `ssh_command()` must change behaviour for existing commands;
  - C10 is not cleanly separable;
  - a test needs network, `sudo`, or the real `~/.ssh`;
  - the suites fail for reasons you cannot attribute.
- Never print, log, or commit key material, fingerprints of the owner's real hosts, access keys, or `.env` contents.

## Report

**Commits** (branch `feat/managed-beta-firecracker`, nothing pushed):
- `765a761` helper `version` action (`HELPER_VERSION` in export_workspace.py, tested equal to package.json)
- `ab749e0` `relay preflight` (relay_lib/preflight.py)
- `37133e5` `relay setup-host` (relay_lib/setup_host.py)
- `67684d8` tests (relay_lib/test_preflight.py: 33 tests, all listed DoD tests plus helper-version and dispatcher tests)
- `687b241` dispatcher, package.json files, check-cli-package smoke lines
- Docs (relay-setup.md section, README index row, checklist C07, E2E friction row 10): staged, NOT yet committed (see open questions).

**Tests:** relay_lib full suite 128 tests, OK after the last fix (one failure in my own dispatcher test, caused by a no-op `python3` shim, fixed; test_preflight re-run 33/33 OK; full suite re-run not repeated after that one-line test change). `npm test` 153/153 pass. `scripts/check-cli-package.sh` printed `CLI package smoke test passed`.
Manual: `--help` for both commands works; `HOME=<tmp> ./relay preflight --vm does-not-exist --json` gives `no_alias`, exit 1.

**Checklist:** C07 note updated, stays `[~]` (live guest run pending). C05, C09, C10 unchanged.

**C10 decision:** out of scope. `.env` and git-ignored files are included by the export policy/preview (`export_workspace.py` ~L137, preview limitations), so a consent flag would change what the helper exports and the manifest contents, not just the CLI prompt. Needs a product decision.

**Open questions / notes:**
- Helper version contract: exact string equality with the CLI version, mismatch is a warning. Confirm this is the intended contract.
- Real `ssh -G` reads the passwd-home `~/.ssh/config`, not `$HOME`, so the manual temp-HOME check still consults the real ssh config (read-only, via ssh itself; Host `does-not-exist` has no block).
- Git identity is not configured in this checkout; earlier commits were made with the author from history. The docs commit was blocked by a privacy hook, so it needs the owner.
- Live verification (section 6) and the nologin negative check are for the owner.
