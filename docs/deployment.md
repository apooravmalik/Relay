# Deployment and system design

**Deployment verified 6 December 2026.** The normal private route reaches the
persistent-session controller on loopback port `4388`. The active service has
`Delegate=yes` and uses a release directory named for `a9f30ab`. The running
backend and `dc881eb` have the same backend blob, the served JavaScript matches
`dc881eb`, and the deployed preview map is instance-specific. The main checkout
and served files have separate provenance. The 30 November disconnect incident
describes the older deployment. See [progress](progress.md) and the
[incident record](reference/RELAY_MOBILE_DISCONNECT_INCIDENT_2026_11_30.md).

## System design

```mermaid
flowchart TB
  subgraph private[Private Tailnet]
    Phone[Phone PWA]
    Desktop[Desktop CLI]
  end
  Proxy[Tailscale Serve<br/>owner identity header]
  subgraph vm[Single-owner Linux VM]
    Nginx[Node controller<br/>127.0.0.1:4388]
    Candidate[Optional isolated V1.4 candidate<br/>127.0.0.1:4389]
    Codex[Codex app-server and task cgroups]
    SQLite[(Controller SQLite<br/>sessions and handoff guards)]
    Workspace[Registered workspaces]
    Helper[relay-handoff helper]
    Recovery[(age-encrypted artifacts)]
  end
  Phone -->|HTTPS| Proxy --> Nginx
  Desktop -->|SSH and rsync| Helper
  Helper --> Nginx
  Nginx --> Codex
  Nginx --> SQLite
  Nginx --> Workspace
  Helper --> SQLite
  Helper --> Workspace
  Helper --> Recovery
```

The PWA and SSH helper share a private controller state directory so they
coordinate execution and workspace reservations. The controller exposes only
loopback listeners. Tailscale Serve is the private proxy. Do not use Funnel or
bind to `0.0.0.0`. Tailscale's owner identity header is trusted only because
the controller is loopback-bound behind the controlled proxy; do not put an
untrusted proxy in front of it.

## Requirements

- Linux with cgroup v2 and a service-level delegated subtree for task scopes.
- Node `22.18.x` (the code uses built-in `node:sqlite`), Python 3.12-compatible,
  Git, SSH, rsync, `flock`, `ss`, age, and age-keygen.
- A local filesystem that supports SQLite WAL/fsync behavior and the atomic
  directory exchange used by publication.
- A private Tailnet, owner login, SSH pairing, and explicit workspace roots.
- Enough disk for the current and staged trees plus encrypted recovery copies;
  enforced artifact defaults are 14 days, 8 GiB per endpoint, and 16 MiB free
  space reserve.

Check the current detailed prerequisite set in
[`RELAY_V1_4_DEPLOYMENT.md`](reference/RELAY_V1_4_DEPLOYMENT.md).

## Environment configuration

Keep deployment secrets and host-specific paths outside Git in a root-readable
environment file. At minimum:

```ini
RELAY_ALLOWED_TAILSCALE_LOGIN=owner@example.com
RELAY_WORKSPACE_ROOTS=/home/relay/.relay-v0/workspaces
RELAY_PREFERENCES_FILE=/home/relay/.relay-v0/controller/preferences.json
RELAY_CONTROLLER_STATE_DIR=/home/relay/.relay-v0/controller
RELAY_WORKSPACE_REGISTRY_FILE=/home/relay/.relay-v0/controller/workspaces.json
RELAY_PWA_HOST=127.0.0.1
RELAY_PWA_PORT=4388
```

Set `RELAY_PROJECT_ROOTS` as needed for the PWA folder picker. Keep local
development bypass disabled. The CLI VM helper must use the same controller
state, registry, and workspace roots as the PWA. Candidate testing requires
separate values for all of these, plus disposable workspaces, to avoid two
controllers independently guarding the same workspace.

Managed first push requires CLI and installed helper **0.1.0-alpha.1**, protocol
**1**, and the matching controller with session-store schema **3**. Configure
`RELAY_PROJECT_ROOTS` identically for the PWA and helper, and allow the controller
service to write those roots in its systemd sandbox. The controller must
initialize its SQLite store before the helper reserves a destination. Both
capture and VM verification currently require supported Linux filesystems.
Follow the [managed first-push guide](MANAGED_FIRST_PUSH.md) for helper installation,
review/apply/recovery commands and the pending real SSH/phone acceptance checklist.
Local automated checks passed; deployment acceptance remains pending.

## Service and private access

The checked-in [`deploy/relay-pwa.service`](../deploy/relay-pwa.service) runs as
the unprivileged `relay` user, uses a private umask and filesystem restrictions,
and loads an external environment file. Its checked-in default is loopback port
4388. Tailscale Serve can publish it privately:

```bash
sudo tailscale serve --bg 4388
```

Confirm the listener is only `127.0.0.1` or `::1`; request the local health
endpoint and verify it returns an authorized response when routed through the
expected identity path. An unauthorized local health request should return 401.
Confirm the Tailnet URL and owner restriction from a client on the Tailnet.

An operator can register an independently running workspace preview in the
deployed `pwa/public/workspace-previews.json`. Key the file by workspace ID.
For example, `{"WORKSPACE_ID":{"port":3001,"sourcePorts":[3000],"path":"/preview/"}}`
opens a same-host private Tailnet route on port 3001 from that workspace's
preview dialog and its localhost links to port 3000. Provision and verify the
route before registering it, and carry the file forward when replacing the
deployed release. The preview service owns its own lifecycle.

