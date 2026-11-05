# Factory desktop app: the frontend, mapped

Factory desktop 1.1.0. Sources (from `references/re/factory-re.zip`): `factory-re/extracted/pretty/renderer-index.js` (R), `i18n-en.js` (I), and the renderer stylesheet `factory-re/extracted/app/.vite/renderer/main_window/assets/index-Ck6ZClam.css` (CSS). Labels: **Code** = read in the bundle; **Shot** = confirmed on a screenshot; **Inferred** = read from code but not yet seen.

Rule for Daemon (AGENTS.md): Factory decides structure, layout, shape, behaviour and wording; Zeron decides colour, type, glass and motion. So every value below is either copied (structure) or mapped to a Zeron token (look).

---

## 1. Design tokens (`core-v2`, CSS `:root` and `[data-core-ui-v2-theme=dark]`)

**Code.** The theme object is `I` (R:122600-122930); every value is a CSS variable. Full dump: `references/ui-map/factory-tokens.txt`.

| Group | Values |
|---|---|
| Font | Geist (sans), Geist Mono. Base text 12px, regular 400, line-height 1.25 ("control"), tracking -0.01em. |
| Sizes | 10, 11, 12, 13, 14, 16, 18, 20, 24, 28, 56px. Weights 300 / 400 / 500 only (no bold). |
| Line heights | display 1.1, heading 1.2, control 1.25, body 1.4, code 1.5. |
| Space | 2, 4, 6, 8, 10, 12, 16, 20, 24px. |
| Radius | control **2px**, surface **4px**, full 9999. Square-ish everywhere. |
| Control heights | xs 24, sm 28, md 32, lg 36, row 40, textarea 96px. |
| Icons | 8 / 12 / 16px; brand icons 16 / 20 / 24px. Lucide set (`me.MessageSquare`, `me.Workflow`, …). |
| Borders | 1px. |
| Motion | **100ms ease-out** for colour changes; hover applies instantly (`transition: none` on enter). |
| Elevation | shadows only on modals (`0 8px 12px rgb(0 0 0/50%)`) and drags. Dialog scrim 60% black, 8px blur. No glass. |

**Dark palette** (warm near-black, one orange accent):

| Token | Dark | Use |
|---|---|---|
| bg-page | `#060505` | window backdrop, content |
| bg-surface | `#0c0b0a` | sidebar background (`--sidebar-bg`) |
| bg-surface-raised | `#100e0d` | cards |
| bg-hover | `#151311` | row hover |
| bg-selected | `#26211f` | active row |
| border-outer / inner / strong | `#1d1a18` / `#2e2926` / `#564e4a` | |
| text primary / secondary / tertiary / disabled | `#fdfcfb` / `#b5ada7` / `#80756f` / `#564e4a` | sidebar text is secondary, hover and active primary |
| accent fill / text / bg-dim | `#ff5a00` / `#ffa675` / `#210b00` | focus rings, notification dot, highlights |
| success / warning / error fg | `#6fae5d` / `#f7a828` / `#f0442e` | states |
| PR merged / check neutral | `#a371f7` / `#58a6ff` | |

---

## 2. App shell

**Code** (`irf`, R:~1071760; sizes R:662180-662187, 1071747).

```
┌──────────────────────────── title bar 32px (Windows overlay) ────────────────────────────┐
│ sidebar pane          │ content pane                                                      │
│ default 260px         │ min 400px                                                         │
│ min 200 / max 350     │  (a session: chat + right pane, see §4)                           │
│ bg-surface            │ bg-page                                                           │
└───────────────────────┴───────────────────────────────────────────────────────────────────┘
```
- Split panes (Allotment), sizes remembered: `factory:left-panel-size` (260), `factory:right-panel-size` (45%), `factory:wide-right-panel-size`, `factory:mission-session-sidebar-size` (400).
- An optional lesson pane on the far right (350-390px).
- Compact window: the sidebar becomes an overlay.

---

## 3. Sidebar

