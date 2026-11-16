# Factory desktop app: where things are

A map of `factory-re/extracted/pretty/renderer-index.js` (the Factory desktop app 1.1.0 renderer, prettified, 1,075,249 lines). The aim is that nobody has to decode the same function twice. Unzip `factory-re.zip` in place first (AGENTS.md). The study notes in the zip (`notes/`) cover the plumbing and the workstream UI as of 2026-11-03. This file covers everything decoded since.

`R:n` means line n of `renderer-index.js`. `I:n` means line n of `i18n-en.js`, the English strings, 18,001 lines. The names are minified, so `rLo` only means anything in this build. A different Factory build gets new names and new lines, and this map has to be redone.

## The fine-grained index is the code

Every Daemon piece that mirrors Factory cites its source as `` `name`, R:n `` in a comment (about 300 citations in 90 files). To find what is already decoded, search the code before reading the bundle:

```bash
grep -rnE "R:[0-9]{4,7}" crates --include=*.rs | grep -i roster
```

To go the other way (from a Factory line to the Daemon file that mirrors it), search for the line number: `grep -rn "R:864378" crates`.

## Finding something new in the bundle

1. **Start from the words.** Find the on-screen text in `i18n-en.js`, take its key (for example `missionsV2.agents.waitingOnYou`), and search the renderer for the key's last parts. The component that uses the key is the one that decides it.
2. **Start from the wire.** Every daemon call appears as `"daemon.<method>"`. `grep -n '"daemon.add_user_message"' renderer-index.js` finds every place that sends it, and the params at each call site.
3. **Read the whole function** and every minified helper it calls, until you reach constants or the daemon. A helper defined far away is normal. Search for `function <name>(` or `const <name> =`.
4. **Write it down.** Cite it in the Daemon code comment. If it's a reusable fact (a constant, a rule, a gotcha), add a row here.

## Areas

