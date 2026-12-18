# Managed first push

Status: implementation and local acceptance checks passed.
Real desktop → VM → phone acceptance is **pending**. This is a premature ship,
with no production deployment or claim of real-environment acceptance.

An existing desktop folder can be reviewed, transferred into a new VM workspace,
registered for the phone, and paired for later managed push/pull. The desktop and
installed helper keep durable operation records. Success requires matching
initial checkpoints and an acknowledgment from both endpoints.

## Compatibility and configuration

Use CLI **0.1.0-alpha.1**, installed helper **0.1.0-alpha.1**, first-push protocol
**1**, and the matching controller checkout with session-store schema **3**.
Older preview-only helpers are rejected. Update the controller and installed
helper together before trying this on a disposable environment. Existing
checkpoints and ordinary handoff formats are unchanged.

Both source capture and VM verification currently require **Linux**, a local
filesystem supporting inode read leases and inotify, and sufficient file
descriptors/watches. Native macOS and Windows capture are not supported by this
writer-fence implementation; they fail closed. Use canonical, non-symlink
project paths outside the desktop's `.relay-v0` private state directory, and do
not select an ancestor containing that state directory. Stop editors, builds,
databases and other independent writers
throughout the operation. Read leases and namespace monitoring detect concurrent
activity; an initial preview itself is an observed inventory, not a snapshot.

The desktop needs Bash, Python 3, Git, OpenSSH, rsync, age and age-keygen. Use
native X25519 `age1…` recipients. The VM needs the same Python/Git/age tools,
rsync, and the initialized matching Relay controller. The existing controller
requires Node `>=22.18.0 <23`.

The trusted SSH alias must log in as the same single-owner service user whose
HOME and controller the helper uses. Keep SSH host-key verification enabled.
Provisioning, accounts, tenant isolation and SSH trust setup are prerequisites.
`relay preflight --vm relay-vm --json` checks the ordinary prerequisites.

The installed helper entry point is `deploy/relay-handoff` from the matching
checkout. Its `relay-handoff.env` lives beside the installed entry point or
symlink. For example, on the **disposable VM**, configure:

```sh
# $CHECKOUT is the absolute matching Relay checkout on this disposable VM.
mkdir -p "$HOME/.relay-v0/bin" "$HOME/Projects"
ln -s "$CHECKOUT/deploy/relay-handoff" "$HOME/.relay-v0/bin/relay-handoff"
```

Create `$HOME/.relay-v0/bin/relay-handoff.env`, using absolute canonical paths
and the **actual controller settings**, for example:

```sh
RELAY_CONTROLLER_STATE_DIR=/home/relay/.relay-v0/controller
RELAY_WORKSPACE_REGISTRY_FILE=/home/relay/.relay-v0/controller/workspaces.json
RELAY_WORKSPACE_ROOTS=/home/relay/.relay-v0/workspaces
RELAY_PROJECT_ROOTS=/home/relay/Projects
```

The PWA must use these same controller, registry, workspace and project roots.
Start the configured controller first so its session store is initialized.
The controller and session runner also need filesystem access to the selected
project roots. Configure the disposable service's sandbox write paths according
to the deployment guide; setting `RELAY_PROJECT_ROOTS` alone does not expand a
systemd `ReadWritePaths` policy.
Project roots must exist and must not contain Relay's private state directory
or controller. Configure the paths in the VM-owned helper environment; managed
first push refuses an embedded desktop-supplied helper. The default helper
location above is discovered automatically. A non-default installed path can
be selected on the desktop with `RELAY_REMOTE_HELPER=/absolute/vm/helper/path`.
Do not combine that override with `RELAY_REMOTE_CONTROLLER_STATE_DIR`,
`RELAY_REMOTE_WORKSPACE_REGISTRY_FILE` or `RELAY_REMOTE_WORKSPACE_ROOTS`.

## Review and apply

Run on the desktop, replacing paths, alias, root ID and workspace name:

