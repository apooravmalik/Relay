# Relay V1.4 deployment and recovery

The implementation requires Linux cgroup v2 and a delegated task subtree. There is no production process-group fallback. Browser disconnection never requests cancellation. Task-owned servers run while the turn is active and are killed as part of verified finalization before terminal status and handoff unlock.

## Prerequisites and candidate installation

The runtime tested here is Node 22.18.0 (`node:sqlite`, currently experimental), Python 3.12.3 and Codex 0.162.1. Install compatible Node/Python/Codex, `flock`, `ss`, Git, rsync and the existing transfer prerequisites. Use a local filesystem with working SQLite WAL/fsync semantics. Back up controller state with SQLite's backup API or while the controller is fully drained; copying only a live main database omits WAL data.

Keep the existing owner login and private Tailscale Serve configuration. The application binds to loopback and trusts the proxy's owner header within the single-owner VM boundary. Do not expose the loopback controller directly through a public proxy that accepts arbitrary identity headers. Keep `RELAY_ALLOW_LOCAL_DEV` disabled in deployment.

1. Deploy the candidate checkout as one artifact, including `pwa`, `relay_lib/session_scope_exec.py`, and `deploy/relay-handoff`. Retain the previous artifact and record the revision/hash. Update the paired desktop CLI before handoffs. The controller migrates session storage to schema 3 for atomic publication. Older controllers and installed helpers cannot operate against the new schema.
2. Use a dedicated candidate systemd unit/workspace/state directory first. Adapt the example drop-in's cgroup path to the candidate unit name. Set the same `RELAY_CONTROLLER_STATE_DIR` in the controller and SSH transfer environment. Default is `/home/relay/.relay-v0/controller`; session state is private and excluded from workspace transfers.
   Set a separate `RELAY_WORKSPACE_REGISTRY_FILE`, `RELAY_WORKSPACE_ROOTS`,
   `RELAY_PROJECT_ROOTS`, and `RELAY_PREFERENCES_FILE` for the candidate too.
   Otherwise it also lists the live service's registered workspaces while its
   separate guards cannot coordinate with the live service. Verify the candidate
   lists only disposable workspaces. Configure the matching registry, roots and
   controller state in the SSH helper environment before testing handoffs.
   Install the guarded helper on the VM as an executable symlink to the checkout's `deploy/relay-handoff`. Use `~/.relay-v0/bin/relay-handoff` for the default controller or a separate path for the candidate. For a candidate, put `relay-handoff.env` beside the symlink with the VM-owned settings below, matching the PWA. The service account must be able to read the checkout and access the same SQLite store and workspaces.

   ```bash
   RELAY_CONTROLLER_STATE_DIR=/home/relay/.relay-v14-test/controller
   RELAY_WORKSPACE_REGISTRY_FILE=/home/relay/.relay-v14-test/controller/workspaces.json
   RELAY_WORKSPACE_ROOTS=/home/relay/.relay-v14-test/workspaces
   ```

   On the desktop, set `RELAY_REMOTE_HELPER` to the candidate helper's absolute VM path. The new CLI will not combine it with client-supplied controller, registry, or workspace roots. For the default helper path the CLI discovers the installation automatically. The embedded helper remains for standalone transfers without a controller database. Limit managed workspaces to compatible Relay workflows and do not grant a second controller or legacy transfer job write access to them. A same-user shell or external editor can still write files directly.
3. An administrator must install [relay-pwa-v14.conf](../../deploy/relay-pwa-v14.conf) under the appropriate unit's drop-in directory and reload systemd. The current live controller has `NoNewPrivileges=true`; `sudo` from that service cannot install delegation. Keep that protection rather than turning it off for privilege escalation. Apply this prerequisite through an administrative connection.
4. Drain existing tasks and transfers before restarting/deploying. The existing live implementation conversation is inside `relay-pwa.service`; restarting it interrupts that conversation. Use a separate administrative session and the tested candidate deployment procedure.
5. Run `node deploy/check-v14-prerequisites.mjs` inside the candidate service's execution context. A shell elsewhere on the VM can have different cgroup permissions and does not validate the service. Then run the opt-in cgroup test: `RELAY_TEST_DELEGATED_CGROUP=1 node --test pwa/test/session-scope-vm.test.mjs`. That test creates only its own scope and loopback fixture server, including a detached descendant; do not set the flag on an undelegated or production task scope.
6. Run `npm test`, the Python suite, the real SSH handoff suites and the [physical phone runbook](RELAY_V1_4_SESSION_E2E_TEST_PLAN.md). Verify `ss -ltnH 'sport = :4388'` shows only loopback and obtain a local authorized health response before checking the private Tailnet URL. Health without owner identity should return `401`.

