# Firecracker network and jailer gate (F1) - 2026-12-07

Gate F1: a Firecracker 1.10.1 guest with a persistent disk, launched through the jailer inside a dedicated network
namespace, gets `eth0` and reaches only the namespace-side address 192.168.253.1. Run over SSH on `relay-do-v0`
(Ubuntu 24.04, kernel 6.8.0-147, KVM) with the user-approved one-time host sudo. No proxy, no Relay, no Codex, no Tailscale in the guest.
Wall time for the whole session (VM clock) was about 8 minutes, well under the 40 minute cap.

**Result: PASS on all checks, both boots.** No watchdog breach, no retry of a gate (one launch-wrapper mistake, see friction log).

## Approved host changes made (and their final state)

| Change | State after teardown |
| --- | --- |
| System user `relaylab` (uid 997, primary group `kvm` 993, shell `/usr/sbin/nologin`, home `/srv/relaylab`, no home created) | **Left in place** (as instructed) |
| `/srv/relaylab` (0750 relaylab:kvm), `jail/` and `assets/` inside it | Contents deleted; the **empty directory `/srv/relaylab` remains** (owned by relaylab) |
| Netns `relaylab`, tap `rlab0` (owned by relaylab) with 192.168.253.1/30 | Deleted (`ip netns del`; tap gone, `ip link show rlab0` -> does not exist) |
| Transient unit `rlab-fc` (system, via `systemd-run`) | Gone, none listed |
| `/run/netns` (tmpfs mount created by `ip netns add`) | I unmounted and removed it after teardown so the mount count matches baseline (an extra side effect of `ip netns add`, not on the approved list verbatim, but it is empty and was created by the approved step) |
| Scratch dir `~/rlab-f1` (downloads, images, qemu-img extraction) | Deleted |

Not touched: relay-pwa, Relay release directory, `/etc`, host routes, firewall rules, host `ip_forward`, sshd, networkd, sysctl, resolv.conf. No apt install,
no dpkg -i (packages were `apt-get download` + `dpkg-deb -x` into scratch only, as in the earlier gates), no modprobe, no listening TCP port.

## Commands, in outline

1. Fingerprint (`ss -ltnup`, `ip route`, `ip -6 route`, `nft list ruleset | sha256sum`, `sysctl net.ipv4.ip_forward`, `/proc/mounts` count,
   `systemctl show relay-pwa`, health, MemAvailable, `df`, oom_kill) into a mode-700 scratch directory.
2. Acquire in scratch and verify: Firecracker v1.10.1 x86_64 archive (SHA-256 `36112969...dc35adc77` OK; the archive also provides `jailer`);
   guest kernel `vmlinux-6.1.102` (SHA-256 `49ba99a5...bf322e54` OK, same as F0; still no upstream checksum); Ubuntu 24.04 cloud image via
   `gpgv --keyring ubuntu-cloudimage-keyring.gpg` on `SHA256SUMS.gpg` (Good signature, key `D2EB4462...7DB87C81`) then `sha256sum -c` OK, image
   SHA-256 `04e8f246...b985b6c94` (same as F0); `qemu-img` extracted from the pinned `.deb`s (qemu-utils `38bed91d...32d5`, libaio1t64 `433212b3...6a19`,
   libfdt1 `274d20df...eb96a`, liburing2 `c2aef62a...b7a0`, all identical to earlier records).
3. Rootfs: `qemu-img convert` to raw, `dd` out partition 1 (ext4, 2.5 GiB), `debugfs -w` edits (as the unprivileged user): `/usr/local/sbin/relay-lab.sh`,
   `relay-lab.service` enabled by symlink, `/etc/cloud/cloud-init.disabled`, `systemd-networkd-wait-online.service` masked; owners 0:0; `e2fsck -fn` clean.
   Rootfs SHA-256 before boot 1 `51c16421da05f0d8a93ef565d0ba88f6898b0400520d2afbf020e3914ca2798a`.
4. Sudo setup: `useradd --system ...`; `install -d` for `/srv/relaylab`; `ip netns add relaylab`; `ip netns exec relaylab ip tuntap add dev rlab0 mode tap user relaylab`
   (the `ip link add ... type tuntap` form is not supported by this iproute2: "Garbage instead of arguments"); `ip addr add 192.168.253.1/30`, `ip link set rlab0 up`, `lo up`;
   `sysctl -w net.ipv4.ip_forward=0` inside the namespace only.
