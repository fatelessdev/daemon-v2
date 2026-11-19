---
title: New Workstream's branch rules and worktree launch on zgx (B27a)
kind: builder's reference (B27's keep-file)
checked: 437990ce
sources:
  - apps/zgx/src/plugins/droid/branch_choice.rs
  - apps/zgx/src/plugins/droid/new_workstream.rs
  - apps/zgx/src/plugins/droid/new_workstream_bridge.rs
  - crates/engine/src/droid_session.rs
  - crates/harness/src/droid/workstream_launch.rs
---

# New Workstream's branch rules and worktree launch (B27a)

Map for B27b-f. Factory lines: R = `references/re/factory-re/extracted/pretty/renderer-index.js`, I = `i18n-en.js` (main checkout). The decodes are also a row of `references/re/factory-map.md` ("New Workstream's branch field and worktree").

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

## B27b (WIP `d2012f93`)

- `plugins-builtin/droid/branch_field.luau`: the field; state per dialog, rules asked of `ws_branch_rule` on every change (a sequence number drops stale answers); `props.out` holds `{ choice, branches }` for Start. Remembered: `zeron.store` "worktree.default", "worktree.lifecycle", "worktree.profiles" (repo root to id, "none" for without).
- `plugins-builtin/droid/menu_row.luau`: label, muted value, chevron; a `Dropdown { submenu }` beside it.
- `qOo` (R:849230): picking a base replaces the selection (new branch and mode cleared); naming a new branch keeps the base and resets the mode to Copy; the folder changed clears it.
- Page tests: ds Dropdown items are `role:option` named with their letter tile and description ("P Persistent Multi-session…"); select with `~"Persistent"`. `QVi` pads "Ship tags" to `ship-tags-task` (pads from the word count, not from the start).

## Known test state

- `cargo test -p zeron-harness --lib workstream_launch`: 6 of 9 fail on HEAD before B27a too: the tests' mock daemon doesn't answer `daemon.check_folder_trust` (the launch's `trust()` call). Not fixed.
- `cargo test` with several filters needs them after `--`.
- `Copy-Item` keeps the source's mtime: touch a restored file or cargo won't rebuild it.
