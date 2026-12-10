# Persistent raw disk restart check - 2026-12-06

Step 1 of the managed-beta runtime experiment: show that a QEMU/KVM guest with a
raw scratch disk keeps a marker across a stop and restart, and that cleanup is
complete. Run on the existing Relay VM (`relay-do-v0`) as the unprivileged `relay`
user. No package was installed, no sudo, no module loaded, nothing under /etc or
/opt changed, and `relay-pwa` was not touched.

**Result: PASS** (on the third attempt; the two earlier attempts were fixture
bugs, described under "Failures and limits").

## Environment

- VM kernel: `6.8.0-147-generic` (the earlier lab used 6.8.0-151; this is
  recorded as the kernel for this run, not a mismatch). The guest kernel was the
  Ubuntu `linux-image-6.8.0-147-generic=6.8.0-147.147` bzImage, matching the host.
- 2 vCPU, about 3.2 GiB available RAM, about 58 GiB free disk, `/dev/kvm` present
  (user is in group `kvm`), `ulimit -n` 1024 (left unchanged).
- QEMU 8.2.2 (`qemu-system-x86=1:8.2.2+ds-0ubuntu1.20`) and SeaBIOS 1.16.3-2
  from Ubuntu packages, downloaded with `apt-get download` and extracted with
  `dpkg-deb -x` into scratch. Not installed. apt verifies against its
  authenticated indexes.
- Guest: 1 vCPU, 256 MiB, `-accel kvm -cpu host -nodefaults -nic none -display none
  -serial stdio -monitor none -no-reboot`, one `-drive format=raw,if=virtio`.
  Static host BusyBox (`/usr/bin/busybox`) initramfs. No NIC, no listening port.

## Artifacts and checksums (SHA-256)

| Artifact | SHA-256 |
| --- | --- |
| `qemu-system-x86_1:8.2.2+ds-0ubuntu1.20_amd64.deb` | `bb68e70dd706a929e517d6439a4b330728f4e48aec5a100a8d6fd8eebf102a9e` (matches the value recorded in RUNTIME_LAB_RESULTS.md) |
| `linux-image-6.8.0-147-generic_6.8.0-147.147_amd64.deb` | `08432502e565a8a3b4ab13bd8b01788a0a83c9398c8a1e9350f1225991bc4fbb` |
| extracted `boot/vmlinuz-6.8.0-147-generic` | `41ba36d860aa0b0cd995f4ca8856d80249b244577e704929b55be13fbd1ebd2f` (no recorded value; the recorded bzImage hash is for -151) |
| `qemu-system-common` | `829158405b08173620ab323508815310d130eb3627b21eb1941dc4be6b24e9ec` |
| `qemu-system-data` | `8ab5e5d7d35b9babe2661b7b02cf52ba3c97c7a389aeae938b952cdaf12a227b` |
| `seabios_1.16.3-2_all.deb` | `cac4e59a66c834d19cae751c22ab3a0391c22f78010fd11aa2e3fe630e6bc0e0` |
| `libaio1t64` | `433212b33e26d424605c01cec1de33b63f2cc12870987b4cb7b3625baba66a19` |
| `libdaxctl1` | `c6629b49c79343fb11ae404aeaa3156f051168da6c6d3d9d8d516acd94705061` |
| `libfdt1` | `274d20dfab9d6b216b5de85446a93f6ce5b2cd82c847b8dfdc508577f76eb96a` |
| `libibverbs1` | `8489558105ee1d1c65ae6e0f1bac0e9b15f314a68f106ee9a63c89821242bd8e` |
| `libndctl6` | `4eab53588a8fa9e3192635e118c2d91bc069cde46a4a3785c77a0bb1ae001d02` |
| `libpixman-1-0` | `d9c2931c4c424615eeab9dd5ae08bfc608b84e803c1d3ccddf319270db213421` |
| `libpmem1` | `8f1be1cc834a98f0cf5c0950153f7f939a0c2c92095e98cd7bb40c752c545c1b` |
| `librdmacm1t64` | `7b7cc2fa16564bf301751b43d05d16f0846288b080d9a25a92a691d0df33fc68` |
| `libslirp0` | `4efa2d1c509de4d10fe965e86a3d864bf542996caf476d9111fd882c73857164` |
| `liburing2` | `c2aef62accee92a06263c3ad4ef46132c13e409b54296c44792a20491830a7b0` |
| host `/usr/bin/busybox` | `dbac288c29ba568459550a2da9e7ae0ded6b1fc728ee9fad3044c44e62d6ac14` |
| generated initramfs | varies per build (cpio embeds mtimes); `d5a978f9...8e12` for attempt 2. The hash for the passing attempt 3 was not captured (my output filter dropped it). |

