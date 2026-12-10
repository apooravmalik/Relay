# Firecracker E2E plan: Relay beta guest with real Codex

Status: planned and partly approved on 2026-12-07. Production controller `relay-pwa` (MainPID 428640) is not changed by this plan.

## Approved decisions

1. One-time host sudo for a network namespace, a tap device, the jailer and a dedicated `relaylab` user.
2. Dedicated beta tailnet, shared into the owner's account.
3. Codex device login with the owner's own account. Test partitions are killed after use. Users get a single onboarding command instead.
4. Build the key-login mode and deploy it to the test guest. Fix RLY-024 (separate guest registry, roots, state and helper) as part of this work.
5. Guest kernel: use the supported 6.1 kernel, not the unsupported 6.8 kernel.
6. Proxy hosts not on the allowlist are decided by the operator during the run.
7. QEMU is an approved fallback if the Firecracker persistence gate fails.

## Runtime

Firecracker 1.10.1 with its jailer, verified archive SHA-256 `36112969952b0e34fadcfca769d48a55dc22cbba99af17e02bd0e24fc35adc77`.

Gate F0 (persistence) runs first, unprivileged and without network, to test a persistent disk, systemd, and vsock. It must pass before anything is installed. A separate run with the full network path follows after the sudo setup.

## Gate F0: persistence

- Guest disk from the verified Ubuntu 24.04 image, with the 6.1 kernel instead of 6.8 once approved.
- Boot 1 reaches multi-user, writes a marker, then `systemctl reboot` with `reboot=k` exits the VMM cleanly.
- Boot 2 re-reads the same marker hash.
- vsock round-trip works.
- Failure stops the run and nothing is installed.

## Network path

Guest `eth0` → tap `rlab0` → netns `relaylab` → front relay (`192.168.253.1:3128`) → core proxy (host netns, unix socket only).

- Netns has only `lo` and the tap, no outbound routes, `ip_forward=0`.
- Core proxy accepts CONNECT on 443 only, checks exact hostnames, resolves on the host, denies any private, loopback, link-local, CGNAT, tailnet or metadata address, and connects to the vetted IP.
- Allowlist (unverified until discovery): Codex (`auth.openai.com`, `chatgpt.com`, `api.openai.com`); Tailscale (`controlplane.tailscale.com`, `login.tailscale.com`, DERP hosts, `acme-v02.api.letsencrypt.org`).
- Each connection writes one JSON line. Denied hosts are logged, never added automatically.

## Tailscale in the guest

- Beta tailnet. Guest tagged `tag:relay-beta`, ephemeral single-use key that expires in 1 hour.
- `tailscale serve` exposes only the local PWA. Never Funnel.
- sshd bound to `tailscale0` only.
- Denial checks: guest must not reach the host's loopback controller, the host public IP, or the production tailnet name.

## Relay build in the guest

- Base revision `dc881eb` plus the key-login and logging changes. Shipped as `git archive` with recorded SHA-256.
- Artifacts are downloaded on the host and injected: Node 22.18.0 (checked against SHASUMS256), Codex 0.162.1 (checked against its release and npm integrity), `age` 1.1.1 `.deb`.
- Separate guest state: its own controller state dir, workspace registry, workspace roots and helper config (RLY-024).

## Key-login mode (new code)

- Off by default. The existing owner-header path is unchanged.
- Refuses to start unless: the partition file is root-owned and bound to this machine's ID; the unit is not `relay-pwa.service`; the Tailscale-login variable is unset; the key file is scrypt-hashed and not world-readable.
- Login: unauthenticated routes are only `/login`, its assets and `POST /api/auth/login`. scrypt with timing-safe comparison. 5 tries per minute, then 429.
- Success issues a random 32-byte token in a `__Host-` cookie (Secure, HttpOnly, SameSite=Strict, 2 hours). Only the token hash is kept, in memory. Logout route provided.
- `tools/hash-access-key.mjs` reads the key from stdin only.
- Logs record outcome and counts only, never the key, token, cookies or bodies.

