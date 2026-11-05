# Workstream parity: what Daemon has, and what it needs to be feature complete (2026-11-05)

This list compares harness mode's Workstreams with the Factory desktop app in general, not for any one workflow. Terms follow `GLOSSARY.md`. Tiers (XS to XL) follow `factory-parity-ranking.md`.

**Sources:** R = `renderer-index.js`, I = `i18n-en.js` (both in `references/re/factory-re/extracted/pretty/`), Droid = `droid/`.

**How far to trust this list:**

- It comes from reading code and searching strings. Nobody ran Factory's app to make it, and nobody has walked its screens one by one, so a screen could still be missing.
- "Built" means the code exists. `references/ui-map/checklist.md` §2 has not been run live on Windows.
- It reflects commit `a753c8bb`. The first pass read features. A second pass checked every English string Factory ships for a workstream screen against Daemon's code (`workstream-parity-sweep.md`) and found items 21-31.
- Neither pass used REA. Its run on Droid's bundle timed out, so the Droid study read the recovered TypeScript instead (`Documents/Reverse ENgineer/droid-re/notes/rea/README.md`). The Factory study has only grep notes. Factory's fuses turn off Node's inspector and lock the app to its signed `app.asar` (REA `inspect_electron_fuses`, 2026-11-05), so a live walk would have to go through Chromium's remote-debugging port, which no one has tried yet.

## The short version

The core is built: a lead, its agents, their sessions, the roster, the lead's chat, the sidebar section, settings, PRs and automations.

Four large areas are still missing, and the second and third depend on the first:

1. **Shared folder and Files tab.** Nothing else on this list blocks as much: Ledger and listeners can't run without it.
2. **Ledger**, with `/migrate` and the Progress tab.
3. **Listeners**, including their setup and triage screens.
4. **Spec review.** Factory's Plan tab isn't built (it's independent of the shared folder).

## Built

| Feature | Daemon | Factory source |
|---|---|---|
| Lead and agents, each its own session on Droid's daemon | `crates/harness/src/droid/`, ADR 0004 | R:903709 (`xdu`) |
| Lead's tools: spawn, message, list, interrupt, rename, archive agents | Droid's own | `droid/packages/droid-core/src/tools/definitions/mission-v2/` |
| An agent's questions and permissions answered in its own chat | rank 37 | I:3461-3462 |
| Agents tab: groups, status rule, attention line, unread dot, age, in-flight "New agent" rows, step line, search, keys, PR badge | `harness/roster.rs` | R:864300-864501 (`hYd`, `rLo`, `gYd`, `aLo`) |
| Lead's chat: attention card, agents-working line, folded agent calls, folded agent reports, "From workstream orchestrator" block | `harness/lead_cards.rs`, `harness/agent_group.rs` | `nHa` R:390320, `iHa` |
| Sidebar's Workstreams section with New Workstream | `shell/workstreams_section.rs` | R:1000438 |
| Workstream settings: Name, orchestrator and agent models and reasoning | `harness/workstream_settings.rs` | I:16319-16336 |
| PRs tab | `harness/workstream_prs.rs` | I:3222-3224 |
| Automations tab | `automations/pane.rs` | R:562799-567000 |
| Rename and archive a workstream; archive and stop an agent | ranks 15, 32 | I:2957, I:3082 |
| Readiness check | rank 12 | `daemon.inspect_mission_readiness` |
| Reopening closed tabs from the right pane's launcher | `shell/harness_tab_launcher.rs` | R:784890-784909, I:3697 |

Terminal and Browser come from Zeron's own panes rather than Factory's workstream versions (I:3704-3712). No one has compared the two yet.

## State, 2026-11-05

Built, not committed, waiting for the user's test in the app: shared folder (1), Files tab with upload, download, tree and keys (2), Ledger with `/migrate` (3), the Migration tab (4), listener screens and origin marks (7, 29), the Plan tab (8), Delete's dialog in the Automations tab (20), and the small items 13, 21-27, 30, 31. Where these differ from Factory: deviations 79-89.

Held by the user's decision, not built: PR auto-fix (9), side-by-side tiles (10), Inbox (11), PR live status (28).

Not built, and the user's "do the rest" covers them:

- **Branch choice (12) and worktree settings (18).** New Workstream has only a label and a worktree toggle. Factory's selector switches the folder's real checkout, with active-session warnings and a resolution dialog (`checkoutGitBranch`, R:844870), and creates branches. Its worktree options include copy or existing branch and setup profiles (`KOo`, R:849276). These two are one job, larger than the tiers below say.
- **Workstream symbol (16).** 30 symbols kept in the session's metadata (`metadata.symbol`, R:200395), and shown wherever a workstream appears.
- **Workstream Defaults page (17).**
- **Session menu (19).** Fork is on the session card, not in the menu. Mark as Unread needs an unread state on chats, which Zeron's sidebar doesn't have. Open in New Window needs a second window with its own selection, and Zeron has one main window.
- **Welcome card and first-run intro (14, 15).** Waiting on the wording decision below.

## Missing: large

| # | Feature | What Factory has | What it needs in Daemon | Tier |
|---|---|---|---|---|
| 1 | **Shared folder** | A document space all of a workstream's sessions share, reached through `droid space` (`droid/src/services/space-sync/`) | A local Context API (`/api/context`, about 18 routes, including the `auto` merge) and `missions_v2` on, which deviation 10 keeps off today. Hosted Factory doesn't serve it, and airgap blocks it. | XL |
| 2 | **Files tab** | Browse, search, filter, upload and replace files; empty and turned-off states (I:16130-16262) | The shared folder (1), then a new tab | L |
| 3 | **Ledger** | The lead agrees an outcome with you, then proves it: `ledger/promise.md`, `plan.md`, `validation-strategy.md`, `evidence/`, `progress.json` (`droid/builtin-skills/mission-ledger/SKILL.md`). `/migrate` turns it on (`mission_ledger` flag). | The shared folder (1) and the flag | M after 1 |
| 4 | **Progress tab** | Labelled "Migration": documents, estimate, timeline, agents per step, and its loading, empty, unreadable and unavailable states (I:16369-16399) | Ledger (3), then a new tab | L |
| 5 | **Listeners** | A permanent agent that polls a source, triages what it finds and hands it to the lead (`droid/builtin-skills/listener/SKILL.md`, `CreateListener`) | The shared folder (1), the `listeners` flag, delivery into a session (6) and something to poll. Most of Factory's sources sign in through connectors (rank 49). | L after 1 |
| 6 | **Automations delivered into a session** | A lead's automation runs inside its session, which is also how listeners poll (`deliverToSessionId`) | **Committed in `5c1e8ed4`:** airgap now accepts the session `HEARTBEAT.md` names, and the flag is pinned (`shared-session-delivery.ts`, `feature-flags/src/service.ts`). Still needs a live run. | S |
| 7 | **Listener screens** | Setup card (data sources, Open skills, Open listener agent, R:566355-566425), Triage → Agents flow (I:11101), listener-marked signal card (R:507617) | Listeners (5) | M |
| 8 | **Spec review, the Plan tab** | Spec card, rendered spec, line comments, editing, Keep iterating, Approve Spec, build in a new session | Rank 40, brief §6. Not workstream-only, but leads and agents use it. | L |
| 9 | **PR auto-fix and update limit** | Failed checks, reviews, comments and conflicts go to the agent as follow-ups, up to a limit (I:16341-16345, I:1937-1956). Factory's backend does the watching. | Daemon would watch each PR itself. **Conflict: brief §9 says no (user), but feature complete needs it.** | L |
| 10 | **Agents as center tabs, side by side** | Agents and PRs open as tabs beside the lead and stay mounted (R:659104 `U5`), plus Tile Session for up to four (R:1050920-1051420) | Daemon focuses one child at a time (deviation 51). Scope is waiting on you (rank 55). | L |
| 11 | **Inbox** | One queue of everything waiting on you across sessions | Brief §9, not started. Not workstream-only. | L |

## Missing: small

| # | Feature | What Factory has | Daemon today | Tier |
|---|---|---|---|---|
| 12 | Branch choice in New Workstream | Branch selector, "Worktree branch", five location notes, a guard while the folder switches branch (I:1744-1754, I:16301-16307) | Name, folder and a worktree toggle: always the default branch, named `droid/<title>`. Deviation 76. | S |
| 13 | Session starts at once | Start initializes the lead's session (R:861300-861400) | It starts with the first message. Deviation 54. | S |
| 14 | Welcome card in a new lead's chat | "Welcome to your workstream!", working directory, branch, "How this workstream works" (I:11514-11536) | None. Deviation 77. | S |
| 15 | First-run intro | Four "Hand off a project, not a task" cards (I:13536-13553) | None. Deviation 77. | S |
| 16 | Workstream symbol | A picker of symbols shown for the workstream (I:16298, R:464032) | None. Deviation 78. | S |
| 17 | Workstream Defaults page | Orchestrator compaction budget, which also applies to running leads, and defaults (I:6887-6905) | Models only, on Settings → Droid. | M |
| 18 | Worktree settings | Directory, ephemeral limit, setup profiles, managed worktrees (I:8820-8826, I:9453-9472) | None. | M |
| 19 | Session menu | Mark as Unread, Fork, Open in New Window | Not there yet (deviation 56). | S to M |
| 20 | Delete in the Automations tab | Factory's own confirmation, not yet read | Asks inline (deviation 67, open). | XS |

## Missing: found by the string sweep

Sources and conditions: `workstream-parity-sweep.md`, N1-N11.

| # | Feature | Daemon today | Tier |
|---|---|---|---|
| 21 | **Run now guard in a workstream's Automations tab.** Factory disables Run now for a local automation that delivers into a session, with "Manual runs can't be delivered into the workstream session yet" (R:883346-883378). It also has "Open in Automations" (R:883451). | Run now is always on (`automations/pane.rs:600`), so Daemon starts a run Factory forbids. This is a behaviour bug, not just a missing label. | XS |
| 22 | ListAgents row in the lead's chat (`sHa` R:390788) | A raw tool card | XS |
| 23 | "Didn't interrupt", with the detail "already idle", when the agent was idle (`g$a` R:389210) | Always "Interrupted" | XS |
| 24 | "Sent message back to" when an agent messages its lead (`k9e.messageBack` R:389990) | "Messaged Agent xxxxxxxx" | XS |
| 25 | Tool rows name the agent from the roster (`LFe` R:389169) | Always `Agent <8 chars>` | S |
| 26 | "Could not load agents" (R:896970-896985) | A failed read looks like "No agents yet" | XS |
| 27 | A description under each launcher row (I: `l6u`) | Names only | XS |
| 28 | PRs tab: loading state, "Status unknown", and the merge-status popover (`Mgo` R:500474) | No live status. Needs `daemon.resolve_pull_request_statuses` or `gh`. | M |
| 29 | Listener origin on agents and PRs: "Started by", "Started in response to", the automation popover and its filter chip (R:507650-509040) | None. Comes with listeners (5, 6). | M |
| 30 | New Workstream: "Checking the folder…" and a message when the folder picker fails (R:1056716-1056749) | Neither | XS |
| 31 | Worktree creation card, sent by Droid's daemon when it cuts the worktree (`droid-request-handler.ts:12966`) | Daemon cuts it through Zeron's `CREATE_WORKTREE`, so no card arrives. Goes with deviation 54 and item 13. | S |

## Left out on purpose

These don't count against feature complete, because you dropped them or they only exist on Factory's account system:

- **Computers:** environments, remote delegation, agent machines, Remote Control and the environment nudge (deviation 69).
- **Account pieces:** the Usage section, usage banners (I:16405-16425), credits, sharing and organization policies (`no-factory-account-concepts`).
- **All Sessions:** brief §9, your "no".

## Not gaps

- **A separate checkout per agent.** Factory doesn't have this either: "Agents on this machine share that checkout" (I:1745). Agents own areas of the work, but neither `droid/src/services/mission/prompts.ts` nor `SpawnAgent`'s schema has a worktree rule or option.
- **`ProposeWorkstream` and its card.** This belongs to Software Factory and is off while listeners run (`droid/src/utils/toolAvailability.ts:164-177`). It comes with Software Factory (rank 50), not with Workstreams. See `workstreams-listeners-software-factory.md`.
- **The composer's Mission slider.** This is an extra Daemon has and Factory doesn't (deviation 2), not a gap.

## Order to build it in

1. Run `checklist.md` §2 live, because nothing above has been proven in the app yet. Include a live run of delivery into a session (6).
2. Fix the Run now guard (21) first. It's the only item where Daemon does something Factory forbids.
3. The lead's tool rows (22-25), all in `harness/agent_group.rs`. Item 25 makes it one module: the rows read the roster's names through one lookup, as `LFe` does, instead of each row formatting an id.
4. The other small items (12-20, 26, 27, 30). None of them needs a new server, though Factory keeps item 17's settings on its backend, so Daemon must store them itself. Whether Droid honours the compaction budget locally hasn't been checked.
5. Let Droid's daemon start the session and cut the worktree (13, 31, with 12). One change closes deviation 54 and brings the creation card.
6. The PRs tab's live status (28). It needs a status source; `daemon.resolve_pull_request_statuses` is the Factory way.
7. The shared folder (1), then the Files tab (2). **Seam:** Droid already reaches the folder through one host, `getPremBaseHost` (`droid/src/services/space-sync/api.ts:45`), and the protocol is typed in `droid/packages/droid-sdk-core/src/protocol/context/`. A local Context API behind that host is one deep module: Droid's space sync, its tools and Daemon's Files tab all become its clients, and nothing else changes. Where it runs is your call (below).
8. Ledger and the Progress tab (3, 4).
9. Listeners, their screens and their origin marks (5, 7, 29).
10. The Plan tab (8) at any point. It depends on none of the above.
11. The rest, as decided below (9, 10, 11).

## Decisions only you can make

- **PR auto-fix (9).** Brief §9 says no. Either the no stands and this stops being a gap, or it comes back.
- **Side-by-side scope (10).** Factory's four tiles, the brief's parent and one child, or leaving it for later (rank 55).
- **Welcome cards (14, 15).** Factory's words talk about environments and cloud computers, which Daemon doesn't have. Keeping them verbatim would describe things that don't exist, so these need a wording call before they're built.
- **`shared-context` skill.** `5c1e8ed4` dropped it, because there's no Context API here. The shared folder (1) brings it back.
- **Where the local Context API runs (1).** Factory serves it from its hosted backend only, so serving it locally is a deviation either way. The choice:
  - in Droid, as new files in `droid/packages/`, reusing the protocol's zod schemas. That's one implementation with no copied schemas, at the cost of a new module in Droid.
  - in Daemon, in Rust. That leaves `droid/` untouched but copies the schemas.
- **A live walk of Factory's app.** It would show the screens this list could only infer. It needs Factory's app running with `--remote-debugging-port` (its fuses rule out `--inspect`), and possibly a Factory sign-in, which airgap avoids.
