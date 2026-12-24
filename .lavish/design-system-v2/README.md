# Relay Design System v2: design screens

Static HTML designs for the chat-first redesign. They run no product code and never contact a workspace or provider.

## Open

Open `index.html` in a browser, straight from disk. There is no build step, server or network dependency.

## Files

| File | Purpose |
|---|---|
| `index.html` | Gallery of every screen, with links to alternate states |
| `showcase.html` | Shared components in all their states |
| `01` to `06` | The six approved concepts |
| `07` to `18` | Further surfaces defined by the spec, with no approved mockup |
| `tokens.css` | Colour, type, spacing, radius, size and motion tokens |
| `components.css` | All shared component styles. Screens have no stylesheet of their own |
| `icons.js` | The brand and icon registry: `<r-icon name="search">`, `<r-brand name="codex">` |
| `parts.js` | Markup used by more than one screen, plus the sample data |
| `app.js` | Local interactions: sheets, search, composer, docks, diffs |
| `gallery.css` | Layout for the index and showcase only |

`<div data-part="composer" …>` in a screen is replaced by the matching function in `parts.js`. Screens 04, 08, 09 and 10 are the main chat with a sheet already open, so closing it leaves you in a working chat.

Some screens take a state in the URL: `06-question.html#unanswered`, `11-new-chat.html#not-installed`, `13-settings.html#signed-out`, `18-recovery.html#offline`. The index links to all of them.

## Illustrative

Every workspace, chat, count, time, command and diff is invented. Buttons that would reach a provider or workspace only change the page.

## Design only, capability-gated

These depend on provider support that Relay has not verified. Don't enable them on the strength of these designs.

- Structured questions (06) and permission requests (07)
- Messaging or stopping an individual agent (04, 05)
- Provider usage values (14). The screen shows "Unavailable" rather than an estimate

## Assets

| Asset | Source | Licence |
|---|---|---|
| Functional icons | Path data copied unchanged from `lucide-react` 0.468.0 | ISC, full text in `icons.js` |
| Claude mark | Path copied unchanged from `simple-icons` 16.36.0 | CC0 file. The mark is a trademark of Anthropic |
| OpenAI mark, used for Codex | Path copied unchanged from a local SVG of the blossom. The file carries no source note, so compare it with OpenAI's brand kit | Trademark of OpenAI |
| Relay mark | Drawn for this design system | Project artwork |

Confirm permission to use both provider marks before production.
