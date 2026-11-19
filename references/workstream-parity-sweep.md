# Workstream parity sweep: Factory's English strings against Daemon (2026-11-05)

This checks `workstream-parity.md` from the other direction. Instead of reading features, it takes every English string Factory's desktop app ships for a workstream screen and asks whether Daemon's Rust code says it too. Each string that's missing was traced to the renderer code that shows it, and then to Daemon. Terms follow `GLOSSARY.md`. Tiers (XS to XL) follow `factory-parity-ranking.md`.

**Sources:** R = `renderer-index.js`, I = `i18n-en.js` (both in `references/re/factory-re/extracted/pretty/`), Droid = `droid/`.

## How far to trust this

- **Method.** `coverage.py` (session scratchpad) splits I into its namespaces (`missionV2AgentsPanel: TTu`, I:3913). For each prose string it takes the longest literal piece between `{{…}}` slots and looks for it, case-insensitive, anywhere in `crates/`. The match is verbatim and loose.
- **A wording difference shows as a gap.** Daemon saying the same thing in other words counts as missing, so every missing group below was checked by hand.
- **A loose match hides a gap.** The match also counts comments, tests and Zeron's own panels. `missionFilesExplorer` scores 18/79, but those hits are Zeron's files panel and code comments ("Shared files" matches a comment in `crates/harness/src/claude/mod.rs:889`). The Files tab doesn't exist.
- **Behaviour without text is invisible.** A guard, a sort order or an icon with no string isn't measured. Those come from `workstream-parity.md`.
- **Aria labels count as strings.** Several "missing" strings are only screen-reader labels (see False positives).
- Commit `a753c8bb`, clean tree. Nothing here was run live.

## Coverage, workstream namespaces

| Namespace (I line) | Found | Verdict |
|---|---|---|
| `missionV2Agents` (1974) | 8/11 | Built; the 3 missing are Computers (out of scope) |
| `missionV2AgentsPanel` (3913) | 5/6 | Missing the load-error state (N5) |
| `missionAgentAttentionCard`, `missionAgentsActivityLine`, `missionAgentGroupHeader` (15859-15861) | 12/12 | Built |
| `missionAgentRow` (15862) | 1/3 | Built; missing ones are aria labels |
| `missionToolRowV2` (13874) | 33/47 | Missing ListAgents, message back, already idle (N1-N3); peer forms are aria |
| `missionAgentAutomation`, `missionAgentOrigin`, `missionAutomationFilterChip` (15863-15865) | 2/9 | Missing: listener origin (N9) |
| `missionV2PullRequestList` (3914), `missionPullRequestRow` (15904) | 3/9 | Missing loading, status-unknown and merge status (N8) |
| `missionAutomationsPane` (3915) | 0/2 | Missing the Run now guard and Open in Automations (N6) |
| `rightPaneV2Launcher` (3947), `rightPaneToolDescriptions` (3946) | 0/17 | Missing descriptions (N7) |
| `newMissionDialog` (1968, 16434) | 17/51 | Most missing ones are machines (out); folder checks (N10); branch guard (item 12) |
| `missionSettings` (1977, 16435) | 17/27 | Missing PR auto-fix (item 9), usage/credits and read-only (out) |
| `missionDefaultsV2Section` (9839), `missionDefaultsSettings` (9838) | 13/43 | Missing compaction budget (item 17), PR auto-fix (item 9), machines (out) |
| `missionWelcomeBlock` (13734) | 2/14 | Item 14 |
| `missionsWelcomeDialog`, `missionsWelcomeIllustration` (13882-13883) | 6/32 | Item 15 |
| `missionSymbolPicker` (16432) | 0/2 | Item 16 |
| `progress` (16436) | 4/19 | Item 4 (the 4 hits are generic words) |
| `missionFilesExplorer` (16430) | 18/79 | Item 2 (the hits are false) |
| `automationListenerSetup` (11134) | 1/4 | Item 7 |
| `prAutofix` (1978), `prAutofixCard` (13892) | 1/14 | Item 9 |
| `worktreeSessionSetup` (3940), `managedWorktrees` (9831), `worktreesSettings` (9950) | 1/45 | Item 18 |
| `worktreeCreationMessageCardV3` (13859), `worktreeCreationMessageCard` (13887) | 1/8 | Missing (N11) |
| `newSessionTilePlaceholder`, `sessionTileDropPreview` (15906-15907), `missionCenterTabBar` (15866) | 1/6 | Item 10 |
| `inbox*` (14788-14797) | 8/31 | Item 11 |

## New gaps

