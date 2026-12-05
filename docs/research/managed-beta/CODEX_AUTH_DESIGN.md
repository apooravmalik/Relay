# Owner-scoped Connect Codex

Each tester signs in to their own eligible account on their assigned guest.
The inspected Codex 0.162.1 executable exposes `codex login --device-auth`
and its App Server schema contains `chatgptDeviceCode`. The current Relay
controller assumes Codex is already signed in. The assisted first-run path
runs CLI device authentication as the guest service user. It requires the
tester's account or workspace to permit device authorization.
[Codex authentication](https://learn.chatgpt.com/docs/auth#login-on-headless-devices)

The proposed PWA uses Codex-managed `account/read`, `account/login/start` with
the device-code type, the official verification URL and short-lived code,
`account/login/completed`, and the documented cancel/logout operations.
Keep one pending owner-bound request per guest. On restart, reconcile
connected status and allow a fresh login for an expired or lost request.
Show explicit states for signed out, pending, completed, cancelled and
policy/error outcomes. Keep raw login responses out of logs, SQLite and
reports. Codex manages its guest-local token store outside workspaces and
transfer roots. Passwords are entered only on the official sign-in surface.
[App Server account methods](https://learn.chatgpt.com/docs/app-server#authentication-modes)

Test success, denial, cancellation, expiry, retries, concurrency, restart,
logout and revocation with a mock App Server. A real device sign-in requires
the account owner's participation. Disclose operator access to guest data.
Keep Sign in with ChatGPT integration eligibility and billing separate from
this evaluation.
