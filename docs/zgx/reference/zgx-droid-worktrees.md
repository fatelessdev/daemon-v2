---
title: Worktrees and branches on zgx (B27a-f)
kind: builder's reference (from B27's keep-file)
checked: afd92939
sources:
  - apps/zgx/src/plugins/droid/branch_choice.rs
  - apps/zgx/src/plugins/droid/branch_switch.rs
  - apps/zgx/src/plugins/droid/worktree_rules.rs
  - apps/zgx/src/plugins/droid/worktrees.rs
  - apps/zgx/src/plugins/droid/worktrees_bridge.rs
  - apps/zgx/plugins-builtin/droid/branch_field.luau
  - apps/zgx/plugins-builtin/droid/worktrees_page.luau
  - apps/zgx/plugins-builtin/droid/worktree_delete.luau
  - apps/zgx/plugins-builtin/droid/archive_guard.luau
  - apps/zgx/plugins-builtin/droid/menu_row.luau
  - apps/zgx/ui/screens/shell/droid_archive.luau
  - apps/zgx/ui/screens/shell/sidebar.luau
  - apps/zgx/src/plugins/droid/new_workstream.rs
  - apps/zgx/src/plugins/droid/new_workstream_bridge.rs
  - crates/engine/src/droid_session.rs
  - crates/harness/src/droid/workstream_launch.rs
---

# Worktrees and branches on zgx (B27a-f)

Part of the zgx move's notes; the index is `docs/zgx/HANDOFF.md`. Merged from B27's keep-file in session 41. Hook A1 is also described in `apps/zgx/docs/plugins.md`.

Map for whoever touches these next. Factory lines: R = `references/re/factory-re/extracted/pretty/renderer-index.js`, I = `i18n-en.js` (main checkout). The decodes are also a row of `references/re/factory-map.md` ("New Workstream's branch field and worktree").

## Where the rules live

- `apps/zgx/src/plugins/droid/branch_choice.rs`: `Choice` (the dialog's picks: worktree, base, baseFromOrigin, newBranch, mode, lifecycle, profile {id, script, initialPrompt}, pullFromOrigin; JSON both ways), `Listing` (`list_git_branches`' answer plus `inWorktree`), `Verdict` (Allowed / Refused silently / Toast / GoThere(conflict)).
  - `base(l)`: pick, else `inWorktree ? current ?? default : default ?? current` (`KOo` `ge`).
  - `shown`, `aria` (trigger), `location_note` (`nKd`'s five notes), `mode_change` (`onModeChange`), `launch_fields` (the engine's `worktree` object), `pull_from_origin`, `rule` (op answer), `filtered` (`rLi`), `checked_out_elsewhere` (`UVi`), `slug` (`QVi`, NFKD), `set_worktree` (clears the pick).
  - Its one test: a proptest over every choice and listing.
- `new_workstream.rs`: op `ws_branch_rule {path, title, query, mode?, choice, branches}` answers `{branch, aria, note, branches, originBranches, verdict?}`; `ws_start` reads `choice` and `branches` into `Form`; `launch_params` adds `worktree` and `pullFromOrigin`; Discard returns `choice` in the form JSON.
- Engine `LaunchDroidWorkstream` (`droid_session.rs`): `worktree {baseBranch?, baseBranchFromOrigin, promptSlug, branchMode?, newBranch?, lifecycle (required), setupProfileId?, setupScript, initialPrompt?}`, `pullFromOrigin`. Harness `WorktreeLaunch`/`WorkstreamLaunch` send them only when set; no lifecycle default.

## Facts the next steps need

- The dialog's lifecycle atom is `Gef` "mission-worktree-lifecycle", Persistent (R:1056821). `h2d` (R:719570, Ephemeral) belongs to another surface.
- With "Include origin branches", `fpn` keeps origin branches as a separate list (R:844703); `rule` answers them as `originBranches` (unfiltered by current).
- `Vef` prepareSubmit (R:1056920): while a switch runs Start throws `SWITCHING` (constant in branch_choice.rs; B27c wires it).
- In a worktree the list is selection-only: a pick sets `base` (+`baseFromOrigin` if from the origin list), Create sets `newBranch`.
- Not yet decoded: whether "Create branch" resets the mode (`qOo`, the branch selection hook), the paging in `rLi`'s list (`Ibr`).

## B27b-c: the branch field, its switch and origin sync (`59473c01`, `47fb355b`)

