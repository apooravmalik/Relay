# Tailscale join in the Firecracker test guest (2026-12-09 UTC)

**Result: FAIL at step 5 (tag rejected). The guest did not join the tailnet.** The control plane was reached through the proxy and rejected the registration:

```
backend error: requested tags [tag:relay-beta] are invalid or not permitted
```

Per the plan, the ACL was not changed. Tailscale 1.104.6, tailnet `harmanrox823gmail.com` (new beta tailnet), tag `tag:relay-beta`, hostname `relay-beta-guest`. The auth key was deleted everywhere after the run (see step 7). The key may or may not have been consumed; registration was refused, so it is probably still unused, but it was deleted anyway.

## Fix needed (admin console, by the user)

Add `tag:relay-beta` to `tagOwners` in the beta tailnet ACL, and make sure the auth key was generated with that tag (or by a user or tag allowed to own it). Then generate a new single-use key.

## Step results

| # | Step | Result | Notes |
| --- | --- | --- | --- |
| 1 | Preflight | PASS | relay-pwa MainPID 580301, health 401, `relay-egress-core` and `relay-egress-front2` active, netns `relaylab` present, MemAvailable 3.2 GiB, 52 GiB free |
| 2 | Key into guest rootfs | PASS | Key sent over ssh stdin into a 0700 temp dir on the VM, written with `debugfs -w` into scratch copy `root.ts.img` (copy of `root.relay-installed.img`; originals untouched) as `/etc/relay-test/tailscale-authkey`, root:root 0600, 62 bytes; round trip compared with `cmp`, SHA-256 kept only in the VM temp dir (not in any output) |
| 3 | Unit for this run | PASS (with one change) | `tailscaled` enabled for this boot through a symlink in `multi-user.target.wants`; proxy environment only in the existing `tailscaled.service.d/10-proxy.conf` drop-in (`HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY=127.0.0.1,localhost,::1`); added one-shot `relay-ts-run.service` which runs `tailscale up`, deletes the key in the guest, writes `RTS\|` lines to the results disk and reboots (VMM exit) |
| 4 | Jailer boot | PASS | Same as the last run: `systemd-run`, netns `relaylab`, 1 GiB, 1 vCPU, RuntimeMaxSec 1800, serial capped 5 MiB; boots `ts1` and `ts2`, about 55 s each |
| 5 | `tailscale up --authkey=file:... --advertise-tags=tag:relay-beta --ssh=false --hostname=relay-beta-guest --accept-dns=true` | FAIL | Attempt `ts1`: `tailscaled` crashed, `/dev/net/tun does not exist` (kernel 6.1.102 has no TUN). Attempt `ts2`: with `FLAGS="--tun=userspace-networking"` in `/etc/default/tailscaled`, tailscaled ran and reached the control plane, then the tag error above. State `NeedsLogin`, "Logged out" |
| 6 | Verify status, proxy-only control path | PARTIAL | No status line (not joined), so no tailnet IP or MagicDNS name. Proxy path verified, see below |
| 7 | Delete the key | PASS | In guest: `shred -u` right after `tailscale up` returned (`ls` shows no such file). `debugfs ls /etc/relay-test` on `root.ts.img` and `root.relay-installed.img`: empty. Local `/home/apooravmalik/relay-tailscale-authkey.txt`: shredded and gone. VM temp dir `~/guest-build/.tsk.*`: shredded and removed. Jail copies `ts1` and `ts2` (which held the root image) deleted. `grep tskey-` over serial and fc logs: no hits |
| 8 | Clean shutdown and final checks | PASS | `reboot: Restarting system` both times, unit inactive, no `rlab*` units, no firecracker process, no jail directories left. relay-pwa MainPID 580301, NRestarts 0, health 401; both egress units active; netns `relaylab` present |
| 9 | This results file | PASS | |

## Proxy decisions for Tailscale hosts (`~/relay-egress/log/proxy.jsonl`)

