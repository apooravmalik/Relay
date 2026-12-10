# Persistent Ubuntu 24.04 (systemd) guest restart check - 2026-12-06

Step 2 of the managed-beta runtime experiment: boot a real Ubuntu 24.04 root
filesystem with systemd from a persistent disk under QEMU/KVM, reach
`multi-user.target`, keep a marker across a clean poweroff and restart, and clean
up fully. Run on `relay-do-v0` as the unprivileged `relay` user. No apt install,
no dpkg -i, no sudo, no modprobe, nothing under /etc or /opt on the host, no
change to the Relay release directory, `relay-pwa` untouched.

**Result: PASS** on the first full attempt. No check failed.

## Environment

- VM kernel `6.8.0-147-generic`, 2 vCPU, about 3.2 GiB available RAM, about 58 GiB
  free disk, `/dev/kvm` usable, `ulimit -n` 1024 (unchanged).
- Guest: 1 vCPU, 512 MiB RAM, `-accel kvm -cpu host -nodefaults -nic none -display none
  -serial file:... -monitor none -no-reboot`, one `-drive format=raw,if=virtio`. No NIC, no listening port.
- Each QEMU run was a `systemd-run --user` unit: `MemoryMax=1G`, `MemoryHigh=960M`,
  `TasksMax=256`, `RuntimeMaxSec=600`, `KillMode=control-group`, `CPUQuota=100%`,
  `TimeoutStopSec=5`. Read back from the cgroup: memory.max 1073741824, memory.high
  1006632960, pids.max 256, cpu.max 100000 100000.
- A watchdog sampled about every 0.2 s: MemAvailable < 1 GiB, free disk < 10 GiB,
  health != 401, global `oom_kill` change, serial log > 5 MB, wall > 300 s. None tripped.

## Image and artifacts (SHA-256)

Image: official `ubuntu-24.04-server-cloudimg-amd64.img` (qcow2, 593 MiB, virtual 3.5 GiB, Ubuntu 24.04.5 LTS)
from `https://cloud-images.ubuntu.com/releases/noble/release/`.

- Image SHA-256: `04e8f2461a16a44e78a370284471f29616cdd9baf1893df25807b71f985b6c94`
  (`sha256sum -c` against the published `SHA256SUMS`: OK).
- `SHA256SUMS` / `SHA256SUMS.gpg` checked with `gpgv --keyring /usr/share/keyrings/ubuntu-cloudimage-keyring.gpg`:
  Good signature from "UEC Image Automatic Signing Key <cdimage@ubuntu.com>", key
  `D2EB44626FDDC30B513D5BB71A5D6C4C7DB87C81`, signed 2026-10-17. GPG check passed.
- Guest kernel: the image's own `/boot/vmlinuz-6.8.0-147-generic` (extracted from its boot
  partition), SHA-256 `41ba36d860aa0b0cd995f4ca8856d80249b244577e704929b55be13fbd1ebd2f`
  (identical to the host kernel hash recorded in PERSISTENT_DISK_RESULTS.md). No initrd.

QEMU artifacts (downloaded with `apt-get download`, extracted with `dpkg-deb -x`, not installed; QEMU 8.2.2):

| Artifact | SHA-256 |
| --- | --- |
| qemu-system-x86 1:8.2.2+ds-0ubuntu1.20 | `bb68e70dd706a929e517d6439a4b330728f4e48aec5a100a8d6fd8eebf102a9e` (matches prior records) |
| qemu-system-common | `829158405b08173620ab323508815310d130eb3627b21eb1941dc4be6b24e9ec` |
| qemu-system-data | `8ab5e5d7d35b9babe2661b7b02cf52ba3c97c7a389aeae938b952cdaf12a227b` |
| qemu-utils (for `qemu-img`, new this step) | `38bed91d5a7f8b1f007234bf49e0c855bbb3d72a778a76feca93da0cb3ce32d5` |
| seabios 1.16.3-2 | `cac4e59a66c834d19cae751c22ab3a0391c22f78010fd11aa2e3fe630e6bc0e0` |
| libaio1t64 | `433212b33e26d424605c01cec1de33b63f2cc12870987b4cb7b3625baba66a19` |
| libdaxctl1 | `c6629b49c79343fb11ae404aeaa3156f051168da6c6d3d9d8d516acd94705061` |
| libfdt1 | `274d20dfab9d6b216b5de85446a93f6ce5b2cd82c847b8dfdc508577f76eb96a` |
| libibverbs1 | `8489558105ee1d1c65ae6e0f1bac0e9b15f314a68f106ee9a63c89821242bd8e` |
| libndctl6 | `4eab53588a8fa9e3192635e118c2d91bc069cde46a4a3785c77a0bb1ae001d02` |
| libpixman-1-0 | `d9c2931c4c424615eeab9dd5ae08bfc608b84e803c1d3ccddf319270db213421` |
| libpmem1 | `8f1be1cc834a98f0cf5c0950153f7f939a0c2c92095e98cd7bb40c752c545c1b` |
| librdmacm1t64 | `7b7cc2fa16564bf301751b43d05d16f0846288b080d9a25a92a691d0df33fc68` |
| libslirp0 | `4efa2d1c509de4d10fe965e86a3d864bf542996caf476d9111fd882c73857164` |
| liburing2 | `c2aef62accee92a06263c3ad4ef46132c13e409b54296c44792a20491830a7b0` |

