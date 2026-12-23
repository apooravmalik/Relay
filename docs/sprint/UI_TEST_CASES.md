# UI test cases (Design System v2, hand test)

Hand test of the Relay PWA in desktop Chrome against a **local mock server**. No VM, no real accounts, no Codex or Claude runs, no network beyond `127.0.0.1`. All data is invented. A PASS here is not live-guest or physical-phone acceptance.

## Setup

From the repository root:

```
node pwa/test/ui/manual-server.mjs
```

| Instance | URL | What it has |
| --- | --- | --- |
| main | http://127.0.0.1:4173 | 12 workspaces (11 ready), saved chats, Codex signed in, Claude Code ready (stub) |
| login | http://127.0.0.1:4174 | Access-key sign-in. Key: `m3-fixture-access-key-not-a-secret` (fixture value, not a secret) |
| empty | http://127.0.0.1:4175 | No workspaces |
| error | http://127.0.0.1:4176 | Workspace list fails until turned off on the control page |
| signed out | http://127.0.0.1:4177 | Codex signed out, Claude Code not installed |
| control | http://127.0.0.1:4178 | Test tool page, not part of Relay |

With `--port N` the six ports are N to N+5.

**Trigger words** (put the word anywhere in the message you send):

| Word | Effect |
| --- | --- |
| (none) | Short reply with a code block, completes |
| `hold` | Keeps running until Stop, or "Finish running tasks" on the control page |
| `stream` | About 60 seconds of slowly arriving text |
| `long` | Long reply with headings, code and a table |
| `preview` | Reply mentions `localhost:5173`, stays running, publishes a placeholder preview link (it does not load) |
| `tools` | Claude Code only: 24 actions, one failed |
| `retry`, `notice` | Claude Code only: provider retry or notice message |
| `blocked` | Claude Code: blocked action. Codex: request declined |
| `fail` | Run ends Failed |
| `uncertain` | Run ends "needs recovery" |

**Control page actions:** Finish running tasks; Fail running tasks; End running tasks as uncertain (simulate recovery); Make Terminate fail; Make Terminate work; Error instance: recover; Error instance: fail; Main: fail; Main: recover; Complete sign-in; Sign out. Reload the control page to see current state.

**Rules**

- Only **one** task can be running or needing recovery per workspace, and **two** per instance. End each case's task (Stop, Finish or Terminate) before the next one. If a send answers "Workspace or controller is busy", a task from an earlier case is still open: find it through "Return to task" or "Review" on Home and end it.
- **Reset:** press Ctrl+C in the terminal and start the server again. That restores the seed data. To also clear "Recent" and drafts, close the Relay tabs, or use DevTools > Application > Clear site data for that URL.
- Earlier cases add chats to "demo portfolio", so find a chat named in a precondition with the chat search. UI-CHATS-01 and 02 describe the fresh seed list.
- UI-COMP-05 to 07 use the system file picker. If the tool driving Chrome cannot choose a file, a person picks it, or record BLOCKED.
- Run cases in the order listed. Cases that change the seed data or stop the server are last (UI-END).
- **"Go to Home"** in a step means: open the instance URL; if you are not on "Workspaces", use the back arrow (phone) or "All workspaces" (desktop) until you are. Relay reopens the last place you were after a reload.
- **"Open a workspace"** means click its row. **"New chat"** is the + button next to "Chats".
- **"Overflow menu"** is the three-dot button at the top right ("More chat actions" in a chat, "More workspace actions" elsewhere).

## Viewports

- **Phone** = 390 x 844. **Desktop** = 1280 x 800. Each case names one.
- Resizing the Chrome window usually stops at about 500 px wide, so it cannot show true phone width. Use one of:
  1. DevTools (F12), then the device toolbar (Ctrl+Shift+M), "Responsive", 390 x 844.
  2. If DevTools cannot be used: keep the window narrow and zoom in (Ctrl and +) until the page is about 390 CSS px wide (a 500 px window at 125% is 400 px). Check with `window.innerWidth`.
- Below 1024 px wide Relay shows the phone layout (no left rail). At 1024 px and up it shows the desktop rail.
- UI-NET-01 to UI-NET-03 need DevTools > Network > "Offline". If the tool driving Chrome cannot open DevTools, a person must toggle it, or record the case as blocked.

## Cases

Result values: Not run, PASS, FAIL, BLOCKED.

### Sign-in (login instance)

