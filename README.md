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

### Documentation index (agents: check this before searching docs by hand)

| I need… | Read |
| --- | --- |
| What Relay is, scope, requirements | [docs/PRD.md](docs/PRD.md), [docs/reference/relay_problem_statement.md](docs/reference/relay_problem_statement.md) |
| Current status and what is verified | [docs/reference/CURRENT_PROGRESS.md](docs/reference/CURRENT_PROGRESS.md), [docs/progress.md](docs/progress.md) |
| Open bugs and risks (RLY-### ids, P0/P1/P2) | [docs/reference/RELAY_OPEN_PROBLEMS.md](docs/reference/RELAY_OPEN_PROBLEMS.md), [docs/open-problems.md](docs/open-problems.md) |
| Managed-beta onboarding status (checklist A–J) | [docs/ONBOARDING_CHECKLIST.md](docs/ONBOARDING_CHECKLIST.md) |
| Plan to first external tester (phases, QEMU switch triggers) | [docs/ONBOARDING_P0_P1_PLAN.md](docs/ONBOARDING_P0_P1_PLAN.md) |
| Runtime decision (Firecracker, QEMU fallback) | [docs/architecture/0001-firecracker-guest-runtime.md](docs/architecture/0001-firecracker-guest-runtime.md), [docs/research/managed-beta/RECOMMENDATION.md](docs/research/managed-beta/RECOMMENDATION.md) |
| Guest test evidence and friction log (persistence, network, build, install, Tailscale, E2E run) | `docs/research/managed-beta/` `CAMPAIGN_RESULTS.md`, `FIRECRACKER_E2E_RESULTS.md`, `TAILSCALE_BETA_SETUP.md`, `FIRECRACKER_*_RESULTS.md`, `GUEST_BUILD_RESULTS.md`, `RELAY_GUEST_INSTALL_RESULTS.md`, `TAILSCALE_GUEST_RESULTS.md`; E2E phases in `FIRECRACKER_E2E_PLAN.md` |
| Release gates, threat model, provisioner, Codex auth, onboarding design | `docs/research/managed-beta/` `BETA_RELEASE_GATES.md`, `SECURITY_THREAT_MODEL.md`, `PROVISIONER_DESIGN.md`, `CODEX_AUTH_DESIGN.md`, `ONBOARDING_DESIGN.md`, `RESOURCE_BENCHMARKS.md` |
| Managed-beta strategy and research | [docs/FUTURE_CHGS.md](docs/FUTURE_CHGS.md), [docs/future.md](docs/future.md) |
| Backend/frontend spec, CLI usage (incl. `relay preflight`) | [docs/spec.md](docs/spec.md), [docs/relay-setup.md](docs/relay-setup.md) |
| Deploying or recovering the controller | [docs/deployment.md](docs/deployment.md), [docs/reference/RELAY_V1_4_DEPLOYMENT.md](docs/reference/RELAY_V1_4_DEPLOYMENT.md) |
| Workspace handoff protocol, checkpoints, recovery commands | [docs/reference/V1_3_HANDOFF_PROTOCOL.md](docs/reference/V1_3_HANDOFF_PROTOCOL.md), [docs/reference/RELAY_WORKSPACE_HANDOFF.md](docs/reference/RELAY_WORKSPACE_HANDOFF.md), [docs/reference/RELAY_GIT_HANDOFF_BUILD_PLAN.md](docs/reference/RELAY_GIT_HANDOFF_BUILD_PLAN.md) |
| What is and isn't transferred (secrets, ignored files) | [docs/reference/VM_WORKSPACE_DATA_POLICY.md](docs/reference/VM_WORKSPACE_DATA_POLICY.md) |
| Product capability audit and competitor comparison | [docs/reference/CAPABILITY_AUDIT.md](docs/reference/CAPABILITY_AUDIT.md) |
| Persistent agent sessions (V1.4) | [docs/reference/RELAY_V1_4_DECISIONS.md](docs/reference/RELAY_V1_4_DECISIONS.md), [docs/reference/RELAY_V1_4_PERSISTENT_AGENT_SESSIONS_PLAN.md](docs/reference/RELAY_V1_4_PERSISTENT_AGENT_SESSIONS_PLAN.md), [docs/reference/RELAY_V1_4_SESSION_E2E_TEST_PLAN.md](docs/reference/RELAY_V1_4_SESSION_E2E_TEST_PLAN.md) |
| Test plans and acceptance records | [docs/reference/RELAY_E2E_TEST_PLAN.md](docs/reference/RELAY_E2E_TEST_PLAN.md), [docs/reference/PWA_TEST_PROBLEMS.md](docs/reference/PWA_TEST_PROBLEMS.md) |
| Historical / superseded | [docs/reference/RELAY_V1_3_HANDOFF_PRD.md](docs/reference/RELAY_V1_3_HANDOFF_PRD.md), [docs/reference/V0_STATUS_REPORT.md](docs/reference/V0_STATUS_REPORT.md), [docs/reference/BETA_ROADMAP.md](docs/reference/BETA_ROADMAP.md); full list in [docs/reference/README.md](docs/reference/README.md) |

When a doc is added, renamed or removed, update this table in the same change.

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

For onboarding help, run `relay diagnostics --vm relay-vm > relay-diagnostics.json` and share the resulting file voluntarily. The command runs fresh preflight checks and prints a bounded JSON report with CLI and Python versions, OS, check statuses and stable codes. It does not send the report anywhere or include preflight messages, paths, account names, project contents, prompts, credentials, or raw logs. Exit codes match preflight: 0 ready, 1 failure, 2 warnings. It does not capture past failures or all component versions.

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

To create a new VM workspace from an existing desktop project, use the
[managed first-push guide](docs/MANAGED_FIRST_PUSH.md). It covers reviewed-plan
approval, matching CLI/helper/controller versions, recovery, and the pending
real desktop-to-VM-to-phone hand test. Local first-push capture currently requires
a supported Linux filesystem.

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
