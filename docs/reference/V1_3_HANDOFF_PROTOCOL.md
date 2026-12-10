# V1.3 handoff protocol, recovery and progress

Merged from the former V1_3_HANDOFF_AUDIT.md and V1_3_MULTIFILE_HANDOFF_PLAN.md (Nov 2026). Describes the checkpointed plain-folder repeat pull/push protocol, recovery commands and known limits. Current status is in [CURRENT_PROGRESS.md](CURRENT_PROGRESS.md).

## V1.3 handoff audit and progress

The checked-out `main` and local `origin/main` point at 870bfe8. `git worktree list`, all local and remote-tracking branches, reflogs and unreachable objects revealed no V1.1 repeat-push worktree or commit. No code or semantics from that implementation could be verified or reused. Current legacy push uses `refs/relay/synced` and Git snapshots, and its patch pull omits ignored data. That global ref is not a destination-specific baseline and cannot safely be equated with the workspace import manifest. The PWA and existing legacy paths remain separate.

Fresh imports retain their original new-folder behavior and deliberately include `.env`, selected ignored data, and database snapshots, excluding existing dependency/cache categories. After publication, the import journal remains until a matching checkpoint is recorded on the VM. The private checkpoint is keyed by workspace and a hash of installation ID and canonical destination. It records source identity, generation, transfer/parent IDs, Git metadata and the captured file manifest. The VM validates the checkpoint against the original capture export. An existing local-only pairing may initialize its VM checkpoint from its still-available original export; otherwise it fails closed.

For a plain-folder repeat pull, the VM stores a pending checkpoint under a per-endpoint lock before atomic local publication. The old directory is retained in private staging. Local and VM records advance only after the destination is verified and the VM acknowledges the exact pending capture; VM commit is idempotent by transfer ID. The local journal remains until completion and a retry checks whether publication happened by verifying both directories. Local checkpoint and pending journal writes use atomic replacement and fsync; staged files and directory exchanges are fsynced. These measures do not make external application writes or a database snapshot atomic.

```
relay pull --workspace ID --into /absolute/path/to/imported-folder --update --dry-run
relay pull --workspace ID --into /absolute/path/to/imported-folder --update
relay pull --inspect-update /absolute/path/to/imported-folder
relay pull --resume-update /absolute/path/to/imported-folder
relay pull --abort-update /absolute/path/to/imported-folder
```

An abort is allowed only when the old destination is verifiably still present and the VM has not committed. Once publication may have completed, resume or inspect the retained copies. Abort retains its journal and staging for manual review. On success the previous directory remains in the printed recovery path; the duplicate local payload is removed. Remote exports and retained recovery copies have no automatic retention or encryption yet and may contain secrets. Files and metadata live in owner-only directories, but protection depends on a trusted single-owner machine and authenticated SSH.

Pause all external writers on both endpoints for the entire operation. Before/after inspection and verification detect many changes but cannot prove a tree is unoccupied or prevent a writer racing after verification, including a process with an open descriptor to the previous directory. Live databases need an application-consistent backup. Automatic process occupancy detection, cooperative leases, complete crash-boundary testing, storage quota/retention, encrypted artifacts, independently verified macOS behavior, and real disposable-VM integration remain open. No safe disposable VM was available in the connected account; the existing VM was not modified. A real VM integration run remains required before calling Checkpoint A complete or recommending this experimental feature for important work.

Unsupported: Git repeat pulls, automatic or disjoint merges, conflicting local changes during pull, file/directory type transitions, symlinks/special files, and moving or renaming a paired destination. Renames are represented as add/delete. Only clean plain-folder pull candidates are eligible. Existing workspaces predating the pairing implementation need a separate explicit pairing procedure. The CLI cannot reliably detect all occupied workspaces and therefore does not yet meet the requested occupancy guarantee.

## Hashes and transfer recovery update