New tasks return `503` when delegation is unavailable. This is a deployment blocker, not a reason to bypass ownership checks. The database and initialization markers deliberately fail closed if damaged or missing after initialization.

## Deploying the recovery-reason and startup-fence change

This change touches the controller and `relay_lib/session_scope_exec.py` (launcher arguments gained `CGROUP_ROOT`, so deploy both as one artifact). There is **no schema change**: scope records gain optional `id`/`phase` fields that older records lack, and older records are handled. Do not roll back while a session is active or uncertain.

1. **Do not restart the controller hosting your own conversation.** Use an administrative session.
2. **Read-only baseline** on the live host, before changing anything: `sudo -u relay node deploy/relay-v14-diagnose.mjs --unit relay-pwa.service --json > baseline.json`. Keep it with the incident notes; it names the actual cause for each stuck session.
3. **Disposable validation on the target host** (not the live unit): create a candidate unit with its own `RELAY_CONTROLLER_STATE_DIR`, workspace registry and `Delegate=yes`, then inside it run `node deploy/check-v14-prerequisites.mjs`, `RELAY_TEST_DELEGATED_CGROUP=1 node --test pwa/test/session-scope-vm.test.mjs pwa/test/session-recovery-cgroup.test.mjs` and `RELAY_TEST_DELEGATED_CGROUP=1 python3 -m unittest relay_lib.test_session_scope_exec`. They touch nothing outside a throwaway child cgroup of the unit they run in. On a hybrid cgroup host, set `RELAY_CGROUP_ROOT` to the unified mount (e.g. `/sys/fs/cgroup/unified`).
4. `npm test` and the Python suite (`python3 -m unittest $(ls relay_lib/test_*.py | sed 's#/#.#; s#\.py$##')`).
5. **Drain** tasks and transfers, then deploy the artifact and restart the unit from the administrative session. On start the controller reconciles stuck sessions itself: expect `recovery.result` log lines, sessions with `empty-scope-fenced`/`cgroup-removed`/`host-boot-changed` becoming `INTERRUPTED` with edits and history intact, and the rest remaining `UNCERTAIN` with a code.
6. For any session still `UNCERTAIN`: follow its reason code (table above). Never delete `workspace_guards`, lock files, markers or rows.
7. Confirm with a new task and one handoff; record results separately from the injected-fixture tests (see Verification limitations).

## Recovery guarantees and procedure

Session state and monotonically ordered events are stored transactionally in SQLite with WAL and `synchronous=FULL`; publish occurs after commit. Uncommitted events can be lost in a crash. Replay covers retained committed events, with client deduplication by ID. The application does not promise host power-loss durability beyond the filesystem/SQLite guarantees or automatic continuation of a crashed turn.

After restart, pending sessions block execution and transfers immediately, then the controller runs one time-boxed, non-killing reconciliation pass per session (5 s each, a few short re-checks of a populated scope). It resolves a session only on positive evidence:

| Evidence | Proof |
| --- | --- |
| Host boot ID differs from the one recorded at reservation | `host-boot-changed`: every prior-boot process is gone |
| No scope was ever recorded | `never-launched`: the scope record is committed before any launcher is spawned |
| The recorded cgroup directory no longer exists *and* the cgroup2 mount is visible | `cgroup-removed`: a cgroup can only be removed when empty, and a removed path cannot be joined |
| The recorded cgroup (same path, inode, session id) is empty *and* the child had initialized (`armed`) or a turn ID was recorded | `verified-cgroup-membership` |
| The recorded cgroup is empty but the child never initialized | the scope is first **closed** with `rmdir`: `empty-scope-fenced` |

