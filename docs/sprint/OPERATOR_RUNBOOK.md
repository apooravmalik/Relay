# Operator runbook: managed-beta live qualification (M4.3)

Runbook version 1, 23 December 2026. It applies to the `relay-admin` that has `egress-up` and
`stage-release` (unit marker `relay-admin egress-up v1`), on branch `sprint/new-year-beta-2027`.
If the `relay-admin` you deploy is older or newer, check `relay-admin --help` against this page first.

Host: the Relay VM (`ssh relay-do-v0`), which runs Ubuntu 24.04, systemd 255, Node 22.18, and
Firecracker 1.10.1. The operator user is `relay`, and the state root is `~/relay-fleet`. Commands
marked *(desktop)* run on the operator desktop. All other commands run on the host from
`~/relay-fleet`.

**How to read the status tags**
- **[unit]**: covered by `python3 -m unittest discover -s deploy/relay-admin/tests` (91 tests)
  or `node --test pwa/test/guest-egress.test.mjs` (19 tests), with the host mocked.
- **[live]**: run on the real host. The date and the code version are given with each one.
- **[not run]**: never executed on the host. Treat the first live run as the test.

Design references: [PROVISIONER_DESIGN](../research/managed-beta/PROVISIONER_DESIGN.md),
[TAILSCALE_BETA_SETUP](../research/managed-beta/TAILSCALE_BETA_SETUP.md),
[BETA_RELEASE_GATES](../research/managed-beta/BETA_RELEASE_GATES.md).

## Status at a glance

| Step | Command | Unit-tested | Live-verified |
| --- | --- | --- | --- |
| A. Host prerequisites | admin, once | n/a | Mostly in place since Dec 2026 (read-only probe, 22 Dec) |
| B. Release staging | `stage-release`, `release-digest` | [unit] | Staging ran on the desktop from a clean clone at `755add6`. The staged dir passed `helper_release.py upgrade --dry-run` (integrity `verified`, selftest ok). Not yet copied to the host |
| C. Egress core | `egress-up`, `egress-status` | [unit] | [not run]. Generated unit passes `systemd-analyze verify` (systemd 259, desktop). The probe snippet got `403` from the real core proxy run locally |
| D. Plan | `plan` | [unit] | [live] read-only, 22 Dec (refused: egress core down, no auth key file) |
| E. Provision | `provision --yes` | [unit] | [not run] |
| F. Enroll-info, health | `enroll-info`, `status` | [unit] | [not run] with provision. `build`/`start`/`status` [live] at `d26db2e` and after PR #42 |
| G. Upgrade, rollback (guest) | `upgrade`, `rollback` | [unit] | [not run] with the new drain/health code. The old `upgrade` [live] 10 Dec, between two copies of one release |
| H. Backup, restore | `backup`, `restore` | no unit test of their own | [live] 10 Dec and after PR #42 |
| I. Revoke | tailnet console/API, `stop` | n/a | [not run] |
| J. Destroy | `destroy --release-slot` | no unit test of its own | [live] after PR #42 (lower-level command) |
| K. VM helper upgrade/rollback | `relay setup-host --upgrade-helper / --rollback-helper` | unit tests in `relay_lib/test_helper_release.py` | [not run] on the production VM |

## A. Host prerequisites (admin, once per host; again only where noted)

These already exist on the Relay VM unless marked **new**. Verify them with the read-only commands
shown. Each one is checked again by `plan`, `provision` or `egress-up`.

1. **KVM and the jailer user.** `/dev/kvm` is `crw-rw---- root:kvm` (gid 993). User `relaylab`
   is uid 997, with primary group `relaylab` (gid 987), and is in group `kvm`. Check with
   `ls -l /dev/kvm; id relaylab`.
2. **Firecracker assets.** These are root-only, under `/srv/relaylab/assets`: `firecracker-v1.10.1-x86_64`,
   `jailer-v1.10.1-x86_64` and `vmlinux-6.1.102`. The jail lives at `/srv/relaylab/jail`.
   Record the pins with `sudo -n sha256sum /srv/relaylab/assets/*`. Compare firecracker and jailer
   with the upstream release checksums. The kernel pin is trust-on-first-use (ADR 0001).
3. **Tools and runtimes.** `/usr/local/bin/node` (22.x), `python3` 3.10 or later, `debugfs`,
   `e2fsck`, `ip`, `nft`, `jq`, `systemd-run`, and passwordless `sudo -n` for the operator. The
   operator currently has `NOPASSWD: ALL`, which is broader than relay-admin needs. Narrowing it is
   an owner decision.
