# Managed first push: assumptions and implementation plan

Status: work in progress. Source and unreserved destination previews are implemented;
managed first push, transfer, workspace registration and pairing are not.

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
inventory using existing workspace rules. Add `--vm SSH_ALIAS` to list configured
VM project roots, then add `--root-id ID --name NAME` to check a proposed new
destination. The installed helper must be configured with `RELAY_PROJECT_ROOTS`.
The check does not reserve data, create a pairing, or authorize a transfer. Pause
independent writers during inspection; the inventory is not an atomic snapshot.

## Premature-ship goals

Complete every goal below before treating this feature as ready for the user's
real-environment hand test. Checkboxes indicate implementation plus the stated
local verification, not an external acceptance result.

- [x] **Source inventory foundation:** report included files, exclusions and
  sensitive-name warnings; reject unsupported roots and test ignored files.
- [x] **Concurrent registration foundation:** serialize controller registration
  through a shared atomic registry writer; test concurrent updates and corruption.
- [ ] **Protocol and destination:** define versioned, installed-helper-only
  requests; enumerate permitted project roots and validate a new destination;
  reject traversal, links, collisions and incompatible helpers in local tests.
- [ ] **Review and consent:** combine source state, VM identity, destination,
  policy, size and blockers into an identity-bound dry-run plan; fail apply if
  any relevant source or destination fact changed. Test tampering and staleness.
- [ ] **Durable staging and transfer:** source capture now reuses the fenced,
  encrypted export engine and checks the preview digest; it is not wired to a
  user command or remote transaction. Journal a unique operation on both ends,
  capture supported plain and Git state, transfer without exposing secrets in
  logs, verify hashes and Git index/history, and enforce storage limits. Test
  interruption, source changes, malformed payloads and unavailable space.
- [ ] **Publish and pair:** reserve against concurrent writers, atomically
  publish without replacement, register through the shared writer, initialize
  matching checkpoints and desktop pairing, and report success only after both
  ends agree. Test collisions, concurrent operations and repeat push/pull.
- [ ] **Recovery:** implement inspect/resume/abort with durable, idempotent
  reconciliation at each staging, publication, registration, pairing and
  acknowledgment boundary. Test process interruption and duplicate requests;
  never remove or overwrite unverified user data.
- [ ] **Complete local acceptance:** exercise plain and Git fixtures, exclusions,
  ignored files, unsupported states, failures, dry-run/apply and end-to-end
  helper/CLI behavior over simulated SSH; run relevant regression suites.
- [ ] **Release preparation:** document exact CLI and compatibility rules,
  helper/controller rollout requirements and local evidence; leave the manual
  acceptance checklist below explicitly pending. No production deployment.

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
inventory. The advisory `plan_id` additionally identifies the VM alias and
selected destination; no apply operation currently accepts or enforces it. Neither
is an atomic snapshot or approval to transfer; pause independent writers during inspection. Filename-based sensitive
classification is incomplete and is not a secret scanner.