```sh
# Discover configured VM project roots while inspecting the source.
relay first-push --project /absolute/copied-project --vm relay-vm --dry-run

# Review a complete source/destination plan; copy its plan_id.
relay first-push --project /absolute/copied-project --vm relay-vm \
  --root-id ROOT_ID --name hand-test-project --dry-run --json

# Approval of this ID approves every listed included file, including warnings.
relay first-push --project /absolute/copied-project --vm relay-vm \
  --root-id ROOT_ID --name hand-test-project --apply --expect PLAN_ID --json
```

`first-push-preview` remains a read-only alias for the dry run. Invoking
`first-push` without `--apply` also performs only a review. Source-only previews
remain available without a VM. Neither preview reserves anything or authorizes
a transfer. An apply requires the exact reviewed ID. Source contents, modes,
Git HEAD/branch/index, inclusion policy, source directory identity, VM identity,
helper version, configured paths and project-root identity are bound to the
plan. Changes require another review. Existing destination files, directories
and links are never replaced, including collisions after an initial check.

The preview lists every included file and its byte size, file count, total
included bytes, excluded paths, sensitive-name warnings and project type.
`excluded_files` also lists excluded names and regular-file sizes without reading
their contents. That advisory inventory stops at 20,000 entries and reports
truncation; Git internals are summarized separately, and unavailable paths or
directories have no file size. Excluded contents are outside the approved
capture, so changing their bytes alone does not invalidate the plan.
Git-ignored files are included unless Relay excludes them. Default excluded
directories include `.git` as ordinary file content, `node_modules`, `.venv`,
`venv`, `__pycache__` and `.cache`. Supported Git metadata is captured separately.
Root `.relayignore` rules add explicit exclusions and protected-file warnings.
Excluded data stays on the source and is not captured as ordinary content.
Filename warnings are incomplete and are not a secret scanner. No source
contents or decryption keys are printed in command results.

A successful result contains `status: SUCCESS`, `operation_id`, `workspace_id`,
`checkpoint_id`, VM alias and both paths. The workspace is registered through
the same locked atomic writer as the PWA. Refresh the phone workspace list and
open the new name. Registration alone is not success: the command waits for
initial pairing and agreement. During the first push, a durable controller guard
blocks Relay sessions and overlapping handoffs under the selected project root.
The current implementation conservatively serializes first pushes **per project
root**; pause existing Relay sessions anywhere beneath that root. Distinct roots
can be used independently. A single desktop serializes its first-push commands.
Independent folder creation can still cause a collision, which publication
refuses without replacement.

The phone's existing Git handoff badge describes legacy Git refs. Use the CLI
receipt and checkpoints to confirm the managed first-push pairing.

## Recovery and data preservation

Errors after preparation include the operation ID and exact inspect/resume
commands. Recovery uses the saved source, destination, alias and approval; do not
supply new project or destination options:

```sh
relay first-push --inspect OPERATION_ID --json
relay first-push --resume OPERATION_ID --json
relay first-push --abort OPERATION_ID --json
```

An optional `--vm` must match the saved alias. Keep the alias pointing to the
same VM. Do not move the project or replace the VM project root during recovery.
Inspect reports both local and remote phases, even if the initial remote begin
never arrived. A lost response is reconciled from the remote record. Retrying a
completed operation returns its original receipt, without repeating publication
or registration. Repeated aborts are idempotent.

Phases cover local preparation, reservation, receiving, verification,
publication, registration, pairing and acknowledgment. The VM journals
`publishing` before its no-replace rename and records the reconstruction's inode;
if interrupted after rename, resume verifies that exact destination before
continuing. A corrupt registry is preserved until repaired. Publication,
registration and checkpoint writes can all be retried after interrupted replies.

Abort is supported before publication starts and releases only that operation's
controller reservation. It preserves source data, other operations, and any
existing destination. Private VM staging is retained for inspection; it can
contain a reconstruction if verification finished. After publication may have
started, abort refuses and directs you to resume; it never deletes a published
workspace or un-registers it. A failed competing begin can be aborted while the
original reservation remains active.

Later desktop push, pull and merge commands remain blocked until the first-push
receipt is durably completed. If the remote acknowledgment arrived but its
response or the local receipt write was interrupted, resume reconciles that
completion and releases the desktop pairing for subsequent handoffs.

