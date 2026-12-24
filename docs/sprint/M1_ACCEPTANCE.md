# M1.2 acceptance: handoff matrix on a disposable SSH peer

Environment label: **disposable SSH peer (local container)**. This is not a live guest. Nothing here touched the
production VM (`relay-do-v0`), the operator's `~/.ssh/config` or `~/.bashrc`, or any system SSH or network setting.
All data is synthetic: random bytes, generated dependencies, and dummy env values (`dummy-synthetic-value-NNNN`).

## Result of the 2026-12-23 run

Packed source: `e44d440` plus the uncommitted M1.2 fixes listed below (`git_dirty: true` in the release manifest),
tarball sha256 `02216f0b...c5250`. Baseline: `d917532`. Peer image `localhost/relay-acceptance-peer:1-3168ee6125a5`.
Evidence: `.relay-sprint-artifacts/run-20261223/M1.2/` (`summary.json` plus one directory per case).
Pre-fix evidence for X5 and X6 (packed `755add6`) is kept in `_pre-fix-HEAD-755add6/`.

**20 PASS, 3 FAIL, 0 BLOCKED** (253 checks). None of the failures is a transfer-integrity failure.

| Case | Result | What it proves, or why it failed |
| --- | --- | --- |
| S0-setup | PASS | Packed tarball holds exactly the `files` list; packed helper installed as a managed release; alias via real `setup-host` with the pinned fingerprint. |
| R1-missing-alias (incident 1) | PASS | No `--vm` and no default: typed `vm_not_configured` before any SSH, listing the configured alias and the exact `relay vm use ALIAS` command; `vm use` of an alias without a Host block refuses with candidates; two aliases and no default give `vm_ambiguous`; `vm use --check` saves after one real connection. |
| R3-secrets-consent (incident 3) | PASS | Non-interactive pull lists exactly the protected files and stops with `secrets_consent_required`; `--include-secrets` then succeeds and transfers them. |
| F1-git-first-pull (incident 4a) | PASS | First import with the peer at soft `nofile` 1024 (the helper raises its own soft limit): HEAD, branch, history, index, staged and unstaged raw diffs and `--text` patch hashes, untracked list, every file's bytes/size/mode equal; 24,000 `node_modules` files and `.relayignore` paths not transferred; nothing omitted. |
| F2-git-roundtrip | PASS | Repeat pull, push, pull back. Full Git and file-state equality after every step, receipts written, desktop and peer checkpoint IDs agree, generation 0 -> 1 -> 2 -> 3, nothing pending. |
| F3-plain-roundtrip | PASS | Same for a plain workspace through `batch push`, including modes 755/600 and each side's preserved `.relayignore` exceptions. |
| R4-fd-limits (incident 4b) | PASS | Hard 1024: typed `writer_unverified` / `fd_limit` with counts (24,105 files, 24,622 descriptors needed) and the heaviest directories, before any lease; peer unchanged. |
| R2-unpaired-push (incident 2) | **FAIL** | Typed `UNPAIRED` with the exact pairing dry run, and nothing forged. But that printed command fails with `invalid_destination` on a desktop where `~/.local/share/relay/relay-repo` does not exist. After `mkdir -p` it is a clean dry run. Routed (guidance). |
| R5-commit-approval (incident 5) | PASS | `COMMIT_APPROVAL_REQUIRED` with a plan-bound `next_command`; that command commits; changing HEAD after the dry run gives `STALE_PREVIEW` naming the changed HEAD and file set. |
| R6-stale-helper (incident 6) | PASS | The protocol-less `d917532` helper (same `helper_version`) is refused before capture for pull and push, with the repair command; upgrade, pull, rollback, refused again, restore; history recorded. |
| X1-interrupt-resume | PASS | ssh under rsync SIGKILLed mid-transfer: typed failure with transfer ID and resume command, nothing published; resume succeeds with full equality; repeated resume is idempotent and moves no data. |
| X2-abort | PASS | `--abort-import` after an interruption: ABORTED, nothing published, idempotent, resume refused, re-import works. (The staging directory is reported and kept for inspection.) |
| X3-push-interrupt | PASS | Push cut during upload: peer workspace unchanged; resume completes; repeated resume idempotent. |
| X4-writer-conflict | PASS | A peer process writes during capture: `writer_conflict`, nothing partial on either side. |
| X5-disk-full | PASS (after fix) | Peer HOME on a 24 MiB tmpfs: now `capture_failed` with `reason: disk_full`, `details.errno: ENOSPC` and a "nothing to resume, retry" next step; space returned; no partial state. |
| X6-host-key | PASS (after fix) | Rotated peer host key: `workspaces`, pull and push are refused naming `host_key_changed` and the out-of-band verification; the pin is untouched; works again after restore. |
| X7-wrong-workspace | PASS | Unknown ID (`workspace_not_found`), malformed ID, push of a paired folder to another workspace, and `--update` into a folder paired with another workspace are all refused; pairing unchanged, nothing created. |
| D1-sqlite-policy | PASS | See the SQLite section below. |
| P1-progress | PASS | 160 MiB from a peer throttled to 0.3 CPU: `RELAY_PROGRESS` phases fence, scan, capture, verify, stage in order; heartbeats during long steps; schema keys only; stdout stays one JSON object. |
| B1-benchmarks | PASS | Table below. |
| O1-optin-suites | **FAIL** | `test_vm_git_handoff` and `test_vm_plain_push`, unmodified, fail on their first remote call. Their ssh wrapper prefixes `env HOME=... ROOTS=...` to the remote command, but since `f4281b7` (2026-11-27) that command is a shell compound (`if test -x ...; then ...; fi`) and `env` cannot run `if`. Test-side defect; routed. |
| O2-optin-suites-patched | **FAIL** (1 of 2) | Scratch copies with plumbing fixes only (`env VARS /bin/sh -c CMD`, `--include-secrets`, the `RELAY_DROP_ACK` match, which never matched a command ending in `; fi`). `test_vm_git_handoff`: **passes** (two round trips, commit, merge, dropped-ack recovery). `test_vm_plain_push`: fails on a stale assertion that reads `<recovery>/file` as plaintext, but VM recovery copies are now `.age` artifacts. Routed. |
| X8-no-stale-state | PASS | After everything: every peer lock free, no helper processes or capture temps, no desktop pending state or held locks, no stray ssh, and the unrelated sentinel processes on both sides are still alive. |

