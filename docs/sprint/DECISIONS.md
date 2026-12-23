# Decision log

| ID | Date | Decision | Reason | Status |
| --- | --- | --- | --- | --- |
| D1 | 2026-12-23 | Sprint integration branch is `sprint/new-year-beta-2027` from d917532. | feat/managed-beta-firecracker is the owner's latest integration branch and contains main. | Accepted |
| D2 | 2026-12-23 | The Claude provider uses the installed Claude Code CLI's supported headless interface (no unofficial API, no credential file manipulation). | To be confirmed by the provider engineer. | Proposed |
| D3 | 2026-12-23 | The PWA stays vanilla JS (no framework migration). | - | Accepted |
| D4 | 2026-12-23 | Live guest provisioning on the production Relay VM (which hosts owner workloads) needs a capacity check and a reviewed operation first. | Firecracker is not installed on the desktop. Update: live provisioning is BLOCKED on owner credentials and approval. | Open |
| D5 | 2026-12-23 | Fencing stays conservative (no excluded-path pruning). The helper raises only its own soft RLIMIT_NOFILE, up to the hard limit. | docs/writer-fence.md | Accepted |
| D6 | 2026-12-23 | The Claude adapter uses `claude -p --output-format stream-json --permission-mode acceptEdits --permission-prompts none`. Actions needing approval are denied and shown as blocked. There is no permission bypass. Login is terminal instructions only. | - | Accepted |
| D7 | 2026-12-23 | The session schema adds provider columns without bumping user_version (3). | export_workspace.py checks user_version. | Accepted |
| D8 | 2026-12-23 | The egress core is a separate operator prerequisite (`relay-admin egress-up`), not a per-guest provision stage. | - | Accepted |
| D9 | 2026-12-23 | The allowlist adds [claude] api.anthropic.com, platform.claude.com, claude.ai. | Not live-verified. | Accepted |
