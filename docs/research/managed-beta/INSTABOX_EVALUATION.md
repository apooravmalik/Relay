# InstaBox evaluation (deferred)

**Decision, 7 December 2026:** the managed beta stays on self-hosted QEMU/KVM
(Incus VM first, direct QEMU as comparison) for full control of the isolation
boundary, operator access and recovery. InstaBox is parked as a hosted
alternative. Revisit only if self-hosted capacity, operations cost or
isolation evidence falls short. Tracking: #13 (runtime qualification), #33
(provisioning).

## What was found (vendor-published, not independently verified)

- [InstaBox](https://instabox.sh/) offers Firecracker microVMs with their own
  kernel. Debian 13, Linux 6.18, systemd, sudo/apt, no loadable kernel modules.
  YC Spring 2026 company, team of 6. [YC page](https://www.ycombinator.com/companies/instabox)
- Persistent `/data` disk, snapshots, fork, suspend/resume, SSH, public or
  token-gated HTTPS port URLs, REST API/CLI/SDKs.
- Outbound to private ranges is blocked, so no Tailscale-style overlay is
  needed. Public SSH/HTTPS become the access surface and need a threat model.
- Pricing: Pro $20/month plus usage (about $0.004/vCPU-hour, $0.00225/GiB-hour
  memory, billed while running).

## Why parked

Operators can see tenant workspaces and Codex credentials. No published
security audit or isolation evidence found. No uptime history. Young vendor
with no exit path. Debian guest and cgroup delegation are untested for Relay.

## Questions for the vendor

1. Can InstaBox staff or tooling read guest disks, memory or exec output? What
   access controls, logging and customer-visible audit trails exist?
2. What isolation evidence exists: threat model, pen test, SOC 2 or similar,
   Firecracker jailer and seccomp configuration, host sharing between tenants?
3. Is a dedicated-host or single-tenant option available?
4. Uptime history, status page, SLA and incident process?
5. On paid plans, what are the max-run limit and idle-pause behavior? Can a
   machine stay running indefinitely?
6. Is systemd cgroup delegation (`Delegate=yes`, nested task cgroups) supported
   in the guest? Is an Ubuntu 24.04 template other than `ci` available, or
   can a custom image be imported?
7. Data export: can disks and snapshots be exported to run elsewhere? What
   happens to data on cancellation or shutdown of the service?
8. How are secrets and org-injected credentials handled by the outbound proxy?
   Can it see Codex auth traffic?
9. Public endpoint controls: SSH key-only, source IP restrictions, per-port
   token rotation, rate limits?
10. Price stability and change-notice terms; per-tenant billing separation.

## Spike plan (disposable machine, synthetic data only)

Run only after approval and with no real credentials.

1. Create one machine (paid plan if the free limits block the test). Record
   template, kernel, distro and size.
2. Install the pinned Relay release with the common installer. Record
   failures from Debian versus Ubuntu assumptions.
3. Verify systemd cgroup delegation and Relay's resource limits, whole-cgroup
   kill and cleanup, matching `RUNTIME_LAB_RESULTS.md`.
4. Start the Relay controller, run one Codex turn with a device-code sign-in
   inside the guest, and confirm the credentials live outside workspace and
   transfer roots.
5. Replay the SSH handoff and a preview port. Test private and public token
   behavior.
6. Lifecycle: idle auto-pause, suspend/resume mid-session, stop/start,
   snapshot save and restore, fork. Record controller recovery after each.
7. Isolation checks: reach the metadata service, private ranges, other
   machines in the same org, and try host escape surfaces such as
   `/dev/kvm`, mounts and capabilities.
8. Measure boot time, cost per hour of the 4 vCPU/8 GiB default, and
   teardown with no orphaned routes or volumes.

**Exit criteria:** adopt only if steps 3 to 7 pass, the vendor answers 1 to 4
and 7 satisfactorily, and the trust model is accepted in writing.
