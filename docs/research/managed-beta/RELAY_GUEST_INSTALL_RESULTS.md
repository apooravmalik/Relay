# Relay install in the Firecracker test guest (2026-12-09/10)

Relay (commit 640eeab plus the approved access-key overlay) was installed into the test guest image on `relay-do-v0` and verified with two jailer boots (`rv1`, `rv2`) in netns `relaylab`, 1 GiB, 1 vCPU, about 41 s each. The service is installed and enabled but **not started**, because `/etc/relay-test/key.scrypt` does not exist yet. Tailscale is installed but disabled and inactive. Codex is not logged in. No access key, Tailscale key or Codex credential was created or stored. Nothing was committed or pushed locally. Production was not touched.

**Overall: PASS on all requested steps** (boot `rv1` was a failed first attempt, see friction log).

## Step results

| # | Step | Result | Evidence |
| --- | --- | --- | --- |
| 1 | Local `node --test pwa/test/access-key.test.mjs` before overlay | PASS | 38 tests, 38 pass (the guest-egress test file also passed locally, 18 of 18) |
| 2 | Package: `git archive 640eeab...` base plus overlay, SHA-256 recorded | PASS | see artifacts |
| 3 | Partition file made with `tools/make-partition-file.mjs`, fresh random salt from a file, root-owned | PASS | salt file shredded locally after use (the salt lives only inside the partition file); guest shows `root:root 644`, 158 bytes |
| 4 | Remove `relay-guest-check.service`, its wants symlink and `relay-guest-check.sh` (and its reboot) | PASS | guest verify: both paths "No such file or directory" |
| 5 | Results disk `results.img` (512 MiB ext4, label `relay-results`, second drive, read-write) | PASS | mounted in the guest at `/mnt/results`; read on the host with `debugfs` after shutdown (below); `e2fsck -fn` clean |
| 6 | Serial forwarding of warnings kept | PASS | module-load warnings and `relay-test-pwa.service: Failed with result 'exit-code'` appeared on the serial log |
| 7 | Proxy environment per service only, not global | PASS | `HTTPS_PROXY`/`HTTP_PROXY=http://192.168.253.1:3128`, `NO_PROXY=127.0.0.1,localhost,::1` in `relay-test-pwa.service`, a `tailscaled.service.d/10-proxy.conf` drop-in, and `relay-test-codex-login.service`; `/etc/environment` and `/etc/profile.d` contain no proxy setting |
| 8 | Relay installed at `/opt/relay/640eeab/`, user `relay` (uid 1001, shell `/usr/sbin/nologin`), root-owned tree, mode 644/755 | PASS | extracted at first boot from the inject disk after `sha256sum -c` |
| 9 | Env file `/etc/relay-test-pwa.env` as specified; no `RELAY_ALLOWED_TAILSCALE_LOGIN`, no `RELAY_ALLOW_LOCAL_DEV` | PASS | content below |
| 10 | Unit `relay-test-pwa.service` (ExecStart node, ProtectSystem=strict, ReadWritePaths test state dir only, NoNewPrivileges=yes, Restart=on-failure, proxy env, Delegate=yes) plus cgroup drop-in adapted from `deploy/relay-pwa-v14.conf` | PASS | `systemctl show`: `Delegate=yes ProtectControlGroups=no ProtectSystem=strict NoNewPrivileges=yes User=relay Restart=on-failure`; ReadWritePaths is the state dir plus the unit's own cgroup path from the drop-in |
| 11 | Unit enabled, not started while the key file is absent | PASS | `UnitFileState=enabled`, active=inactive after boot; `ConditionPathExists=/etc/relay-test/key.scrypt` drop-in; `systemctl start` returned 0 and left it inactive |
| 12 | Codex and Tailscale installed, services not enabled or started | PASS | `codex-cli 0.162.1` at `/usr/local/bin/codex`; tailscale 1.104.6 `install ok installed`, `tailscaled` enabled=disabled, active=inactive, 0 processes |
| 13 | `node --test` for the access-key and guest-egress tests inside the guest | PASS | as user `relay`: 56 tests, 56 pass, 0 fail (38 + 18) |
| 14 | With the key file absent the service refuses to start and logs a reason code without secrets | PASS | exact line, see below |
| 15 | Clean shutdown, results readable on the host with debugfs | PASS | `reboot: Restarting system`, Firecracker `exit_code=0`; `shutdown.marker`, `heartbeat.json`, `heartbeat.log` and `journal-export.txt` read with `debugfs` |
| 16 | Production unchanged, egress units active, netns kept | PASS | relay-pwa MainPID 580301, NRestarts 0, health 401 (checked before, during each run by the wrapper, and after); `relay-egress-core` and `relay-egress-front2` active; netns `relaylab` still present; no `rlab*` units, no firecracker process, jail directories for `rv1`/`rv2` deleted |
| 17 | Scratch files kept, sizes recorded | PASS | see below |