| ID | Viewport | URL | Preconditions | Steps | Expected | Result |
| --- | --- | --- | --- | --- | --- | --- |
| UI-LOGIN-01 | Phone | :4174 | Signed out | 1. Open the URL. | The address ends in `/login`. "Test sign-in", an "Access key" field and a "Sign in" button are shown. No workspace names are visible. | Not run |
| UI-LOGIN-02 | Phone | :4174/login | Signed out | 1. Type `wrong-key` in "Access key". 2. Click "Sign in". | "That access key was not accepted." appears. The field is emptied and you stay on the sign-in page. | Not run |
| UI-LOGIN-03 | Phone | :4174/login | Signed out | 1. Type the fixture key. 2. Click "Sign in". | "Workspaces" opens with the workspace list. | Not run |
| UI-LOGIN-04 | Phone | :4174 | Signed in (UI-LOGIN-03) | 1. Click the gear ("Settings"). 2. Under "Access", click "Sign out". 3. Open the instance URL again. | Step 2 returns to the sign-in page. Step 3 also shows the sign-in page. | Not run |

### Home (main instance unless stated)

| ID | Viewport | URL | Preconditions | Steps | Expected | Result |
| --- | --- | --- | --- | --- | --- | --- |
| UI-HOME-01 | Phone | :4173 | Fresh server, site data clear | 1. Go to Home. 2. Click the "Recent" filter. 3. Click "Active". 4. Click "All". | "Recent" shows "Workspaces you open on this device appear here." "Active" shows "No task is running." "All" shows 12 workspaces again. | Not run |
| UI-HOME-02 | Phone | :4173 | None | 1. Go to Home. 2. Scroll through the list. | 12 rows. Examples: "demo portfolio", branch main, "3 changes"; "scratch notes", "No Git repository"; "toy cli", "detached HEAD". | Not run |
| UI-HOME-03 | Phone | :4173 | None | 1. Go to Home. 2. Find "moved project". 3. Click it. | The row says "Workspace unavailable", has no arrow, and clicking does nothing. | Not run |
| UI-HOME-04 | Phone | :4173 | None | 1. Go to Home. 2. Read the strip under the title. | It shows a shield, the Codex and Claude marks each with a dot, and "11 ready". | Not run |
| UI-HOME-05 | Phone | :4173 | None | 1. Go to Home. 2. Click the strip. | "Connection details" opens with "Private connection" Online, "Codex" Ready, "Claude Code" Ready, "Workspaces" 11 ready, a "Codex sign-in" card saying "Signed in", and "Synced" with a time. | Not run |
| UI-HOME-06 | Phone | :4173 | None | 1. Go to Home. 2. Click "Online" at the top. 3. Click "Check again". 4. Click the X. | "Connection details" opens, the "Synced" line stays current, and X closes it. | Not run |
| UI-HOME-07 | Phone | :4173 | None | 1. Go to Home. 2. Click the magnifier. 3. Type `WEATHER`. | Only "weather api" is listed (search ignores case). | Not run |
| UI-HOME-08 | Phone | :4173 | None | 1. Go to Home. 2. Click the magnifier. 3. Type `zzz`. 4. Click the X beside the search field. | Step 3 shows "No workspace matches “zzz”." Step 4 closes search and all 12 rows return. | Not run |
| UI-HOME-09 | Phone | :4173 | None | 1. Go to Home. 2. Click the magnifier. 3. Type `axis-labels`. | Only "chart playground" is listed (search includes branch names). | Not run |
| UI-HOME-10 | Phone | :4173 | None | 1. Go to Home. 2. Open "weather api". 3. Click the back arrow. 4. Click "Recent". | "weather api" is in the Recent list with an age such as "now". In "All" it is now first. | Not run |
| UI-HOME-11 | Phone | :4175 | None | 1. Open the URL. | "Welcome to Relay", "No workspaces are registered on this VM yet." and a "Choose a folder" button. The strip says "0 ready". | Not run |
| UI-HOME-12 | Phone | :4176 | Error instance failing (default) | 1. Open the URL. 2. Read the strip. 3. Click the strip. | The list area says "Relay controller is unavailable." with "Try again". The strip says "Unknown", never "0 ready". In "Connection details", "Workspaces" says "Unknown". | Not run |
| UI-HOME-13 | Phone | :4176 | UI-HOME-12 state | 1. On the control page click "Error instance: recover". 2. Return to the error tab and click "Try again". 3. Afterwards click "Error instance: fail" on the control page. | Step 2 shows the 12 workspaces, "moved project" unavailable, and the strip says "11 ready". | Not run |

### Chats (main, "demo portfolio")