All package hashes that were recorded in the previous step are identical. The verified image was
deleted with the scratch directory; it was not kept anywhere.

## Commands, in outline

1. Preflight: controller MainPID 428640 active, health 401, MemAvailable 3,340,584 kB, free disk
   59,678 MiB, `/dev/kvm` present, keyring present, no qemu installed.
2. `mkdir -m 700 ~/relay-lab-ubuntu-<UTC timestamp>`. Acquire step in a limited transient unit:
   `curl` SHA256SUMS + .gpg + image, `gpgv`, `sha256sum -c`, `apt-get download` the pinned QEMU
   packages, `sha256sum`, `dpkg-deb -x` into scratch.
3. Prep (each as a limited transient unit, no root): `qemu-img convert -O raw` to a sparse 3.5 GiB file;
   `sfdisk -d`; `dd conv=sparse` out the root partition (p1, 2.5 GiB, label `cloudimg-rootfs`, ext4) as
   `root.img` and the boot partition (p16) as `boot.img`; deleted the full raw; `debugfs -R dump` of the
   kernel from `boot.img`.
4. Without cloud-init and without root: used `debugfs -w` on `root.img` (userspace, as the relay user) to add
   `/usr/local/sbin/relay-lab.sh`, `/etc/systemd/system/relay-lab.service` (oneshot,
   `After=multi-user.target`, `WantedBy=multi-user.target`, enabled by symlink) and
   `/etc/cloud/cloud-init.disabled`, setting owner to uid/gid 0. `e2fsck -fn` clean afterwards. This edits
   the guest image only, not the host. Root disk hash before boot 1:
   `7d29670e69dafc4937e3abc21b6393022b13bb8dc26f9a7068f6d273d7423beb`.
5. Boot: QEMU with `-kernel vmlinuz` and cmdline `console=ttyS0 root=/dev/vda rw fstab=no cloud-init=disabled
   reboot=k panic=1 relay_lab=<1|2> relay_exp=<expected marker sha256>`. `fstab=no` avoids the image's
   `LABEL=UEFI` and `LABEL=BOOT` mounts, whose partitions are not attached. The guest service prints
   `RELAY_GUEST_*` lines, and `systemctl poweroff --no-block` ends the guest. Serial goes to a file.
6. Host watchdog as above. Cleanup: stop and reset-failed units, `rm -rf` scratch and the helper scripts.

## Per-boot results

| | Boot 1 | Boot 2 |
| --- | --- | --- |
| Ready time (`RELAY_GUEST_MULTIUSER` seen in serial, from unit launch, about 0.2 s sampling) | 128.4 s (guest uptime 126.76 s) | 127.8 s (guest uptime 125.69 s) |
| Guest reported `multi-user.target` | `active` | `active` |
| Unit wall time | 130.7 s | 129.7 s |
| QEMU result | Result=success, ExecMainStatus=0 | Result=success, ExecMainStatus=0 |
| Poweroff | clean systemd shutdown, "Reached target poweroff.target", "reboot: Power down" | same |
| cgroup `memory.peak` (sampled) | 629,297,152 B | 560,427,008 B |
| `pids.peak` | 8 | 12 |
| Serial log size | 87,933 B | 87,642 B |
| Disk SHA-256 after boot | `6cf0417e20b724809cf69aad880fb04f047e093c19457d103b3c8c3d83b24d73` | `f756c750f29b6b8c18c333004fb48d1ab57478b7a8d9de4b88997da561c0d55f` |
| Guest | Ubuntu 24.04.5 LTS, kernel 6.8.0-147-generic, PID 1 `/usr/lib/systemd/systemd`, root `/dev/vda ext4 rw` | same |

