# Private tester and desktop onboarding

## How Relay starts today

| Step | Current path | Gap for a first-time user |
| --- | --- | --- |
| Prepare the VM | An operator installs the controller and matching `relay-handoff` helper, gives them the same state and workspace roots, and runs the loopback service behind private Tailscale Serve. | The operator configures and verifies the instance by hand. Local development uses the loopback controller with `RELAY_ALLOW_LOCAL_DEV=1`. [Deployment](../../deployment.md) |
| Open Relay and sign into Codex | The owner opens the private PWA. The assigned VM service user needs an existing Codex login. The assisted path uses Codex device auth under that account. | A first-run screen for connection and login status is pending. [Codex design](CODEX_AUTH_DESIGN.md) |
| Install and connect the desktop | Run `./relay` from a checkout or install the private `@apooravmalik/relay-cli` tarball with npm. Configure an SSH alias and verify the host key. | `relay doctor` checks tools from the legacy flow, including `scp` and `tmux`. It can report Python or rsync as missing and still exit successfully. It omits `age`, helper compatibility, and the managed workspace checks. |
| Make the first handoff | Create a disposable workspace in the PWA, run a Codex task that writes a sample file, then use `relay workspaces --vm ALIAS` to obtain the ID. Preview a `relay pull` to a new destination, apply it, and verify the imported files. | Operators currently explain workspace IDs, destination rules, blockers, and recovery. A successful preview exit can still carry entries in `blockers`. [Transfer guide](../../spec.md#desktop-cli-and-workspace-handoffs) |

The first desktop artifact ships the existing Bash and Python CLI, the README,
and package metadata. The beta release needs a manifest tying the desktop CLI
to the controller, PWA and VM helper from the same revision. Record artifact
checksums and compatibility in that manifest. [Release gates](BETA_RELEASE_GATES.md)

## First onboarding milestone

Use an assisted Fedora desktop and an assigned Ubuntu 24.04 VM. Treat the
same path as the baseline for a tester-provided VM with Relay already installed.

1. **Operator prepares an instance.** Provide the private PWA URL, the desktop
   artifact and its checksum, the expected release, and the SSH endpoint and
   verified fingerprint through a trusted channel. Provision a dedicated owner
   context, matching helper and state, and a disposable sample workspace or a
   clear way to create one. Verify the service, delegation, storage, and network.
2. **Tester opens Relay on the phone.** Accept private access, open the assigned
   URL, and use the official Codex device login in the assisted session. Start a
   turn in the sample workspace that creates a known file, then wait for it to
   finish before pulling.
3. **Tester installs and checks the desktop CLI.** Run the pinned local artifact
   and confirm `relay --version`. Use the existing verified SSH configuration for
   the first implementation of `relay setup --vm SSH_ALIAS`. Use a bounded,
   noninteractive probe with strict host-key checking. Identify missing tools,
   an unknown or changed host key, an unreachable host, rejected credentials,
   a missing helper, or an incompatible release.
4. **Tester previews and imports.** Guide the tester to the sample workspace and
   a writable parent with a free child name. Show the exact destination, estimated
   size, exclusions, and blockers before asking for confirmation. Let a tester
   preview again after changing the destination or resolving a writer or resource
   check. Use the existing guarded import and show its receipt and local path.
   When a transfer has already started, surface the existing resume or abort
   command with the recorded transfer ID. Confirm the sample file matches and
   complete a repeat handoff on the same pair.

## Implementation order

| Slice | Deliverable and acceptance |
| --- | --- |
| 1. Package the CLI | Build a versioned desktop tarball, install it in an isolated prefix, and run `relay` from outside the checkout. Check that Python-backed commands resolve bundled files and that the tarball excludes workspace data, tests, and VM deployment files. |
| 2. Add managed preflight | Share one managed check between doctor and setup. Report stable, machine-readable check IDs and pass, warn, or fail states. Check Bash, Python, Git where required, SSH, rsync, and an `age` key type usable by this release. Add a read-only helper capability probe with build and supported handoff schema. Check the candidate's registry access and report disk, descriptor, and filesystem limitations before capture when detectable. Keep the existing doctor invocation available for legacy callers. |
| 3. Build assisted `relay setup` | Guide an existing SSH alias through preflight, workspace selection, preview, and explicit import confirmation using the existing transfer implementation. Make checks and preview repeatable without changes to SSH configuration or a transfer. Cover empty registry, incompatible helper, occupied destination, blocked preview, declined confirmation, and interrupted import with disposable fixtures. |
| 4. Automate enrollment and delivery | Evaluate an owner-bound, short-lived public-key enrollment flow and the PWA's owner-scoped Codex login. Test revocation and identity separation. Test pinning, upgrading, rollback, and uninstall on a fresh Fedora desktop and Ubuntu guest before distributing the matched release. |

Record time to private phone access, time to verified first import, manual
steps, failed check IDs, and whether the tester repeats the handoff without
help. Use synthetic data for the first clean run. Diagnostic exports should
omit keys, tokens, account identifiers, local paths, and workspace contents.

## Private connectivity options

| Private connectivity option | What to validate |
| --- | --- |
| Tester-managed Tailnet | Clean owner mapping, tester admin effort, withdrawal, no path to the maintainer's Tailnet. |
| Dedicated beta Tailnet with one share per guest | Likely lower tester friction. Verify recipient identity reaches Serve, use a dedicated policy, and verify actual SSH, preview, revocation and outbound routing behavior. |
| Operator enrollment with scoped keys | Scope device enrollment, expiry and tagging carefully. Tagged source traffic can lack Serve user identity. Distinguish tenant phone/desktop ownership from guest device identity. |
| Tailnet user invitations | Evaluate scoped policy and plan limits before membership. Verify guests can't enumerate or access other environments. |

Test PWA, SSH and preview links separately on the tester's phone and
desktop, including invite acceptance, reconnect, denied other-guest and
host access, device removal and revocation. Use private Serve, verified
SSH host keys, and per-instance identity. [Machine sharing](https://tailscale.com/docs/features/sharing) ·
[Serve identity](https://tailscale.com/docs/features/tailscale-serve)

Compare authenticated tarball delivery with an archive installer that works
without npm before choosing the beta channel. Confirm package ownership and
tester distribution terms before a registry release. Validate macOS, native
Windows and WSL separately. [CLI onboarding issue](https://github.com/apooravmalik/Relay/issues/16)
