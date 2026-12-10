# Firecracker persistence gate (F0) - 2026-12-07

Gate F0: Firecracker 1.10.1 with a persistent raw/ext4 root disk and Ubuntu 24.04 systemd userspace, two
boots on the same disk, marker hash re-read, one vsock round trip, no network. Run over SSH on `relay-do-v0`
as the unprivileged `relay` user. No sudo, no apt install, no dpkg -i, no modprobe on the host, nothing under
/etc or /opt, no tap/netns/jailer, no guest network interface, no listening TCP port, `relay-pwa` untouched.

**Result: PASS on the supported 6.1 guest kernel (Gate F0, both boots, marker hash match, vsock round trip).**
An earlier attempt with the 6.8 guest kernel also passed but is **discarded** (see its own section) because the
user requires a Firecracker-supported guest kernel; its numbers are not mixed into the result.

## Environment

- VM kernel `6.8.0-147-generic`, ~3.2 GiB RAM available, /dev/kvm usable, `ulimit -n` 1024.
- Firecracker v1.10.1 x86_64 release archive, SHA-256 `36112969952b0e34fadcfca769d48a55dc22cbba99af17e02bd0e24fc35adc77`
  (`sha256sum -c` against upstream `.sha256.txt`: OK). Downloaded and extracted into scratch only, not installed.
- Image: `ubuntu-24.04-server-cloudimg-amd64.img`, SHA-256
  `04e8f2461a16a44e78a370284471f29616cdd9baf1893df25807b71f985b6c94` (matches the earlier run). SHA256SUMS
  verified with `gpgv --keyring /usr/share/keyrings/ubuntu-cloudimage-keyring.gpg` against SHA256SUMS.gpg, then
  `sha256sum -c`: OK. The raw root partition (p1, ext4, `cloudimg-rootfs`, 2.5 GiB) was cut out with `dd`; the
  image was deleted afterwards.
- `qemu-img` (for qcow2 to raw only; not run as a VMM) came from `apt-get download` + `dpkg-deb -x` into scratch:
  qemu-utils 1:8.2.2+ds-0ubuntu1.20 `38bed91d...32d5`, libaio1t64 `433212b3...6a19`, libfdt1 `274d20df...76eb96a`
  (full hashes as recorded in PERSISTENT_UBUNTU_GUEST_RESULTS.md), liburing2 `c2aef62a...b7a0`.

## Guest kernel (used result): Firecracker CI 6.1.102

- Source: Firecracker's CI guest-kernel artifact, `https://s3.amazonaws.com/spec.ccfc.min/firecracker-ci/v1.10/x86_64/vmlinux-6.1.102`
  (Last-Modified 2024-11-05; ELF vmlinux, 40,774,472 B). Version 6.1.102 (a 6.1 series kernel; Firecracker supports 5.10 and 6.1 guest kernels).
- SHA-256 `49ba99a5299444ac59dda2efc3569cc2d58a5d72ea6475a6bfc37aa0bf322e54`. No upstream SHA-256 was published
  (the `.sha256` object returned 404); only an S3 multipart ETag exists, so integrity is HTTPS transport only. Gap.
- Config `vmlinux-6.1.102.config`, SHA-256 `6d09ac0e4ecfc14220aff063f3804cf5bd2d455cd3b41693f789b6243d2f4e3a`.
  Found (all built in, `=y`): VIRTIO_MMIO, VIRTIO_BLK, EXT4_FS, VSOCKETS, VIRTIO_VSOCKETS, VIRTIO_VSOCKETS_COMMON,
  DEVTMPFS, SERIAL_8250_CONSOLE, CGROUPS, FHANDLE, SECCOMP, AUTOFS_FS, INOTIFY_USER. `CONFIG_VIRTIO_MMIO_CMDLINE_DEVICES`
  was not listed in the config; the devices were nevertheless discovered (boot worked), mechanism not investigated.
- No initrd. The image's 6.8 modules are absent for this kernel (`/lib/modules/6.1.102` missing), so the guest's
  `modprobe vmw_vsock_virtio_transport` failed harmlessly (vsock is built in). `multipathd.service` failed in the guest
  (cause not investigated); the guest therefore reported `running=degraded`, with `multi-user.target` active.

## Firecracker config outline (identical for both boots)

Started as `firecracker --api-sock <scratch>/fc.sock --config-file <json> --log-path <log> --level Info`
(no `--no-seccomp`, no jailer). API socket is a unix socket in scratch; it was not otherwise used.

