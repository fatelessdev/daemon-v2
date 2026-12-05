---
title: zgx Droid proxy, the roster (B17a)
kind: builder's notes (not a finding)
checked: 92463991
sources:
  - apps/zgx/plugins-builtin/droid/agents_tab.luau
  - apps/zgx/plugins-builtin/droid/droid.luau
  - apps/zgx/ui/screens/panel/init.luau
  - apps/zgx/src/plugins/droid/roster.rs
  - apps/zgx/src/plugins/droid/roster_proxy.rs
  - apps/zgx/src/plugins/droid/roster_bridge.rs
  - apps/zgx/src/plugins/droid/lead_cards.rs
  - apps/zgx/src/plugins/droid.rs
  - apps/zgx/src/plugins/droid/bridge.rs
  - apps/zgx/src/plugins/droid/automations_bridge.rs
  - apps/zgx/src/plugins/droid/session_watch.rs
  - apps/zgx/src/plugins/grants.rs
  - crates/engine/src/droid_roster.rs
  - crates/engine/src/rpc.rs
---

Part of the zgx move's notes; the index is `docs/zgx/HANDOFF.md`. What B17a built (Rust only, no UI; committed `6b3cf909`) and what B17b to B17d call. Factory's lines behind each rule are in the code comments and `references/re/factory-map.md` (the Roster rows); 5.22 has the research.

## Where each piece is

