Part of the zgx move's notes; the index and the handoff prompt are in `docs/zgx/HANDOFF.md`. Section numbers (4.4, 5.6, 6a, R8, Q11) are kept from when this was one file, and `HANDOFF.md` says which file holds each.

## 4. Can harness mode be a plugin instead of a second mode?

First read, to be confirmed by the research steps below.

**What a plugin could carry:** the pages (Missions, Mission Control, Automations, Software Factory, Worktrees, Custom models) through `pages.add`; panel tabs (shared files, Ledger, roster) through `panel.tabs`; composer and header additions through selectors; settings pages; the Droid-only slash commands; background work through a service.

**What a sandboxed plugin cannot carry, as documented:**

- Plugin context gives a chat's messages as `{ role, text }` only. Droid's transcript parts (spec review, agent groups, lead cards, pinned messages, branch choice) need the full part stream.
- There is no documented plugin call to register a **harness** or to read mission/workstream state from the engine. A service runs Luau and named programs; it is not a Rust driver.
- Replacing the chat screen needs `ui.replace`, which "runs as Zeron's own code" and replaces the screen for every harness.

Built-in plugins get no extra reach (2.1), so a plugin alone cannot be harness mode.

**Recommended shape (pending Q1): an official "Daemon" template plus a host module.**

1. The Droid driver, engine glue and wire types stay in Rust in the shared crates, as now.
2. A Rust host module, a new file `apps/zgx/src/droid.rs`, exposes missions, workstreams, automations and Droid session state to scripts (2.3). Upstream edits: two lines in `main.rs`.
3. The UI is an **official template** in `apps/zgx/ui/templates/daemon/`: new screens for Droid's pages, and Daemon's versions of only the default files that must differ (shell frame, sidebar, chat session, composer). Upstream edits: one entry in `OFFICIAL`. Everything not overridden is Zeron's and updates with each merge; `.base.json` names the overridden files upstream has since changed.
4. Small, self-contained extras that fit the sandbox (a usage ring, a status badge) can be plugins.

Why this over patching `ui/screens/` in place: it is AGENTS.md's "new files over rewrites" taken to its end. Merges never conflict in the UI, because Daemon's files are never Zeron's files, and the staleness guard replaces hand-diffing. Why over a plugin: full transcript parts, a harness of its own and whole-screen layout are outside the sandbox.

**On "no two modes":** with a template, the mode switch and `harness_mode.rs` go away. Daemon's template is the interface, and Zeron v3 and v2 remain as the stock templates a user can switch to from the View menu, at no cost to Daemon. Inside Daemon's template, every other harness (Claude Code, Codex, …) still works, since their chat code is inherited. Whether Daemon's template is Droid-first with its own layout, or Zeron's layout with Droid pages added, is Q1.

### 4.1 Decided shape (user, 2026-11-14) and what R11 found

**Order of preference for every Droid feature:**

1. **A Daemon plugin**, with the plugin system extended where it falls short. Pages, panel tabs, sidebar additions, settings.
2. **A template file** for what is layout or chat rendering and can't be a plugin (Droid's transcript parts, composer additions).
3. **An in-place edit to Zeron's file**, only as a small hook when 1 and 2 can't do it.

**R11: extending plugins is small hooks, and upstream already shows the pattern.**

- `apps/zgx/src/plugins/github.rs` is the model: "A plugin's GitHub, lent by proxy". The host keeps the engine watch (`WatchCheckoutChangeRequest`), checks the plugin's permission on each ask (`may("github.write")`), and writes what it hears to shared state `plugin.<id>.github` that only that plugin reads. Agents' usage, accounts and models work the same way (`plugin.<id>.agents`, engine side in `crates/engine/src/plugins/agents.rs`).
- A Droid API for plugins is the same thing again: a new file `apps/zgx/src/plugins/droid.rs` that watches Daemon's mission, workstream and automation RPC and writes `plugin.<id>.droid`, plus calls for the actions.
- **Upstream lines to touch for one new permission** (say `"droid"`):
  - `apps/zgx/src/plugins/grants.rs:248`: one name in a match arm.
  - `crates/engine/src/plugins/manifest.rs:50` (`KNOWN_PERMISSIONS`) and `capability.rs:53` (`OUTSIDE_SANDBOX`): one line each.
  - `apps/zgx/ui/screens/plugins/words.luau`: the consent sheet's sentence for it.
  - `apps/zgx/plugins-sdk/zeron.luau` (1,383 lines): the `zeron.droid.*` helpers, or a separate `droid.luau` the plugin requires, to leave the SDK untouched.
  - `apps/zgx/src/plugins/mod.rs`: `pub mod droid;` and its install call.