| Host | Decision | Detail |
| --- | --- | --- |
| `controlplane.tailscale.com:443` | allow (group `tailscale`) | two CONNECTs in `ts2`: 1,838 B up / 5,456 B down, and 5,597 B up / 6,435 B down |
| `log.tailscale.com:443` | deny `NOT_ALLOWLISTED` | about 10 logtail upload attempts; harmless (client logging only) |
| DERP hosts | not attempted | the node never got a netmap, so no DERP connection was tried; the DERP allowlist is still unverified |

Guest tailscaled log confirms `tshttpproxy: using proxy "http://192.168.253.1:3128"` and `CONNECT ... 200 Connection Established` for `controlplane.tailscale.com:443`. The guest has no other route.

## tailscale status

Not joined. `tailscale status`: `Logged out.`; `BackendState: NeedsLogin`; last login error is the tag error above.

## Friction log

| Step | What happened | Fix idea |
| --- | --- | --- |
| TUN device | Kernel 6.1.102 (Firecracker CI build) has no `/dev/net/tun`, so the stock `tailscaled` exits (`CreateTUN("tailscale0") failed`). Cost one boot | Use `--tun=userspace-networking` (done in `ts2`) or a kernel with CONFIG_TUN. **Consequence:** there is no `tailscale0` interface, so sshd bound to `tailscale0` is not possible; `tailscale serve` still works in userspace mode. Needs a decision before the real test |
| Re-injection | The first run deleted the key from the guest unused, so it was sent a second time (same key, hash match) for `ts2` | Fine; the key was still in the local file |
| Guest has no login channel | All work done by a one-shot unit and the results disk | Keep as is |
| `log.tailscale.com` denied | logtail retries every second | Add `TS_NO_LOGS_NO_SUPPORT=true` to the tailscaled drop-in, or leave the deny |
| Memory peak | 1.17 GiB again (image copy page cache) | Reflinks or hard links |
| Persisted changes | `/etc/default/tailscaled` in `root.ts.img` now has `FLAGS="--tun=userspace-networking"`; `relay-ts-run.service` and its script, plus the `tailscaled` wants link, are in the scratch `root.ts.img` only. Nothing was changed in `root.relay-installed.img` | |

## Next step

1. In the beta tailnet admin console add `tag:relay-beta` to `tagOwners` (and confirm the key is tagged), then generate a new single-use key.
2. Decide whether userspace networking is acceptable (no `tailscale0` for sshd), or get a TUN-capable guest kernel.
3. Re-run this step with the new key (the scratch image and scripts are ready in `~/guest-build`: `root.ts.img`, `run3.sh`, `inject-key2.sh`, `stage2/relay-ts-run.*`). After a successful join, share the guest into the main account from the admin console; the user verifies it is visible from the desktop.

---

# Attempt 3 (`ts3`, 2026-12-09 21:05 UTC): PASS, guest joined the tailnet

After the user set the `tag:relay-beta` owner in the beta tailnet ACL and generated a new tagged single-use key, and approved userspace networking (`FLAGS="--tun=userspace-networking"`, no TUN, no kernel change), the same scratch image and one-shot unit were re-run.

`tailscale up --authkey=file:... --advertise-tags=tag:relay-beta --ssh=false --hostname=relay-beta-guest --accept-dns=true` returned rc=0 with no error output.

## Step results