- boot-source: `kernel_image_path` = vmlinux 6.1.102; `boot_args` = `console=ttyS0 reboot=k panic=1 pci=off root=/dev/vda rw
  fstab=no cloud-init=disabled relay_lab=<1|2> relay_exp=<expected marker sha256>`
  (`fstab=no` avoids the image's LABEL=UEFI/BOOT mounts; `pci=off` carried over from the earlier boot check).
- drives: one `rootfs`, root device, read-write, `cache_type` Writeback, `io_engine` Sync.
- machine-config: 1 vCPU, 1024 MiB, smt false.
- vsock: `guest_cid` 3, `uds_path` in scratch.

Launched with `systemd-run --user`: `MemoryMax=1.2G` (read back 1288486912), `TasksMax=256` (pids.max 256),
`CPUQuota=100%` (cpu.max 100000 100000), `RuntimeMaxSec=900`, `KillMode=control-group`, `TimeoutStopSec=10`,
`StandardOutput=file:<serial log>`. Serial cap of 5 MiB was enforced by the 0.2 s watchdog, not by systemd
(`LimitFSIZE` would have capped writes to the disk image too); it never tripped (max 54 KB).

Guest preparation (debugfs on the root image as the relay user, no root, no cloud-init): added `/usr/local/sbin/relay-lab.sh`,
`/usr/local/sbin/relay-vsock.py`, `/etc/systemd/system/relay-lab.service` (enabled via symlink in `multi-user.target.wants`),
`/etc/cloud/cloud-init.disabled`, masked `systemd-networkd-wait-online.service` (symlink to /dev/null); uid/gid set to 0;
`e2fsck -fn` clean afterwards. The service writes the marker (boot 1) or verifies it (boot 2), starts a
Python AF_VSOCK listener on port 5000, waits for the host round trip, `sync`s, and runs `systemctl reboot --no-block`.
Host-side watchdog (0.2 s): MemAvailable < 1 GiB, free disk < 10 GiB, health != 401 (every ~1 s), MainPID change, global
`oom_kill` change, serial > 5 MiB, wall > 400 s. None tripped.

## Per-boot results (6.1.102 kernel)

| | Boot 1 | Boot 2 |
| --- | --- | --- |
| Ready (serial shows multi-user active, from unit launch, ~0.2 s sampling) | 40.8 s (guest uptime 39.87 s) | 7.9 s (guest uptime 6.97 s) |
| `multi-user.target` | active (system `degraded`: multipathd) | active (degraded: multipathd) |
| Root | `/dev/vda ext4 rw`, PID 1 `/usr/lib/systemd/systemd`, kernel 6.1.102 | same |
| Marker | written and `sync`ed: `a0544c4b...3660b67` | read: `a0544c4b...3660b67`, `RELAY_GUEST_MARKER_MATCH` |
| vsock round trip | host sent `ping-from-host-...`, guest saw peer `(2, ...)`, host got `pong:<same>` | same |
| Shutdown | `systemctl reboot`, `reboot: Restarting system` (reboot=k), Firecracker "exiting successfully. exit_code=0" | same |
| Unit result / Firecracker exit | Result=success, ExecMainStatus 0, rc file 0 | same |
| Wall time | 45.7 s | 40.5 s |
| cgroup `memory.peak` (sampled) | 315,133,952 B | 301,629,440 B |
| `pids.peak` | 5 | 5 |
| Serial size | 49,966 B | 54,182 B |
| Firecracker log warn/error lines | none (7-8 info lines) | none |
| Disk SHA-256 before | `4b9e4e3e...48a9` | `cdf32306...e4187` |
| Disk SHA-256 after | `cdf32306...e4187` | `6416a712...cba5` |

Marker comparison: host-computed expected `a0544c4b2d468a96033f29446278efa9209c878a4a6caf438aca823813660b67` (of
`RELAY_FC_MARKER_1 boot1\n`) equals the boot 1 guest write hash and the boot 2 guest read hash, from a new
Firecracker process on the same disk. Boot 2's starting disk hash equals boot 1's ending hash. Host `grep -a -c` on
the raw root image finds the marker string (2 matching lines) after each boot.

The shutdown wall time (about 5 s of guest shutdown after reboot) is included in wall time; ready time is to multi-user only.
Boot 1 is slow (40.8 s) and boot 2 fast (7.9 s). The 6.8 attempt showed the same pattern (46.0 s then 11.7 s). The cause was
not verified; first-boot work in the image (for example key generation or one-time services) is a guess. I did not capture
the guest's boot timing before cleanup.

## Before / after

| Check | Before | After |
| --- | --- | --- |
| `relay-pwa` | active, MainPID 428640, NRestarts 0 | active, MainPID 428640, NRestarts 0 |
| Loopback health | 401 | 401 (also 401 after each boot) |
| MemAvailable | 3,303,148 kB (start of session) | 3,317,376 kB |
| Free disk (home) | 59,633 MiB | 59,633 MiB (57,859 MiB with scratch present) |
| global `oom_kill` | 0 | 0 |
| Transient `rl-*` units | none | none |
| firecracker processes | none | none |
| Scratch dir, image, raw disk, kernels, helper scripts | created | all removed |

## Discarded attempt: Ubuntu 6.8.0-147 guest kernel (not used for the result)

Run first, before the 6.1 requirement. Same image, config, limits and procedure, with the image's own
`/vmlinuz-6.8.0-147-generic` (SHA-256 `41ba36d860aa0b0cd995f4ca8856d80249b244577e704929b55be13fbd1ebd2f`, same as the host
kernel hash recorded earlier), decompressed to an ELF vmlinux with a small Python script
(SHA-256 `cb22d43a56a80275a27170ba95c107293ca3c64fa4d13db9144e666a6a66257f`; the stock `extract-vmlinux` failed because
`readelf` is not installed). Config from the image: VIRTIO_MMIO=y, VIRTIO_MMIO_CMDLINE_DEVICES=y, VIRTIO_BLK=y, EXT4_FS=y,
VSOCKETS=m, VIRTIO_VSOCKETS=m (loaded by `modprobe` in the guest). Outcome: PASS, ready 46.0 s / 11.7 s, memory.peak
474,615,808 / 479,936,512 B, markers matched, vsock ok, Firecracker exit 0 both times, no warnings. Not a supported guest
kernel for Firecracker, so this is recorded only as history. Its disk was discarded and a fresh image-derived disk was used for 6.1.

## Failures and problems encountered

- No gate failure in the 6.1 run and no watchdog trips.
- Stock `extract-vmlinux` failed (missing `readelf`); replaced with a Python decompressor (6.8 attempt only, ~3 min).
- `systemd-run --user --wait` does not show a unit's stdout; had to use `-P` or read files (~2 min).
- `multipathd.service` fails under the 6.1 kernel; system state `degraded`. Not investigated; cosmetic for this gate.
- The `modprobe` line in the guest script fails under 6.1 (modules absent); harmless since vsock is built in.
- No upstream SHA-256 for the 6.1.102 kernel artifact (see above).

## What this does not prove

- No network at all: no tap, no netns, no guest interface, no outbound access, no preview or SSH handoff.
- No jailer, no seccomp customisation (default seccomp only); no isolation or security qualification, no escape,
  credential or permission testing; the VMM ran as the unprivileged user under a user cgroup.
- No Relay services, no Codex, no git or node workload, no cloud-init provisioning (it was disabled and the image edited).
- No load, no I/O performance, no capacity sizing; ready times are 0.2 s samples, not a benchmark, and memory peaks are sampled.
- Persistence covers two clean reboots on one raw disk on the host filesystem with `cache_type` Writeback; it does not cover
  crash or unclean power loss, snapshots, resize or the image's GRUB/UEFI boot path.
- The 6.1.102 kernel is Firecracker's CI artifact fetched over HTTPS without a published checksum; a locally built or
  independently verified kernel is not covered. The Ubuntu 24.04 userspace (a 6.8 kernel era userspace) on a 6.1 kernel
  worked here, but that combination is not covered by any support statement I verified.
- The vsock check is a single ping/pong from the host to a Python listener in the guest, not a throughput or reconnect test.

## Friction log

| Step | Time lost | Fix idea |
| --- | --- | --- |
| Convert qcow2 to raw without qemu-img on the host | ~3 min | Keep a pinned qemu-utils package hash in the lab script, or publish a raw rootfs artifact. |
| Ubuntu vmlinuz is a compressed bzImage; Firecracker needs ELF; `extract-vmlinux` needs `readelf` | ~3 min | Use the Firecracker CI kernel (ELF) directly, as the final run did. |
| Image's 6.8 modules do not match the 6.1 kernel; vsock transport as module under 6.8 | ~2 min | Use a kernel with built-in virtio/vsock; drop the module step. |
| Debugfs-only guest edits (modes, owners, symlinks, mask) are manual and easy to get wrong | ~5 min | Build a reusable prepared rootfs once (or use a cloud-init seed via a second drive) instead of editing per run. |
| Serial cap of 5 MiB cannot use `LimitFSIZE` because the VMM also writes the disk image | ~2 min | Pipe serial through a size-limiting reader, or use a separate cgroup file-size control. |
| `systemd-run --user` unit output hidden unless `-P`; unit vanishes after exit so exit codes must be saved by a wrapper | ~3 min | Use a wrapper that writes the exit code (as done) and keep logs in scratch. |
| Switching kernel after 6.8 boots forced rebuild of the disk | ~4 min | Decide the kernel before building the disk. |
| First boot is ~40 s vs ~8 s later; cause unknown | not resolved | Capture `systemd-analyze blame` in the guest and pre-bake first-boot work into the image. |
