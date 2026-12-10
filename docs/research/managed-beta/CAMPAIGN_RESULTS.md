# Managed-beta campaign: provisioner, cycles, isolation and resilience (10 December 2026)

Unattended run on the real stack: this desktop, the Relay VM host (Firecracker 1.10.1, 2 vCPU, 3.9 GiB) and the beta tailnet, at commit `d26db2e` (the code merged to `main` by PR #40). Scripts and raw results live in `deploy/relay-admin/` and `docs/research/managed-beta/campaign/`. Earlier hand-built run: [FIRECRACKER_E2E_RESULTS](FIRECRACKER_E2E_RESULTS.md). Operator commands: [TAILSCALE_BETA_SETUP](TAILSCALE_BETA_SETUP.md).

## What was built
- **`relay-admin`** (`deploy/relay-admin/relay-admin`, runs on the host): `build`, `start`, `stop`, `status`, `upgrade`, `backup`, `restore`, `destroy`, `net-up`, `doctor`. A build copies the identity-free base image, writes the pinned release, systemd units, sshd (key-only, loopback), the tailnet join and `serve` boot script, a per-guest partition file bound to a fresh machine-id, the access-key record, the SSH key and the auth key, then verifies owners, modes and the file system. Secrets are read from files only.
- **`guard.sh`**: stops every guest if production `relay-pwa` changes PID or health, or free memory drops below 450 MiB. It never fired.
- **Per-slot networking**: one /30 and one egress front per guest slot (the front relay now accepts any /30 inside 192.168.253.0/24).
- **Test drivers** (operator desktop): `cycle.py`, `isolation.py`, `resilience.py`.
- **Operator access** used a second Tailscale client on the desktop (userspace, own socket, SOCKS5), because the VM host is reachable only over the main tailnet. This is a test harness, not the tester experience.

## Results
| Run | Result |
| --- | --- |
| Full onboarding cycle, 3 runs | 142 s, 145 s, 154 s end to end. Build 7 s, start 3.5 s, join + serve 17-23 s, first HTTPS answer 36-42 s (certificate), login, pinned SSH, `relay preflight` (exit 0, no warnings), consent gate, plain pull/push/conflict, Git pull, teardown 13 s. Cycle 1's first run failed only because of two bugs in my test script; its original JSON was overwritten, so its timings come from the console log. |
| Two guests at once (43 checks, then 34 probe-only) | Both joined with their own identity; production unchanged; host memory 0.7-0.8 GiB per guest. Each guest saw **0 tailnet peers**, could not reach the other guest, the operator, the host gateway, the other slot's proxy or the internet directly, and reached only its own proxy. Own access key and SSH key worked; the other guest's key, cookie and SSH key were refused. Both kept identity across a kill. |
| Resilience, one guest (33 checks) | 5 wrong keys then 429; crashed (SIGKILL) PWA back in 9 s; pull during live writes refused with `writer_conflict`; disk filled to 0 KiB free: PWA stayed up, push failed clearly, guest repo intact, a new push was held until `--resume`, then completed; kill + restart healthy in 31 s with data intact; upgrade and rollback between two copies of the same release (a relabelled copy, not a different build) with the service switching each time; backup verified and restored (backed-up state back, later change gone); no access key, record, auth key or private key found in the serial, journal and boot logs. **Caveats:** the VMM log was not scanned (it was not kept after a stop), and the data-unchanged checks in that run only looked for file names, so they did not prove content was identical. |

The first resilience run scored 26/33, but all seven failures were test-script mistakes (SIGTERM is not restarted by `Restart=on-failure`, wrong word matched for `writer_conflict`, no `--resume`, a misread message). They were corrected and the full run repeated: 33/33.

## Fixes after review (PR #42)
An independent review of this PR found the gaps above and these defects, all fixed in the PR: the VMM log is now saved on every stop, guest disks are mode 0660, release labels and slot numbers are validated, a slot cannot be reused, the process match is anchored (so `c1` and `c10` no longer collide), `restore` restores the manifest and runs a file-system check, `start` reports active only once the VMM runs, and a per-slot firewall rule in the lab namespace drops any traffic from a guest's tap to anything but its own host address. The resilience driver now compares exact content hashes, uses a distinct release copy, scans all five logs and fails if one is missing, and no longer puts the access key on a command line. The provisioner fixes were exercised on the host (build, start, stop, upgrade, backup, restore, destroy; production unchanged), but **the full campaign was not rerun**, so the numbers above are from the earlier code. The cross-slot result in the isolation run shows the guest's own routing blocked the probe; the new firewall rule is what enforces it, and it has not been probed live.

## Findings and friction
1. **Reused hostnames collide.** A destroyed ephemeral node stays listed offline for a long time, so the same name came back as `-1`. Use a fresh name per build (the drivers do); a Tailscale API token would allow deletion on destroy.
2. **Reusable key must really be reusable.** The first guest key behaved as single use (`invalid key`); a correctly generated key fixed it.
3. **Journal replay undoes image edits.** Editing a killed guest's image with `debugfs` lost the change when the guest booted; `start` now runs `e2fsck -fp` first.
4. **The PWA refuses to start unless the partition id is `sha256(machine-id + salt)`**; the provisioner now derives it.
5. **Serial output is block-buffered** through `head`; `stdbuf -o0` fixed live console reads.
6. **`SIGTERM` leaves the PWA stopped** (clean exit under `Restart=on-failure`). A crash or OOM kill restarts it. Decide whether `Restart=always` is wanted.
7. **The PWA lists the workspace root itself as a third workspace** next to the two samples.
8. **`setup-host` has no ProxyCommand option**, so a tester who is not directly on the tailnet cannot use it. The driver wrote the alias by hand.
9. **Host capacity**: with two guests and production the host had about 110-140 MiB free and 2.2-2.5 GiB reclaimable cache; a third guest is not advisable on this host.
10. The shell-less guest still forces every image change through `debugfs`; a vsock command channel remains the right long-term fix.

## Not done
- A real Codex turn (account has no Codex access); Codex kill/stop.
- Network interruption mid-transfer; OOM and fork-bomb limits; third guest; a real phone.
- Repeat Git push and merge; the nologin and changed-host-key cases live.
- Tester onboarding as a user who is not the operator, and the base image build script.
- Certificate persistence was not observed directly (no ACME logs); restarts reused the saved state and served again.
