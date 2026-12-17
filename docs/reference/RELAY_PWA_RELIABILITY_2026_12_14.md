# PWA recovery and preview reliability candidate — 14 December 2026

Status: implementation candidate; production rollout, delegated-service crash tests,
paired SSH release acceptance and physical Android acceptance remain release gates.
The live controller hosting this task was not restarted. No VM reboot, production
session-record deletion, Tailscale mutation or Docker mutation was performed.

## Incident evidence and root causes

The user supplied the incident evidence for release
`640eeab02a8d881969867712f96ee1c309a87bde`: controller crashes at 06:40:10 and
08:30:42 UTC, an UNCERTAIN session with a missing same-boot execution cgroup,
and port 3051 remaining in SQLite after a host reboot even though neither Serve
nor a local listener remained. The reboot supplied `host-boot-changed` execution
proof; it did not reconcile the stale publication record.

Read-only inspection during implementation found production running that release
with a local string-code hotfix, `Delegate=yes`, `KillMode=control-group`,
`SendSIGKILL=yes`, `NoNewPrivileges=yes`, invocation
`eed02cf71c6546708a7d5a70885767b9`, and no restarts since its 08:36:16 start.
Health was 401 anonymously and 200/ok with the configured owner header, and
port 4388 listened on 127.0.0.1. These are pre-deployment observations.
One RUNNING session and one workspace guard were present: this implementation
conversation. Deployment must wait for its normal finalization.

A WAL-aware read-only production snapshot was made at
`/home/relay/.relay-v0/reliability-candidate/backups/sessions-20261214T084535Z.sqlite`
with mode 0600 and `integrity_check=ok`. It is an investigation snapshot,
not the final drained deployment backup. The installed helper currently resolves
to the older `a9f30aba1a220f3be3283b3c7d222de29beb00f4` release; activation must
install the matching helper and preserve its VM-owned environment file.

