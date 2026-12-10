# Managed beta: P0/P1 plan to first external tester

Drafted 10 December 2026 by an Opus planning agent from the repo docs; effort figures are estimates, not from the docs. Runtime order: Firecracker first, QEMU/KVM fallback, BYOVM last resort. Status per item: [ONBOARDING_CHECKLIST.md](ONBOARDING_CHECKLIST.md).

## Scope

P0 = could lose work, expose a machine, or make the handoff unsafe. P1 = blocks the phone-first experience or a reliable transfer. In scope only if it maps to a [release gate](research/managed-beta/BETA_RELEASE_GATES.md).

**P0**
- RLY-010 isolation and capacity (B02, B03, B04, B10)
- RLY-028 provisioner (B05, B06, B07, B09, J03)
- RLY-029 Connect Codex (F01, F02, F05) plus assisted CLI login fallback
- RLY-013 packaged CLI and RLY-003 preflight (C05, C07, C09)
- Validate merged safety work on the guest: RLY-016 (D04), RLY-018 (D07), RLY-020 (D09), RLY-004/012/014 (D03, D05)
- RLY-021 minimum: refuse or clearly label raw copies of live databases (D11 — **open decision**: partial acceptable, or must be done?)
- Release integrity and share-safe diagnostics (gates 2 and 5; J01, J02, J06, J07)

**P1**
- RLY-023 V1.4 acceptance on the chosen runtime (D13, F08, F09 Stop only)
- RLY-024 separate guest registry and state (B03)
- RLY-022 / RLY-027 physical-phone checks; monitor RLY-026
- RLY-005 preview readiness over Tailscale (F13)
- RLY-007 settings compatibility (F10)
- RLY-009 minimum: disclose `.env` transfer, add opt-out (C10, B12)

**Deferred:** sections A (except minimal A06), G, H, I; RLY-001/002 (C12, C13); RLY-006 terminal (F12); RLY-008 environment rebuild (E, disclosure only); C01, C02, C08; D10 macOS/Windows; C11, F06, F07, F14, F15, J09–J11. RLY-017 incremental pull (D06) runs as a parallel track (label conflict: P0 in open-problems, P1 in future.md); it blocks only if the tester's workspace is large, since traffic goes through DERP.

## Phases

0. **Freeze baseline (1–2 d).** Review/commit the uncommitted access-key login, `deploy/guest-egress/`, `pwa/server.mjs` changes and `tools/`; refresh test baseline (J01); pin a revision; rebuild guest image from a committed SHA.
1. **Firecracker end to end, E2E plan P0–P10 (3–5 d, critical path).** Tailscale join and desktop ping already passed (TAILSCALE_GUEST_RESULTS); Relay is installed but not started (needs key file). Remaining: configure `tailscale serve` for the PWA; decide SSH path in userspace networking (Tailscale SSH vs sshd on loopback + `serve --tcp`, neither verified); confirm Codex honors proxy env vars; run the fault-injection list. Exit: all PASS, none STUB → B02, first guest evidence for D03/F08. QEMU fallback: same phases with restricted user-mode networking (QEMU has TUN).
2. **Isolation and capacity (3–4 d, after 1).** Per-guest vCPU/memory, jailer under a host cgroup with memory/CPU/PID ceilings, fixed disk, in-guest process/fd limits; second netns/tap/jail with denial tests both ways; RESOURCE_BENCHMARKS single-guest row. Exit: gate 1. Host has ~3.2 GiB available; two 1 GiB guests are doubtful without reflinks or a resize.
3. **Provisioner RLY-028 (5–8 d, after 1, can overlap 2).** `relay-admin` doctor/provision/status/start/stop/revoke/destroy; identity-free base image with per-tenant injection (machine-id, access-key hash, partition file, SSH host keys, single-use tagged Tailscale key); stopped-guest backup/restore (reflink/copy ext4, age-encrypt); ordered teardown. Exit: B03, B05, B06, B07, B09, J03 with two independent guests.
4. **Connect Codex RLY-029 (3–5 d, parallel from phase 0).** PWA states for `account/read`, `account/login/start` (device code), completed, cancel, logout; mock App Server then one real sign-in with owner present; manual work without sign-in (F04), AI gated on sign-in (F05). Exit: F01, F02, F05.
5. **Desktop onboarding (4–6 d, parallel).** ONBOARDING_DESIGN slices 1–3: checksummed tarball (C05), managed preflight with stable check IDs incl. `age`, helper probe, fd/disk limits (C07), assisted `relay setup` (C09). Operator-delivered host fingerprint and enrolled tester key with revocation. Exit: install/setup/import on fresh Fedora.
6. **Release integrity and reliability (4–6 d, after 3–5).** Manifest tying CLI/PWA/controller/helper with checksums, shown in health/PWA/doctor; install, upgrade, backup/restore, rollback, uninstall (J02); RLY-016/018/020/021 checks on the guest; diagnostic export and descriptor-limit fixture; physical-phone runs for RLY-023/022/027.
7. **Dry run, then pilot (2–3 d).** Operator as synthetic tester with independent identity covering J04–J07 incl. revocation denials; publish B12 disclosure (operator can access guest data); then J08 with one tester.

Critical path: 0 → 1 → 2 → 3 → 6 → 7, about 18–28 days (~25–40 engineer-days).

## Switch to QEMU if

- Codex's `bwrap` sandbox or `Delegate=yes` cgroups fail inside the 6.1.102 guest and can't be fixed by configuration.
- No SSH path works without TUN, or `tailscale serve` fails in userspace mode (a custom TUN kernel conflicts with the supported-kernel decision and needs an owner decision).
- Host cgroups can't cap the jailer's memory/PIDs, or any cross-guest/host access succeeds.
- Stop, restore or teardown is unreliable (known: with `--new-pid-ns` the jailer parent exits and systemd stops the unit; needs wrapper workaround).
- Phase 1 blockers exceed ~3 extra days (needs explicit owner approval).
- Capacity alone is not a reason: resize ($48/mo), two $12 Droplets, or BYOVM. Isolation failing on both runtimes → BYOVM.

## Risks and owner approvals

- Host sudo: approved once for one netns/tap/jailer/`relaylab`; a second guest and cgroup setup need new approval.
- Cost: $24/mo now, $48/mo resize; catalog estimates; recheck nested KVM after resize.
- Codex: each tester needs an eligible account allowing device auth and must be present; offboarding revokes their session.
- Tailnet: per-guest sharing, tag ACL ownership, plan limits unchecked; Serve identity may be missing for shared/tagged traffic (access-key login stays the owner gate); DERP-only, slow.
- Integrity gaps: no published checksum for the 6.1.102 kernel; Ubuntu 24.04 on 6.1 not vendor-supported; ~40 s first boot unexplained; access-key code uncommitted.
- Data: `.env`/keys transfer by default (C10); raw live DB copies not consistent.
- Not verified: Tailscale SSH / `serve --tcp` in userspace mode; Codex proxy env vars; `bwrap` on 6.1.

## Ready to onboard

**Must be done:** B02–B07, B09, B10, B12; C05, C07, C09; D03, D04, D07, D09, D13; F02, F05, F08, F13; J01–J07.

**May be partial, limit stated in the B12 disclosure:** A06 (committed per-instance access-key login), C06 (operator-issued key with tested revocation), C10 (disclosure + opt-out), D05, F09 (Stop only), F10, F11, D11 (open decision above).

A second tester needs measured gate-1 capacity first.
