Part of the zgx move's notes; the index and the handoff prompt are in `docs/zgx/HANDOFF.md`. Section numbers (4.4, 5.6, 6a, R8, Q11) are kept from when this was one file, and `HANDOFF.md` says which file holds each.

## 5. Divergence ledger: GPUI way, zgx way, recommendation

To be filled per feature. Columns: what Daemon does today on GPUI and why it left Zeron's way; what zgx offers now; recommendation. First rows from what is already known:

| # | Area | Daemon today (GPUI) | zgx | Recommendation |
|---|---|---|---|---|
| 1 | Mode | Separate harness mode with a mode switch (`harness_mode.rs`, `shell/mode_switch.rs`), its own layout | Templates: whole interfaces laid over the default, switched from the View menu; official ones ship with the app | Pending Q1. Harness mode becomes an official "Daemon" template; the mode switch and its code are dropped. |
| 1b | Hooks into Zeron's UI | ~3,300 lines patched into 40 upstream GPUI files (`shell.rs` +1018, …), conflict-prone | Template overlay: Daemon's files replace Zeron's per file, with a staleness record | Zero in-place edits to `ui/`; override whole files in the template. |
| 2 | Themes | Custom theme families and scenes in Rust (`crates/scene`, `theme_scene.rs`, ADR 0001/0002) | Themes are JSON, shareable as plugins; wallpapers by plugin (`parallax-scenes`) | Pending Q6. Leaning: re-express Daemon's themes as zgx themes; drop the Rust scene code. |
| 3 | Slash commands | Rule: a command only for an action with no click path (deviation 33) | `chat/zeron_commands.luau`, `chat/invocations.luau`, palette | Keep the rule; re-check each Droid command against zgx's palette and menus. |
| 4 | Queue and steer | `harness/droid_queue.rs`, `queue.rs` over Zeron's queue | `chat/held.luau`, waiting toast | To research. |
| 5 | Child sessions | A Droid child session is a Zeron child chat (ADR 0004), `shell/droid_children.rs` | `chat/lanes.luau`, `lane_tab.luau` | To research: lanes may be the native fit for subagents and workstream agents. |
| 6 | Session store | Droid session state in a harness in-memory store fed only by `droid daemon` (seam 2) | `chat/store.luau`, host `chat.rs` | To research: where a second store attaches. |
| 7 | Settings pages | Custom pages in Rust (custom models, defaults, worktrees, workstream defaults) | `settings.add` pages in Luau, settings search indexes rows | Rebuild as zgx settings pages. |
| 8 | Pickers | Patched `pickers.rs`, `pickers/compact.rs`, new `pickers/autonomy.rs` | `chat/composer.luau`, `models.read`/`models.set` | To research. |
| 9 | Windows packaging | `dist/windows/daemon.iss`, `scripts/package-daemon-windows.ps1` (uncommitted) | `windows_install.rs`, `scripts/package-windows.ps1`, beta scripts | To research: rename points for Daemon branding. |

### 5.1 R8 worklist: every GPUI harness-mode file, grouped by where it is expected to land

Rows 1 and 1b of the table above predate 4.4 (they say "template"); 4.4 and 4.9 win. This worklist is the checklist for R8: for each group, read the GPUI files and Factory's source for them (`references/re/factory-map.md`, `references/factory-deviations.md`), find zgx's equivalent, and replace "expected" with a checked row in the table above. Paths are under `crates/ui/src/`. Line counts are today's GPUI Rust, a rough size of the behaviour to carry, not of the Luau to write.

