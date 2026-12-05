# Managed beta recommendation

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