| ID | Viewport | URL | Preconditions | Steps | Expected | Result |
| --- | --- | --- | --- | --- | --- | --- |
| UI-CHATS-01 | Phone | :4173 | No task running | 1. Go to Home. 2. Open "demo portfolio". | "Chats" with a list of saved chats: Claude Code chats first (with times), Codex chats below. The header shows "demo portfolio", "main" and a badge 3 on the Git button. | Not run |
| UI-CHATS-02 | Phone | :4173 | In "demo portfolio" chats | 1. Look at the icon and second line of the top row. 2. Scroll to the bottom and look at the last row. | Top row: Claude mark, "Claude Code". Bottom row: Codex mark, "Codex". | Not run |
| UI-CHATS-03 | Phone | :4173 | In chats | 1. Click the magnifier beside "Chats". 2. Type `footer`. | Two rows: "Fix the footer spacing on phones (Claude Code)" and "Fix the footer spacing on phones". | Not run |
| UI-CHATS-04 | Phone | :4173 | In chats | 1. Click the magnifier. 2. Type `qqqq`. 3. Press Escape. | Step 2 shows "No chat matches “qqqq”." Escape closes search and the full list returns. | Not run |
| UI-CHATS-05 | Phone | :4173 | In chats, nothing running | 1. Click "Running". 2. Click "Saved". 3. Click "All". | "Running" shows "Nothing is running in this workspace." "Saved" and "All" show the saved chats. | Not run |
| UI-CHATS-06 | Phone | :4173 | None | 1. Go to Home. 2. Open "blank starter". | "No Relay conversations yet" and "Start one when you are ready. Your work stays on the VM." | Not run |

### New chat

| ID | Viewport | URL | Preconditions | Steps | Expected | Result |
| --- | --- | --- | --- | --- | --- | --- |
| UI-NEW-01 | Phone | :4173 | In "demo portfolio" chats | 1. Click New chat. | "Provider" offers "Codex" and "Claude Code", both "Ready", with "A chat keeps its provider once it starts." Model and Effort choices are shown. | Not run |
| UI-NEW-02 | Phone | :4173 | New chat open | 1. Select "Codex". 2. Read the note above the message box. 3. Select "Claude Code" and read it again. | Codex: "Codex has full access as the VM user and can read files such as .env." Claude Code: "Claude Code runs on the VM as your user ... anything that needs approval is denied and shown as blocked." | Not run |
| UI-NEW-03 | Phone | :4173 | New chat open | 1. Select "Codex". 2. Under "Model" select "Mock Codex". 3. Under "Effort" select "High". | The radios show the choices. The message box label reads "Message Codex…". | Not run |
| UI-NEW-04 | Phone | :4173 | New chat open | 1. Select "Codex". 2. Select the model "Mock Codex mini with a rather long model name". | Effort offers only "Low". The long name wraps; nothing scrolls sideways. | Not run |
| UI-NEW-05 | Phone | :4173 | New chat open | 1. Select "Codex", "Mock Codex", "High". 2. Send `hello`. 3. Read the bar under the message box. 4. Click it. | The bar reads "Mock Codex · High". The dialog "Model & effort" says "This chat stays with Codex." and offers no provider choice. | Not run |
| UI-NEW-06 | Phone | :4177 | Codex signed out, Claude missing | 1. Open "demo portfolio". 2. Click New chat. | "Codex" shows "Sign-in needed" with a "Sign in" row. "Claude Code" shows "Not installed" with a "Set up" row. Neither has a radio button. | Not run |
| UI-NEW-07 | Phone | :4177 | New chat open (UI-NEW-06) | 1. Click "Set up" under Claude Code. 2. Click "Check again". | "Set up Claude Code" says Relay does not install it for you and lists three steps. After step 2 a line "Checked at ...: not installed." appears. | Not run |
| UI-NEW-08 | Phone | :4177 | New chat open, Codex signed out | 1. Click "Sign in" under Codex. 2. Click "Connect Codex". | "Connection details" shows "Waiting for approval", a link, the code `MOCK-CODE`, "Copy code" and "Cancel sign-in". | Not run |
| UI-NEW-09 | Phone | :4177 | Sign-in pending (UI-NEW-08) | 1. On the control page click "Complete sign-in". 2. Wait up to 5 seconds on the Relay tab. 3. Close the dialog. 4. Afterwards click "Sign out" on the control page. | The card changes to "Signed in". "Codex" can now be selected on the new chat. | Not run |

### Running a task (main, "demo portfolio")