| Group | GPUI files (lines) | Expected home | Checked |
|---|---|---|---|
| Workstreams: section, creation, lead | `harness/workstreams.rs` (313), `shell/workstreams_section.rs` (284), `shell/new_workstream.rs` (649), `shell/workstream_banners.rs` (171), `shell/workstream_progress.rs` (79), `harness/workstream_symbol.rs` + `shell/workstream_symbol.rs` (257), `shell/session_identity.rs` (140) | Plugin: placed before `#sidebar`, dialog, banners at `#chat-composer` (5.2) | [x] first pass |
| Workstreams: roster and agents | `harness/roster.rs` (1129), `agent_group.rs` (302), `lead_cards.rs` (196), `children.rs` (232), `subagents.rs` (188), `shell/droid_children.rs`, `droid_subagents.rs` (435), `harness/tabs.rs` (144), `shell/harness_tab_launcher.rs` (100) | Roster: plugin panel tab. Children and subagents: Zeron's lanes. Lead cards and agent groups: hook + plugin, or nothing (4.4) | [ ] |
| Workstreams: listeners, Ledger, PRs, settings | `harness/listeners.rs` (520), `listener_flow.rs` (398), `listener_mark.rs` (273), `shell/workstream_listeners.rs` (196), `harness/ledger.rs` (452), `harness/workstream_prs.rs` + `shell/workstream_prs.rs` (398), `harness/workstream_settings.rs` + `shell/workstream_settings.rs` (613), `workstream_defaults_page.rs` (233) | Plugin panel tabs and a settings page. PRs: compare with the GitHub plugin's pull-request tab first | [ ] |
| Shared folder | `harness/shared_files.rs` (514), `shared_files_keys.rs` (255), `shared_files_view.rs` (1653), `shared_transfers.rs` (665), `shared_upload.rs` (567), `photo_metadata.rs` (537) | Plugin panel tab; compare with zgx's files pane (`screens/files`) and image preview | [ ] |
| Missions and Mission Control | `mission_control/` (4,794), `harness/mission_sidebar.rs` (223), `progress_view.rs` (665), `shell/mission_view.rs` (898), `mission_v2_view.rs` (1080), `mission_header.rs` (60), `missions_page.rs` (209) | Plugin: pages and a panel tab | [ ] |
| Automations and Software Factory | `automations/` (6,745), `harness/automation_run.rs` (182), `shell/automations_page.rs` (167) | Plugin: page with its own panel; the schedule editor (1,490) is the largest custom primitive | [x] 5.14 |
| Models and defaults | `harness/custom_model_form.rs` (1050), `custom_models_page.rs` (1345), `go_usage_ring.rs` (223), `defaults_page.rs` (608), `mode_defaults.rs` (453), `subagent_defaults.rs` (159), `pickers/autonomy.rs` (138), patches to `pickers.rs` and `pickers/compact.rs` | Settings pages: plugin (`settings.nav`, `settings.page` hooks). Autonomy in the composer: hook. Ring: plugin node. Compare with zgx's Providers page and `settings/add_agent.luau` | [ ] |
| Worktrees and branches | `harness/worktrees_page.rs` (1249), `worktree_rules.rs` (415), `branch_choice.rs` (324), `shell/workstream_branch.rs` (738) | Page: plugin. Branch choice: compare with zgx's composer worktree picker and the Git plugin's branch switch first | [ ] |
| Spec review | `harness/spec_review.rs` (283), `spec_review_view.rs` (1288), `spec_comment_rail.rs` (90), `shell/spec_review.rs` (251) | Check zgx's comments (`chat/comments.luau`, `files/comments.luau`) first; else plugin panel tab + hook | [ ] |
| Session actions | `shell/droid_rewind.rs` (302), `droid_compress.rs` + `harness/compress.rs` (107), `droid_handoff_note.rs` (48), `droid_loops.rs` + `harness/loops.rs` (563), `droid_search.rs` (144), `droid_stop.rs` (134), `droid_create_skill.rs` + `harness/create_skill*` (652), `harness/commands.rs` (145), `session_markdown.rs` (94), `status_line.rs` (62), `folder_trust.rs` (24), `harness_archive.rs`, `harness_refocus.rs` | Plugin menu items and commands where zgx has no equivalent (4.7); Zeron's where it has | [ ] |
| Queue, tasks, pinned | `harness/droid_queue.rs` (344), `queue.rs` (62), `background_tasks.rs` (98), `transcript/pinned_message.rs` (216), `shell/composer_banners.rs` (30) | Zeron's queue and tasks; pinned message: plugin | [ ] |
| Session store and driver glue in the UI | `shell/droid_session.rs` (817), `harness/mod.rs`, patches to `state.rs` (+172) | Becomes the host proxy `apps/zgx/src/plugins/droid.rs` (Rust), not Luau | [ ] |
| Mode | `harness_mode.rs` (129), `shell/mode_switch.rs` (110) | Dropped (4.9) | [x] |
| Extras | `crates/scene/` , `theme_scene.rs` (500): dropped (Q4). `chat_wallpaper.rs` (221): compare with zgx's wallpaper. `browser/inline_page.rs` (207), `markdown/marks.rs` (71), `theme/builtins`: R12 | — | [ ] |

**Open design point for whoever starts R8:** one Daemon plugin or several. Upstream splits Git and GitHub and joins them with slots and menus (2.1). Leaning: a few, by feature (workstreams with missions, since they share the roster and session store; automations; models and settings), all asking the one `droid` permission. Each plugin carries its own copy of the SDK file, so shared helpers need a home: check whether a plugin may `require` a package the host grants (as `ds` is granted, 4.2), which would let Daemon grant a `droid` package of shared Luau modules.

