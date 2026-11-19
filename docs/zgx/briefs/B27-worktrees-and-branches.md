# B27: Worktrees and branches on zgx (session 35; B27a done session 39)

## Where it stands (session 39, 2026-11-19)

- **B27a done:** `437990ce` on `claude/zgx-upstream-merge-349f10`. `branch_choice.rs` (Factory's base, launch fields, guard, notes, slug with NFKD), op `ws_branch_rule`, Start/Discard carry the choice, engine + harness `baseBranchFromOrigin`/`pullFromOrigin`, the harness's ephemeral default gone, engine exe rebuilt. Its proptest was red on GPUI's rules, then green; zgx Droid set 241 passed. Row 103 updated (still open until B27c); factory-map row added. Map for the next builder: `briefs/b27-keep.md`.
- **B27b in progress (uncommitted in the zgx worktree):** Rust side written, not yet compiled: op `ws_branches` (`new_workstream.rs` `branches()`, bridge reads `list_git_branches`, `list_worktree_setup_profiles`, `list_managed_worktrees` through `DroidDaemonCall`), `droid.luau` `new_workstream.branches`/`branch_rule`. Next: the Luau field in `new_workstream.luau` (layout D: search + list, Create branch, "Run in a worktree" switch with inline rows via a new `menu_row.luau`), locale words, the page test in `page_tests_b22.rs`. B27c-f not started.
- **Known:** 6 of the harness's 9 `workstream_launch` tests fail on HEAD too (their mock daemon doesn't answer `daemon.check_folder_trust`); not fixed.

Part of the zgx move's notes; the index is `docs/zgx/HANDOFF.md`. Follow `briefs/README.md`, "Every brief". The user's go-ahead: "Okay i like them build them all" (2026-11-18).

**Spec:** `findings/5.30-worktrees-and-branches-on-zgx.md` (its briefs B27a-f, in its order), with the user's answers in `decisions.md` (session 35, both sections), which override it:

- **The branch menu (Q1) is option D:** the search (with the origin-sync button) and the branch list first, then "Create branch", then a **"Run in a worktree" switch whose settings unfold inline under it** (Worktree branch, Lifecycle, Setup profile, "Use worktrees by default", Worktree Setup Settings), each showing its value. No submenu. Mockup: `https://claude.ai/artifact/D3EmtYWaKYFr9zmfir46iJ#branch`. Factory's words for every item.
- **Droid's worktree folder (Q8) is option C, one folder for both:** Daemon › Worktrees shows "Uses Zeron's worktree folder ({path}). Change it in General › Git." with a button that opens General › Git, and Daemon keeps Droid's `worktreeDirectory` in step with Zeron's worktree setting (engine `GetWorktreeSettings`, written to Droid through `UPDATE_DROID_DEFAULTS`, at start and whenever Zeron's changes). The "Ephemeral worktrees limit" row stays. A deviation row.
- **`unicode-normalization` may be added** to the zgx crate for the slug's NFKD (B27a).
- Q2 Persistent by default; Q3 cut from the default branch; Q4 Factory's guards (Start stays on and says why; a bad "Use existing branch" pick refused with a toast); Q5 toasts (the alert row only if a toast can't show over a modal); Q6 origin sync whole (the two engine fields, closing row 103); Q7 "Go there" opens Daemon's chat at that path, else the toast without it; Q9 checkboxes in the delete dialog; Q10 Factory's archive guard (the last live non-worker session of a Droid-managed worktree); Q11 count Daemon's running chats in that folder.

**Where:** the zgx worktree `.claude\worktrees\zgx-upstream-merge-349f10`, branch `claude/zgx-upstream-merge-349f10`, edited directly. Read HANDOFF's "How the user wants the work done" and "Know before building" first. The origin fields change the engine/harness, so the engine exe must be rebuilt.

**Each step:** its one test as 5.30 names it, red on the old code first; deviation rows in the same change; commit on the zgx branch once green and reviewed (nothing pushed), the message saying how it was verified. 5.30's unsettled points (toasts over a modal, `#titlebar-actions` on the Settings route, the delete dialog's checkbox defaults) are settled by reading the code when the step needs them; ask the planning session when a choice is the user's.

**Report:** don't hand back before the tests have run; scratch scripts named `b27-*`; at the end the commits, tests, what's not done and one `b27-keep.md`. Near your context limit, write a "Where it stands" section at the top of this file and stop.
