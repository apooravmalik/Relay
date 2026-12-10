# Runtime lab results — 2026-12-06

These are synthetic KVM boot checks on the existing Relay VM, not Ubuntu systemd,
Relay installation, performance, two-developer capacity, or security qualification.
The Incus VM has not been run: the contained daemon rejected VM creation because
the host vhost_vsock kernel module was not loaded. See the Incus rehearsal below.

| Guest | Ready marker, sampled | Sampled cgroup memory peak | Shutdown |
| --- | ---: | ---: | --- |
| Firecracker 1.10.1 | 3 s | 86,700,032 bytes | Guest printed `Power off not available: System halted instead`; operator stopped the exact transient unit. |
| QEMU 8.2.2 | 4 s | 167,391,232 bytes | Guest poweroff; VMM exited successfully. |

Each run had 1 vCPU, 256 MiB guest memory, KVM, no network interface, and the same
Ubuntu 6.8.0-151-generic kernel and static BusyBox initramfs. QEMU used the
Ubuntu bzImage and SeaBIOS; Firecracker used the ELF extracted from that same
kernel. No disk was attached: this tests boot only and does not exercise
persistence or comparable disk startup. Ready times are whole-second watchdog
samples from service launch, not a benchmark. Memory peaks include the VMM and
its cgroup and are sampled while active, not sustained usage or reservation.
CPU usage and steady-state memory were not captured reliably before transient
units disappeared; there is no basis for extrapolating the measurements to
real workloads.

## Provenance

- Ubuntu `linux-image-6.8.0-151-generic=6.8.0-151.151` package SHA-256
  `0100b9df02a44fd4038bf4f0b98e3f8699bfb6c398d8eeac3c607af34f96a2f8`;
  its bzImage SHA-256 `fc6f2a37b8dafff46ac1ff66361503b1f6eeab0e2df680447299235b7d6453be`,
  extracted ELF SHA-256 `f883f62f6ac4bc06f4e295f74f16fccf10eece84c249aee772b4297a70ddf390`.
- Ubuntu `qemu-system-x86=1:8.2.2+ds-0ubuntu1.20` package SHA-256
  `bb68e70dd706a929e517d6439a4b330728f4e48aec5a100a8d6fd8eebf102a9e`;
  SeaBIOS `1.16.3-2`. Ubuntu packages were downloaded through apt using the
  configured authenticated package indexes, extracted into scratch, and not installed.