4. **Base images.** `~/guest-build/root.relay-installed.img` (8 GiB sparse, identity-free, with
   Codex and Tailscale 1.104.6), `inject.img` and `results.img`. Claude Code is **not** in the
   base image.
5. **new: Egress code and allowlist, root-owned.** The core proxy refuses an allowlist or code
   file that is not root-owned or that is group- or world-writable. Run these from a clean checkout
   at the commit being qualified:
   ~~~bash
   # (desktop)
   scp deploy/guest-egress/core-proxy.mjs deploy/guest-egress/front-relay.mjs deploy/guest-egress/allowlist.txt relay-do-v0:relay-fleet/.egress-incoming/
   sha256sum deploy/guest-egress/allowlist.txt deploy/guest-egress/core-proxy.mjs
   # (host)
   sudo install -o root -g root -m 0644 ~/relay-fleet/.egress-incoming/{core-proxy.mjs,front-relay.mjs,allowlist.txt} /usr/local/lib/relay-egress/
   sha256sum /usr/local/lib/relay-egress/{allowlist.txt,core-proxy.mjs}   # must equal the desktop values; these become the pins
   ~~~
   Digests on 23 Dec:
   - **Allowlist:** the reviewed one is `8db8f3a9…` and adds a `[claude]` group. The deployed copy
     is still `42e03369…`, so this step is **required**.
   - **Core and front code:** `core-proxy.mjs` is `51a28e07…` and `front-relay.mjs` is
     `058f313e…`. Both already match the deployed copies.

   Repeat this step every time the allowlist or the proxy code changes, then run
   `egress-up --restart`.
6. **Deploy relay-admin.** *(desktop)* `scp deploy/relay-admin/relay-admin relay-do-v0:relay-fleet/relay-admin`.
   Check it on the host with `sha256sum ~/relay-fleet/relay-admin`.
7. **Beta tailnet** ([TAILSCALE_BETA_SETUP §1-2](../research/managed-beta/TAILSCALE_BETA_SETUP.md)):
   - MagicDNS and HTTPS certificates on.
   - `tag:relay-beta` in `tagOwners`.
   - Default-deny ACL, with one rule per tester scoped to their own guest on ports 443 and 2222.
8. **Per guest, owner inputs.** Each is a file mode 0600 in `~/relay-fleet/.in/` (a 0700
   directory). Never put them on a command line.
   - `relay-tailscale-authkey.txt`: a single-use, tagged, pre-authorized key, minted from the
     admin console or with §3 of the Tailscale setup.
   - `access-key.record`: run `node tools/hash-access-key.mjs` and give it the plaintext on
     stdin. The operator keeps the plaintext and sends it to the tester separately.
   - `ssh.pub`: the tester's SSH public key, received through a trusted channel.
9. **After every host reboot.** Transient units do not survive a reboot. The 14 Dec reboot removed
   the core, the fronts and the netns. Run `egress-up` again (§C) before you start any guest.
   `start` and `provision` recreate the netns, taps and fronts.

Optional hardening (owner decision, verify first). `relaylab` is a member of group `relay`. The
old core's socket was `relay:relay 0660`, so the fronts could connect only through that membership.
With `egress-up` the socket group is `relaylab`, so after §C passes,
`sudo gpasswd -d relaylab relay` removes the jailer user's access to the operator's group-readable
files. Confirm first that nothing else relies on it.

## B. Stage and pin a release [unit; staging run on the desktop, not yet on the host]

`stage-release` makes an immutable release dir from exactly one commit. It runs
`git archive` over `relay`, `package.json`, `deploy/relay-handoff`, `pwa/` and `relay_lib/`,
with the same skip rules as the guest installer: no `test*` dirs and no symlinks. It then writes
the pack-time manifest with the checkout's own tool:
`python3 relay_lib/helper_release.py manifest --root RELEASE --source CHECKOUT --out RELEASE/release-manifest.json`.
It refuses in these cases:
- The checkout HEAD is not the commit. The tool records HEAD as `git_sha`.
- Those paths have uncommitted changes. The manifest would say `git_dirty`.
- The output dir already exists.