- `plugins-builtin/droid/branch_field.luau`: the field; state per dialog, rules asked of `ws_branch_rule` on every change (a sequence number drops stale answers); `props.out` holds `{ choice, branches, switching }` for Start. Remembered (`zeron.store`): "worktree.default", "worktree.lifecycle", "worktree.profiles" (repo root to id, "none"), "worktree.include_origin", "worktree.pull_from_origin".
- `plugins-builtin/droid/menu_row.luau`: label, muted value, chevron; a `Dropdown { submenu }` beside it.
- `qOo` (R:849230): picking a base replaces the selection; naming a new branch keeps the base and resets the mode to Copy; the folder changed clears it.
- `branch_switch.rs` (op `ws_checkout`): `Switch` asks first while Daemon's chats there run (`busy_chats`, Q11), then `daemon.checkout_git_branch` through `DroidDaemonCall { answered: true }` (harness `daemon_call_answered`: `{result}` or `{failure:{code,message,data}}`), answering `needsResolution` (the uncommitted dialog), `checkedOut`, `unsupported`, or a toast with "Go there" (Q7: Daemon's chat there; hook T1 = a plugin toast with a button, `zeron.toast(text, {label, open})`).
- Page tests: ds Dropdown items are `role:option` named with their letter tile and description; select with `~"Persistent"`. `QVi` pads "Ship tags" to `ship-tags-task`.

## B27d: Settings › Daemon › Worktrees (`351f82f3`)

- `worktrees_page.luau` (page id `worktrees`, `settings = "Daemon"`, opened as `zeron.open({ settings = "droid-worktrees" })`); ops `wt_settings`, `wt_limit`, `wt_profiles`, `wt_profile_rule` (answers a locale key, "name" / "content"), `wt_profile_save`, `wt_profile_delete`, `wt_profile_copy`.
- Q8 option C: the folder row shows Zeron's folder; the managed engine keeps Droid's `worktreeDirectory` on it (`crates/engine/src/droid_session.rs` `follow_worktree_folder`, set only by `run_managed` through `follow_worktrees()`, so tests never write to a Droid on the port). Not verified against a live Droid.
- The limit: ds `NumberStepper` without min/max (it clamps; Factory reverts), the proxy's `valid_limit` decides; `{limit: null}` = put back, nothing sent.
- Failures are Factory's notices over the rows (`A`, `g`), as Callouts, not toasts.

## B27e: managed worktrees and the delete dialog (df78ecd1)

- Ops `wt_managed` (`managed_repos(list, chats)`: per root, ephemeral/persistent, sessions with Daemon's chat id), `wt_inspect` (`inspection`, `fef`'s fallbacks), `wt_delete` (`cleanup_params`; then `worktrees::after_cleanup` = the toast key and the `Mutate setChatArchived` calls for chats bound to `archivedSessionIds`).
- `worktree_delete.luau`: one dialog for the window. `M.open { path, reason = "delete" | "archive", sessions?, branch? }`, `M.Dialog()` (mount once), `M.deleting` (paths, `T4e`: a path being deleted opens nothing), `M.done` (moves when a deletion ends; lists re-read on it). Its states are `ui.state` keys `droid.wt_delete.*`, so every `require` shares them. Mounted once, window-wide, by `archive_guard.luau` at `#titlebar-actions` (title_bar.luau builds it on every route, Settings included); a fixture that opens it needs a `#titlebar-actions` row.
- A closed ds Dialog stays in the test tree (hidden): assert on the list, not on a path that the dialog also shows. Long texts are cut at ~60 characters in `app.tree()`.

## B27f: the archive guard (`afd92939`)

- Hook A1: `ui/screens/shell/sidebar.luau` `M.archive` asks `droid_archive.claim(id)` first (every archive goes through `M.archive`). `ui/screens/shell/droid_archive.luau` claims a chat whose harness is `acp.daemon-droid` with a `harness_session`, while the `plugins` shared lists `droid` as on, and sets `chat.droid_archive = { n, chat }` (in `grants.rs` `SHARED_READ`); once the chat leaves the list it leaves the page, as `M.archive` would.
- Plugin: `archive_guard.luau` reacts (inside its `#titlebar-actions` placement) with op `wt_archive_check {chat}`: the bridge finds the chat's session, reads `list_managed_worktrees` afresh, `worktree_rules::archive_guard` (held when that worktree lists no other session), and `worktrees::archive_answer` (`{held: {path, branch, sessions}}`, or `Mutate setChatArchived` and `{archived}`). Held opens the delete dialog with reason Archive.
- Departs from 5.30's plan: no bridge-published `chat.droid_worktree_chats`; the Zeron side reads Zeron's own chat records, and the proxy's fresh read decides (row 215).

## Known test state

- `cargo test -p zeron-harness --lib workstream_launch`: 6 of 9 fail on HEAD before B27a too: the tests' mock daemon doesn't answer `daemon.check_folder_trust` (the launch's `trust()` call). Not fixed.
- `cargo test` with several filters needs them after `--`.
- `Copy-Item` keeps the source's mtime: touch a restored file or cargo won't rebuild it.
