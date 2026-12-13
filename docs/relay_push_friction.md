# Relay push friction (2026-12-13)

Goal: push the local Dubbazi tree (including `.env*` and the git-ignored Hera Pheri assets) to the Relay VM workspace
`Dubbazi` (id `0582d1d921d63471`, `/home/relay/Dubbazi`) with `relay push`. Status: **pushed successfully** (VM HEAD `66b1ab6`, transfer `cea32be6a4334eab9bc32292a8377da0`). All blockers below were resolved; see Resolution.

## What happened, in order

1. **Default VM name has no SSH block.** `relay preflight` and `relay workspaces` fail with `ssh.connect: The guest did not answer`
   because the default `--vm relay-v0` has no `Host` block. The working alias is `relay-do-v0`.
   Fix: pass `--vm relay-do-v0` on every command (or add a `relay-v0` alias to `~/.ssh/config`).
2. **`relay push ... --dry-run` fails with `UNPAIRED: exactly one matching import receipt is required.`**
   `~/Documents/Dubbazi` was never imported from the VM workspace, so there is no receipt in `~/.relay-v0/imports/`.
   `relay push` only works from a path that was created by `relay pull --workspace ... --into`.
   Fix: import the VM workspace into a paired copy (`~/.local/share/relay/relay-repo/Dubbazi`), bring our commits and files in, push from there.
   The VM checkout is old (`a8910ec` on `main`, an ancestor of our branch) and has 16 uncommitted modified files, so the import must happen before any push.
3. **`relay pull ... --into` fails with `secrets_consent_required`** (`.env`, `.env.example`, `.env.local`, `.env.worker`, `.env.worker.local`).
   Non-interactive runs need `--include-secrets`. The owner approved moving env files between the machine and the VM.
4. **`relay pull ... --include-secrets` fails with `writer_unverified: Could not fence the workspace. Check filesystem support, permissions, and descriptor limits.`** (BLOCKER)
   Root cause: the export writer fence (`relay_lib/export_workspace.py`, `WriterFence._pin`) opens one fd and takes a read lease on **every**
   file in the workspace, including `node_modules` (about 24,000 files, 776 MB). The VM user's soft `nofile` limit is 1024 (hard 1,048,576),
   so `os.open` hits EMFILE, which the helper reports as the generic `writer_unverified`. The message names descriptor limits, but not
   which limit or what to raise. Filesystem (ext4) and inotify limits are fine.
   Fix: raise the soft limit for the SSH-launched helper, for example `ulimit -n 131072` as the first line of the VM user's `~/.bashrc`
   (before the non-interactive early return), then retry the import. Not applied: the change was blocked by the permission classifier
   and needs the owner to approve it, or to do it on the VM.

5. **Push needs explicit commit approval.** The dry-run reports `COMMIT_APPROVAL_REQUIRED` (blocker, `transfer_supported: false`). Pass `--commit <full HEAD>`
   (re-run the dry-run with it to get the plan id), then apply with `--expect PLAN_ID`.
6. **Real push fails with `unsupported_git_state: Git could not read the workspace safely.`** (no detail). Tracing git calls on the VM showed
   `git hash-object -w --stdin` failing with `short read while indexing`: the staged-blob bug fixed by `hash_staged_blob` (issue #39). The VM's
   installed helper `relay-handoff` points at the old release `a9f30aba...` (no fix); the newer release `640eeab0...` is already on the VM (it runs the PWA).
   Resolved without changing the installed helper: a temporary wrapper on the VM that sources `~/.relay-v0/bin/relay-handoff.env` and runs
   `/opt/relay/releases/640eeab0.../relay_lib/export_workspace.py`, selected with `RELAY_REMOTE_HELPER=/tmp/relay-trace/helper.sh`, then
   `relay push ... --resume`. The wrapper was deleted afterwards. The real fix is to repoint `~/.relay-v0/bin/relay-handoff` at the current release.
   The resumed push took about 15 minutes with no progress output, so it looks hung.

## Resolution (what was actually done)

- VM `~/.bashrc` got `ulimit -n 131072` as its first line (backup: `~/.bashrc.pre-relay-ulimit.bak`), with the owner's approval.
- Import of the VM workspace into `~/.local/share/relay/relay-repo/Dubbazi` (paired copy). The VM's old uncommitted work (earlier versions of files now in our history)
  and its old `.env*` files were backed up first to `~/.local/share/relay/vm-dubbazi-backup-2026-12-13/` (`uncommitted.diff`, `untracked.tar`, env files).
- In the paired copy: `git fetch` of `feat/word-timing-and-music`, fast-forward, then copied `.env*`, `assets/scenes/hera-pheri-48s/`,
  `docs/ui-audit/hera-pheri-solo/` and `AGENTS.md`.
- `relay push --workspace 0582d1d921d63471 --project <paired copy> --commit 66b1ab6... --expect <plan> --include-secrets --vm relay-do-v0`, resumed with the newer helper.
- Recovery artifact on the VM: `vm-cea32be6a4334eab9bc32292a8377da0` (rollback available until acknowledged).
- The VM's `dubbaazi-web` and `dubbaazi-renderer` containers were not restarted and run the old build until the owner rebuilds them.
- The paired copy `~/.local/share/relay/relay-repo/Dubbazi` is now the push source; future pushes go from there, not from `~/Documents/Dubbazi`.

## Suggested improvements to Relay

- Make the fence skip built-in excluded directories (`node_modules`, `.venv`, `.cache`, ...), or at least report EMFILE and the file count
  instead of the generic `writer_unverified`.
- Let `relay preflight` check the VM's `ulimit -n` against the workspace file count.
- `relay push` on an unpaired path could suggest the exact `relay pull --into` pairing command.
- The VM helper is older than the CLI (`remote.helper_version` warning); update it on the guest.

## Original to-do list (done, kept for reference)

1. Raise the VM user's `nofile` soft limit (see step 4), then re-run:
   `relay pull --workspace 0582d1d921d63471 --into ~/.local/share/relay/relay-repo --name Dubbazi --include-secrets --vm relay-do-v0 --json`
2. In the paired copy `~/.local/share/relay/relay-repo/Dubbazi`: fetch the pushed branch `feat/word-timing-and-music` from GitHub,
   fast-forward to it, and copy the local `.env*` files and `assets/scenes/hera-pheri-48s/` (and `docs/ui-audit/hera-pheri-solo/`) into it.
   Keep the VM's 16 uncommitted modified files in mind: look at them in the paired copy before overwriting.
3. `relay push --workspace 0582d1d921d63471 --project ~/.local/share/relay/relay-repo/Dubbazi --dry-run --vm relay-do-v0 --json`,
   review the plan, then the same command without `--dry-run` and with `--expect PLAN_ID --include-secrets`.