| ID | Viewport | URL | Preconditions | Steps | Expected | Result |
| --- | --- | --- | --- | --- | --- | --- |
| UI-RUN-01 | Phone | :4173 | Nothing running | 1. New chat, "Codex". 2. Send `say hi`. | Your message appears once. A reply with a code block follows, the header status reads "Completed", and a "Changes · 3 files" row appears. | Not run |
| UI-RUN-02 | Phone | :4173 | Nothing running | 1. New chat. 2. Send `hold`. | Status "Working on VM…", "Codex is working" (or "Claude Code is working"), and a square Stop button in place of Send. The message box is disabled. | Not run |
| UI-RUN-03 | Phone | :4173 | A `hold` task running (UI-RUN-02) | 1. Click Stop. | Status "Stopped". Send returns and the message box is usable. | Not run |
| UI-RUN-04 | Phone | :4173 | Nothing running | 1. New chat, send `hold`. 2. On the control page click "Finish running tasks". 3. Return to Relay. | Status "Completed". | Not run |
| UI-RUN-05 | Phone | :4173 | Nothing running | 1. New chat, "Codex", send `hold`. 2. On the control page click "Fail running tasks". | Status "Failed". The message box is usable again. | Not run |
| UI-RUN-06 | Phone | :4173 | Nothing running | 1. New chat, "Claude Code", send `fail`. | Status "Failed" and a system message saying the provider reported a problem. | Not run |
| UI-RUN-07 | Phone | :4173 | Nothing running | 1. New chat, send `hold reload test`. 2. When it says "Working on VM…", reload the page. 3. Click Stop. | After reload the same chat is shown, still working, with your message once. Stop works. | Not run |
| UI-RUN-08 | Phone | :4173 | Nothing running | 1. New chat, send `hold`. 2. Overflow menu, "Files". 3. Click "Return to task". 4. Click Stop. | On Files a banner reads "Task running · started ..." with "Return to task". It returns to the running chat and the banner is gone. | Not run |
| UI-RUN-09 | Phone | :4173 | Nothing running | 1. In "demo portfolio" send `hold` in a new chat. 2. Back arrow to Chats, back arrow to Workspaces. 3. Click "Return to task". 4. Click Stop. | Home shows a "Task running" card naming "demo portfolio", and the row says "1 running". Step 3 opens the running chat. | Not run |
| UI-RUN-10 | Phone | :4173 | Nothing running | 1. New chat, send `hold`. 2. Back arrow to Chats. 3. Click "Running". 4. Click the row, then Stop. | The running chat is listed first with a running dot; "Running" shows only that row. | Not run |
| UI-RUN-11 | Phone | :4173 | Nothing running | 1. New chat, "Claude Code", send `tools`. 2. Wait for "Completed". 3. Click the actions row. | One card reads "24 actions · 1 failed". Expanded: each action with a name and summary, one marked "failed", and "Relay records summaries, not command output." | Not run |
| UI-RUN-12 | Phone | :4173 | Nothing running | 1. New chat, "Claude Code", send `blocked`. | A card reads "1 action · 1 blocked". The blocked "Bash" entry with `rm -rf build` is visible without expanding. There are no Allow or Deny buttons. | Not run |
| UI-RUN-13 | Phone | :4173 | Nothing running | 1. New chat, "Codex", send `blocked`. | A card reads "1 action · 1 declined" and shows "Approval request declined" with "Relay declined this request automatically." No Allow or Deny buttons. | Not run |
| UI-RUN-14 | Phone | :4173 | Nothing running | 1. New chat, "Claude Code", send `retry`. | A system message "Provider is retrying · attempt 1 of 3." appears, then the run completes. | Not run |
| UI-RUN-15 | Phone | :4173 | Nothing running | 1. New chat, "Claude Code", send `notice`. | A system message "Some provider output was too large and was skipped." appears. | Not run |
| UI-RUN-16 | Phone | :4173 | Nothing running | 1. New chat, send `preview`. 2. Wait for the preview card. 3. Click Stop. | Step 2: a card "Preview ready · port 5173" with "Open on this phone" (do not open it; the address is a placeholder). After Stop the card's link reads "Task preview ended". | Not run |
| UI-RUN-17 | Phone | :4173 | Nothing running | 1. New chat, send `preview`. 2. Wait for the preview card. 3. Overflow menu, "Preview". 4. Read the dialog, close it, click Stop. | "Open VM preview" says the private link for port 5173 is ready and offers "Open preview" and "Stop preview". **Known issue: expected to FAIL today** (see below). | Not run |

### Latest button (main, "demo portfolio", "Long walkthrough with Claude Code")