Saved routes now verify the actual loopback listener PID and Linux process start
identity before and after HTTP readiness. A port-only mapping is accepted only
when every listener process has a canonical working directory inside that
workspace. Hidden PIDs, unreadable procfs evidence, other workspace processes and
replaced listeners are rejected before opening the preview.

An independently supervised service whose working directory is outside the
workspace requires an administrator-verified process pin, for example:
`{"WORKSPACE_ID":{"port":3001,"listener":{"bootId":"CURRENT_HOST_BOOT_ID","pid":1234,"startTicks":"123456"}}}`.
Read `bootId` from `/proc/sys/kernel/random/boot_id`, identify the actual loopback
listener PID with `ss -ltnHp`, and read its start time from field 22 of
`/proc/PID/stat` (account for the parenthesized command name when parsing).
Verify this service belongs to the workspace before registering the pin. Update
the pin after a service restart or host reboot; a stale pin never authorizes a
reused PID. Docker services require independently verified ownership and visible
listener evidence; Relay does not adopt or stop their containers. Carry existing
configuration forward, but migrate external port-only mappings before expecting
them to open. Do not weaken procfs permissions globally to bypass a denial.

V1.4 requires cgroup delegation. [`deploy/relay-pwa-v14.conf`](../deploy/relay-pwa-v14.conf)
is an example administrator-installed systemd drop-in. The current service
uses `NoNewPrivileges=true`, so the service cannot install its own delegation.
An administrator must apply and validate the prerequisite on a dedicated
candidate unit; do not infer it from `systemd-run` availability or a shell with
different permissions.

## Candidate deployment sequence

1. Build one immutable artifact from a recorded revision, including `pwa/`,
   `relay_lib/`, and the helper. Preserve the previous artifact for rollback.
2. Install as a separate candidate service with an isolated controller state,
   registry, preferences, roots, helper configuration, and disposable
   workspaces. Do not point it at the live workspace while the old controller
   is active.
3. Install the delegated-cgroup drop-in administratively. Run
   `node deploy/check-v14-prerequisites.mjs` inside the candidate service
   context and run the opt-in scope test only on that candidate.
4. Update the paired desktop CLI/helper as a compatible release. Old helpers
   can bypass the managed guard contract.
5. Run unit suites, real Codex cleanup/crash tests, paired SSH plain/Git
   handoffs, transfer failure recovery, and the physical phone matrix.
6. Drain tasks and transfers; make a SQLite-aware backup of controller state
   and record workspace/checkpoint/artifact recovery locations.
7. Deploy the reviewed artifact to the normal service from a separate admin
   session. Confirm service, static frontend, proxy target, and capability
   version agree. Confirm the local authorized health response and normal
   Tailnet URL. Verify the loopback listener and perform a smoke task.
8. Keep rollback available. If the deployed artifact or state compatibility is
   uncertain, restore the matching application/state pair and keep pending
   sessions and handoff journals blocked until reconciled.

Use a separate administrative connection for service upgrades. The
[30 November incident](reference/RELAY_MOBILE_DISCONNECT_INCIDENT_2026_11_30.md)
records how the older deployment interrupted active work.

## Managed-beta instance design

The proposed pilot installs a separate controller and helper pair inside each
qualified guest, with a fresh state directory, registry, workspace roots,
private network identity, SSH keys, Codex login and recovery identity. The
host-level provisioner owns VM lifecycle and resource admission. The guest
has no dependency on the maintainer's controller, state or credentials.

The installed controller assumes Codex is already signed in. A tester can
use the official CLI device flow. An owner-scoped PWA sign-in is planned.
The private preview, SSH and PWA boundaries each require verification, and
the current service account's Docker permissions are specific to the
maintainer install. [Provisioner design](research/managed-beta/PROVISIONER_DESIGN.md) ·
[Security model](research/managed-beta/SECURITY_THREAT_MODEL.md)

## State, backup, and recovery

Back up SQLite using its backup API or while the controller is fully drained;
copying only a live database file can omit WAL data. Keep session DB,
initialization markers, handoff journals, checkpoints, workspace registry,
artifact archives, and age identities in separate documented recovery sets.
Age identities are essential to decrypt artifacts and must be backed up
securely outside the workspace.

On restart, the controller does not resend prompts. Pending tasks are marked
interrupted only with positive stop evidence; otherwise the workspace remains
`UNCERTAIN`. Inspect through the PWA's audited recovery flow and preserve the
guard until ownership is verified. Do not delete locks, session rows, markers,
or transfer reservations to force progress. Resume/rollback handoffs with the
same helper configuration and retained journal.

## Operational boundaries

- The PWA is single-owner; the VM service user and Codex task have broad access.
- Same-user SSH and unmanaged external writers are not isolated by Relay guards.
- Controller/event retention does not retain or delete Codex conversation
  history.
- Workspace files do not include external Docker volumes or guarantee
  application-consistent database snapshots.
- A local test or isolated candidate pass is not production or physical-phone
  acceptance.


## Recovery and mobile preview reliability candidate — 14 December 2026

The [incident report](reference/RELAY_PWA_RELIABILITY_2026_12_14.md) records the
confirmed defects, implementation evidence, persistent-service lifecycle boundary
and physical Android checklist. Use the [versioned administrative deployment and
rollback runbook](reference/RELAY_PWA_RELIABILITY_DEPLOYMENT.md) after the current
conversation finishes. The candidate is not deployed by this task. Keep private
Serve configuration, the instance preview map and prior hotfixed release; update
the controller/PWA/scope wrapper/helper/desktop CLI together. Real delegated
service, private preview and physical-device gates remain explicit.
