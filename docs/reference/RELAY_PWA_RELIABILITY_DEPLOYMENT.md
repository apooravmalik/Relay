# Reliability candidate: administrative deployment and rollback

Use an independent Termux/SSH administrator session **after the implementation
conversation finishes**. Do not run these commands as a Codex task inside the
controller. They deliberately refuse an undrained store. No VM reboot is needed.
Keep the previous release, service drop-in, helper target, full controller state
and private Serve status. Do not stop any container or edit SQLite records.

The issue #55 preparation directory is separate from earlier candidates. The package contains one Git revision with PWA, controller, Python scope wrapper,
SSH helper and CLI together. A private `release.env` records its SHA and paths.
The artifact excludes the user's untracked uploads/audit file. Preserve the
instance-specific workspace preview map separately from the immutable archive.

## Isolated candidate qualification

The loopback-only HTTP candidate exercised during implementation uses separate
controller state, registry, preferences and disposable roots. It does not prove
systemd delegation. Before production activation, an administrator must qualify
this artifact on a dedicated candidate service:

1. Install the immutable archive in `/opt/relay/releases/$release` and give it
   a separate root-owned service with `User=relay`, `Delegate=yes`,
   `ProtectControlGroups=no`, `KillMode=control-group`, `SendSIGKILL=yes`,
   `NoNewPrivileges=yes`, and a writable delegated subtree for **that** unit.
   Use the checked-in V1.4 drop-in with the candidate unit's cgroup path.
2. Set loopback `RELAY_PWA_HOST=127.0.0.1`, a free candidate port, the existing
   owner identity (not development bypass), and separate
   `RELAY_CONTROLLER_STATE_DIR`, `RELAY_WORKSPACE_REGISTRY_FILE`,
   `RELAY_PREFERENCES_FILE`, `RELAY_WORKSPACE_ROOTS`, `RELAY_PROJECT_ROOTS`.
   List only disposable workspace roots. Never use live workspace IDs/paths.
3. Run `node deploy/check-v14-prerequisites.mjs` and
   `RELAY_TEST_DELEGATED_CGROUP=1 node --test pwa/test/session-scope-vm.test.mjs`
   inside that candidate service's delegated context. Verify loopback listener
   and authorized `/api/health`. Run real crash/restart, preview/Tailscale,
   preservation and paired-helper handoff tests from the V1.4 runbook.