## Test phases (30-minute cap; each PASS, FAIL or STUB)

| # | Phase | Pass criteria |
|---|---|---|
| P0 | Service up | Active, loopback-only listener, unauthenticated health 401 |
| P1 | Key login | Wrong key 401, sixth try 429, right key sets cookie, health 200, logout 401; no key or token in any log |
| P2 | Codex login | Device auth as guest `relay` user; owner approves; account reads as signed in |
| P3 | Workspaces | Create a plain and a Git workspace from the PWA |
| P4 | Real turn | Codex writes `hello.txt` with exact content; hash matches. On failure, label the run STUB with the reason |
| P5 | PWA and API | Phone loads over tailnet; workspaces, sessions, changes, files and event stream return 2xx |
| P6 | Changes and diff | `/changes` lists `hello.txt`; `/diff` matches `git diff` |
| P7 | Plain transfer | Pull dry run then apply; both sides' SHA-256 manifests match; push round-trip matches |
| P8 | Conflict | Edit the same file on both sides; pull and push dry runs show the blocker; neither side changes; merge reports conflict; resolve and verify; a pull during an active turn is refused |
| P9 | Git transfer | Commit, stage, and leave a worktree edit; compare HEAD, index and worktree hashes |
| P10 | Cleanup | Teardown checklist below |

## Logging and monitoring

| Layer | Source | Reaches host by |
|---|---|---|
| PWA | JSON line per 4xx/5xx (request ID, route, status, error code, message cut to 300 chars); startup error codes | Guest journal |
| Codex | Session failure reason plus redacted stderr tail | Guest journal |
| Guest system | journald warnings, failed units, OOM | Serial console |
| Structured logs | Log shipper sends warnings and heartbeats over vsock | Host socket writes a capped file |
| Proxy | Allow/deny JSON lines | Host file |
| Tailscale | tailscaled journal; status in heartbeat | Guest journal |
| VMM | Firecracker logger and metrics | Files in the jail |
| Results bundle | Results JSON, hashes, friction log, journal export | Results disk, read on host with `debugfs` after shutdown |

Heartbeat every 15 s: uptime, memory, disk, unit state and restart count, loopback health, failed units, Codex process count, Tailscale state.

Caps: serial 5 MiB, vsock log 50 MiB, proxy log 20 MiB, VMM log 10 MiB. Retention 7 days.

Fault injection, each must appear in the host view: wrong key, nonexistent workspace (404), Codex killed mid-turn, denied host, service killed (restart count rises), disk filled to 95%, log shipper paused (heartbeat-missed alert).

## Friction log

One JSON line per event in the results bundle: timestamp, phase, step, actor, action, expected, actual, outcome (ok, friction, blocker, workaround), minutes lost, manual steps, needs-root, needs-user-presence, error code, fix idea. Record every command, every wait on the user, every denied host, every image hand-edit, every missing checksum source, time to private phone access, time to first verified import, and every retry.

## Safety and teardown

Watchdog (1 s, stops the VMM on breach): available memory below 1 GiB, free disk below 10 GiB, production MainPID or restart count changed or health not 401, `oom_kill` changed, any log over its cap, heartbeat missing over 180 s, wall time over 45 min.

Teardown, in order:
1. `codex logout`; owner also revokes the session in ChatGPT security settings.
2. `tailscale logout`; delete the node and revoke the auth key.
3. Remove the desktop's known-hosts entry and paired copies.
4. Guest reboot so the VMM exits.
5. Extract the results bundle.
6. Stop the Firecracker, proxy and front-relay units; `reset-failed`.
7. Delete the netns (removes the tap).
8. Delete the jail directory; optionally remove `relaylab`.
9. Re-check production fingerprint.

Fallbacks: QEMU persistent guest with restricted user networking to the proxy socket, if F0 fails.

## Open items

- Confirm the proxy host list through discovery.
- Confirm Codex honours the proxy environment variables.
- Confirm the 6.1 guest kernel boots under Firecracker and loads the required virtio drivers.