### 3a. Order (**Code**, R:503820-503845, 638350-638372, 502204-502222)
1. **Navigation buttons** (each can be hidden into **More**): New Session, Home, Inbox, All Sessions, Mission Control, Software Factory (Beta), Automations, Customize, Code Review, Search. A separate `AllWorkstreams` button exists. Which are visible by default: **Inferred**, check on a screenshot.
2. **Sections**, default order: Lessons, **Pinned**, **Workstreams** (header button "New Workstream", empty "No workstreams yet"), **Recent**. Plus Projects and Computers groupings, and custom sections (New Section, rename, delete, hide to More, drag to reorder).
3. Recent can be grouped (None / Project / Computer), sorted (Updated / Created / Status / Manual), filtered by type (Sessions, Delegations, Exec, Automations, Evaluations, Code Review), status (Needs input, Unread, Working, Done, Draft) and PR state. Saved views with icons.
4. Agents and subagents never get a row of their own (`sYt`, R:200064). Mission 1.0 workers do, indented 12px under their mission (`$isWorkerSession`).

### 3b. Session row (**Code**, `Yie` and friends, R:633866-634260)

```
│▕ [mark] Title of the session…………………………  12m │   29px tall (47 with a metadata line)
     ↑ 16px status/worktree mark      ↑ 11px tertiary time in a 50px slot,
       in a 28px gutter when grouped    swapped on hover for 22px icon buttons
```
- Height 29px, or 47px with a metadata line. Padding `0 6px 0 10px` (28px when grouped under a project). Gap 8px. Radius 2px.
- Title: 12px, -0.01em, line-height 1.3, one line, ellipsis. Colour secondary, primary when active or hovered. A session still being titled shimmers.
- Right: relative time (`now`, `12m`, `3h`, `2d`…), 11px tertiary, tabular numbers, in a fixed 50px slot. On hover it fades out and 22px icon buttons (2px apart) fade in.
- Active: bg-selected. Hovered: bg-hover, applied with no transition. Tiled session: bg-hover.
- Pin and unpin animate: 220ms, enter `translateY(-6px) scale(.98)` to rest with `cubic-bezier(.16,1,.3,1)`; exit collapses height.
- Dragging: 45% opacity. Archived (legacy) row: 60% opacity, title struck through.
- Focus ring: 2px accent, inset.
- Row menu (right click or …): Pin, Mark as Unread, Tile Session, Open in New Window, Fork, Rename, Settings (missions), Archive, Copy Session ID, Move to Section. Menu min width 220px.
- PR badge: open / draft / merged / closed, with "(last known)" when the computer is offline.

---

## 4. The session page (every session kind)

**Code.** Route `/sessions/$sessionId` → `Euu` → `o7e` (R:908996). Layout `lXe` (R:788930).

```
┌ content pane ───────────────────────────────────────────────────────────────────────────┐
│ main (chat)                              ║ right pane (default 45%, resizable)   ║ far   │
│  header: title · breadcrumb · actions    ║  top bar: tool tabs + child tabs      ║ right │
│  transcript (max 990px, centred)         ║  the open tool                        ║ pane  │
│  composer                                ║                                       ║       │
└──────────────────────────────────────────╨───────────────────────────────────────╨───────┘
```
- Main column min 400px. Transcript width `min(990px, 100%)`.
- **Right pane tools** (`IS`, R:659188-659265), each a tab with a Lucide icon and shortcut:

| Tool | Icon | Shortcut | Shown for |
|---|---|---|---|
| Changes | diff | Ctrl+E | sessions |
| Files | file | Ctrl+P | all |
| Terminal | square-terminal | Ctrl+J | all |
| Browser | globe | Shift+Ctrl+B | all |
| Side chat | message-square | Alt+S | sessions |
| Artifacts | link | | sessions |
| Computer | monitor | | remote computers |
| Pull request | git-pull-request | | sessions with a PR |
| Plan | file-text | | spec sessions |
| Subagents | bot | | sessions with subagents |
| Agents | bot | | workstreams |
| File preview | file | | |

- Workstream launcher (`l6u`, I:3697-3712): Agents, Files, Terminal, PRs, Automations, Browser, Progress ("Migration"). Files is the workstream's shared folder (I:16130-16262), not its checkout. Progress is Ledger's view of `ledger/progress.json` (I:16369-16399).
- Session header: title, and for a child session a back link: "Back to workstream: {name}", "Back to parent session: {name}", "Back to automation: {name}" (I:3507-3513). Visuals: **to confirm on a screenshot.**