None of these are in `workstream-parity.md`.

| # | Feature | Factory (source and condition) | Daemon today | Tier |
|---|---|---|---|---|
| N1 | **ListAgents row in the lead's chat** | "Listing available agents" / "Listed…" / "Failed to list…", with a Users icon. A click opens the Agents tab (`sHa` R:390788-390830). | `AgentTool` has no ListAgents (`harness/agent_group.rs:96-115`), so the call draws as a raw tool card. | XS |
| N2 | **Interrupting an idle agent** | A done interrupt whose result carries `message` (`g$a` R:389210, schema `d$a` R:389155) reads "Didn't interrupt" with the detail "already idle" (R:390700-390740). Droid sets it (`mission-v2/schema.ts:256`, "Set when the agent was already idle"). | Always "Interrupted" (`agent_group.rs:112`). | XS |
| N3 | **An agent messaging its lead** | A SendMessage whose `sessionId` is the caller's own parent reads "Sending message back to" / "Sent…" / "Failed to send…" plus the orchestrator's name (`k9e.messageBack` R:389990, picked at R:390518-390520, `toOrchestrator` in `V$a` R:390009). | "Messaged Agent xxxxxxxx" (`agent_group.rs:110`). | XS |
| N4 | **Agent names in tool rows** | `LFe` resolves the call's `sessionId` to the listed agent's name, falling back to `Agent {{id}}` only for an unknown id (R:389169-389176). | Always the fallback, `Agent <8 chars>` (`agent_group.rs:103-106`). Rows name a hash where Factory names the agent. | S |
| N5 | **Roster load error** | "Could not load agents" when the agent query fails. "No agents match your search" also shows when an automation filter is applied (R:896970-896985). | Loading, empty and no-match only (`shell/mission_v2_view.rs:722-728`). A failed read looks like "No agents yet". | XS |
| N6 | **Automations tab: Run now guard, Open in Automations** | For a local automation that delivers into a session (`yx(n) && !!n.targetSessionId`, R:883346; `yx` R:160949), Run now is disabled with "Manual runs can't be delivered into the workstream session yet" (R:883378). An "Open in Automations" icon button opens it on the Automations page (R:883451). | The tab lists only automations that deliver into this workstream's sessions (`automations/pane.rs:142-153`), yet Run now is always on (`pane.rs:600`), so Daemon dispatches a run Factory forbids. There is no Open in Automations. | XS |
| N7 | **Tab launcher descriptions** | Each launcher row has a line under its name: "Agents the orchestrator delegated", "Every PR opened by the workstream", "Where the migration stands"… (I: `l6u`, used at R:784890-784909). Plain sessions get `rightPaneToolDescriptions`. | Names only (`shell/harness_tab_launcher.rs`, `harness/tabs.rs:24`). | XS |
| N8 | **PR tab: loading, live status, merge status** | "Loading pull requests…" while the query runs (R:899998-900000). "Status unknown" on a row whose status isn't live (`nlu` R:899802). Each row has a merge-status button opening a popover: a headline plus rows for review decision, blockers, checks and stack (`Mgo` R:500474-500520). Its states are "Loading merge status" and "Merge status unavailable" (R:509955-510010). **Inferred:** live status comes from Factory's backend (`/api/v1/pull-requests/*`) and from the daemon's `daemon.resolve_pull_request_statuses` (R:75919; `droid-request-handler.ts:14993`). | Rows are grouped by the artifact's own action (`harness/workstream_prs.rs`), with no live status and no merge popover. | M |
| N9 | **Listener origin on agents and PRs** | An agent whose `mission-v2` tag carries `listenerId` (`_$` R:200308) shows "Started by <automation/>". With a `listenerItem` (`q7r` R:200397) it shows "Started in response to <signal/>" (`Agn` R:896490-896520, I: `Aju`). The listener agent itself gets a Repeat icon (`Msn` R:507615). The chip's popover shows schedule · next run, Active/Paused, Open automation, and "Show only this automation's agents" / "…pull requests" (R:507650-508075). Filtering adds the chip "Clear automation filter {{name}}" (R:509031). An empty filtered PR list reads "No pull requests from this automation" (R:900045). | None. It needs listeners (item 5) and delivery into a session (item 6). Item 7 names only the setup card, the Triage flow and the signal card. | M |
| N10 | **New Workstream folder checks** | "Checking the folder…" while the folder validates (`isValidatingCwd`, R:1056749). "The folder picker could not be opened." when adding a folder fails (R:1056716). | No checking state while the branches are read. Folders come only from projects (`shell/new_workstream.rs`). | XS |
| N11 | **Worktree creation card** | A session that starts in a worktree through the daemon gets a queued `worktree-creation` launch operation (`droid-request-handler.ts:12966-13008`). Factory draws it as a card: "Creating worktree", "Setting up an isolated checkout for this session", failed or interrupted, and "Created branch … from …" (R:407789-407860). | Daemon cuts the worktree itself with Zeron's `CREATE_WORKTREE` (`new_workstream.rs:236-249`), so no card comes. This goes with deviation 54 and item 13, and with "talk to Droid as the desktop app does" in `AGENTS.md`. | S |

