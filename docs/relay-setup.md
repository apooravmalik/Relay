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
(Lima-only; use `relay preflight` instead of `doctor`) also use tools such as `scp`, `tar`, `tmux` on the VM, and `sha256sum` or
`shasum`. Lima setups also use `limactl`. Some standalone pushes use `lsof`
on the VM to check for open files. The PWA and managed service have their own
requirements, including Node 22, Codex, Tailscale, and delegated cgroup v2 for
V1.4 task execution. See the [deployment guide](deployment.md#requirements).

## Choosing the VM

Every command takes `--vm ALIAS`. Without it Relay uses, in order: the `RELAY_VM` environment variable, the default saved by `relay vm use ALIAS`, then `relay-v0` if that is a real `Host` block in `~/.ssh/config` (or a Lima instance). If none applies, Relay stops with `vm_not_configured`, or `vm_ambiguous` when several aliases exist (it never picks one for you), and lists the candidate aliases with the exact `relay vm use ALIAS` command. With `--json` the error is a typed JSON object.

```bash
relay vm list              # Host aliases found in ~/.ssh/config (wildcards skipped)
relay vm use relay-do-v0   # validates the alias and its known_hosts entry (no connection), then saves it
relay vm use relay-do-v0 --check   # also one SSH connection with ConnectTimeout=10
relay vm show [--json]     # the VM that commands will use, and why
```

The default lives in `${XDG_CONFIG_HOME:-~/.config}/relay/profile.json` (mode 0600). `use` refuses an alias that has no `Host` block or no existing `known_hosts` entry; verify the fingerprint out of band first (see `relay setup-host`).

## Preflight and host setup

`relay preflight` tells you whether this desktop can use a guest and what to
fix. It never prints key material, and `--help` needs no SSH or network.

```bash
relay preflight --vm NAME            # one line per check, then a summary
relay preflight --vm NAME --json     # one JSON object, schema_version 1
```

Exit codes: `0` all checks pass, `1` at least one blocking failure, `2`
warnings only. Checks that depend on a failed one are reported `skipped`.
`relay doctor` is legacy and Lima-only; it does not check `age`, the helper or
managed guests.

| Check ID | Meaning | Fix |
| --- | --- | --- |
| `local.ssh`, `local.python3`, `local.git` | Required desktop tools | Install them (blocking) |
| `local.age`, `local.age_keygen` | Encrypted transfer tools | `sudo apt-get install age` (blocking) |
| `local.rsync` | Faster resumable copies | Install `rsync` (warning only) |
| `ssh.alias` | A Host block (also in `Include`d files) or Lima `ssh.config` exists for `--vm`. Without one it is a warning (`no_alias`) and the name is tried as a plain host | `relay setup-host ...` |
| `ssh.pinned` | The effective `StrictHostKeyChecking` for the alias is `yes`. `ask`/`accept-new` warn; `no` fails (usually an earlier `Host *` block, since ssh keeps the first value) | Move the alias above the override, or re-run `relay setup-host` |
| `ssh.connect` | One `BatchMode`, strict host key, 5 s probe. Codes: `host_key_unknown` (pin it with `setup-host`), `host_key_changed` (verify with the operator out of band; do not delete the line blindly), `auth_refused` (wrong or unauthorized key), `unreachable`, `account_unavailable` (guest user has `nologin`; operator fixes), `ssh_failed` | See the one-line fix printed |
| `remote.python3`, `remote.git` | Guest tools | Operator installs them |
| `remote.helper` | Reports installed `relay-handoff` or the embedded fallback | Informational |
| `remote.helper_list` | Helper `list` returns `schema_version` 1 and a `workspaces` list | Operator checks helper install and env |
| `remote.helper_version` | Helper version equals the CLI version; an older helper without a `version` action only warns | Update CLI or guest helper |
| `remote.disk_free` | Warns below 1 GiB free in the guest `$HOME` | Free space |
| `workspaces.registered` | At least one workspace is registered (warning if none) | Register a workspace |

`relay setup-host` creates the SSH alias that `--vm` uses. The host key
fingerprint must come from the operator (for example the guest console), not
from the network:

```bash
relay setup-host --vm relay-beta-1 --host GUEST.ts.net --port 2222 --user relay \
  --identity ~/.ssh/relay_beta_ed25519 --fingerprint SHA256:FROM_OPERATOR
```

It is a dry run until you type `yes` at the prompt (or pass `--yes` when stdin
is not a terminal). It fetches the host key with `ssh-keyscan` and refuses,
writing nothing, unless its SHA256 matches `--fingerprint`. It pins the key in
a separate `~/.ssh/relay_known_hosts` (mode 0600), appends a Host block marked
`# relay setup-host` to `~/.ssh/config` after saving a backup, refuses if the
alias already exists, and never reads your private key.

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

`relay setup-host` edits the file a symlinked `~/.ssh/config` points to (the link stays), refuses if the alias exists in an `Include`d file, and puts the block at the top when an earlier block would override the pin.

## Confirming before secrets move

`relay push --workspace` and `relay pull --workspace` (including `--update`) check what the transfer would carry. If it includes sensitive files (`.env`, `.env.*`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `id_*`, or paths marked `protect` in `.relayignore`), Relay lists their names and sizes (never contents) and asks you to type `yes`. Anything else, including pressing Enter, cancels with nothing transferred. Only secrets that would actually move are listed: unchanged ones are not asked about again.

The list shows each file's type (env file, env template, key/certificate, marked protect) and size, and states the direction: this computer to the VM, or the VM to this computer. `.env.example` and similar templates are listed too, because the policy treats every `.env.*` name as sensitive. Without a terminal (scripts, CI) the transfer stops with `secrets_consent_required` unless you pass `--include-secrets`; the error lists the files and the exact command to rerun (`rerun_command` and `file_details` in `--json`). Dry runs, resumes, inspections and rollbacks never ask.

Relay does not edit `.relayignore` for you. To keep a file out for good, add `exclude <path>` to `.relayignore` on **both** the desktop and the VM workspace before the first transfer. Adding it on one side after a workspace is paired makes later pulls stop with `POLICY_MISMATCH`, and for a plain folder the next push would plan to delete that file on the VM.

## Pushing from a folder that is not paired

`relay push --workspace` only works from a folder that `relay pull --workspace ... --into` created, because that import writes the receipt and checkpoint Relay compares against. From any other folder the push stops with `UNPAIRED` and prints the safe next step with your workspace ID, folder name and VM filled in:

```bash
relay pull --workspace WORKSPACE_ID --into PARENT --name NAME --vm ALIAS --dry-run
```

Assisted pairing, done by you:

1. Run that command without `--dry-run` (add `--include-secrets` if env files should come along) to import the VM workspace into a paired copy.
2. Bring your local commits (`git fetch` or `git pull` from your original folder) and any ignored files into the paired copy.
3. In the paired copy run `relay push --workspace WORKSPACE_ID --project PAIRED_COPY --dry-run`, review the plan, then push.

Relay never forges a receipt or adopts an existing folder automatically. Back up any uncommitted work on the VM before you import over an older checkout.

## Approving a Git push or update

A Git `push` or `pull --update` whose HEAD moved needs `--commit FULLSHA`, and `--expect PLAN_ID` binds the apply to the reviewed dry run. The dry run prints an approval summary (commit, checkpoint the change builds on, policy digests, destination VM, workspace and path) and the exact next command with both values filled in. If `--expect` no longer matches, Relay names what changed since that dry run (HEAD on this computer or the VM, the checkpoint, the policy, or the file set) and asks for a new dry run. There is no `--force` and no blanket approval. Dry runs keep a small plan record beside the pairing file (`*.plans/`, no file contents) so a stale plan can be explained.
