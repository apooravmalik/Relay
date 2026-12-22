# Writer fence, helper handshake and progress

This note covers how the VM helper (`relay_lib/export_workspace.py`) fences a workspace, how the CLI refuses a stale helper,
how the installed helper is upgraded and rolled back, and what transfer progress looks like.
It records the fixes for blockers 4 and 6 of the 2026-12-13 push-friction incident (`docs/relay_push_friction.md` on
branch `docs/relay-push-friction-report`).

## Writer fence and the descriptor budget

`WriterFence` keeps one read lease (one open descriptor) on every distinct regular-file inode, and one inotify watch on every
directory, under each fenced root. Leases detect writers and inotify detects namespace changes. The traversal
(`fence_entries`) is the only one used, both for fencing and for counting.

Before taking any lease, the fence counts what it will pin (`fence_budget`):

- `files`: distinct regular-file inodes. Each one needs a descriptor, and hard links share one.
- `directories`: each one needs an inotify watch.
- `required_descriptors` = `files` + descriptors already open + `FENCE_FD_HEADROOM` (512). The headroom covers Git and age
  pipes, SQLite, locks, temporary files and directory listings while the fence is held.

Then `ensure_fence_budget` does one of three things:

| Situation | Action |
| --- | --- |
| `required <= soft` | Nothing to do. |
| `soft < required <= hard` | The helper raises its **own** soft `RLIMIT_NOFILE` to `min(hard, required)`. This is an ordinary unprivileged, process-scoped call. It does not touch shell startup files or the hard limit, and it ends with the helper process. |
| `required > hard`, or `directories > fs.inotify.max_user_watches` | Fails at once with a typed error, before any lease is taken. |

In the incident the soft limit was 1,024, the hard limit 1,048,576 and there were about 24,000 files. That case now just works.
The `~/.bashrc` `ulimit -n 131072` workaround is no longer needed and can be removed from the VM.

The helper threads (the progress heartbeat) start with every signal blocked. Lease breaks arrive as `SIGIO`, which the main
thread blocks and collects with `sigtimedwait`. If another thread had `SIGIO` unblocked, the kernel would deliver it there,
and the default action kills the process. `test_writer_fence.ExcludedPathFencingTests` covers this case.

### Error contract

The top-level `error` code stays `writer_unverified` (or `source_busy` for an open writer). Older CLIs already list that code,
so they still classify the error and show its now-specific `message`. New fields are additive JSON keys that older CLIs
ignore:

```json
{"error": "writer_unverified", "reason": "fd_limit", "message": "Cannot fence the workspace: it has 24,013 files ... Next step: ...",
 "details": {"files": 24013, "directories": 3100, "soft_limit": 1024, "hard_limit": 1024, "open_descriptors": 5,
             "headroom": 512, "required_descriptors": 24530, "max_user_watches": 125592, "max_user_instances": 128,
             "heaviest": [{"path": "node_modules", "files": 24000}]}}
```

| `reason` | Cause |
| --- | --- |
| `fd_limit` | Hard `nofile` limit below the budget (fail-fast), or `EMFILE` while pinning (the tree grew). |
| `system_fd_limit` | `ENFILE`: the system-wide file table is full. |
| `inotify_watch_limit` | Not enough `max_user_watches` (fail-fast), or `ENOSPC` from `inotify_add_watch`. |
| `inotify_instance_limit` | `EMFILE` from `inotify_init1` while descriptors are still free. |
| `lease_not_owner` | `EACCES`/`EPERM` from `F_SETLEASE`: a file belongs to another user (only the owner may lease it). |
| `permission_denied` | `EACCES`/`EPERM` while listing, watching or opening. |
| `lease_unsupported` | `EINVAL`/`ENOTSUP`/`ENOSYS` from `F_SETLEASE`, or `fs.leases-enable=0`. |
| `filesystem_unsupported` | inotify not supported. |
| `changed` | A path vanished or changed type while fencing. |
| `unknown` | Anything else, with its errno name. |

`details` holds counts, limits and top-level directory names only. It never holds file contents, environment values or keys.

### Pruning excluded directories: not done (verdict)

We looked at skipping `node_modules`, `.venv`, `.cache` and the other built-in excluded directories during fencing, and rejected it:

