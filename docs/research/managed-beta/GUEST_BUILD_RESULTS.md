# Firecracker test guest build with proxy network (2026-12-09)

Rebuilt the Firecracker test guest on `relay-do-v0` (Ubuntu 24.04 host): 8 GiB root disk, kernel 6.1.102, static `eth0` 192.168.253.2/30 with no gateway and no DNS,
offline tools, Node 22.18.0, Codex CLI 0.162.1, and the Tailscale 1.104.6 deb staged (not installed). One boot through the jailer under netns `relaylab`
(boot id `gb2`, about 45 s wall). Tailscale not started, Codex not logged in, Relay not deployed.

**Result: PASS on all steps.** One failed launch attempt (wrong jail path, see friction log). No watchdog breach.

## Artifacts and SHA-256

| Artifact | Source | SHA-256 |
| --- | --- | --- |
| Firecracker 1.10.1 archive | GitHub release v1.10.1 | `36112969952b0e34fadcfca769d48a55dc22cbba99af17e02bd0e24fc35adc77` (matches the pinned value) |
| `firecracker-v1.10.1-x86_64` | from archive | `96d25e000e5fcbf5b11dca0e1275b5d7dc0922ff8b8206aeaed98e515a8468dc` (matches archive SHA256SUMS) |
| `jailer-v1.10.1-x86_64` | from archive | `8965e9ee855537561ac3adaf0b086a3882456fdc55472691f3bbe489199014ce` (matches archive SHA256SUMS) |
| `vmlinux-6.1.102` (40,774,472 B) | Firecracker CI S3 artifact (no upstream checksum) | `49ba99a5299444ac59dda2efc3569cc2d58a5d72ea6475a6bfc37aa0bf322e54` (same as F0/F1) |
| Ubuntu 24.04 cloud image `ubuntu-24.04-server-cloudimg-amd64.img` | cloud-images.ubuntu.com `releases/noble/release` | `04e8f2461a16a44e78a370284471f29616cdd9baf1893df25807b71f985b6c94` (same as F0/F1). `gpgv` with `ubuntu-cloudimage-keyring.gpg` on `SHA256SUMS.gpg`: Good signature, key `D2EB44626FDDC30B513D5BB71A5D6C4C7DB87C81`; `sha256sum -c` OK |
| qemu-utils 1:8.2.2+ds-0ubuntu1.20 (used only for qcow2 to raw) | `apt-get download`, `dpkg-deb -x` into scratch | `38bed91d5a7f8b1f007234bf49e0c855bbb3d72a778a76feca93da0cb3ce32d5` |
| libaio1t64 / libfdt1 / liburing2 | same | `433212b3...6a19` / `274d20df...eb96a` / `c2aef62a...a7b0` (identical to earlier records) |
| age 1.1.1-1ubuntu0.24.04.3 deb (universe) | `apt-get download` | `22ed034e16d8a7662d94dbb8d9f644f01284c6d87bc6b619903e38ba91125337` (equals apt metadata SHA256 from the noble index) |
| tailscale 1.104.6 deb (40.8 MB) | `apt-get download tailscale=1.104.6` from the Tailscale apt repo the VM already trusts | `193acb9d298f2a00f157217cf574820a7ebea691d41afbb8ca40c1d54e888d3e` (equals apt metadata SHA256; depends on `iptables`, present in the image) |
| Node 22.18.0 `node-v22.18.0-linux-x64.tar.xz` | nodejs.org/dist/v22.18.0 | verified with `sha256sum -c` against `SHASUMS256.txt`; `SHASUMS256.txt.asc` clearsig verified: Good signature, Antoine du Hamel, fingerprint `5BE8A3F6C8A5C01D106C0AD820B1A390B168D356` (key fetched from github.com/nodejs/release-keys, file SHA-256 `5115095e...b01b0f90a`; decrypted signed text equals `SHASUMS256.txt` apart from a trailing blank line). Note `SHASUMS256.txt.sig` is not a detached signature, so the `.asc` was used |
| `node` binary | from tarball | `ccacb2d6d87ba6d118b2bffc1ae33747a05cc5fc6b1f1ec4fc1d420b687e952d` (re-read from the image with debugfs and matched; also measured inside the guest) |
| Codex 0.162.1 package `@openai/codex@0.162.1-linux-x64` | npm registry tarball | tarball SHA-256 `7417711678b464eee70664126e39e88bb3c84c2928da0e71f14b56e04ff5c09f`; SHA-512 integrity `sha512-cjK2mdHI...CUJWQ==` matched the registry `dist.integrity` exactly; SHA-1 `064b1593c031f8725b66d6cb111f9ce9de315375` matches `dist.shasum` |
| `codex` native binary (294 MB, musl) | from that package | `628e35487d888a28f0427fc37501da529dd3d81fcbad7a2c3421c1e8670d92e1` (matched in image and in guest) |
| `root.img` (8 GiB raw ext4, label cloudimg-rootfs, no partition table) | built here | `7170d076af23f7cb0a95e376fe37e7fdcf9a310f8a3711ad6d8ab66a6f775488` (before first boot; `e2fsck -fn` clean) |
| `root.img` after boot 1 | | `8f7e8aadfcce5cda266b7e3856644e63ff5f72dc6551fdd9389932fa3f576f04` (jail copy; deleted after the run) |
| `inject.img` (128 MiB ext4, label `relay-inject`, built with `mkfs.ext4 -d`) | built here | `9216ae9389f064d4da741b8bae8e9f7abb8fe00c9d52518bf17bae2dac4afc75` |
| Guest scripts and units | `~/guest-build/stage/` on the VM | `relay-guest-check.sh` `61aed6f7...74144f`, `relay-guest-firstboot.sh` `e3a84a2c...c9dcdf`, `relay-guest-check.service` `c3f50e4b...5ff7`, `relay-guest-firstboot.service` `dcfc7b85...30694a`, `10-eth0.network` `abd0892a...26169c`, `10-console.conf` `a5e9264f...6861db` |

