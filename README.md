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
- [CLI packaging and onboarding plan](docs/research/managed-beta/ONBOARDING_DESIGN.md)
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

The 6 December deployment record verifies that the normal private mobile URL
reaches the persistent-session controller on port 4388. Use the
[deployment guide](docs/deployment.md) for the running release and its
remaining acceptance checks.

## Local CLI quick start

Build the private desktop prerelease from this checkout with Node `>=22.18.0
<23` and npm. This installs under a dedicated user prefix. Bash and Python 3
must also be available on the desktop.

```bash
dist=$(mktemp -d)
prefix="$HOME/.local/share/relay-cli"
npm pack --ignore-scripts --pack-destination "$dist"
npm install --global --prefix "$prefix" --offline --ignore-scripts "$dist"/*.tgz
export PATH="$prefix/bin:$PATH"
relay --version
```

From a checkout you can also run `./relay`. For the managed flow, start with a
[configured private VM](docs/deployment.md), a verified SSH alias for the VM's
Relay service user, and a disposable workspace registered in the phone PWA.
Install the OpenSSH client, `rsync`, `age`, `age-keygen`, and Git for Git
workspaces. Use an `age-keygen` version that defaults to X25519 keys with
`age1…` recipients. Then list workspaces and preview an import into an existing
parent directory. Replace `relay-vm` with your SSH alias and `WORKSPACE_ID`
with the ID from the list.

```bash
relay workspaces --vm relay-vm --json
mkdir -p "$HOME/Projects"
relay pull --workspace WORKSPACE_ID --into "$HOME/Projects" --name relay-demo --vm relay-vm --dry-run
```

Review the preview and rerun the pull without `--dry-run` to import the
workspace. See the [CLI and transfer guide](docs/spec.md#desktop-cli-and-workspace-handoffs)
for prerequisites, data policy, repeat handoffs, and the legacy Git patch
workflow.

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
bash scripts/check-cli-package.sh
```

VM/SSH, delegated-cgroup, and physical-phone checks are opt-in or manual. A
passing local suite does not establish production containment or release
acceptance. The detailed evidence and limitations are in [progress](docs/progress.md).
