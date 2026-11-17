# B18: the fixes R26's in-app check asked for (four parts: a, b, c, d)

Part of the zgx move's notes; the index is `docs/zgx/HANDOFF.md`. Follow `briefs/README.md`, "Every brief". Opus 5.5 at high effort, one part per builder. Code in the worktree `.claude\worktrees\zgx-upstream-merge-349f10`, branch `claude/zgx-upstream-merge-349f10`. That branch now holds the Zeron 0.3.7 merge (`b5f41110`, `d8b975d4`); R26 ran on `f9533441`, just before it. **Do not commit**; the planning session reviews and commits. Never touch the Droid daemon on port 37643, the user's droid.exe or the installed Daemon. Launch no zgx app: test with unit tests and the headless Droid harness (`.claude/skills/verify-droid-harness/`, its `wider/serve.ts` and `wider/r26_triggers.ts`), never the window.

The user asked for these fixes on 2026-11-17 ("Yes, fix them", after R26's results). That covers fixing each failure the way Factory does it. It does **not** cover a new behaviour or a departure from Factory. If a fix needs either, stop and report the choice, with Factory's code beside yours ([[check-before-building]] in `MEMORY.md`).

## Sources, read first

- `docs/zgx/briefs/R26-in-app-check.md`, the items and the "Result" table (what each item expected, and what the check saw).
- Evidence (git-ignored, in the worktree): `.claude/skills/verify-droid-harness/evidence/20261117T035103Z-r26-in-app/` (`checks.md`, screenshots `NN-*.png`); the serve.ts wire log `.claude/skills/verify-droid-harness/evidence/2026-11-17T03-50-26-635Z-serve/wire.jsonl`; the test zgx's data and logs `%USERPROFILE%\.daemon-zgx-test\` (read only; `logs\`, `zgx-stderr.log`).
- The briefs that built each piece: B14 (spec review), B15 (session actions), B12 (Migration tab), B11 (listener, flow). The references they name in `docs/zgx/reference/`.
- Factory: `references/re/factory-map.md` and the unzipped `references/re/factory-re/` (see `AGENTS.md`).

## Rules for every part

As B14's "Rules for every part": cite Factory's line or the user's answer for each behaviour; prefer new files and small hooks; re-bless the v2 guard after touching a Zeron UI file that has a v2 copy; build env (vcvars64, `mbx`, `RUST_MIN_STACK=8388608`; see `MEMORY.md` build-env-windows); tests: `plugins::droid`, `i18n_tests`, the crate tests you touch, new tests for each fix (each must fail before the fix), and GPUI must still compile. Add deviation rows to the worktree's `references/factory-deviations.md` only for a decided difference.

A long `cargo mutants` run is going in `C:\Users\dashi\Documents\daemon-v2-test-cleanup`. Leave it alone. It makes builds slow, and other B18 builders may be holding the cargo lock: wait for it, don't kill anything.

Diagnose first (the `diagnosing-bugs` skill), and write the cause with its file and line in your notes before changing code. Where the planning session's lead below turns out wrong, say so.

## B18a: the Droid driver and the engine (Rust)

1. **Item 3: Droid's commands never reach the `/` menu.** The top chat's `/` lists only Zeron's own commands. Lead: zgx fills `/` from `chat.invocations` (`apps/zgx/src/completion.rs`), which calls the engine's `ListCommands` (`crates/engine/src/rpc.rs` ~3531). That runs `registry.discover_commands` → `Harness::commands_for(cwd)` (`crates/harness/src/lib.rs` ~403, default empty). The Droid harness doesn't implement it. Its list (`app_commands::rows` plus Droid's custom commands and skills) is only emitted as `AgentEvent::AvailableCommands` from a running session (`droid/session.rs` `advertise_commands` ~745). Nothing in the engine reads that event (`crates/doc/src/parts.rs` ~789 says the engine caches it per harness; no code does). The list depends on the chat: `/rewind-conversation` is not offered in a child chat or a mission, and `/create-skill` not while a mission holds it (`Offer`). So the menu needs the chat's own list. Choose the way that edits the least upstream code and still gives a chat with no run yet the right list. Two to weigh: (a) the engine keeps the last `AvailableCommands` per chat, and `ListCommands` with `chatId` answers from it (this makes the proto comment true; check what it changes for the ACP, pi and opencode drivers, which also emit it); (b) a chat-aware `commands_for` on the Harness trait that the Droid driver fills. Item 3's other half must still hold: `/rewind-conversation` is absent in a child chat. GPUI's harness mode (frozen) is the behaviour reference: `crates/ui/src/harness/commands.rs`.
2. **Item 7: Keep iterating, the revised spec is cancelled at once.** The wire log shows the revised `ExitSpecMode` went out. Droid sent `waiting_for_tool_confirmation`, then streamed again 5 ms later, then went idle: something answered the second review before any card could show. Lead: `droid/session.rs` ~1755 answers `daemon.request_permission` with `permission::cancel()` when `self.input` is `None` (set in `droid/mod.rs` ~928), or when the window's answer future resolves empty (`unwrap_or_default`). Find which, and why in this flow: the comments go in as a message (`plan_pane.luau` submit; GPUI `droid_spec.rs` feedback), possibly a new run or a delivery into the running turn. Then fix it. The first card must read "Changes requested", not "Failed", and the revised card "Review Release checklist (revised)" / "Awaiting review", with its Plan tab opening (R26 items 7 to 9; B14 has Factory's lines). The card state may live in the plugin (`plan_bar.luau`, `plan_pane.luau`, `droid.luau`); if so, that change belongs here too, and you tell B18b's builder through your report. Also item 10: "SPEC_REVIEW again" got a "DONE Error…" reply and no card. Check whether it is the same cause, carried over from item 7.
3. Extend `wider/r26_triggers.ts` (or a new headless script beside it) so it fails on today's code for both bugs. For item 7, answer the first review the way the window does (through the engine, not with `client.respond`) and check the second review waits for an answer.