Scratch dir on the VM: `~/guest-build` (4.1 GB, mode 700; contains `root.img`, `inject.img`, downloads, `launch.sh`, `run.sh`, serial log `serial-gb2.log`, extracted guest syslog `syslog-extract-gb2.txt`).
Assets for the jailer: `/srv/relaylab/assets` (firecracker, jailer, kernel). The jail directory of the boot was deleted.

## Root disk edits (all with `debugfs -w` as the unprivileged user, owners set to 0:0, no mount)

- Partition 1 of the cloud image copied out with `dd`, grown to 8 GiB with `truncate` + `e2fsck -f` + `resize2fs` (4 KiB blocks, 2,097,152).
- Masked (symlink to `/dev/null`): `systemd-networkd-wait-online.service`, `multipathd.service` (the latter was not requested; it fails on this kernel).
- cloud-init disabled: `/etc/cloud/cloud-init.disabled` plus `cloud-init=disabled` on the kernel command line.
- `/etc/systemd/network/10-eth0.network`: `Address=192.168.253.2/30`, `DHCP=no`, no `Gateway`, no `DNS`, link-local off, RA off. The kernel `ip=` option was NOT used; networkd configured the address (up at guest 10.9 s).
- `/etc/systemd/journald.conf.d/10-console.conf`: `ForwardToConsole=yes`, `MaxLevelConsole=warning`, `TTYPath=/dev/ttyS0`. Verified: unit failures and module-load warnings appeared on the serial console.
- `/usr/local/bin/node` (real file); Codex tree at `/usr/local/lib/codex/{bin/codex,bin/codex-code-mode-host,codex-path/rg,codex-resources/bwrap,codex-package.json}` with `/usr/local/bin/codex` a symlink to `/usr/local/lib/codex/bin/codex`. The package layout expects `codex-resources` and `codex-path` next to `bin/`; the voice resources and bundled zsh were left out. `codex --version` reports `codex-cli 0.162.1` through the symlink.
- First-boot unit `relay-guest-firstboot.service` (mounts `/dev/vdb` read-only with noexec,nosuid,nodev at `/mnt/inject`, runs `sha256sum -c`, `dpkg -i` the age deb, writes `/var/lib/relay-guest/firstboot.done`) and verification unit `relay-guest-check.service` (prints `RGC|` lines, then `systemctl reboot --no-block`). The check unit is a test artifact; it should be removed or disabled before the Relay deployment.
- Kernel command line: `console=ttyS0 reboot=k panic=1 pci=off root=/dev/vda rw fstab=no cloud-init=disabled`. Firecracker config: 1 vCPU, 1024 MiB, smt off, `rootfs` read-write Writeback, `inject` drive read-only, NIC `eth0` on tap `rlab0`, MAC `AA:FC:00:00:00:02`, logger Info.

## What was in the image and what was added

