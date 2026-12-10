# Relay isolation runtime experiment

## Decision

Compare Firecracker, Incus VMs, and direct QEMU/KVM for the maintainer and two
external developers. Existing production data stays in the maintainer
environment. Test one synthetic guest at a time on the current 2-vCPU, 4-GiB
Droplet. Treat any extrapolation to two active developer guests as an estimate.

The preflight observed the KVM API at version 12, nested Intel KVM enabled,
about 3.1 GiB available memory, 59 GiB free disk, no swap, and a running systemd
user manager with CPU, memory, and PIDs controllers. The host had no installed
Firecracker binary, Incus daemon, or QEMU system binary. QEMU and Incus package
candidates are available in the Ubuntu 24.04 package index.

## What to run

1. Capture a production baseline with the controller active state, PID,
   restart count, loopback health response, listeners and route fingerprints.
   Observe host free memory, disk, CPU and memory pressure. Record only
   sanitized measurements. The loopback endpoint expects HTTP 401 without
   owner credentials. It is a liveness probe.
2. Validate an unprivileged transient user service with hard CPU, memory and
   process limits by reading its effective cgroup controls. Use one run-owned
   scratch directory and unique service name. Acquire pinned upstream binaries
   and kernel or image assets in scratch. Verify available upstream checksums
   and record exact versions and observed digests. For QEMU, use authenticated
   Ubuntu packages extracted into scratch. Incus requires a separately
   approved host installation and initialization when no daemon is installed.
3. Boot Firecracker and QEMU sequentially with KVM, one guest vCPU, the same
   memory budget, a fresh scratch disk, serial output and no guest network.
   Prefer the same fixture and kernel where supported. Record differing
   fixture/kernel inputs and skip comparative timing claims if the guest
   paths differ materially. Capture cold boot, guest-ready time, peak and
   steady host cgroup memory, CPU use, scratch disk use and shutdown status.
4. Run the strongest available common guest check. A synthetic init marker
   shows KVM boot only. A full Ubuntu check must report PID 1, systemd,
   cgroup v2, filesystem type and a persistent scratch marker on restart.
   Relay qualification additionally requires a clean install, delegated
   task cgroups, Codex and phone replay, previews, matching SSH helper and
   plain/Git repeat handoffs. Keep unfinished layers explicit.
5. Record an Incus readiness result from the package and daemon inventory.
   Full Incus testing requires a review of the exact package transaction,
   dedicated socket and data paths, non-bridged guest, host service impacts,
   and rollback before package installation or initialization.
6. Restore the baseline after every run. Compare the controller PID,
   restart count, health response, listener and route fingerprints. Keep
   bounded, sanitized receipts. Use the same checks after any failed run.

## Safety envelope and rollback

- Start with at least 2,400 MiB available RAM and 12 GiB free disk, with the
  controller stable. Set a transient user cgroup with 1,200 MiB high memory,
  1,400 MiB hard memory, 75 percent of one core, at most 64 processes, a 5-minute
  runtime cap, five seconds to stop, and whole-cgroup cleanup.
- Stop on production health, PID, or restart changes, OOM, available memory
  below 1,024 MiB once or 1,280 MiB for three samples, sustained CPU/memory/I/O
  pressure, disk free below 10 GiB, or scratch allocations above 4 GiB. A guest
  that fails to reach its ready marker in 120 seconds also stops. Bound retained
  serial logs independently of the guest disk limit.
- Stop the exact lab unit or its verified child process, wait for its cgroup
  to empty, and remove only its owned scratch tree. Confirm no lab processes,
  mounts, sockets, routes or listeners remain. Recheck production after cleanup.
  Retain the lab report outside the guest scratch tree.
- Experiments in this envelope require no live service restart, new cloud
  resources, host package installations, network configuration changes or
  production state copies. Any proposed host-level Incus change needs a separate
  approval with the exact transaction, controls and reversal plan.
- These are operational guardrails for a synthetic fixture, not a multi-tenant
  security claim. External admission requires two isolated disposable instances,
  separate authorization and credentials, and representative workload evidence.

## Incus decision checkpoint

The read-only Noble package solver accepted the following transaction with
32 new packages and zero upgrades or removals. New packages include Incus,
LXCFS and QEMU support. A real transaction can add and start system units
as well as create daemon data, so it requires explicit approval on this VM.

~~~bash
apt-get --simulate install --no-install-recommends \
  incus=6.0.0-1ubuntu0.3 \
  qemu-system-x86=1:8.2.2+ds-0ubuntu1.20 \
  qemu-utils=1:8.2.2+ds-0ubuntu1.20 \
  ovmf=2024.02-2ubuntu0.10
~~~

Before an approved install, repeat the simulation and compare the complete
package transaction, service/socket state, AppArmor, mounts, host network
state, and Relay liveness with the saved baseline. Recheck resources
after the first experiments. If they do not leave enough headroom for the
Incus daemon plus a 1-GiB guest, use a separate lab host instead.

The proposed native test installs the same pinned packages with the reviewed
transaction as root. Initialize Incus with a reviewed minimal preseed,
an experiment-only local storage pool and profile, no host bridge, and no
remote API listener. Use a pinned authenticated Ubuntu VM image. Run one
1-vCPU, 1-GiB guest after verifying its expanded configuration has no NIC
or host mounts. Account for daemon idle cost separately. Preserve the same
CPU, memory and process bounds and timeout at the host level.

On failure, stop the lab instance and its owned runtime processes. Remove
only the lab guest, image, profile, project, pool and data. Stop and disable
only the units brought up for the lab. Simulate the inverse package
transaction and remove only the versions added by the recorded install
when the simulation leaves pre-existing packages intact. Compare the original
service, network and storage inventory and stop on any unexpected change.
A host-side apt transaction is a materially larger rollback than stopping a
user service and deleting scratch files.

[Incus initialization](https://linuxcontainers.org/incus/docs/main/howto/initialize/) ·
[Incus VM requirements](https://linuxcontainers.org/incus/docs/main/requirements/)

### Lower-impact execution after approval

The operator approved the temporary Incus experiment. Inspection of the
authenticated Noble package found that the stock unit uses
`KillMode=process`, package configuration can activate services and sockets,
and its maintainer script can add root subordinate ID ranges. Use the
approved package versions as scratch-extracted binaries first, without
running package maintainer scripts or changing the installed package set.

Run the foreground Incus daemon only in a dedicated hard-capped root
transient unit with separate mounts, a separate network namespace, a
read-only host filesystem, a root-owned scratch `INCUS_DIR` and a short
runtime deadline. Arm SSH-independent cleanup first. Rehearse containment
using the daemon and an empty no-NIC VM before importing an Ubuntu image.
The exact QEMU and helper PIDs must inherit the lab cgroup. Stop on a
package, confinement, image-verification, or rollback blocker, and report
that layer separately from the Firecracker and QEMU smoke results.

[Incus 6.0 QEMU driver](https://github.com/lxc/incus/blob/v6.0.0/internal/server/instance/drivers/driver_qemu.go#L1454-L1621) ·
[Incus environment variables](https://linuxcontainers.org/incus/docs/main/environment/)