1. **Git object store.** `.git` is in the same built-in excluded set (`excluded_directory`), but capture reads blobs, refs,
   the index and builds bundles from it, and Git publication rewrites it. Pruning by that rule would unfence exactly what
   the Git paths depend on.
2. **Retained ignored files at publication.** Push publication copies the **whole** tree, including excluded files and
   `.git`, fingerprints it, and swaps directories (`_publish_tree`). Suppose a write to `node_modules/x` lands after the
   fingerprint and before the exchange. It goes to the old tree, which becomes the recovery copy, so the live workspace
   silently loses it. Only the lease on that file detects it. `test_writer_in_excluded_directory_breaks_the_fence` keeps
   this property.
3. **Namespace and rename.** Renames across the boundary (`src/` to `node_modules/` and back) are visible on the watched
   side. But creating or deleting inside an unwatched excluded directory is not, and point 2 makes that a lost update.
4. **Excluded-directory transitions.** Renaming `node_modules` to `node_modules2` (no longer excluded), or editing
   `.relayignore`, changes which content is in scope during the window. A fence that covers everything does not need to
   reason about the policy at the moment of each event.

Capture-only fences could in principle prune built-in excluded directories other than `.git`. Hard links and
cross-boundary renames remain detectable. But the gain is small, because publication still needs about twice the full
tree, and the process-scoped soft-limit raise already removes the incident's failure. So fencing stays conservative.
A future change that prunes must keep the tests above green.

### Read-only resource preflight

The helper action `resources` runs the same traversal through `fence_budget` (capped at 2,000,000 entries or 60 s, then
`truncated`). It takes no leases, locks or writes. It returns the capture budget and `publication_required_descriptors`
(2 × files + open + headroom). It is shown in three places:

- `relay preflight --workspace ID` adds the checks `workspace.fence_descriptors`, `workspace.fence_watches` and
  `workspace.publication_descriptors`.
- `relay pull --workspace ID --into DIR --dry-run --json` gains `resources`, plus the blocker `writer_fence_limits` when the
  hard limit or the watch limit is too low.
- The push dry run can show the same thing by calling `import_workspace.resource_report(ssh, host, workspace)`.

## Helper handshake (blocker 6, issue #39)

The incident's stale helper reported the same `helper_version` as the CLI, so version strings cannot detect staleness.
The handshake instead uses a **protocol number**:

- `export_workspace.HELPER_PROTOCOL = 2`. Bump it whenever the CLI must refuse older helpers. Helpers from before this
  change report no protocol, which is treated as stale.
- `helper_release.MIN_HELPER_PROTOCOL = 2` is the CLI's minimum. `CLI_PROTOCOL` is compared with the helper's
  `min_cli_protocol` (gives `cli_upgrade_required`).

The `version` action now returns `schema_version`, `helper_version`, `helper_protocol`, `min_cli_protocol`,
`capabilities`, `state_schema`, `embedded`, `files_sha256` for `export_workspace.py`, `artifacts.py` and
`deploy/relay-handoff`, `release` (`root`, `git_sha`, `version`, `manifest_sha256`, `integrity` =
`verified|mismatch|unverified|embedded`), and `entrypoint`. The first two keys are unchanged for older CLIs.

`import_workspace.remote()` (every transfer command goes through it) calls `ensure_helper` once per helper and process,
before any other action except `version` and the read-only `list`. It refuses with `helper_upgrade_required` in three
cases: no or low protocol (`reason: stale_helper`), files that differ from the release manifest
(`reason: release_integrity`), or a helper that needs a newer CLI (`cli_upgrade_required`). When it refuses, it runs this
CLI's copy of `helper_release.py status` on the VM to find a release that would work. The error names the exact repair:

```text
helper_upgrade_required: The VM helper is older than this CLI (helper protocol none, version 0.1.0-alpha.0; this CLI needs
protocol 2 or newer). It was refused before any capture, staging or publication.
Repair: relay setup-host --vm relay-do-v0 --upgrade-helper /opt/relay/releases/<sha> --yes
```

### Release manifest

The manifest is written at pack time. `npm pack` runs it as `prepack`, `scripts/check-cli-package.sh` writes it in its
staging copy, and a VM release is staged with
`python3 relay_lib/helper_release.py manifest --root RELEASE --source CHECKOUT --out RELEASE/release-manifest.json`:

