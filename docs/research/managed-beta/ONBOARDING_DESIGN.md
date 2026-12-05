# Private tester and desktop onboarding

The assisted path is to enroll the tester's devices, grant access to their
assigned guest only, open Relay, connect their Codex account, then pair a
desktop to that guest. The desktop transfer protocol remains SSH and rsync.

| Private connectivity option | What to validate |
| --- | --- |
| Tester-managed Tailnet | Clean owner mapping, tester admin effort, withdrawal, no path to the maintainer's Tailnet. |
| Dedicated beta Tailnet with one share per guest | Likely lower tester friction. Verify recipient identity reaches Serve, use a dedicated policy, and verify actual SSH, preview, revocation and outbound routing behavior. |
| Operator enrollment with scoped keys | Scope device enrollment, expiry and tagging carefully. Tagged source traffic can lack Serve user identity. Distinguish tenant phone/desktop ownership from guest device identity. |
| Tailnet user invitations | Evaluate scoped policy and plan limits before membership. Verify guests can't enumerate or access other environments. |

Test PWA, SSH and preview links separately on the tester's phone and
desktop, including invite acceptance, reconnect, denied other-guest and
host access, device removal and revocation. Use private Serve, verified
SSH host keys, and per-instance identity. [Machine sharing](https://tailscale.com/docs/features/sharing) ·
[Serve identity](https://tailscale.com/docs/features/tailscale-serve)

The first desktop install target is Fedora/Linux. Compare an authenticated
versioned archive, verified shell installer, NPX launcher, and native
packaging. A possible command is `npx relay-cli@<version> setup`. It would
validate versions/dependencies and pairing, create local SSH/age identities,
verify the guest host key, register only the public key with a short-lived
owner-bound enrollment request, run doctor, and guide the first workspace
transfer. Keep manual choices and elapsed setup visible. Validate macOS,
native Windows and WSL on their own. [CLI onboarding issue](https://github.com/apooravmalik/Relay/issues/16)
