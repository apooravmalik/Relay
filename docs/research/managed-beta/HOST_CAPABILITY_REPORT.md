# Managed beta host capability

Read-only baseline captured on 6 December 2026 IST. PASS means the specific
observation succeeded. Runtime compatibility and capacity require separate tests.

| Check | Status | Evidence |
| --- | --- | --- |
| Host and CPU | PASS | Ubuntu 24.04 LTS, Linux 6.8 series, x86-64, two vCPUs, outer hypervisor KVM. |
| Memory and pressure | PASS | 3,916 MiB total, 3,254 MiB available, zero swap. Memory and I/O pressure averages were zero at sampling. This was one snapshot. |
| Disk | PASS | 80 GiB block disk, ext4 root filesystem, 76.4 GiB filesystem total, 59.2 GiB free. Recovery archives occupied about 21 MiB and export state about 1.11 GiB at sampling. |
| Nested virtualization prerequisite | PASS | CPU virtualization flag and character device present. The existing SSH account opened `/dev/kvm` and the read-only KVM version query returned 12. |
| Nested guest boot and runtime access | UNVERIFIED | Which account can launch the selected runtime, guest boot, storage, and teardown still require a lab run. |
| Cgroup v2 and systemd | PASS | Unified hierarchy exposes CPU, memory, I/O and PIDs, among other controllers. Live Relay service has `Delegate=yes`. It has no configured memory ceiling. Its displayed service descriptor ceiling is separate from the SSH helper's limit. |
| Runtime inventory | PASS | Docker, containerd and an `lxc` executable are present. Incus, Firecracker, QEMU system binary, runsc, Kata, Podman and Microsandbox were absent from the inspected PATH. The LXC executable alone establishes neither a daemon nor a runnable guest. |
| Prior Firecracker boot | UNVERIFIED | No runnable proof found in Git history or the scoped service-home and installation lab locations. Earlier notes recorded an outer KVM guest rather than a Firecracker boot. |
| Current deployment | PASS | Controller active. The private route reaches the delegated session controller. Local `main` is `dc881eb`. Live directory is labeled `a9f30ab`, live server matches both revisions and live JS matches `dc881eb`. The preview map differs by deployment. |
| Current toolchain | PASS | Node 22.18.0, Python 3.12.3, Codex 0.162.1 and Tailscale 1.104.6 on the inspected VM. |
| Current tenant boundary | FAIL | The deployment has one trusted owner and grants the service account elevated container access. External guest and network isolation evidence is pending. |
| Network configuration | PASS | The Tailscale interface and existing private controller and preview routes are active. Unused lab ports and guest routing require checks before provisioning. |

Only aggregate observations were retained. The sample excludes account names,
host addresses, routes containing user data, credentials and raw logs. No guest
was created and no production settings were changed.

The observed host resources match the advertised 2-vCPU/4-GiB/80-GiB Basic
shape listed at $24/month. The advertised 4-vCPU/8-GiB shape is $48/month and
lists 160 GiB for a fresh regular plan. A CPU/RAM-only resize retains the current
disk. Billing, regional availability and nested KVM after resize must be
rechecked before any purchase or change.
[DigitalOcean pricing](https://www.digitalocean.com/pricing/droplets) ·
[Resize documentation](https://docs.digitalocean.com/products/droplets/how-to/resize/)
