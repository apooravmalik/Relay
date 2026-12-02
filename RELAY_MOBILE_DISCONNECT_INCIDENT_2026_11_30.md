# Mobile screen-switch interruption — 30 November 2026

Related issue: [#2 — RLY-023](https://github.com/apooravmalik/Relay/issues/2).
Status: unresolved; issue already open when inspected. This report could not be
posted: the GitHub integration returned HTTP 403, `Resource not accessible by
integration`, for both issue update and comment creation. No remote update is
claimed.

## Report and observed execution

The user started work in the mobile PWA, switched screens, and saw the run stop
with a network error. Investigation took place around 04:24–04:26 UTC.

The current conversation's Codex rollout records these lifecycle transitions:

| Start (UTC) | Abort (UTC) | Recorded outcome |
| --- | --- | --- |
| 04:16:26.573 | 04:18:12.613 | `turn_aborted`, reason `interrupted` |
| 04:22:02.034 | 04:22:24.985 | `turn_aborted`, reason `interrupted` |

These establish actual turn interruption, beyond a client-only error. The reason
does not distinguish explicit Stop from a disconnect-induced interrupt. The
exact browser/network close trigger was not captured.

## Confirmed deployment mismatch

- Tailscale Serve routes the normal HTTPS port 443 to `127.0.0.1:4388`.
- That listener belongs to `relay-pwa.service`, executing
  `/usr/local/bin/node /opt/relay/pwa/server.mjs`.
- The service has been active since 22 November 2026 08:00:08 UTC, has
  `NRestarts=0`, `Delegate=no`, and no systemd drop-ins.
- Live `pwa/server.mjs` and `pwa/public/app.js` exactly match their Git blobs at
  pre-persistent-session baseline `a0c34cc`. Pulling checkout `main` to
  `76d54f7` did not update this deployed artifact or running process.
- Live `server.mjs:144–150` implements `interruptOnDisconnect`: an unfinished
  response closing invokes the interrupt callback. Both new and resumed turn
  routes use it, near lines 310 and 361.
- The live frontend uses one POST/SSE stream per turn, with no durable session
  discovery/replay client. A broken stream is shown as an error.
- The default live controller has no persistent session database.
- A separate `relay-pwa-v14-test.service` uses loopback 4389, `Delegate=yes`
  and isolated state. Its latest session records are from 26 November, with
  none from this reported run. The normal URL does not use that controller.
- Both unauthenticated loopback health probes returned 401, as expected.

The old deployed lifecycle explicitly couples stream loss to cancellation.
Mobile backgrounding can break/suspend the stream, which strongly explains the
reported behavior. This investigation does not establish a defect in the newer
candidate's disconnect-independent lifecycle, nor prove candidate acceptance on
the user's phone.

## Log-access limits

`journalctl` reported that system/other-user messages are not visible to the
current service user. Empty output is not proof of no server errors. Evidence
above comes from readable service metadata, proxy configuration, deployed-code
comparison, read-only candidate session metadata and Codex rollout lifecycle
records. No prompt bodies, credentials, keys or raw execution logs are attached.

## Corrective work and acceptance

1. Expose a safe deployed-build and session-capability indicator. Record checkout,
   deployed artifact, running process, frontend assets and proxy-route versions
   separately; a recent Git checkout must not imply a deployed fix.
2. From a separate administrative connection, drain and deploy a compatible
   controller/PWA/helper artifact to the normal mobile endpoint. Verify cgroup
   delegation and shared execution/handoff guards, and preserve owner access,
   workspace registry, conversations, pending transfers and checkpoints.
3. Verify the actual normal URL serves the intended running backend and frontend,
   including cached-client handling. Confirm session creation, durable identity
   and replay API there before declaring deployment complete.
4. Start measured file-writing work from a physical phone, switch applications
   and lock it for several minutes. An independent observer must show continued
   execution with no cancellation intent. Reopen the same URL and recover all
   retained committed events/status without a duplicate prompt or turn.
5. Repeat with airplane mode, two browser subscribers and explicit Stop while
   disconnected. Verify Git/plain handoffs remain blocked throughout active,
   cancelling and uncertain execution. Task-owned servers stop only at actual
   task end/Stop, with confirmed cleanup before terminal unlock.
6. Record sanitized diagnostics distinguishing subscriber disconnect, explicit
   Stop intent, interrupt dispatch and verified terminal result. Do not add
   prompts or tool output to generic request/error logs.
7. Keep #2 open until the normal deployed endpoint passes. Candidate fixture
   evidence and physical-device/deployment evidence must remain distinct.

No live restart, deployment, process termination or proxy change was performed:
this conversation is owned by the live controller. Incremental-repeat-pull work
under #20 is still a plan; investigation took priority before implementation.
