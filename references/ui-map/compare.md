# Factory vs Daemon, screen by screen

Read with `factory.md` and `daemon.md`. AGENTS.md splits the decision: **structure** (what's on screen, where, how it behaves, what it says) follows Factory; **look** (colour, type, radius, glass, motion) stays Zeron. Rows marked "to confirm" wait on screenshots.

## Look: keep Zeron, map Factory's tokens onto it

| Factory | Daemon keeps | Note |
|---|---|---|
| Opaque warm near-black (`#060505`, sidebar `#0c0b0a`) | Zeron frosted glass, neutral greys | Different feel by design; no change. |
| Orange accent `#ff5a00` | Violet `#8b7cf6` | Factory's accent marks focus, notification dots, highlights; use Zeron's accent in the same places. |
| Radius 2 / 4px | 6 / 10 / 16 / 26 | Zeron's rounder shapes stay. |
| 12px base text, 400/500 weights | Zeron's scale (13-14px body) | Keep Zeron's; keep Factory's *hierarchy* (title vs meta vs tertiary). |
| 100ms ease-out, instant hover | Zeron's motion | Keep Zeron's. |
| Status colours: success / warning / error / PR merged / PR neutral | Zeron's success / warning / danger + accent | Map one to one. |

## Structure: where Daemon differs

| Area | Factory | Daemon | Size of the gap |
|---|---|---|---|
| **Unit** | Every kind is a session on one page (`o7e`) | Zeron chat; agents, workers, subagents each have a one-off viewer | Root of most gaps |
| **Sidebar nav** | New Session, Home, Inbox, All Sessions, Mission Control, Software Factory, Automations, Customize, Code Review, Search; hideable into More | All projects, Missions, Workstreams, Automations | Different set and names |
| **Sidebar sections** | Pinned, **Workstreams** (with New Workstream), Recent; group / sort / filter; saved views | Sessions list with Zeron's sections and pins | No Workstreams section, no filters |
| **Sidebar row** | 29px; mark, title, time; hover actions; Mission workers nested 12px | 29px; status, harness glyph, title, time; hover Archive | Close; Daemon lacks nested workers in the main list and the row menu items (Tile, Mark unread, Settings, Move to section…) |
| **Session right pane** | Tool tabs (Changes, Files, Terminal, Browser, Side chat, Artifacts, Computer, PR, Plan, Subagents) at 45% | Zeron surfaces at 520px; terminal is a bottom dock; one overloaded "Mission" tab | Different tool set and placement |
| **Workstream center** | Tabs: lead, each opened agent, PRs; each a full session | One column, swapped for the agent view; no tabs | Big |
| **Workstream right pane** | Agents, Files, Terminal, PRs, Automations, Browser, Progress | Workstream tab with Agents · PRs | Missing tools |
| **Agent view** | Full session: own composer to the agent, questions and permissions, "Back to workstream: {name}" | Transcript, footer bar ("Back to the lead"), composer via the lead's run | Big |
| **Subagent** | A full session that replaces the center, under the breadcrumb "Parent › 🤖 Explorer: title", with its own working composer; the Subagents tab stays open on the right (shot `27`) | Read-only transcript tab in the right pane | Big |
| **Ask-you cards** | Permission and question share one card that **replaces the composer**: numbered options, "Or type your own answer…", Cancel / Submit (shots `21`, `23`) | Zeron's question card above the composer | Check against shots |
| **Spec** | A spec card in the transcript ("Not reviewed", "Open in"); a Plan tab on the right with Autonomy, Keep iterating, Approve Spec (shot `22`) | A question card (rank 40 open) | Rank 40 |
| **Mission Control** | A page: table Title / Repository / Computer / Progress / Created, filters | Missions page plus the Mission tab | To confirm |
| **Mission worker** | A session under the mission, locks "Pause to send messages" | Column override | Medium |
| **Composer** | +menu (attach, shortcuts, mode), mode chip, Autonomy, Model, Reasoning slider, Skills, voice, send/stop | Pill with attach, Autonomy, model, effort, send; status strip below | Close; check the + menu, Skills chip, mode chip |
| **Inbox** | Cross-session queue + reader, answer questions there | None | Missing (backend need unknown) |
| **All Sessions** | Filterable table of every kind | Command-palette search | Missing |
| **Automations** | List, templates, new, detail | Status table | Rank 41 |
| **Software Factory** | Pages + its own session kind | None | Rank 50 |

## Next
1. Confirm the "to confirm" rows on Factory screenshots, and add Daemon screenshots of the same screens.
2. Agree the shape of one harness session view (center tabs, kind-specific right-pane tools, breadcrumb), since agents, workers, subagents and the workstream all hang on it.