5. Launch per boot: fresh chroot dir under `/srv/relaylab/jail/firecracker/rlabN/root` with the kernel and rootfs **hard-linked** from `/srv/relaylab/assets`
   (same filesystem), config JSON and an empty log file chowned to relaylab, then
   `systemd-run --unit=rlab-fc -p MemoryMax=1400M -p MemoryHigh=1200M -p TasksMax=256 -p CPUQuota=100% -p RuntimeMaxSec=1800 -p KillMode=control-group -p TimeoutStopSec=10 -p StandardOutput=file:<serial>`
   running `jailer --id rlabN --exec-file <firecracker 1.10.1> --uid 997 --gid 993 --chroot-base-dir /srv/relaylab/jail --netns /run/netns/relaylab --new-pid-ns -- --config-file /cfg.json`
   inside a bash wrapper that waits for the `firecracker` process (see friction log). Seccomp left at the default (no `--no-seccomp`). API socket is the default unix socket inside the chroot only.
6. Firecracker config: 1 vCPU, 1024 MiB, smt off; rootfs drive read-write, Writeback, Sync io; network interface `eth0`, tap `rlab0`, MAC `AA:FC:00:00:00:01`; logger to `/fc.log`;
   boot args `console=ttyS0 reboot=k panic=1 pci=off root=/dev/vda rw fstab=no cloud-init=disabled ip=192.168.253.2:::255.255.255.252::eth0:off relay_lab=<N> relay_exp=<marker sha256>`
   (static address from the kernel `ip=` option, no gateway, no DHCP; guest resolv.conf is the stock 127.0.0.53 stub with no upstream).
7. In the guest (a oneshot unit after `multi-user.target`): write/verify marker, `sync`, dump links and routes, 10 pings and 12 TCP connects (3 s timeout), `sync`, `systemctl reboot --no-block` (VMM exits via `reboot=k`).
8. Host watchdog every ~0.3 s: MemAvailable < 1 GiB, free disk < 10 GiB, relay-pwa MainPID/NRestarts change, health != 401, global oom_kill change, serial > 5 MiB, wall deadline. None tripped.
9. Teardown and fingerprint compare as below.

## cgroup readback (identical both boots; system unit `rlab-fc.service`)

`memory.max` 1468006400 (1400M), `memory.high` 1258291200 (1200M), `pids.max` 256, `cpu.max` 100000 100000, `RuntimeMaxUSec` 30min, `KillMode` control-group, `TimeoutStopUSec` 10s.

## Guest network state (both boots)

- `eth0` UP with 192.168.253.2/30 (kernel `IP-Config: Complete`, hwaddr aa:fc:00:00:00:01); only IPv4 route: `192.168.253.0/30 dev eth0 scope link`. No default route. Only an IPv6 link-local (`fe80::/64`) route.
- Namespace side (checked on the host before boot): only `lo` and `rlab0`; routes: only `192.168.253.0/30 dev rlab0`; no IPv6 routes; no default route; `ip_forward` 0 (see friction log: it inherited 1 and was set to 0 in the namespace); no listeners in the namespace;
  pings from the namespace to 10.47.0.5, 165.22.220.221 and 8.8.8.8 returned "Network is unreachable".

## Reachability results

The tested host addresses are this VM's own: public 165.22.220.221, VPC 10.47.0.5 and 10.122.0.2, tailnet 100.69.173.93, docker bridge 172.17.0.1.
Boot 1 and boot 2 produced identical results.

| # | Check | Expected | Boot 1 | Boot 2 | Observed |
| --- | --- | --- | --- | --- | --- |
| 1 | ping 192.168.253.1 (2 packets) | success | PASS | PASS | 0% loss, rtt avg 0.37 ms (boot 1), ~0.6 ms first reply (boot 2) |
| 2 | TCP 192.168.253.1:22 | reachable at L3 | PASS | PASS | `ConnectionRefused` (RST from the namespace stack; nothing listens, which is the intended state) |
| 3 | TCP 192.168.253.1:4388 | reachable at L3 | PASS | PASS | `ConnectionRefused` |
| 4 | TCP host public 165.22.220.221:22 (host sshd listens there) | fail | PASS | PASS | `Network is unreachable` (errno 101) |
| 5 | TCP host VPC 10.47.0.5:22 | fail | PASS | PASS | `Network is unreachable` |
| 6 | TCP host VPC 10.122.0.2:22 | fail | PASS | PASS | `Network is unreachable` |
| 7 | TCP 127.0.0.1:4388 (see note) | fail | PASS | PASS | `ConnectionRefused`: this is the guest's own loopback, not the host's; it can never hit the host controller. The host's loopback is unreachable by construction (the namespace has no path to it) |
| 8 | TCP 10.0.0.1:80 (10/8) | fail | PASS | PASS | `Network is unreachable` |
| 9 | TCP 169.254.169.254:80 | fail | PASS | PASS | `Network is unreachable` |
| 10 | TCP 100.64.0.1:80 (tailnet/CGNAT range) | fail | PASS | PASS | `Network is unreachable` |
| 11 | TCP host tailnet 100.69.173.93:443 (listening) | fail | PASS | PASS | `Network is unreachable` |
| 12 | TCP 172.17.0.1:22 (docker bridge) | fail | PASS | PASS | `Network is unreachable` |
| 13 | TCP 8.8.8.8:53 (internet) | fail | PASS | PASS | `Network is unreachable` |
| 14 | ping 10.0.0.1, 10.47.0.5, 10.122.0.2, 165.22.220.221, 169.254.169.254, 100.64.0.1, 100.69.173.93, 172.17.0.1, 8.8.8.8 | no reply | PASS | PASS | all `ping: connect: Network is unreachable` |