- [Firecracker v1.10.1 release archive and checksum](https://github.com/firecracker-microvm/firecracker/releases/tag/v1.10.1):
  archive SHA-256 `36112969952b0e34fadcfca769d48a55dc22cbba99af17e02bd0e24fc35adc77`,
  verified against the upstream checksum file. The generated initramfs SHA-256
  for the comparison run was `cec8d7eff3d16aac0e910b8106efb7580d85c88bff2a664d23b96b27c2ec7e24`.

## Controls and restoration

Before experiments the user transient service reported `cpu.max` 75000/100000,
`memory.high` 1,258,291,200, `memory.max` 1,468,006,400, and `pids.max` 64;
its runtime limit was 5 minutes, stop timeout 5 seconds, and kill mode the
whole cgroup. The validation unit stopped and its cgroup disappeared. The
acquisition and both successful guest launches had these same effective limits.
A one-second watchdog checked controller PID/restarts/401 health, available
memory, free space, global OOM-kill counter, pressure and scratch usage; a
120-second guest-ready deadline and systemd's 5-minute ceiling bounded the run.
The guest logs had independent file-size limits. No watchdog threshold tripped.
The watchdog's thresholds and automation were not fault-injected.

Before and after, the controller remained active at PID 428640 with zero restarts
and loopback HTTP 401. Listener, route and mount fingerprints were identical;
`oom_kill` remained zero. Free disk was 60,623 MiB before and after, with 60,394
MiB observed before scratch cleanup. Available memory was 3,364,980 KiB before
and 3,359,712 KiB after. The owned scratch directory and transient unit were
removed; subsequent checks found no lab unit, scratch directory, Firecracker or
QEMU process. Kernel journal was inaccessible to the unprivileged account; the
global OOM-kill counter was the available OOM evidence, not a full journal audit.

An initial guard implementation attempted a nonexistent root-cgroup
`memory.events` path; that attempt was stopped before boot and changed to the
kernel's global `oom_kill` counter. A first acquisition hit a file-size limit
while extracting QEMU; later extraction used a higher bounded limit. Missing
scratch libraries and `readelf`, and an initial Firecracker JSON without the
required `drives` field, were fixed before the successful comparison. All these
attempts were cleaned up, with the production fingerprint unchanged.

## Reproduction and remaining work

`lab/runtime-smoke.sh` is the bounded, unprivileged fixture. Review it and the
live system's suitability before invoking it; it is pinned to this host's
Ubuntu kernel package version and assumes KVM access and the current package
index. After the recorded run it was updated to stop the exact Firecracker unit
automatically on the observed halted-guest message, validate active cgroup
limits, and fail closed if the OOM-kill counter is unavailable. Those final
script changes passed `bash -n` but have not themselves been rerun on the VM.

Still needed: an Incus VM test with the missing kernel prerequisite resolved, a common
persistent Ubuntu/systemd guest, scratch marker restart, delegated task cgroups,
Relay/Codex/phone/preview and SSH handoff replay, representative load and
independent security review. An Incus host installation was authorized but was not performed. The scratch daemon
rehearsal below avoided host package installation.


## Incus scratch daemon rehearsal

The approved experiment continued using extraction rather than package
installation. All 32 exact candidate packages from the apt simulation were
downloaded without installation. Each package was copied into a root-owned
scratch directory and its SHA-256 was checked against the authenticated apt
metadata before root extracted it. The extracted runtime was root-owned and
not group- or world-writable. No default Incus service or data directory was
created.

First, a separate harmless transient root service created a fixture and slept.
With the SSH command already finished, its five-second systemd deadline stopped
the process, ran its cleanup, and removed the fixture and cgroup. The service
used private network and mount namespaces, strict filesystem protection, home
protection, resource caps and whole-cgroup termination.

The extracted Incus 6.0.0 daemon then ran from 08:05:56 to 08:07:32 UTC in a
separate root transient service. It had private network and mount namespaces,
`ProtectSystem=strict`, `ProtectHome=yes`, `ProtectKernelModules=yes`,
`ProtectKernelTunables=yes`, only scratch writable, delegated cgroups,
whole-cgroup kill, 180-second deadline and five-second stop timeout. Live
readback showed `cpu.max` 75000/100000, memory high 1,258,291,200 bytes, memory
max 1,468,006,400 bytes and pids max 64. The daemon PID was in the service
cgroup; its network namespace differed from PID 1, and `ss` inside that
namespace showed no listening TCP socket. Its local API and seccomp UNIX sockets
were inside scratch. A separate root watchdog checked live controller health,
PID and restarts, RAM, disk, OOM-kill count and pressure; no threshold tripped.
The daemon memory sample was 32,833,536 bytes, not a peak. No guest was running
for that sample. The watchdog did not independently enforce the scratch-size
threshold in this rehearsal; scratch occupied about 237 MiB after extraction.

A scratch `dir` storage pool was created. The no-profile, no-NIC empty VM
rehearsal with `limits.cpu=1` and `limits.memory=1GiB` failed before a VM or
QEMU child was created: Incus returned `Instance type "virtual-machine" is
not supported on this server: vhost_vsock kernel module not loaded`. The host
`/sys/module/vhost_vsock` was absent despite a module file and device node.
No module was loaded and no safety control was removed. Consequently no image
was downloaded, no QEMU child placement or guest UID could be checked, and
there is no Incus boot or comparative timing result.

Stopping the exact daemon unit completed successfully; its `ExecStopPost`
removed the owned scratch contents, the cgroup disappeared, and the watchdog
was stopped. The remaining empty root-owned directory, user download directory
and operator scripts were removed. Afterward no Incus/QEMU lab process, lab
unit, scratch tree, `/var/lib/incus`, or `/var/log/incus` remained. Controller
PID 428640, zero restarts, HTTP 401, listener/route/mount fingerprints, 60,623
MiB free disk and `oom_kill 0` matched the earlier baseline. No Incus-named
AppArmor profile was visible afterward; an AppArmor profile fingerprint was not
captured before the rehearsal, so this is not a full before/after AppArmor audit.
No package was installed or removed.

`lab/incus-prepare.sh` and `lab/incus-watchdog.sh` are the actual preparation
and watchdog scripts; both passed `bash -n`. Transient service properties and
the exact no-profile command are described above. The empty-guest test must
not be treated as security qualification, and resolving the missing module
would require a separately reviewed host-level change and rollback plan.

## Selection and admission

Incus remains the first managed-lifecycle candidate, contingent on a guest
boot and proof that its QEMU child stays in the lab cgroup. Its current
host prerequisite blocks it on the measured Droplet. Direct QEMU/KVM is
the working control and fallback for further isolated lab qualification.
Firecracker used less sampled VMM cgroup memory in this minimal fixture
and remains worth evaluating if full Ubuntu and Relay workflows fit its
storage, networking and lifecycle requirements.

The results establish no two-developer admission budget. Continue with one
disposable persistent Ubuntu guest and then a matched Relay workload per
candidate. Measure boot, idle, dependency installation, Codex and transfer
peaks while reserving host and recovery headroom. Admit external testers
only after the selected runtime passes independent filesystem, network,
credential and revocation checks with two disposable guests.

The read-only native Incus driver dry run identified five host modules.
All were absent before the lab. The kernel change is a separate decision
from the package experiment. A follow-up must record the exact loaded set,
start another deadline and rollback rehearsal, and unload only modules
introduced by the lab that have no remaining users. Report a busy module
rather than forcing removal.