**Startup fence.** An empty scope alone cannot prove a stop, because a launcher that has not joined yet could still join later. Earlier versions therefore refused to ever trust an empty scope unless Codex had acknowledged `initialize`; because that acknowledgement is the only thing that set the fence, a crash, a wrapper failure or a service restart before it left the session `UNCERTAIN` until a host reboot, and **Terminate** was unreachable for it. The fence is now the kernel's own atomicity: `rmdir` of a cgroup succeeds only if it is empty, and once it is gone the launcher can no longer join it (`ENOENT`/`ENODEV` in `relay_lib/session_scope_exec.py`, which joins through a directory fd after checking the inode). A launcher that joins first makes `rmdir` fail with `EBUSY`; the scope is then reported populated and **Terminate** can kill it. Identity (path, inode, session ID, boot ID) is re-verified immediately before any `cgroup.kill` or `rmdir`, so a cgroup that is not the one Relay created is never touched.

Launch order, each step durable before the next: reserve guard row, create cgroup, commit scope record (`phase: prepared`), commit `phase: launching`, spawn wrapper, wrapper joins and execs, Codex acknowledges `initialize` (`armed`, `phase: initialized`). A crash at any point is recoverable from the record plus the cgroup itself.

Anything else stays `UNCERTAIN` with a stable reason code (also shown in the PWA with a next step, logged as `recovery.result`, and returned by `GET .../recovery`):

| Code | Meaning | Action |
| --- | --- | --- |
| `SCOPE_POPULATED` | Processes (count shown) still run in the task's scope | **Terminate owned task and recover** |
| `SCOPE_KILL_TIMEOUT` | Kill was sent but processes did not exit within 2.5 s (e.g. uninterruptible I/O) | Wait, then Recheck/Terminate again |
| `SCOPE_EMPTY_UNFENCED` | Empty, launcher not excluded yet (read-only inspection never closes it) | **Recheck** closes the scope |
| `SCOPE_FENCE_BUSY` | Empty but has sub-cgroups, cannot be removed | Administrator |
| `SCOPE_IDENTITY_CHANGED` | Path exists with a different inode / not a plain directory (reused identity). Relay does not signal or remove it | Administrator |
| `SCOPE_BASE_MISMATCH` | Scope belongs to a different service cgroup than the running controller | Start the controller from the original unit, Recheck |
| `SCOPE_RECORD_INVALID` | Scope record is incomplete or its name does not match the session | Administrator |
| `SCOPE_PERMISSION_DENIED` | `operation` = `inspect`, `kill` or `remove`: delegation missing or reset | Re-apply `relay-pwa-v14.conf`, Recheck |
| `SCOPE_MOUNT_UNAVAILABLE` | A missing path could not be trusted because cgroup2 is not visible | Check `ProtectControlGroups=no`, Recheck |
| `SCOPE_IO_ERROR`, `RECOVERY_CHECK_FAILED`, `RECONCILE_TIMEOUT` | Unexpected or slow check | Recheck; if repeated, administrator with the log |
| `PREVIEW_CLEANUP_PENDING` | Task is stopped but a published preview still exists | Recheck closes it |
| `LOCK_LOST`, `STOP_DEADLINE`, `FINALIZATION_FAILED`, `CHILD_EXIT_UNCONFIRMED` | A live task became uncertain | Recheck/Terminate |

Log lines (`journalctl -u relay-pwa`) are single-line JSON with an allowlisted, shape-checked set of fields (`event`, `sessionId`, `code`, `proof`, `action`, `stopped`, `fenced`, `populated`, `errno`, `phase`, `bootMatch`, `elapsedMs`, `scope`). Prompts, owners, thread IDs, paths and raw error text are never logged.

**Establish the cause before acting** (read-only, safe while the controller runs; run as the service user so permission findings match the controller):