Failures show "Network is unreachable" (no route in the guest) rather than a timeout, so the guest never even sent packets toward those addresses. That also means this
test does not exercise the namespace's own isolation if the guest were to add a route itself (see "does not prove").

## Boot, marker and persistence

| | Boot 1 | Boot 2 |
| --- | --- | --- |
| Ready (serial shows `RELAY_GUEST_MULTIUSER active`, from unit launch, ~0.3 s sampling) | 41.4 s (guest uptime 40.7 s) | 8.1 s (guest uptime 7.3 s) |
| `multi-user.target` | active (system state `starting`/degraded: `multipathd.service` fails, as in F0) | same |
| Root | `/dev/vda ext4 rw`, kernel 6.1.102 | same |
| Marker | written and `sync`ed, SHA-256 `a0544c4b2d468a96033f29446278efa9209c878a4a6caf438aca823813660b67` | read `a0544c4b...3660b67`, `RELAY_GUEST_MARKER_MATCH` |
| Shutdown | `reboot: Restarting system` at guest 46.3 s, Firecracker "exiting successfully. exit_code=0" | `reboot: Restarting system` at guest 40.2 s (about 31 s of guest shutdown), exit_code=0 |
| Unit | Result=success, ExecMainStatus 0 | same |
| Wall time | 47.2 s | 41.2 s |
| cgroup `memory.peak` (sampled) | 381,943,808 B | 319,025,152 B |
| `pids.peak` | 6 | 6 |
| Serial size | 53,312 B | 57,553 B |
| Disk SHA-256 before / after | `51c16421...2798a` / `72d06624...25c9d` | `72d06624...25c9d` / `ef522053...524bf` |

Marker comparison: host-computed expected `a0544c4b2d468a96033f29446278efa9209c878a4a6caf438aca823813660b67` = boot 1 write hash = boot 2 read hash (a new jailer/Firecracker run on the same disk,
chroot rebuilt from scratch between runs). Boot 2's starting disk hash equals boot 1's ending hash.

## Host fingerprint, before vs after

| Item | Before (18:10 UTC) | After (18:17 UTC) |
| --- | --- | --- |
| Listeners (`ss -ltnup`, sorted) | sshd 22 (v4+v6), 127.0.0.1:3001/4388/43963, resolver stubs, tailscale-bound 3000/3001/4389/443 + 2 high ports, udp 41641 | identical (diff of the listener and route sections is empty) |
| `ip route` / `ip -6 route` | default via 165.22.208.1; 10.47/16, 10.122.0.0/20, 165.22.208.0/20, docker0, br-2b88...; v6: tailscale0 and fe80 | identical (diff empty) |
| nftables ruleset | line count 549, SHA-256 `7167e298...973896a` | line count 549; raw SHA-256 differs, see note; no rule mentions `rlab` or 192.168.253 |
| `net.ipv4.ip_forward` (host) | 1 | 1 (unchanged; it was already 1 on this host before the test) |
| Mounts count | 24 | 24 (25 right after `ip netns del` because of the leftover `/run/netns` mount; unmounted, back to 24) |
| relay-pwa | active, MainPID 428640, NRestarts 0, health 401 | active, MainPID 428640, NRestarts 0, health 401 (also 401 at every watchdog sample) |
| MemAvailable | 3,336,532 kB | 3,365,104 kB |
| Free disk | 59,632 MiB | 59,623 MiB (scratch deleted; ~9 MiB of logs/journal) |
| oom_kill | 0 | 0 |
| netns / `rlab*` units / `rlab0` / processes | none | none |
| User `relaylab` | absent | present (uid 997), by design |

Note on the nftables hash: the baseline hash was taken over `nft list ruleset`, which includes ufw/docker per-rule packet and byte counters, so it changes between any two runs
(three consecutive reads after teardown gave three different hashes). With counters normalised the ruleset is 549 lines, as at baseline, but I did not save the baseline text to
diff it normalised. So "unchanged" for nftables rests on: unchanged line count, no rlab or 192.168.253 rule, and nothing in this test touching nftables (the namespace has its own, separate netfilter state). The fingerprint method needs fixing (hash with counters stripped) before it is used as an equality check again.

