# Beta tailnet setup, guest enrollment and desktop test

Operator runbook for the managed beta (Firecracker guests, [ADR 0001](../../architecture/0001-firecracker-guest-runtime.md)). Goal: **the tester provides only an access key; the operator side does everything else.** Every command is recorded here so it can become the onboarding script. Mark each step in the friction table at the bottom as you run it.

For the current versioned live sequence (`relay-admin` egress, provisioning, revocation and
destruction) and the tester procedure, use [OPERATOR_RUNBOOK](../../sprint/OPERATOR_RUNBOOK.md).
This page keeps the tailnet setup (§1-3) and the December run logs.

Status: **guest join run on 10 Dec 2026 (steps §4 only; §5–§8 pending).** Commands marked *(unverified)* have not been tried in this repo's setup. Nothing here contains a secret: keys are read from files or the environment, never pasted into history.

## 0. Design in one picture

```
operator desktop (TUN, normal tailscale) ──┐
tester phone/desktop (invited, see §6) ────┼── beta tailnet ── guest (Firecracker, userspace tailscaled, tag:relay-beta)
                                           │                      ├─ tailscale serve → PWA 127.0.0.1:4388 (HTTPS)
                                           │                      └─ tailscale serve --tcp → sshd 127.0.0.1:22 (unverified)
guest egress: only via the allowlisting proxy (deploy/guest-egress), never direct
```

Facts that shape the steps (from [TAILSCALE_GUEST_RESULTS](TAILSCALE_GUEST_RESULTS.md)):
- Guest kernel 6.1.102 has no TUN, so the guest runs `tailscaled --tun=userspace-networking`. There is **no `tailscale0`**, so sshd cannot bind to it. Use `tailscale serve`.
- Traffic is DERP-only (47–78 ms). No direct path. Expect slow large transfers.
- `tag:relay-beta` must exist in `tagOwners` or registration fails with "requested tags are invalid or not permitted".
- A Linux desktop runs one tailnet login at a time. For the desktop test either switch it to the beta tailnet or use a second profile (§5).

## 1. Create the beta tailnet (once, in the admin console)

1. Sign in at the Tailscale admin console with the beta account and create/confirm the tailnet. Note its name (the `-` in API paths means "this tailnet").
2. **DNS** → enable MagicDNS and **HTTPS Certificates** (needed for `tailscale serve --https`).
3. **Access controls** → replace the policy file with the policy in §2.
4. **Settings → OAuth clients** → create a client with scope `auth_keys` (write) and tag `tag:relay-beta`. Save the client ID and secret to `~/.config/relay-beta/oauth` (mode 0600). This lets the operator mint a fresh single-use guest key per tester **without handing keys around by hand**.
   - Fallback if OAuth is unavailable: create an API access token (expires in ≤90 days) and store it the same way.

## 2. Access policy (paste into Access controls)

Minimum policy: operator manages tags; testers can reach only their own guest; guests cannot reach each other or the operator.

```jsonc
{
  "tagOwners": {
    "tag:relay-beta": ["autogroup:admin"],        // all guests; add tag:guest-<id> per tester later (§6)
    "tag:operator":   ["autogroup:admin"]
  },
  "acls": [
    // operator devices can reach every guest on the PWA and SSH ports
    { "action": "accept", "src": ["tag:operator", "autogroup:admin"], "dst": ["tag:relay-beta:443,22,2222"] }
    // testers: add one rule per tester in §6, scoped to their own guest only
  ],
  "ssh": []   // Tailscale SSH stays off until its userspace behavior is verified
}
```

Default-deny means guests initiate nothing toward each other or the operator. Verify with §7 checks.

## 3. Mint the guest key (operator desktop, no manual copy)

Reads OAuth secrets from the file, writes the auth key to a 0600 temp file, never echoes it.