### 4a. Composer (**Code**, strings I:12250-12420)
- Placeholder: "What would you like to work on?". In a workstream: "Message the orchestrator…" (lead) or "Message this agent…" (agent). While Droid works: "Send follow-up · Ctrl+Enter to queue for later". While a question is open: "Respond to the questionnaire above...".
- Controls: **+** ("Add files, modes, and tools": attach, keyboard shortcuts, current mode), mode indicator (Normal / Spec / Mission, "return to Normal Mode"), **Autonomy** (Off / Low / Medium / High, with descriptions), **Model** ("Model: {name}", searchable, set defaults per mode), **Reasoning** ("Reasoning: {level}", a slider "Reasoning effort"), Skills ("Skills (N)"), voice dictation, Send / Stop agent.
- Above it: queued messages, the question card (`sZt`), the permission card (`Epa`, inline), todo list, activity line.
- Context usage popover: "{used}/{budget} tokens ({percent}) · compaction at {budget}", grouped by User / Project / Automation, tabs Skills / MCP servers / Custom agents.
- Loading lines: "Connecting to daemon...", "Loading session settings...", "Preparing session...".

---

## 5. Workstreams (Missions 2.0)

**Code** (`xdu`, R:903709; roster `hYd`/`rLo`/`gYd`, R:864300-864500).

- A workstream is its lead's session page. The **center** holds tabs: the lead's chat, each opened agent, and opened PRs (`U5` kinds `agent`, `session`, `pr`; portalled into `missionCenterAgentSlot`). Each agent tab is a full session view (`o7e`) kept mounted while hidden, with a pin or close menu. URL `?agent=<id>`.
- The **right pane** has the workstream tools: Agents (the roster), Files, Terminal, PRs, Automations, Browser, Progress.
- **Agents roster**: search "Search agents…", groups **Waiting on you · Working · Idle · Archived**. A row: name (fallback "Agent {id}"), activity or attention ("Has N questions for you", "Needs approval to run {tool}", "Starting", "Setting up a computer"), unread dot, open PR, age. In-flight spawn: "New agent". Empty: "No agents yet / Agents show up here as the orchestrator delegates work."
- **Lead chat**: attention card "{count} waiting · View Agent", activity line "{count} agents working · View agents", folded tool lines ("Started 2 of 3 agents", "Sent message to 2 agents").
- **Workstream settings** (row menu "Settings"): Name, models ("Default ({name})", "Inherit ({name})"), PR auto-fix.
- **Start**: New Workstream form; setup steps take the composer's place ("Setting up your workstream…", "Available once your workstream is ready.").

## 6. Missions 1.0 and Mission Control

**Code** (I:1809-1960).
- `/missions` → **Mission Control**: a table with columns Title, Repository, Computer, Progress, Created; filters All / Running / Paused / Completed; empty states per filter; intro text "Plan and ship long-horizon projects with a team of Droids…".
- Mission states: Planning, Awaiting input, Initializing, Running, Paused, Orchestrator turn, Completed.
- A mission is its orchestrator's session page; workers open in it (`?worker=<id>`) and sit in the sidebar 12px under the mission. Worker composer locks: "Mission is running. Pause to send messages." / "Worker has completed. Return to the orchestrator to continue."
- Timeline lines: "<role> started <target>", "… completed", "… failed: <reason>"; roles Orchestrator, Worker, Validator.

## 7. Other pages
- **All Sessions** (`/sessions/all`): search, "Add filter" facets Type (Interactive, Workstream Orchestrators, Workstream Agents, Evaluations, Exec, Automations, Subagents), Project, Workstream/Mission, Machine, Activity (Last 24 hours … Over 30 days), Status (Working, Waiting for you, Unread, Idle), Artifacts. "Load more sessions".
- **Inbox** (`/inbox`): a queue and a reader. Items: "asked you", "needs permission", "wants a spec approved", "wants a change approved", PR opened/merged/closed, "hit an error", "finished". Filters Needs your action / Unread / All; Mark all read, Archive resolved, Snooze, Restore. A question can be answered from the reader (`Sfu`). Whether it works without Factory's backend: **unknown**.
- **Automations**: list, templates, new, detail (`/automations/$id`).
- **Software Factory**: `/software-factory` and `/software-factory/$stageId`. While the Listeners flag is on, listeners replace it: the nav entry hides (R:1063149, R:1066872), the routes redirect to Sessions (R:1072808, R:1072828), and Droid drops `ProposeWorkstream` for `CreateListener` (`droid/src/utils/toolAvailability.ts:164-177`). Its sessions are their own kind and are left out of the sidebar's Sessions.
- **Settings**: Session defaults, Mission defaults, Workstream defaults, Custom models, Worktrees, Session management, Connectors, …

