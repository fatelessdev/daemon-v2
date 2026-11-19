# B27: Worktrees and branches on zgx (session 35; B27a done session 39)

## Where it stands (session 40, 2026-11-19; builder stopped after B27e)

- **B27a done:** `437990ce` (branch rules, launch's worktree, origin fields in engine/harness). Map: `briefs/b27-keep.md`.
- **B27b done:** `59473c01` (the WIP squashed): `branch_field.luau`, `menu_row.luau`, op `ws_branches`, zh-Hans words, rows 205-207. zgx Droid set 242 passed.
- **B27c done:** `47fb355b`: `branch_switch.rs` (op `ws_checkout`), the two switch dialogs, origin-sync button, "Go there" (hook T1: plugin toast with a button; SDK copied to every plugin), `busy_chats` in sessions.rs, `DroidDaemonCall { answered: true }` (harness `daemon_call_answered`, `Failure.data`), engine exe rebuilt. Rows 103 closed, 208-210. Page test red then green; zgx `plugins::` 517 + fixes passed.
- **B27d done:** `351f82f3`: `worktrees_page.luau` (Settings › Daemon › Worktrees), ops `wt_*` (`worktrees.rs`, `worktree_rules.rs`, `worktrees_bridge.rs`), engine keeps Droid's `worktreeDirectory` on Zeron's folder (`follow_worktree_folder`, managed engine only; Q8 C), rows 211-213, factory-map row. Page test red then green; zgx `plugins:: i18n locale settings` 504 passed; engine exe rebuilt.
- **B27e done:** `df78ecd1`: "Managed worktrees" on the page, `worktree_delete.luau` (Factory's `okc`, checkboxes per Q9, both off), ops `wt_managed` / `wt_inspect` / `wt_delete`, chats for Droid's archived sessions archived (`worktrees::after_cleanup`), row 92 rewritten, row 214, factory-map row. Page test red with the archive step stubbed, green with it; zgx `plugins:: i18n locale settings` 505 passed.
- **Next: B27f** (archive guard, Q10), not started: stopped at 73% of the 5-hour window, as B27e alone took about 16%. Plan in `b27-keep.md` "B27f". The delete dialog is mounted in the Worktrees page for now; B27f mounts it window-wide.
- **Known:** 6 of the harness's 9 `workstream_launch` tests fail on HEAD too (mock daemon doesn't answer `daemon.check_folder_trust`); 7 `split_tests` fail since before B24. Harness tests not run after B27c's `Failure.data`.

Part of the zgx move's notes; the index is `docs/zgx/HANDOFF.md`. Follow `briefs/README.md`, "Every brief". The user's go-ahead: "Okay i like them build them all" (2026-11-18).

**Spec:** `findings/5.30-worktrees-and-branches-on-zgx.md` (its briefs B27a-f, in its order), with the user's answers in `decisions.md` (session 35, both sections), which override it:

- **The branch menu (Q1) is option D:** the search (with the origin-sync button) and the branch list first, then "Create branch", then a **"Run in a worktree" switch whose settings unfold inline under it** (Worktree branch, Lifecycle, Setup profile, "Use worktrees by default", Worktree Setup Settings), each showing its value. No submenu. Mockup: `https://claude.ai/artifact/D3EmtYWaKYFr9zmfir46iJ#branch`. Factory's words for every item.
- **Droid's worktree folder (Q8) is option C, one folder for both:** Daemon › Worktrees shows "Uses Zeron's worktree folder ({path}). Change it in General › Git." with a button that opens General › Git, and Daemon keeps Droid's `worktreeDirectory` in step with Zeron's worktree setting (engine `GetWorktreeSettings`, written to Droid through `UPDATE_DROID_DEFAULTS`, at start and whenever Zeron's changes). The "Ephemeral worktrees limit" row stays. A deviation row.
- **`unicode-normalization` may be added** to the zgx crate for the slug's NFKD (B27a).
- Q2 Persistent by default; Q3 cut from the default branch; Q4 Factory's guards (Start stays on and says why; a bad "Use existing branch" pick refused with a toast); Q5 toasts (the alert row only if a toast can't show over a modal); Q6 origin sync whole (the two engine fields, closing row 103); Q7 "Go there" opens Daemon's chat at that path, else the toast without it; Q9 checkboxes in the delete dialog; Q10 Factory's archive guard (the last live non-worker session of a Droid-managed worktree); Q11 count Daemon's running chats in that folder.

**Where:** the zgx worktree `.claude\worktrees\zgx-upstream-merge-349f10`, branch `claude/zgx-upstream-merge-349f10`, edited directly. Read HANDOFF's "How the user wants the work done" and "Know before building" first. The origin fields change the engine/harness, so the engine exe must be rebuilt.

**Each step:** its one test as 5.30 names it, red on the old code first; deviation rows in the same change; commit on the zgx branch once green and reviewed (nothing pushed), the message saying how it was verified. 5.30's unsettled points (toasts over a modal, `#titlebar-actions` on the Settings route, the delete dialog's checkbox defaults) are settled by reading the code when the step needs them; ask the planning session when a choice is the user's.

**Report:** don't hand back before the tests have run; scratch scripts named `b27-*`; at the end the commits, tests, what's not done and one `b27-keep.md`. Near your context limit, write a "Where it stands" section at the top of this file and stop.
