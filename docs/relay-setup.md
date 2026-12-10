# PC setup for Relay VM pulls

Use this guide to set up the desktop CLI against an existing Relay VM. For a
managed VM or a new phone PWA deployment, see [deployment requirements](deployment.md#requirements)
and the [managed helper setup](reference/RELAY_V1_4_DEPLOYMENT.md#prerequisites-and-candidate-installation).

## Dependencies

| Where | Required for the pull workflow |
| --- | --- |
| PC | Bash, Python 3, Git, the OpenSSH client, `rsync`, `age`, and `age-keygen`. Keep the checkout's `relay` script and `relay_lib/` directory together. The Python code uses the standard library. |
| Linux VM | An SSH server, Python 3, Git for Git workspaces, `rsync`, `age`, and `age-keygen`. All commands must be available in the SSH user's non-interactive shell. |
| PC sync shortcut | `jq` reads Relay's JSON plan and `flock` from `util-linux` prevents simultaneous syncs. These are needed by the local `git relay-pull` shortcut. |

The verified setup used Fedora on the PC with Python 3.14 and `age` 1.3.2,
and Ubuntu 24.04 on the VM with Python 3.12 and Ubuntu's `age` 1.1.1 package.
The tested PC binaries came from the [upstream `age` 1.3.2 release](https://github.com/FiloSottile/age/releases/tag/v1.3.2).
Use an `age-keygen` that generates a native X25519 `age1…` recipient by
default. This Relay revision runs `age-keygen` without flags and expects that
format. `age` 1.4.0 changed its default key type. See the
[upstream release notes](https://github.com/FiloSottile/age/releases/tag/v1.4.0).

On a Fedora PC, install the transfer and sync packages as needed, then install
compatible `age` and `age-keygen` binaries on your `PATH`. A manual upstream
install uses `curl` (or a browser), `tar`, and `sha256sum` to download, verify,
and extract the archive.

```bash
sudo dnf install bash python3 git openssh-clients rsync jq util-linux
```

On the Ubuntu VM, the `age` package supplies both encryption commands.

```bash
sudo apt-get install git python3 rsync age
```

The legacy `relay doctor`, `push --project`, and `connect --project` workflows
also use tools such as `scp`, `tar`, `tmux` on the VM, and `sha256sum` or
`shasum`. Lima setups also use `limactl`. Some standalone pushes use `lsof`
on the VM to check for open files. The PWA and managed service have their own
requirements, including Node 22, Codex, Tailscale, and delegated cgroup v2 for
V1.4 task execution. See the [deployment guide](deployment.md#requirements).

## Access and workspace prerequisites

- Configure an SSH host alias such as `relay-do-v0` on the PC and authorize the
  desktop key for the VM user that owns the Relay workspace. Verify the server's
  host key on first connection. The SSH user needs access to the workspace,
  the registry, and its Relay state directory.
- Register the workspace on the VM through Relay and confirm that
  `relay workspaces --vm relay-do-v0 --json` lists it. For a managed controller,
  the VM helper and PWA must share the controller state, registry, and workspace
  roots. If the managed helper uses a custom path, set `RELAY_REMOTE_HELPER` to
  that absolute VM path on the PC.
- Use a writable, local destination with room for the staged snapshot and
  recovery files. Repeat publication requires atomic directory exchange.
  A first import needs a destination name that is free. Repeat pulls reuse
  that exact path and require an unchanged receiving snapshot. Repeat Git
  handoffs require a standalone repository with its own `.git` directory on
  each endpoint. See the [transfer limitations](spec.md#transfer-data-policy).
- Pause VM tasks, editors, watchers, and database writers while Relay captures
  a snapshot. Keep the Relay state and private `age` identities under
  `~/.relay-v0/` on each endpoint and back up the identities securely. Relay
  creates an identity on the first encrypted transfer when needed.
- For the GitHub step, the main checkout must be on `main`, have access to its
  configured `origin`, and be able to fast-forward. A separate paired copy
  preserves Relay's receiving checkpoint while you edit the main checkout and
  pull from GitHub.

## Install the CLI on the PC

From the checkout, use `./relay`. To make `relay` available from any directory,
put a launcher in a directory on your `PATH`. The example uses the PC's
checkout location and Bash. Adjust the checkout path if yours differs.

```bash
install -d "$HOME/.local/bin"
cat > "$HOME/.local/bin/relay" <<'EOF'
#!/usr/bin/env bash
exec "$HOME/Documents/Relay/relay" "$@"
EOF
chmod 0755 "$HOME/.local/bin/relay"
export PATH="$HOME/.local/bin:$PATH"
```

Keep `~/.local/bin` on `PATH` in your shell startup configuration. Verify the
launcher, SSH access, and workspace registration.

```bash
command -v relay
ssh -o BatchMode=yes relay-do-v0 true
ssh relay-do-v0 'command -v python3 git rsync age age-keygen'
relay workspaces --vm relay-do-v0 --json
```

## Pair and verify the pull workflow

Set `workspace_id` to the ID listed for the VM workspace. The import creates
the paired `Relay` directory inside `pair_parent`. Run the real import after
the dry run so you verify encrypted transfer as well as workspace discovery.

```bash
vm=relay-do-v0
workspace_id=WORKSPACE_ID
pair_parent="$HOME/.local/share/relay/relay-repo"
install -d -m 700 "$pair_parent"

relay pull --workspace "$workspace_id" --into "$pair_parent" --name Relay --vm "$vm" --dry-run --json
relay pull --workspace "$workspace_id" --into "$pair_parent" --name Relay --vm "$vm" --json
```

On the configured PC, run `git relay-pull` from the main checkout. It calls
`relay pull --update` against the paired copy, fast-forwards local `main` to
the VM's commits, and then runs `git pull --ff-only` against GitHub. For a
manual repeat pull, preview `relay pull --workspace "$workspace_id" --into
"$pair_parent/Relay" --update --vm "$vm" --dry-run --json`, then apply with
`--expect PLAN_ID`. When the VM's commit has advanced, review the source HEAD
and pass its full ID with `--commit`. See [repeat handoffs](spec.md#desktop-cli-and-workspace-handoffs).

Uncommitted VM work, including the staging state and eligible untracked files,
is available in the paired copy. Open it or run `git status` there to inspect
those changes. The shortcut brings VM commits into the main checkout.

If a transfer reports `artifact_encryption_unavailable`, check both `age`
commands on the PC and in the VM's SSH environment. If it reports a receiving
checkpoint conflict, inspect the paired copy and any pending operation before
retrying. The [handoff recovery guide](spec.md#desktop-cli-and-workspace-handoffs)
lists the preview and recovery commands.