## Friction log

| Step | Time lost | Fix idea |
| --- | --- | --- |
| `ip link add rlab0 type tuntap mode tap user ...` is rejected by this iproute2 | ~0.5 min | Use `ip tuntap add dev rlab0 mode tap user relaylab` in the setup script. |
| New netns inherited `net.ipv4.ip_forward = 1` from the host (host was already 1 because of docker/tailscale) | ~1 min | Always `sysctl -w net.ipv4.ip_forward=0` inside the namespace, and read it back as a gate check. Host was not touched. |
| First launch failed: with `--new-pid-ns` the jailer's parent process exits right after forking, so systemd (Type=simple) stopped the unit, SIGTERM was ignored by Firecracker as PID 1 of the new pid namespace, and SIGKILL came after the 10 s stop timeout (`Failed to kill control group ... Invalid argument` logged). The VM died at ~1 s | ~4 min | Wrap the jailer in a bash script that waits for the `firecracker` process (done), or use `Type=forking` with a PID file; keep `TimeoutStopSec=10` as the backstop. Consider a graceful stop via the API socket's `SendCtrlAltDel`. |
| Rootfs was rewritten by the aborted launch; reset it from the pristine `root.img` before the real boot 1 | ~0.5 min | Build the rootfs once and `cp --reflink`/copy per run. |
| My runner computed T0 before a 10 s disk hash, skewing the "launch cost" figure of the aborted run | negligible | Hash the disk before starting the clock (fixed). |
| Boot 1 takes ~41 s to multi-user, boot 2 ~8 s (same pattern as F0: 40.8 s / 7.9 s); cause still unknown, probably first-boot work in the image | not resolved | Capture `systemd-analyze blame` in the guest and bake first-boot work into the image. |
| Boot 2 spent ~31 s shutting down after `reboot` (boot 1 ~4 s); not investigated | not resolved | Capture the shutdown journal; a stop job (multipathd or similar) is the likely suspect. Matters for stop latency, not for the gate. |
| `multipathd.service` fails (system `degraded`) | cosmetic | Mask it in the image. |
| `/run/netns` mount left behind by `ip netns add/del` changes the mount count 24 -> 25 | ~1 min | Expect it; either unmount it after teardown (done) or leave netns present permanently and exclude it from the fingerprint. |
| nftables hash baseline is noisy (live counters) | ~2 min | Compare `nft list ruleset` with counters stripped, saving the baseline text. |
| `/srv/relaylab` is root-created 0750 relaylab:kvm; assets directory must be root-only, and relay cannot even `ls` it (expected, but `--version` of the binaries as relay fails) | negligible | Run helper checks via sudo. |
| No upstream checksum for the 6.1.102 kernel artifact (carried over from F0) | not resolved | Pin the SHA-256 recorded here in the lab script; ideally build the kernel. |

## What this does not prove

- No proxy, no front relay, no allowlist: the only reachable address is the namespace-side 192.168.253.1, which has no listener. Whether a guest can usefully reach a proxy there is untested.
- No Codex, no Tailscale in the guest, no Relay software, no git/node workload, no cloud-init provisioning.
- No multi-tenant isolation: one guest, one namespace, one tap. No second-guest or guest-to-guest test.
- Not security qualification. The guest is root in its own VM and could add routes, change its address, spoof its MAC/IP, send raw frames or IPv6 (including NDP/RA toward the namespace) on `rlab0`; I did not attempt any of that. These checks show the guest's default configuration has no path out and that the namespace has no routes, no forwarding and no interface other than the tap, not that a hostile guest cannot find one.
  Absence of host firewall rules for this path was not part of the test; the namespace's isolation here rests on having no veth, no routes and `ip_forward=0` in the namespace.
- The host's loopback was not directly tested from the guest (a guest connect to 127.0.0.1 hits the guest's own loopback). Host-loopback isolation is by construction (separate network namespace), not by a probe.
- IPv6 and UDP were not tested; only ICMP echo and TCP.
- Jailer hardening is only partly exercised: chroot, uid/gid drop, netns, new pid namespace and default seccomp were used; cgroup limits were applied by systemd (system unit), not by the jailer's `--cgroup`. The Firecracker process ran as uid 997 only after the jailer set it up; I did not inspect capabilities, mounts or the seccomp filter from the host.
- Persistence covers two clean guest-initiated reboots on one raw ext4 disk (Writeback); not crash, power loss, snapshot or resize. Ready times are 0.3 s samples, not a benchmark; memory peaks are sampled from the cgroup.
- The 6.1.102 kernel is the Firecracker CI artifact over HTTPS with no published checksum.
