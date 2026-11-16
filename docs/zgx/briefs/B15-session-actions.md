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

- B15a: built by two Opus builders (the first died with session 22 after the harness half; the second finished it, session 23), reviewed, tests rerun by the planning session (harness `droid::` 130, zgx `plugins::droid` 114, `plugins::grants` 8, `plugins::plugin_menus` 2, `i18n_tests` 4, v2 guard in step; engine, proto, GPUI compile), committed `d5a52689`. Its map: `reference/zgx-droid-session-actions.md` (from its keep-file). The chat-making helper `apps/zgx/src/plugins/droid/new_chat.rs` has `archive_source` for B15b; moving the pin is B15b's to build. Open for the user: rows 151 (a typed command stays as the person's message), 152 (Cancel live while starting), 153 (the breakdown's eight colours); the handoff chat takes Droid's title, unrenamed (as GPUI and Factory's `ly`); a toast for a command that finished while its chat wasn't shown comes when the chat is shown again.
- B15b: built by an Opus builder (session 23), reviewed, tests rerun by the planning session (harness `droid::` 130; zgx 237 across `plugins::droid`, `plugins::grants`, `plugins::plugin_menus`, `i18n_tests`, `sessions::tests`, `chat::`, the v2 guard; engine, proto, GPUI compile), committed `8f4d7bf3`. The button sits in Zeron's existing `chat.message.actions` hook (no Zeron UI edit); one Zeron Rust edit, `sessions.rs` `move_pin` (+18). Its map is in `reference/zgx-droid-session-actions.md`, "Rewind (B15b)". Open for the user: row 154 (the modal reads the messages from Droid's daemon, not the loaded ones the user's 5.24 Q6 answer named), row 155 (the pin moved, the old chat unpinned, as GPUI; Factory leaves the old pin), the pick step built but unreachable (only `/rewind-conversation` opens it, left out by row 33: keep it or drop it?), a Missions 2.0 lead gets no Rewind (the builder's reading of Factory's mission state), the icon is Factory's own glyph drawn inline (Zeron's set has none).
- B15c: built by the planning session itself (session 24), with B15b's leftovers the user decided (rows 154 and 155, `/rewind-conversation` added; a Missions lead keeps no Rewind, Factory's rule). Committed `f6a2b9ac` (the user's word, session 24). Map: `reference/zgx-droid-session-actions.md`, "Copy, search, trust (B15c)". Tests: harness `droid::` 135 and `--test droid` 11; proto 132; zgx whole suite 840 passed, the 10 known upstream Windows failures only (after the SDK was re-copied into `plugins-dev`, `sdk_copies_match_canonical` and `examples_tests` pass); engine and GPUI compile. Zeron v2 copies neither palette file, so the v2 guard is untouched. Rows: 56 rewritten for zgx, 156 (silent trust), 157 (search from 2 characters), 158 (how the search rows read: the builder's, waits on the user's OK), 159 (Escape), 160 (archive). Open for the user: row 158. Then, as the user asked: `/rewind-conversation` hidden in a child chat, the engine stamping a child chat's Droid runs (`zeronChildChat`, `sessions.rs` `dispatch_inner`; row 33), committed `f9533441`. The in-app check is put off (the user, session 24: "dont do the haiku in app check for now").
- Test commands for every part (PowerShell, vcvars64 loaded, `$env:RUST_MIN_STACK=8388608`; no param() block in helpers):
  - Load env: run `cmd /c '"C:\Program\VC\Auxiliary\Build\vcvars64.bat" >nul && set'` and set each `NAME=value` line.
  - Harness: `cargo test --locked -p zeron-harness droid::` (check the package name in `crates/harness/Cargo.toml`).
  - Engine/proto compile: `cargo check --locked -p zeron-engine -p zeron-proto` (names as in their Cargo.toml).
  - GPUI still compiles: `cargo check --locked -p <crates/ui package name>`.
  - zgx, from `apps/zgx`: `cargo test --locked --bin zeron-zgx plugins::droid`, `… i18n_tests`, `… chat::`, `… plugins::examples_tests` (if the SDK changed), the new tests by name; v2: `$env:ZERON_V2_BLESS=1; cargo test --locked --bin zeron-zgx zeron_v2_is_in_step`.
  - Known unrelated: ten upstream Windows-only failures; `chat::tests::a_reload_moves_nothing` under load.
