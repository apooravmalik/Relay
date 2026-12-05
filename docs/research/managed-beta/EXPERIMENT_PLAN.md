# Disposable managed-beta experiment plan

The implementation lab will use `lab/managed-beta-infrastructure` in a separate
worktree when a runnable experiment is approved. This planning update uses
the current checkout and preserves existing edits. Keep fixtures, manifests
and sanitized receipts separate from the maintainer's running service.

1. **Approve one candidate.** Record the pinned runtime and image, installer
   and network commands, disk and memory headroom, rollback order, and host
   impact before installing privileged software. Stop on an unsafe change in
   memory, disk or CPU pressure. Changes to live networking, the Droplet or
   the maintainer's workspace require their own approval.
2. **Boot one Ubuntu 24.04 guest.** Start with 1–2 GiB RAM, explicit bounded
   resources and an independent local disk. Generate machine ID, SSH host
   keys and private network identity. Verify cold boot, warm restart, idle
   memory and disk, and per-guest network paths with synthetic data.
3. **Install the actual Relay stack.** Exercise fresh SQLite/registry init,
   Codex app-server, systemd restart and cgroup delegation, phone reconnect
   and replay, idempotent retry, Stop, cleanup, uncertainty recovery and
   task-owned previews. Use fixture Codex in automated checks and an
   authorized account owner for actual authentication.
4. **Verify handoffs.** Pair the matching desktop and helper. Use a disposable
   Git workspace containing a commit, distinct staged and unstaged changes
   to one file, untracked, renamed and deleted files, an included ignored
   configuration fixture and excluded dependencies. Test first import,
   repeat Git and plain pushes and pulls, conflict refusal and reviewed
   merge, interruption and acknowledgment, hashes, encrypted recovery and
   atomic publication. Validate native database backups separately.
5. **Check isolation and capacity.** Use two disposable guests only when the
   host budget permits. Run authorized, bounded checks against synthetic
   resources for cross-guest and host denials and recovery under resource
   pressure. Measure one heavy job at a time on the current host.
6. **Revoke and clean up.** Revoke private access and SSH pairing, stop the
   guest, preserve approved synthetic recovery evidence, remove lab
   volumes and routes, and confirm the original service remains healthy.

Record exact tool versions, Relay revision, commands and status as PASS, FAIL,
BLOCKED or NOT RUN. Include expected and actual results, caveats, cleanup and
the next action. [Results ledger](EXPERIMENT_RESULTS.md) · [Release gates](BETA_RELEASE_GATES.md)