Already present in the image (no package needed): git 1:2.43.0-1ubuntu7.3, rsync 3.2.7-1ubuntu1.5, python3 3.12.3-0ubuntu2.1, flock (util-linux 2.39.3), ss (iproute2 6.1.0-1ubuntu6.4), curl 8.5.0-2ubuntu10.16, jq 1.7.1-3ubuntu0.24.04.2, tmux 3.4-1ubuntu0.1, iptables 1.8.10-3ubuntu2.
Missing and added: **age** only (1.1.1-1ubuntu0.24.04.3; `Depends: libc6`, so no dependency debs were needed). Method: deb on the read-only inject disk (also unpacked with `dpkg-deb -x` into `x/age/` on that disk), installed in the guest by `dpkg -i` at first boot after `sha256sum -c`.
Also on the inject disk, not installed: tailscale 1.104.6 deb, `SHA256SUMS`, `APT-METADATA.txt` (apt filenames and hashes). Guest confirmed `tailscale` not installed and no `tailscaled` process.
Added to the rootfs directly: Node 22.18.0, Codex 0.162.1 (above). No `bwrap` or other extras in the system image; Codex ships its own `bwrap` and `rg`.

## Guest checks (from the guest's own syslog, boot `gb2`, kernel 6.1.102)

| # | Check | Result | Observed |
| --- | --- | --- | --- |
| 1 | eth0 static config | PASS | `eth0 UP 192.168.253.2/30`; only route `192.168.253.0/30 dev eth0`; 0 default routes |
| 2 | wait-online masked, cloud-init disabled | PASS | `masked`; `/etc/cloud/cloud-init.disabled` present |
| 3 | Tools | PASS | git, rsync, python3, flock, ss, curl, jq, tmux, age all run (age 1.1.1, node v22.18.0, codex-cli 0.162.1) |
| 4 | Allowed hosts via proxy (CONNECT) | PASS | chatgpt.com:443, auth.openai.com:443, api.openai.com:443: `HTTP/1.1 200 Connection Established` |
| 5 | Full TLS via proxy (`HTTPS_PROXY=http://192.168.253.1:3128`, curl) | PASS | `https://chatgpt.com/` http_code=200 |
| 6 | example.com via proxy | PASS (refused) | CONNECT `403 Forbidden`; curl http_code=000 |
| 7 | Metadata, loopback and CGNAT targets via proxy | PASS (refused) | 169.254.169.254:443, 127.0.0.1:4388, 100.64.0.1:443 all `403 Forbidden` |
| 8 | Direct to host controller | PASS | `127.0.0.1:4388` is the guest's own loopback: refused (this cannot reach the host by construction); `192.168.253.1:4388` refused (nothing listens in the namespace) |
| 9 | Direct to host public/VPC/other addresses | PASS | 165.22.220.221:22 and :443, 10.47.0.5:22, 10.122.0.2:22, 8.8.8.8:443, 169.254.169.254:80, tailnet 100.69.173.93:443: all `Network is unreachable` (errno 101) |
| 10 | DNS and direct HTTPS without proxy | PASS | `getent hosts chatgpt.com` no resolution; direct curl code=000 |
| 11 | Failed units | PASS | none (`multipathd.socket` still failed to listen during boot, cosmetic) |

Host-side proxy log (`~/relay-egress/log`) showed the matching decisions: chatgpt.com allowed (group codex), example.com, `<invalid>`/non-443 targets denied with `NOT_ALLOWLISTED`/`BAD_PORT`. Note the 127.0.0.1:4388 request through the proxy was denied for the port (`BAD_PORT`) before address checks.

Resources: guest 987 MiB total, 215 MiB used, root 7.7 GiB (2.1 GiB used). cgroup `memory.peak` of the unit was 1,259,024,384 B (about 1.17 GiB, mostly page cache from copying the 8 GiB sparse image into the jail; below MemoryMax 1400M and just above MemoryHigh 1200M). Unit `rlab-gb2`: MemoryMax 1400M, MemoryHigh 1200M, TasksMax 256, CPUQuota 100%, RuntimeMaxSec 1800, KillMode control-group, TimeoutStopSec 10. Serial log capped at 5 MiB by `head -c` in the wrapper (final size 54,284 B).

## Shutdown

Guest `systemctl reboot` at guest 42.3 s (`reboot: Restarting system`); Firecracker logged `Vmm is stopping` and `exiting successfully. exit_code=0`; unit Result=success, then gone. About 25 s of the shutdown was a snapd stop job.

## Controller and egress state

