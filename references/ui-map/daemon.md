# Daemon (harness mode): the frontend, mapped

Daemon is Zeron's GPUI app (`crates/ui`) with harness mode on top. Labels as in `factory.md`: **Code**, **Shot** (seen on the user's 2026-11-04 screenshots), **Inferred**.

---

## 1. Design tokens (Zeron)

**Code** (`crates/ui/src/theme.rs:785-846`, palette `crates/theme/src/builtins.rs` "zeron-dark", type `crates/ui/src/typography.rs`).

| Group | Values |
|---|---|
| Font | Geist / Geist Mono (same family as Factory). Sizes in `ui_rems(px)`, scaled by the user's font-size setting. Composer input 14px / 22.75 line. Code 12.5px, terminal 13px. |
| Space | 4, 8, 12, 16 (`SPACE_XS…LG`); many one-off px values in components. |
| Radius | control **6**, panel **10**, message bubble **16**, composer **26** (a pill). Rounder than Factory (2 / 4). |
| Heights | titlebar 38 (+4 top pad), panel header 44, status strip 24, composer actions row 42. |
| Surface | **Frosted glass**: the shell tint at 80% alpha over the blurred desktop (Windows Acrylic). Factory is opaque. |
| Motion | Zeron's motion module (springs and fades, e.g. the docked composer, sidebar fades). Factory is 100ms ease-out. |

**Zeron Dark palette**: background `#060606`, shell `#0d0d0d`, card `#0e0e0e`, raised `#343438`, text `#e8e8ea` / muted `#a9a9ae` / faint `#85858a`, **accent violet `#8b7cf6`**, danger `#f87171`, warning `#facc15`, success `#34d399`. Neutral grey; Factory's is warm and its accent orange.

---

## 2. App shell

**Code** (`crates/ui/src/settings.rs:38-60`, `shell.rs`). **Shot.**

```
┌ titlebar 38px: sidebar toggle · back · forward · mode toggle · new │ chat title │ right-pane tabs · + · window ┐
│ sidebar          │ conversation (min 300)                        │ right pane                               │
│ default 282      │  transcript (width setting), fade at bottom   │ default 520, min 360                     │
│ 268-400          │  status strip 24 · composer (max 768, pill)   │ surface tabs live in the titlebar        │
│ glass            │  terminal docks at the bottom (default 280)   │                                          │
└──────────────────┴───────────────────────────────────────────────┴──────────────────────────────────────────┘
```
- A files panel (286, 220-440) can dock beside the conversation. The terminal is a bottom dock, not a right-pane tab.
- The right pane's tabs sit in the window titlebar (**Shot**: "Subagents · Inspect su… · Analyze c…", and "Workstre… · +").

---

## 3. Sidebar

**Code** (`shell.rs:1189-1290`, `render_chat_row` :9046). **Shot.**

1. Titlebar cluster above it (toggle, back, forward, Daemon's mode toggle, new session).
2. **Harness nav rows**: All projects, **Missions**, **Workstreams**, **Automations** (each opens a list page).
3. **Sessions** header (collapsible), then Zeron's chat list, with Zeron's custom sections and pins.
4. Footer: device ("Local"), voice, git, settings (28px buttons).

**Row**: compact **29px** (same as Factory), regular rows taller with branch / PR lines.
- Left: status (a 6px dot, a spinner while working, a check when done; 13px slot), then the harness glyph (a 13px letter badge, "D" Droid, "H" …).
- Title, then the relative time (11px muted) at the right.
- Hover swaps the corner for an Archive button. Holding the jump modifier shows "Ctrl+9" hints.
- Workstream leads, missions and Droid chats are all ordinary chat rows. Agents, workers and subagents have no rows. With a Mission 1.0 chat open, the sidebar instead lists the mission's sessions (`render_mission_sidebar`).

---

## 4. The chat page (every Droid chat)

**Code** (`shell.rs` `render_main`, `composer.rs`). **Shot.**
- Transcript centred, width from settings. User messages are right-aligned bubbles (radius 16); assistant text is plain. Collapsible rows "Thought process", "Called N tools", "Started N agents". The working line: a spinner, "Zeroning…", elapsed seconds. A "Scroll to bottom" pill.
- **Composer**: a pill (radius 26, max 768) with attach (paperclip), placeholder "Do anything…", chips **High Autonomy** (Factory's autonomy control, rank 22), model ("Gemini 3.8 Flash"), effort ("High"), and a round send button. Below it a status strip: folder ("Local checkout"), branch, context and usage rings ("19%", "14%").
- Above it: the queue, Factory's question card and permission card, the lead's attention card (a bordered card: icon, "Question Asker", "Has 1 question for you", "View Agent").
- **Right pane surfaces** (`RightSurface`, `shell.rs:893`): Picker, File, Browser, Diff, Terminal, Subagent (a read-only transcript), Side chat, Pull request, and one **Mission** slot that is, by chat kind: Mission Control (1.0), the **Workstream** tab (2.0), or the **Subagents** panel (plain Droid chat).

---

## 5. Workstreams

**Code** (`shell/mission_v2_view.rs`, `harness/roster.rs`, `shell/workstream_banners.rs`). **Shot.**
- A workstream is its lead's chat. The right pane's "Workstream" tab has sub-tabs **Agents · PRs**, a summary ("1 agent"), a **Lead** row, then group headings ("Waiting on you · 1"), then rows: a 6px dot, name 13px, attention 11.5px faint ("Has 1 question for you"), age, rounded 8 with glass hover. **Workstream settings** at the bottom.
- **Agent view**: picking an agent replaces the conversation column (no tabs). It shows the agent's transcript, a footer bar ("… asked you a question: answer it below." · Stop · Rename · Archive · **Back to the lead**) and, since 4c2b580d, the composer. Messages go through the lead's run (`MessageWorker`).

## 6. Missions 1.0
- A mission is its orchestrator's chat; Mission Control is the right pane's Mission tab. A worker replaces the conversation column (`render_mission_worker`). The sidebar lists the mission's sessions while it's open.
- **Missions page** (`Route::Missions`, `mission_control/page.rs`): the list of missions.

## 7. Other pages
- **Workstreams page** (`workstreams_page.rs`): every workstream, its agents and what they're doing; a row opens the lead's chat.
- **Automations page** (`shell/automations_page.rs`): a status table with Run now, Pause, Resume and Delete.
- **Droid sessions** search lives in Zeron's command palette. No Inbox, no All Sessions page, no Software Factory.
- Settings → Droid: session defaults, the mission orchestrator model.
