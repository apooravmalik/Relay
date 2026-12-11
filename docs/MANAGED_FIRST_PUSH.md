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

1. Design a versioned helper transaction and registry synchronization, with
   explicit destination selection, no-replace publication and compatibility checks.
2. Bind the complete source and destination plan to an explicit apply operation;
   revalidate the snapshot, policy, available space and workspace reservation.
3. Implement staged transfer, verification, registry and pairing with durable
   recovery and idempotent retries. Integrate the existing repeat handoff path.
4. Test plain and Git sources, exclusions and ignored files, collisions, source
   changes, concurrent writers, disk failures, interruption at each boundary,
   repeated requests and subsequent push/pull. Run paired external acceptance.
