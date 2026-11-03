# Harness mode (Droid)

Status: agreed 2026-11-01; P1 built. Covers the whole mode; P1 is specified
in full, P2–P4 in outline.

**Superseded on 2026-11-03 by `docs/adr/0003-harness-mode-rebuilds-the-factory-app.md`.**
The rule below that "Zeron's pattern wins" no longer holds: the Factory
desktop app decides both layout and behaviour, and Zeron supplies only the
design language and whatever primitives fit.

## Why

Daemon has two jobs: Zeron's multi-harness orchestration, and a home for
Droid, the user's own harness. Putting Droid's concepts (missions, workers,
milestones, later workstreams) into Zeron's screens means hooks all over
files zeron upstream keeps changing, and a layout built for one chat per
column. Harness mode gives Droid its own screens over the same foundations.

## Principles

1. **Two views of one store.** Engine runs, chat docs, sync, the Droid driver
   and the mission data model are shared. Each mode chooses which sessions it
   shows and how. Nothing is migrated or duplicated.
2. **The split is the harness.** Droid is usable only in harness mode, so a
   chat belongs to harness mode exactly when its harness is Droid. No new
   field, nothing to keep in sync.
3. **Full decoupling in the UI, none in the data.** Neither mode lists,
   searches, jumps to or offers the other's sessions or harness. Models can
   still read across (chat mentions, Zeron's MCP tools), because storage is
   shared.
4. **Zeron's design language first.** Where Zeron already has a pattern, it
   wins: the project switcher on top with sessions filling the sidebar, the
   model picker, transcript, composer, right-pane tabs, the session and
   lanes cards, pages reached like Pull Requests. Factory's app fills only
   the gaps Zeron has no answer for (missions, workers, milestones), adapted
   to where Zeron would put them, and taken over outright only where it is
   clearly better. Drawn with Zeron's theme, type and surfaces (frost for
   floating, opaque for pages).
5. **Reuse order.** Call Zeron's component as is → wrap it with a parameter →
   copy-and-edit, only when the best end result shares most of its lines
   with Zeron's (self-contained presentation code only, never logic zeron
   keeps changing) → write new.
6. **Minimal hooks.** Zeron-side edits are limited to the mode switch, the
   filters, one render branch and one right-pane tab kind. Everything else
   lives in `harness_mode.rs`, `shell/mode_switch.rs` and
   `mission_control/`.

## Layout

```
Window: Zeron's titlebar + chrome (mode toggle beside back/forward)
├─ Zeron mode    Zeron's screens, exactly upstream behaviour
└─ Harness mode  crates/ui/src/harness/
   ├─ Sidebar    Zeron's: project switcher on top, the project's sessions
   │             below; footer icons add Missions (later Workstreams…)
   ├─ Center     chat column (Zeron's transcript + composer, reused)
   │             | pages (Missions…)
   ├─ Right pane Zeron's right pane (changes, files, terminal, browser)
   │             + a Mission tab (header, models, features, log, workers)
   └─ Pages      Missions (P2); later Workstreams, Droids, Automations
```

## P1: decouple and the empty harness shell

### Mode

- `AppState::mode: Mode { Zeron, Harness }`, persisted in UI settings.
- `Mode::admits(chat)`: Harness ⇔ `config.harness == Droid`. A chat with no
  config yet (mid-creation) follows the mode that created it.
- **Each mode remembers its own selection** (selected chat, space/draft), so
  switching returns you to where you were in that mode.