| Area | Lines | Key names (what they decide) | Daemon side |
|---|---|---|---|
| Daemon client: connection, timeouts, reconnect | R:97415-97430 | `dX`: connect 5 s, request 30 s, 3 reconnects, backoff 1 s to 10 s | `harness/src/droid/daemon_client.rs` |
| Session store: load, tool calls, requests | R:97921-106700 | `Nbn` / `aVt` (R:99333, default Auto mode, autonomy Off); `TOOL_CALL` (R:100368); load (R:103101); child loads (R:101843); permission targets (R:105466) | `store.rs`, `session.rs`, `thread.rs` |
| Message display: activity, system blocks | R:83855-83885, R:199573-200391 | `XPs`/`JPs` blocks, `i7r`, `c7r` activity, `sGe` (R:200016) | `system_blocks.rs`, `activity.rs` |
| Agent tool groups in the lead's chat | R:389152-390520, R:441656-445225 | `oHa`/`sHa`, "Starting 3 agents" | `ui/harness/agent_group.rs`, `transcript.rs` |
| Spec review and the comment rail | R:408085-408570, R:435095-435630, R:539580-540570 | `Qco`, `Dpl`, `ZJl`/`GJl`/`zJl` | `ui/harness/spec_review*.rs`, `spec_comment_rail.rs` |
| Pinned message | R:446953-447390 | | `ui/transcript/pinned_message.rs` |
| Loops pill | R:451440-451960 | `Kyl`/`qyl` | `ui/harness/loops.rs` |
| Workstream symbol | R:464004-464056, R:551075 | `Gge`, `IAo` | `workstream_symbol.rs` |
| Shared folder: tree, upload, transfers | R:552740-556100, R:897440-898590 | `Sau`, `Dau`, `Ooc`, `Doc` statuses | `ui/harness/shared_*.rs`, `harness/droid/shared_folder.rs` |
| Ledger and the progress view | R:557905-558984, R:899243-899479 | `Yau`, `Vau`/`qau` schema, `Gsc`, `$B` | `ledger.rs`, `progress_view.rs` |
| Ledger report, as zgx's Migration tab (B12) | R:897564, R:897720, R:899302-899531, R:902237-902243, R:906816-906829, R:557730-558984, R:562799 | `Wau` (R:899302-899409: one parse per space, document and version; last readable per space, replaced unless the same document at an older version, `bft` R:897564: a shorter version string is older, equal lengths compare lexically); `WXe` (R:897720: a document by path, 404 = none, polls 15 s); `Kau` (R:899410: efforts' agents joined with the roster, name undefined when not in it); `Yau` + `bgn` (R:899153, `canHostSpace`: no space id = Loading; unavailable = no space and can't host, or isError; Ready > Unavailable > Loading > Unreadable > Missing); wiring R:906816-906829 (`mi && activeTabId === "progress"`, `isWorking` = lead or any agent working, `onOpenFile`, `onOpenPullRequest`); drawing `Ksc` R:558780 (header, clock `Joc`), `qsc` R:558409 (timeline, scroll pinning), `Gsc` R:558273, `$sc` R:558067, `Qsc` R:557905, `Wsc` R:558689, `PKe` R:557774-557780 (chip), `K_e` R:557730 (allowed `p ul ol li a strong em code pre`, unwrapDisallowed, skipHtml; links: file -> chip, non-http -> words, PR -> `owner/repo#N`, `G0` R:310217); strings `missions.progress` = `BFu` (i18n-en.js:16368-16400); launcher `rightPaneV2Launcher.progress` before `.automations` (R:562799) | `apps/zgx/src/plugins/droid/ledger.rs`, `progress.rs`, `plugins-builtin/droid/ledger_pane.luau` Decoded in session 19 (B12's gaps): `qsc`'s pin (R:558430-558458: the view's `scrollTop` put on the last History entry's ref `u` (R:558485) on every resize of the view or its content while `f` holds; a scroll more than 2 px from the pin's own (`j`) or any click (`onClickCapture`, R:558670) clears `f`); `K_e`'s web links (R:557775-557797: `Woc` shared-folder path → `PKe` chip; else a pill, GitPullRequest + `repositoryPath`+`jot` for a PR (`G0`, R:310217-310240, over `Q8n` R:310186: https, github.com or gitlab.com, no user), else Link + its words); the header chips' icons (R:558860-558868: ShieldCheck promise, Map plan; `PKe` R:557630-557700 adds ExternalLink when not inline); `Qsc`'s assignment tooltip (`K_e` compact, Secondary, side left); a new session's model (`E1` = Factory's server-side `managedSettings.member`, `sessionDefaultSettings.model`, R:913440). |
| Listener flow | R:564415-565638 | `Jlc`, `UKe`, `occ` | `listener_flow.rs` |
| Create Skill dialog | R:568241, R:867461 | `Cdc`, `HZd` | `create_skill.rs`, `droid_create_skill.rs` |
| Worktree setup profiles (Settings → Worktrees) | R:629830-630420, R:797457-797610, R:1035008-1036180, R:1054975-1055302 | `Z$o` page, `okc` delete, `akc` dialog, `jm` key, `ONd` commit | `worktree_rules.rs`, `worktrees_page.rs` |
| Launch settings rules | R:718864-720079 | `gko` (current, defaults, explicit), `lhe`, `Pko` worktree fields | `workstream_launch.rs`, `branch_choice.rs` |
| Automations: list, detail, gallery, schedule, prompts | R:157293-169835, R:547655-548716, R:560209-567000, R:726482-784909, R:883084-884146, R:983349-984095 | `q5` states, `Xbr` dot, `k5d` run tag (R:757712), `V_d` form, `i7o` delete | `ui/src/automations/*`, `harness/droid/automation_prompts.rs` |
| Mode defaults (composer model per mode) | R:190214, R:833026-833560 | `FIt`, `setDefaults` | `mode_defaults.rs`, `pickers.rs` |
| Workstream Defaults page | R:502224, R:655235, R:798353, R:1031100-1031635 | `_Re`, `LPl` budget, `Out` | `workstream_defaults_page.rs`, `defaults_page.rs` |
| New Workstream form and launch | R:843922-849456, R:860892-861407, R:1056730-1057179 | `validateCwd` (R:845523), `rGd`/`aGd` 120 s / 300 s (R:849251), `JPo` title (R:861213), launch R:861300-861407 | `new_workstream.rs`, `workstream_branch.rs`, `workstream_launch.rs` |
| Workstream view: listing and polling | R:855452-855594 | `ZGd` merges opened into listed, sorts agents by `createdAt ?? updatedAt` then id; polls every 15 s (`M4e`) | `mission_v2.rs`, `mission_v2_view.rs` |
| Roster: status, groups, attention, spawns | R:864261-864605 | `rLo` status, `hYd` groups, `gYd` attention, `yYd` sort, `aLo` "New agent" rows, `dYd` lock | `ui/harness/roster.rs`, `children.rs` |
| Roster as drawn: archive, timestamps, PRs | R:896819-902396 | Archived only when idle (R:902231); `attentionSinceMs` first (R:902248); `jcu` PRs | `roster.rs`, `workstream_prs.rs` |
| Rewind and handoff | R:858840-859020, R:867180-867215, R:876222, R:880201 | `fWd` | `droid_rewind.rs`, `droid_handoff_note.rs` |
| Permission cards | R:856647, R:870690-870771 | `bPo`, `allowedOutcomes`, `beu` | `harness/droid/permission.rs`, `composer.rs` |
| Which prompts a session's state settles | R:101571-101669, R:101683-101687, R:101731-101744, R:102187, R:104219-104312 | `clearStalePromptsOnResume`, `markConcurrentPermissionSurfaces` (on arrival), `clearDrainedConcurrentPromptMarkers`, `respondToPermission` (an own permission stays pending until `permission_resolved`) | `harness/droid/stale_prompts.rs`, `store.rs`, `session.rs` |
| Lead cards and composer banners | R:876477-880196 | `CFl`, "N waiting · View Agent" | `lead_cards.rs`, `composer_banners.rs`, `workstream_banners.rs` |
| Subagents panel | R:900520-900800 | | `ui/harness/subagents.rs` |
| Workstream side panels (tabs) | R:904309-906833 | `hc`, `l2`, `mi` | `workstream_listeners.rs`, `workstream_progress.rs`, `harness_tab_launcher.rs` |
| Mission Control (1.0) | R:862053-863960, R:878393, R:917398 | `Z1` | `ui/src/mission_control/*` |
| Session search | R:923560-923640 | | `droid_search.rs` |
| Sidebar: workstreams, missions | R:1000438, R:1053730-1054520, R:1058036-1058140, R:1060685-1060820 | The Workstreams rows are `utf`'s `missionV2Sessions` (via `Ftf`/`Ntf`), which drops any session with `archivedAt` or in `archivedSessionIds` (R:1058106). The desktop app has no session delete. `daemon.sf.delete_workstream` (`sfDeleteWorkstream`, R:86577) is defined but nothing calls it | `workstreams.rs`, `mission_sidebar.rs` |
| Session defaults › Subagent Task Models | R:1018210-1018250 (save `$e`), R:1018890-1019030 (section), R:1017582 (one tier, `Ozu`), R:798250-798320 (search operations), R:655219-655275 (constants) | Tiers `dfe` light/medium/heavy, keys `UL`/`Ope`, Inherit `Ite` sends `subagentInheritTiers`, inherited reasoning `lXn`, autonomy `N`/`He` (falls back to the last option) | `ui/harness/subagent_defaults.rs`, `defaults_page.rs` |
| Workstream settings (per workstream) | R:1056260-1056505, R:1060715-1060745 | model change, `changeSymbol` | `workstream_settings.rs` |
| Settings › Custom Models (BYOK) | R:951822-951990 (page), R:608745-610387 (editor), R:138540-139550 (helpers), R:133211 (presets), R:792079-792420 (hooks) | `ZFo` page, `Fyu` row, `Nyu` remove dialog; `dEc` editor layout, `cEc` provider-change confirm; `pMi` fields, `gMi` edit rules, `Ldr` initial state, `uMi` auth, `VIe` form-supported, `Mdr`/`Odr` validation; `RQ` presets; `FDo` list/upsert/delete; `Nxt` error text, a `CONFLICT` save gets `staleRevisionError`. `testCustomModel` (`vPd`) is used by BYOK onboarding (`wLd`), not this page | `ui/harness/custom_models_page.rs`, `custom_model_form.rs`, `go_usage_ring.rs` |

## Facts learned by running Droid's daemon

These came from running the daemon (journeys in `.claude/skills/verify-droid-harness`), not from reading code. They hold for our rebuilt Droid and, where noted, for Factory's original 1.0.0 too.

- `daemon.authenticate` takes the airgap credential in `token`, never `apiKey`: `{token: "airgapped-token"}`. Factory's original only answers with `FACTORY_AIRGAP_ENABLED=true` set; without it, it returns "Internal error".
- Factory's original refuses every workstream offline ("Workstreams are not available for this organization"). `missions_v2` is off under airgap, and its release build ignores `FACTORY_FEATURE_FLAGS_OVERRIDES`. Ours admits them (commit cc1bf54b). So the original can be compared with ours only on journeys without workstreams.
- `list_automations` answers "Network error" on the original offline. Ours answers (our airgap patch).
- `daemon.update_session_defaults` fails on a fresh home with no `settings.json`, on both builds. Seed the file first.
- `daemon.add_user_message` with `skipAgentLoop: true, visibility: "llm_only"` adds the message without running a turn or calling the model. The model reads it on the next turn, before that turn's message. This is how New Workstream hands over a setup profile's prompt (R:861393).
- `daemon.get_default_settings` returns the saved `autonomyLevel`. The lead starts on that level, not on the composer's (`gko`, R:861347).
- Worktree launches outlive the 30 s request timeout. Factory gives 120 s, or 300 s with a setup script (R:849251). A load gets 120 s in Daemon (deviation 94).
- Droid 1.0.0 never sends `ask_user_resolved` (the 1.1.0 renderer handles it, R:101813). A question answered elsewhere or stopped shows only as the session leaving `waiting_for_tool_confirmation`, which is what `clearStalePromptsOnResume` reads (R:101651, called R:101744; Daemon's `droid/stale_prompts.rs`). Both builds.
- Droid asks a session's own prompts one at a time: two `AskUser` calls, or `AskUser` and `Execute`, in one model reply give a second request only after the first is answered (`journeys/two-prompts.ts`). So a session's own prompts never overlap; overlap comes from subagents' permissions relayed through `associatedSessionIds`.
- Frame order after a permission is answered: `executing_tool`, then `permission_resolved`. After a question: the next state, and nothing naming it.
- A second answer to a request Droid already settled is ignored: no error reaches the session, the tool result keeps the first answer, and the next turn runs (`journeys/question-elsewhere.ts`). The first answer wins.
- `droid/packages/daemon-sdk/src/session/DaemonSessionController.ts` holds Factory's own comments on `clearStalePromptsOnResume` (line 1694) and on the inactivity-companion Idle (line 1625). The renderer's copy is minified, so read the reason there.
- `droid_working_state_changed` and `session_title_updated` reach every connection, listening to the session or not (`shouldBroadcastDaemonWide`, `droid-registry.ts:1422`). All other session frames go to its listeners only.
- A mission's tools need the `mission-session` tag with `role: "orchestrator"`, not just `interactionMode: "mission"`. `StartMissionRun` refuses unless each feature's skill is at `<missionDir>/skills/<skill>/SKILL.md`; repo and user skills don't count (`missionSkillValidation.ts`).
- `interrupt_session` on an orchestrator pauses its mission and interrupts its worker (`pauseMissionAfterInterrupt`). The feature stays `in_progress`, and the next `StartMissionRun` resumes. States seen: `running, paused, running, completed`.
- `run_automation` works on a paused automation and leaves it paused. A paused schedule doesn't fire; a resumed one does, within its next minute. Automations report `status: "paused"`, not `paused: true`.

## Where Factory itself is wrong

Factory's code is the spec, not gospel. Where its code is a flaw, Daemon fixes it and logs the row in `../factory-deviations.md` (rows 93 to 103 come from the 2026-11-06 sweep). One example: the workstream settings label an unset agent model "Inherit (<lead's model>)" (R:1056280-1056300), but Droid spawns an untagged agent on the computer's default model. Daemon makes the label true and tags the lead with its own model and effort (row 93). Another: a load's `reconcileSessionPermissions` (R:105023) replaces permissions with the snapshot, which drops one asked during the load (row 104). And `respondToPermission` (R:104216) stops counting a relayed permission as soon as it's answered, so an own prompt arriving next can look alone and close while live (row 105, found by `DroidPrompts.tla`).
