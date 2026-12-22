# Managed beta release gates

1. **Isolation and budget.** One independently provisioned guest per
   tester. Guest/host and cross-guest denial, per-guest bound enforcement,
   recovery reserve, and clean offboarding pass. Document residual risks
   and measured row-by-row capacity before adding a second external tester.
2. **Release integrity.** Pin one revision and dependency/compatibility
   manifest for CLI, PWA, controller and VM helper. Verify checksums and
   expose the build in health/phone UI and doctor. Exercise a clean
   install, upgrade, backup/restore, rollback and uninstall on the same
   deliverable. Keep deployment parameters outside the package.
3. **Owner onboarding.** Verify private PWA, SSH and preview access with
   individual owner identities and correct denials after revocation. Use
   an eligible account per guest and record a safe device-auth result.
4. **Relay journey.** Exercise first and repeat plain and Git transfers
   with verified hashes and index/worktree fidelity. Use the real phone
   for backgrounding, offline/reconnect, replay, duplicate prevention,
   Stop, and guarded uncertain recovery. Exercise interrupted publication
   or acknowledgment, compatible rollback and encrypted artifacts.
5. **Share-safe diagnosis.** Provide opt-in export of release, platform
   and dependency versions, failed step, stable error code and sanitized
   checks. Exclude source, prompts, account identifiers, local paths and
   raw logs. Run a synthetic descriptor-limit fixture and check that
   preflight catches the failure without losing a workspace.

Start with a clean run using synthetic data and one external tester after
qualification. Expand only with verified capacity for the second. Pause on
lost work, duplicate execution, access beyond the assigned guest or unsafe
host pressure. Keep BYOVM ready if shared-host qualification fails.

## M4 status

As of 23 December 2026 (M4.1, operator provisioning).

**Code and unit tests: done.** `relay-admin` now has these commands: `plan`,
`provision`, `enroll-info`, `abandon`, a drain-, backup- and health-checked `upgrade`
with automatic rollback, `rollback`, and `release-digest`. 61 unit tests pass with no
host (`python3 -m unittest discover -s deploy/relay-admin/tests`). They cover:
- Plan output and the absence of mutation in plan.
- Bad configs: unknown keys, inline secrets, missing pins, an invalid slot.
- Name and slot collisions, stale slots, and retained backups.
- Mismatched and interrupted resumes, and the idempotent re-run.
- Refusals: missing KVM, a wrong KVM group, insufficient memory, disk or CPU reserve,
  bad tree and manifest checksums, an uncovered or dirty manifest, a firecracker hash mismatch, an old guest Tailscale,
  an egress core that is down, and allowlist drift.
- Authorization required, and unauthorized stage changes.
- The fleet lock.
- Cleanup of only the resources this run created.
- No secrets in the ledger, stdout or stderr.
- Distinct-release upgrade, drain refusal, automatic rollback, and explicit rollback.

Host commands are mocked in these tests. Tests are not live evidence.

**Live-verified (read-only only):** `relay-admin plan` and `doctor` ran on the Relay VM
host without sudo, and the host was unchanged: no ledger, no lock file, no units.
- **Passed:** OS and arch, kernel, Python, Node, tools, systemd, cgroup v2, KVM device and
  group, the jailer user, the base images, the guest Tailscale version, the pinned
  allowlist, and all three reserves.
- **Release:** the release `d26db2e` was verified out of band, per file against
  `git archive` (60 of 60 identical).
- **Correctly refused:** the egress core proxy is not running (the host rebooted on
  14 December, so the netns is gone too), and no Tailscale auth key file is present.
- **Deferred:** the firecracker, jailer and kernel hashes, which are root-only.

**Not yet run:**
- Live `provision`, plus health and enroll-info on a real guest.
- Interrupted and second invocations on the host.
- A live distinct-release upgrade and rollback with the new code.
- `abandon` on the host.
- The M4.3 qualification matrix.

Gate 2 (release integrity) is also only partly met: the base image is not pinned, the
kernel checksum is a trust-on-first-use pin, and the pack-time release manifest has not
yet been consumed live.