```bash
# one-time: ~/.config/relay-beta/oauth contains two lines: CLIENT_ID=… and CLIENT_SECRET=…
set -a; . ~/.config/relay-beta/oauth; set +a
TOKEN=$(curl -fsS -d "client_id=$CLIENT_ID" -d "client_secret=$CLIENT_SECRET" \
  -d grant_type=client_credentials https://api.tailscale.com/api/v2/oauth/token | jq -r .access_token)

umask 077; KEYFILE=$(mktemp)
curl -fsS -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"capabilities":{"devices":{"create":{"reusable":false,"ephemeral":false,"preauthorized":true,"tags":["tag:relay-beta"]}}},"expirySeconds":3600,"description":"relay-beta guest"}' \
  https://api.tailscale.com/api/v2/tailnet/-/keys | jq -r .key > "$KEYFILE"
echo "key file: $KEYFILE"      # single use, expires in 1 hour; shredded after the guest joins (§4)
```

*(unverified)* — API path and field names are from Tailscale's API docs; confirm on first run.

## 4. Join the guest (host-side, no guest login channel)

The guest has no interactive login; the run uses the existing results-disk and one-shot unit pattern (`~/guest-build` on `relay-do-v0`, scripts in `stage2/`). Inject the key as before (`inject-key3.sh`-style `debugfs` write to `/etc/relay-test/tailscale-authkey`, root 0600), then boot with `launch*.sh`. The one-shot unit runs:

```bash
tailscale up --authkey=file:/etc/relay-test/tailscale-authkey \
  --advertise-tags=tag:relay-beta --ssh=false --hostname=relay-beta-guest --accept-dns=true
shred -u /etc/relay-test/tailscale-authkey
```

`/etc/default/tailscaled` must contain `FLAGS="--tun=userspace-networking"` and the proxy drop-in must be present (already true in `root.ts.img`).

**Per-guest identity rule:** never copy `/var/lib/tailscale` between guests. Each tester's guest is built from the identity-free base image and joins with its own key. The current `root.ts.img` already holds a node key, so treat it as the *test* guest only.

## 5. Serve the PWA and test from the operator desktop

On the guest (added to the one-shot unit once Relay is started with its key file):

```bash
tailscale serve --bg --https=443 http://127.0.0.1:4388      # PWA over private HTTPS, never Funnel
tailscale serve status
# SSH path (unverified in userspace mode): forward a TCP port to loopback sshd
tailscale serve --bg --tcp=2222 tcp://127.0.0.1:22
```

On the operator desktop (Fedora):

```bash
# join the beta tailnet. This signs the desktop out of the main tailnet; to keep both, use a second profile:
sudo tailscale switch --list                 # existing profiles
sudo tailscale login --accept-routes=false   # opens browser; creates a second profile (unverified flags)
tailscale status | grep relay-beta-guest
tailscale ping relay-beta-guest              # expect DERP, 47–78 ms
curl -sS -o /dev/null -w '%{http_code}\n' https://relay-beta-guest.<tailnet>.ts.net/api/health   # expect 401 before login
```

Then open the same URL in the desktop browser, sign in with the access key, and continue with E2E phases P1–P9 from [FIRECRACKER_E2E_PLAN](FIRECRACKER_E2E_PLAN.md). Test SSH separately:

```bash
ssh -p 2222 relay@relay-beta-guest.<tailnet>.ts.net          # unverified: needs sshd and an authorized key in the guest
```

## 6. Tester access (what the tester sees)

Goal: tester installs Tailscale, accepts one invite, enters the access key. Nothing else.

Per tester `ID` (operator desktop, API with the §3 token — all unverified):

1. Add `tag:guest-ID` to `tagOwners`, and mint the guest key with that tag instead of `tag:relay-beta`.
2. Add one ACL rule: `src` = the tester's user, `dst` = `tag:guest-ID:443,2222` (no other destination).
3. Invite the tester's email to the tailnet (admin console → Users → Invite) — or share only the one machine to their own tailnet from the Machines page. Pick one and record the friction of each (the design doc lists both; see [ONBOARDING_DESIGN](ONBOARDING_DESIGN.md)).
4. Send them: the guest URL, plus a separate message with their access key. Nothing else to install.

**Tester-provided input: the access key only.** The operator generates and hashes it (`tools/hash-access-key.mjs`) and places the record on the guest; the tester types the plain key on the login page.

## 7. Isolation checks (run before any tester joins)

From the guest (via the one-shot unit or results disk), all must **fail**:

| Check | Expected |
| --- | --- |
| Reach another guest's tailnet IP | blocked by ACL |
| Reach the operator desktop | blocked by ACL |
| Reach host loopback `127.0.0.1:4388` of the production controller, the host public IP, metadata `169.254.169.254` | blocked by namespace/proxy |
| Reach any non-allowlisted internet host | proxy denial logged |