4. Complete the [Android checklist](RELAY_PWA_RELIABILITY_2026_12_14.md#physical-android-acceptance).
   Do not describe fixture/Chromium results as physical-device acceptance.

The following activation sequence remains gated on that evidence. The current
service's privilege restrictions prevent installing a sibling delegated unit
from this conversation; that is an administrative qualification step.

## Termux connection

Use the VM's existing SSH host alias or its private Tailnet hostname:

```bash
ssh -t relay-do-v0
```

If Termux does not have that alias, use `ssh -t relay@YOUR_VM_TAILNET_HOST`.
No token, password or public IP is needed in a command. The private artifact
also includes a `TERMUX-COMMANDS.txt` with the discovered Tailnet hostname.

## Verify and stage the artifact

Run these commands in the independent VM SSH shell. `release.env` is generated
by preparation, contains only artifact metadata, and is private to this account.
Use a root administrator shell for the activation block; the running controller
cannot grant itself those privileges.

```bash
set -euo pipefail
source /home/relay/.relay-v0/reliability-candidate-55/release.env
cd /home/relay/.relay-v0/reliability-candidate-55
sha256sum --check "relay-$release.tar.sha256"
node --version
python3 --version
# Inspect the recorded package tests and remaining acceptance gates first.
cat CANDIDATE-RESULTS.md
# Refuses while this conversation, any other task/handoff, or stale preview remains.
python3 /home/relay/Relay/deploy/reliability-state.py \
  --database /home/relay/.relay-v0/controller/sessions/sessions.sqlite --require-drained
test ! -e "/opt/relay/releases/$release"
sudo install -d -m 0755 "/opt/relay/releases/$release"
sudo tar --extract --file "$archive" --directory "/opt/relay/releases/$release" --no-same-owner
sudo chown -R root:root "/opt/relay/releases/$release"
sudo chmod -R go-w "/opt/relay/releases/$release"
```

Do not overwrite an existing release directory. If it already exists, verify
its provenance instead of rerunning extraction into it. Preserve permissions:
the archived Git executable bits must remain set for `relay` and
`deploy/relay-handoff`.

Saved-preview migration: port-only mappings now require a verifiable listening
process whose canonical working directory is within the registered workspace.
An external supervisor/container proxy with a different working directory must
carry an administrator-attested `listener` identity in its workspace mapping:
`{"bootId":"HOST_BOOT_UUID","pid":1234,"startTicks":"PROC_STAT_START_TICKS"}`.
Collect these from the intended listener's `/proc` records only after establishing
its service/container and workspace ownership. Never pin an arbitrary PID to
make an error disappear. Identity is rechecked around readiness; a restart/PID
reuse expires the pin and requires deliberate registration again. Missing PID
visibility or a different workspace fails closed. This candidate does not add a
managed persistent supervisor or modify Docker lifecycle.

Before activation, upgrade the desktop to the matched CLI package/revision and
check the helper's `--action version` response. The helper environment beside
the installed symlink must keep the existing VM-owned controller state,
registry, workspace roots and matching project roots. Follow
[managed first push](../MANAGED_FIRST_PUSH.md) if using that newer workflow.

## Activate after acceptance and drain

Enter `sudo -i` from the independent SSH connection, then execute:

```bash
set -euo pipefail
umask 077
# Refuse accidental execution from a task inside the service being replaced.
if rg --quiet '/relay-pwa.service' /proc/self/cgroup; then
  echo 'Use an independent administrative SSH session.' >&2; exit 1
fi
source /home/relay/.relay-v0/reliability-candidate-55/release.env
candidate="/opt/relay/releases/$release"
state=/home/relay/.relay-v0/controller
# Fence new managed task/handoff/first-push reservations across the whole swap.
# Preserve this lock inode. Every matching controller/helper uses this gate.
test -f "$state/handoff-locks/workspace-hierarchy.lock"
exec 9<>"$state/handoff-locks/workspace-hierarchy.lock"
flock --nonblock 9
python3 "$candidate/deploy/reliability-state.py" --database "$state/sessions/sessions.sqlite" --require-drained
old_release=$(systemctl show relay-pwa.service --property=WorkingDirectory --value)
test -f "$old_release/pwa/server.mjs"
test -f "$candidate/pwa/server.mjs"
backup="/home/relay/.relay-v0/reliability-candidate-55/activation-$(date -u +%Y%m%dT%H%M%SZ)"
install -d -m 0700 "$backup"
printf '%s\n' "$old_release" > "$backup/previous-release"
readlink -f /home/relay/.relay-v0/bin/relay-handoff > "$backup/previous-helper"
cp -a /etc/systemd/system/relay-pwa.service.d "$backup/service-dropins"
cp -a /home/relay/.relay-v0/bin/relay-handoff.env "$backup/relay-handoff.env"
tailscale serve status --json > "$backup/serve-before.json"
printf '%s\n' "$backup" > /home/relay/.relay-v0/reliability-candidate-55/last-activation-backup
# Confirm this exact release contains the protocol parser before retiring the
# emergency bind mount. Compare against the archive's verified Git revision.
test -f "$candidate/pwa/lib/protocol-parser.mjs"
rg --quiet 'ProtocolParser' "$candidate/pwa/lib/codex.mjs"
tar -xOf "$archive" pwa/lib/protocol-parser.mjs | cmp - "$candidate/pwa/lib/protocol-parser.mjs"
tar -xOf "$archive" pwa/lib/codex.mjs | cmp - "$candidate/pwa/lib/codex.mjs"
test -f /etc/systemd/system/relay-pwa.service.d/96-protocol-buffer.conf
# From this point, if a command fails, keep the old code/state and inspect; do
# not start a mismatched release or force-delete any guards.
systemctl stop relay-pwa.service
# A task could have started between the first check and stop. Recheck after stop.
# If this refuses, start the old service, recover normally, and repeat drain.
python3 "$candidate/deploy/reliability-state.py" --database "$state/sessions/sessions.sqlite" \
  --require-drained --backup-directory "$backup/sqlite"
cp -a "$state" "$backup/controller"
# Carry forward only administrator-managed preview configuration, never secrets.
cp -a "$old_release/pwa/public/workspace-previews.json" "$candidate/pwa/public/workspace-previews.json"
cat > /etc/systemd/system/relay-pwa.service.d/90-relay-release.conf <<UNIT
[Service]
WorkingDirectory=$candidate
ExecStartPre=
ExecStartPre=/usr/local/bin/node $candidate/deploy/check-v14-prerequisites.mjs
ExecStart=
ExecStart=/usr/local/bin/node $candidate/pwa/server.mjs
Delegate=yes
ProtectControlGroups=no
KillMode=control-group
SendSIGKILL=yes
ReadWritePaths=/home/relay /sys/fs/cgroup/system.slice/relay-pwa.service
Environment=RELAY_CONTROLLER_STATE_DIR=$state
Environment=RELAY_WORKSPACE_REGISTRY_FILE=$state/workspaces.json
TimeoutStopSec=300
UNIT
ln -sfn "$candidate/deploy/relay-handoff" /home/relay/.relay-v0/bin/relay-handoff
# The VM-owned environment file stays beside the helper symlink.
ln -sfn "$candidate" /opt/relay/current
# The backup above preserves the exact hotfix drop-in. Retire it only after
# verifying the candidate and while the old service is stopped; otherwise its
# bind mount may shadow the permanent implementation.
mv /etc/systemd/system/relay-pwa.service.d/96-protocol-buffer.conf "$backup/96-protocol-buffer.conf.retired"
systemctl daemon-reload
systemctl start relay-pwa.service
systemctl is-active --quiet relay-pwa.service
systemctl show relay-pwa.service --property=WorkingDirectory,MainPID,NRestarts,InvocationID
ss -ltnH 'sport = :4388'
test "$(curl --silent --output /dev/null --write-out '%{http_code}' http://127.0.0.1:4388/api/health)" = 401
# Authorized local health without printing the configured owner identity.
python3 - <<'PY'
import json,subprocess,urllib.request
pid=subprocess.check_output(['systemctl','show','relay-pwa.service','--property=MainPID','--value'],text=True).strip()
env=dict(item.split(b'=',1) for item in open('/proc/'+pid+'/environ','rb').read().split(b'\0') if b'=' in item)
owner=env[b'RELAY_ALLOWED_TAILSCALE_LOGIN'].decode()
request=urllib.request.Request('http://127.0.0.1:4388/api/health',headers={'Tailscale-User-Login':owner})
with urllib.request.urlopen(request,timeout=5) as response:
 assert response.status==200 and json.load(response)['status']=='ok'
print('Authorized health: 200/ok')
PY
tailscale serve status --json > "$backup/serve-after.json"
python3 - "$backup" <<'PY'
import json,pathlib,sys
p=pathlib.Path(sys.argv[1])
assert json.loads((p/'serve-before.json').read_text()) == json.loads((p/'serve-after.json').read_text()), 'Serve configuration changed: inspect before continuing'
print('Private Serve configuration preserved')
PY
printf 'Rollback backup: %s\n' "$backup"
flock --unlock 9
exec 9>&-
```

If the post-stop drain gate fails, `systemctl start relay-pwa.service` still
starts the unchanged old release. Recover using the UI and preserve evidence;
never bypass the gate. If candidate startup/health fails after changing the
unit, use the rollback block with the backup path printed/created above.

After activation, verify the actual listeners are only 127.0.0.1 or ::1 (the
`0.0.0.0:*` peer column from ss is not a listener address). Check the private
phone URL, workspace list, a disposable task/preview, recoverable request
failure, saved-preview readiness, reload/cache update and matched helper
handoff. Record `NRestarts` before/after and inspect sanitized service logs.
Do not paste raw journals, environment, workspace content or tokens into issues.
No existing Serve publication needs to be disabled for this deployment.

## Rollback

From the independent root SSH shell, load the exact activation backup path
recorded by activation (or explicitly choose a verified older activation). Drain tasks and handoffs first. Schema remains 3;
code-only rollback keeps all current state and avoids discarding edits/events.
Do not roll back state past a completed handoff or workspace write.

```bash
set -euo pipefail
if rg --quiet '/relay-pwa.service' /proc/self/cgroup; then
  echo 'Use an independent administrative SSH session.' >&2; exit 1
fi
backup=$(cat /home/relay/.relay-v0/reliability-candidate-55/last-activation-backup)
test -d "$backup/service-dropins"
state=/home/relay/.relay-v0/controller
test -f "$state/handoff-locks/workspace-hierarchy.lock"
exec 9<>"$state/handoff-locks/workspace-hierarchy.lock"
flock --nonblock 9
old_release=$(cat "$backup/previous-release")
old_helper=$(cat "$backup/previous-helper")
test -f "$old_release/pwa/server.mjs"
python3 /home/relay/Relay/deploy/reliability-state.py \
  --database /home/relay/.relay-v0/controller/sessions/sessions.sqlite --require-drained
systemctl stop relay-pwa.service
python3 /home/relay/Relay/deploy/reliability-state.py \
  --database /home/relay/.relay-v0/controller/sessions/sessions.sqlite --require-drained
cp -a /etc/systemd/system/relay-pwa.service.d "$backup/failed-service-dropins"
# Restore the release drop-in and the protocol hotfix; preserve other administrator files.
if test -f "$backup/service-dropins/90-relay-release.conf"; then
  cp -a "$backup/service-dropins/90-relay-release.conf" /etc/systemd/system/relay-pwa.service.d/90-relay-release.conf
else
  rm -- /etc/systemd/system/relay-pwa.service.d/90-relay-release.conf
fi
# Restore the original overlay for the old release from the activation backup.
if test -f "$backup/service-dropins/96-protocol-buffer.conf"; then
  cp -a "$backup/service-dropins/96-protocol-buffer.conf" /etc/systemd/system/relay-pwa.service.d/96-protocol-buffer.conf
fi
ln -sfn "$old_helper" /home/relay/.relay-v0/bin/relay-handoff
ln -sfn "$old_release" /opt/relay/current
systemctl daemon-reload
systemctl start relay-pwa.service
systemctl is-active --quiet relay-pwa.service
ss -ltnH 'sport = :4388'
curl --silent --output /dev/null --write-out 'Anonymous health: %{http_code}\n' http://127.0.0.1:4388/api/health
# Complete authorized health below before releasing the reservation fence.
```

Repeat the authorized health check from activation, then `flock --unlock 9`
and `exec 9>&-` to release the reservation fence. Repeat private phone checks.
If any block exits before releasing the fence, it is released when the SSH root
shell exits. Inspect the failure and retain an independent recovery connection;
do not leave a failed deployment with unmanaged writers enabled. The old
release's deployed numeric-code hotfix remains intact. It cannot interpret all
new execution evidence; only roll back when fully drained, never to bypass an
UNCERTAIN guard. Keep candidate state/backups for investigation. A full state
restore is a separate recovery decision requiring workspace/journal matching;
no automatic database restore or Tailscale configuration replacement is part
of this rollback.