Package hashes were identical across all three attempts. Only the QEMU package
had a previously recorded hash; the kernel differs by design.

## Commands, in outline

1. Preflight snapshot (controller MainPID/state/NRestarts, `curl` of
   127.0.0.1:4388 expecting 401, MemAvailable, free disk, `oom_kill`, units, qemu
   processes, fd limit). Confirmed `systemd-run --user` works without privileges.
2. `mkdir -m 700 ~/relay-lab-scratch-<UTC timestamp>`.
3. Acquire step in a transient user unit: `apt-get download` the pinned packages,
   `sha256sum`, `dpkg-deb -x` into scratch, copy host busybox into a root tree, write
   `/init`, `find | cpio -H newc | gzip` into `initramfs.gz`, `truncate -s 64M disk.raw`.
4. Each stage ran as `systemd-run --user` with `MemoryMax=512M`, `MemoryHigh=480M`,
   `TasksMax=64`, `RuntimeMaxSec=300`, `TimeoutStopSec=5`, `KillMode=control-group`,
   `CPUQuota=75%`, plus `ulimit -f`. Cgroup limits were read back and matched
   (`mem.max` 536870912, `mem.high` 503316480, `pids.max` 64, `cpu.max` 75000 100000).
5. A watchdog sampled about every 0.2 s: MemAvailable < 1 GiB, controller health != 401,
   controller PID change, global `oom_kill` change, scratch > 1 GiB, and a 90 s
   ready timeout. Any breach would stop the exact unit and abort. None tripped.
6. Boot 1 (`lab_mode=1`): guest mounts proc/sys/dev, prints `RELAY_GUEST_READY`,
   finds `/dev/vda` (131072 sectors), runs BusyBox `mke2fs`, mounts it (ext4
   driver), writes `marker1` containing `RELAY_PERSIST_MARKER_1 boot1`, prints its
   SHA-256, `sync`, `umount`, `poweroff -f`.
7. Unit stops. Boot 2 (`lab_mode=2`, same `disk.raw`, expected hash passed on
   the kernel command line): mounts, hashes `marker1`, compares, writes `marker2`,
   `sync`, `umount`, powers off.
8. Host-side independent check: `grep -a` of the raw disk image for the marker
   strings and `sha256sum` of the disk after each boot.
9. Cleanup trap: stop the unit, `reset-failed`, `rm -rf` the scratch directory, final snapshot.

## Per-boot results (passing run, attempt 3)

| | Boot 1 | Boot 2 |
| --- | --- | --- |
| Ready time (`RELAY_GUEST_READY`, from unit launch, about 0.2 s sampling) | 3.49 s | 3.24 s |
| Unit wall time | 3.8 s | 3.6 s |
| QEMU exit / unit result | Result=success, ExecMainStatus=0 | Result=success, ExecMainStatus=0 |
| cgroup `memory.peak` (sampled while active) | 170,401,792 B | 168,001,536 B |
| `pids.peak` | 10 | 5 |
| Guest-reported marker1 SHA-256 | `9bb48f35...f31e` | `9bb48f35...f31e` |
| Guest verdict | wrote marker1 | `GUEST_MARKER1_MATCH` |
| Disk image SHA-256 after boot | `47cf7ce6dd295cf8e3fcb192bd260a3baf6bb6902c48834477bab0085d42183b` | `000c8ff48261fb8d8c517aa9ab79b3bd24d9e63901696ad56e1766151e19e2b5` |
| Host raw-disk grep | `RELAY_PERSIST_MARKER_1 boot1` | markers 1 and 2 |

