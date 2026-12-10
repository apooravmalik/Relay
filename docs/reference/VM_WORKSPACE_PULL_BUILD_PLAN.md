# Workspace pull build plan

Goal: import a VM-created registered workspace into a new local project directory, including uncommitted work, without changing the VM repository or an existing local project.

The current file and database selection policy is described in
[VM_WORKSPACE_DATA_POLICY.md](VM_WORKSPACE_DATA_POLICY.md); it supersedes the
original design's exclusion of secrets and runtime data.

1. **Implemented:** Resolve PWA workspace IDs on the VM; retain the legacy patch pull and reject mixed options.
2. **Implemented with limits:** Capture selected files in private export storage and compare before/after state; users must pause independent writers. Automatic writer pausing, quota and expiry remain open.
3. **Implemented for supported Git states:** Export the checked-out commit ancestry, index blobs and working files separately, including unborn branches; reject unsupported states.
4. **Implemented:** Transfer via rsync over SSH into private local staging, validate its manifest, reconstruct the project and publish with a no-replace rename. Linux was exercised; macOS remains unverified.
5. **Implemented with further coverage needed:** Record a local receipt and recover interrupted transfers. Tests cover plain and Git imports, conflicts, corruption and the legacy handoff; additional races, disk-full and platform tests remain open.

The protocol must fail closed where a guarantee is unavailable; no import should replace an existing path or publish a partially verified project. The detailed design and additional release criteria remain in VM_WORKSPACE_PULL_IMPLEMENTATION.md.