~~~bash
# (desktop) from a clean clone, never from a working tree other agents are editing
git clone -q <repo> /tmp/relay-qual && cd /tmp/relay-qual && git checkout -q <SHA>
python3 deploy/relay-admin/relay-admin stage-release --checkout . --sha <SHA7> --out /tmp/relay-rel/<SHA7> --json
#   -> manifest_sha256, tree_sha256, manifest_covers, uncovered, and a ready "config.release" block
rsync -a /tmp/relay-rel/<SHA7>/ relay-do-v0:relay-fleet/releases/<SHA7>/
# (host) re-derive both digests from the copy; they must equal the staging output
./relay-admin release-digest --release releases/<SHA7> --sha <SHA7>
~~~

Coverage. `helper_release.py` lists only the package.json `files` (the CLI and the helper: 21 files
at `755add6`). It does not list `pwa/**` or `package.json` itself (60 files at `755add6`). relay-admin
cannot change that tool, so a release is accepted with integrity `manifest+pin+tree-pin`:
- `release.manifest_sha256` pins the manifest, and every file the manifest lists must match it.
- `release.tree_sha256` covers every installable file. It is computed by `stage-release` from the
  git objects of the commit, which is the out-of-band verification.

`release-digest --sha` on its own reports `manifest_check: fail (not covered…)`. That is expected:
`plan` and `upgrade` pass once both pins are given.

## C. Egress core proxy [unit; not run live]

One core proxy serves every guest: each slot's front relay dials `/run/relay-egress/core.sock`.
`egress-up` is therefore a **fleet-wide prerequisite**, not a `provision` stage:
- `provision`'s ledger and `abandon` work per guest, and must never stop or restart egress that
  other guests are using.
- `validate` stays read-only, so `plan` and `provision` check the same things.
- The core needs restarting after every host reboot, whether or not anyone provisions.

`provision` checks the core and refuses until it is right (`egress.core`, `egress.unit`).

~~~bash
./relay-admin egress-up --config beta-a.json            # preflight + the exact change; exit 3 = needs authorization
./relay-admin egress-up --config beta-a.json --yes      # start it
./relay-admin egress-status --config beta-a.json --probe --recent 200   # read-only apart from one deny line from --probe
~~~
Without a provision config, use `--allowlist-sha256 <pin>`. That form takes the installed
`/usr/local/lib/relay-egress/allowlist.txt`.

**What egress-up starts** (transient unit `relay-egress-core`, via `sudo -n systemd-run`):

| Property | Value | Why |
| --- | --- | --- |
| User | `DynamicUser=yes`, `User=relay-egress` (a fresh unprivileged uid per start) | The old launch ran as `User=relay`, the operator with sudo. The proxy parses guest-controlled input, so it must not hold the operator's authority |
| Group | `Group=relaylab` | The socket is `0660` in a `0750` runtime dir owned by group `relaylab`, so only the front relays (User `relaylab`) can connect |
| Socket | `/run/relay-egress/core.sock` (`RuntimeDirectory=relay-egress`) | The fixed path `net-up` gives every front |
| Log | `/var/log/relay-egress/proxy.jsonl` (`LogsDirectory=relay-egress`; capped at 2 x 20 MiB by the proxy) | With DynamicUser the log lives under `/var/log/private`, so only root can read it: `sudo tail`, or `egress-status --recent N`. The old log `~/relay-egress/log/proxy.jsonl` (8-11 Dec) is kept as is |
| Allowlist | `PROXY_ALLOWLIST=<egress.allowlist>`, `RELAY_ALLOWLIST_SHA256=<pin>` | It must match the pin and be root-owned. The pin is recorded in the unit, so `egress-status` and `plan` can tell when the running core enforces a different file |
| Sandbox | `NoNewPrivileges`, no capabilities, `ProtectSystem=strict`, `ProtectHome`, `PrivateTmp`, `PrivateDevices`, kernel, clock, hostname and cgroup protection, `ProtectProc=invisible`, `RestrictNamespaces`, `SystemCallFilter=@system-service`, `RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK` | `systemd-analyze security` exposure 1.5 ("OK") |
| Network | `IPAddressDeny=` loopback, RFC 1918, CGNAT/tailnet `100.64/10`, link-local/metadata `169.254/16`, multicast, ULA. `IPAddressAllow=` only the resolv.conf nameservers inside those ranges (the `127.0.0.53` stub on this host) | Defence in depth beneath the proxy's own per-connection address vetting |
| Limits | `MemoryMax=256M`, `TasksMax=64`, `LimitNOFILE=1024`, `Restart=on-failure`, **no** `RuntimeMaxSec` | The old launch used `RuntimeMaxSec=1d`, which ends the core after a day with no restart |

