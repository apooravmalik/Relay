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
5. **Share-safe diagnosis (partial).** `relay diagnostics` exports an opt-in, allowlisted report of current preflight checks, CLI/Python versions and OS; automated tests cover useful codes and exclusions. It does not yet record past setup failures or the full release and dependency versions. Provide opt-in export of release, platform
   and dependency versions, failed step, stable error code and sanitized
   checks. Exclude source, prompts, account identifiers, local paths and
   raw logs. Run a synthetic descriptor-limit fixture and check that
   preflight catches the failure without losing a workspace.

Start with a clean run using synthetic data and one external tester after
qualification. Expand only with verified capacity for the second. Pause on
lost work, duplicate execution, access beyond the assigned guest or unsafe
host pressure. Keep BYOVM ready if shared-host qualification fails.