Each included file's SHA-256, size, type and mode are recorded in the baseline; a repeat-pull preview compares that baseline against both endpoint inventories. Incomplete downloads are retried with rsync checksums and then fully verified against the captured manifest. `--inspect-update` reports verified, missing and invalid payload paths without displaying file contents; inspection remains available if the VM cannot be reached. Before acknowledging a not-yet-committed checkpoint, the importer checks the source again and stops with both local copies retained if it changed. If the VM had already acknowledged but the response was lost, a retry recognizes that historical checkpoint even if later edits have occurred.

Relay's locks serialize cooperating transfers, not arbitrary editors or database processes. Hashes and before/after checks cannot exclude a writer that writes just after a check, or one holding an open file inside the retained old directory. Until a stronger operating protocol can control or reliably stop all writers, users must pause those writers themselves; conflicting versions are preserved rather than automatically declaring either version the winner. This limitation and the missing disposable-VM integration run prevent declaring Checkpoint A complete.

Local validation on 9 November 2026: 36 Python tests and 42 PWA tests passed, including damaged/incomplete payload inspection, offline inspection, and a source edit after local publication. These use disposable local SSH/rsync shims and do not replace a real VM test.

## Earlier RAG lab repeat-use preparation

The existing `rag-lab-test` import is a plain folder nested inside the Relay Git checkout. Local repeat-pull inspection now treats a paired plain folder as plain even when an ancestor is a Git repository; VM workspace inspection still requires a registered Git repository root. A local clear-question UI change was prepared for the requested handoff test. The prior RAG import predates pairing, and paired plain-folder push is not implemented. Consequently no push or real repeat-cycle test has been performed. The two-minute health monitor is prepared but must be started when phone work actually begins.


## Earlier guarded plain-folder single-file push

`relay push --workspace ID --project DESTINATION --file RELATIVE_PATH --vm VM --dry-run` previews one explicitly selected existing file. Omit `--dry-run` to transfer; use the same command with `--resume` if interrupted. The operation accepts a regular file of at most 10 MiB and requires that it is the only local change and the VM inventory matches the destination-specific common baseline. Additions, deletions, multiple changed files, divergent cloud work and Git workspaces are refused. Ignored runtime files, including `.env`, remain eligible when selected; unchanged runtime data is not copied or replaced.

For an older import, Relay can establish pairing from exactly one local import receipt and the original VM export after checking its manifest checksum. The push journals the transfer on both endpoints, retains the previous VM file in a private recovery directory, verifies hashes and advances the shared checkpoint. The VM checks for open workspace files with `lsof` and refuses an observed busy workspace. This is an advisory check, not an OS-enforced writer lock; pause all writers throughout. Temporary push journals may contain file bytes and are private but unencrypted. No retention policy is implemented.

A disposable fixture over real SSH to the existing VM exercised import, single-file push and repeat pull, with a synthetic `.env`; it used a private isolated temporary workspace and cleaned it up. This is not a separate disposable VM or a general multi-file sync test. On 9 November 2026 the actual `rag-lab-test/app/static/index.html` was pushed to its previously imported `/home/relay/rag-lab` workspace after a clean dry run; both endpoints confirmed checkpoint `133d1c8961bb4b1db9fde45d1232ce0d`. The previous VM file is retained under `~/.relay-v0/pushes/133d1c8961bb4b1db9fde45d1232ce0d/file`. No service was started or deployed.

## Multi-file RAG round trip — 10 November

A journaled plain-folder multi-file push now stages files using bounded-memory copying and rsync, then publishes per file with retained recovery copies. It supports regular-file additions, modifications and deletions and directory additions/deletions under the supported type restrictions. Transfers are recoverable, but publication is not atomically visible as an entire tree. An isolated temporary SSH fixture on the existing VM passed multiple-file push and repeat pull including an 11 MiB synthetic file and `.env`.

The actual RAG workspace then completed one cycle: five locally changed files were pushed as checkpoint `2bbf3033161a42229bd7bdade3c4c217`; a capabilities endpoint, test and README update were made on the VM; and those three changes were pulled to the same local folder as checkpoint `ae8cbada29a94653b3608e2f300eb584`. Local and remote checkpoint metadata matched and the local excluded Python cache directories matched their retained recovery copies. The VM app and Qdrant remained stopped; no deployment or database consistency claim was made. Full-workspace pull still downloaded roughly 550 MB for three small changes.