If included desktop state or published VM state changed, recovery stops and
preserves those edits. Save those changes separately before restoring the
reviewed state and resuming, or abort and review again when publication has not
started. Do not manually delete journals, private staging, pairings or controller
guards to force progress. Restore the saved SSH target and controller routing
before recovery if those changed: a missing record on a different configuration
cannot prove that the original reservation was released. With the same
controller record, pre-publication abort can release its own reservation even
after destination settings change.

Desktop journals are in `$HOME/.relay-v0/first-push/`; desktop pairings are in
`$HOME/.relay-v0/pairings/`. VM records are in
`$RELAY_CONTROLLER_STATE_DIR/first-push/`, with durable reservations in its
session SQLite store. VM staging is a private `.relay-first-push-OPERATION_ID`
directory under the selected root. Source captures are age-encrypted for both
the desktop and VM identities, uploaded with resumable rsync, and checked by
archive size/hash, decrypted manifest, payload hashes and reconstructed state.
Decrypted extraction is private and bounded; links and special archive members
are refused. Keep both sides' original age identities for recovery. Pending
source captures are pinned in the existing artifact store; completed captures
follow its normal retention policy. The VM upload, operation records and
aborted staging currently require operator-managed retention after recovery;
there is no first-push staging garbage collector in this release.

## Supported limits

- At most **1 GiB of included working files**, **20,000 inventory entries**, and
  **32 MiB of source metadata**. The encrypted upload must be at most **2 GiB**;
  Git/payload expansion is limited to **8 GiB**. Disk admission also reserves
  room for reconstruction and a 32 MiB free-space floor. These are first-push
  limits, in addition to existing artifact quota/free-space policy. By default
  the artifact store allows 8 GiB and keeps ready artifacts for 14 days under
  its existing retention rules. A large history can hit a limit even when the
  working files fit. Capacity failures preserve the operation for recovery.
- Plain directories and ordinary Git repositories with their own `.git`
  directory; committed, detached-HEAD and unborn repositories use the existing
  supported handoff formats. The current branch/HEAD reachable history, exact
  supported index, working files, executable modes, staged/unstaged changes,
  untracked files and included ignored files transfer. Other branches, tags,
  remotes, hooks, reflogs and local Git configuration are not copied.
- Symlinks/special files, nested repositories, linked worktrees, alternates,
  shallow/partial/sparse repositories, split/special indexes, unresolved merges,
  attributes/filters/LFS and submodules are outside supported handoff states.
  Existing capture, Git-history and path-collision checks fail closed.
  The writer fence traverses excluded directories too; their size, open writers,
  permissions and watch/descriptor requirements can prevent a fenced capture
  even though their contents will not be transferred.
- Excluded tracked paths anywhere in reachable history cannot be filtered out of
  a Git bundle; such projects are rejected. This is not a history-rewriting or
  secret-redaction tool. Paths colliding by case or Unicode normalization are
  refused by payload verification.
- No provisioning or production deployment. The actual desktop OS, filesystem,
  trusted SSH transport, deployment and phone opening remain manual acceptance
  requirements.

## Subsequent handoffs

Use the `workspace_id` from the successful receipt:

```sh
# Review a Git handoff; for a plain folder add --file path/to/existing-file
# when applying a single modified file, or use the existing batch-push flow.
relay push --workspace WORKSPACE_ID --project /absolute/copied-project \
  --vm relay-vm --dry-run --json
relay push --workspace WORKSPACE_ID --project /absolute/copied-project \
  --vm relay-vm --include-secrets --json

relay pull --workspace WORKSPACE_ID --into /absolute/copied-project \
  --vm relay-vm --update --dry-run --json
relay pull --workspace WORKSPACE_ID --into /absolute/copied-project \
  --vm relay-vm --update --include-secrets --json
```

Review sensitive-file policy before using `--include-secrets`. Later handoffs
retain their existing consent gates, conflict rules and recovery commands. A
first push does not authorize overwriting changes made independently afterward.

## Local verification