---

## 8. Screenshots (2026-11-04, user's Factory 1.1.0, dark, Windows)

Saved in `references/ui-map/factory-app/` (`01-…` to `19-…`). What they confirm or correct:

**Window and sidebar** (all shots). **Shot.**
- Title bar: sidebar toggle, an orange **Update** button, back / forward; then the menu bar File · Edit · View · Window · Help; window controls on the right. A thin "You're on the Free plan…" banner runs across the top of the content (a Factory-account thing; Daemon leaves it out).
- Nav buttons visible by default: **New Session, Mission Control, Automations, Search**. Home, Inbox, All Sessions, Software Factory, Customize and Code Review are hidden. Each is a 16px Lucide icon plus a label.
- A **Workstreams** section with a "Beta" chip and a **+** on the right. Its rows have a **flag icon**, the title and a time (`5m`, `12h`, `1d`). The active row has a lighter fill.
- A **Projects** section with filter and add-folder icons. Each project is a folder row with its sessions indented beneath it, no icon; "Show more" after a few.
- Footer: avatar, account email, settings gear.
- A **mission** replaces the whole sidebar (`07`-`11`): "‹ Back to App", "Sessions" with a filter icon, an **Orchestrator** row, then workers grouped under milestone headings ("Milestone 1: Extraction And Foundation"). Each row reads "Worker #1: …" or "Validator #3: …", with an orange dot while unread and a time.

**Session page** (`01`, `12`, `14`). **Shot.**
- Header row: the session's tab. For a workstream that's a flag icon, the title and `···`, in orange text. For a plain session it's "Start new conversation  daemon-v2  ···" (title, then project). On the right: a settings gear (workstream) or a changes toggle, then the right-pane toggle.
- The transcript is about 930px wide and centred. **A user message is a full-width rectangle**, not a bubble: 1px border, slightly raised fill, square corners. Assistant text is plain, with no container.
- Tool and event rows: an icon plus text in tertiary or secondary. Examples: "Listed available agents", "Asked user a question", "Write 63 lines  assert-styles.mjs  +63", "Explored 8 searches and thought 3 times", "Thought for 1s", "Received message from Question Asker", "Received result for …". A file row has a chip with the file name and a green `+N` / red `-N`. A failed command shows "Command failed" in tertiary after it.
- An answered question: a bordered box, the question in bold, the answer below it in secondary.
- Working line: "Streaming" in tertiary, with a shimmer.
- **The composer is a rectangle** with a 1px border:
  - Top: the textarea (its placeholder depends on the state) and, while Droid works, a white square **Stop** button.
  - Bottom: a row of bordered chips: **+**; the model ("Gemini 3.8 Flash" plus three small orange bars for reasoning); **Autonomy** (with bars); the mode chip, **Normal Mode** or **Mission Mode** (white fill when on); **Connectors** (with a dot); **Skills (60)**; **?**. A mic button sits at the far right.
- New session (`14`): a big pixel-font **DROID** logo, with "Local ●" and a folder chip "dashi" under it, and the composer at the bottom.
- A session with a project (`12`): a slim right column (not tabs) listing **Local**, **Changes ›**, the branch "daemon/droid ⌄" and **Push ⌄**.

**Mission (1.0)** (`07`-`11`). **Shot.**
- Header: "∴ MISSION  <path>" with a large title; stats on the right: **TIME 00:44:57 · PROGRESS 4/11 · USAGE —**.
- A state bar: "● PAUSED", a long progress bar, and a play button.
- The center shows one of three things:
  - the orchestrator's chat;
  - a worker's chat, its first message pinned at the top ("## Your Assigned Feature …");
  - a feature's detail with "‹ Back to chat": milestone, title, "Completed" in green, Description, Preconditions, Expected Behavior.