### Refusal behaviour (key file absent)

The unit has `ConditionPathExists=/etc/relay-test/key.scrypt`, so a normal `systemctl start` is skipped (return 0, unit stays inactive; no error). To exercise the real refusal, the verification script removed the condition with a temporary `/run` drop-in and started the unit. The process exits with status 1 and journald records this line (once per attempt, no secrets):

```
Access-key mode refused to start: KEY_FILE_UNREADABLE.
```

`KEY_FILE_UNREADABLE` was the only reason code (partition file, machine-id binding, unit name, env and Tailscale-login checks all passed). `Restart=on-failure` with `RestartSec=5` produced `NRestarts=1` after 9 s; after the check the unit was stopped, reset and the temporary drop-in removed (`active=inactive enabled=enabled`). No listener appeared on 4388. Node also prints `ExperimentalWarning: SQLite is an experimental feature` on every start (harmless, from Node 22.18).

### Guest facts from the verification boot (`rv2`)

- Kernel 6.1.102; guest `machine-id` is now fixed in the image (`25baa703a8004cd9a34a1bc8e0d86099`, written with debugfs, needed so the partition binding survives re-copying the image).
- `/etc/relay-test-pwa.env`:
  `RELAY_AUTH_MODE=access-key`, `RELAY_ACCESS_KEY_FILE=/etc/relay-test/key.scrypt`, `RELAY_TEST_PARTITION_FILE=/etc/relay-test-partition`, `RELAY_TEST_OWNER=beta-owner`, `RELAY_LOG_FORMAT=json`, `RELAY_CONTROLLER_STATE_DIR=/home/relay/.relay-test/controller`, `RELAY_WORKSPACE_REGISTRY_FILE=/home/relay/.relay-test/workspaces.json`, `RELAY_WORKSPACE_ROOTS=/home/relay/.relay-test/workspaces`, plus two additions (below): `RELAY_PREFERENCES_FILE=/home/relay/.relay-test/preferences.json`, `CODEX_HOME=/home/relay/.relay-test/codex`.
- The unit also sets `RELAY_SYSTEMD_UNIT=relay-test-pwa.service` (access-key mode uses it to refuse the production unit name).
- `/home/relay/.relay-test` is `relay:relay 0700` with `controller`, `workspaces` and `codex` subdirectories. `/etc/relay-test` exists, root-owned 0755 and empty.
- Results disk heartbeat (`heartbeat.json`) is written at 20 s after boot, every 60 s, and at shutdown; the last line before shutdown showed `failed_units` containing only `snapd.seeded.service` (it is killed during shutdown; cosmetic).

## Artifacts and SHA-256

| Artifact | Where | SHA-256 |
| --- | --- | --- |
| Relay package `relay-640eeab-overlay.tar.gz` (366,848 B; 140 files; owner 0:0, mtime fixed, modes 644 and 755) | local scratch and `~/guest-build/inj/relay/` on the VM | `bf6d2d56ecfff31389f42585674867309545e9f6b154dbb90121d4c3f89e803d` |
| Base commit | `git archive` of HEAD | `640eeab02a8d881969867712f96ee1c309a87bde` |
| Tailscale 1.104.6 deb | inject disk `debs/` | `193acb9d298f2a00f157217cf574820a7ebea691d41afbb8ca40c1d54e888d3e` |
| age 1.1.1 deb | inject disk `debs/` | `22ed034e16d8a7662d94dbb8d9f644f01284c6d87bc6b619903e38ba91125337` |
| `inject.img` (128 MiB, rebuilt, now also holds the Relay package; `SHA256SUMS` covers both debs and the tarball) | `~/guest-build/inject.img` | `1a141081c91b726ae04ffe2993f500b504cdd11b217736a1385ff0e44a17aa95` |
| `root.pre-install.img` (previous image, unchanged; equals the earlier recorded hash) | `~/guest-build/` | `7170d076af23f7cb0a95e376fe37e7fdcf9a310f8a3711ad6d8ab66a6f775488` |
| `root.img` (debugfs-edited, pre-boot, first boot not yet run; this is what each launch copies into the jail) | `~/guest-build/root.img` | `2642eec63043c8d8eb09236e0998960bcb0604af4dfde766ea4ecf0d4d0ce81f` |
| `root.relay-installed.img` (post-boot copy of the `rv2` jail disk: age, Tailscale and Relay installed, first-boot stamp set; `e2fsck -fn` clean) | `~/guest-build/` | `77f3aab57808a829bd7998aa4a5fa41f808ebc8903b96dc14beefcaea60c2a03` |
| `results.img` (from the `rv2` run, contains the logs) | `~/guest-build/results.img` | `c548223b8f515cf9590fc279f7dafee4f1c4c65e107d565919e7a11d063be9cf` |
| `/etc/relay-test-partition` | in the image | file content is the JSON of `partition_id` and the random salt; `partition_id` begins `d9c1eae2a1d3` (full value in the file) |
| Guest scripts and units | `~/guest-build/stage2/` | not individually hashed; sources are small text files, listed in the debugfs log `debugfs2.log` and `cmds2.txt`, `cmds3.txt` |