`relay_lib/test_managed_first_push.py` runs the real Bash CLI, Python entry
points and installed helper with separate disposable desktop/VM homes, a real
Node-created controller store, and simulated SSH/rsync. It covers plain folders
and dirty Git state, exclusions and ignored secrets, exact hashes/modes/index/
HEAD, PWA registry discovery, subsequent push/pull and conflict preservation,
stale/tampered plans, changed identities/configuration, collisions, concurrent
controller/operation activity, encrypted transfer corruption/failure, capacity
and write failures, registry corruption, and lost replies before/after recovery
boundaries. Targeted helper fault injection covers a crash between rename and
its journal update. No real disk is filled for failure injection.

Run regression tests without inheriting a live controller's `RELAY_*`
configuration; those variables route the helpers to that controller. For example,
from the checkout:

```sh
python3 - <<'PY'
import os, subprocess
clean = {k:v for k,v in os.environ.items() if not k.startswith(('RELAY_', 'TAILSCALE_'))}
subprocess.run(['python3', '-m', 'unittest', 'discover', '-s', 'relay_lib', '-p', 'test_*.py'], env=clean, check=True)
subprocess.run(['npm', 'test'], env=clean, check=True)
PY
```

Local verification is evidence for the implementation only. It does not count
as the real-environment checks below.

Local results for the `0.1.0-alpha.1` working tree on Linux:

- Python regression discovery: **186 tests run, 184 passed, 2 skipped**. The
  skipped tests require an explicit `RELAY_DISPOSABLE_TEST_VM` real-SSH target.
  This includes **28 managed-first-push acceptance tests**.
- Node regression suite: **155 tests, 154 passed, 1 skipped**. The skipped test
  requires delegated cgroup support.
- Packed npm artifact installed offline into a disposable prefix: installed
  symlink preview passed; installed CLI plain and dirty-Git first push, later
  push/pull, conflict preservation and PWA registry discovery passed.
- Matching package/helper/protocol version, Python compilation, Bash syntax and
  Git whitespace/diff checks passed. No production deployment was performed.

Reviewed local implementation goals:

- [x] Source inventory, exclusions, sizes and sensitive-name review.
- [x] Installed-helper version/configuration and identity-bound plan approval.
- [x] Durable desktop/VM journals, controller reservations and encrypted capture.
- [x] Resumable upload, bounded authenticated extraction and file/Git verification.
- [x] Atomic publication without replacement and coordinated registration.
- [x] Matching checkpoints, bilateral acknowledgment and later handoff gating.
- [x] Inspect/resume/abort, idempotent retries and interruption/failure acceptance.
- [x] Complete local CLI/helper and regression checks, release commands and limits.
- [ ] Real desktop → VM → phone acceptance and deployment acceptance.

## Real-environment hand test — pending

Use a disposable VM and a copied project. Record CLI/helper/controller revision,
desktop OS, VM filesystem, project types, operation IDs, checkpoint IDs and
pass/fail evidence. Do not record secrets or source contents.

- [ ] Confirm matching versions, configured roots, initialized controller,
  supported desktop filesystem, age identities and trusted SSH host keys.
- [ ] Review a plain folder and Git project with staged, unstaged, untracked,
  ignored and explicitly excluded files. Include dummy `.env` and key names;
  confirm included paths, sizes, warnings and exclusions before applying the ID.
- [ ] Apply the first push over real SSH. Compare included hashes and executable
  modes, Git HEAD, branch, index and worktree. Confirm both checkpoints agree.
- [ ] Refresh the phone workspace list, open the registered workspace and make
  a change through the phone. Confirm controller sessions work after completion.
- [ ] Edit on both sides and repeat push/pull handoffs. Test a conflict; verify
  neither side loses changes and checkpoint generations advance together.
- [ ] Try an existing destination, unsupported link/Git state, changed source
  after review, insufficient capacity, and concurrent controller activity.
  Verify actionable refusals and preservation of existing data.
- [ ] Interrupt before/after transfer, publication, registration, pairing and
  acknowledgment. Inspect/resume after helper/controller restart; repeat requests.
  Abort a pre-publication operation; confirm post-publication abort refuses.
- [ ] Verify one registration and pairing per operation, no overwritten collision,
  no duplicate publication and preserved independent edits during recovery.
- [ ] Repeat on every intended supported desktop/filesystem combination. Record
  deployment/SSH/phone limitations before calling this release accepted.
