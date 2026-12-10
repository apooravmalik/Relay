# ADR 0001: Firecracker is the managed-beta guest runtime, with QEMU/KVM as fallback

- **Status:** Accepted
- **Date:** 10 December 2026
- **Scope:** Managed-beta test partitions (one isolated Ubuntu guest per tester) running on the Relay VM host

## Context

Each managed-beta tester needs an isolated, disposable Linux guest that runs Relay, Codex, and Tailscale. Options evaluated on the Ubuntu 24.04 Droplet (2 vCPU, about 4 GB RAM, KVM available):

- **Incus**: blocked. It needs host kernel modules (`vhost_vsock` and related) and a host-level package install, which were not approved for the live Droplet.
- **QEMU/KVM**: works. Persistent-disk, boot and networking checks passed. Larger memory footprint and more host surface than Firecracker.
- **Firecracker 1.10.1**: works with the supported 6.1.102 guest kernel. Persistence, vsock, network isolation through a namespace and tap, jailer launch, and the Tailscale join all passed.

Full evidence is in [RECOMMENDATION.md](../research/managed-beta/RECOMMENDATION.md).

## Decision

1. **Firecracker is the guest runtime** for managed-beta partitions, launched through the jailer inside a dedicated network namespace (`relaylab`) with a tap device.
2. **QEMU/KVM is the fallback.** It is used only if a Firecracker capability that Relay needs fails and cannot be fixed, and only with explicit approval from the owner.
3. **Guest kernel:** the supported Firecracker guest kernel of the 6.1 series (currently 6.1.102). Unsupported kernels are not used.
4. **Egress:** guests have no direct internet. All outbound traffic goes through the restricted egress proxy, which allows only the hosts on its allowlist and logs every decision.
5. **Identity:** each guest gets its own Tailscale node identity and its own access key. Guest images must not carry a Tailscale or Codex identity between testers.
6. **Networking inside the guest:** Tailscale runs in userspace-networking mode while the guest kernel has no TUN device.

## Consequences

- Operators own a one-time host setup per machine (namespace, tap device, jailer, and the `relaylab` user), with sudo approved for those steps only.
- Tailnet traffic to guests uses Tailscale DERP relays through the proxy, not direct connections. Latency is higher than a direct path.
- The guest has no `tailscale0` interface, so SSH bound to `tailscale0` is not available. Access to the PWA will go through `tailscale serve`, which is not yet configured.
- Image building must be reproducible and produce identity-free images. Per-user provisioning then only adds that user's keys.

## Known limits (open)

- The 6.1.102 kernel has no published checksum; its integrity relies on HTTPS. Verification is an open item.
- Ubuntu 24.04 userspace on a 6.1 guest kernel is not a documented support combination. Tested, not vendor-confirmed.
- First boot takes about 40 seconds, cause not found.
- The full end-to-end phases (Relay login, Codex turns, transfers, conflicts, monitoring) have not run inside a guest yet.

## Revisit when

- A Firecracker capability Relay needs fails and cannot be fixed (for example, a required device or kernel feature).
- A supported guest kernel with TUN is available, which would allow a direct tailnet interface.
- The beta moves to hosts where a different runtime is required.

## Evidence

- [FIRECRACKER_PERSISTENCE_RESULTS.md](../research/managed-beta/FIRECRACKER_PERSISTENCE_RESULTS.md)
- [FIRECRACKER_NETWORK_RESULTS.md](../research/managed-beta/FIRECRACKER_NETWORK_RESULTS.md)
- [PERSISTENT_UBUNTU_GUEST_RESULTS.md](../research/managed-beta/PERSISTENT_UBUNTU_GUEST_RESULTS.md)
- [GUEST_BUILD_RESULTS.md](../research/managed-beta/GUEST_BUILD_RESULTS.md)
- [RELAY_GUEST_INSTALL_RESULTS.md](../research/managed-beta/RELAY_GUEST_INSTALL_RESULTS.md)
- [TAILSCALE_GUEST_RESULTS.md](../research/managed-beta/TAILSCALE_GUEST_RESULTS.md)
- [FIRECRACKER_E2E_PLAN.md](../research/managed-beta/FIRECRACKER_E2E_PLAN.md)