## Multi-file and large-file handoff plan

1. Record a destination-specific plan comparing both endpoint manifests to their last acknowledged checkpoint. List additions, modifications, deletions, sizes and conflicts; preserve runtime-file eligibility and refuse unsupported types.
2. Stream candidate files to private staging over SSH with resumable checksums. Avoid loading file contents into JSON or RAM; retain partial downloads and check disk headroom. Hash complete files and verify the captured source has not changed.
3. Journal publication and recovery per path. Protect each previous file, recheck destination preconditions and publish without guessing; support deterministic resume after any interruption. A sequence of per-file swaps is not an atomic tree update, so keep transfers pending and writers paused until all files are verified.
4. Commit the destination-specific shared checkpoint only after complete verification. Exercise conflicts, deletion, occupied workspaces, 10 MiB-plus files, interrupted transfers, lost acknowledgments and `.env`/ignored data with disposable fixtures before any live project operation.
5. Redesign the chosen test UI and build a meaningful feature spanning multiple files. Test locally and use it to exercise the transfer after a verified plan. Keep the RAG VM data and live services unchanged until a safe handoff is ready.

Original baseline: one selected existing file, maximum 10 MiB, using base64 in JSON. The existing single-file path remains available alongside the newer multi-file path.

## Earlier progress

- Implemented a content-free multi-file dry-run preview, including adds, modifications, deletes, conflicts, file sizes and runtime/data categories. Actual multi-file execution remains disabled.
- Added and tested a resumable, hash-verified streaming staging primitive, including a synthetic file larger than 10 MiB. It is not yet connected to the push CLI or remote publication.
- Redesigned the RAG app locally and added selection/ingestion of multiple documents with individual results and retry of failed items. Browser checks used mocked HTTP responses; application unit tests use isolated fixtures.
- The RAG dry run currently shows five local source changes and no VM changes. No multi-file push or deployment has been performed.

At this earlier stage, streamed publication and its recovery testing were still outstanding; the subsequent section records the implementation and validation.

## Implemented and exercised

The plain-folder CLI now streams a private local candidate and uses rsync over SSH to stage multiple files. Its remote journal records publication of each add, modification, deletion and supported directory change; it verifies each new file, retains replaced/deleted files, resumes interrupted publication, and advances the shared checkpoint only after verification. Local excluded directories are fingerprinted and preserved during repeat pull when they contain supported regular files and directories. Conflict, busy-workspace, insufficient-space and unsupported-type cases refuse safely.

Disposable local tests exercised a file larger than 10 MiB, `.env`, additions, deletions, directory creation, connection interruption, crashes immediately after rename/exchange, lost acknowledgment and a subsequent pull. A synthetic temporary workspace on the existing VM passed a real-SSH multi-file push and repeat pull. Finally the RAG UI's five source changes were pushed together (transfer `2bbf3033161a42229bd7bdade3c4c217`); a separate capabilities feature was made on the VM in three files and pulled into the same local directory (checkpoint `ae8cbada29a94653b3608e2f300eb584`). The local and VM checkpoints agreed, local cache directories matched their recovery copies, and the 13 RAG unit tests passed.

Boundaries: no automatic merge, Git repeat sync or atomic visibility of the entire multi-file update; writers must be paused. File/directory type transitions and symlinks/special files are refused. Destination publication requires staging and workspace to share a filesystem. Transfer/recovery artifacts are private but not encrypted or automatically expired. A real *separate disposable VM*, native macOS testing and live database consistency are still not verified. Pull currently captures the full workspace, not just changed files.

For an already paired plain folder:

```bash
./relay push --workspace WORKSPACE_ID --project /absolute/path --vm VM --dry-run --json
./relay push --workspace WORKSPACE_ID --project /absolute/path --vm VM --json
# If interrupted, use the same command with --resume.
./relay pull --workspace WORKSPACE_ID --into /absolute/path --update --vm VM --dry-run --json
./relay pull --workspace WORKSPACE_ID --into /absolute/path --update --vm VM --json
```
