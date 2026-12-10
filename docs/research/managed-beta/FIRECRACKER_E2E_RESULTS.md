# Firecracker E2E run: results, friction and teardown (10 December 2026)

First end-to-end run of the managed-beta guest on the Relay VM host (Firecracker 1.10.1, jailer, netns `relaylab`, kernel 6.1.102, Ubuntu 24.04 guest, Relay `5d11575`, beta tailnet shared into the operator's main tailnet). Plan: [FIRECRACKER_E2E_PLAN](FIRECRACKER_E2E_PLAN.md). Step-by-step commands and run logs: [TAILSCALE_BETA_SETUP](TAILSCALE_BETA_SETUP.md) §4–§16.

**Verdict:** phases P0–P3 and P5–P10 passed or were partly covered; **P4 (real Codex turn) is a STUB** because the signed-in ChatGPT account has no Codex access. The plan's exit gate for Phase 1 ("all PASS, none STUB") is **not met**, so runtime qualification (B02) stays partial. Nothing in the run suggests Firecracker should be abandoned: no gate was lost to the runtime, and every blocker was configuration, image build or account entitlement.

## Phase results

| Phase | Result | Notes |
| --- | --- | --- |
| P0 Service up | PASS | Unit active, loopback-only listener, health 401, also over HTTPS on the tailnet |
| P1 Key login | PASS | Five wrong keys 401, sixth 429; correct key signs in; no key, token, cookie, scrypt record or bearer string in serial logs, VMM logs, results files or the guest journal export (checked after the run) |
| P2 Codex login | PASS (flow) | Connect Codex card (`5d11575`) produced a link and one-time code and the owner completed the device login. Entitlement missing on the account, see friction 12 |
| P3 Workspaces | PASS (seeded) | Both sample workspaces listed in the PWA. Creating one from the phone folder picker was not exercised |
| P4 Real Codex turn | STUB | Account without Codex access |
| P5 PWA and API | PASS | Loaded over the tailnet, workspaces, changes and files returned correctly (owner check) |
| P6 Changes and diff | PASS | Changes tab and diff correct for `git-sample` (owner check) |
| P7 Plain transfer | PASS | Pull and push verified by SHA-256 including `.env` |
| P8 Conflict | PASS (partial) | Both dry runs report `CONFLICT`, real push refused, both copies unchanged. Pull during an active turn not tested (no turn). Merge for plain folders does not exist |
| P9 Git transfer | PASS (pull only) | HEAD, index blob, staged/worktree split and untracked file match. Repeat Git push and merge not run |
| P10 Cleanup | DONE (two owner steps pending) | See teardown |
| Fault injection (wrong key, 404, Codex killed, denied host, service killed, disk 95%, shipper paused) | NOT RUN beyond wrong key | Heartbeat and results disk worked; the rest remains |

Host health through the run: production `relay-pwa` PID 580301, 0 restarts, health 401 at every check; egress units active; guest memory peaked at about 1.26–1.4 GB of host cgroup memory (page cache from disk copies, fixed by hard-linked disks).

## Friction log (consolidated, with owner and fix)

| # | Where | What happened | Cost | Fix / automation | Checklist |
| --- | --- | --- | --- | --- | --- |
| 1 | Tailscale | First join failed: `tag:relay-beta` not in `tagOwners` | 1 boot | Policy file applied by the provisioner, not by hand | B06 |
| 2 | Guest kernel | No TUN device, so userspace networking and no `tailscale0` | design | `serve` for HTTPS and TCP works in userspace mode (verified); keep as the standard | B06 |
| 3 | Guest access | No login channel into a running guest. Every change was a hand-written `debugfs` image edit (about ten images) and a reboot | hours | Provisioner owns image build; early SSH or a vsock command channel for the operator | B05, B07 |
| 4 | Codex login | Device code appeared only after a console-wrapper workaround; first code expired unseen | 2 boots | Connect Codex card (built) | F01, F02 |
| 5 | Persistence | Launcher copied disks in and out; a killed or timed-out run discarded the guest's certificate and state, causing 7 certificate orders and a probable Let's Encrypt limit | ~1 h | Hard-linked persistent disks (`launch12.sh`); never discard a disk holding a certificate | B09 |
| 6 | Hostname | Admin rename changed `Self.DNSName` but not the certificate domain; saved serve config stayed on the old name | 3 boots | In-guest `serve reset`, `set --hostname`, then `serve`; unique stable hostname per guest | B06 |
| 7 | Resource limits | Soft memory limit hit 8,643 times; 8 GB disk copy per boot filled page cache | slowdown | No per-boot copy; per-guest limits measured in Phase 2 | B04 |
| 8 | Operator access | Desktop is on a different tailnet from the guest; shared node name reached the desktop after a delay | 15 min | Machine share or invite flow tested; wait for sync and verify with `getent hosts` | B06 |
| 9 | SSH | `relay` user had `nologin`; Ubuntu 24.04 socket-activated sshd ignores `ListenAddress`; no host keys in the image; helper env and registry needed per guest | 2 boots | Provisioner writes `ssh.socket` drop-in, `ssh-keygen -A`, fingerprint to operator, helper env (RLY-024) | B03, C07 |
| 10 | CLI | `relay` finds hosts only through `~/.ssh/config` aliases | manual | `relay setup-host` writes the Host block and a separate pinned known-hosts file (implemented, fake-SSH tested; live run pending); `relay preflight` diagnoses it | C05, C07 |
| 11 | Secrets | First pull copied `.env` with no consent prompt | risk | Consent and opt-out | C10 |
| 12 | Codex | Card says "Signed in" for an account that cannot use Codex | confusion | Check entitlement before enabling AI tasks; show plan requirement | F05 |
| 13 | Conflicts | Plain-folder conflicts only report `CONFLICT`; no merge or guided resolution | manual | Reviewed resolution for plain folders | D05 |
| 14 | Dry runs | `pull --update` and `push` previews are separate commands and easy to skip | usability | One status view | D03 |
| 15 | Process | A command I had stopped mid-way had already run (guest stop, memory-limit edit, relaunch); a script sharing stdin with a piped secret ran only partly | rework | Provisioner takes secrets by file, runs as a single reviewed script, and is idempotent | B07 |
| 16 | Access control | Beta tailnet is still allow-all; the guest listed another member's device | risk | Default-deny policy plus isolation checks before any tester joins | B10 |

## Teardown record (P10)

Done by the operator side:
- Codex: the guest reported "Not logged in" (the earlier login lived on a discarded disk copy); no credential remained on the guest.
- Guest stopped; no Firecracker process; jail directories deleted; failed units reset.
- Deleted every disk image that carried an identity or secret (node key, certificate, access-key record): all `root.ts*`, `root.tsB`–`root.tsH`, `root.g1` and matching results disks. Kept the identity-free base images, injection disk, assets and launch scripts. VM scratch directory shrank from 31 GB to 8.5 GB.
- Desktop: removed the test SSH alias (config restored to its pre-run content), the pinned known-hosts file, the dedicated test keypair (shredded), the local test copies and their import receipts and pairings, the access-key hash file and the scratch tarball. Encrypted artifacts under `~/.relay-v0/artifacts` were left to expire under the retention policy.
- Production re-check: `relay-pwa` PID 580301, 0 restarts, health 401; egress units active; netns `relaylab` left in place as one-time infrastructure.

Left for the owner:
1. In the beta tailnet admin console delete the node `relay-beta-1` and remove the machine share to the main account (the auth key was single-use and is already consumed).
2. In ChatGPT, review and remove the device or session created by the Codex login (security settings).

## What this run proves and does not prove

Proves: Firecracker guest boots with persistent disk, runs Relay in access-key mode, joins the tailnet in userspace mode, serves the PWA over private HTTPS and SSH over `serve --tcp`, supports first pull, push and conflict refusal for plain and first pull for Git workspaces, and leaves no secret-shaped strings in the logs checked.
Does not prove: a real Codex turn, repeat Git handoff and merge, writer fence under a live editor, per-guest limits, cross-guest isolation (single guest), disk-full and fault injection, physical-phone behavior, or a clean fully scripted install.
