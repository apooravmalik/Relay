# Decision log

| ID | Date | Decision | Reason | Status |
| --- | --- | --- | --- | --- |
| D1 | 2026-12-23 | Sprint integration branch is `sprint/new-year-beta-2027` from d917532. | feat/managed-beta-firecracker is the owner's latest integration branch and contains main. | Accepted |
| D2 | 2026-12-23 | The Claude provider uses the installed Claude Code CLI's supported headless interface (no unofficial API, no credential file manipulation). | To be confirmed by the provider engineer. | Proposed |
| D3 | 2026-12-23 | The PWA stays vanilla JS (no framework migration). | - | Accepted |
| D4 | 2026-12-23 | Live guest provisioning on the production Relay VM (which hosts owner workloads) needs a capacity check and a reviewed operation first. | Firecracker is not installed on the desktop. | Open |