- A finished worker's composer is locked: "Worker has completed. Return to the orchestrator to continue." Its chips still show, dimmed.
- Right pane: an **icon-only tab strip** (flag = Mission, ± = changes, file, terminal, globe). The Mission tab has three parts:
  - **Model**: Orchestrator, Worker and Validator, each with a model chip and bars.
  - **Features 4/11**, grouped by milestone: an orange check is done, ● is current (on a white highlight row), ○ is to do.
  - **Progress Log**: the role in bold, the verb in tertiary, then the feature, with the time on the right.
- Model picker (`10`): "Search Models", "Auto Model · Dynamic", then models with a cost multiplier on the right, grouped by provider (Anthropic, OpenAI…).

**Mission Control** (`06`). **Shot.**
- Title and description on the left, an orange **New Mission** button on the right.
- A segmented filter: **All · Running · Paused · Completed** (the selected one has a white fill).
- Table columns: Title, Repository, Computer, **Progress** (a segmented bar of small ticks, green when done, plus `4/11`), Created ("Nov 4, 2026 at 10:24 PM").

**New Workstream** (`13`). **Shot.** A centred modal over the dimmed app:
- An orange "BETA" label, the title "New Workstream" and a ✕.
- **WORKSTREAM NAME*** (mono uppercase label): a flag-icon button beside the input (orange focus border), with a `0/120` counter.
- **ORCHESTRATOR MACHINE***: a select ("Local").
- **WORKING DIRECTORY**: a select ("dashi") with the note "The orchestrator starts in C:\Users\dashi. Agents on this machine start there too."
- Footer: "↵ to start", **Cancel**, and **Start** (disabled until the workstream is named).

**Automations** (`02`-`05`, `15`-`19`). **Shot.**
- **List**:
  - The heading "Automations" with a refresh icon; an orange **+ New automation** button.
  - A GitHub banner (a Factory-account thing).
  - Tabs **Private 1 · Shared 0** with an orange underline; a search box and a filter button.
  - Table **TITLE · TRIGGER TYPE · RUNS ON** (mono uppercase headers). A row has a status dot, the title, "📅 Scheduled", "This machine" and `···`.
- **Detail**:
  - Breadcrumb "Automations › Upstream Commit Watcher", **Edit** and `···`.
  - The title with a calendar icon and a "● Paused" chip; tabs **Overview · Dashboard**.
  - Overview: **Triggers** (SCHEDULE, RUNS ON, RUN AS) and **Configuration** (MODEL, VISIBILITY, LAST RUN, SUCCESS RATE (7D), PROMPT) as label / value rows.
  - Overview also has an **Events** table: TIMESTAMP (UTC), EVENT (a red "● Run failed" chip, with a filter), DURATION, SESSION (a ↗ link). Below it "1-10 of 18" and paging.
  - Dashboard: the run's generated page in a black card with an expand button, then "Recent runs".
- **Templates**:
  - An orange-gradient hero: "Automate the work that keeps coming back", **Create with Droid**, **How automations work**, and "Works with" integration icons.
  - A search box, "Popular use cases · 16", then a 3-column grid of cards (icon, title, two-line description, integration icons).
- **New automation (a wizard)**:
  - Breadcrumb "Automations › Templates › New Scheduled Automation", and **Share ⌄**.
  - A stepper: **1 Name — 2 Schedule — 3 Where it runs — 4 Instructions — 5 Additional settings**, with an orange square number on the current step.
  - A centred form (about 850px): a heading, a one-line explanation, mono uppercase labels, inputs and helper text.
  - Footer: **Cancel** on the left; **Back** and an orange **Next** on the right. The last step's button is **Create with session**.
  - The steps' fields:
    1. NAME, DESCRIPTION.
    2. FREQUENCY ("Use plain words or a cron expression", e.g. "Runs every Monday at 9:00 AM UTC").
    3. RUN AS SERVICE ACCOUNT?, RUN ON ("fateless (local) ●"), SESSION PRIVACY.
    4. INSTRUCTIONS, MODEL, REASONING.
    5. WORKING DIRECTORY, VISUALIZATION ("Droid builds a dashboard for each run from this description"), MEMORY & EVOLUTION.