The earlier `rv1` run used a tarball with `pwa/server.mjs` and `pwa/public/app.js` at mode 600 (taken from the working tree), which made `relay` unable to read them. That tarball (SHA-256 `8a33ec7f2f3035053fb8bca40c02ac05675d1bb60511d629b779cdd71c2111b6`) is superseded; the final tarball has the same file contents with mode 644.

### Overlay file list (exact)

From the working tree (not in 640eeab):
- `pwa/lib/access-key.mjs`
- `pwa/public/login.html`
- `pwa/public/login.js`
- `pwa/public/login.css`
- `tools/hash-access-key.mjs`
- `tools/make-partition-file.mjs`
- `pwa/test/access-key.test.mjs`
- `pwa/test/guest-egress.test.mjs`
- `deploy/guest-egress/allowlist.txt`
- `deploy/guest-egress/core-proxy.mjs`
- `deploy/guest-egress/front-relay.mjs`
- `pwa/server.mjs` (working-tree version, replaces the committed file; verified byte-identical to the working tree)
- `pwa/public/app.js` (working-tree version, replaces the committed file; verified byte-identical)

Everything else in the tarball is the committed 640eeab tree (`git archive`), including `docs/`.

### Scratch files kept (sizes in `~/guest-build`, apparent size 27 GiB, 8.5 GiB real because most images are sparse)

Images (apparent): `root.img`, `root.pre-install.img`, `root.relay-installed.img` 8,589,934,592 B each; `inject.img`, `inject.v1.img` 134,217,728 B each; `results.img`, `results.v1.img` 536,870,912 B each. Also `tailscale_1.104.6_amd64.deb` 40,771,946 B, `age_...deb` 1,629,868 B, directories `inj`, `cx`, `dl`, `debs`, `gpg`, `qemu`, `tools`, `stage`, `stage2`, serial logs (`serial-rv1.log` 53,292 B, `serial-rv2.log` 52,563 B), journal extracts (`journal-rv1.txt` 94,683 B, `journal-rv2.txt` 91,434 B), Firecracker logs, `launch2.sh`, `run2.sh`. Host free disk after the work: 52 GiB; MemAvailable about 3.2 GiB. Nothing was deleted except the two jail directories.

## Results disk on the host (read with `debugfs` after shutdown)

Contents after `rv2`: `heartbeat.json` (281 B), `heartbeat.log` (1,063 B), `journal-export.txt` (91,434 B, `journalctl -b -o short-iso-precise`, capped at 32 MiB), `shutdown.marker` (`2026-12-09T20:18:50Z stop-flush-done`, proves the stop-time flush and unmount ran). Design: `relay-guest-results.service` (oneshot, RemainAfterExit) mounts `/dev/vdc` at start and does the final flush and unmount in `ExecStop`; `relay-guest-heartbeat.timer` runs `relay-guest-heartbeat.service` (the same script) every 60 s. Serial forwarding of warnings is unchanged.

## Verification harness (a test artifact left in the image)

`relay-guest-verify.service` runs only when the kernel command line contains `relay.verify=1` (`ConditionKernelCommandLine`). It prints `RGV|` lines, flushes the results disk and reboots so the VMM exits. A normal boot without that flag does nothing, so it cannot reboot-loop. `launch2.sh` adds the flag, the results drive and copies `results.img`, the post-boot root disk and the Firecracker log back to `~/guest-build`.

## Decisions and additions not literally in the request

- `CODEX_HOME` and `RELAY_PREFERENCES_FILE` point into `/home/relay/.relay-test`. With `ProtectSystem=strict` and a single ReadWritePath, Codex could not otherwise write its login state, and preferences would have gone to a production-like default. `RELAY_LOG_FORMAT` and `RELAY_TEST_OWNER` are set as requested but nothing in the current code reads them (the access-key auth log is JSON regardless).
- Added a disabled `relay-test-codex-login.service` (manual, no `[Install]`, proxy env, `CODEX_HOME`). Not started. `codex login --help` in the guest shows the 0.162.1 subcommands as `status` and `help`; the plain `codex login` (with the device flow flag) was not run. The unit's `codex login --device-auth` ExecStart is therefore unverified; confirm the flag when the login is attempted.
- Tailscale deb installed with a temporary `policy-rc.d` (exit 101), then `systemctl disable tailscaled`; the guest confirmed enabled=disabled, active=inactive. The state dir for tailscaled (`/var/lib/tailscale`) was not created.
- The key file, when provided, must be owned by `relay` with mode 0600 (the service runs as `relay`; startup refuses group or world access). The directory `/etc/relay-test` is root-owned, so the key must be written by root and then `chown relay:relay`.
- Start-limit: `StartLimitBurst=3` in 300 s, so repeated failures leave the unit `failed`; use `systemctl reset-failed` and start it after the key is present.
- Added `multipathd.socket` mask (friction fix from the last run). Did not mask snapd.

