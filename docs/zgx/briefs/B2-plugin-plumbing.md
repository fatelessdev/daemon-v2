# B2: the plugin plumbing (not started)

Part of the zgx move's notes; the index and the handoff prompt are in `docs/zgx/HANDOFF.md`. Section numbers (4.4, 5.6, 6a, R8, Q11) are kept from when this was one file, and `HANDOFF.md` says which file holds each.

### B2 (after R11b's shared-package check): the plugin plumbing

The `droid` permission (the six touches in 4.1), `apps/zgx/src/plugins/droid.rs` as the proxy for Droid's session, mission, workstream and automation state, and one empty built-in plugin in `apps/zgx/plugins-builtin/` that shows a page listing workstreams from live data. Proves the path end to end before any real screen is built.

**The brief in full (written 2026-11-14, session 4, from the GitHub proxy's code; not started).** Hand it to an Opus 5.5 subagent once the mirror follow-ups are in.

*Goal.* One built-in plugin, `apps/zgx/plugins-builtin/droid/`, whose page "Workstreams" lists the device's workstreams (Missions 2.0: a lead session and its agents, `GLOSSARY.md`) from live engine data, each row showing the lead's title, its agent count and whether anything in it is working. No real screen design yet: plain design-system rows. Done when the page shows the same workstreams as the GPUI app's sidebar section, and a workstream that starts working changes its row without a reload.

*The model to copy.* Upstream's GitHub proxy, read it first: `apps/zgx/src/plugins/github.rs` (pure part: what a plugin may ask, `call(asked, may)` at `:299`, and the watch bookkeeping), and its wiring in `apps/zgx/src/plugins/mod.rs`: the per-plugin shared value `plugin.<id>.github` (`:2213`), the action `plugin.<id>.github_call` (`:2283`, checks `item.may(...)` on every ask, then one engine call by method name) and `plugin.<id>.github_watch` (`:2329`, `github_watch` at `:2551`, `github_heard` at `:2716`). The SDK side is `apps/zgx/plugins-sdk/zeron.luau:558-720`.

*What to build, Daemon's own files:*
1. `apps/zgx/src/plugins/droid.rs`: the pure part. `call(asked, may) -> (method, params)` mapping a plugin's ask (`{ op = "workstreams" }`, later `missions`, `automations`, `session`, the actions) to Daemon's RPC method names (`crates/rpc/src/lib.rs:505-580`: `ListMissionsV2`, `ListMissions`, `ListAutomations`, `WatchDroidSession`, `WatchDroidWorkingStates`, `DroidSessionAction`, `AutomationAction`, …), refusing without the `droid` permission. For B2 only `workstreams` and the working-states watch are wired; the rest are named in a comment as what comes next, not stubbed.
2. `apps/zgx/plugins-builtin/droid/`: `zeron-plugin.json` (permissions `pages.add`, `sessions.read`, `droid`), `init.luau` with one `zeron.page`, and `droid.luau`, a small module the plugin requires that wraps `plugin.<id>.droid` and `plugin.<id>.droid_call` the way `zeron.luau` wraps GitHub's. Keeping these helpers out of `zeron.luau` leaves upstream's SDK file untouched; check first that a plugin's own module can reach `ui.shared`/`ui.call` under its prefix, and if it can't, add the helpers to `zeron.luau` in one block and say so.

*Upstream lines to touch (keep each to the one line or arm named):* `apps/zgx/src/plugins/grants.rs:238` (a `"droid" => {}` arm beside GitHub's, "lent by proxy"), `grants.rs:80` and `:82` (`droid_call`, `droid_watch` in `OWN_ACTIONS`, `droid` in `OWN_SHARED`; these two were missed in 4.1's list), `crates/engine/src/plugins/manifest.rs:25` (`KNOWN_PERMISSIONS`) and `capability.rs:53` (`OUTSIDE_SANDBOX`, so a plugin that isn't built in must ask), `apps/zgx/ui/screens/plugins/words.luau:272` (the consent line and its locale strings), `apps/zgx/src/plugins/mod.rs` (`pub mod droid;` at `:42`, the shared value beside `:2213`, the two actions beside `:2283` and `:2329`, and a `droid_wake` beside `github_wake` at `:530` if the watch needs re-taking when the engine reconnects).

*Questions the implementer answers from code before building, and reports:* which device the asks go to (`targetDeviceId`: the GitHub proxy takes it from the session; workstreams are per device, so start with this device and say what a second device would need); whether `WatchDroidWorkingStates` can be held once per window and shared by every plugin that has `droid`, not once per plugin; how the page gets its sidebar entry and where it sits (4.1's "still unread"); what the page looks like in the dev fixture (`ZERON_ZGX_DEV_PLUGINS`, 4.2) with stub data, since the fixture has no engine.

*Rules.* Factory decides behaviour: the row's grouping and states come from what the GPUI section already mirrors (5.2; `crates/harness/src/droid/mission_v2.rs`, whose listing is already shaped as Factory's roster groups it), so the plugin draws what the RPC gives and decides nothing. No Droid data reaches a plugin without the `droid` permission. Tests: the pure `call` (each op, refused without the permission), the Luau tests the GitHub plugin has an equivalent of (`apps/zgx/ui/tests`), then one run in zgx. Uncommitted until the user has seen the page.

*Not in B2:* any real Workstreams design (R13 mockups first), actions (New Workstream, archive), the roster, transcript pieces.