To find the chat: open "demo portfolio", click the magnifier beside "Chats" and type `Long walkthrough with Claude` (chats from earlier cases are listed above it).

| ID | Viewport | URL | Preconditions | Steps | Expected | Result |
| --- | --- | --- | --- | --- | --- | --- |
| UI-LATEST-01 | Phone | :4173 | Long chat open, at the bottom | 1. Look above the message box. 2. Scroll up about one screen. | At the bottom there is no "Latest" button. After scrolling up it appears, centred, floating over the text. | Not run |
| UI-LATEST-02 | Phone | :4173 | Long chat open | 1. Scroll up slowly until "Latest" appears, watching one line of text. | The text does not jump or shift when the button appears, and the message box does not move. | Not run |
| UI-LATEST-03 | Phone | :4173 | "Latest" showing | 1. Compare the button with the message box. | The button sits fully above the message box and covers no part of it. | Not run |
| UI-LATEST-04 | Phone | :4173 | "Latest" showing | 1. Click "Latest". | The chat goes to the last message and the button disappears. | Not run |
| UI-LATEST-05 | Desktop | :4173 | Long chat open | 1. Scroll up. 2. Watch one line while "Latest" appears. 3. Click it. | Same as phone: no text shift, button above the message box and centred in the chat column (not over the rail), returns to bottom and hides. | Not run |
| UI-LATEST-06 | Phone | :4173 | Nothing running | 1. New chat, send `stream`. 2. After about 10 seconds scroll up. 3. Read for 5 seconds. 4. Click "Latest". 5. Click Stop. | While scrolled up, new text does not pull you down or shift what you are reading; "Latest" is shown. Step 4 returns to the growing end. | Not run |

### Message box (main, "demo portfolio")

| ID | Viewport | URL | Preconditions | Steps | Expected | Result |
| --- | --- | --- | --- | --- | --- | --- |
| UI-COMP-01 | Phone | :4173 | New chat open | 1. Type 7 lines (Enter between them). | The box grows to about four lines, then scrolls inside itself. Nothing is sent by Enter. | Not run |
| UI-COMP-02 | Phone | :4173 | New chat open | 1. Type `send by keyboard`. 2. Press Ctrl+Enter. | The message is sent. | Not run |
| UI-COMP-03 | Phone | :4173 | Saved chat "Add alt text to images (Claude Code)" open | 1. Type `half a thought`. 2. Overflow menu, "Files". 3. Back arrow. 4. Back arrow to Chats and open the same chat. | The text is still in the box after step 3 and step 4. | Not run |
| UI-COMP-04 | Phone | :4173 | Saved chat "Remove unused styles (Claude Code)" open | 1. Type `keep me`. 2. Reload. | The same chat opens with `keep me` still in the box. | Not run |
| UI-COMP-05 | Phone | :4173 | New chat open | 1. Click + beside the message box. 2. "Add photo or file". 3. Pick a small .txt file. | A chip with the file name appears above the message box. | Not run |
| UI-COMP-06 | Phone | :4173 | An attachment chip (UI-COMP-05) | 1. Click the X on the chip. | The chip is removed. | Not run |
| UI-COMP-07 | Phone | :4173 | New chat, a small .txt attached | 1. Type `read this`. 2. Send. | Your message shows the text and "Uploaded file:" with a path. The chip is gone. | Not run |
| UI-COMP-08 | Phone | :4173 | A finished chat with your own message (run UI-RUN-01) | 1. Click the pencil ("Edit & resend") on your message. 2. Change the text. 3. Send. | Step 1 copies the text into the box. Step 3 adds a new message; the original stays. | Not run |

### Menus, changes, files (main)

