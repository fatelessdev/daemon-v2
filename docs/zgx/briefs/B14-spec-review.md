# B14: spec review on zgx (three parts: a, b, c)

Part of the zgx move's notes; the index and the handoff prompt are in `docs/zgx/HANDOFF.md`. Follow `briefs/README.md`, "Every brief". Opus 5.5 at high effort, one part per builder, in order. Code in the worktree `.claude\worktrees\zgx-upstream-merge-349f10`, branch `claude/zgx-upstream-merge-349f10`. **Do not commit**; the planning session reviews and commits. Never touch the Droid daemon on port 37643; launch no zgx app (tests only).

## Sources, read first

- `docs/zgx/findings/5.23-spec-review-on-zgx.md` whole: Factory's behaviour (§1, every line cited), GPUI's (§2), zgx's (§3), the design (§4: R1, R2, P1, C1, hooks H1 to H6), strings (§5). It is reviewed and ticked.
- `docs/zgx/decisions.md`, "Session 22's questions": the user's answers. **They override §4 where they differ:**
  - **Comments are Zeron's cards under the paragraph they mark** (layout B): no 200-point rail, so `spec_comment_rail.rs` is not ported and H4 hands back no laid-out tops. Every comment gets its own card, even one made inside another's marked text.
  - **Mission proposals open in the Plan tab, Mission kind** (Factory's desktop app). A sent-back proposal's card reads **"changes requested"**, not Factory's "Interrupted".
  - **H6 is built**: the Plan tab closes on Close and after every finished submit, as Factory.
  - **H3 and H4 are built now** as Daemon hooks.
  - Deviation 84 (no editor), 87 (Download asks where to save) and 89 (the card's three small buttons) carry over.
- `docs/zgx/reference/zgx-droid-spec-review.md` (where the zgx pieces are), `reference/zgx-plugin-ui.md`, `reference/zgx-droid-proxy.md`. Run `bun docs/zgx/reference/fresh.ts --rev claude/zgx-upstream-merge-349f10` first.
- GPUI, the behaviour reference (frozen, don't edit): `crates/ui/src/harness/spec_review.rs`, `spec_review_view.rs`, `crates/ui/src/shell/spec_review.rs`; the driver `crates/harness/src/droid/permission.rs`.
- Factory: `references/re/factory-re/extracted/pretty/renderer-index.js` (R:) and `i18n-en.js` (I:); Droid in `droid/`.

## Rules for every part

- Factory is the spec: every behaviour traces to a Factory line or the user's answer; name it in a code comment.
- Daemon's code in new files; Zeron's files get small hooks only (AGENTS.md). Say in your report which upstream files you touched and how many lines.
- **The v2 template guard:** the user decided Daemon's hooks are default-only (not copied into `ui/templates/zeron-v2`). After touching a Zeron UI file that has a v2 copy, re-bless: `ZERON_V2_BLESS=1 cargo test --bin zeron-zgx zeron_v2_is_in_step`.
- Builds: PowerShell, vcvars64 loaded, `RUST_MIN_STACK=8388608` (memory `build-env-windows`; the `rust-build-cache` skill). Tests: the new unit tests, `plugins::droid`, `i18n_tests`, and the GPUI crate still compiles (`cargo check -p comet-ui` or the workspace's name for it).
- Deviation rows go in the worktree's `references/factory-deviations.md` (next number: 138), each with what Daemon does, what Factory does (its line), why, who decided (**user**, session 22), state.

## B14a: the rules, the proxy, the question and the card

1. **R1** `apps/zgx/src/droid_spec.rs`: move `harness/spec_review.rs`'s rules with their tests (`outcome`, `handoff_offered`, `levels`, `effective`, `next_level`, `approval_outcome`, `line_number`, `feedback`, `card`). Make `card` Factory's: `ktl`'s refusal sentence (bare or after "Error: ") is rejected; `eke`'s seven exact sentences and the batch-cancel substring are interrupted; the order of `Wjn` R:408527-408539. Add the mission card (`lQn` R:436322-436334) except that a cancelled proposal reads "changes requested" (deviation row). `loading` follows `PD`/Streaming only if `chat.rs` can tell a call's input still streams; say which.
2. **The driver** (`crates/harness/src/droid/permission.rs`): a `ProposeMission` request becomes a review like the spec's (header and `prefill` carrying `{ kind: "mission", proposal, … }`), answered `proceed_once` with the comment, or `cancel` then the comments as a message, as `Plu` R:900966-900993. Replaces the TUI's three-option question.
3. **H1** (`chat.rs` `ask_value`/`session_value`): a review's question is published as `ask = { request, kind = "review" }` (the composer draws nothing) and handed to the proxy.
4. **R2** `apps/zgx/src/plugins/droid/spec.rs` + `spec_bridge.rs`: publishes `reviews[chat]` and the ops `review_answer`, `review_retry`, `review_save`, `review_file` as 5.23 §4 R2 says, including the new-chat handoff (poll `TakeSpecHandoff`, open the new session as a chat with the planning chat's config, `plan = false` and the approved level, send `initialPrompt`, answer `{ chat }`; failure "Failed to continue the spec in a new chat").
5. **H2 + C1**: the transcript card for `ExitSpecMode` and `ProposeMission` rows (`tool_row`'s `review` field, `ui/ds/review_card.luau`, threaded like `open_subagent`), opening the Plan tab pending or read-only. The Plan tab itself is B14b: until then, `open_review` may open a placeholder tab of kind `droid-plan`.
6. **H5**: Escape does not stop a chat whose `ask` is a review (`store.luau` `escape`, `escape_chat`).
7. Rows: the sent-back proposal's word; missions now in the panel (if any row said otherwise); the v2 bless (one row for all of Daemon's hooks being default-only, naming B3, B10 and this brief's).

## B14b: the Plan tab without comments

P1 (`plugins-builtin/droid/plan_pane.luau`, `plan_bar.luau`, locales): header, the plan through `@ds/markdown` unwindowed, the approval bar (autonomy button with bars, Keep iterating / Request changes, Approve Spec / Approve Mission with the This chat / New chat menu, spinners, "Starting new chat…"), the failure bar, Mission kind (no autonomy, no new-chat menu, Request changes needs a comment), the opener on the chat page, and **H6** `panel.close_tab { key }` so Close and every finished submit remove the tab. Factory's words exactly (§5).

Also in B14b (the user, session 22, row 140): an engine call that reads an `ExitSpecMode` / `ProposeMission` call's input from the run journal (beside `ReadToolOutput`), so an answered card shows its title and opens the Plan tab read-only with its plan, as Factory's card. Zeron's document is not changed. Row 140 then closes (state, and "Writing spec…" stays as built: zgx has no input-streaming state). B14a's notes are in `reference/zgx-droid-spec-review.md`, "What B14a built".

## B14c: comments

**H3** (the selection with block and character offsets lent to the Droid plugin), **H4** (standing marks on `@ds/markdown`: accent wash, underline, a click on a mark gives its id), the "Add comment" bar over a selection (message-plus, acts on click; no Bold/Italic/Code, deviation 84), and **each comment as Zeron's `CommentCard` under the paragraph it marks** (draft as `InlineComposer`'s look with Factory's words and keys: Enter saves, Escape cancels, ⌘Enter too; body edited in place; Delete), every comment its own card. Feedback text and line numbers from R1. Row: rewrites 83 for zgx (cards under the paragraph, every comment a card).

Also in B14c (the user, session 22, on B14b's rows): **142** a small SDK call for a plugin to focus the composer, used after a spec is sent back (`Plu` R:900981-900986); **143** pictures in the plan loaded as Factory's `QPo`/`IWd` (R:859185-859440): a web address drawn as is, a file path read through Droid's daemon (`getWorkspaceFileContent`, base64) once near the viewport, retried after 1 s doubling to 15 s, with loading and error states. Close both rows. Row 141 (tab strip kept) stays, now decided by the user.

## Report (each part)

What you built, file by file; which upstream files and how many lines; the tests run and their counts; deviation rows added; anything you couldn't trace to Factory or the decisions (stop and say it rather than guess); the keep-file's path.

## Status

- B14a: built by an Opus builder, reviewed, tests rerun by the planning session (plugins::droid 96, i18n_tests 4, spec 20), committed `4add3969` (session 22). Its open points: row 140 (answered in B14b); `chat::tests::a_reload_moves_nothing` failed once under load in the full run, passes alone.
- B14b: built by an Opus builder (two real bugs found by its tests and fixed: a NUL byte in `review_open.luau`, a function tooltip in `plan_bar.luau`), reviewed, tests rerun by the planning session (plugins::droid 98, i18n_tests 4, surfaces 6), committed `bc6cc5be`. Open: `with_message` in `spec.rs` is now called only by its unit test (delete or keep in B14c); under the v2 template `close_tab` does nothing (row 139).
- B14c: built by an Opus builder (resumed once after an app restart), reviewed, tests rerun by the planning session (plugins::droid 100, i18n_tests 4, plugins::grants 8, markdown 3), committed `6c7da645`. Rows 142, 143 closed; 144 to 150 the user's. **B14 is done.**