- `apps/zgx/src/plugins/droid/roster.rs`: the rules, pure. `agents(&Inputs)` (status `rLo`, name R:902240, since R:902247, Q8's `listed_wait`), `pending_spawns` (`aLo`), `sorted` (groups and sorts, `yYd`), `line` (`kYd`), `row` (the published row), `stamp_returned` (deviation 99). `Rosters<W>`: what the proxy keeps (shown workstreams, one `WatchMission` try each, the broadcast with `changedAtMs`, the unread marks `settle`/`open`, `focused`, `asking`).
- `lead_cards.rs`: `card` (the attention card, `xYd`: live requests and agents' doc requests) and `line` (the activity line, `IYd` minus the Agents tab being on show).
- `roster_proxy.rs`: `impl Proxy`: `held`, `pace`, `roster_show`, `roster_heard`, `roster_settle`, `roster_published`, `roster_opening`, and `agent_name(session)` (B17d's accessor).
- `roster_bridge.rs`: `droid_watch_roster`, the `WatchMission` tries (again after 2 s), the front/focus hook, `droid_roster_open`.
- `bridge.rs`: `droid_held(was, on)` holds the broadcast watch, the chats and the listing re-read for a page or a roster; the re-read sleeps `pace()` (15 s while a roster shows, else 30 s); `droid_publish` settles the unread marks first.
- `crates/engine/src/droid_roster.rs`: `WatchMission` with `{ chatId, roster: true }` sends `{ mission, spawns }` frames, only on change. Without `roster` it sends the plain `Option<MissionSnapshot>` the GPUI app reads (rpc.rs `WATCH_MISSION` arm).

## What a plugin calls

- `plugin.<id>.droid_watch_roster({ workstream, on })`: workstream = the lead's session id (a row's `id`). Count it per node, as `droid_watch_session`. Needs "droid". Listed in `grants.rs` `OWN_ACTIONS`.
- `droid_call({ op = "roster_open", workstream, session })` → `{ chat }`: the agent's child chat under the lead's (`OpenDroidChild`, `kind = "agent"`, `targetDeviceId` when the lead's chat is on another device); clears its unread mark. A pending spawn's row (not listed) answers "not listed".
- Not done (B17b's first step): `droid.luau`'s SDK wrapper, `droid.roster(workstream)`, counting nodes as `droid.files` and `droid.listeners` do (`per_team`) and reading `droid.roster[workstream]`.

## What's published

`plugin.<id>.droid.roster = { [workstream] = { ... } }`, one entry per workstream any plugin shows:

- `state`: "loading" (no listing read answered yet), "failed" (answered, nothing ever listed), "ready".
- `chat`: the lead's chat id, or nil.
- `rows`: in group order (waiting_on_you, working, idle, archived), each group sorted as Factory sorts it. Each row: `{ session, name, status, line?, shimmer, since (Unix ms), unread, pending, order, pr? = { url, label }, listener? }`. `pending` true for a "New agent" row (its `session` is the tool call id until it has one; its `line` is "Starting" while in flight). `line` is already worded in English for the request texts ("Needs your approval", "Has N questions for you", the live summary, the step, "Working", "Starting"), and so is a pending row's `name` ("New agent"): B17b maps the fixed ones to its locale keys, or publishes keys instead.
- `waiting`: how many agents have a live request (`xYd`): the Agents tab badge.
- `card`: `{ session, name, summary, waiting, request? }` or nil: the lead's attention card; `request` = `{ requestId, path, heading? }` when what the agent waits on is a doc it asked you to look at (1.28.0's `GVd`).
- Agents' doc requests: `agent_requests.rs` watches each listed agent's own session (`WatchDroidSession`) while its roster shows (`agent_requests_bridge.rs`, started from `droid_watch_roster` and `droid_roster_chats`); a request becomes the agent's `attention` when nothing else waits (`vXn`/`Zar`). `droid.attention_clear` sends Open file (every request for the path, the lead's included) or Dismiss (one), as `Fas`.
- `line`: `{ working, live }` or nil: the lead's activity line. The plugin hides it while its Agents tab is on show (`agentsViewFocused`, only it knows).

## B17b, the Agents tab (committed `f1e1ec3c`)

- `plugins-builtin/droid/agents_tab.luau`: `Agents.tab(panel, filter?)`, `Agents.View { chat, panel }`, `Agents.Badge(chat)`. Built in `auto_page.luau` (`automations.agents`) so the Automations pane's flow can open it; registered in `init.luau` (`zeron.tab`, the home row letter G, the chip place).
- The plugin applies the search, the listener filter (module state `droid.agents.filter`, by lead chat), the Idle window and the folds over `rows`; folds and window kept in `zeron.store("agents_panes")` = `{ order = { lead }, panes = { [lead] = { folded = { [group] = bool }, window } } }`, last 50.
- The proxy's fixed English words are mapped to locale keys in `said_line`/`said_name` (Starting, Working, Needs your approval, Has N questions, New agent, Agent {id8}); live request summaries pass through as the proxy words them.
- A click: `droid.roster_open` then `zeron.open { session = chat }` (centre; B17c turns it into the split). Keys on the list (`#droid-agents-list`): Up/Down/Home/End open the next agent; a one-character key calls `zeron.focus_composer()` (row 171).
- The chip badge: Zeron's panel chip provides `plugin_tab = "<plugin>:<kind>"` and its end slot has `class = "panel-tab-end"`; the plugin places `before` it and reads `zeron.read("plugin_tab")`. A node placed `after` a target is its sibling and does not see the target's provides.
- `waiting` counts live requests only (`xYd`): a listing-only wait shows its line (row 166) but no badge.
- Not drawn headless: a click-opened ContextMenu is a popup window (the Idle window's menu); the page test sets the window through the store instead.

## B17d, the lead's agent folds (committed `92463991`)

- Rules: `apps/zgx/src/droid_agent_group.rs` (`tool`, `folds`, `run_class`, `summary`, `row`; `set_peers` fills a thread-local `Peers`). A call counts only when its input names `sessionId` (keeps Claude Code's `SendMessage` out).
- Hooks in `src/chat.rs`: `blocks_of` splits where `run_class` differs (and a thought ends a run); the line is `summary(group, streaming)` else `group_summary`; the block's `open` field is true when it folds; `tool_row`'s `unknown` arm uses `row`.
- `ds/transcript.luau` passes `open` to `ds/activity.luau`, whose `open()` is `live() or open`.
- Names: `Proxy::peers` (listed agents by `agent_name`, leads by `lead_chat`'s title, else "orchestrator"), set in `bridge.rs` `droid_publish`. A built row keeps its name until its part changes (row 172).

## B17c so far (H2 `ea59c091`, H1 and the split `d5e90189`, H4 `74b00b1b`)

- An agent's chat is a child chat of kind `agent`, listed only under `sessions.now.children`. Zeron's pieces that looked only at `chats` now also see it: `shell/route.luau` `chat_of` (so `route.session` is set), `shell/split.luau` `known` (else the split drops the pane).
- H1: `panel/state.luau` `M.key` gives an agent's chat its lead's key.
- The split rule: `ui/screens/shell/agent_split.luau`, through `zeron.open { session, beside, add }` (the plugins screen). Split's computeds lag a drop within the same handler: the swap closes the old pane with `ui.after(0)`.
- H2: `chat/lanes.luau` `M.side` skips `agent`/`worker` children.
- H4: `chat/droid_words.luau`; `chat.droid_leads` (window shared) from `Proxy::lead_chats` via `droid_publish`.

- Lead cards: `plugins-builtin/droid/lead_cards.luau` (before `#chat-composer-dock`; the panel read as it builds); `Agents.open_agent`, `Agents.workstream_of`.
- H3: `ui/screens/panel/panel_shown.luau` → window shared `zeron.panel_shown` `{ key, open, tab }`; `zeron.panel_shown()`; listed in `grants.rs` `SHARED_READ`.

- The auto-open (`6250d11a`): in `lead_cards.luau`, a per-lead count kept in the plugin's memory (active set, spawns, baseline); stops for a lead once a file tab shows (row 176). A spawn row shows only while its lead works.

## Left

- Nothing of B17.

## Tests

`roster.rs` (status/line/name, groups and sorts, spawns, names, unread), `lead_cards.rs` (card and line), `roster_proxy.rs` (one proxy test: watch, frames, broadcast, Q7 re-read, unread, open), `crates/engine/src/droid_roster.rs` (frames and dedupe).

## Pitfalls

- The engine's `roster: true` is opt-in: leave the plain `WatchMission` frames as they are, the GPUI app parses them as `Option<MissionSnapshot>`.
- `asking` (the lead's chat waits on the person) comes from the `sessions` shared, read through `value_json` on each chats change, and only while a roster shows.
- `bridge.rs` `droid_held(was, on)` holds the broadcast watch, the chats and the listing re-read while a page or a roster shows: a new watcher of either goes through it.