| ID | Viewport | URL | Preconditions | Steps | Expected | Result |
| --- | --- | --- | --- | --- | --- | --- |
| UI-FILES-01 | Phone | :4173 | In "demo portfolio" chats | 1. Click the overflow menu. | "Workspace menu" lists Chats, Preview, Changes (3 files), Files, Workspace status, Switch workspace or chat, Settings. No "This chat" group. | Not run |
| UI-FILES-02 | Phone | :4173 | A saved chat open | 1. Click the overflow menu. | "Chat menu" adds "This chat": Model & effort, Session details, Hide chat. | Not run |
| UI-FILES-03 | Phone | :4173 | In "demo portfolio" | 1. Click the Git button (badge 3). | "Changes" lists app.js (Modified), notes.md (Untracked) and .env (Modified · Protected). | Not run |
| UI-FILES-04 | Phone | :4173 | On "Changes" | 1. Click "app.js". 2. Click "File". 3. Click "Diff". 4. Click the back arrow. | Diff shows removed and added lines and the header shows "+3 −2". "File" shows line-numbered content. Long lines scroll inside the viewer only. | Not run |
| UI-FILES-05 | Phone | :4173 | On "Changes" | 1. Click ".env". | Nothing opens. It has a lock icon. | Not run |
| UI-FILES-06 | Phone | :4173 | In "demo portfolio" | 1. Overflow menu, "Files". 2. Click "src". 3. Click "components". 4. Click "src" again. | Folders expand in place, then "src" collapses. | Not run |
| UI-FILES-07 | Phone | :4173 | On "Files" | 1. Click "README.md". 2. Click the back arrow. | A read-only viewer titled README.md with "Read-only" and numbered lines; no Diff/File switch. Back returns to the tree. | Not run |
| UI-FILES-08 | Phone | :4173 | None | 1. Go to Home. 2. Open "scratch notes". 3. Overflow menu, "Changes". | "Git is not set up". | Not run |
| UI-FILES-09 | Phone | :4173 | A saved chat open | 1. Overflow menu, "Files". 2. Click the back arrow. | Back returns to the chat, not to the chat list. | Not run |

### Status, preview, switcher (main)

| ID | Viewport | URL | Preconditions | Steps | Expected | Result |
| --- | --- | --- | --- | --- | --- | --- |
| UI-WS-01 | Phone | :4173 | In "demo portfolio" chats | 1. Overflow menu, "Workspace status". 2. Click the refresh button. | Sections Workspace (Ready, Online, None open), Git and changes (Branch main, Changed files 3, Writer lock Free), Agent runs, Security. | Not run |
| UI-WS-02 | Phone | :4173 | Saved chat "Sort the product list by name (Claude Code)" open | 1. Overflow menu, "Session details". | "Session details" shows Chat, Provider "Claude Code" (Fixed for this chat), State "Completed", Started. | Not run |
| UI-WS-03 | Phone | :4173 | In "demo portfolio", nothing running | 1. Click the preview button in the header. | "Open VM preview" with port 3000, "Start a task with a running VM server to open a preview.", "Stop preview" disabled. | Not run |
| UI-WS-04 | Phone | :4173 | In "demo portfolio" | 1. Click the workspace name in the header. | "Switch chat" shows "demo portfolio" with its chats and the other ready workspaces. "moved project" is not listed. | Not run |
| UI-WS-05 | Phone | :4173 | Switcher open | 1. Type `puzzle` in the search box. 2. Click "puzzle game". | Only "puzzle game" is listed; clicking opens its chats. | Not run |
| UI-WS-06 | Phone | :4173 | Switcher open | 1. Type `nothing-like-this`. | "No matches." | Not run |
| UI-WS-07 | Phone | :4173 | In a chat | 1. Click the chat title. 2. Click another chat. | The switcher marks the current chat; choosing another opens it. | Not run |

### Settings

| ID | Viewport | URL | Preconditions | Steps | Expected | Result |
| --- | --- | --- | --- | --- | --- | --- |
| UI-SET-01 | Phone | :4173 | Nothing running | 1. Click the gear on Home. | "Settings" with Providers (Codex Ready, Claude Code Ready), Connection, Access, Handoffs, Running and recovery ("No running tasks"), Diagnostics. | Not run |
| UI-SET-02 | Phone | :4173 | On Settings | 1. Click "Capabilities" under Claude Code. | It expands to list Models, Effort, Resume, Stop, Approvals "Blocked, not asked". | Not run |
| UI-SET-03 | Phone | :4173 | On Settings | 1. Click "Copy diagnostics". | The button reads "Copied" (or "Select the text to copy" if Chrome refuses). The diagnostics text has counts only, no workspace names or paths. | Not run |
| UI-SET-04 | Phone | :4173 | None | 1. From a chat, overflow menu, "Settings". 2. Click the back arrow. | Back returns to the same chat. | Not run |
| UI-SET-05 | Phone | :4173 | On Settings | 1. Press the browser Back button. | Relay returns to the previous screen and does not leave the site. | Not run |

### Recovery (main, "demo portfolio")

Each case starts with nothing running or in recovery.