## Friction log

| Step | Time lost | What happened | Fix idea |
| --- | --- | --- | --- |
| `launch2.sh` permissions | ~1 min | `systemd-run` could not execute it (`Permission denied`) because the file was created without the execute bit | `chmod 755` when creating wrapper scripts. |
| Overlay file modes (`rv1`) | ~4 min | Working-tree `pwa/server.mjs` and `pwa/public/app.js` were mode 600; they were packed as-is, so the `relay` user got `EACCES` (access-key tests did not load, service failed with `ERR_ACCESS_DENIED`-style open error instead of the reason code). Caught by the verify run | Normalize tarball modes (`chmod 644`) before archiving; `firstboot` now also runs `chmod -R go-w,a+rX /opt/relay`. |
| Serial console | ~1 min | Oneshot `StandardOutput=journal+console` still does not reach the serial console, so the `RGV|` lines are only in the guest journal. The results disk solved it: lines were read from `journal-export.txt` | Keep the results disk as the evidence channel. |
| machine-id | ~2 min | The cloud image ships an empty `/etc/machine-id`, and the partition file is bound to it, so a regenerated id on each jail copy would break the binding | Fixed by writing a generated id into the image (done). |
| Debugfs install volume | note | `debugfs` has no recursive write, so the Relay tree is delivered as a tarball on the inject disk and extracted at first boot, not written to the image offline | Acceptable; first boot installs it and `root.relay-installed.img` holds the result. |
| Memory peak | note | cgroup `memory.peak` 1,258,938,368 B (page cache from copying 8 GiB images), above MemoryHigh 1200M, same as before | Reflinks or hard links for the image copy. |
| Boot time | note | First boot about 41 s including `dpkg -i` of age and Tailscale and the tar extract | Fine for tests. |
| `snapd.seeded.service` | cosmetic | Reported failed during shutdown (killed by shutdown) | Mask snapd in the image. |
| Node warning | cosmetic | `ExperimentalWarning: SQLite` on every start | Ignore, or `NODE_NO_WARNINGS=1` if noise matters. |

## What this does not prove

- No successful login, session, Codex turn or workspace flow; the service has not run past startup refusal. P0 (service up, loopback listener, health 401) onwards is untested because the key does not exist.
- Whether Codex itself honours `HTTPS_PROXY` is still untested. Tailscale was not started, so its proxy variables and the allowlist for its hosts are unverified.
- Only first-boot behaviour was exercised (two boots from the pristine disk). The installed image `root.relay-installed.img` was never booted a second time, so a normal (non-verify) boot with the stamp set is untested.
- The cgroup delegation drop-in was applied to a unit that never reached the running state; delegated cgroup writes by the service are unproven.
- This run did not add or exercise `tailscale serve`, sshd on `tailscale0`, or the vsock log shipper.

## Decisions still needed from the user

1. **Access key.** Choose a key and produce the hash on a trusted machine (`node tools/hash-access-key.mjs`, key via stdin). The `key.scrypt` record must be delivered to the guest as `/etc/relay-test/key.scrypt`, owner `relay`, mode 0600. Decide the delivery path (for example a second inject disk written by you, or a one-time write over the future Tailscale ssh) since the inject disk is read-only and nothing in the image holds the key.
2. **Tailscale auth key.** A single-use, short-lived, tagged (`tag:relay-beta`) key on the dedicated beta tailnet, and the beta tailnet itself must exist. Also confirm the egress allowlist for DERP and control hosts after the first `tailscale up`.
3. **Codex device login.** The owner approves the device code in the browser as `relay` with `CODEX_HOME` set (`relay-test-codex-login.service` or manual `codex login` as `relay`). Confirm the exact device-auth flag for 0.162.1.
4. **Desktop joining the new tailnet** (or the share into the owner's account) so a browser can reach the guest PWA; the guest still has no inbound path (no `tailscale serve` configured).
5. Whether to keep `root.relay-installed.img` as the working disk or start from `root.img` (a pristine pre-boot image) for the next run; and when the scratch images can be deleted after the Relay flow is verified.