- Toggle: a titlebar button beside back/forward (Droid mark in harness mode,
  Zeron mark in Zeron mode) plus a shortcut (proposed `ctrl+shift+m`, editable
  like Zeron's other shortcuts).

### Filters (the decoupling)

| Place | Zeron mode | Harness mode |
|---|---|---|
| Sidebar sessions, pins, jump keys ⌘1–9, hints | non-Droid chats | Droid chats |
| Archived list | non-Droid | Droid |
| Command palette / thread search | non-Droid | Droid |
| Model picker harness tabs and models | every harness but Droid | Droid only (its one tab) |
| Zeron MCP spawn targets | every harness but Droid | n/a |
| Notifications click-through | switches mode to the chat's mode | same |

Main point: `AppState::visible_chats()` already feeds the sidebar, jump
keys and hints, so one filter there covers most of the table.

### Retired from Zeron mode

The mission switch in the access popover, the Mission Control overlay and
its Ctrl+T, the session-card row and the ⛬ sidebar mark only ever showed for
Droid chats, so they left Zeron mode with Droid. P3 replaces them inside
harness mode. `/missions` is gone (composer back to upstream); its listing
logic (`mission_control/missions.rs`) feeds P2's Missions page. The data
model, doc storage, engine routing, RPCs and driver stay as they are.

### Where the code lives (P1)

- `crates/ui/src/harness_mode.rs`: `Mode` (`admits`, `offers`).
- `crates/ui/src/shell/mode_switch.rs`: toggle, parking/restoring each
  mode's chat, project filter and back/forward history, the titlebar button.
- Hooks: `AppState::mode` + `listed` (sidebar, jump keys, archived shelf,
  palette), `Pickers::offered_in` + `effective_harness`, Settings → Archived,
  `UiSettings::harness_mode`, `ShortcutId::ToggleHarnessMode`, MCP
  `delegable` (list_harnesses, create_chat), the canvas mark.

### Harness shell (P1 scope)

- Sidebar: Zeron's own sidebar, project switcher on top and the selected
  project's sessions filling it; only Droid sessions are listed. Projects
  are shared (any project can run Droid).
- Center: Zeron's chat column unchanged: transcript, composer, approvals,
  questions. New-session canvas = Zeron's, harness fixed to Droid.
- Composer: Droid models only; access and Plan as today. Mission's place is
  P3 (its own chip, like Factory's "Mission Mode").
- Right pane: Zeron's as is.

**Done when:** Zeron mode looks and behaves like upstream apart from the toggle;
harness mode runs normal Droid chats end to end; switching modes keeps
each one's selection; no Droid anywhere in Zeron mode.

## P2: Missions page

A page in harness mode (sidebar entry "Missions"), modelled on Factory's
Mission Control page, drawn like Zeron's Pull Requests page: title + one-line
explainer, New Mission button, tabs All / Running / Paused / Completed, table
Title · Folder · Device · Progress (bar + n/m) · Created. Rows open the
mission chat; missions found on disk without a chat resume into one.
Sources: Zeron's mission chats + `ListMissions` per device.

Built (`mission_control/page.rs`, `shell/missions_page.rs`): `Route::Missions`
and its history entry; the entry is a footer icon beside Pull requests, shown
in harness mode only. Laid out like Settings → Archived (header, subtitle,
actions, card rows) with the Pull Requests page's segmented tabs. Running =
every state but Paused and Completed. Devices read: this one and every device
with a project; unreachable ones are named under the list. New mission opens
the canvas and enters Mission mode (onboarding/readiness as before).

## P3: mission workspace

- **Sidebar inside a mission:** "← Missions", Orchestrator, then workers
  grouped by milestone (Worker #n / Validator #n · title · status · age),
  empty future milestones shown greyed.
- **Header (center top):** MISSION · folder, title, Time / Progress / Usage,
  state + progress bar + pause/resume.
- **Center:** orchestrator chat; a worker's full live transcript with its
  assignment pinned at the top and, at the bottom, a steer box while it runs
  or "Worker finished. Return to the orchestrator" once done; feature detail
  (milestone, status, description, preconditions, expected behaviour,
  fulfills, worker sessions) with "Back to chat".
- **Right pane Mission tab:** models (Orchestrator = chat model, Worker,
  Validator; skip scrutiny / user testing), features grouped by milestone
  (click → detail), progress log in plain words ("Worker #8 completed
  Calculator css themes and styling", failures with their reason).
- **Composer:** Mission Mode chip; entering it shows the onboarding +
  readiness modal (already built) and runs Droid's flow.
- **Worker transcripts:** live via the relay (deploy the new Droid build to
  `~/bin`, with the user's OK) plus loading past workers from their session
  files on disk.

## P4

Keys (Ctrl+T toggles the Mission tab; arrows/Enter in lists; Esc back to
chat), polish, UI tests, release build. Later pages: Workstreams, Droids,
Automations.

## Where Factory's pieces land in Zeron's structure

| Factory | Harness mode (Zeron's pattern it follows) |
|---|---|
| Sidebar nav "Mission Control" page | Missions page, entered like Pull Requests (sidebar footer icon); Workstreams later the same way |
| "Back to App" sidebar showing the mission's sessions | Sidebar stays sessions of the selected project; the mission's orchestrator + workers live in the lanes card (as subagents do), grouped by milestone |
| Worker transcript in the center | Right-pane tab (Zeron's subagent tab), with the assignment pinned and the steer box / "Return to the orchestrator" footer |
| Mission header above the chat (path, title, time, progress, pause) | Top of the Mission tab; the chat column stays Zeron's |
| Right panel (models, features, progress log) | Mission tab in Zeron's right pane, beside changes/files/terminal/browser |
| Feature detail in the center | Drill-in inside the Mission tab ("← Features") |
| "Mission Mode" composer chip | Composer chip in Zeron's chip row |

## Decided

1. Mode shortcut `ctrl+shift+m`.
2. Notifications for the other mode's chats switch modes on click.
3. New-session canvas in harness mode: Zeron's canvas with a Droid mark.