| ID | Viewport | URL | Preconditions | Steps | Expected | Result |
| --- | --- | --- | --- | --- | --- | --- |
| UI-REC-01 | Phone | :4173 | Nothing running | 1. New chat, send `uncertain`. 2. Read the screen. 3. Click "Terminate run", then "Terminate run" in the confirmation. | "This run may still be active" with "Recheck" and "Terminate run" in place of the message box; status "State uncertain, needs recovery". After step 3 status is "Stopped" and the message box returns. | Not run |
| UI-REC-02 | Phone | :4173 | Nothing running | 1. New chat, send `uncertain`. 2. Click "Recheck". 3. Terminate as in UI-REC-01. | After "Recheck" the panel stays, saying "Execution is not proven stopped. The workspace remains blocked." | Not run |
| UI-REC-03 | Phone | :4173 | Nothing running | 1. New chat, send `uncertain`. 2. Click "Terminate run", then "Cancel". 3. Terminate as in UI-REC-01. | "Cancel" closes the confirmation and changes nothing. | Not run |
| UI-REC-04 | Phone | :4173 | Nothing running | 1. New chat, send `uncertain`. 2. Go to Home (back arrows). 3. Click "Review". 4. Terminate. | Home shows "A task needs recovery" and the row "Needs recovery". "Review" opens the recovery panel. | Not run |
| UI-REC-05 | Phone | :4173 | Nothing running | 1. New chat, send `uncertain`. 2. On the control page click "Make Terminate fail". 3. In Relay terminate the run. 4. On the control page click "Make Terminate work". 5. Terminate again. | Step 3: the panel stays with a message that execution is not proven stopped. Step 5: status "Stopped". | Not run |

### Offline and controller errors (main)

| ID | Viewport | URL | Preconditions | Steps | Expected | Result |
| --- | --- | --- | --- | --- | --- | --- |
| UI-NET-01 | Phone | :4173 | On Home, list loaded. DevTools available | 1. DevTools Network: "Offline". 2. Wait up to 20 seconds. 3. Click the strip. | A banner "Offline. Showing data from ..." with "Retry"; the top says "Offline"; the workspaces stay listed; "Connection details" shows Offline and the strip keeps "11 ready". | Not run |
| UI-NET-02 | Phone | :4173 | Offline (UI-NET-01) | 1. DevTools Network: "No throttling". | The banner disappears and the top says "Online". | Not run |
| UI-NET-03 | Phone | :4173 | Nothing running | 1. New chat, send `hold`. 2. Go offline. 3. Go online. 4. Click Stop. | Offline: status "Offline — reconnect to see VM progress." Online: status returns to "Working on VM…" with no duplicate messages. | Not run |
| UI-NET-04 | Phone | :4173 | On Home | 1. On the control page click "Main: fail". 2. Wait up to 25 seconds on Home. 3. Click "Main: recover". 4. Click "Try again". | Step 2: "Relay controller is unavailable." and the strip says "Unknown" (not "0 ready"). Step 4: the list and "11 ready" return. | Not run |

### Long content and keyboard

| ID | Viewport | URL | Preconditions | Steps | Expected | Result |
| --- | --- | --- | --- | --- | --- | --- |
| UI-A11Y-01 | Phone | :4173 | None | 1. Go to Home. 2. Find the "an-extraordinarily-long-..." row. 3. Try to scroll sideways. 4. Open it. | Name and branch are cut with "…". The page does not scroll sideways on Home or in the workspace; header buttons stay on screen. | Not run |
| UI-A11Y-02 | Phone | :4173 | Nothing running | 1. In "demo portfolio" new chat, send `long`. 2. Scroll through the reply and try to scroll the page sideways. | Long code lines scroll inside their own box, the table wraps inside the page width, and the page itself does not move sideways. | Not run |
| UI-A11Y-03 | Desktop | :4173 | None | 1. Go to Home and reload. 2. Press Tab repeatedly. | "Skip to content" appears first; then the Relay logo, "Online", the gear, the rail's workspaces and "All workspaces", and then +, search and the strip. Every focused control has a visible outline. | Not run |
| UI-A11Y-04 | Phone | :4173 | On Home | 1. Tab to the strip. 2. Press Enter. 3. Press Escape. | The dialog opens, Escape closes it, and focus returns to the strip. | Not run |
| UI-A11Y-05 | Phone | :4173 | In a chat | 1. Tab to the three-dot button. 2. Press Enter. 3. Press Tab several times. 4. Press Escape. | Focus stays inside the menu; Escape closes it and focus returns to the three-dot button. | Not run |

### Desktop rail

