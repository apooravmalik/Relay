# M5: external-user dress rehearsal

Environment label: **local rehearsal (disposable peer + local controller)**. This is not a live guest.

Live Firecracker and Tailscale provisioning is blocked on owner credentials, so nothing here ran on a guest. Nothing
touched the production VM (`relay-do-v0`), the live PWA service, `~/.ssh/config`, `~/.bashrc`, `~/.relay-v0` or
`~/.config/relay`. All workspace data is synthetic: dummy env values (`dummy-synthetic-value-NNNN`), generated
dependencies and random bytes.

## Result of the 2026-12-23 run

- **Source:** a clean `git clone` of `79078ff` (the branch HEAD when the run started). Other agents' uncommitted
  `relay_lib` edits in the working tree were **not** included.
- **Release:** packed CLI `0.1.0-alpha.0`, tarball sha256 `4115e787…f4c398`. The helper release ID is `79078ff9570b`
  (integrity `verified`).
- **Outcome:** 8 cases, **8 PASS** (107 checks, 0 failed, 0 BLOCKED). Wall time 107 s.
- **Evidence:** `.relay-sprint-artifacts/run-20261223/M5/`, with `test-results.json` for the summary and one directory per case.

| Case | Spec step | Result | What it proves |
| --- | --- | --- | --- |
| M5-S0-setup | - | PASS | Clean clone of the commit. `npm pack` tarball holds exactly the `files` list; installed into a scratch prefix outside the checkout. Packed helper has protocol >= 2, integrity verified and `git_sha` equal to the commit. User-mode `sshd` up with its own host key. |
| M5-1-operator | 1 | PASS | Operator installs the helper release on the VM side, mints a disposable access key (scrypt record, mode 0600, no plaintext) and starts the real controller in access-key mode in a delegated cgroup unit. **Refused:** no cookie (401, `/` gives 302 to `/login`), wrong key (401), forged cookie (401), and cross-origin login *with the right key* or a cross-origin session start (403). The controller log holds no key. |
| M5-2-tester-onboarding | 2 | PASS | Phone (390x844, video + trace): wrong key rejected, then login sets an `HttpOnly; Secure; SameSite=Strict` `__Host-` cookie that scripts cannot read. Empty state shows "Welcome to Relay". `/api/providers`: real Claude Code 2.1.355 installed, compatible and `signed_in`; Codex 0.174.0 `signed_in` with 9 models. Settings shows Claude "Ready". Add workspace through the folder picker writes the shared VM registry. `setup-host` with a wrong fingerprint refuses and writes nothing; with the operator fingerprint it pins the key. `preflight` passes `ssh.connect`, `ssh.pinned`, `remote.helper_version` and `workspaces.registered`. |
| M5-3-first-import | 3 | PASS | **Preview:** dry run estimates 116 files / 2,532,772 bytes. **Consent:** without a terminal the CLI stops with `secrets_consent_required`, listing `.env`, `.env.local`, `.env.example` and `config/credentials.json` by name and size only; then on a pty the prompt is answered "yes". **Transfer:** `889619eb1226466fac4392b7a167aa01`, 116 files / 2,532,772 bytes, 6.8 s. Full inventory and Git equality (HEAD, index, staged and unstaged raw diffs and patches, untracked). 1,500 `node_modules` files not transferred; 60 git-ignored assets transferred; `.relayignore`-excluded files not transferred. Also records the desktop-first gap (finding 1). |
| M5-4-claude | 4 | PASS | Real Claude Code, Haiku, through the PWA. **Run 1** writes `m5/target.txt` = `status: claude-1`. The phone went offline 0.3 s to 4.5 s after the session was created; the run finished at 6.3 s, after reconnect. Counted after it: 1 session POST, 1 `input` event, 1 user message. **Run 2** resumes the same Claude conversation (same `providerSessionId`) and writes `status: claude-2`; a reload mid-run duplicated nothing. **Run 3** (long reply): while it ran, a Codex start got **409 `WORKSPACE_BUSY`** and a desktop `pull --update` was refused with `source_busy: A Relay chat turn or workspace handoff is active.` (the helper sees the controller's guard). Stop then gave `INTERRUPTED` after 49 deltas (`aborted_streaming`), no file changed, the composer was usable again and no task cgroup remained. **`pull --update`:** preview `CLOUD_AHEAD` lists `m5/target.txt`, then applied with `--expect`; desktop hash equals VM hash and full inventory and Git state match. Final state: 3 sessions, all terminal, VM locks free. |
| M5-5-push-codex | 5 | PASS | Desktop edits pushed with `--expect`. The VM keeps its own `local-only.db`; the regenerated ignored asset and the new file arrive; the Claude edit survives. **Real Codex turn** (`gpt-5.6-luna`, effort low) through the PWA **COMPLETED** and wrote `m5/codex.txt` = `codex: ok`, with 1 `input` event. While it ran, a Claude start got **409 `WORKSPACE_BUSY`**. Pull back: final VM and desktop inventories and Git state equal; the desktop keeps its own `local-only.db`. |
| M5-6-recovery | 6 | PASS | **Controller restart while idle:** same sessions, states and `lastEventId`; per-session event counts unchanged (input stays 1); no task scope started; no prompt replay. **Provider unavailable** (PATH without `claude`): `/api/providers` reports `installed:false`, Settings shows "Not installed", and a Claude start returns 503 `PROVIDER_UNAVAILABLE` with no row written. **Stale helper** (baseline `d917532`, no protocol): `pull --update` refused before capture with the `setup-host --upgrade-helper` repair; `preflight` fails `remote.helper_version`; passes again after restore. |
| M5-7-revoke-teardown | 7 | PASS | **Key rotation:** new record plus controller restart. Old cookie gets 401; old key is rejected on the login page and by the API; the new key works. **SSH:** after the key is removed from `authorized_keys`, `preflight` `ssh.connect` fails with `auth_refused` and `relay workspaces` fails. **Teardown:** browser, controller unit and `sshd` (our PIDs only) stopped. No process with the scratch path, both ports closed, no `relay-m5` units or cgroups, podman containers unchanged (none created), scratch removed. |

### Timings measured (loopback; not WAN, not targets)

| Step | Seconds |
| --- | --- |
| Operator: helper install + access key + controller start to ready | 0.76 |
| Tester: open URL to signed in (browser automation, not human typing) | 0.82 |
| Desktop pairing (`setup-host` + `preflight`) | 2.99 |
| First import (preview + consent + transfer) | 8.77 |
| Claude run 1, send to Completed (includes 4.1 s offline) | 6.90 |
| Claude run 2 (resume), send to Completed (includes a reload) | 3.71 |
| `pull --update` (preview + apply) after Claude | 8.50 |
| Paired push (preview + apply) | 9.48 |
| Codex run, send to terminal | 22.06 |
| Pull back (preview + apply) | 8.41 |
| Controller restart (stop + start + ready) | 0.56 |
| Access-key rotation (record + restart) | 0.69 |

### Manual steps counted (what a person does; automation is not counted as saving any)

**Tester: 25.**

- Onboarding: 6. Open URL and enter the key, check agents in Settings, put the project on the guest (out of band),
  Add workspace, `setup-host`, `preflight`.
- Import: 3. Create the pairing parent, preview, import and type "yes".
- Claude: 7. Open the workspace, new chat and send, follow-up, long request, Stop, update preview, update apply.
- Push and Codex: 5. Edit, push preview, push apply, Codex chat, pull back.
- Recovery: 3. A re-login after each of three controller restarts.
- Revoke: 1. A re-login with the new key.

**Operator: 10.**

- 1 to provision (here the stand-in).
- 4 in step 1: helper install, key, controller start, and sending the URL, key and fingerprint out of band.
- 3 controller restarts in step 6.
- 2 in step 7: key rotation and SSH key removal.

## Findings

No PWA, controller or CLI code was changed. Nothing blocked the rehearsal.

1. **No desktop-first onboarding path (gap, product).** Relay has no supported way to start a managed-guest workspace
   from code that exists only on the tester's desktop.
   - `relay push --project` is legacy. On a managed guest it is refused with "legacy --project handoff requires an
     unmanaged VM". This is asserted in M5-3.
   - `--workspace` push needs a folder created by a prior pull.
   - Cloning on the guest needs `github.com`, which is deliberately not on the egress allowlist (OPERATOR_RUNBOOK §C).
   - The rehearsal placed the repo on the VM side out of band and counts that as a manual step. Before an external
     tester arrives, decide the supported path. Options: an operator-seeded repo, an allowlisted Git host, or a "first
     push creates the workspace" flow.
2. **Every controller restart signs the tester out.** Access-key sessions live in memory only (`pwa/lib/access-key.mjs`).
   - A restart, an upgrade, or a key rotation (which needs a restart) logs every browser out. The tester must re-enter the
     key, which they may no longer have to hand.
   - This is the intended design for test mode, but it should be in the tester guide.
   - Revocation therefore works, but only coarsely: you cannot revoke one tester's cookie without a restart.
3. **`pull --update` busy refusal is weakly typed (routed: `relay_lib/update_workspace.py` owner).** While a session ran,
   the reply was `{"error": "update_failed", "reason": null, "message": "source_busy: A Relay chat turn or workspace
   handoff is active."}`. A first import returns the typed `source_busy`. The machine-readable code is only in the
   message prefix. Suggest `reason: "source_busy"` like the stale-helper path (M1.2 fix 3).
4. **Tool rows show the absolute VM path** (for example `/…/vm/home/projects/m5-acme/m5/target.txt`). This is cosmetic.
   A workspace-relative path would be shorter on a 390 px screen. See screenshot `09-run2-completed.png`.

## Procedure and invocation

```bash
python3 scripts/acceptance/m5_rehearsal.py --scratch /tmp/claude-1000/s/650415718962/scratchpad/m5-run-final2
#   [--evidence DIR] (default .relay-sprint-artifacts/run-20261223/M5)  [--ref HEAD]  [--keep-scratch]
#   [--until N]  debug: stop after step N and tear down
python3 scripts/acceptance/m5_rehearsal.py --sanitize-traces DIR   # re-run the trace scrubber only
```

Requirements:

- Linux with cgroup v2 and a systemd user manager (for `systemd-run --user -p Delegate=yes`).
- `/usr/sbin/sshd`, OpenSSH client, Node 22, npm, Python 3, git, rsync, `age` and `age-keygen`.
- An externally installed Playwright: `RELAY_PLAYWRIGHT_MODULE`, defaulting to the sprint host's npx copy, as in
  `pwa/test/ui/lib.mjs`.
- The owner's normal Claude Code and Codex logins.

The run costs 3 Claude Haiku turns (2 tiny edits and 1 long reply that is stopped) and 1 small Codex turn.

Files:

- `scripts/acceptance/m5_rehearsal.py`: the orchestrator. It handles cases, evidence, redaction, CLI and pty runs,
  inventories (reusing `scripts/acceptance/fixtures.py`), the controller unit, `sshd` and teardown.
- `scripts/acceptance/m5_controller.mjs`: the launcher for the real `pwa/server.mjs` (see the compromises below).
- `scripts/acceptance/m5_browser.mjs`: the Playwright driver for the tester's phone. Its JSON-lines RPC is called by
  the orchestrator.

### How the stand-in is built, and why

- **VM side = this host user, with all Relay VM state in a scratch HOME (`vm/home`).**
  - The controller runs from a clean clone of the commit, through `systemd-run --user --unit relay-m5-ctl-* -p Delegate=yes`.
    That gives real cgroup task scopes, so Stop and recovery are the production code path.
  - The controller runs with `HOME=vm/home`. Node's `homedir()` and Python's `Path.home()` both follow `HOME`. So the
    session store, handoff locks, checkpoints (`transfer-readiness.mjs` reads them from `homedir()`), the registry and
    the helper link are the same files for the controller and the helper.
  - The helper is reached through a user-mode `/usr/sbin/sshd` on a random loopback port with its own host key and
    `authorized_keys`. A ForceCommand wrapper sets `HOME=vm/home` and an explicit `PATH`, logs the session, then runs
    `bash -c "$SSH_ORIGINAL_COMMAND"`.
  - That the state is genuinely shared is proven, not assumed. The helper refused a pull while a Claude turn ran, and
    the helper's registry saw the folder that the PWA added.
- **Desktop side.**
  - A fresh scratch HOME and `XDG_CONFIG_HOME`, with an explicit PATH and no `~/.local/bin`.
  - The packed CLI comes from `npm pack` of the clean clone, installed into a scratch prefix.
  - The real `relay setup-host` writes its own ssh config and pinned `relay_known_hosts`.
  - An `ssh` shim adds `-F $HOME/.ssh/config`. `SSH_AUTH_SOCK` is not passed.
- **Providers.** Claude runs as this user with the owner's normal installation and login. The Claude adapter's child
  environment keeps the owner's real HOME, while the controller itself has `HOME=vm/home`. Credential files are never
  read, copied or moved, and `CLAUDE_CONFIG_DIR` is never set. Codex gets `CODEX_HOME=<owner>/.codex`, which is its
  default location.

### Compromises (stated, not hidden)

1. **Partition file owner.** Access-key startup requires the partition file to be owned by root, and the rehearsal has
   no root. The launcher injects `partitionOwnerUid = this uid` through `createRelayServer`'s existing dependency
   hook. This is the same hook `pwa/test/ui/fixture-server.mjs` uses. Every other startup check runs unchanged: mode,
   key file 0600, partition bound to the real `/etc/machine-id`, production-unit refusal, no Tailscale login and no
   local-dev bypass.
2. **Claude provider HOME split** (above). On a guest, the controller and Claude share one HOME.
3. **`RELAY_CLAUDE_MAX_TURNS=8`** is set as a cost cap. Production leaves it unset.
4. **One uid on both sides.** Desktop and VM are the same Linux user on the same host. Isolation between them is by
   HOME and state directory only, not by uid, filesystem or network.
5. **The workspace is placed on the VM side by the harness** (finding 1).
6. **The helper is installed by the operator** with the release's own `helper_release.py upgrade`, which is the tool
   `setup-host --upgrade-helper` runs over SSH. The release directory is owned by this user, not by root;
   `helper_release` accepts root or self.
7. **Recovery reuses M1.2 rather than redoing it.** Upgrade and rollback history (R6), interrupted transfer and resume
   (X1 to X3), host-key change (X6) and the full fixture matrix are cited from
   [M1_ACCEPTANCE.md](M1_ACCEPTANCE.md) and `.relay-sprint-artifacts/run-20261223/M1.2/`.
8. **Owner provider state.** The synthetic prompts leave the providers' own transcripts in the owner's normal provider
   state, as any Relay run on a guest would:
   - Claude: `~/.claude/projects/-tmp-claude-1000-s-…-m5-*-vm-home-projects-m5-acme`, three directories from the
     debug runs and the final run.
   - Codex: `~/.codex/sessions`.

   The harness does not touch owner provider state, so teardown does not remove them. Delete them if they are unwanted.

### Evidence layout and hygiene

Each case directory holds:

- `timeline.jsonl`: timestamped actions, browser operations, checks, manual steps and timings.
- `commands.log`: every command with its exit code, wall time, stdout and stderr.
- `test-results.json`.
- Where relevant: inventories (`before.json`, `after.json`, `compare-*.json`), `preview.json`, `transfer.json`,
  `consent-prompt.txt.json` (file names and sizes only), `run*-events.json` (event-type counts only, no text),
  `providers.json` (Relay's sanitized fields only) and `final-hashes.json`.

Browser cases also have `browser/` with a video, `trace.zip` and screenshots. `M5-7-revoke-teardown/controller-logs/`
holds the redacted controller logs and the sshd session log (command lengths only).

Redaction and hygiene:

- Session, conversation, turn and request IDs are cut to 8 characters everywhere.
- Traces are rewritten after capture: access keys, `__Host-relay_test` cookie values and every full UUID are removed. A
  scan of the final run found 0 keys, 0 cookies and 0 full UUIDs in all evidence files and traces.
- No Claude transcript files, auth output or credential content are stored.
- The screenshots and videos show the synthetic chat as the tester saw it.

**Onboarding demo video (steps 2 to 4):** `.relay-sprint-artifacts/run-20261223/M5/onboarding-demo.webm` (3.2 MB,
40.6 s). It covers login, the empty state, agents, add workspace, the three Claude runs with offline, reload and Stop,
and the time during import and update. The other cases' videos are in their own `browser/` directories.

## Gaps versus the live-guest rehearsal the spec requires

| Live-guest requirement | This rehearsal |
| --- | --- |
| `relay-admin provision` of a Firecracker guest, egress core, tailnet node, `enroll-info` | Not run. A user-mode sshd and a scratch HOME stand in. Provisioning, the egress allowlist (including the unverified `[claude]` group) and guest health are untested here. |
| PWA over Tailscale Serve (HTTPS, MagicDNS, ACLs, tester's own tailnet identity) | Plain HTTP on 127.0.0.1. The `__Host-`/Secure cookie works because Chromium treats loopback as secure. Tailnet ACLs and invites are not exercised. |
| Pairing over Tailscale to `<guest>.ts.net:2222` from the tester's own desktop | Loopback sshd; same host, same uid. |
| Claude Code inside the guest image, logged in with `claude auth login` in a guest terminal | Owner's desktop install and login. Claude is not in the base image yet (OPERATOR_RUNBOOK §A.4). |
| Guest isolation (separate kernel, uid, filesystem, network) | None between "desktop" and "VM": same uid and host. Only the HOME and state paths differ. |
| Revocation: tailnet node and key removal, guest stop/destroy | Key rotation plus restart, and `authorized_keys` removal, only. Tailnet revocation is manual (runbook §I) and was not run. |
| Root-owned partition file and release directory | Owned by this user (compromises 1 and 6). |
| WAN latency, phone network | Loopback; headless Chromium with mobile emulation. |

## Owner physical-test checklist (not covered by any automated run)

**Phone (iOS Safari and Android Chrome, installed PWA):**

- [ ] Login with the access key on the real URL; the password manager does not leak it; a wrong key and the rate limit (429 after 5) behave.
- [ ] Software keyboard: the composer stays visible, nothing is covered, and Ctrl/Cmd+Enter works on a hardware keyboard.
- [ ] Safe areas: the notch and home indicator do not cover the header, bottom navigation or composer, in portrait and landscape.
- [ ] Install (Add to Home Screen): the icon, standalone launch and splash. Update: the "Reload to update" banner appears and the update applies only on request.
- [ ] Airplane mode mid-run: the offline banner shows; on reconnect the status reaches the true terminal state; the prompt is not re-sent.
- [ ] App switch and return during a run; screen lock for over 1 minute during a run. Reconnects without a duplicate prompt, and Stop still works after.
- [ ] Two devices open on the same chat; Stop from one; the other follows.
- [ ] After an operator restart or key rotation: the phone lands on the login page with a clear message (finding 2).

**Desktop:**

- [ ] `relay setup-host` to `<guest>.<tailnet>.ts.net --port 2222` with the fingerprint received out of band; a mismatch stops it.
- [ ] `relay preflight` all pass over Tailscale; first import with the interactive consent prompt; `pull --update` and push round trip on a real project size over WAN.
- [ ] The desktop-only project onboarding path the owner chooses (finding 1).

**Live guest:**

- [ ] `relay-admin egress-up`, `plan`, `provision --yes`, `enroll-info` on the approved host (runbook §C to F); health returns 401 unauthenticated.
- [ ] Claude Code in the image, `claude auth login` in a guest terminal, and one real Claude turn. Then `egress-status --recent 500`: only allowlisted hosts were used.
- [ ] Isolation: the guest cannot reach the host, other guests, RFC 1918 or metadata addresses; the tester cannot see other testers' guests on the tailnet.
- [ ] Revocation: remove the tailnet share or node, stop the guest; the PWA URL and port 2222 stop answering from the tester's identity (runbook §I).
- [ ] Upgrade and rollback of a running guest with drain (runbook §G), and backup and restore (§H).
