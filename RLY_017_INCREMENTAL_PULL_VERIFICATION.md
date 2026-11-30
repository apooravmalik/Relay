# RLY-017 — Incremental repeat pulls

Issue: [#20](https://github.com/apooravmalik/Relay/issues/20). Candidate branch:
`fix/rly-017-incremental-pulls`, based on `76d54f7` (merged encrypted artifacts).
Implementation and tests dated 30 November 2026. No live deployment is claimed.

## Behavior

Plain repeat pulls send the verified remote checkpoint as the delta baseline.
The VM checks that complete checkpoint under the existing workspace lock before
capturing. The payload contains added/changed file bytes and the complete target
manifest. Mode-only changes reuse content. Deletions and empty directories are
represented by the target manifest.

The desktop rechecks its baseline and builds a complete independent candidate
from delta files plus verified unchanged local content. It does not hard-link
mutable files into the candidate. Required ignored data remains governed by the
existing inclusion policy; supported local exclusions survive. Candidate and
live trees are checked before atomic exchange and checkpoint acknowledgment.
Unsupported file/directory type transitions are explicitly refused.

Export-metadata reads also enforce active/uncertain session guards while allowing
the pending handoff itself to read its immutable export. The merged baseline
failed this guard regression in four session states; the six-test guard suite
passes with the restored session-only check.

Plain and Git downloads now record a private `download.json` binding transfer,
full manifest digest, encrypted archive path/size/digest and public recipient.
The `snapshot.age` partial uses in-place rsync block matching against that exact
archive, not regenerated age ciphertext. Downloads verify ciphertext and age
authentication, then manifest/payload integrity. A complete verified ciphertext
can be reused without another transfer. Changed archive/recipient metadata is
refused. Pending exports stay pinned through the existing handoff begin/prepare
and acknowledgment/abort lifecycle.

Dry runs separate changed content bytes, full candidate estimates, reused file
count and preserved-data estimates. Final receipts include archive bytes/digest
and per-attempt rsync literal, matched and received bytes when rsync reports them.
An abruptly killed client may not leave counters for that attempt; partial bytes
and the durable transfer binding still survive. Receipt counters exclude SSH/TCP
framing and are not a total network-billing measurement.

## Storage and compatibility

Admission checks include VM plaintext capture and encrypted archive storage,
desktop encrypted download/decryption, complete candidate, preserved exclusions
and encrypted recovery. Allocations sharing a filesystem are summed before its
free-space check. Full-manifest metadata is budgeted even for a tiny delta. Git
capture also budgets staged blobs and conservative bundle/fetch scratch space.
Artifact quota/retention checks remain in force; checks repeat at allocation
phases and allocation errors preserve recoverable state.
Retries do not charge a valid already-allocated recovery archive against quota
or free space again; its identity is checked and sealing still verifies its
original-tree witness before reuse.

Space estimates are conservative admission checks, not reservations against
unmanaged writers. Hashing, full candidate copies and recovery storage still
scale with workspace size. Changed large files transfer in full; optional Git
history bundles are not incremental by commit. No cross-filesystem atomic swap,
new file types, automatic database consistency or tenant isolation is added.

Upgrade the desktop and installed VM helper together. New repeat pulls require
encrypted identity metadata (`transfer_protocol=2`). Older pending full plain
captures retain their full reconstruction path; older pending Git transfers
retain their existing path. A resume never silently creates a replacement
capture. Existing inspect/resume/abort/rollback commands remain applicable.

## Verification

Environment: Linux VM, Python 3.12.3, Node 22.18.0, age 1.1.1, rsync 3.2.7 and
OpenSSH 9.6p1. Age tools were extracted into temporary test tooling without a
system installation. Browser: Chromium, 390 × 844. All test controller, helper,
workspace, key, state and SSH daemon paths are disposable. Test servers bind to
loopback and are checked before use; they are removed/stopped after testing.

| Check | Recorded outcome |
| --- | --- |
| Focused incremental/identity/storage tests | 11 passed; includes required ignored data, exclusions, mode-only changes, large-file update, no-op, incompatible helper/baseline, ENOSPC, independent copies and retention pin/abort |
| Real SSH/rsync plain and Git fixtures | 2 passed; separate temporary endpoint homes/identities, key-authenticated loopback SSH, real rsync and actual helper |
| Small-edit transfer measurement | Three 4-byte edits, unchanged 8 MiB file: 20,778-byte encrypted archive; 20,921 plain / 20,922 Git rsync bytes received |
| Resume measurement | Plain CLI process-group SIGKILL: 524,288 partial bytes, 523,440 matched on resume. Git transport interruption: 884,736 partial bytes, 883,584 matched. Corrupted prefix repaired; same archive digest/transfer ID retained |
| Git fidelity | Real SSH fixture verifies staged content distinct from unstaged 4 MiB file and unchanged HEAD after resume |
| Rendered publication regression | Passed plain/Git publication, rollback, writer conflict, encrypted artifact restore, quota refusal, file views and renewed PWA execution |
| Node regression suite | 68 passed, 1 production cgroup test skipped, 0 failures (69 total) |
| Full Python regression suite | 104 passed, 2 external-target tests skipped, 0 failures (106 total) |
| Syntax and whitespace | Python AST, Bash syntax, CLI help and git diff --check passed |

The local SSH test uses a real disposable sshd bound to 127.0.0.1 and distinct
client/VM state directories on this VM. It is stronger than a mocked transport,
but does not establish native macOS or independent-host acceptance. Existing
external-target SSH tests still require a configured disposable target. Physical
phone/session rollout remains tracked separately under #2; this change does not
deploy the persistent-session controller to the normal mobile endpoint.

Reproduction (install age/age-keygen first):

```bash
npm test
python3 -m unittest -v relay_lib.test_incremental_pull
RELAY_TEST_LOCAL_SSH=1 python3 -m unittest -v relay_lib.test_incremental_ssh
RELAY_TEST_LOCAL_SSH=1 python3 -m unittest discover -s relay_lib -p 'test_*.py'
RELAY_PLAYWRIGHT_MODULE=/absolute/path/to/playwright/index.mjs \
  node pwa/test/session-browser-publication.mjs
git diff --check
```

The opt-in SSH test requires Linux sshd, ssh-keygen, ss and timeout, and permission
to run a disposable key-authenticated daemon as the current user. It never uses
production SSH host keys or restarts the live controller. Native-platform,
independent-host and production deployment receipts remain release gates under
RLY-020/RLY-023.