From a tester identity: can open only their own guest's PWA and port 2222; cannot see other guests in `tailscale status`.

## 8. Teardown (per guest)

The full revocation order is in [OPERATOR_RUNBOOK §I-J](../../sprint/OPERATOR_RUNBOOK.md#i-revoke-a-tester-not-run):
1. Remove the share or invite and the ACL rule.
2. Delete the node.
3. Revoke unused keys.
4. Run `relay-admin stop`, then `relay-admin destroy --release-slot`.

```bash
# guest: tailscale logout   (before shutdown; via the one-shot unit)
# operator: delete the node in the admin console or via API:
curl -fsS -X DELETE -H "Authorization: Bearer $TOKEN" https://api.tailscale.com/api/v2/device/<DEVICE_ID>
# revoke the guest key if unused:
curl -fsS -X DELETE -H "Authorization: Bearer $TOKEN" https://api.tailscale.com/api/v2/tailnet/-/keys/<KEY_ID>
shred -u "$KEYFILE"
```

## 9. Friction log (fill in while running)

Record time lost, manual steps, whether it needed root or the user, and a fix idea. These rows become the automation backlog.

| # | Step | Result | Minutes | Manual? | Needs user? | Friction / fix idea |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | §1 create tailnet, MagicDNS, HTTPS certs | | | | | |
| 2 | §1 OAuth client with `auth_keys` + tag | | | | | |
| 3 | §2 policy accepted, tag exists | | | | | |
| 4 | §3 mint single-use key via API | SKIPPED (user supplied key by file) | | Yes | Yes | Needs OAuth client to remove the manual key step |
| 5 | §4 guest joins, shows in `tailscale status` | PASS (`tsB1`, IP 100.110.40.64, tag:relay-beta, ~55 s boot) | ~10 | Image prep and key injection by hand-written debugfs scripts | Key file placed by user | Auto-script the image prep (`prep-tsB`) and key injection; key arrived world-readable (644), tighten to 600 on receipt |
| 6 | §5 `tailscale serve` HTTPS works in userspace mode | PASS: valid cert via ACME through the proxy (`acme-v02.api.letsencrypt.org` allowed), `/api/health` 401, `/login` 200 from the desktop | ~8 | Image prep by hand | No | Add `relay-serve` unit to the base image; cert fetch took ~30 s on first boot ("Fetching TLS certificate" health notice) |
| 7 | §5 SSH via `serve --tcp` works | | | | | |
| 8 | §5 desktop reaches guest (machine share into main account) | PASS: `tailscale ping` 3/3 via DERP(bom), 47–79 ms, no direct path | ~5 | Share link created and accepted by user | Yes | Sharing needed no desktop sudo or profile switch; prefer it over a second profile. Offline nodes can be shared |
| 9 | §6 tester invite vs machine share | Share tested (operator's own account); invite not yet | | | | Share shows the node as `relay-beta-guest.tailde561a.ts.net` with the owner `mbansala18@` |
| 10 | §7 all isolation checks denied | | | | | |
| 11 | §8 teardown removes node and key | | | | | |

## 10. Open questions to answer from this run

- Does `tailscale serve` (HTTPS and TCP) work in userspace mode on the guest? Does the HTTPS certificate issue through the proxy (needs `acme-v02.api.letsencrypt.org` on the allowlist; DERP hosts are still unverified)?
- Does Tailscale SSH (`--ssh`) work in userspace mode, or is `serve --tcp` to loopback sshd the only option?
- Can the desktop keep both tailnets (profiles) without breaking the main one?
- Can a tester be limited to exactly one guest with an ACL, and can they list other nodes?
- Invite vs machine-share: which has less tester friction and a clean revocation?

## 11. Run log: first join on the new tailnet (10 Dec 2026)

- Image: fresh copy of `root.relay-installed.img` (identity-free) → `root.tsB.img`, with the one-shot join unit, `FLAGS="--tun=userspace-networking"` and `TS_NO_LOGS_NO_SUPPORT=true`. `e2fsck` clean.
- Key: 62 bytes, `tskey-` format, injected via `debugfs` (round trip matched), shredded in the guest after `tailscale up` and shredded locally afterwards. No `tskey-` string in the serial or VMM logs.
- Result: `tailscale up` rc=0; Self = `relay-beta-guest.tailde561a.ts.net`, tag `tag:relay-beta`, Online, backend Running. Control and DERP traffic went through the proxy (`CONNECT … 200`). `log.tailscale.com` noise silenced.
- Watchdog: production `relay-pwa` PID 580301 unchanged, 0 restarts; egress units active; no Firecracker process or unit left after exit. Memory peak 1.26 GB (image-copy page cache, same as before).
- **Findings:**
  1. The guest's status listed another tailnet member (an Android device of the tailnet owner). The default allow-all policy does not hide peers. Apply the §2 default-deny policy before any tester joins and re-check §7.
  2. The beta tailnet belongs to a different Tailscale account than the operator desktop and the VM host, so the desktop cannot see the guest until it joins the beta tailnet (§5, second profile) or the guest is shared into the main tailnet.
  3. No RTS lines reach the serial console in this image; read results from the results disk (`ts-run.log`) with `debugfs` after shutdown.

## 12. Run log: desktop reachability via machine share (10 Dec 2026)

- The operator shared `relay-beta-guest` from the beta tailnet into the main account and accepted it. The desktop listed it as offline while the guest was off.
- Booted `tsC1` from a copy of the joined image with the one-shot join unit replaced by a keep-running status reporter (no key, no `tailscale up`); capped at 480 s by the host unit.
- From the desktop: `tailscale ping relay-beta-guest.tailde561a.ts.net` → 3 of 3 pongs via DERP(bom), 47, 50 and 79 ms; `direct connection not established`. The node showed online in `tailscale status` once the guest was up.
- Node identity: tagged guest reconnected with the stored node key, no new auth key needed.
- Shorthand name `relay-beta-guest` does not resolve on the main tailnet; use the full `.tailde561a.ts.net` name.
- Not tested yet: `tailscale serve` HTTPS (certificate through the proxy), SSH via `serve --tcp`, the PWA over the tailnet, the default-deny ACL.

## 13. Run log: Relay service and `tailscale serve` (10 Dec 2026)

- Image `root.tsD.img` = joined image + `/etc/relay-test/key.scrypt` (87-byte scrypt record, owner `relay` uid 1001, mode 0600, round trip matched) + `relay-serve.service` (runs `tailscale serve --bg --https=443 http://127.0.0.1:4388` once the backend is Running). Relay build is still `640eeab` + overlay; rebuild from a committed SHA is pending.
- P0 PASS: unit active, one loopback listener on 4388, health 401, from the guest and over the tailnet.
- `tailscale serve` worked in userspace mode on the first try. TLS certificate issued through the proxy (ACME host already allowlisted; one allow line logged), verified by curl (`ssl_verify_result=0`).
- From the desktop: `/login` 200, unauthenticated `/api/workspaces` 401. Five wrong keys → 401 each, sixth → 429 (rate limit works). This used the shared source address, so wait a minute before a real login.
- Friction: when a script's stdin was shared with a piped secret the script silently ran partially; send secrets with `scp` and read scripts from files.
- Production unchanged: `relay-pwa` PID 580301, 0 restarts.

## 14. Finding: HTTPS certificate failures after repeated boots (10 Dec 2026)

- Symptom: `tailscale ping` worked and the PWA answered on loopback, but HTTPS through `tailscale serve` timed out (TLS alert `internal error`). Guest health read "Fetching TLS certificate via ACME for: <name>". ACME exchanges in the proxy log were short (about 3.7 KB up / 7.4 KB down) instead of the full 7.5 / 17 KB order seen on the first boots.
- Likely cause (inferred, not confirmed from the ACME error text): about 7 certificate orders for the same hostname in one day, because every boot started from a disk copy that was discarded, so the certificate never persisted. Let's Encrypt limits identical certificates to 5 per week.
- Renaming the machine in the admin console changed `Self.DNSName` but not the certificate domain Tailscale used, and the saved serve config stayed under the old name. Fix that worked: in the guest, `tailscale serve reset`, `tailscale set --hostname=relay-beta-1`, wait a few seconds, then `tailscale serve --bg --https=443 http://127.0.0.1:4388`. After that `CertDomains` listed the new name and HTTPS returned 200 with a verified certificate.
- Root-cause fix: the launcher (`launch12.sh`) hard-links the guest's disks into the jail instead of copying them in and out, so guest writes (certificate, Tailscale state, logs) land in the host file and survive a kill or timeout. It also removes the 8 GB copy per boot and most of the memory pressure.
- Rules for the onboarding script: never discard a guest disk that holds a certificate; request the certificate once per guest and persist it; use a unique, stable hostname per guest; set the hostname inside the guest before `serve`; budget at most a handful of boots per hostname per week until the certificate persists.
- The desktop (shared node) learned the new name after a short delay; use `getent hosts <name>` to confirm before opening it in a browser.

## 15. Run log: Connect Codex in the PWA (10 Dec 2026)

- The Connect Codex card (commit `5d11575`) produced a verification link and one-time code on the guest; the owner completed the device login in a browser and the PWA reported signed in. This is the first real run of the owner-scoped flow (P2).
- Friction: the signed-in account did not include Codex, so AI tasks cannot run. "Signed in" only proves ChatGPT authentication, not Codex entitlement. The card should check entitlement (for example through the app-server account read or a cheap probe) and say so, instead of leaving the user to find out on the first task.
- P4 (real Codex turn) is blocked until an eligible account or an API-key login is used.

## 16. Run log: SSH path and transfer phases on the guest (10 Dec 2026)

Setup added to the persistent guest disk (`root.g1.img`): key-only sshd on loopback (`10-relay-beta.conf`, `ssh.socket` listens on 127.0.0.1:22), `relay` user shell changed from `nologin` to `/bin/bash`, `authorized_keys` for a new dedicated test key (`~/.ssh/relay_beta_ed25519`), `relay-handoff` helper linked at `~/.relay-v0/bin` with an env file pointing at the guest's own registry and controller state (RLY-024), two seeded sample workspaces (`plain-sample` with a synthetic `.env`; `git-sample` with a staged change, a different worktree change and an untracked file), and `tailscale serve --bg --tcp=2222 tcp://127.0.0.1:22`.

| Phase | Result |
| --- | --- |
| SSH over `serve --tcp` in userspace mode | PASS. Strict host-key checking against the fingerprint the guest printed on its console (`SHA256:IvpMMUfz…`). Desktop alias `relay-beta-1` added to `~/.ssh/config` with a separate known-hosts file. |
| P7 plain pull | PASS. Dry run, then apply into a new folder; SHA-256 of `.env`, `README.md`, `hello.txt` match the guest. |
| P7 plain push | PASS. Edit plus a new file pushed (2 files); guest copy matches by SHA-256. |
| P8 conflict | PASS. Same file edited on both sides: `pull --update` and `push` dry runs both report `CONFLICT` for `hello.txt`; the real push is refused (`push_failed: CONFLICT`); both copies unchanged (hashes before and after identical). Plain folders have no merge command, so the user must reconcile by hand. Not tested: a pull during an active Codex turn (no turn could run). |
| P9 Git pull | PASS. HEAD, index blob id, staged vs worktree split and the untracked file all match the guest. Repeat Git push/merge not run. |
| P4 Codex turn | STUB. The signed-in ChatGPT account has no Codex access. |
| P3, P5, P6 (PWA workspaces, API, changes/diff) | Pending the owner's browser check. |

Friction found:
1. The `relay` account had no login shell, so every SSH command failed with "This account is currently not available". The helper path needs a real shell for the service user (or a forced-command design).
2. The `relay` CLI finds hosts only through `~/.ssh/config` aliases (or Lima), so onboarding must write a Host block and a pinned known-hosts entry; the host-key fingerprint must reach the tester through a trusted channel (here: guest console / operator).
3. sshd is socket-activated on Ubuntu 24.04; `ListenAddress` is ignored, so the loopback binding needs a `ssh.socket` drop-in.
4. Host keys did not exist in the image (cloud-init disabled): generate them at first boot with `ssh-keygen -A` and print the fingerprint for pinning.
5. The first pull copies `.env` with no consent prompt (checklist C10).
6. Plain-folder conflicts only say `CONFLICT`; there is no guided resolution (checklist D05).
7. The dry run for `pull --update` and `push` is separate and easy to skip; a single `relay status` view would help.