- **Pages and tabs:** `zeron.page { id, title, icon?, build }` (`zeron.luau:92`). Zeron draws a placeholder for each page or tab that only its plugin may fill (`grants.rs:251-252`, `page_selector`, `tab_selector`), so a page is the plugin's whole area. The design system is "lent to plugins" (`grants.rs` SHARED_READ comments), so a plugin's components look like the app's.
- **Sidebar additions** (a Workstreams section with lead rows): `ui.add` before or after `#sidebar` parts.
- **Not plugin work:** how a Droid chat's own parts draw inside the transcript (spec review, agent groups, lead cards, pinned message, branch choice). That is R2, and lands in tier 2 or 3.
- **Still unread:** how a plugin page gets a sidebar entry and where it sits; whether a built-in plugin can be allowed without the consent sheet (Daemon's own plugins should be on from first launch); whether a plugin can be heavy (Mission Control's views are 2,295 lines of GPUI) without cost, see `zeron.luau:359` (per-place build cost is measured).

### 4.2 R11b: plugin pages, proven by upstream's GitHub plugin

- `plugins-builtin/github` is a data-heavy built-in plugin with a full page: `zeron.page { id = "pulls", title, icon = "pull-request", build }` (`init.luau:99`) draws a pull-request board (`board.luau`, `pulls.luau`, `viewer.luau`, `card_row.luau`), "listed in the sidebar", with **the page's own side panel** where a pull request opens as a tab (`zeron.context("panel")`, `open_tab`). It also badges sidebar rows (`badge.luau`), adds panel rows (`panel_row.luau`) and fills Git's slots. This is the worked example for Mission Control, Automations and Workstreams pages: read it before designing them.
- A plugin is many files (`init.luau` is 109 lines; the rest are modules it requires), so a large page is fine structurally.
- The design system is granted to every plugin as a package: `host.package("ds", ds).grant_all_plugins(Capability::Package("ds"))` (`src/plugins/mod.rs:836`). Plugins use Zeron's real components.
- Built-ins live in `apps/zgx/plugins-builtin/` (`builtin_dir`, `mod.rs:858`). Daemon's go there as new folders.
- **Consent, still open:** `crates/engine/src/plugins/capability.rs:138` `inside_sandbox`: an install "of your own" is granted without asking only for in-sandbox permissions; anything in `OUTSIDE_SANDBOX` (commands, service, mcp, `ui.replace`, the account and send permissions) asks. Whether Zeron's built-ins skip the sheet was not found; grep `builtin` in `crates/engine/src/plugins/` (store, install). If they don't, Daemon adds a pre-grant for its own ids (one small engine hook).
- **Dev loop for free:** `ZERON_ZGX_DEV_PLUGINS=<folders>` loads plugin folders into a fixture window with everything granted and no engine (`mod.rs` `dev_plugins`). Useful for building Daemon's pages against stub data.

### 4.3 R2: how zgx draws a chat, and what that means for a Droid chat