| # | Step | Result | Notes |
| --- | --- | --- | --- |
| 1 | Preflight | PASS | relay-pwa MainPID 580301, health 401, both egress units active, netns `relaylab` present, MemAvailable 3.2 GiB, 50 GiB free, no `rlab*` units |
| 2 | Key into guest rootfs | PASS | ssh stdin to a 0700 temp dir, `debugfs -w` into scratch `root.ts.img`, root:root 0600, 62 bytes, `cmp` round trip OK, SHA-256 kept only in the VM temp dir |
| 3 | Unit and proxy env | PASS | proxy env only in the tailscaled drop-in; userspace networking flag in `/etc/default/tailscaled`; no sshd on `tailscale0` configured |
| 4 | Jailer boot | PASS | same as before, 1 GiB, 1 vCPU, RuntimeMaxSec 1800, about 50 s |
| 5 | `tailscale up` | PASS | rc=0, tag accepted |
| 6 | Verify | PASS | see below |
| 7 | Key deleted | PASS | shredded in the guest right after `tailscale up`; `/etc/relay-test` empty in `root.ts.img` and `root.relay-installed.img`; local key file shredded and gone; VM temp dir shredded and removed; jail dir `ts3` deleted; no `tskey-` in serial or fc logs |
| 8 | Clean shutdown, final checks | PASS | guest rebooted (VMM exit), no `rlab*` units, no firecracker process, no jail directories left; relay-pwa MainPID 580301, health 401; both egress units active; netns `relaylab` present |

## Guest identity

- Tailscale 1.104.6, tailnet `harmanrox823@gmail.com` (domain `tail718495.ts.net`)
- Tailnet IPs: **100.82.129.87** and fd7a:115c:a1e0::5a46:8158
- MagicDNS name: **relay-beta-guest.tail718495.ts.net**
- Tag: `tag:relay-beta`; `Online: true`; BackendState `Running`; Health empty
- Status line (no key): `100.82.129.87   relay-beta-guest  relay-beta-guest.tail718495.ts.net  linux  -`
- Peer visible: `100.110.127.80  harmans-m14  harmanrox823@  android`

## Proxy decisions (`~/relay-egress/log/proxy.jsonl`, during `ts3`)

| Host | Decision |
| --- | --- |
| `controlplane.tailscale.com:443` | allow (group `tailscale`) |
| `derp*.tailscale.com:443` (netcheck probes to about 30 DERP nodes, home DERP `derp6c` Mumbai at 17 ms, kept alive via the proxy) | allow (group `tailscale`) |
| `log.tailscale.com:443` | deny `NOT_ALLOWLISTED` (logtail only; harmless) |

The guest's only network path is the proxy: `NetInfo udp=false` (no direct UDP), so all peer traffic goes over DERP, relayed through CONNECT. This also answers the earlier open question: the DERP allowlist for the `tailscale` group is sufficient.

## Notes

- Userspace networking means no `tailscale0`; reaching the guest PWA will be through `tailscale serve` (not configured yet). Inbound peer traffic works over DERP only.
- `log.tailscale.com` retries remain (cosmetic). `TS_NO_LOGS_NO_SUPPORT=true` in the drop-in would silence them.
- The tailscaled state (node key) is now in the scratch `root.ts.img` at `/var/lib/tailscale`; do not copy that image to other guests. The node key is the credential now; the auth key itself is gone.
- The guest is a tagged node, so key expiry is disabled by default for tagged nodes.

## Next step

Share the guest into the main account from the admin console (machine share link or a tailnet merge as the user prefers). The user verifies it is visible from the desktop as `relay-beta-guest`.

## Attempt 4: desktop reachability (10 December 2026)

- Guest booted from a fresh copy of the Tailscale-joined image, with tailscaled in userspace-networking mode. It reconnected to tailnet harmanrox823@gmail.com as relay-beta-guest with tag:relay-beta, without a new key.
- From the Fedora desktop (main tailnet, shared guest): `tailscale ping` got 3 of 3 replies through DERP (bom), 47 to 78 ms. No direct connection was established.
- The desktop's status line showed "offline, last seen 20h ago" while the pings succeeded. Treat that status line as stale.
- Shutdown: `rlab-ts4` was stopped and no Firecracker process, rlab unit, or jail directory remains. Production relay-pwa MainPID 580301, NRestarts 0, health 401. Both egress units active, netns relaylab present.
- Not tested in this attempt: the PWA over Tailscale (`tailscale serve` is not configured), SSH transfers, and the Relay login.