**Preflight** (it fails closed, and nothing is changed on failure):
- The allowlist matches its pin and passes the breadth rules.
- The allowlist, the core code and their directory are root-owned and not group/world-writable.
  The optional `--core-sha256` or `egress.core_proxy_sha256` pin must match.
- Node is at least `host.min_node`.
- systemd is at least 247.
- `relaylab` exists and is in the socket group.
- The socket path is the one `net-up` uses.
- `sudo -n` works.

**Behaviour:**
- An already-running core started by egress-up with the pinned allowlist is left alone (exit 0,
  `changed: false`).
- A core started any other way, with another allowlist, or with no socket is refused unless you pass
  `--restart`. The action id is then `unit:restart:relay-egress-core`. Every guest's open tunnels
  drop and reconnect.
- A socket with no active unit is refused, because an unknown listener may hold it.

**Verification after start.** It waits up to 20 s for the unit and the socket. It then connects as
`relaylab` (`sudo -n -u relaylab python3 -I -c …`) and sends `CONNECT relay-selftest.invalid:443`.
It expects `HTTP/1.1 403`: not allowlisted, and never resolved. This proves both the policy and the
socket permissions the fronts need. If verification fails, it stops only the unit it started,
prints the redacted journal, and exits 1. Egress is then down until egress-up succeeds.

**First live run, what to watch.** The setup of a dynamic user with a static group (`relaylab`) is
standard systemd behaviour, but it has not run on this host. If the unit fails with a user or group
error, or the probe gets `Permission denied`:
1. Ask an admin to create a static system user with
   `sudo useradd --system --no-create-home --shell /usr/sbin/nologin --gid relaylab relay-egress`.
2. Run `egress-up --yes` again.

systemd uses an existing static user of that name instead of allocating one, so no code change is
needed.

**Allowlist (reviewed 23 Dec; diff against the deployed copy):**

| Host | Group | Change | Justification |
| --- | --- | --- | --- |
| `auth.openai.com`, `chatgpt.com`, `api.openai.com` | codex | unchanged | All three were used by Codex in the 8-11 Dec guest runs, and no other Codex host was denied |
| `api.anthropic.com` | claude | **added** | Claude Code model requests (`/v1/messages`), feature flags and the WebFetch domain check (official network requirements, code.claude.com/docs/en/network-config) |
| `platform.claude.com` | claude | **added** | OAuth token exchange, refresh and revocation for claude.ai **and** Console accounts. `claude auth login` in the guest needs it |
| `claude.ai` | claude | **added** | claude.ai account authentication (listed as required) |
| Tailscale control, login, ACME, `re:^derp[0-9a-z-]*\.tailscale\.com$` | tailscale | unchanged | Observed in use. `log.tailscale.com` stays denied on purpose (24 denials in the log; the guest sets `TS_NO_LOGS_NO_SUPPORT`) |

Deliberately **not** added, so egress stays limited:
- `claude.com`, `sso.claude.com`, `hcaptcha.com`, `challenges.cloudflare.com`: the sign-in pages
  open in the tester's own browser, not in the guest.
- `downloads.claude.ai`, `storage.googleapis.com`, `registry.npmjs.org`: installers, auto-update
  and package registries. Updates come from a reviewed base-image rebuild. A package registry would
  also be a general download and exfiltration channel.
- `mcp-proxy.anthropic.com`: claude.ai connectors are off in the beta.
- `github.com`, `api.github.com`, `raw.githubusercontent.com`, `code.claude.com`.
- The Datadog intake hosts, `statsig.anthropic.com`: telemetry.

When Claude Code goes into the image, also set `DISABLE_AUTOUPDATER=1`,
`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` and `ENABLE_CLAUDEAI_MCP_SERVERS=false` for the PWA
unit. Then run `egress-status --recent 500` after the first real turn, and add only hosts that are
proven necessary, each with a reviewed edit and a new pin. The `[claude]` entries are **not
live-verified**.

