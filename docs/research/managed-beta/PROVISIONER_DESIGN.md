# Operator provisioner design

`deploy/relay-admin/relay-admin` is the single operator entry point. It runs on the
Firecracker host as the operator user (sudo is used only for the network, unit and jail
steps). The lower-level commands (`net-up`, `build`, `start`, `stop`, `status`, `backup`,
`restore`, `destroy`, `doctor`) are still available. `provision` composes them into one
resumable, ledgered run instead of adding a second orchestration system.

Status (23 Dec 2026): the code and its unit tests are done. A read-only live `plan` ran on
the host. **No live provisioning has been run yet** (see [release gates](BETA_RELEASE_GATES.md#m4-status)).

## Operator commands

~~~text
relay-admin plan        --config FILE --name NAME [--json] [--adopt-stale-slot]          # read-only
relay-admin provision   --config FILE --name NAME [--json] [--yes] [--adopt-stale-slot]
relay-admin enroll-info --name NAME [--json]                                              # read-only
relay-admin abandon     --name NAME [--json] [--yes]
relay-admin upgrade     --name NAME --release DIR --sha LABEL [--tree-sha256 H | --manifest-sha256 H]
                        [--yes] [--start] [--no-backup] [--drained] [--health-timeout S] [--json]
relay-admin rollback    --name NAME [--to LABEL] [--yes] [--start] [--drained] [--json]
relay-admin release-digest --release DIR [--sha LABEL]                                    # read-only
~~~

Exit codes: 0 means ok, 1 means a stage failed (it can be resumed), 2 means the run was
refused (invalid config, failed validation or a config mismatch, and nothing changed),
3 means authorization is required, and 4 means another relay-admin operation holds the
fleet lock.

Typical first run:

~~~text
cd ~/relay-fleet
./relay-admin plan      --config beta-a.json --name relay-beta-a1          # review checks and the exact change list
./relay-admin provision --config beta-a.json --name relay-beta-a1 --yes    # or answer the prompt with the guest name
./relay-admin enroll-info --name relay-beta-a1                             # what to send the tester
~~~

## Config (JSON, strict)

The template is `deploy/relay-admin/provision.example.json`. Its pins are deliberately
invalid placeholders, so an unedited copy fails closed. Unknown keys, wrong types,
booleans in integer fields, and any inline secret (`tskey-`, `scrypt$`, or a private-key
block anywhere in the file) are refused. Relative paths are resolved against the
config's directory.

| Key | Meaning |
| --- | --- |
| `slot` | 1-15. Slot 0 is the legacy hand-run lab slot and is not provisioned. |
| `release.dir`, `release.label` | Release directory and its hex commit label. |
| `release.manifest_sha256` | Optional pin of `release-manifest.json` itself. |
| `release.tree_sha256` | Required when the release has no manifest (see below). |
| `limits` | `vcpu`, `guest_mem_mib`, `unit_mem_max_mib` (cgroup MemoryMax, at least the guest memory plus 256), `cpu_quota_pct`, `tasks_max` (PIDs), `disk_mib` (must be at least the base image size, which is the disk bound because there is no resize), `runtime_sec` (0 means unlimited). They are recorded in `spec.json`, so later `start` runs reuse them. |
| `reserve` | `host_mem_mib`, `host_disk_mib`, `max_guests`, `max_load1`: host headroom that must remain after this guest. |
| `egress` | `allowlist` and its pinned `allowlist_sha256`, plus `core_socket`. |
| `host` | Pinned `firecracker_sha256`, `jailer_sha256` and `kernel_sha256`, plus the accepted `os` list and the minimum kernel, Node and Python versions. |
| `tailscale.min_version` | Minimum Tailscale version in the guest base image. |
| `secrets` | **File paths only**: `key_record`, `ssh_pubkey`, `authkey`. |

Secrets are never accepted in argv, env, stdin or the config. They are never printed and
never written to the ledger. All event output and ledger writes also pass through a
redactor as defence in depth.

## Stages

`validate -> net-up(slot) -> build -> start -> health -> enroll-info`

| Stage | Host change | Resume behaviour |
| --- | --- | --- |
| validate | none (read-only `sudo -n` probes in `provision`, none in `plan`) | Re-run every time against current host state. |
| net-up | netns `relaylab` (if missing), the slot's tap, an nft drop rule and the egress front unit | Skipped when all four exist. Idempotent otherwise. |
| build | guest dir with copies of the base images, the release and the secrets written into the image | Skipped when done. A partial dir carrying this ledger's marker and never started is removed and rebuilt. |
| start | `rlab-NAME` transient unit (jailer and firecracker) under the configured cgroup limits | Skipped when the unit is active. If the VMM does not come up, only this unit is stopped and the disks are kept. |
| health | none: polls `RTS\|HEALTH` until `pwa=active`, code 200/401, `ts=Running` and `rel=<label>` | Read-only re-check on every run. A failure leaves the guest running for diagnosis. |
| enroll-info | records the guest's DNS name in `spec.json` | Emits what to send the tester. |

**Validation, all fail closed:**
- Name format, and name collision: an existing unowned guest dir, retained backups, or a
  running unit without a guest dir.
- Slot collision with built guests and with in-progress ledgers.
- Stale slot resources: a tap, rule or front unit with no owner is refused unless
  `--adopt-stale-slot` is passed. Adopted resources are never removed by `abandon`.
- Secret files: they must exist with the expected format, and the key record and auth key
  must not be group- or world-readable unless their directory is private.
- Release integrity (below).
- Host: OS and arch, kernel, Python, Node, tools, systemd 245 or later, cgroup v2 with the
  memory, cpu and pids controllers.
- `/dev/kvm`: a character device in group `FC_GID` and group-rw. There is no fallback.
- The jailer user, plus the pinned firecracker, jailer and kernel hashes.
- Base images present, and the guest image's Tailscale version.
- Egress: the allowlist matches its pin and passes the `core-proxy.mjs` rules plus breadth
  limits (no alternation, `.*`, `.+` or inline flags; a literal domain suffix; at most 64
  entries). The core socket must be present and the front code installed.

**Admission control** refuses the run, which puts the tester on the waitlist, instead of
overcommitting the host:
- Memory: `MemAvailable`, minus the unused cgroup ceiling of other running guests, minus
  this guest's `unit_mem_max_mib`, must stay at or above `reserve.host_mem_mib`.
- Disk: free space, minus the unallocated sparse growth of existing guest disks, minus
  this guest's apparent image size, must stay at or above `reserve.host_disk_mib`.
- CPU: the number of running guests must stay within `max_guests`, the 1-minute load
  within `max_load1`, and `vcpu` within the host's CPU count.

## Authorization

Before any change, `provision` lists exactly what it will change (stable ids such as
`tap:create:rlab1`, `guest:create:NAME` and `unit:start:rlab-NAME`, each with a
description). It needs `--yes`, or the operator typing the guest name at a terminal.
`--json` without `--yes` never prompts and exits 3. Each mutating stage recomputes its
needs with root visibility and aborts if anything falls outside the authorized ids
(for example, a netns that disappeared after the plan). `abandon`, `upgrade` and
`rollback` use the same mechanism.

## Ledger

`~/relay-fleet/ledger/NAME.json` (directory 0700, file 0600, atomic replace; no secrets):
- `ledger_id`, `config_sha256` (sha256 of the normalized config, including resolved
  paths), `slot`, and `release` (label, integrity mode and nonsecret manifest fields).
- `invocations[]`: the id, pid, times, result, and the authorized action ids.
- `stages{}`: `running`, `done`, `failed` or `interrupted`, with time, invocation and a
  nonsecret detail.
- `resources{}`: `netns`, `tap`, `nft`, `front`, `guest_dir` and `unit`, each with
  `created: true | false | "pending"` and `adopted`. They are written ahead of each
  creation, so a crash between creating a resource and recording it still leaves it
  attributed to this provision.

Ownership marker: provision creates the guest dir by atomically renaming a temporary dir
that already contains `.provisioned-by` (the ledger id). No unmarked window exists.

Rules:
- A ledger whose `config_sha256` differs from the given config is refused (exit 2), and
  the ledger is left untouched.
- A stage left `running` by a dead process (the fleet `flock` guarantees no live one) is
  reported as `interrupted` and resumed.
- A completed ledger re-run changes nothing and needs no authorization.
- `destroy` and `abandon` archive the ledger under `ledger/archive/`.

**`abandon`** undoes only a provision that never issued enroll-info, because a tester
cannot hold data on a guest they were never given. It stops the unit and removes the
guest dir, front unit, nft rule and tap only when the ledger shows this provision created
them, the guest dir's marker matches, and no other guest now holds the slot. It never
removes the shared netns, adopted resources, another guest's data or retained backups.
After hand-over, the explicit `stop`, `backup` and `destroy` path is the only one.

## Release integrity

- If `release-manifest.json` exists in the release dir, it is authoritative for every
  file it lists. relay-admin needs:
  - A commit id (`git_sha`, or `gitSha`, `commit` or `revision`) that matches a hex label.
  - No `git_dirty: true`.
  - `files`: a map `path -> sha256`, a map `path -> {sha256}`, or a list of
    `{path, sha256}`. Every listed file must match. A mismatch fails even when a tree pin
    is also given.

  Optionally, the manifest itself can be pinned with `release.manifest_sha256`. Scalar
  fields and small flat dicts (version, `helper_protocol`, `state_schema`) are copied to
  the ledger and `spec.json`.

  **Interface note:** the handoff engineer's pack-time manifest
  (`relay_lib/helper_release.py build_manifest`) lists only the desktop CLI and helper
  package files (package.json `files`), not `pwa/**` or `package.json`. Any installable
  file the manifest does not cover is therefore accepted only when a `release.tree_sha256`
  pin over the whole tree also matches (integrity `manifest+tree-pin`). Otherwise
  validation fails and prints the digest to verify. Covering the PWA in the pack-time
  manifest would remove the need for the tree pin.
- Without a manifest, a `release.tree_sha256` pin is required:
  `sha256("<sha256>  <relpath>\n"...)` over the installable files, sorted. It is the same
  skip rules as `add_tree`. `relay-admin release-digest` prints it. Pin it only after
  verifying the files out of band, for example by comparing them per file with
  `git archive <sha>`. There is no unverified fallback, and nothing is downloaded.
- Provenance gaps (documented, still open): the 6.1.102 guest kernel has no upstream
  checksum, so `kernel_sha256` is a trust-on-first-use pin of the installed file (ADR 0001).
  The base image (OS, Node, Tailscale, age, Codex) is still built by hand and is not
  pinned.

## Upgrade and rollback

`upgrade` refuses a release label that is already current. It verifies the new release
the same way as provision, through the manifest or `--tree-sha256`.

If the guest is running, it is drained first. A fresh HEALTH line (the serial log written
within the last 90 s) must report `work=0`: no Codex `app-server` or `relay-handoff`
processes. Otherwise the upgrade is refused. `--drained` is an explicit operator assertion,
only for guests that cannot report work. The upgrade then:
1. Stops the guest.
2. Takes a verified backup (unless `--no-backup`).
3. Installs the release next to the old one and switches the unit. This also refreshes the
   generated boot script, so the HEALTH lines carry `rel=` and `work=`.
4. Starts the guest again, if it was running or `--start` was passed, and waits for a
   healthy line with `rel=<new>`.

If the new release is unhealthy, it automatically switches back to the previous release
and re-verifies health. **Data is not restored automatically.** The output gives the exact
`restore` command for the pre-upgrade backup. A release joins `known_good` only after a
verified health check. The baseline build release counts as known good.

`rollback` switches to `--to` or to the previous release. The target must be known good
and already installed in the image.

## Progress output

With `--json`, stdout carries one object per line: `{"event", "ts", ...}`.
- `check` events have `id`, `status` (`pass`, `warn`, `fail` or `deferred`) and `detail`.
- `action` events have `stage`, `id` and `change`.
- The other events are `resume`, `authorized`, `stage` (`stage` with `state` set to
  `start`, `done`, `skip` or `fail`, plus `seconds` and `detail` or `error`), `plan`,
  `drain`, `rollback`, `enroll-info` and `result`.

Without `--json`, the same events are printed as short human lines.

## Enroll-info

The output covers what the owner sends the tester through a trusted channel:
- The PWA URL (a placeholder until the guest reports its tailnet name).
- The SSH endpoint, port 2222 user `relay`, with the host key SHA256 fingerprint the
  tester must compare.
- The release.
- A reminder that the access key goes separately: it is the plaintext the operator
  generated with the record, and relay-admin never sees it.
- An explicit never-send list: the Tailscale auth key, SSH private keys and the key record.

Tailnet IPs are not printed.

## Not covered (follow-ups)

- **Egress core proxy launch.** `validate` requires the core socket, but no relay-admin
  command starts the core proxy, and the original launch parameters (user, log path) are
  not recorded. Document them or add an `egress-up`.
- **Revoke before destroy.** Tailnet node deletion and share revocation are manual (no API
  token).
- **Scheduled backups and uninstall** of the host prerequisites.