Boot 1 did not need guest first-boot tasks that were visible: `/var/lib/cloud` was empty, the machine-id was
already set, and cloud-init was disabled on the kernel command line, so no cloud-init first-boot run
was exercised. The only failed unit in both boots was `systemd-networkd-wait-online.service`.

## Marker hash comparison

- Marker: `/var/lib/relay-lab-marker`, content `RELAY_UBUNTU_MARKER_1 boot1\n`.
- Host-computed expected SHA-256 (`printf | sha256sum`): `791c5e61b63c0290131a1aafc528e8eee08234aeb6eb33e8cd71fffb60f4e15c`.
- Boot 1 guest write, after `sync`: `791c5e61b63c0290131a1aafc528e8eee08234aeb6eb33e8cd71fffb60f4e15c`.
- Boot 2 guest read of the same disk after a full guest stop and new QEMU process:
  `791c5e61...e15c`, content `RELAY_UBUNTU_MARKER_1 boot1`, `RELAY_GUEST_MARKER_MATCH`. The three values are identical.
- The host-side `grep -a` of the raw root image found the marker string (4 matching lines; the extra matches are
  likely the guest journal echoing it, not checked), so the persistence is on the disk image, not in guest memory.

## Before / after checks

| Check | Before | After |
| --- | --- | --- |
| `relay-pwa` | active, MainPID 428640 | active, MainPID 428640, NRestarts 0 |
| Loopback health | 401 | 401 (also 401 after each boot) |
| MemAvailable | 3,340,584 kB | 3,350,804 kB |
| Free disk (home) | 59,678 MiB | 59,678 MiB (57,183 MiB with scratch present, scratch 2.5 GiB) |
| `oom_kill` | 0 | 0 |
| Transient units `rl-*` | none | none |
| qemu processes | none | none |
| Scratch dir and helper scripts | created | removed |

## Failures and limits encountered

- No check failed and no retry was needed. No hard limit was hit and none was worked around.
- Both boots took about 127 s to reach multi-user. The log shows `systemd-networkd-wait-online.service`
  failed in both. The likely cause is its roughly 120 s wait for a network that does not exist
  (`-nic none`). I did not capture the unit's own log lines before the scratch was deleted, so this is an inference,
  not a verified cause. Without that wait the boot is expected to be a few seconds, but that was not measured.
- Guest memory was 512 MiB, not the 256 MiB of the earlier step. The 560-629 MB peak includes QEMU, the page cache
  for the 2.5 GiB disk file and the guest's 512 MiB, all inside the 1 GiB cap.
- `systemctl --user show` reports no memory peak for the unit, so peaks are sampled from the cgroup `memory.peak`.
- The host kernel journal is not readable unprivileged; global `oom_kill` is the only OOM evidence.
- The watchdog was not fault-injected. The disk used `cache=writeback`; no host-side `fsync` guarantee was tested.
- The image's `fstab` was bypassed (`fstab=no`) and the image's own initrd, GRUB and UEFI path were not used. Only the
  root partition was booted; the boot and EFI partitions were not attached.

## What this does not prove

- No Relay install, no Codex, no git or node workload.
- No phone, preview link, or SSH handoff; the guest has no network at all.
- No multi-tenant isolation, no two-guest isolation, no load or I/O performance test, and no capacity sizing.
- Not security qualification: no escape, credential, filesystem-permission, or revocation testing; the VMM ran as the
  unprivileged host user under a cgroup only.
- Not a cloud-init flow: cloud-init was disabled and the guest was prepared by editing the image. Real provisioning
  (users, keys, first-boot tasks) is untested.
- Persistence covers two clean poweroffs on one raw disk copy on the host filesystem. It does not cover crash or
  unclean power loss, snapshots, resizing, or the original GRUB/UEFI boot path.
- Ready times are about 0.2 s samples from unit launch, dominated by a probable network-wait timeout, and are not a benchmark.
