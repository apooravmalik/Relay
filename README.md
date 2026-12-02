# Relay

Relay is a private, single-owner developer workspace controller. It combines a
mobile PWA for continuing Codex work on a VM with a local CLI for moving
workspaces between a desktop and that VM over SSH. It is a prototype, not a
hosted multi-user service or a release-accepted product.

## Documentation

- [Product requirements](docs/PRD.md)
- [PWA design](docs/design.md)
- [Backend and frontend specification](docs/spec.md)
- [CLI and workspace handoff guide](docs/spec.md#desktop-cli-and-workspace-handoffs)
- [Deployment and system design](docs/deployment.md)
- [Future work](docs/future.md)
- [Open problems and GitHub issue map](docs/open-problems.md)
- [Progress and commit history](docs/progress.md)

The original research, test plans, incident records, and detailed transfer
policies are retained in [docs/reference](docs/reference/). The docs above are
the maintained product overview; historical detail is linked from the relevant
pages.

## Current status

The checkout includes the PWA controller, durable Codex session handling,
workspace browser and diff views, first imports, repeat plain/Git handoffs,
reviewed merges, atomic publication, Linux VM writer fencing, and encrypted,
bounded recovery artifacts. Local automated and disposable-fixture evidence
exists for these components. Physical-phone, deployed cgroup, real Codex, and
paired desktop release acceptance remain incomplete.

The normal mobile URL was found serving the older controller on port 4388,
whose stream-close behavior interrupts an active turn. A separate V1.4
candidate on 4389 is not the normal endpoint. See the [incident report](docs/reference/RELAY_MOBILE_DISCONNECT_INCIDENT_2026_11_30.md)
and [open problem RLY-023](docs/open-problems.md#rly-023--v14-deployment-and-session-acceptance).
Do not treat a checkout update as a deployment.

## Local CLI quick start

The current `relay` command is a Bash prototype and requires a committed Git
repository for the original Git push path. Configure a Lima VM name or SSH
alias first:

```bash
./relay doctor --vm relay-v0
./relay push --project /absolute/path/to/project --vm relay-v0
./relay connect --project /absolute/path/to/project --vm relay-v0
./relay pull --project /absolute/path/to/project --vm relay-v0 > remote.patch
```

For registered VM workspaces, first import and repeat handoff commands, see the
[CLI and transfer guide](docs/spec.md#desktop-cli-and-workspace-handoffs). Read
the transfer and data-policy limitations before transferring secrets or live
database files.

## Run the PWA locally

Relay requires Node `>=22.18.0 <23`. Local development explicitly enables the
loopback-only local mode and limits visible workspaces to the chosen root:

```bash
RELAY_ALLOW_LOCAL_DEV=1 \
RELAY_WORKSPACE_ROOTS="$PWD" \
npm run pwa:dev
```

The default listener is `http://127.0.0.1:4388`. Local development mode is for
the developer's own machine; deployment must set an allowed Tailnet login and
use private Tailscale Serve. See [deployment](docs/deployment.md).

## Checks

```bash
npm test
python3 -m unittest discover -s relay_lib -p 'test_*.py'
```

VM/SSH, delegated-cgroup, and physical-phone checks are opt-in or manual. A
passing local suite does not establish production containment or release
acceptance. The detailed evidence and limitations are in [progress](docs/progress.md).