**The recurring look** (map it to Zeron, don't copy it):
- Square corners and 1px borders on everything: messages, composer, chips, inputs, cards.
- **Mono uppercase labels** for form fields and table headers.
- Orange for the one primary action on each screen, the current step, focus rings and reasoning bars.
- A white fill for a selected segment or mode chip.

**Second batch (`20`-`30`).** **Shot.**

**Right pane.**
- Tab strip (`20`, `22`, `24`-`27`): along the top of the right pane, level with the session header. Each tab is an icon and a label; the active tab has a filled background; a ✕ shows on hover; **+** adds one.
- Strip actions on the right: a tab-specific action (copy, or new side chat), expand ⤢, and the pane toggle.
- With no tab open (`20`, a workstream): a centred **launcher** list. Each entry is an icon, a label and a tertiary description: Agents, PRs, Files, Terminal, Browser, Automations.
- **File** tab (`24`):
  - Header: the file name, `···`, a source/rendered toggle `<>`, and "Open ⌄" (open in an editor).
  - The rendered file, with a **file tree** beside it (search, settings, folders, files with type icons).
- **Terminal** tab (`25`): a shell.
- **Side chat** tab (`25`):
  - The asked question pinned at the top, collapsible ("yo ⌃"), then the answer.
  - A "↗ Continue in new session" link.
  - Its own small input at the bottom, with an orange send arrow.
- **Plan** tab (`22`), opened from a spec:
  - Header: a document icon and the spec's title, download, ✕.
  - The rendered spec (headings, Mermaid diagrams).
  - Footer: an **Autonomy** chip, **Keep iterating**, and an orange **Approve Spec ⌃** split button (its menu holds the other approval choices).
- **Subagents** tab (`26`, `27`):
  - Collapsible group headers on a filled row: "⌄ Working 3", "⌄ Done 3".
  - Each row: a spinner (while working), the title in bold, "Explorer · Working" (or "Explorer · Cancelled") in tertiary, and the time on the right.

**Subagents are full sessions in the center** (`27`).
- Opening one replaces the center with the subagent's own session.
- The header becomes a breadcrumb: "File read and edit permissions › 🤖 Explorer: Explore research and figures directories ···".
- Its prompt is the first message, and its composer works ("Type your message…").
- The Subagents tab stays open on the right.

**In the transcript.**
- A started subagent (`23`, `26`): a status glyph (spinner, or a green ✓ when done), the title in bold, "Explorer · Light" (kind · model tier) in tertiary, a second line "Starting up" or "Completed", and the elapsed time on the right ("2s", "4s").
- A **spec** (`22`, `23`): a card with an orange document icon, the title, a status ("Not reviewed" or "Changes requested") and "Open in ⌄".
- The **todo line** above the composer (`26`): "○ Launch 3 explorer subagents to …" with an expand chevron. This is the todo list, collapsed.
- On hover, a user message shows copy and rewind icons and its time ("now") under its right edge.
- A sidebar row shows an orange dot when unread and a spinner while working (`21`, `26`).

**Ask-you cards replace the composer** (`21` permission, `23` question). One component for both:
- The question in bold.
- **Numbered options** ("1 Approve" / "2 Reject", or the agent's options). The highlighted row has a filled background; the number keys pick an option.
- A last row: "N Or type your own answer…", with a mic.
- **Cancel** and **Submit** (Submit disabled until something is chosen).
- Once answered, the card leaves a bordered box in the transcript: the question in bold, the answer below it.

**Menus.**
- Sidebar row, right-click (`29`): Mark as Unread, Open in New Window, Rename, Settings, Archive | Copy Session ID.
- Session header `···` (`30`): Share, Pin, Rename, Archive, Open Machine Terminal | Copy Working Directory, Copy Session ID, Copy Session Link, Copy as Markdown.
- Both are a dark card, each item a 16px icon and a label, with a separator before the copy actions.

**Command palette, the Search button** (`28`). A centred modal:
- The input "Search sessions, pages, settings, and actions…" with an `esc` key chip.
- Tabs **All · Sessions · Pages · Settings · Actions**, with an orange underline.
- A mono header **RECENT SESSIONS**, then rows: a chat icon, the title, "harness · now", and ↵ on the selected row.
- A **SESSIONS** group of actions: Create New Session, Create New Mission.
- Footer: "Look back 7d · 30d · 90d · All" (a segmented control), then key hints: Navigate, Select, Filter (tab), Close.

**Not seen:** a workstream agent opened in the center, and the Agents roster. This org's Workstreams were unavailable in the session (`01` says "Workstreams are not available for this organization"). By the code it is the same pattern as a subagent: a full session in the center, under a breadcrumb.
