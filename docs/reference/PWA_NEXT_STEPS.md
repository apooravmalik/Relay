# Relay PWA: next steps

Updated 8 November 2026. This is the forward-looking checklist; implemented behavior and evidence are in [current progress](CURRENT_PROGRESS.md), and individual test findings are in [PWA test problems](PWA_TEST_PROBLEMS.md).

## 1. Fix issues found during the phone test

- [ ] Make Markdown tables in Codex chat horizontally scrollable on narrow screens. Test wide tables, long cell contents, touch scrolling and keyboard access.
- [ ] Decide and document the supported path for installing or updating VM system tools. PWA-launched Codex inherits `NoNewPrivileges=yes`, so `sudo` cannot elevate there even though SSH sudo works. Docker group access is powerful and must not be presented as a strong isolation boundary.
- [ ] Resolve the RAG test app's `.backups/` build-context exposure, mobile toast overlap, missing favicon, rootless Podman/SELinux bind-mount behavior and VM-specific README paths. Verify fixes separately on the VM and PC.

## 2. Make turns and preview state reliable

- [ ] Test actual phone background/foreground, network loss, long streams, controller restart, active-writer conflicts and reconnection. A disconnected Relay stream currently interrupts the turn it owns; do not imply it keeps running.
- [ ] Reconcile with authoritative conversation history and status after reconnect without automatically resubmitting prompts. Preserve partial output and drafts where possible; surface unknown/interrupted states.
- [ ] Validate preview lifecycle, delayed listeners, bad ports, private-only binding and shutdown. Verify behavior on real phone browsers, with accessible controls and mobile keyboard/safe areas.

## 3. Improve file and attachment workflows

- [ ] Build on existing workspace uploads: the composer saves a supported file up to 10 MB in `uploads/` and passes its path to Codex. Validate retention, cleanup, rename collisions, large files and private data handling.
- [ ] Define what native image or document input means for the installed Codex version; storing an image and passing its path is not the same as a verified multimodal input. Add previews only when the full flow works.
- [ ] Improve the existing scoped file browser and diff views; test hidden and binary files, symlinks, deleted/renamed files, staged/unstaged edits and useful error states. The browser's visibility restrictions do not determine transfer selection.

## 4. Safe handoffs and portable data

- [ ] Add conflict-aware updates for already imported destinations, destination-specific checkpoints, and durable ownership. First import already refuses an existing destination; do not work around that by deleting it.
- [ ] Add explicit database-consistent snapshot/restore workflows and selected external volume/data roots. A copied backup is not an automatically restored service. Keep intentional `.env`, key, database and Git-ignored file inclusion consistent with [the data policy](VM_WORKSPACE_DATA_POLICY.md).
- [ ] Add secure bounded export retention, space limits, better error states and tests for failures and recovery. Validate Linux/macOS independently before claiming platform support.
- [ ] Design phone-requested PC synchronization around a separately enrolled PC agent and offline job status; the PWA cannot write directly to an arbitrary offline PC.

## 5. Before a broader beta

- [ ] Establish a supported install/update/uninstall and recovery path; test on a clean machine and VM.
- [ ] Define and test authentication, workspace authorization, privilege and tenant boundaries before exposing the controller beyond its current private single-owner setup.
- [ ] Treat Firecracker as a separate guest/host qualification. Docker on the tested KVM VM does not prove Docker or isolation on a Firecracker guest.
