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

## UI inventory: before the New Year beta sprint (M3 baseline)

Captured from the code at commit `d917532` and screenshots in
`.relay-sprint-artifacts/run-20261223/M3/before/` (360, 390, 430 px and desktop).

| Area | What existed |
| --- | --- |
| Entry | `/` single page app (`index.html`, `app.js` ES module, no build). Test-mode `/login` page for the access-key cookie. |
| Screens | Home (workspace list + Codex sign-in card), Workspace (tabs Chats / Changes / Files), Chat (inside the Chats tab). No settings screen, no navigation outside the top tab strip. |
| Dialogs | Folder picker and folder creator, file/diff viewer, private preview, composer menu, model and effort settings. |
| Flows | Add workspace, open workspace, new chat, send, live SSE follow, Stop, recovery (recheck / terminate), hide conversation, file upload, dictation, preview publish, Codex device-code sign-in. |
| State shown | A single `VM online` chip per workspace, a free-text chat status, a green "private" dot. No connectivity banner, no last-sync time, no running-task indicator on Home, no provider notion, no timestamps. |
| Guarantees kept | `style-src 'self'` and `script-src 'self'` (no inline code), API responses `no-store`, one managed writer (composer disabled while a session runs), prompt never replayed on reload (idempotency key and server discovery), history and previews gated by the controller, cookie `__Host-` session in test mode. |
| Service worker | `skipWaiting` + `clients.claim` only; no caching, no update UX. Manifest had no icons (not installable). |
| Gaps found | Page widened by long workspace names, text-only status colours, 28 px composer controls, no focus-visible on most controls, tabs consumed the top of the screen, no desktop layout beyond a 760 px column. |

## Visual variants considered

**Variant A, "Ink" (chosen).** Neutral graphite surfaces (`#0b0e12`, `#12171d`, `#1a212b`), one mint signal colour
(`#62e6b0`) for the primary action and healthy state, amber for attention, coral for failure, blue for
in-progress. System sans for prose, a monospace face for machine text (paths, branches, status lines,
timestamps, code). Flat bordered cards with hairlines, chips that always carry a glyph and a word, bottom
navigation on phones that becomes a left rail from 960 px.

**Variant B, "Slate console".** Blue-slate dark theme (close to the old navy), large rounded cards with
heavier shadows, an all-sans type system and a teal accent, top tab strip kept.

**Why A.** It matches the product (a private developer tool next to a terminal), keeps contrast headroom for
status colours (all AA on both surfaces), and makes machine text visibly different from conversation. B kept
the old navy and the top tabs, which cost 100+ px of every phone screen and had the same "SaaS dashboard"
feel the sprint wanted to avoid. A's bottom navigation returns that height to the conversation and puts the
four workspace views under the thumb. A is also cheaper to keep accessible: colour never carries meaning alone.

## UI inventory: after (M3)

Screenshots: `.relay-sprint-artifacts/run-20261223/M3/after/`.

| Screen | Route / trigger | Contents |
| --- | --- | --- |
| Workspaces (home) | `/` | Sync line with last sync time, refresh, primary Add workspace, return-to-task card when any workspace has a running or uncertain task, setup checklist (connection, agent, workspace; none compulsory), Codex sign-in card, workspace cards ordered by recent use with per-card running chip, first-run welcome, empty and error states with retry, stale list kept visible when offline. |
| Settings | bottom nav or connection pill, `#settings` | Cards for connectivity, agent execution (per provider), access, transfer, recovery and share-safe diagnostics with a copy button. |
| Workspace > Chats | bottom tab | Conversation list (provider shown when more than one agent is installed), running or recovery rows first, active-task banner with one-tap Return to task. |
| Workspace > Chat | from a conversation | Heading with status chip and last-event time, access disclosure, recovery block, thread with grouped tool activity and timestamps, jump-to-latest, changed-files link, agent chip (agent, model, effort), Stop, persistent composer (Ctrl/Cmd+Enter sends). |
| Workspace > Changes / Files | bottom tabs | Unchanged data, restyled; protected files stay disabled; viewer dialog scrolls long lines inside itself. |
| Workspace > Status | bottom tab | Agent run, Git and changes, transfer (last handoff, writer lock), private preview, data freshness with refresh. |
| Dialogs | as before | Folder picker, preview, add menu, "Next turn" (agent, model, effort). |

### Provider UI rules (contract: `docs/sprint/PROVIDER_API.md`)

- `GET /api/providers` 404 means a Codex-only controller: no selector, no `provider` field in requests.
- A provider is selectable only when installed, compatible and not signed out or without a plan. Unavailable
  providers stay visible and disabled with the reason; nothing is ever shown as available that is not.
- Model and effort lists come from `capabilities.models`. Non-Codex efforts get an explicit "Default".
- An existing conversation keeps its provider (the selector is disabled); new chats choose one.
- Claude sign-in is `terminal_instructions`: the UI shows the command and the instructions and offers a copy
  button, never a fake connect flow. Codex keeps the device-code card.
- `approvals: blocked` is stated in the disclosure under the chat heading using the controller's own text, and
  blocked actions appear as "blocked" rows in the tool group. No approve button exists because no provider
  supports interactive approvals yet.
- Stop is hidden for a provider that reports `interrupt: false`.

### Accessibility and layout rules applied

- Contrast (measured): body text 12:1 or better, muted text 5.9:1 or better and status colours 6.9:1 or better on every surface; control borders (inputs, chips, dialogs) are at least 3.1:1 against their surface.
- Status is chip text plus a glyph (`✓ ! ✕ ○`); the glyph is decorative, the word carries the meaning.
- Every control is at least 44 x 44 px (audited per screen by the browser suite); composer controls are 46 px.
- Focus: a 2 px mint outline on every control; the composer shows a mint ring on its container.
- Safe areas: top and bottom `env(safe-area-inset-*)` on the shell and navigation. Keyboard: the shell follows
  `visualViewport`; when a text field is focused and the keyboard is open the navigation, workspace bar and
  banner collapse so the thread and composer keep the space.
- Reduced motion removes the working-dots animation.
- Desktop (960 px and up): navigation becomes a left rail and content keeps an 880 px measure.

### Service worker and manifest

- The worker caches only the static shell (HTML, JS, CSS, icon). It never touches `/api/*`, login, redirects,
  non-GET requests, responses with `no-store` or `Set-Cookie`, or authorised requests.
- Network first, cache only when the network fails, so a deployment is always picked up when online.
- An updated worker waits; the UI shows "Reload to update" and applies it only on request.
- The manifest has an id, scope, standalone display, portrait orientation and 192, 512 and maskable icons.

### Known limits

- The controller serves `.png` and `.svg` without a content type (`pwa/server.mjs` `contentTypes`). The PNG icons
  still load, but adding `image/png` and `image/svg+xml` there is recommended.
- No logs endpoint exists, so the UI shows no logs. Transfer health is the last-known workspace metadata, not a
  live transfer probe.
- Browser emulation cannot open a software keyboard, change safe areas or cover iOS PWA behaviour; those need the
  physical-device checks above.