### Benchmarks (B1 and the cases that record timings)

Same peer, same `bench-app` workspace (Git, 24,000 excluded `node_modules` files, 48 MiB incompressible file), same
desktop. **rx/tx** are the bytes the peer received and sent: the sum of OpenSSH's own `Transferred: sent N, received M
bytes` over every ssh connection the command opened (helper calls and rsync), so they include SSH framing and encryption.
"n/a" means a killed connection that never reported, so the figure is not given rather than estimated.
Loopback link: these are not WAN timings.

| Step | CLI | Exit | Wall (s) | Files fenced | Captured files / bytes | Peer rx | Peer tx | ssh conns |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| First pull | current | 0 | 25.17 | 24,213 | 115 / 50,767,252 | 665,304 | 152,596,044 | 11 |
| First pull | baseline, soft 1024 | 1 (`writer_unverified`, generic) | 2.83 | - | - | 141,832 | 65,736 | 3 |
| First pull | baseline, soft 65536 | 0 | 28.54 | - | - | 453,996 | 152,582,832 | 9 |
| Repeat pull, nothing changed | current | 0 | 3.62 | - | - | 236,808 | 71,888 | 4 |
| Repeat pull, nothing changed | baseline, soft 65536 | 0 | 2.31 | - | - | 94,496 | 61,608 | 2 |
| Repeat pull, 1 file changed | current | 0 | 32.63 | 24,213 | 1 / 13 | 779,312 | 302,820 | 11 |
| Repeat pull, 1 file changed | baseline, soft 65536 | 0 | 25.00 | - | - | 565,144 | 289,240 | 9 |
| Push, 13 paths incl. 1 MiB binary (F2) | current | 0 | 120.36 | 48,431 | - | 2,617,324 | 116,992 | 7 |
| Plain first pull, cut at 1.5 MB/s (X1) | current | 1 (resumable) | 12.64 | 24,104 | 101 / 33,678,369 | n/a | n/a | 9 |
| Resume after the cut (X1) | current | 0 | 5.63 | - | - | 415,676 | 29,281,816 | 7 |
| Repeated resume (X1) | current | 0 | 0.30 | - | - | 0 | 0 | 0 |
| Plain push resume after a cut (X3) | current | 0 | 101.90 | 48,209 | - | 20,710,660 | 58,728 | 4 |

What the numbers do and do not show:

- **Incident 4 is fixed.** At soft 1024 the baseline cannot pull this workspace at all (generic `writer_unverified`); the
  current CLI pulls it at the same limit.
- **No network saving is claimed.** First-pull payload is the same within 0.01% (152.60 MB vs 152.58 MB sent by the peer);
  the peer receives about 211 KB more from the current CLI (helper handshake and preflight calls) over 2 more connections.
- **The current CLI is slower on small updates on this tree.** Nothing changed: +1.3 s (handshake). One file changed:
  +7.6 s (+30%). The current update path enters the 24k-file writer fence several times (the progress stream shows four
  fence phases per incremental pull), each with a descriptor-budget preflight. The budget preflight was made about 3.7x
  faster during this run (2.6 s to 0.7 s per call on the peer; the same incremental pull went from 37.8 s to 32.6 s), and
  the remaining gap is mostly the repeated fencing.
- **Push publication cost.** Push publication on the peer copies the whole workspace tree, so a push of a few paths takes
  about 100 to 120 s on this 24k-file tree.
- **Resume reuses what already arrived.** The resume after the cut sent 29.3 MB, less than the 33.7 MB capture, and a
  repeated resume moved 0 bytes.

### Product bugs found and fixed in this run (with regression tests)

1. **Disk full on the VM was reported as a generic capture failure with a resume hint that cannot work.**
   `relay_lib/export_workspace.py` now maps `OSError` to a typed `capture_failed` with reason `disk_full`
   (ENOSPC/EDQUOT) or `os_error`, plus `details.errno`. `relay_lib/progress.py` and `relay_lib/import_workspace.py` now
   say "nothing to resume, retry with ..." when the VM failed before the desktop recorded the transfer.
   Tests: `relay_lib/test_helper_errors.py` (`HelperOsErrorTests`, `ResumeWordingTests`). Evidence: X5 and `_pre-fix-HEAD-755add6/X5-disk-full`.
2. **A changed SSH host key surfaced as "Could not obtain a response over SSH" with ssh's diagnostics thrown away.**
   `relay_lib/import_workspace.py` now keeps non-progress stderr from helper calls. When ssh exits 255 it classifies
   that stderr with `preflight.classify_connect` and returns `ssh_unavailable (host_key_changed): ... Next step: do not
   delete the known_hosts line; verify the new fingerprint out of band`. This applies to `ensure_helper` and to every helper call.
   Tests: `relay_lib/test_helper_errors.py` (`SshFailureTests`). Evidence: X6 and `_pre-fix-HEAD-755add6/X6-host-key`.
3. **`pull --update` / `--resume-update` / `--inspect-update` with a stale helper dropped the typed fields.** The JSON had
   only `update_failed` and a message, with no `reason` and no `details.repair`. These replies now carry `reason` and
   `details` like every other path. The top-level `error` is unchanged. Test: `relay_lib/test_helper_errors.py` (`UpdateFailureFieldsTests`).
4. **The fence budget preflight was slow on large trees.** It called `Path.relative_to` per file (2.6 s for 24k files).
   It now slices strings, which is about 3.7x faster with identical output. Test: `relay_lib/test_writer_fence.py`
   (`test_budget_buckets_without_per_file_path_arithmetic`).

Each new test fails against the unfixed code and passes with the fix. The full unit suite passes (246 tests, 2 skipped).

### Defects routed, not fixed here (outside this task's file scope)

- **Pairing guidance (`relay_lib/guidance.py`; affects incident 2).** The printed safe next step
  `relay pull ... --into ~/.local/share/relay/relay-repo ... --dry-run` fails with `invalid_destination` when that parent
  directory does not exist, which is the normal state on a fresh desktop. Either create the parent with mode 700, or
  include `mkdir -p` in the guidance.
- **Opt-in suites `relay_lib/test_vm_git_handoff.py` and `relay_lib/test_vm_plain_push.py`.** They are broken since
  `f4281b7`: the `env ... <compound>` wrapper, the missing `--include-secrets`, a `RELAY_DROP_ACK` match that never fires,
  and, in plain push, the plaintext-recovery assertion that predates encrypted `.age` recovery artifacts. The exact
  plumbing patch is in `scripts/acceptance/m1_matrix.py` (`patch_optin_suites`).
- **Re-importing into the same destination after deleting the local copy.** This gives `checkpoint_mismatch`, reported as
  `import_failed` with a resume suggestion that cannot succeed. The peer keeps its endpoint checkpoint. A clear "this
  VM workspace is already paired with that destination; use --update or pair a new destination" would help.
- **`~/.relay-v0/imports/*.pending.lock` files are never removed** after the import completes. This is harmless but accumulates.
- **`docs/reference/VM_WORKSPACE_DATA_POLICY.md` says other branches are not copied but does not mention tags.** Tags are
  not copied either. F1 asserts that destination refs are exactly `{branch: HEAD}`.
- **Performance:** the update path fences the full tree several times per incremental pull (see the benchmarks).

### Limitations of this evidence

- This is a container on loopback, not a live guest or WAN. The image is Debian 13 / age 1.2.1, not Ubuntu 24.04 / age
  1.1.1. The peer's hard `nofile` ceiling is 524,288, not 1,048,576. Per-session limits come from a ForceCommand wrapper
  (`ulimit` then `bash -c "$SSH_ORIGINAL_COMMAND"`), not from PAM `limits.conf`.
- Disk full was simulated on the VM side only, not on the desktop side.
- The baseline runs its embedded helper (it predates managed releases) in a separate peer HOME. Its byte counts include
  that helper upload over ssh.
- The opt-in suites always run the worktree `./relay`, not the packed tarball (the other 21 cases use the packed CLI).
- The packed artifact is `e44d440` plus the uncommitted fixes above. The run must be repeated on the commit that lands them.

## How to run it

```bash
# Optional: a checkout of the ref to pack and of the baseline (the harness defaults to <scratch>/wt-head and wt-base).
git worktree add --detach "$SCRATCH/wt-head" HEAD
git worktree add --detach "$SCRATCH/wt-base" d917532
python3 scripts/acceptance/m1_matrix.py --scratch "$SCRATCH" [--cases ID,...] [--keep-peer] [--skip-setup]
python3 scripts/acceptance/m1_matrix.py --list          # case IDs and titles
python3 scripts/acceptance/peer.py down --scratch "$SCRATCH"   # remove the peer container (by its name only)
```

It requires rootless podman, npm (offline pack and install), OpenSSH, rsync, age/age-keygen, git, python3 and node
(Node is used only to create the controller session store with `pwa/lib/session-store.mjs`).
Evidence goes to `.relay-sprint-artifacts/run-YYYYMMDD/M1.2/<case-id>/`, which is gitignored. Each case writes `timeline.jsonl`, `commands.log` (every
command with its exit code, wall time, stdout and stderr), `test-results.json` (every check with pass/fail and detail),
and `before.json`/`after.json` or `compare-*.json` inventories where they apply. The run summary is `summary.json`.

### What the harness builds

- **The packed CLI.** The harness stages the `package.json` `files` list, generates `release-manifest.json` with
  `helper_release.py manifest`, then runs `npm pack --offline --ignore-scripts` and checks that the tarball holds exactly
  the `files` list. It installs the tarball with `npm install --global --prefix` into the scratch directory, the same way
  `scripts/check-cli-package.sh` does. Every desktop command runs that installed `relay`.
- **The packed helper on the peer.** The installed package directory is copied to the peer as
  `/opt/relay/releases/<sha>` (owned by root, not group- or world-writable). `relay setup-host --upgrade-helper`
  installs it as `~/.relay-v0/bin/relay-handoff`, so the peer is a **managed** VM. Its controller session store
  (`~/.relay-v0/controller/sessions/`, `user_version` 3) is created by the packed ref's own
  `pwa/lib/session-store.mjs`. An installed helper refuses to work without that store (`source_busy: Managed
  controller storage is unavailable`). The first run hit that refusal, which is correct behaviour.
- **The stale helper.** Baseline `d917532`'s `deploy/relay-handoff`, `export_workspace.py` and `artifacts.py` are staged
  as `/opt/relay/releases/<d917532>`. That helper reports the same `helper_version` and no protocol, like the one in the
  incident.
- **The peer** (`scripts/acceptance/peer.py`). This is a rootless podman container built from `python:3.12-slim` (Debian 13,
  Python 3.12, git 2.47, age 1.2.1, OpenSSH 10.0). It runs one unprivileged `relay` account and publishes its port on
  loopback only. It starts with `--ulimit nofile=1024:524288`, so the session soft limit is 1,024, as in the incident.
  It also has a 24 MiB tmpfs at `/srv/small`. A ForceCommand wrapper applies per-session knobs (lower `nofile`, another
  `HOME`) from a root-owned file, logs the effective limits, and runs the original command with `bash -c`, as sshd does.
- **The desktop side.** `HOME` is a scratch directory. The alias is created by the real `relay setup-host` flow
  (`ssh-keyscan` plus the operator fingerprint). An `ssh` shim on `PATH` adds `-F $HOME/.ssh/config`, because OpenSSH
  reads `~/.ssh/config` from the passwd home, not `$HOME`. `SSH_AUTH_SOCK` is not passed, and only the scratch key is used.

Why a container rather than a user-mode sshd: the container has its own uid, HOME, `/tmp` and process table, so the helper cannot
touch desktop state. Cleanup is by container name. The `nofile` limits, the tmpfs for disk-full, host-key rotation and
out-of-band writers (`podman exec`) all come without changing the desktop. File leases and inotify work on its overlayfs
and tmpfs. This was checked before the run: `F_SETLEASE` succeeded on both.

### Fixtures

The fixtures are built on the peer by `scripts/acceptance/fixtures.py` (`BUILD`).

- **Git workspace (`acme-app`).** It has 3 commits, a second branch and a tag, and 24,000 files under `node_modules/`. It
  has a 48 MiB incompressible `data/model.bin` and 60 git-ignored nested assets (`assets/generated/...`), which are not
  Relay-excluded and so must transfer. The working state covers every case: a staged binary blob, a modified tracked
  file, the same path staged and then edited again, untracked files, a staged deletion and an unstaged deletion, a staged
  rename, an unstaged mode change, and `.env`, `.env.local`, `.env.example` and `config/credentials.json` (marked
  `protect`). `.relayignore` excludes `local-only.db` and `cache-local/`.
- **Plain workspace (`plain-site`).** It has the same dependency count and assets, a 32 MiB file, and files with modes
  755 and 600.

Inventories (`fixtures.INVENTORY`) list every regular file with its size, permission bits and sha256, classified
independently of `relay_lib`. Built-in excluded directories are aggregated. `fixtures.compare` fails on any of these:

- a missing source file (silent omission);
- a byte, size or mode mismatch;
- an excluded file that leaked;
- a protected file that leaked;
- an unexpected extra file.

Each side's own `.relayignore`-excluded files are allowed to differ; these are the preserved exceptions. Git state is
compared through version-stable forms:

- `HEAD`, branch and history (`%H %T %P`);
- `ls-files -s`;
- raw `diff-index --cached` and raw `diff` records;
- `--text` patches and the untracked list.

`--binary` patches are not compared, because they embed zlib output that differs between git 2.47 and 2.56.

## SQLite and other live databases: what the code does

This is measured in case D1 and read from `relay_lib/export_workspace.py`.

- Relay has **no database-specific handling**. `app.sqlite`, `app.sqlite-wal` and `app.sqlite-shm` are ordinary files.
  Each is inventoried by sha256, copied raw, re-hashed after the copy, and checked again in the verify pass. Relay does
  not use the SQLite backup API, does not checkpoint the WAL, and does not run `integrity_check`.
- What makes the copy consistent is the **writer fence**, not the hash:
  - If a process already holds the database open for writing (a typical app keeps a connection open even when idle),
    `F_SETLEASE` fails with `EAGAIN`. Capture then refuses with `source_busy` before copying anything. D1 shows this.
  - If a process opens a fenced file for writing during capture, the lease breaks and capture aborts with
    `writer_conflict`. X4 shows this with an ordinary file.
- If no writer is present, the database, its `-wal` and its `-shm` are captured at one quiescent point. D1 transferred a
  WAL-mode database whose committed frames were never checkpointed, because the writer was killed. All three files
  arrived byte-identical. Opening the copy replayed the WAL: `PRAGMA integrity_check` returned `ok` and all 500
  committed rows were present. That check is the harness's, not Relay's.
- **Hash equality is not database consistency.** It only proves that the bytes equal the source's bytes at capture time.
  Relay cannot see a database whose application keeps state outside these files, or that is half-way through a
  multi-file write by an app that does not hold the file open (for example, a writer that reopens the file per write
  between fence checks).
- Relay also gives no protection to databases outside the workspace, such as Docker volumes. The documented policy
  stands: "Running databases are not automatically backed up and may be inconsistent" (`docs/spec.md`). To keep a live
  database out of transfers, use `exclude` in `.relayignore` on both sides; `local-only.db` in this matrix does that.