| Item | Before | After |
| --- | --- | --- |
| relay-pwa | active, MainPID 580301, health 401 | active, MainPID 580301, NRestarts 0, health 401 (also checked every second during the boot) |
| relay-egress-core | active | active |
| relay-egress-front2 | active, 192.168.253.1:3128 in netns `relaylab` | active, still the only listener in the namespace |
| tap rlab0 | present, NO-CARRIER | present, NO-CARRIER |
| Netns `relaylab` | present, `ip_forward` 0 | present, `ip_forward` 0 |
| Host listeners | no new listener from this work | unchanged |
| Memory / disk | MemAvailable 3,260 MiB; 60 GiB free | MemAvailable 3,278 MiB; 56 GiB free (scratch 4.1 GB) |
| `rlab*` units, firecracker processes, jail dir | none | none |

No `apt install`, no `dpkg -i` on the host, no modprobe, no `/etc` change, no new users, no new TCP listener. Host sudo (`sudo -n`) was used for: copying assets into `/srv/relaylab`, `systemd-run` for the unit, the jailer and chroot setup in `launch.sh`, reading the jail files, and deleting the jail directory. I did not use sudo for the netns or tap (both already existed).

## Friction log

| Step | Time lost | What happened | Fix idea |
| --- | --- | --- | --- |
| Assets | ~3 min | F1 teardown had deleted everything under `/srv/relaylab`, so all artifacts had to be downloaded again | Keep a pinned asset cache (verified hashes) outside the throwaway scratch. |
| Node signature | ~1 min | `SHASUMS256.txt.sig` is not a detached signature (gpg refuses), and the signer key is not in any local keyring | Use `SHASUMS256.txt.asc` and fetch the key by fingerprint from nodejs/release-keys; pin the fingerprint and key hash in the build script. |
| Codex source | ~1 min | No standalone GitHub checksum used; the npm tarball is verified against registry integrity only (same origin as the tarball, so this guards transport not provenance) | Cross-check the native binary against the GitHub release asset for rust-v0.162.1, if wanted. |
| Codex layout | ~2 min | The npm package is a node wrapper plus a vendor tree; the native binary expects sibling `codex-resources` and `codex-path`. Placed as a tree with a symlink rather than a single file at `/usr/local/bin/codex` | If a single file is required, test whether the binary runs without sidecars (bwrap, rg) first. |
| First launch failed (boot `gb1`) | ~1 min | Jailer chroot path is `<base>/<exec-file basename>/<id>/root`; I used `firecracker/` instead of `firecracker-v1.10.1-x86_64/`, so Firecracker could not find `/cfg.json` | Name the binary `firecracker` in assets or compute the path from the exec-file name. |
| Serial console | ~4 min | Output of oneshot units (`StandardOutput=journal+console`) did not appear on the serial console, so my wait loop for `RGC\|DONE` ran to its limit and results had to be read from the guest `/var/log/syslog` with `debugfs` after shutdown | Write results straight to `/dev/ttyS0` or use a results disk; also the inject disk is read-only by design, so there is no write-back channel. |
| Shell quoting | ~1 min | Inline multi-line `ssh` command broke on nested quotes | Put wrapper scripts in files (done). |
| `multipathd.socket` | cosmetic | Masking `multipathd.service` leaves the socket unit failing at boot | Also mask `multipathd.socket`. |
| Image modules | cosmetic | `i2c_dev`, `msr`, `dm-multipath` module-load warnings on the 6.1.102 kernel (no modules) | Mask `systemd-modules-load` entries or ignore. |
| Memory peak | note | 1.17 GiB cgroup peak, above MemoryHigh, caused by page cache of copying the 8 GiB image into the jail | Use `cp --reflink` on a reflink-capable fs, hard link from the pristine image, or accept the throttle (it did not affect the boot). |
| Shutdown latency | ~25 s | snapd stop job during shutdown | Mask snapd in the image. |
| Boot time | note | Guest uptime 10.9 s at network-up, first boot also runs `dpkg -i` and man-db trigger | Bake age into the rootfs once, or leave as first-boot. |
| tmux version | cosmetic | `tmux --version` prints usage (needs `-V`); version from dpkg status | Use `-V` in the check script. |

## What this does not prove

- No Tailscale, Codex login, Relay, or Codex-to-OpenAI traffic beyond CONNECT/TLS handshake via curl (http 200 from chatgpt.com). Whether Codex itself honours `HTTPS_PROXY` is still untested.
- The guest has no `HTTPS_PROXY` set by default (the checks passed it explicitly); a profile or unit environment is still needed for the Relay service.
- One boot only; no second boot on the same disk was run, so first-boot idempotency (stamp file) is unverified.
- The guest is root in its own VM and could add routes or an address; these checks show only the default configuration, as in F1.
- No UDP or IPv6 tests; DNS is intentionally absent.
- Single boot recorded; the `age` install is first-boot only.