```json
{"schema_version": 1, "name": "@apooravmalik/relay-cli", "version": "0.1.0-alpha.0", "git_sha": "<40 hex>", "git_dirty": false,
 "helper_protocol": 2, "helper_version": "0.1.0-alpha.0", "state_schema": {"sessions_db": 3, "publication_journal": 2, ...},
 "files": {"deploy/relay-handoff": "<sha256>", "relay_lib/export_workspace.py": "<sha256>", ...}}
```

The helper checks every listed digest when asked for `version`. The package check asserts that the packed helper reports
`integrity: verified` with the checkout's commit, and passes `selftest`.

## Upgrading and rolling back the VM helper

```text
relay setup-host [--vm ALIAS] --helper-status [--releases DIR] [--json]
relay setup-host [--vm ALIAS] --upgrade-helper RELEASE_DIR [--yes] [--json]
relay setup-host [--vm ALIAS] --rollback-helper [--yes] [--json]
```

These run this CLI's `helper_release.py` on the VM over SSH, so a stale helper cannot interfere. Like the rest of
`setup-host`, the default is a dry run that changes nothing until you type "yes" at the prompt, or pass `--yes` when not on
a terminal. The link is `~/.relay-v0/bin/relay-handoff`, or the path in `RELAY_REMOTE_HELPER`.

An upgrade goes through these steps:

1. The release must be absolute and contain `deploy/relay-handoff` (executable) and `relay_lib/export_workspace.py`.
2. The release's directories and helper files must not be world-writable or owned by another non-root user.
3. `RELEASE/deploy/relay-handoff _ version` must report protocol ≥ minimum and integrity `verified`. A release without a
   manifest is accepted as `unverified`, with a warning.
4. `_ selftest` must pass. It runs the issue #39 staged-blob regression through that release's code.
5. The new release must not write an older `state_schema` than the current helper (`state_schema_downgrade`).
6. **Drain guard.** The upgrade takes every existing export lock (`~/.relay-v0/exports/*.lock`) and controller handoff
   lock, including `workspace-hierarchy.lock`, with non-blocking `flock`. If a transfer or turn holds one, the upgrade
   refuses with `transfers_active`. While the upgrade holds them, no capture, push or turn can start.
7. The previous target is written to `relay-handoff.previous`, then the link is switched. Each step is
   `symlink(tmp)` + `rename(tmp, link)`, followed by an `fsync` of the directory.
8. The switched link must answer `version` from the new release root. If it does not, the old link is restored. Each
   change is appended to `relay-handoff.history` (JSON lines).

A rollback swaps the link and `.previous` under the same drain guard. Rolling back to a pre-handshake helper is allowed as
an escape hatch, with a warning that this CLI will refuse transfers until the helper is upgraded again. Pending
(interrupted) transfers do not block an upgrade, because a newer helper resumes older journals. Running transfers do block it.

## Progress

The helper prints progress lines **on stderr** only when the client passes `--progress` after the action. Older helpers
ignore extra arguments.

```text
RELAY_PROGRESS {"v":1,"event":"phase|progress|heartbeat","phase":"scan|fence|capture|stage|transfer|verify|publish|checkpoint",
                "done":N,"total":N,"bytes":N,"total_bytes":N,"elapsed":S,"transfer_id":"<32 hex>"}
```

- Counts are emitted at most once per second. A heartbeat repeats the current state when nothing was printed for 5 s,
  for example during `git bundle`, age encryption or a large copy.
- stdout is unchanged. `test_progress.test_stdout_is_byte_identical_with_progress` checks this byte for byte.
- No paths, file contents, secrets or URLs are printed. The client also re-validates every record against a fixed schema
  (known phases, non-negative numbers, 32-hex transfer ID) before showing it, so a helper cannot inject text or terminal
  escapes.

The client mode comes from `RELAY_PROGRESS`:

- `auto` (default): a live line on a TTY. On a pipe, one line per phase change and at most one every 10 s.
- `json`: validated records are passed through to stderr unrendered. This is the structured channel. `relay pull` also
  accepts `--progress-json` for it.
- `off`: no progress output.

Errors carry `transfer_id` (when one exists), `resume` (the exact command) and `next` (a one-line summary such as
`Transfer <id> stopped during transfer. Resume with: relay pull --resume <id> --vm <alias>`). When no transfer ID exists
yet, `next` says to retry with the same command instead.
