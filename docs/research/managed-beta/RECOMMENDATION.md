# Managed beta recommendation

## Current decision (10 December 2026): Firecracker

**Firecracker is the runtime for the managed beta guests. QEMU/KVM is the documented fallback only. The Incus-first recommendation below is superseded**, because the Incus path needed host kernel modules and a host-level install that were not approved for the live Droplet. The locked decision is recorded as [ADR 0001](../../architecture/0001-firecracker-guest-runtime.md).

What was tested on the Ubuntu VM (Droplet), each with its own results file:

| Test | Result | Evidence |
| --- | --- | --- |
| Firecracker persistence (supported 6.1.102 guest kernel) | Passed: marker kept across two boots, vsock works | [FIRECRACKER_PERSISTENCE_RESULTS.md](FIRECRACKER_PERSISTENCE_RESULTS.md) |
| Firecracker network and jailer, isolated to the proxy | Passed on two boots: guest reaches only the namespace gateway; host, tailnet and metadata addresses unreachable | [FIRECRACKER_NETWORK_RESULTS.md](FIRECRACKER_NETWORK_RESULTS.md) |
| Ubuntu 24.04 guest with systemd and persistent disk (QEMU control) | Passed | [PERSISTENT_UBUNTU_GUEST_RESULTS.md](PERSISTENT_UBUNTU_GUEST_RESULTS.md) |
| Guest build with egress proxy, Node 22.18, Codex 0.162.1, Tailscale 1.104.6 | Passed; Codex hosts allowed, others refused | [GUEST_BUILD_RESULTS.md](GUEST_BUILD_RESULTS.md) |
| Relay installed in the guest (committed release plus access-key mode) | Installed; service refuses to start until the key file exists | [RELAY_GUEST_INSTALL_RESULTS.md](RELAY_GUEST_INSTALL_RESULTS.md) |
| Tailscale in the guest on the beta tailnet (userspace networking) | Passed: guest joined as tagged node, reconnected after reboot, desktop pinged it over Tailscale | [TAILSCALE_GUEST_RESULTS.md](TAILSCALE_GUEST_RESULTS.md) |

Known limits of these results:
- The guest kernel has no TUN device, so Tailscale runs in userspace-networking mode. The guest has no `tailscale0` interface, and tailnet traffic goes through DERP relay, not a direct connection.
- The PWA is not yet served over Tailscale (`tailscale serve` not configured).
- Relay login, Codex turns, the push/pull and conflict phases (P1 to P9 in [FIRECRACKER_E2E_PLAN.md](FIRECRACKER_E2E_PLAN.md)) have not run inside the guest.
- Guest images must not carry a Tailscale identity between users.

**Test Incus VMs first on a disposable guest, with direct QEMU/KVM as the
comparison path. Keep BYOVM as the fallback.** The existing host exposed KVM
API access and has working Relay cgroup delegation. That qualifies a
prerequisite. Capacity, nested guest boot, resource limits and isolation are
still undecided. [Host audit](HOST_CAPABILITY_REPORT.md) · [Runtime comparison](RUNTIME_COMPARISON.md)

| Architecture | Cost and decision |
| --- | --- |
| Current Droplet and one lightweight guest | Existing listed plan is $24/month. Lowest incremental infrastructure cost if the single-guest run preserves adequate maintainer and recovery headroom. |
| Upgraded Droplet with two guests | Advertised regular 8-GiB plan is $48/month. About $24/month incremental on the assumed plans. Concentrates failure and operations on one host, so require actual runtime, workload and isolation evidence. |
| Two independent 2-GiB Droplets | Listed at $12 each for regular 1-vCPU/2-GiB nodes, or about $24/month incremental before extras. Removes nested virtualization and shared-host resource contention from Relay's design. Validate 2 GiB workload needs and current prices before making this choice. |
| Tester-provided VM | Little incremental hosting expense for Relay. Setup shifts to the tester and the common installer still needs validation. Useful if managed capacity or isolation fails. |
| Hosted sandbox or hybrid | Evaluate full OS lifecycle, private SSH/preview, persistent state and recovery, supported tenant boundary, fixed/usage charges and operator access. Cost and compatibility remain unverified. |

Prices are catalog estimates before backups, extra storage, region differences
and taxes. Compare monthly cost with operational time and failure impact.
[DigitalOcean pricing](https://www.digitalocean.com/pricing/droplets) ·
[Resize options](https://docs.digitalocean.com/products/droplets/how-to/resize/)

Before any runtime install or resize, present the chosen version and exact
commands, budget, isolation/network layout, risk and rollback for approval.
Then benchmark one guest, use a second disposable identity to verify access
denials if capacity permits, and pass the release gates before external
onboarding. A host resize or shared platform is a separate decision.

Supporting plans cover [experiments](EXPERIMENT_PLAN.md),
[security](SECURITY_THREAT_MODEL.md), [resources](RESOURCE_BENCHMARKS.md),
[onboarding](ONBOARDING_DESIGN.md), [Codex auth](CODEX_AUTH_DESIGN.md),
[provisioning](PROVISIONER_DESIGN.md), [release gates](BETA_RELEASE_GATES.md)
and [observed results](EXPERIMENT_RESULTS.md).