- `apps/zgx/src/chat.rs` (8,176 lines) watches the engine's `WatchDocMessages` (the same doc the GPUI app reads) and republishes it to scripts as `chat.messages` in `ds/transcript`'s message shape, plus `chat.session` (`harness`, `model`, `effort`, `access`, `plan`, `running`, `context`, `ask`, `queue`, `todos`, `tasks`) and `chat.draft`.
- Part kinds the host emits: `text`, `reasoning`, `tool` (whose call kind is `exec`, `mcp`, `search`, `todo`, `visual`, `run`, `image`, or **`unknown`** with the tool's `name`), `interrupt`.
- Daemon added almost no new part kinds to the doc (`crates/doc/src/parts.rs` diff is id bookkeeping and a `MissionWorker` no-op). So **a Droid chat's transcript is standard parts and should draw in zgx's stock chat as it is.** Droid's tools arrive as `unknown` calls drawn by name.
- What is Droid-only therefore comes from elsewhere, not the transcript stream: the mission doc (`crates/doc/src/mission.rs`), the Droid session store (`crates/engine/src/droid_session.rs`, `proto/droid_session.rs`) and RPC watches. Those are exactly what the plugin proxy (4.1) carries. The GPUI cards built on them (spec review, lead cards, agent groups, branch choice, pinned message) need, per card, one of: a plugin node placed at `.message` or `#chat-composer`; a tool-name mapping in `chat.rs` (`:5433`-`:5591` is where `unknown` calls are titled); or a template file. Decide per card in the ledger.
- Subagents and side chats already have a zgx home: `screens/chat/lanes.luau` ("production's session_lanes.rs"), with `chat.open_lane` watching a second chat beside the open one, and spawn chips opening subagent tabs. The details card is off for now upstream (`chat_lanes_enabled` false). ADR 0004 (a Droid child session is a Zeron child chat) means Droid children should appear there with no extra work; verify in phase 1.

### 4.4 The placement rule (user-approved 2026-11-14: "go with this definition", no need to ask per piece)

This replaces 4.1's order of preference. For each Droid piece:

- **It adds something beside Zeron's UI → a Daemon plugin.** A card after a message, a banner over the composer, a chip in the header, a panel tab, a page.
- **It changes how one of Zeron's own pieces behaves or draws → not a plugin.** A plugin sees a message only as id, role and text, places one node per match, and can be switched off by the user: the wrong home for something the chat depends on. Then, in this order:
  1. **A small hook in Zeron's file**: add a named slot or element, or pass one more field through the host, and fill it from a Daemon plugin. A few lines in an upstream file.
  2. **A template file** (Daemon's own copy of the whole file), only when most of the file would differ anyway. The chat files (`screens/chat/session.luau`, `composer.luau`, `ds/transcript`) are the ones upstream changes most, so a copy goes stale on nearly every merge.
- Before either: **if Zeron v3 already does it, use Zeron's** (Q2).

Expected sorting, to be confirmed piece by piece in section 5 (expectation, not yet checked against zgx's code):

| Piece | Likely home | Why |
|---|---|---|
| Missions, Mission Control, Automations, Software Factory, Workstreams pages; worktrees, custom models, defaults settings | Plugin (pages, settings) | Same shape as the GitHub plugin's page |
| Roster, shared files, Ledger, listeners, PRs | Plugin (panel tabs) | Same shape as GitHub's panel tabs |
| Pinned message, workstream and composer banners, branch choice | Plugin | Additions around the composer or transcript |
| Lead cards, an agent's report drawn as that agent's message | Hook + plugin | Changes how a message draws; needs per-message data plugins don't get |
| Agent groups | Hook in `src/chat.rs` (corrected, see 5.5) | zgx folds transcript entries in the Rust host; no agent-group fold exists |
| Spec review | Check Zeron's first | zgx has review comments on files and the composer (`chat/comments.luau`, `files/comments.luau`, `zeron.compose_comment`) |
| Autonomy picker, mode defaults | Hook | Inside Zeron's composer pickers, which already carry `access` and `plan` |
| Queue and steer | Zeron's own | zgx has its own queue (`chat.queue`, `chat/held.luau`) |
| Rewind, compress, handoff note, create skill, loops, search | Unknown | Not looked at yet |

### 4.5 Built-in plugin consent (answers 4.2's open item)

Zeron's own plugins need no consent sheet. `crates/engine/src/plugins/scan.rs:312` `builtin_entry`: "allowed exactly what its manifest asks (a new version's asks come with it), on unless you turned it off, its author Zeron". The app tells the engine its folder with `SetBuiltinPlugins` (`crates/engine/src/plugins/mod.rs:1742`); a built-in's id is reserved (`lifecycle.rs:257`) and it updates only with the app. So **a folder in `apps/zgx/plugins-builtin/` is on from first launch with every permission it asks, out-of-sandbox ones included (service, commands, a new `droid` permission).** No engine hook needed. The user can still turn one off on the Plugins page; whether Daemon's should be un-turn-off-able is a later, small question.

### 4.6 R10: upstream's ACP path against Daemon's Droid driver

- Upstream's `crates/harness/src/acp/mod.rs` (8,317 lines) is a generic Agent Client Protocol client: `initialize`, `session/new` or `session/load`, `session/prompt` per turn, `session/update` mapped to `AgentEvent`s, permission requests, steering, `session/cancel`. Chat only: nothing for missions, workstreams, child sessions, automations or Droid's daemon.
- Its own header says it is "KEPT ONLY for agents built ground-up on ACP" (Grok, Devin, Hermes, fx, Antigravity), and that Pi, Claude, Codex and Cursor moved to **native drivers** "after adapter-mediated ACP kept manufacturing done-status bugs the native wires don't have". Droid appears only as a registry agent with sign-in workarounds.
- **Recommendation: keep Daemon's native driver whole; take nothing from the ACP path.** Upstream's own direction is native drivers, and Daemon's is the only one that speaks to `droid daemon`. "Best of both" reduces to one merge-time check: that Daemon's driver implements whatever the `Harness` and `TurnControl` traits gained upstream since `3a6c7aa3` (`stop_turn`, steering mailbox, background waits), so a Droid chat behaves like the other native harnesses in zgx's stock chat.

### 4.7 What zgx's chat already has (keyword and host-action survey)

Host calls scripts can make: `chat.{open, open_lane, send, interrupt, respond, configure, queue, queue_edit, queue_finish, retry, stop_task, stop_waiting, remove_held, question_back, refs, catalog}` and `sessions.{create, fork, rename, delete, link, seen, sleep, collapse, places, …}`.

| Daemon piece (GPUI file) | In zgx | Consequence |
|---|---|---|
| Queue, steer (`harness/droid_queue.rs`, `queue.rs`) | Yes: `chat.queue*`, steer in `composer.luau` and `asks.luau`, held sends | Use Zeron's; check Droid's driver feeds it |
| Fork (`shell/droid_rewind.rs` does rewind and fork) | Fork yes (`sessions.fork`, lanes); **rewind: nothing** | Rewind is Droid-only: plugin menu item + host call |
| Compress (`shell/droid_compress.rs`) | Compaction is drawn in `session.luau` and `chat.rs` | Check whether a manual compact action exists; else a plugin command |
| Children, subagents (`shell/droid_children.rs`, `droid_subagents.rs`) | Yes: lanes, side chats, subagent tabs | Use Zeron's |
| Todos, background tasks (`harness/background_tasks.rs`, `progress_view.rs`) | Yes: `chat.session.todos`, `.tasks`, `chat.stop_task` | Use Zeron's |
| Skills, slash commands (`harness/commands.rs`, `create_skill.rs`) | Yes: `completions.luau`, `invocations.luau`, `zeron_commands.luau` | Re-check each Droid command against deviation 33 |
| Pin, rename, archive | Yes | Use Zeron's |
| Context usage, cache row | Usage in composer and lane tab | Compare with Daemon's cache-% row |
| Worktrees (`harness/worktrees_page.rs`, `worktree_rules.rs`, `shell/workstream_branch.rs`) | Worktree shown in composer and lanes; no worktrees page seen | Page is a plugin; branch choice per 4.4 |
| Folder trust (`harness/folder_trust.rs`) | `trust` appears in `chat.rs`, `sessions.rs`, `chat/init.luau` | Read before porting |
| Automations, schedules | **Nothing** | Plugin page, whole feature |
| Custom models, OpenCode Go/Zen (`custom_models_page.rs`, `custom_model_form.rs`, `go_usage_ring.rs`) | **Nothing**; Providers settings page exists | Plugin settings page; ring is a plugin node at `#chat-composer` |
| Handoff note, loops/goal, session search (`droid_handoff_note.rs`, `droid_loops.rs`, `droid_search.rs`) | **Nothing** by these names; chat has `find.luau` (in-chat find) | Plugin pieces; check search against the command palette |

"Yes" means the name appears in zgx's chat code; behaviour has not been compared with Daemon's yet. That comparison is R8.

### 4.8 R6: engine and sign-in (first pass)

- `apps/zgx/src/engine/manager.rs` is "the one place that starts, restarts and refuses engines". Two modes:
  - **`beta` feature** (how Zeron ships zgx as the app): manages the app's own engine as the GPUI app does (`crates/engine/src/managed.rs`, `crates/launch`), data in `ZERON_DATA_DIR` or `~/.zeron` (`%LOCALAPPDATA%\Zeron` on Windows), port `ZERON_IPC_PORT` or 27654 (27655 is "Zeron v3's on Windows"). Production sign-in only.
  - **Development builds**: a staging engine on port 27871 with data in `~/.zeron-staging`, started from `target/debug/zeron-engine`; the production port and data dir are refused unless `ZERON_ZGX_ENGINE_PRODUCTION=1`.
  - Overrides: `ZERON_ZGX_ENGINE_PORT`, `_DATA`, `_BIN`, `_HOME`, `_SPAWN=0`, `ZERON_ZGX_ENV=production`, `ZERON_ZGX_EDGE`.
- **For Daemon:** build with `beta` (or a Daemon feature beside it) so the app manages Daemon's own engine and data dir. To do: find where Daemon's GPUI build names its data dir and port today (crates/cli paths, `crates/launch`) and where `manager.rs` hard-codes Zeron's, so the two agree. For a first run in phase 1, the env overrides are enough: point `ZERON_ZGX_ENGINE_BIN` at Daemon's engine and `_DATA`/`_PORT` at Daemon's.
- **No account works upstream already.** `main.rs:612`: a launch "without an account opens the main window too: it works without one"; `main.rs:1411`: "Setup finished without an account opens the main window". ARCHITECTURE.md's `WorkspaceScope::Local` is the store for it. So Q6 (skip intro and sign-in, local profile) is choosing an existing path at launch, not building one. To do: read `main.rs:600-640` for what decides intro vs setup vs main, and make Daemon's launch go straight to main.
- Debug-build caveat from memory entry `zgx-wait-for-windows`: zgx needed one line for `HarnessId::Droid` in `apps/zgx/src/updates.rs` (already in Daemon's tree); upstream changed that file by 5 lines since, so expect a trivial conflict.

### 4.9 R5: zgx's shell against Daemon's harness-mode layout

**zgx's shell** (`ui/screens/shell/init.luau`, 715 lines):

- Sidebar to the window's top (`ds/sidebar.luau`, 5,283 lines): New chat and search, pinned sessions, each project's sessions under it, your own sections, drag and drop, two densities, the user at the foot. A row's leading slot says which agent; its corner says its state (working ring, question, approval, failure, unseen) or its age; under the pointer the corner is the archive button.
- Page beside it by route (`route.luau`): only `home`, `session/:id`, `settings/:page`, plus plugin pages. One composer travels between a new chat and a session.
- Top bar: session tabs (`session_tabs.luau`), one per chat or per split of up to 6 chats.
- Right panel per session (`panel/init.luau`): tabs of files, terminals, browser, previews, and plugin tabs; an empty page offering what can open; "+".
- **Declared plugin hooks:** `shell.sidebar`, `sidebar.actions`, `rail.actions`, `titlebar.actions`, `shell.page`, `shell.files`, `settings.nav`, `settings.page`, and the slots `shell.page` and `settings.nav`. Each shell part is its own module "so a trusted plugin can replace one whole".
- Keys already taken: ⌘N, ⌘K, ⌘, , ⇧⌘P, ⌘B, ⌘R, ⌘1–9, ⌃Tab, ⌘⇧A, ⌘E, ⌘J, ⌘/, ⌘U, ⌘W, ⌘[ ⌘].

**Daemon's harness mode** (`docs/design/harness-mode.md`, then ADR 0003):

- A second mode with its own toggle. "The split is the harness": Droid chats show only in harness mode, every other harness only in Zeron mode; sidebar, archive, palette, model picker and MCP spawn targets are all filtered by mode.
- Sidebar: Zeron's, plus footer/nav entries for Missions, Mission Control, Automations, Workstreams; a Workstreams section of lead rows.
- Right pane: Zeron's, plus Mission, Agents (roster), PRs, Automations, shared files, Ledger tabs.

**History worth knowing:** the 2026-11-01 design said "Zeron's design language first: where Zeron already has a pattern, it wins". ADR 0003 (2026-11-03) reversed it: Factory's app decides layout. The user's Q2 answer (2026-11-14) moves back toward the first: Zeron's where it already does the job, mockup and decide where it doesn't. **ADR 0003 and AGENTS.md's "Native, not a wrapper" section need a superseding ADR** when the plan is approved; draft it, don't edit them silently.

**What follows for zgx:**

| Harness-mode piece | zgx | Placement (4.4) |
|---|---|---|
| Mode toggle, per-mode selection memory, `Mode::admits` filters | No modes | Dropped. **Consequence: Droid chats sit in the same sidebar as other harnesses' chats.** This follows from the user's "Droid as an ordinary harness" (Q1); confirm once, since it reverses the old "full decoupling" principle. The sidebar's own filter (`zeron.sidebar.filter`, statuses and by) could offer "Droid only" if wanted. |
| Sidebar nav entries (Missions, Mission Control, Automations) | `zeron.page` lists a page in the sidebar | Plugin |
| Workstreams section with lead rows, flag mark, corner state, hover roster | Hook `shell.sidebar`; rows are `ds/session_row`; corner states already exist for question, approval, working | Plugin at `shell.sidebar`; reuse `ds/session_row`. Whether leads then leave the plain list needs a filter hook: check |
| Right-pane tabs (Agents, PRs, Automations, Mission, shared files, Ledger) | `panel.tabs` | Plugin |
| Lead's ··· menu items (Workstream settings…) | `zeron.menu`, `titlebar.actions` | Plugin |
| New Workstream dialog, setting-up steps in the composer's place | Dialogs are ds components; composer replacement is a change to Zeron's piece | Dialog: plugin. Setting-up state: hook at `#chat-composer` |
| Pages (Missions list, Mission Control, Automations, Software Factory) | `shell.page` slot, plugin page with its own panel | Plugin |
| Droid-only model picker tab | `chat.catalog` gives harnesses and models from the engine | Zeron's; Droid is one more harness tab |
| Split view of up to 6 chats | New in zgx, nothing like it in GPUI harness mode | Free gain: a lead beside its agents. Consider for workstreams in the mockups |

