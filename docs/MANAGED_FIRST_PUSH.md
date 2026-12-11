# Managed first push: assumptions and implementation plan

Status: work in progress. The source preview is implemented; managed first push,
VM destination checks, transfer, workspace registration and pairing are not.

## Assumptions

- The owner already has a prepared single-owner Relay VM, trusted SSH access and
  a compatible installed helper. Provisioning and tenant isolation are separate.
- The source is an existing canonical desktop directory. Support for plain and
  Git workspaces is intended, subject to existing filesystem and Git limits.
- The destination is a new directory under a configured VM project root. Relay
  must refuse a collision, never replace an existing workspace, and prevent path
  traversal and symlink escapes.
- The review must show destination, inclusion and exclusion policy, file count,
  size and blockers; Git-ignored files may transfer, including secrets. The user
  must explicitly approve an identity-bound plan, and changed source or
  destination requires a new review. A dry run cannot guarantee availability.
- A successful operation verifies the transferred tree, registers the workspace,
  and establishes a shared checkpoint for later managed push and pull. No success
  may be reported until both endpoints agree.
- Use durable, idempotent inspect/resume/abort and preserve source data through
  interruption at every transfer, publication, registry and pairing boundary.
  Coordinate registry updates with the controller and guard concurrent writers.
- Local fixtures do not establish real SSH, desktop OS, phone or deployment
  acceptance. Complete those on a disposable paired environment before release.

## Initial source preview

`./relay first-push-preview --project /absolute/path` prints a read-only local
inventory using existing workspace rules. It does not contact the VM, assess a
destination, reserve data, create a pairing, or authorize a transfer. Pause
independent writers during inspection; the inventory is not an atomic snapshot.

## Remaining implementation

1. Design a versioned helper transaction with explicit destination selection,
   no-replace publication and compatibility checks. Controller registration now
   uses a shared locked registry writer; the first-push helper must use it too.
2. Bind the complete source and destination plan to an explicit apply operation;
   revalidate the snapshot, policy, available space and workspace reservation.
3. Implement staged transfer, verification, registry and pairing with durable
   recovery and idempotent retries. Integrate the existing repeat handoff path.
4. Test plain and Git sources, exclusions and ignored files, collisions, source
   changes, concurrent writers, disk failures, interruption at each boundary,
   repeated requests and subsequent push/pull. Run paired external acceptance.

## Manual acceptance with representative data

After the complete implementation is available, use a disposable VM and a copy
of a representative project. Do not use irreplaceable data for failure injection.
Record the CLI/helper revision, desktop OS, VM filesystem, project types and
pass/fail evidence without recording secrets or source content. These checks are
**not yet run** and cannot pass with the current source-only preview.

- Review a plain folder and a Git project containing staged, unstaged, untracked
  and ignored files; verify the selected files, exclusions, sizes and warnings.
  Include dummy `.env` and key-like files and confirm explicit exclusions stay out.
- Perform the first push and verify all included file hashes, executable modes,
  Git HEAD, branch, index and worktree on both machines. Confirm the registered
  workspace appears on the phone and can be opened.
- Edit on each side and exercise repeat push and pull, including a conflict;
  verify pairing and checkpoint identity and that neither side loses changes.
- Try an existing destination, an unsupported link or Git state, insufficient
  space, a changed source after review, and concurrent workspace activity.
  Confirm each refusal is actionable and preserves existing data.
- Interrupt transfer, publication, registration and pairing separately; inspect,
  resume and abort as appropriate. Restart the helper/controller between steps,
  repeat requests and verify no duplicate workspace or lost registration.
- Repeat on each supported desktop OS and the intended deployment filesystem,
  over real SSH with trusted host verification. Record remaining limitations.

The `source_digest` in the current preview identifies only the observed local
inventory. It is not an atomic snapshot, a destination check, or approval to
transfer; pause independent writers during inspection. Filename-based sensitive
classification is incomplete and is not a secret scanner.