| ID | Viewport | URL | Preconditions | Steps | Expected | Result |
| --- | --- | --- | --- | --- | --- | --- |
| UI-DESK-01 | Desktop | :4173 | None | 1. Go to Home. | A left rail headed "Workspaces" lists the ready workspaces, with "All workspaces" at the bottom. The list fills the middle column. | Not run |
| UI-DESK-02 | Desktop | :4173 | On Home | 1. In the rail click "sample storefront". | Its chats open; the rail marks it as current. There are no back arrows in the header. | Not run |
| UI-DESK-03 | Desktop | :4173 | In "demo portfolio" | 1. Open a saved chat. 2. In the rail click another chat. 3. Click the + beside "demo portfolio" in the rail. 4. Click "All chats". | The rail lists the workspace's chats and marks the open one; + opens a new chat; "All chats" returns to the list. | Not run |
| UI-DESK-04 | Desktop | :4173 | On Settings | 1. Click "All workspaces" at the bottom of the rail. | Home opens. | Not run |

### Destructive and reset (run last)

These change the seed data or stop the server. Restart the server afterwards.

| ID | Viewport | URL | Preconditions | Steps | Expected | Result |
| --- | --- | --- | --- | --- | --- | --- |
| UI-END-01 | Phone | :4173 | Saved chat "Add a dark theme toggle (Claude Code)" open | 1. Overflow menu, "Hide chat". 2. Click "Cancel". 3. "Hide chat" again, confirm "Hide chat". | Cancel keeps the chat. Confirming returns to Chats and that row is gone. | Not run |
| UI-END-02 | Phone | :4173 | On Home | 1. Click + ("Add workspace"). 2. Click "alpha-site". 3. Click "Up one folder". | "Choose project folder" lists three folders; inside alpha-site it says "No visible subfolders here."; Up returns to the three. Close with X. | Not run |
| UI-END-03 | Phone | :4173 | On Home | 1. Click +. 2. Click "alpha-site". 3. Click "Use this folder". 4. Go to Home. | A new chat opens in "alpha-site"; Home lists it first and the strip says "12 ready". | Not run |
| UI-END-04 | Phone | :4173 | On Home | 1. Click +. 2. "New folder". 3. Type `hand-test-folder`. 4. "Create folder". 5. Go to Home. | A new chat opens in "hand-test-folder", and it is listed on Home. | Not run |
| UI-END-05 | Phone | :4175 | Welcome screen | 1. "Choose a folder". 2. Click "notes". 3. "Use this folder". 4. Go to Home. | Home lists the "notes" workspace and the strip says "1 ready". | Not run |
| UI-END-06 | Phone | :4173 | On Home, list loaded | 1. Press Ctrl+C in the server terminal. 2. Wait up to 25 seconds. | A banner "Can't reach your Relay controller. Showing data from ..."; the list stays with a note "Showing the last list from ..."; the strip keeps its last count. | Not run |
| UI-END-07 | Phone | :4173 | Server stopped (UI-END-06) | 1. Start the server again. 2. Click "Retry" in the banner, or wait up to 25 seconds. | The banner clears, the list is the fresh seed data ("11 ready"). | Not run |

## Known issues

| Case | Behaviour today |
| --- | --- |
| UI-RUN-17 | After a preview link is published automatically, the "Open VM preview" dialog still says "Enter the port used by the development server on this VM.", offers only "Create link", and "Stop preview" is disabled. The card in the chat works. The same code is in the previous release, so this is not a Design System v2 change. |

## Not applicable (the mock or backend does not offer this)

| ID | Item | Reason |
| --- | --- | --- |
| UI-NA-01 | Interactive questions from the agent | The backend has no such feature. |
| UI-NA-02 | Allow / Deny approvals | Relay cannot answer approvals; actions are blocked or declined (UI-RUN-12, 13). |
| UI-NA-03 | Permission mode choice | Not offered by the backend. |
| UI-NA-04 | Background or child agents, messaging or stopping them | Not offered by the backend. |
| UI-NA-05 | Rename a chat | Not offered. |
| UI-NA-06 | Archive a chat | Not offered. "Hide chat" is the only removal (UI-END-01). |
| UI-NA-07 | Usage or cost numbers | Relay does not receive them. |
| UI-NA-08 | Context compaction markers | Not emitted. |
| UI-NA-09 | Tool output | Relay stores names and short summaries only. |

## Needs a real device (not testable here)

| ID | Item |
| --- | --- |
| UI-DEV-01 | On-screen keyboard: message box stays above it. |
| UI-DEV-02 | Safe areas (notch, home indicator). |
| UI-DEV-03 | Voice dictation with a real microphone. |
| UI-DEV-04 | Installed app: icon, name and standalone window. |
