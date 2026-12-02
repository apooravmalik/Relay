# PWA design

**Scope:** interaction and visual design for Relay's phone PWA. This describes
the implemented information architecture and the behavior the interface should
communicate; it is not a claim of physical-device acceptance.

## Design principles

1. **Make the current work obvious.** Keep workspace, conversation, and active
   task context visible. Separate the user's message, Codex output, and lifecycle
   status.
2. **Show authoritative state.** Distinguish loading, offline, streaming,
   completed, failed, interrupted, and uncertain. Cached history must not look
   like a live connection.
3. **Keep writing safe.** A workspace has one managed writer. Disable or explain
   conflicting actions while a session or transfer is active. Browser closure
   detaches a viewer; explicit Stop requests cancellation.
4. **Make recovery actionable.** Preserve partial output and drafts. Recovery
   actions should explain what evidence Relay has and why a workspace remains
   locked.
5. **Optimize for a narrow phone viewport.** Use a stable conversation region,
   anchored composer, reachable controls, and readable code and diffs.

## Main user journeys

### Open and continue a conversation

```text
Workspace list → workspace detail → saved conversations → chat → compose/send
                         │                              │
                         ├─ files and changes           ├─ replay/reconnect
                         └─ previews                    └─ Stop/recovery
```

The workspace list lets the owner open or create a directory under configured
roots. Workspace detail shows conversations and change/file navigation. Chat
shows retained session output and streams new events. A session is discovered
from server state after a page reopen; the client does not replay the prompt.

### Review a change

From workspace changes, select a changed path to inspect its text or diff. Files
outside the allowed workspace, paths excluded by `.relayignore`, oversized or
unsupported content, and unsafe path traversal must not be exposed. The
interface should show that a text diff is not a complete review of ignored
runtime data or binary state.

### Handle an interrupted or uncertain run

Keep session identity and partial committed events visible. For `UNCERTAIN`,
show the execution recovery state, keep new writes/handoffs blocked, and offer
only supported recheck or owned-task termination actions. Do not turn a closed
browser tab or missing heartbeat into proof that work stopped.

## Screen structure

- **Workspace selection:** workspace names and available roots; explicit create
  and open actions.
- **Workspace:** current workspace identity, conversations, files/changes, and
  task/preview status.
- **Conversation:** compact header and status, scrollable messages, recovery
  controls when needed, and a persistent composer with send/stop affordances.
- **File review:** path and content/diff view with clear loading and error states.
- **Preview:** private route to an already-running loopback service, with
  readiness and cleanup owned by the backend session.

## Interaction states

| State | What the user should see | Allowed behavior |
| --- | --- | --- |
| Loading | Clear progress and selected workspace/chat | Navigate back; no duplicate send |
| Online/idle | Ready composer and current session history | Start one managed task |
| Sending | User message appears with a sending indicator; accepted only after server response | Preserve draft and idempotency key on retry |
| Running | Streaming output and explicit active status | Browse/read; Stop explicitly |
| Offline/disconnected | Connection state and retained conversation | Reconnect/replay; never resubmit automatically |
| Completed/failed/interrupted | Terminal status plus available output | Start a new task after guard release |
| Uncertain/recovery | Why state is uncertain and recovery controls | No new task or supported handoff |
| Handoff active | Transfer/recovery status where surfaced | Avoid concurrent writing |

## Responsive and accessible behavior

Use CSS grid/flex layouts with dedicated rows for header/status, messages,
recovery controls, and composer so long output cannot cover recovery buttons.
Respect safe areas and virtual keyboard resizing. Keep tap targets usable,
provide labels for icon buttons and status changes, preserve keyboard focus,
allow code blocks to scroll horizontally, and maintain readable contrast.
Avoid automatic scroll jumps when the user is reading older output; provide a
clear return-to-latest affordance.

Speech input is optional browser functionality. It must not be required to send
a prompt. Small file uploads are limited by the server to 10 MiB and are saved
inside the selected workspace; do not imply general image attachment support.

## Visual language

The existing PWA is a lightweight mobile web interface built from plain HTML,
CSS, and JavaScript. Keep the layout calm and utilitarian: clear typographic
hierarchy, restrained status color, generous message spacing, and a distinct
composer surface. Prefer status text and icons together so color is not the only
signal. Avoid controls that look actionable when the backend has no matching
operation.

## Design validation

Use the phone-sized rendered fixtures for repeatable layout/recovery checks, then
validate the actual URL on physical iOS/Android devices. Required manual checks
include portrait/landscape, app switching, screen lock, airplane mode, virtual
keyboard, long output, large diffs, accessibility labels, two open subscribers,
and recovery actions. Fixture passes do not count as physical-phone acceptance.

The earlier visual research is in [`SHED_DESIGN_ANALYSIS.md`](reference/SHED_DESIGN_ANALYSIS.md);
the detailed PWA checklist is [`PWA_NEXT_STEPS.md`](reference/PWA_NEXT_STEPS.md).