```bash
sudo -u relay node /opt/relay/deploy/relay-v14-diagnose.mjs --unit relay-pwa.service        # human summary
sudo -u relay node /opt/relay/deploy/relay-v14-diagnose.mjs --unit relay-pwa.service --json  # evidence: boot match, scope phase, recorded vs actual inode, populated, member PIDs, parent owner/mode
```

It exits `2` while any session is blocked. It opens SQLite read-only (`immutable` when no WAL exists), never selects prompts or events, and never signals, creates or removes anything. Use `--base` instead of `--unit` for a non-standard cgroup. Running it outside the service's cgroup reports `SCOPE_BASE_MISMATCH` for every scope; pass `--unit`.

1. Open the uncertain session in the PWA, or inspect `GET /api/workspaces/:wid/sessions/:sid/recovery` through the authorized controller.
2. Use **Recheck execution** to resolve only when current evidence proves stopped (it also closes an empty scope). Use **Terminate owned task and recover** to kill a positively identified owned scope, including its descendants, and recheck membership. The PWA shows which actions can help for the current reason code. Generation checks reject stale recovery actions. Recovery records actor, time and evidence in the private database.
3. If the reason code says an administrator is needed (`SCOPE_IDENTITY_CHANGED`, `SCOPE_RECORD_INVALID`, `SCOPE_FENCE_BUSY`, `SCOPE_PERMISSION_DENIED`, `SCOPE_MOUNT_UNAVAILABLE`), keep the guard intact. From an administrator connection inspect the recorded scope and pending transfer journals. Do not delete `workspace_guards`, lock files, initialization markers or session rows to force a handoff.
4. If reliable stop evidence is otherwise unavailable, a controlled host reboot provides a new boot ID. After restarting the compatible controller, verify interrupted task status, preserved edits and transfer journal recovery before another writer/handoff. A reboot is an administrator recovery action; Relay never initiates it automatically.
5. Restore damaged storage from a verified SQLite-aware backup before enabling work. Preserve the damaged copy for inspection. An unknown schema or missing initialized store must not be replaced with an empty database. Do not downgrade to an older controller/helper that ignores persisted guards while any session is active or uncertain.

For a pending handoff, use the original CLI resume command and the same VM helper configuration. The reservation stays active between SSH calls and if a process dies; there is no timeout that clears it. For a first import, `relay pull --abort-import TRANSFER_ID` releases an interrupted import before local publication has begun. A repeat pull may use `--abort-update` if its original destination and checkpoint still verify. If resume cannot verify the journal, keep the reservation and the retained files for inspection. Before upgrading or restoring a older controller backup, reconcile existing transfer journals and drain tasks. Do not roll back the database past a transfer that has changed either workspace.

Retention defaults: terminal event logs seven days; session/idempotency metadata and audit records thirty days. Active/uncertain evidence is retained. Event budgeting includes row overhead, with 64 MiB per session and 1 GiB across sessions; reserved control space permits safe stopping near the limit. Slow subscribers disconnect and replay later. SQLite page reclamation/checkpointing runs during cleanup. These limits bound retained event data; they are not a guarantee about every byte of filesystem overhead or arbitrary external process output.

Start retries reuse the original key, payload and creation timestamp. Matching retained keys return the same session. Changed payloads conflict. After metadata expiry, an original timestamp older than 24 hours is rejected with `410`; it cannot silently start another execution. Expired event replay returns `410` and directs the user to saved Codex conversation history, which Relay's retention does not delete.

## Verification limitations

Actual delegated-cgroup/real-Codex, paired-SSH and physical-phone acceptance must be recorded on the deployment used. Injected process-group fixtures exercise HTTP, child-server lifetime and persistence, but do not establish production cgroup containment. Keep these outcomes separate in the progress report.

The recovery tests were exercised on a disposable cgroup v2 hierarchy (real `cgroup.kill`, `cgroup.events`, `rmdir`, a real `SIGKILL` of a controller process, and a real kernel `EACCES` as an unprivileged user) but running as root on a hybrid-cgroup sandbox, not under systemd `Delegate=yes` with `NoNewPrivileges`. The opt-in suites above must still be run inside the candidate unit before the production deployment; record that result separately.
