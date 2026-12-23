# Test matrix

Environment values: fixture, local, disposable SSH, disposable SSH peer (local container), live guest, browser-emulated, physical phone.

| Case ID | Milestone | Environment | Command | Result | Artifact | Notes |
| --- | --- | --- | --- | --- | --- | --- |
| BASE-NPM | M0 | local | `npm test` | PASS | - | 153 tests, 152 pass, 0 fail, 1 skipped (d917532). |
| BASE-PY | M0 | local | `python3 -m unittest discover -s relay_lib -p 'test_*.py'` | PASS | - | 146 tests OK (2 skipped), 327 s (d917532). |
| BASE-CLI | M0 | local | `bash scripts/check-cli-package.sh` | PASS | - | Passed (d917532). |
| M1-INC1 | M1 | disposable SSH peer (local container) | - | PASS | - | Missing alias (R1). |
| M1-INC2 | M1 | disposable SSH peer (local container) | - | FAIL | docs/sprint/M1_ACCEPTANCE.md | Unpaired push (R2): guidance missing mkdir. Fixed in 6f554cf; re-run pending (harness check update in progress). |
| M1-INC3 | M1 | disposable SSH peer (local container) | - | PASS | - | Secrets consent (R3). |
| M1-INC4 | M1 | disposable SSH peer (local container) | - | PASS | - | EMFILE fence (R4): soft 1024 succeeds; hard 1024 gives typed fd_limit. |
| M1-INC5 | M1 | disposable SSH peer (local container) | - | PASS | - | Commit approval (R5). |
| M1-INC6 | M1 | disposable SSH peer (local container) | - | PASS | - | Stale helper (R6): refused before capture, upgrade, rollback. |
| M1-PROG | M1 | disposable SSH peer (local container) | - | PASS | - | Progress/heartbeat (P1). |
| M1.2-MATRIX | M1 | disposable SSH peer (local container) | - | FAIL | docs/sprint/M1_ACCEPTANCE.md | 20 PASS / 3 FAIL of 23 cases at 259f1d6. The 3 FAILs: R2 (fixed in 6f554cf) and O1/O2 (stale opt-in suites, fixed in 6f554cf; O1 now PASS). No transfer-integrity failures. |
| M1.2-F1–F3 | M1 | disposable SSH peer (local container) | - | PASS | - | File round trip. |
| M1.2-X1–X8 | M1 | disposable SSH peer (local container) | - | PASS | - | Recovery. X5 (disk-full) and X6 (host key) pass after fixes. |
| M1.2-D1 | M1 | disposable SSH peer (local container) | - | PASS | - | SQLite policy. |
| M1.2-O1 | M1 | disposable SSH peer (local container) | - | PASS | - | Opt-in suites, PASS after 6f554cf. |
| M2-PROV | M2 | local | - | PASS | - | Provider unit tests 29/29. |
| M2-CLAUDE | M2 | local | - | PASS | - | Real Claude Code run with owner login: start, resume, stop; haiku; disposable repo. |
| M2-CODEX | M2 | local | - | NOT_RUN | - | Codex signed in; no real turn run. Entitlement unverified. Gate BLOCKED. |
| M2-GUEST | M2 | live guest | - | NOT_RUN | - | Claude Code in guest image. Owner decision pending. |
| M3-JOURNEY | M3 | browser-emulated | - | PASS | .relay-sprint-artifacts/run-20261223/M3/ | Journey suite 21/21 PASS (browser-emulated phone). Before/after screenshots at artifact path. |
| M3-PHONE | M3 | physical phone | - | NOT_RUN | - | Owner physical acceptance pending. |
| M4-RA-UNIT | M4.1 | fixture | - | PASS | - | relay-admin unit tests: 91 OK (host mocked). |
| M4-PLAN | M4.1 | live (read-only) | - | BLOCKED | - | Read-only live plan refused: missing Tailscale auth key; egress core not running. |
| M4-LIVE | M4.3 | live guest | - | BLOCKED | - | Live provisioning blocked on owner inputs (see HANDOFF.md). |
| SUITE-NPM | M1 | local | `npm test` | PASS | - | 184 tests, 183 pass, 0 fail, 1 skipped (259f1d6). |
| SUITE-PY | M1 | local | (see BASE-PY) | PASS | - | 246 OK (2 skipped) (259f1d6). |
| SUITE-CLI | M1 | local | `bash scripts/check-cli-package.sh` | PASS | - | At 259f1d6. |
| M5-LOCAL | M5 | local rehearsal (disposable SSH peer + local controller) | 79078ff | PASS | docs/sprint/M5_REHEARSAL.md | 8/8 cases, 107 checks, 0 failed, 107 s. Real Claude Code 2.1.355 and Codex 0.174.0 turns. Not a live guest. |

## Claude permission fix (2026-12-23)

| Case | Environment | Result | Evidence |
| --- | --- | --- | --- |
| Full PWA suite | local fixtures | 189 pass, 0 fail, 1 skip | [Acceptance](CLAUDE_PERMISSIONS_ACCEPTANCE.md) |
| Shared workspace/handoff guards | cross-language fixtures | 6 pass | Same |
| Permission modes, approve/deny, resume, Stop | installed Claude CLI 2.1.357 | 8 pass | Same |
| Permission selection, approvals, reload, autonomous consent, Stop | browser-emulated phone | PASS | Same |
| Physical phone and delegated production guest cgroup | real environment | NOT RUN | Required before release; no deployment in this PR |
