# Isolation runtime comparison

The pilot needs a full environment for Ubuntu, systemd, nested task cgroups,
Codex app-server, persistent local storage and SSH. Guest filesystems must
support the leases and atomic directory exchange Relay needs. Read-only KVM
availability on the current host makes hardware-backed options plausible.
All candidate compatibility, overhead, licensing for the pinned version and
maintenance review remain pre-admission work.

| Candidate | Boundary and host requirement | Fit for Relay |
| --- | --- | --- |
| Incus VM | Full guest kernel through QEMU/KVM. Incus requires QEMU 8.2 or newer. | First candidate. Standard Ubuntu guest, networking, per-VM volume sizing, snapshots and lifecycle API fit the stack. Verify ext4 semantics, guest SSH/Tailscale and systemd. VM CPU and disk controls differ from Incus container limits. [Requirements](https://linuxcontainers.org/incus/docs/main/requirements/) · [Instance options](https://linuxcontainers.org/incus/docs/main/reference/instance_options/) |
| Direct QEMU/KVM | Full guest kernel, isolated virtual devices and KVM. QEMU also supports software TCG. | Control and fallback for the Incus experiment. Full Ubuntu is plausible and networking, volumes, snapshots and cleanup require operator tooling. TCG is a separate performance hypothesis. [QEMU system emulation](https://www.qemu.org/docs/master/system/introduction.html) |
| Firecracker | KVM microVM with its own guest kernel and reduced device model. | Third candidate if measurements justify it. Qualify kernel and Ubuntu userspace, SSH, task cgroups, storage and private network. Operational work includes images, volumes, lifecycle, network and process containment. [Getting started](https://github.com/firecracker-microvm/firecracker/blob/main/docs/getting-started.md) |
| Microsandbox | Separate microVM kernel. Linux deployment needs compatible hardware virtualization. | Revisit if a pinned version can prove full systemd, durable state and the expected network/SSH model. Running an Ubuntu image is an initial capability, while the Relay stack and recovery contract require validation. [Project](https://microsandbox.dev/) · [Linux installation guide](https://learn.arm.com/install-guides/microsandbox/) |
| Kata Containers | OCI operations backed by a VM and guest kernel. Linux setup ordinarily needs hardware virtualization. | The containerd/OCI control model adds integration work for long-lived full-OS SSH, service and filesystem behavior. Keep as a fallback research item. [Installation](https://github.com/kata-containers/kata-containers/blob/main/docs/installation.md) · [Architecture](https://github.com/kata-containers/kata-containers/blob/main/docs/design/virtualization.md) |
| gVisor | Userspace application kernel. Systrap can work without nested KVM. | Evaluate for narrower application workloads. Full guest lifecycle, delegated systemd/cgroups, networking and file-system semantics are unverified for Relay. [Security architecture](https://gvisor.dev/docs/architecture_guide/intro/) · [Compatibility](https://gvisor.dev/docs/user_guide/compatibility/) |
| Incus unprivileged system container | Full userspace and shared host kernel. Uses namespaces and cgroups. | Useful for internal installer fixtures. Keep external code behind the selected guest boundary. [Containers and VMs](https://linuxcontainers.org/incus/docs/main/explanation/containers_and_vms/) |

**Shortlist in order:** Incus VM, direct QEMU/KVM, and Firecracker if the
full-VM evidence leaves a concrete resource or lifecycle gap. Install only
the first approved candidate and run one resource-heavy experiment at a time.
Provisioning remains runtime-specific until the lab has evidence that a
second supported runtime needs the same interface.

For each tested candidate record pinned version, license and maintenance
status, cold/warm boot, guest memory, host overhead, SSH/Tailscale, network
denials, persistent volumes, storage ceilings and recovery, Ubuntu/systemd,
delegated cgroups, Codex, rootless workload compatibility, and teardown.

Hosted sandboxes such as InstaBox are parked, not shortlisted. See [InstaBox evaluation](INSTABOX_EVALUATION.md).