Full marker1 hash: `9bb48f350700008a39e6ded7df7b2fa25c9fd82153dce7973dfcf93b6c51f31e`.
The host computed the same value from `printf 'RELAY_PERSIST_MARKER_1 boot1\n' | sha256sum`
before boot 1; the guest's boot-1 hash, boot-2 re-read hash and the host-side
expectation are all identical. Boot 2 listed `lost+found marker1 marker2`
(`marker2` SHA-256 `33d4d5ead5aa331c3870b4b4820171047e03d6bbd5dc81287cbe81fe5c23aaef`).
The initial blank 64 MiB sparse disk hash was `3b6a07d0...1351`; it changed after
each boot as expected. Acquire step peaked at 139 MB cgroup memory in about 6 s.

## Before / after checks

| Check | Before | After |
| --- | --- | --- |
| Controller `relay-pwa` | active, MainPID 428640, NRestarts 0 | active, MainPID 428640, NRestarts 0 |
| Loopback health | 401 | 401 |
| MemAvailable | 3,361,708 kiB | 3,362,656 kiB (low point during boots about 3.19 GB, never near 1 GiB) |
| Free disk (home) | 59,678 MiB | 59,678 MiB (59,555 MiB with scratch present) |
| `oom_kill` | 0 | 0 |
| Lab transient units | 0 | 0 (unit inactive, `reset-failed` run) |
| qemu processes | 0 | 0 |
| Scratch dir `~/relay-lab-scratch-*` | created | removed |
| Helper script `~/.pd-run.sh` | uploaded | removed |
| fd limit | 1024 | 1024 |

## Failures and limits encountered

- Attempt 1 was a fixture bug: the initramfs lacked `/proc`, `/sys` and `/dev`
  mountpoints, so the guest could not mount anything (kernel booted and powered
  off cleanly, nothing was written). My harness wrongly reported `FAIL=0`
  because it only judged the unit's exit status. It was fixed to require guest
  output (`RELAY_GUEST_DONE`, no mount errors, marker match on boot 2).
- Attempt 2: boot 1 actually worked (marker written, visible on the raw disk), but my new
  guest check false-positived on the word "failed" appearing in kernel log lines,
  so the run stopped after boot 1. The pattern was narrowed to guest-originated lines.
  All attempts cleaned up fully (scratch removed, no unit, controller unchanged).
- Attempt 3 is the reported pass. The disk image was recreated in each attempt, so
  persistence is shown only across the two boots of attempt 3.
- `systemctl --user show` reported `MemoryPeak=[not set]` and `CPUUsageNSec=[not set]`
  for the user unit; peaks come from sampling `memory.peak`/`pids.peak` in the
  cgroup directory. CPU usage was not captured.
- The kernel journal was not inspected (unprivileged); the global `oom_kill`
  counter is the only OOM evidence.
- The watchdog was not fault-injected.
- No hard limit was hit; no step was worked around. Kernel is -147 rather than
  the earlier -151, as expected.

## What this does not prove

- It is not Ubuntu or systemd inside the guest: it is a static BusyBox initramfs
  with a 6.8.0-147 kernel and no init system.
- It is not a Relay workload: no Relay, Codex, git, node, phone or preview.
- It is not security qualification: no isolation, filesystem, credential or
  revocation testing; the VMM ran as the unprivileged host user under a cgroup
  with no further sandboxing review.
- No network at all (`-nic none`), and no persistence beyond one 64 MiB raw disk
  file on the host filesystem across two clean guest shutdowns. It does not test
  crash or unclean power loss, larger disks, snapshots, concurrent guests, or I/O
  performance.
- Memory peaks are sampled, include QEMU, and are not a sizing or two-developer
  admission budget. Ready times are about 0.2 s samples from unit launch, not a benchmark.