**Known capacity risk.** Before you put two guests on the shared core, read the
[`CONCURRENCY_LIMIT` risk under Known gaps](#known-gaps-and-risks). One guest's tailscaled can use
up the core's 32-connection limit.

## D-F. Plan, provision, enroll-info, health

~~~bash
cp provision.example.json beta-a.json   # fill in every pin; the unedited template fails closed
./relay-admin plan        --config beta-a.json --name relay-beta-a1 --json   # [live, read-only]; exit 0 = ready
./relay-admin provision   --config beta-a.json --name relay-beta-a1          # review the exact change list (exit 3)
./relay-admin provision   --config beta-a.json --name relay-beta-a1 --yes    # [not run]
./relay-admin enroll-info --name relay-beta-a1                               # what goes to the tester
./relay-admin status      --name relay-beta-a1                               # last HEALTH line: pwa, code, ts, rel, work
~~~
- To resume an interrupted or failed provision, run the same command again. A completed run
  changes nothing.
- `./relay-admin abandon --name N --yes` undoes a provision that never issued enroll-info. It
  removes only what this run created, never the shared netns.
- Health from the desktop: `curl -sS -o /dev/null -w '%{http_code}\n' https://<guest>.<tailnet>.ts.net/api/health`
  must print `401`.

## G. Upgrade to a distinct release, then roll back [unit; not run live]

~~~bash
# stage a second, different commit (section B), copy it, re-derive its pins on the host, then:
./relay-admin upgrade  --name relay-beta-a1 --release releases/<SHA2> --sha <SHA2> --manifest-sha256 <M2> --tree-sha256 <T2>          # review
./relay-admin upgrade  --name relay-beta-a1 --release releases/<SHA2> --sha <SHA2> --manifest-sha256 <M2> --tree-sha256 <T2> --yes
./relay-admin rollback --name relay-beta-a1            # review: previous known-good release
./relay-admin rollback --name relay-beta-a1 --yes
~~~

**Upgrade:**
- Refuses the release that is already current.
- Refuses a running guest that is not drained. A fresh HEALTH line must report `work=0`. Use
  `--drained` only after checking it yourself.
- Takes a verified backup, unless you pass `--no-backup`.
- Checks health on the new release, and rolls back automatically if it is unhealthy.

Data is never restored automatically. The output prints the `restore` command.

## H. Backup and restore [live 10 Dec and after PR #42, lower-level commands]

~~~bash
./relay-admin stop    --name relay-beta-a1
./relay-admin backup  --name relay-beta-a1                      # -> ~/relay-fleet/backups/relay-beta-a1/<UTC timestamp>, e2fsck-verified
./relay-admin restore --name relay-beta-a1 --backup ~/relay-fleet/backups/relay-beta-a1/<UTC timestamp>   # overwrites the current disks
./relay-admin start   --name relay-beta-a1
~~~
`backup` and `restore` take no `--yes` and no fleet lock. Run them only while no other
relay-admin operation runs. `restore` is destructive to the current disk state.

## I. Revoke a tester [not run]

1. **Tailnet access.** In the admin console, remove the tester's machine share or user invite and
   their per-tester ACL rule. Then delete the guest's node: Machines, then the node, then Remove.
   With an API token you can use
   `curl -fsS -X DELETE -H "Authorization: Bearer $TOKEN" https://api.tailscale.com/api/v2/device/<DEVICE_ID>`.
   Also revoke any unused auth key for that guest under Settings, then Keys.
2. **Access key.** Run `./relay-admin stop --name relay-beta-a1`. PWA sessions live only in memory,
   so every session ends when the guest stops. There is **no in-place key rotation command**:
   replacing the key record means a new guest (gap).
3. **SSH.** The guest's `authorized_keys` is written at build. Stopping the guest, or §J, ends
   access. There is no key removal command on a live guest (gap).
4. **Verify** from the tester's identity that the PWA URL and port 2222 no longer answer, and that
   the node is gone from `tailscale status`.

## J. Destroy [live after PR #42]

~~~bash
./relay-admin destroy --name relay-beta-a1 --release-slot
~~~
This stops the guest and removes the guest dir **and its backups**. It stops the slot's front
unit, deletes the tap, and archives the ledger. It asks for no confirmation, so take any backup you
want to keep **outside** `~/relay-fleet/backups/<name>` first. Manual follow-ups (the command prints
them):
- Delete the tailnet node if it is still listed.
- Remove the desktop SSH alias and pinned host key: `~/.ssh/config` and the alias's known-hosts
  file.

## K. Relay helper on the production VM: upgrade and rollback [not run on the production VM]

The production VM runs the handoff helper through `~/.relay-v0/bin/relay-handoff`. On 22 Dec it
pointed at `/opt/relay/releases/a9f30ab…/deploy/relay-handoff`. Releases under
`/opt/relay/releases` are root-owned. The helper refuses a release dir that another user owns or
that is world-writable.

~~~bash
# 1. stage on the desktop (section B), then deploy the dir root-owned on the VM
rsync -a /tmp/relay-rel/<SHA7>/ relay-do-v0:.relay-incoming/<SHA>/
ssh relay-do-v0 'sudo cp -a ~/.relay-incoming/<SHA> /opt/relay/releases/<SHA> && sudo chown -R root:root /opt/relay/releases/<SHA> && sudo chmod -R go-w /opt/relay/releases/<SHA>'
# 2. inspect (read-only)
relay setup-host --vm relay-do-v0 --helper-status --releases /opt/relay/releases
# 3. dry run (default when not --yes): identity, protocol, manifest digests, selftest, active transfers
relay setup-host --vm relay-do-v0 --upgrade-helper /opt/relay/releases/<SHA>
# 4. switch (atomic rename; refused while a transfer or turn holds a lock; the old target goes to relay-handoff.previous)
relay setup-host --vm relay-do-v0 --upgrade-helper /opt/relay/releases/<SHA> --yes
# 5. roll back to the previous target
relay setup-host --vm relay-do-v0 --rollback-helper --yes
~~~

The flag names come from `relay_lib/setup_host.py` (`build_helper_parser`). `--vm` is optional in
this mode, and the resolved default VM is used without it. An upgrade also refuses:
- a release that writes an older state schema (use `--rollback-helper` instead);
- a helper below protocol 2.

Evidence so far:
- The `755add6` dir staged by `stage-release` passed `helper_release.py upgrade --dry-run`
  against a scratch link: integrity `verified`, protocol 2, selftest `hash_staged_blob` and
  `writer_fence` ok.
- Nothing has been switched on the production VM.

## Tester procedure

**The tester sends the operator** (trusted channel):
- their SSH **public** key;
- the account to invite or share the guest with.

**The tester receives** (trusted channel; the access key goes in a separate message):

| Item | Source |
| --- | --- |
| PWA URL `https://<guest>.<tailnet>.ts.net/` | `enroll-info` |
| Access key (plaintext) | Operator, generated with the record. relay-admin never sees it |
| SSH: `ssh -p 2222 relay@<guest>.<tailnet>.ts.net` and host key `SHA256:…` | `enroll-info` |
| Tailscale invite or machine share | Admin console |

**Never sent:** the Tailscale auth key, any private key, the access-key record.

**Steps where the user is unavoidable:**
1. **Tailscale.** Install Tailscale, then accept the invite or share with the tester's own
   account. Only the tester can do this.
2. **PWA.** Open the URL and enter the access key. After 5 wrong keys the login is rate limited
   (429).
3. **Host key verification.** Run
   `relay setup-host --vm relay-beta --host <guest>.<tailnet>.ts.net --port 2222 --user relay --identity ~/.ssh/<key> --fingerprint SHA256:…`.
   The tester compares the fingerprint with the one received out of band. A mismatch stops setup.
4. **Provider login.**
   - Codex: the Connect card in the PWA shows a device code, and the tester signs in in their own
     browser. A ChatGPT account without Codex access shows as signed in but cannot run turns.
   - Claude Code: run `claude auth login` in an SSH session to the guest and finish sign-in in a
     browser. This works only after Claude Code is added to the base image.
5. **Secrets consent.** The first `relay pull` or `push` that would move secret-like files such as
   `.env` asks for explicit consent. Only the tester can grant it.

## Known gaps and risks

- **No live `provision`, `egress-up`, upgrade or rollback with the current code.** Everything in
  D-G is unit-tested only.
- **Shared core concurrency.** The core allows 32 concurrent connections for all guests together.
  The Dec log shows 527 `CONCURRENCY_LIMIT` denials while DERP connections piled up. Raising the
  limit or adding per-front fairness needs a code change and capacity testing before a second
  guest.
- **Revocation** of tailnet nodes and keys is manual (no API token). There is no access-key or SSH
  key rotation on a live guest.
- **Transient units** (core, fronts, guests) do not survive a reboot. A persistent unit file for the
  core is an `/etc` change that needs an admin.
- **Gate 2 remains partial.** The base image is not pinned, and the kernel pin is trust-on-first-use.