## Gaps the sweep confirms

| `workstream-parity.md` item | What the strings add |
|---|---|
| 2 Files tab | The 79 strings of `missionFilesExplorer` (I:16430). Its 18 hits are Zeron's files panel and comments. |
| 4 Progress tab | "Where the migration stands" is also a launcher row (N7). |
| 7 Listener screens | Setup card: "No data sources configured", "Open skills", "Open listener agent" (I: `gMu`). Its actions include the agents/PRs filter (R:883884-883905), which N9 also needs. |
| 9 PR auto-fix | Ten eligibility messages (I: `Q5u`), the chat card (I: `GPu`), the defaults toggle and limit (I: `s8u`), and the per-workstream toggle with "Set defaults for all your workstreams in your settings" (I: `RFu`). |
| 10 Side by side | Tile strings: "Drop to tile", "Drop to swap", "Continue here to start a session in this spot.", plus the center tab bar's "Show panel" (R:509476). |
| 12 Branch choice | "The folder is still switching branches. Try again once it has finished." (I:1755). |
| 14, 15 Welcome | `missionWelcomeBlock` is 2/14, `missionsWelcomeDialog` 1/11. The wording call in item 14 still stands. |
| 16 Symbol | "Workstream symbol", "Workstream symbol: {{symbol}}". |
| 17 Defaults page | "Applies to every workstream orchestrator, including running ones, whatever model it uses. Capped at the model's context window." (I: `s8u`). |
| 18 Worktree settings | `worktreesSettings` 1/32, `managedWorktrees` 0/9, `worktreeSessionSetup` 0/4 (setup profiles, "Worktrees cannot occupy the root branch."). |
| 11 Inbox | 8/31 across `inbox*`. |

## Wording differences

None found. Where Daemon has a string for a workstream screen, it uses Factory's words. Examples: "Renaming to" / "Renamed to" (`agent_group.rs:113` = I: `_Pu.renamingTo`), "Needs your attention" (`lead_cards.rs:17` = I:3078), "Connecting to this computer" (`new_workstream.rs:26` = I:1859).

## False positives

- **Aria-only strings.** "Waiting for your response", "Working" and "Unread messages" are the `aria-label`s of a row's status icon (R:508435-508490). Daemon draws the icon and dot. The peer-named forms ("Messaging {{name}}", "Renaming an agent to {{name}}", "Archived {{name}}") go to the row's `headerAriaLabel` (`PFe` R:389012-389120), not its visible text.
- **"Received message from" and "From workstream orchestrator"** are built, in `crates/ui/src/transcript.rs:7010-7090`. The parent's first pass looked only in `harness/`.
- **Loose matches.** The `missionFilesExplorer` and `progress` hits, plus generic words like "Zoom in", "Total" and "Search results".

## Out of scope

- **Computers, machines, environments and remote delegation.** Most of `newMissionDialog` (1968), the `missionV2Agents` computer states, `missionDefaultsV2Section`'s machine rows, `useMissionMachineCandidates`, and the welcome card's environment lines. Deviation 69 (user, 2026-11-05).
- **Account concepts.** The workstream Usage section and credits (`missionSettings.usage`), `usageBanner`, the read-only settings note, and the GitHub App / GitLab integration messages in `prAutofix`. Memory `no-factory-account-concepts`. Item 9's own decision is still open.
- **Org policy.** `missionPolicySection` (Mission Access) and `agentBehaviorSection`.
- **Software Factory.** `workstreamDataFlow` (I:15781: intake, triage, steward, signals, changes) and `proposeMissionTool` / `v3ProposeMissionToolResult`. Rank 50, and `workstreams-listeners-software-factory.md`.
- **Mission 1.0.** `missionEntryBlockModal`, `missionControl`, `missionLaunch`, `progressLog` and the rest of I:1959-1973. These are Mission Control, not Workstreams.
- **Browser cookie import.** `rightPaneInteractions` (Chrome cookie import). It belongs to the Browser pane, which comes from Zeron.