| Defect | Root cause | Tracking |
| --- | --- | --- |
| RLY-030 | Recovery required a scope to exist under the current controller parent; persisted evidence could not independently prove a prior invocation ended after systemd removed its subtree. Missing cgroup alone is insufficient. | [#49](https://github.com/apooravmalik/Relay/issues/49) |
| RLY-031 | `error.code?.includes('SQLITE')` assumes every non-null code is a string. Numeric subprocess failures throw inside the error handler. | [#50](https://github.com/apooravmalik/Relay/issues/50) |
| RLY-032 | Preview cleanup unconditionally issued `serve off` by port, without verified absence or exact publication ownership, so stale records blocked recovery and removal failures reached the broken error handler. | [#51](https://github.com/apooravmalik/Relay/issues/51) |
| RLY-033 | Bare URLs were plain text; automatic publication failures were swallowed and attempts permanently deduplicated. Phone localhost is a different host, while task finalization correctly kills task servers. | [#52](https://github.com/apooravmalik/Relay/issues/52) |
| RLY-034 | Chromium reproduced close-during-request → reopen leaving Create link disabled and an old response restoring a stale ready link. Idle modal opening itself worked. Exact physical Android failure remains unconfirmed. | [#53](https://github.com/apooravmalik/Relay/issues/53) |

The deployed source preserved the string-type hotfix; its preview manager still
showed unconditional unpublication. No additional deployed cleanup hotfix was
visible in that artifact, so no unobserved behavior is claimed as preserved.
GitHub issues were checked before reserving RLY-030 through RLY-034. All five
remain open for release/device acceptance.

## Preview ownership and persistent lifecycle

Four lifecycles must remain distinct:

| Kind | Process owner and stop behavior | Phone access |
| --- | --- | --- |
| Temporary task server | Task cgroup. Stop/completion/recovery kills every contained descendant before releasing the workspace guard. | Publish only after active task listener ownership and readiness checks. A completed task's expired link must explain how to restart or use a saved service. |
| Operator-managed workspace service | Separate explicitly configured service, supervised independently. Operator owns restart/resource policy and quiescence before handoff. | Administrator-owned workspace preview map, verified private Serve configuration, listener process ownership and readiness. Available without an active Codex turn. External supervisors require an exact process identity pin; re-register it after restart. |
| Future Relay-managed persistent server | Requires a durable service registry, separate delegated service cgroup, process/start identity, workspace reservation, explicit start/stop and audited handoff coordination. | Not implemented by retaining arbitrary task children. Proposed contract below. |
| Docker service | Docker daemon/container lifecycle, potentially outside the Codex cgroup. Containers can survive task/controller termination. | Only an explicitly configured workspace publication can authorize reuse; never infer ownership merely from a port or task that ran `docker`. |

Read-only Docker inspection found eight running containers, all with restart
policies and no reported writable bind mounts. This does not prove named volumes
are quiescent or authorize any container stop. No Dubbazi/Supabase container,
network or volume was modified. Generic daemon-created writers remain outside
the task cgroup guarantee and must be handled by an explicit service registry
and the existing external-writer/handoff boundary.

A future managed persistent service must use a database service record with
workspace ID/device/inode, generation, boot/invocation/cgroup identity, fixed
command and working directory, environment references outside events, resource
limits and intended restart policy. Creation must transfer ownership while the
task retains its workspace guard; persist the service reservation before spawn,
verify the startup fence, then atomically hand over to a service guard. Initially
allow one service per workspace with bounded memory/PIDs/CPU and private
loopback ports. Default restart policy is explicit/manual, with bounded backoff
only while its reservation is valid. Startup reconciles identity and readiness;
unknown identity keeps the reservation. Stop proves the owned cgroup empty and
unpublishes the exact owned route before releasing it. Handoff must stop and
verify every managed writer and reconcile container-mounted writers before
publication. A separate service UI must expose state, restart/stop, resource use
and the reason a handoff is blocked. Never auto-adopt a daemon/container or
retain all task descendants. This is a follow-up architecture gate under
RLY-033, not a completed managed supervisor.

The candidate uses the Tailscale LocalAPI generation contract for conditional
Serve updates rather than a status check followed by an unconditional CLI
mutation. See [Tailscale ServeConfig ETag contract](https://github.com/tailscale/tailscale/blob/main/ipn/serve.go)
and [backend concurrency implementation](https://github.com/tailscale/tailscale/blob/main/ipn/ipnlocal/serve.go).
Installed Tailscale 1.104.6 returned a generation in a read-only LocalAPI request;
actual write/operator permissions remain a candidate-service acceptance gate.

## Browser reproduction

The unmodified original bundle was exercised in Chromium before final review.
At 390×430, bare localhost output contained no anchors or preview controls.
For the modal, submitting a delayed request, closing, then reopening left Create
link disabled; releasing the old response silently restored a stale ready link
in the reopened dialog. These reproduce functional source defects. Screenshots
were captured at `/tmp/relay-preview-before.png`, `/tmp/relay-modal-before.png`
and `/tmp/relay-preview-mobile-after.png`; packaged copies are included beside
the release evidence. Physical Android remains a separate acceptance gate.

## Changed files and decisions

- `pwa/lib/execution-scope.mjs`, `sessions.mjs`, `session-store.mjs`,
  `relay_lib/session_scope_exec.py`, `deploy/check-v14-prerequisites.mjs`:
  durable execution receipts and lifecycle evidence, conservative stop proof,
  identity-anchored kill, startup reconciliation and atomic terminal transition.
- `pwa/lib/http-errors.mjs`, `pwa/server.mjs`: total defensive error handling,
  sanitized metadata, authenticated saved-preview endpoint and client disconnect
  cancellation. No automatic prompt replay.
- `pwa/lib/previews.mjs`, `tailscale-config.mjs`: verified idempotent cleanup,
  exact owned publications, conditional updates preserving unrelated routes,
  bounded readiness and backend saved-service listener authorization.
- `pwa/public/app.js`, `local-preview.js`, `index.html`, `styles.css`: detected
  URL controls, path/query/fragment preservation, idle modal explanations,
  cancellation/retry and stale-response rejection, accessible reachable anchor,
  constrained mobile layout and cache-busted module/style URLs. The service
  worker never caches assets and static assets already revalidate with no-cache.
- Regression fixtures/suites under `pwa/test/`, Python wrapper/release tests,
  `deploy/reliability-state.py`, both open-problem indexes and deployment docs.

## Evidence and remaining acceptance

Implementation and independent review results:

| Check | Result and boundary |
| --- | --- |
| Full Node suite, Node 22.18.0 | 240 passed, zero failures, one opt-in test skipped in the normal run. |
| Python 3.12.3 suite | 194 tests completed successfully: 192 passed, two opt-in tests skipped. All five new wrapper/release tests also passed separately. |
| Browser behavior | `preview-browser.mjs` and `session-browser.mjs` passed. 390×430 mobile-sized and 1280×800 Chromium; URL navigation/path handling, modal lifecycle/retry/races, saved preview reload, real browser-to-HTTP cancellation and healthy controller after cancellation. Zero unexpected browser errors. |
| Real kernel cgroup containment | Opt-in test passed in a separate disposable candidate cgroup nested under the implementation task. Detached server survives parent death; owned `cgroup.kill` removes it, ownership/readiness fail afterward. Candidate prerequisite creation/cleanup passed. This is actual kernel evidence, not a systemd service restart test. |
| Isolated default controller | Separate state/registry/preferences/workspace, loopback-only listener verified with ss, anonymous health 401, owner health 200, only disposable workspace visible, zero initial sessions, served app.js matched candidate bytes. Candidate stopped and its scope removed afterward. |
| Release checks | CLI package smoke test, JS/Python syntax, four administrative Bash blocks, WAL backup integrity, active-task drain refusal and `git diff --check` passed. |

Tests ran in child environments with inherited production `RELAY_*` variables
removed; the initial unsanitized test launch encountered unrelated access-key
configuration refusals and was rerun cleanly. No production authentication was
relaxed. Fixture scope tests do not establish systemd delegated-service behavior.
Desktop Chromium does not establish Android keyboard, installed-PWA or Tailnet
behavior. Exact artifact SHA/checksum, packaged-build recheck and complete logs
are retained in `/home/relay/.relay-v0/reliability-candidate/CANDIDATE-RESULTS.md`.

A review pass found and corrected additional safety/integration defects before
packaging: malformed boot evidence claiming a reboot, fresh prerequisite scope
verification lacking a startup fence, a kill-directory replacement race,
client cancellation continuing backend readiness, saved port reuse by a different
workspace process, and deployment drain checks lacking a reservation fence.
Regression coverage retains the original guards for each rejected case.

The checkout is newer than the production release and includes existing managed
first-push/onboarding changes. A whole matched release must pass acceptance;
this is not a surgical patch to the old artifact.

## Physical Android acceptance

Run against the candidate release through the normal private Tailnet route,
using a disposable workspace and representative data. Record build, Chrome and
Android versions, device, workspace, session IDs and timestamps.

- Refresh/reopen the installed PWA; verify the new service worker/assets and
  controller belong to the same release. Check browser Chrome and installed PWA.
- Open Preview while idle, close by button/back gesture, reopen, rotate the
  phone, focus the port input and keep the virtual keyboard visible. All
  controls/errors must remain reachable on a small screen.
- Start a disposable task server bound to 127.0.0.1. Test bare, Markdown, inline
  code and streamed URLs for localhost, 127.0.0.1 and IPv6 loopback. Include
  `/dashboard?tab=one#section`. The Open Preview anchor must reach that path on
  the private HTTPS Tailnet URL.
- Exercise slow startup, invalid/occupied port, permission denial and transient
  Serve error. Observe meaningful checking/creating/ready/error states, explicit
  Retry and cancellation. Close/reopen and switch workspace while waiting;
  stale responses must never enable another workspace's link.
- Complete/stop the task while its preview is opening. Temporary preview expires;
  no server or route should survive verified finalization. Confirm preserved
  edits/history and that a new task or handoff can acquire the guard.
- Configure an independently managed, authorized saved workspace preview.
  Open it without a running task, reload, and reopen the saved conversation.
  Confirm readiness is checked and an unavailable service gets an actionable
  error; unrelated/private internal ports must be denied.
- Background/close the PWA and reconnect/offline/online during a task and preview
  request. There must be no repeated prompt or duplicate publication.
- On the isolated delegated candidate only, kill the candidate controller with a
  disposable task, restart, and exercise Recheck/Terminate including an absent
  cgroup and stale route. Check audit proof, guard release, edits and history.
- Finish paired plain/Git SSH handoffs with the matching helper. Verify unrelated
  containers and Serve publications remain unchanged and controller restart
  count stays stable during malformed request/subprocess failures.

Deployment and rollback commands are in
[the administrative runbook](RELAY_PWA_RELIABILITY_DEPLOYMENT.md).

### Codex protocol overflow candidate (Premature)

Production revision `640eeab02a8d881969867712f96ee1c309a87bde` checked a
2 MiB aggregate string before splitting stdout by newline; a large message or
several messages in one read could fail. To reproduce, emit a JSON-RPC message
larger than 2 MiB, or emit multiple smaller messages in a combined chunk over
2 MiB. The candidate scans bytes once, retains fixed-size slabs, decodes UTF-8
strictly at the newline and bounds each message independently. The default is
16 MiB excluding the newline; `RELAY_CODEX_PROTOCOL_LIMIT_BYTES` accepts decimal
bytes from 1024 through 67108864. Exceeding the limit, malformed UTF-8/JSON or
truncated output rejects pending calls and enters normal verified process-scope
cleanup. Diagnostics contain sizes, known request names and phase, not message
contents. The observed oversized size may be a lower bound when rejected before
the newline arrives.

The installed Codex 0.162.1 generated bindings support `thread/turns/list`
(cursor, limit, sortDirection, itemsView) and `thread/items/list` (threadId,
optional turnId, cursor, limit, sortDirection). Relay still uses `thread/read`
with `includeTurns: true`; a large history or individual item may exceed the
limit. Pagination is tracked separately in [#56](https://github.com/apooravmalik/Relay/issues/56).
No saved conversation is deleted on failure. Parser, real-process fixture, full
regression and physical-device results must be recorded against the release;
fixture scopes do not establish the real delegated cgroup behavior. Release
requires the independent administrative SSH runbook to back up and retire the
production `96-protocol-buffer.conf` overlay; rollback restores it with the old
release. The existing overlay must not be altered during implementation.

On this VM, `node --expose-gc pwa/test/protocol-benchmark.mjs <MiB>`
measured 2/8/16 MiB messages at 11.8/78.2/112.1 ms, respectively. Peak
process RSS was 51.5/70.5/95.7 MB from an approximately 45.0 MB baseline;
buffered external allocation increased 2/8/16 MiB. These are single-run local
measurements, including Node and JSON decoding, not a production memory ceiling.

Physical Android acceptance for #55 (after independent administrative deployment):

1. Open the installed PWA on the phone and verify workspace list and a previously
   saved conversation load; note that a history over the configured limit can
   still fail until #56 is implemented.
2. In a disposable workspace, run a task with a representative large tool
   output, switch apps or reload, then reopen its saved conversation and confirm
   the answer and workspace edit are intact.
3. Stop a separate writing task and verify the terminal status, preserved edit,
   and successful subsequent independent task. If recovery is uncertain, keep
   the guard and follow the recovery runbook; do not delete state.
4. Check sanitized service diagnostics and stable restart count from the
   independent administrator session. Record device/browser, release SHA,
   observed results and any failure without copying private conversation text.

Candidate verification on 17 December 2026: the clean-environment Node suite
passed 249 tests with one opt-in skip; subsequent focused Codex tests passed
with added diagnostic-redaction and truncated-stream cases. The clean Python
suite passed 194 tests with two opt-in skips. Three Chromium fixture flows
passed on mobile and desktop using dependencies extracted into a disposable
`/tmp` directory. The release gate's three targeted tests passed. The initial
Node failures were reproduced only with the inherited
`RELAY_ALLOWED_TAILSCALE_LOGIN`; targeted access-key tests passed without it.
An inherited `RELAY_CONTROLLER_STATE_DIR` also contaminated transfer fixtures:
a disposable managed-store marker reproduced a fail-closed `source_busy`, while
isolated targeted transfer and guard tests passed. No production controller
state was used for the clean suites. These results do not prove deployed cgroup
behavior, actual saved Codex rollout integrity, or physical Android acceptance.
