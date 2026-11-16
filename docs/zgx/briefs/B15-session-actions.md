# B15: session actions on zgx (three parts: a, b, c)

Part of the zgx move's notes; the index and the handoff prompt are in `docs/zgx/HANDOFF.md`. Follow `briefs/README.md`, "Every brief". Opus 5.5 at high effort, one part per builder, in order, after B14. Code in the worktree `.claude\worktrees\zgx-upstream-merge-349f10`, branch `claude/zgx-upstream-merge-349f10`. **Do not commit**; the planning session reviews and commits. Never touch the Droid daemon on port 37643; launch no zgx app (tests only).

## Sources, read first

- `docs/zgx/findings/5.24-session-actions-on-zgx.md` whole (reviewed and ticked): per action, Factory's behaviour with its lines, GPUI's, zgx's, where it goes; "What the proxy must add"; "Hooks in Zeron's files".
- `docs/zgx/decisions.md`, "Session 22's questions": **the user's answers override the file's leans:**
  - Kept `/` commands stay commands, listed by the Droid driver and run by the engine; **no argument hints**, descriptions word for word minus "(alias: compact)". `/handoff <text>` passes instructions.
  - **`/context` is removed**: a click on Zeron's context ring opens Factory's breakdown (`pkl`) for a Droid chat (hook in `ui/ds/composer.luau`); the hover card stays.
  - **`/cwd` is not built** (backlog). No "Stop agent?" dialog (Zeron's Escape kept). No "Previous Session".
  - **Rewind**: Factory's per-message hover button (hook in `ui/ds/transcript.luau`, on `nb`'s conditions R:875789, R:875760) and Factory's `fWd` modal exactly (numbered rows, chevrons, 360 px, list read from loaded messages, Cancel or Back, "Rewind" / "Rewinding…").
  - `/create-skill`: Factory's guard (hidden while the mission runs unpaused).
  - Copy as Markdown: Factory's format with tool calls (`b0a`/`y0a`).
  - Session search: Droid's rows from **2 characters**, no wait beyond the palette's own.
  - **Folder trust: no dialog.** The Droid driver, when it starts a session, checks the folder (`daemon.check_folder_trust`) and if a prompt would be required trusts it (`daemon.trust_folder` on the root). No Zeron hook.
- References: `reference/zgx-droid-proxy.md`, `reference/zgx-plugin-ui.md`, `reference/zgx-droid-session-watch.md`; B14's keep-file if merged by then. Run `fresh.ts` first.
- GPUI (frozen, behaviour reference): `crates/ui/src/shell/droid_*.rs`, `crates/ui/src/harness/{commands,compress,create_skill,session_markdown,folder_trust,loops}.rs`.

## Rules for every part

As B14's "Rules for every part" (`briefs/B14-spec-review.md`): Factory's line or the user's answer for each behaviour; new files, small hooks; re-bless the v2 guard after touching a Zeron UI file with a v2 copy; build env; tests (`plugins::droid`, `i18n_tests`, new unit tests, GPUI still compiles); deviation rows in the worktree's `references/factory-deviations.md`, continuing after B14's last number.

## B15a: the proxy's actions and the commands

`droid.session_act(chat, action)`; the one chat-making helper (create with the source's cwd, config and space, bind, rename, optionally move the pin and archive the source with force, open with text in the composer); `/compress` (working line and toast, deviation 43), `/handoff <instructions>` and its continuation note at `hook:chat.transcript`; `/create-skill` (dialog `create_skill.luau`, Factory's words; `harness/create_skill.rs` and its `.md` texts moved beside the proxy; Factory's mission guard; the first message by `daemon.add_user_message` on the fork); the context breakdown dialog (`context_breakdown.luau`, `pkl` whole without the credits line; formatting rules in Rust) opened by a click on the ring. Rows: 33 edited (`/context` gone, `/create-skill`'s guard Factory's, no hints, `/cwd` not on zgx yet).

## B15b: rewind

The per-message hover button (hook in `ui/ds/transcript.luau`, filled by the Droid plugin), the `fWd` modal as a plugin `Dialog`, the idle guard and its toast, `LZd`'s steps (execute rewind, fork title, the picked message's text as the fork's draft, pin moved, old chat archived with force, open the fork) through the helper.

## B15c: copy, search, trust

Copy as Markdown (`zeron.menu { kind = "session", only = <Droid chats not a mission's agent> }`, the proxy publishing the Droid chat ids; `session_markdown.rs` moved with tool calls added; Factory's toasts). Session search (hook in `ui/screens/shell/palette.luau` plus an SDK call to register a result source; Droid's rows as `tof`: title, match count, "Running · project · time", up to 2 snippets; opening a hit through the helper). Folder trust in the driver. Rows: 56 rewritten for zgx (row menu, not a header menu); Escape keeps Zeron's (no "Stop agent?", `uy` R:876878); search from 2 characters (`Njo` R:922535); folder trust silent (`kOo` R:845478); the archive row decided in session 5 (5.24 "Loops, status line, archive…").

## Report (each part)

As B14's.

## Status

- Not started.