## B18b: the spec review's look (Luau, `apps/zgx/plugins-builtin/droid/plan_*.luau`)

1. **Item 4: two "Approve Spec" buttons.** The Plan tab's footer draws two stacked `#droid-plan-approve` buttons (screenshot 10, y746 and y774). Factory has one split button (B14). Find what draws twice, for example a node mounted twice or a hook filled twice, and fix it, with a test that counts them.
2. **Item 6/7: the quote in the sent comment.** The message read `> un the unit and integr (@line:7)`. Check whether `plan_comments.luau` quotes exactly the selection (then the checker's drag simply started after the "R", and nothing is wrong) or loses a character. Fix only a real loss, and say which it was.
3. Take the card-state change from B18a's report if it lands in these files. Coordinate through the planning session, not by editing B18a's files.

## B18c: the Migration tab and the listener flow (Luau, `ledger_pane.luau`, `auto_flow.luau`, `auto_pane.luau` and their Rust bridges)

1. **Item 19: the view doesn't hold on the newest History entry.** In the Migration view, h1 stays at the top and h8 lower down, and a scroll doesn't move it (screenshots 33, 34). Expected: Factory's `qsc` (pinned to the newest entry until a scroll or a click), as built in `6cfb738b`.
2. **Item 21: "Agent unavailable".** The assignment rows read "Agent unavailable", with no "Builder" name and no tooltip (screenshot 36). Find whether the seed's agents fail to resolve (an id mismatch between the ledger and the roster) or whether the pane reads the wrong field.
3. **Items 23 and 24: Sentry sweep's Dashboard draws no flow** (screenshots 38, 39, 47). Expected: the flow with its stages, the faces coloured as `f9f694ef` does, and a hover on Triage.

For each one: is it the code, or the R26 seed (`wider/` seed scripts)? Fix whichever is wrong. A seed fix goes in the skill's scripts, which are git-ignored: list the changed files in your report.

## B18d: the plugins unloaded mid-run (investigate; fix only if the cause is clear)

During R26 item 15, about 04:10:47Z, three seconds after an engine start logged at 04:10:44Z, zgx reported "The system cannot find the path specified. (os error 3)" for `C:\Users\dashi\.daemon-zgx-test\plugins\.loaded\{droid,git,github}\<hash>\init.luau`. The file existed (written 2026-11-16 22:20). Workstreams and Automations then said "Its plugin isn't on right now." until zgx was relaunched. Several of the worktree's `zeron-engine` processes were alive at once. The last action before it was `/create-skill`'s "Start skill creation", which makes a new chat. The first zgx's stderr was overwritten by the relaunch; what the checker captured is in `checks.md` ("Odd: plugins unloaded mid-run").

Find out who writes and who removes `plugins\.loaded\` (zgx's plugin loader, the engine, or both) and why an engine (re)start or a second engine could pull the folder out from under a running zgx. Read the code, the test zgx's logs in `%USERPROFILE%\.daemon-zgx-test\logs\` and what's left on disk. If the cause is a Zeron bug, the fix belongs upstream: report it with the evidence, and patch here only with the smallest hook. If it is ours (a Daemon change), fix it. Either way, report the cause, the evidence lines and whether it can hit the installed Daemon.

## Report (each part)

As B14's: for each fix, the cause (file:line), the change, the Factory line or user decision behind it, the test that failed before and passes now, the commands run with their results, what you couldn't check, and your keep-file. B18a and B18b: anything the other part must take.

## Status

- 2026-11-17: written by session 26 after R26. a, b, c, d handed to Opus builders.
