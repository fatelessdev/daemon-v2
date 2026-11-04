# E08: prime-agent (PrimeIntellect-ai/prime-agent) — context management and the RLM REPL

Source: `src/repos/prime-agent` (shallow clone, HEAD `ea9d960`, release v0.10.2 #3789). Read-only. Nothing was built, installed, or run.
Citations: `P/...` means `src/repos/prime-agent/...` relative to ROOT. Line numbers were checked against the files. Prompt text inside fenced blocks is generated from the source literals, so it is verbatim (Rust `\n`/`\"` escapes decoded).
Labels: **[code]** = verified in source. **[doc]** = only in README, CHANGELOG, comments, or prompts.

---

## Direct answers

- **Is it really RLM?** Partly. The model's only tool in daemon sessions is `python_repl` (`P/crates/pa-daemon/src/agent_engine/lifecycle.rs:1167-1168`). `bash()`, `edit()`, `rlm.*`, `compact.*`, `agent_message.*` are Python functions in that persistent REPL (`P/crates/pa-core/src/prompts/layers/core.md:1-5`). Two parts of the RLM pitch are not implemented as described. (a) **[code]** Nothing binds the user prompt or any input into a REPL variable. The bootstrap only binds `rlm`, `bash`, and `mcp` (`P/crates/pa-core/src/kernel/bootstrap/runtime_code.rs:36-40`). The README's "prompt-as-a-variable" (`P/README.md:38`) is therefore a practice the model is told to follow (`P/crates/pa-core/src/prompts/layers/usage.md:9-11`), not a mechanism. (b) **[code]** A "sub-call" is never a cheap one-shot LLM call. There is no `llm_query`-style host request. Every sub-call is `rlm.spawn`, which creates a full child agent session with its own worker process, kernel, and context window (section 2, step 12).
- **What is in the root context each turn?** System prompt (static layers, then a dynamic tail), then an optional `[harness-digest]` message, then an optional `[compaction-summary]` message, then the retained messages (including custom rows such as child notices and `[python-state]`), then the new prompt. Python tool results are appended verbatim, capped per cell (section 2, step 3).
- **Compaction:** one LLM call summarizes everything before a cut point (about 20k recent tokens are kept). The summary is committed as one JSONL row. REPL variables are not touched. The full transcript stays on disk (section 5).
- **Recursion guard:** default max depth is 2 (`P/crates/pa-core/src/session_engine/rlm_host.rs:264-265`). There is no cap on children per parent or on total fan-out that I could find.
- **Training, RL environments, evals, measured results:** none in this repo. See section 6.

---

## 1. What it is

- **Product:** Prime Agent, "A Self-Improving RLM Harness" (`P/README.md:11-12`). A Rust workspace of ten `pa-*` crates (`P/AGENTS.md:182-199`) plus an embedded Python runtime (`P/prime-agent-runtime/src/rlm/`, about 13.5k lines including `factory.py` at 5.3k). The Rust code is a port of an earlier TypeScript product; parity with the TS binary is a merge gate (`P/AGENTS.md:24-27`, `:133-142`).
- **Maturity:** shipping product (version 0.10.2 release, CI workflows, Homebrew/installers in `P/packaging`). Heavily tested: about 194 Rust test functions in compaction and RLM files and about 748 Python test functions in `P/prime-agent-runtime/test` (counted by grep, not run).
- **Loop structure:** a supervisor daemon starts one worker process per active session (`P/AGENTS.md:211`). The worker runs a turn loop (`P/crates/pa-daemon/src/agent_engine/turn/run_loop.rs:44`). Inside a turn, the pa-agent loop runs model calls and tool rounds (`P/crates/pa-agent/src/agent_loop/run.rs:120-150`). The tool description is quoted in section 4.23 (`P/crates/pa-core/src/tools/ipython.rs:352-354`).
- **Sub-agents:** `rlm.spawn` creates a child worker. Children are persistent sessions that show up in a roster and can be collected, messaged, renamed, or deleted (`P/prime-agent-runtime/src/rlm/__init__.py:179-202`, `:339-345`, `:409-443`, `:478-497`).

### Host requests the REPL can make (the whole "tool surface" to the host)

Found by grepping `host_request("...")` in the runtime and `register("...")` handlers in the Rust crates: `rlm.run` (spawn), `rlm.create_session`, `rlm.find_models`, `rlm.list_subagents`, `rlm.collect`, `rlm.delete_subagent`, `rlm.progress.note`, `rlm.rename`, `compact.status`, `compact.run`, `refine.status`, `refine.run`, `goal.create/get/complete`, `rlm_heartbeat.create/list/update/delete`, `agent_message.send`, `agent_observe.list/get/recent`, `mcp.config/refresh`, `model.info`, `factory.progress`. No request sends a prompt to a model and returns text. That is the gap an RLM "sub-LLM call" would fill.

---

## 2. Context pipeline (one long session)

**Step 1. Static prefix and dynamic tail of the system prompt [code].** The system prompt is built from layers: `core.md`, `usage.md`, `opinionated.md`, plus per-model extras (`P/crates/pa-core/src/prompts/system_prompt.rs:109-150`). Everything after that is the dynamic tail, in fixed order: packages, project context (`AGENTS.md` discovery), skills inventory, MCP servers, environment (date, cwd, conversation-log path, image capability), and session role (`:152-237`). A test pins that the static prefix is byte-identical across sessions that share the same inputs (`P/crates/pa-core/src/prompts/system_prompt.rs:465-485`). The session-role lines state the depth (`:293-337`), and for child agents they name the parent and the `[task from parent]` label.

**Step 2. Kernel boot [code].** The Python kernel starts lazily or is prewarmed (`P/crates/pa-core/src/session_engine/engine.rs:532-537`). The bootstrap imports `rlm` and pre-imports the Python skills (`P/crates/pa-core/src/kernel/bootstrap/runtime_code.rs:36-40`). It does not bind any user input.

**Step 3. What the model sees each turn [code].** In order:
1. The system prompt (step 1).
2. A `[harness-digest]` user message, if the newest digest is in the built context (`P/crates/pa-core/src/session/mod.rs:358-400`, `P/crates/pa-core/src/session_engine/messages.rs:16-17`). It holds the persistent memories and prompt notes, ranked by the goal and recent text, capped at 3 entries per kind, 10 refinements, and 140 characters per entry (`P/crates/pa-core/src/refinement/mod.rs:17-19`).
3. If a compaction exists on the active branch, a `[compaction-summary]` user message holding the summary, then the entries from `first_kept_entry_id` onward (`P/crates/pa-core/src/session/mod.rs:441-480`; wrapper at `P/crates/pa-core/src/session_engine/messages.rs:392-411`).
4. Retained messages. Custom rows are sent too: child notices, agent messages, and the newest `[python-state]` row (`P/crates/pa-core/src/session/mod.rs:355-405` keeps only the newest copy).
5. Python tool results, each capped at 65,536 characters per stream (see section 3).

Tool schemas: `python_repl` only (daemon). Images: 4,800 characters of token estimate each (`P/crates/pa-core/src/session_engine/compaction.rs:115-129`).

**Step 4. Token counting [code].** Two estimators. The live estimate uses the last valid assistant `usage` as an anchor and adds chars/4 for the messages after it (`P/crates/pa-core/src/session_engine/compaction.rs:220-255`, chars/4 at `:81-146`). `tokensBefore` uses the same estimate (`P/crates/pa-core/src/session_engine/compact_session.rs:99-105`). Usage from error or aborted turns is ignored (`:58-66`).

**Step 5. Trigger threshold [code].** Defaults: 95% of the window (`P/crates/pa-core/src/session_engine/compaction.rs:17-18`), reserve 16,384 tokens (`:12`), keep-recent 20,000 tokens (`:13`). The effective threshold is `min(max(W x pct, keep_recent + 2 x reserve + 1), W - max_output - max(reserve, 4,096))` (`:152-184`). The code comment says the output-budget term is a deliberate fix over the TypeScript version (`:160-170`). Worked values from the tests: a 1,048,576-token window with 32k output fires at about 996k (`:694-700`). A 131,072-token window with 32,768 output fires at 81,920 (`:703-710`). Settings: `compaction.enabled`, `compaction.thresholdPercent` (1-100), `reserveTokens`, `keepRecentTokens`, `agentCallable` (`P/crates/pa-core/src/settings/types.rs:100-111`, `P/crates/pa-core/src/session_engine/engine.rs:362-372`, `:805-814`).

**Step 6. Trigger points [code].** Compaction can start from six places:
- (a) **Mid tool loop (daemon only).** After each tool round, the agent loop calls `should_stop_after_turn` (`P/crates/pa-agent/src/agent_loop/run.rs:135-150`). The daemon hook checks the threshold (`P/crates/pa-daemon/src/agent_engine/lifecycle.rs:1196-1250`). If due, the tool loop yields, the compaction runs, and the same tool run continues without a new user message (`P/crates/pa-daemon/src/agent_engine/turn/model.rs:385-447`). The print/headless engine passes `None` here (`P/crates/pa-cli/src/print_runtime.rs:855`), so print mode does not do this.
- (b) **Pre-turn.** At the top of each model turn in the turn loop, including the first turn after an admitted prompt, the overflow check runs, then the threshold check (`P/crates/pa-daemon/src/agent_engine/turn/run_loop.rs:44-56`). The code comment says "a stale overflow error gets its compact-and-retry attempt on the newly admitted prompt, then an earlier threshold crossing compacts first."
- (c) **Settled turn end.** After the turn-boundary requests are consumed, the threshold check runs (`P/crates/pa-daemon/src/agent_engine/turn/run_loop.rs:166-171`; `P/crates/pa-daemon/src/auto_compaction.rs:40-80`).
- (d) **Agent request.** `compact.run(instructions)` schedules a compaction. It is consumed at the turn boundary (`P/crates/pa-core/src/session_engine/turn_boundary.rs:257-295`, `:128-137`; `P/crates/pa-daemon/src/agent_engine/turn/boundary.rs:30-33`).
- (e) **User.** `/compact` and the RPC path run the same pipeline (`P/crates/pa-core/src/session_engine/compaction_arms.rs:160-238`).
- (f) **Provider overflow error.** `is_context_overflow` recognises provider error text, a silent over-window usage, and a length-stop with zero output (`P/crates/pa-ai/src/utils_inner/overflow.rs:57-110`). The daemon then compacts once and re-issues the turn (`P/crates/pa-daemon/src/overflow_compaction.rs:1-12`, `:66-90`; `P/crates/pa-daemon/src/agent_engine/turn/run_loop.rs:93-103`). The failed assistant row is dropped first (`P/crates/pa-core/src/session_engine/compaction_arms.rs:49-51`). A second overflow is reported, not retried (`P/crates/pa-daemon/src/overflow_compaction.rs:19-27`).

**Step 7. Prepare [code].** Under the session lock (`P/crates/pa-core/src/session_engine/compact_session.rs:152-226`):
- Skip if the branch already ends in a compaction (`P/crates/pa-core/src/session_engine/compact_session/prepare.rs:65-67`). Skip if there is nothing to summarize (`:111-113`).
- If a previous compaction exists, its summary becomes `previous_summary` and its `firstKeptEntryId` becomes the boundary (`:72-89`). File-list blocks are stripped from the old summary first (`P/crates/pa-core/src/session_engine/compaction_utils.rs:127-160`).
- Cut point: walk back from the end, accumulating estimated tokens until 20,000. Cut only at user, assistant, custom, bash, branch-summary, or compaction-summary entries, never at a tool result (`P/crates/pa-core/src/session_engine/compaction.rs:318-453`; test `:792-818`). If the cut lands inside a turn, the turn start is recorded as a split turn (`:436-451`).
- The newest kept assistant text (last 2,000 characters) becomes the recent-state anchor (`P/crates/pa-core/src/session_engine/compact_session/prepare.rs:104-107`, `P/crates/pa-core/src/session_engine/compact_session/recent_state_anchor.rs:6-46`).

**Step 8. Summarize [code].** Outside the lock (`P/crates/pa-core/src/session_engine/compact_session.rs:312-519`):
- Input is the entries from the boundary to the cut (`:174-189`). Tool-result rows are dropped (`:65-75`; test `P/crates/pa-core/src/session_engine/compact_session/tests/cut_math.rs:17-57`).
- The summarizer goes to the auxiliary model when its window fits the request, otherwise to the session model (`:322-361`). The comment says this avoids the cached prefix.
- Completion budgets: history call 80% of reserve, which is 13,107 tokens (`P/crates/pa-core/src/session_engine/compact_session/summarization.rs:9-11`). Split-turn prefix call 50%, which is 8,192 tokens (`:14-16`).
- Split turn: history and prefix calls run concurrently (`compact_session.rs:372-441`, `tokio::join!` at `:439`), then join under `Turn Context (split turn)` (`P/crates/pa-core/src/session_engine/compaction_exec.rs:99-101`).
- A reply cut at the output limit gets one retry with a shorter-summary instruction. A second cut-off is committed with a marker line in front (`P/crates/pa-core/src/session_engine/compact_session.rs:244-309`).
- Refused: an error, tool-call, aborted, or empty reply (`P/crates/pa-core/src/session_engine/compaction_exec.rs:199-227`).
- File-operation lists are appended as XML blocks (`P/crates/pa-core/src/session_engine/compact_session.rs:482-485`).
- The harness digest is rendered and attached to the compaction row (`P/crates/pa-core/src/session_engine/compact_session.rs:496-517`).

**Step 9. Commit [code].** Under the lock: abort check, then a check that the prefix is still intact, then `append_compaction` (`P/crates/pa-core/src/session_engine/compact_session.rs:531-562`). The row is appended. The old entries stay in the JSONL.

**Step 10. Rebuild [code].** The live loop context is replaced with `active_context()` (`P/crates/pa-core/src/session_engine/compaction_arms.rs:206-212`). `build_session_context` puts the summary first and then the kept entries (`P/crates/pa-core/src/session/mod.rs:441-480`). The kernel then gets a notice (`P/crates/pa-core/src/session_engine/compaction_arms.rs:220-226`). The notice first prunes variables over 16 MiB (`P/crates/pa-core/src/session_engine/ipython_state.rs:76`), then lists live names, capped at 200 names or 4,096 bytes (`:119-124`, `:171-`).

**Step 11. Next compaction [code].** The update prompt is used with the previous summary. The "recent-state anchor" is added after it so the summary can't lag the kept tail (`P/crates/pa-core/src/session_engine/compaction_exec.rs:44-79`).

**Step 12. Sub-call (`rlm.spawn`) [code].** The mechanics:
- The REPL sends `host_request("rlm.run", {prompt, kwargs})` (`P/prime-agent-runtime/src/rlm/__init__.py:179-202`). The host checks only that `prompt` is a string (`P/crates/pa-core/src/session_engine/rlm_host.rs:609-612`). There is no length cap on the spawn prompt.
- The daemon host refuses if `caller_depth >= max_depth` (`P/crates/pa-daemon/src/rlm_children/host.rs:85-90`). It reserves the name (`:98-106`), resolves the model (default: parent's), creates the child worker (`:132-146`; `create_child` at `P/crates/pa-daemon/src/rlm_children/lifecycle.rs:67`), and sends the child a kickoff row `[task from parent]` (`:205-208`). The spawn returns a handle `{rlm_child_id, name, session_dir, model}` at admission (`__init__.py:186-191`).
- The child runs as its own session, with its own context window and compaction. Its prompt says it is a child (`system_prompt.rs:322-335`).

**Step 13. Results coming back [code].** The parent gets the child's output only when it asks, or in a notice:
- `await rlm.collect(...)` returns `answer_text`, the child's final assistant text, capped at 65,536 characters with `...` appended (`P/crates/pa-daemon/src/rlm_child_model.rs:22`, `:207-214`; capture at `P/crates/pa-daemon/src/rlm_children/lifecycle.rs:478-506`). `timeout_ms=0` gives a non-blocking snapshot (`P/prime-agent-runtime/src/rlm/__init__.py:409-426`).
- The roster row (`list_subagents`) carries a preview capped at 160 characters (`P/crates/pa-daemon/src/rlm_child_model.rs:13`, `:188-192`).
- The child may send `agent_message.send(..., receiver_role="parent")`, capped at 16,384 characters (`P/crates/pa-core/src/session_engine/agent_messaging.rs:16`, `:177-190`).
- If the child never replies, the parent gets a `[child-exited: no-reply ...]` row with the last-text preview (`P/crates/pa-core/src/session_engine/rlm_notices.rs:11-14`, `P/crates/pa-daemon/src/rlm_children/lifecycle.rs:745-772`). A failed child gets `[child-failed ...]` with the error text. Both are delivered to the parent as a follow-up turn (`P/crates/pa-daemon/src/rlm_children/lifecycle.rs:875-905`).
- The child can send in-flight `rlm.progress_note` text: at most 512 characters, one per 10 seconds (`P/crates/pa-core/src/session_engine/rlm_host.rs:30-31`).

**Step 14. Depth guard [code].** The limit is checked when the child is spawned. Callers at depth `>= max` cannot spawn. With the default of 2, depth-0 can make depth-1 children, depth-1 can make depth-2 children, and depth-2 cannot spawn (`P/crates/pa-daemon/src/rlm_children/host.rs:85-90`; inline host `P/crates/pa-cli/src/print_rlm.rs:635-637`). The bound is resolved from chat override, then inherited, global setting, `RLM_MAX_DEPTH`, default (`P/crates/pa-core/src/session_engine/rlm_host.rs:358-385`). `rlm.create_session` is depth-0 only (`P/crates/pa-daemon/src/rlm_children/host.rs:323-324`).

**Step 15. Persistence and recovery [code].** After a compaction the session can be reopened from JSONL (section 5). The kernel's namespace survives a resume through a dill snapshot (`P/prime-agent-runtime/src/rlm/repl.md:161-189`).

---

## 3. Mechanism inventory

Cells use `/` for "or". Caps are characters unless noted. "Kept" means in the live context.

| # | Mechanism | What it does | Trigger | Kept verbatim / summarized / dropped | Where dropped material goes | Prompt-cache effect | Citation |
|---|---|---|---|---|---|---|---|
| 1 | Threshold compaction | One LLM summary replaces the prefix; about 20k recent tokens kept | Estimate over threshold (95% of window, floor, output-budget ceiling) | Kept: recent tail, digest. Summarized: everything before the cut. Dropped from live context only | JSONL keeps originals | One history-cache miss; system-prompt prefix unchanged (inference, not measured) | `P/crates/pa-core/src/session_engine/compaction.rs:152-201,274-316`; `P/crates/pa-daemon/src/auto_compaction.rs:40-80` |
| 2 | Mid-tool-loop yield | Stops tool loop after a round, compacts, resumes the same tool run | Threshold after a tool round (daemon only) | Same as 1; the continued run gets no new user message | JSONL | Same as 1 | `P/crates/pa-daemon/src/agent_engine/lifecycle.rs:1196-1250`; `P/crates/pa-daemon/src/agent_engine/turn/model.rs:385-447` |
| 3 | Pre-turn compaction | Compacts before an admitted prompt; does not re-issue | Threshold or overflow before a new prompt | Same as 1 | JSONL | Same as 1 | `P/crates/pa-daemon/src/agent_engine/turn/run_loop.rs:44-56` |
| 4 | Agent-requested compaction | `compact.run(instructions)`: summary at turn end, instructions in a user-instructions block | Model call; consumed at boundary | Same as 1, with focus text. Turn stops (see section 8) | JSONL | Same as 1 | `P/crates/pa-core/src/session_engine/turn_boundary.rs:257-295`; `P/crates/pa-daemon/src/agent_engine/turn/boundary.rs:30-33,113-160`; `P/crates/pa-daemon/src/agent_engine/turn/run_loop.rs:148-158` |
| 5 | Manual `/compact` | Same pipeline, user-triggered | User command or RPC | Same as 1 | JSONL | Same as 1 | `P/crates/pa-core/src/session_engine/compaction_arms.rs:160-238` |
| 6 | Overflow compact-and-retry | Drops failed assistant row, compacts, re-issues once | Provider overflow error, silent over-window usage, length-stop | Failed row dropped; rest as 1 | JSONL (the failed row stays on disk) | Re-issue on new prefix | `P/crates/pa-daemon/src/overflow_compaction.rs:66-90`; `P/crates/pa-daemon/src/agent_engine/turn/run_loop.rs:93-103`; `P/crates/pa-ai/src/utils_inner/overflow.rs:57-110`; `P/crates/pa-core/src/session_engine/compaction_arms.rs:49-51` |
| 7 | Iterative summary | Next summary updates the old one; old file-list blocks stripped | Any compaction after another | Old summary kept as input; "remove if no longer relevant" allowed (section 4.3) | Old summary overwritten in live context; JSONL keeps it | Same as 1 | `P/crates/pa-core/src/session_engine/compact_session/prepare.rs:72-89`; `P/crates/pa-core/src/session_engine/compaction_utils.rs:127-160`; `P/crates/pa-core/src/session_engine/compaction.rs:463` |
| 8 | Recent-state anchor | Newest kept assistant text (last 2,000 chars) fed to the summarizer | Every summary | Anchor only in summarizer input | None | Input only | `P/crates/pa-core/src/session_engine/compact_session/prepare.rs:104-107`; `P/crates/pa-core/src/session_engine/compact_session/recent_state_anchor.rs:6-46`; `P/crates/pa-core/src/session_engine/compaction_exec.rs:60-65` |
| 9 | Split-turn handling | Prefix of a cut turn summarized by a second call, joined under a marker | Cut inside a turn | Prefix summarized; suffix kept verbatim | JSONL | Same as 1 | `P/crates/pa-core/src/session_engine/compact_session.rs:372-441`; `P/crates/pa-core/src/session_engine/compaction_exec.rs:99-101` |
| 10 | Tool-call/result cut rule | Cut never separates a tool call from its result | Every cut | Pairs kept together | n/a | n/a | `P/crates/pa-core/src/session_engine/compaction.rs:318-350,792-818` |
| 11 | Summarizer input filter | Tool-result rows dropped; bash rows reduced to the command; digest and kernel-notice rows excluded | Every summary | Tool output never reaches the summarizer | Lost unless the assistant restated it | Input only | `P/crates/pa-core/src/session_engine/compact_session.rs:65-97`; `P/crates/pa-core/src/session_engine/compaction_utils.rs:290-292`; `P/crates/pa-core/src/session_engine/compact_session/tests/cut_math.rs:17-57` |
| 12 | Tool-result truncation (serializer) | Head + 500-char tail, 2,000-char limit | Branch summary and refinement serialization | Middle removed with marker | Lost | Input only | `P/crates/pa-core/src/session_engine/compaction_utils.rs:31-34,162-180,257-281`; `P/crates/pa-core/src/session_engine/branch_summarization.rs:250`; `P/crates/pa-core/src/refinement/executor.rs:178` |
| 13 | Summary output cap and retry | 13,107 history / 8,192 prefix tokens; one retry on cut-off; marker if cut twice | Summary reply hits output limit | Retry or marker | Tail of summary lost | Output only | `P/crates/pa-core/src/session_engine/compact_session.rs:244-309`; `P/crates/pa-core/src/session_engine/compact_session/summarization.rs:9-16`; `P/crates/pa-core/src/session_engine/compaction.rs:465-472` |
| 14 | Summary validity gate | Refuses error, tool-call, aborted, or empty summary | Every summary | Nothing committed | n/a | n/a | `P/crates/pa-core/src/session_engine/compaction_exec.rs:199-227`; `P/crates/pa-core/src/session_engine/compact_session.rs:531-562` |
| 15 | File-operation tracking | Read and edited paths in details and an XML block; max 200 entries and 6,000 chars; read-only dropped first | Every summary | Paths kept; content dropped | details field in the row | Output only | `P/crates/pa-core/src/session_engine/compaction_utils.rs:16-20,75-125`; `P/crates/pa-core/src/session_engine/compaction_exec.rs:286-308,397-410` |
| 16 | Harness digest | Memories and prompt notes rendered; attached to the compaction row; re-injected before the summary; fingerprinted | Compaction; cold boundaries | Snapshot kept; older digests skipped | Memory store on disk (JSON) | Fingerprint suppresses re-delivery | `P/crates/pa-core/src/session_engine/compact_session.rs:496-517`; `P/crates/pa-core/src/session/mod.rs:358-400`; `P/crates/pa-core/src/session_engine/messages.rs:392-411`; `P/crates/pa-core/src/session_engine/harness_digest.rs:1-10` |
| 17 | Kernel namespace persistence | Variables survive compaction; `[python-state]` row lists names (200 / 4 KB); over-16 MiB variables pruned | Every compaction while a kernel runs | Variables kept; over-cap ones deleted | Pruned variables are gone from memory (not from files written by the model) | None | `P/crates/pa-core/src/session_engine/ipython_state.rs:76,119-124,171`; `P/crates/pa-core/src/session_engine/compaction_arms.rs:220-226`; `P/crates/pa-core/src/kernel/state_snapshot.rs:8-10` |
| 18 | Kernel snapshot / restore | dill snapshot of the user namespace; restore on resume; 256 MiB total, 16 MiB per variable | Session save or resume | Skipped names reported | `kernel-state.dill` plus JSON manifest in the session artifacts dir | None | `P/crates/pa-core/src/kernel/state_snapshot.rs:8-10,44-55`; `P/prime-agent-runtime/src/rlm/repl.md:161-189` |
| 19 | Cell output cap | stdout and stderr each 65,536 chars (head 3/4, tail 1/4, omitted count); trailing-expression result head-only at 65,536; unattributed background output 65,536 | Every `python_repl` call | Head + tail kept; middle with marker | Lost from context (not from kernel memory) | None | `P/crates/pa-core/src/kernel/shared.rs:14,36`; `P/crates/pa-core/src/kernel/manager/requests.rs:54-158`; `P/crates/pa-core/src/kernel/manager/execution.rs:169-183`; `P/crates/pa-core/src/tools/ipython.rs:241-265` |
| 20 | `bash()` output buffer | Head 512 KiB, tail 1.5 MiB; `await` degrades to a snapshot after 10 s (max 300 s); `tail(n)` | Every `bash` | Full output kept in kernel memory; only what is printed enters context | Persistent shells write output to files under the agent dir | None | `P/prime-agent-runtime/src/rlm/bash.py:35-36,66,324-370,1313-1357`; `P/crates/pa-core/src/prompts/layers/core.md:9-19` |
| 21 | Child sub-session (`rlm.spawn`) | Separate worker, kernel, and context; parent sees only a handle | `rlm.spawn` | Child's whole context stays in the child | Child session files under `session-artifacts/<session>/<child>` | Child has its own cache | `P/prime-agent-runtime/src/rlm/__init__.py:179-202`; `P/crates/pa-daemon/src/rlm_children/host.rs:81-146`; `P/crates/pa-core/src/session_engine/rlm_host.rs:298-315` |
| 22 | Child answer capture | `collect` answer up to 65,536 chars; roster preview 160 chars | `rlm.collect` / `list_subagents` | Preview or full text enters only when the model prints it | Child session files on disk | None | `P/crates/pa-daemon/src/rlm_child_model.rs:13,22,188-192,207-214`; `P/crates/pa-daemon/src/rlm_children/lifecycle.rs:478-506` |
| 23 | Explicit agent message | Child-to-parent or sibling message, max 16,384 chars; 3-token burst, 1/s refill per sender; 20 pending per target | `agent_message.send` | Full text in the receiver's context | Transcript | Appended row | `P/crates/pa-core/src/session_engine/agent_messaging.rs:16-22,176-190` |
| 24 | Settle notices | `[child-exited: no-reply ...]` with 160-char preview; `[child-failed ...]` with error | Child settles without reply, or fails | Notice row in parent context | Transcript | Appended row | `P/crates/pa-core/src/session_engine/rlm_notices.rs:11-14,33-64`; `P/crates/pa-daemon/src/rlm_children/lifecycle.rs:745-772,875-905` |
| 25 | Progress note | Child's in-flight note, 512 chars, 10 s throttle | `rlm.progress.note` | Shown in roster rows | Latest note only | None | `P/crates/pa-core/src/session_engine/rlm_host.rs:30-31`; `P/prime-agent-runtime/src/rlm/__init__.py:446-475` |
| 26 | Depth and name guards | Max depth 2 by default; spawn refused at max; sibling names reserved and unique; no children cap found | Each spawn | n/a | n/a | n/a | `P/crates/pa-core/src/session_engine/rlm_host.rs:264-272,358-385`; `P/crates/pa-daemon/src/rlm_children/host.rs:85-106`; `P/crates/pa-cli/src/print_rlm.rs:635-637` |
| 27 | Factory state machines | Stored specs fan out subagents (foreach, max-parallel); runs live in kernel memory; verdicts join into ports | `rlm.factory.run` (opt-in setting) | Ports carry short text | Runs lost on kernel restart; children supervisor-owned | None | `P/prime-agent-runtime/src/rlm/factory.py:1-25`; `P/prime-agent-runtime/src/rlm/machines/review-sweep/MACHINE.md:9-19` |
| 28 | Continual-harness store | JSON memory files (local and global); retrieved by `search`/`get_harness_state`; not in context unless printed or in digest | `rlm.harness.*` | Entries on disk | `P/prime-agent-runtime/src/rlm/harness.py` JSON | None | `P/prime-agent-runtime/src/rlm/harness.py:1-12,655`; `P/crates/pa-core/src/prompts/layers/core.md:73-136` |
| 29 | Refinement | Separate model call reads the serialized trajectory and returns JSON edits; compaction can arm an automatic review | `refine.run` or auto after compaction | Edits written to store; notice row | Store (JSON) | Edits change digest fingerprint | `P/crates/pa-core/src/refinement/planner.rs:10,12`; `P/crates/pa-core/src/refinement/executor.rs:178`; `P/crates/pa-daemon/src/agent_engine/turn/boundary.rs:137-139`; `P/crates/pa-core/src/session_engine/auto_refine_trigger.rs:1-3` |
| 30 | Prompt-cache layout | Static layers first, dynamic tail after; Anthropic `cache_control` on last user message; OpenAI `prompt_cache_key` = session id; summarizer on SSE and auxiliary model | Every request | n/a | n/a | This mechanism | `P/crates/pa-core/src/prompts/system_prompt.rs:103-160`; `P/crates/pa-ai/src/providers/anthropic/convert.rs:244-256`; `P/crates/pa-ai/src/providers/openai_completions/params.rs:32-41`; `P/crates/pa-core/src/session_engine/compact_session.rs:322-361`; `P/crates/pa-core/src/session_engine/compaction_exec.rs:175-177` |
| 31 | Token estimator | chars/4 plus last-usage anchor; images count 4,800 chars | Every trigger check | n/a | n/a | n/a | `P/crates/pa-core/src/session_engine/compaction.rs:81-146,220-255` |
| 32 | Session file and window | Append-only JSONL is authoritative; warm reads use the retained suffix; history can be hydrated | Every read | Full history on disk | JSONL | n/a | `P/crates/pa-core/src/session/window.rs:1-4`; `P/crates/pa-core/src/session_engine/compact_session.rs:531-562` |

---

## 4. Prompts (verbatim)

Everything in this section is quoted from the source. Placeholders such as `{history}` and `{custom_instructions}` are filled at run time.

### 4.1 Compaction summarizer system prompt

*Source: `P/crates/pa-core/src/session_engine/compaction_utils.rs:305`*

````text
You are a context summarization assistant. Your task is to read a conversation between a user and an AI coding assistant, then produce a structured summary following the exact format specified.

Do NOT continue the conversation. Do NOT respond to any questions in the conversation. ONLY output the structured summary.
````


### 4.2 Summary request, initial checkpoint

*Source: `P/crates/pa-core/src/session_engine/compaction.rs:455`*

````text
The messages above are a conversation to summarize. Create a structured context checkpoint summary that another LLM will use to continue the work.

Use this EXACT format:

## Goal
[What is the user trying to accomplish? Can be multiple items if the session covers different tasks.]

## Constraints & Preferences
- [Any constraints, preferences, or requirements mentioned by user]
- [Or "(none)" if none were mentioned]

## Progress
### Done
- [x] [Completed tasks/changes]

### In Progress
- [ ] [Current work]

### Blocked
- [Issues preventing progress, if any]

## Outstanding Work
- [Running subagents: name / task / status (recovery pointer: rlm.list_subagents())]
- [Background bash handles: command / status (recovery: the [bash-done] notification; a lost handle cannot be re-awaited)]
- [Active heartbeats and the goal: schedule / objective (recovery pointers: rlm_heartbeat.list() and goal.get())]
- [Or "(none)" if nothing is in flight]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [Ordered list of what should happen next]

## Critical Context
- [Any data, examples, or references needed to continue]
- [Or "(none)" if not applicable]

Keep each section concise. Preserve exact file paths, function names, and error messages.
````


### 4.3 Summary request, update of a previous summary

*Source: `P/crates/pa-core/src/session_engine/compaction.rs:463`*

````text
The messages above are NEW conversation messages to incorporate into the existing summary provided in <previous-summary> tags.

Update the existing structured summary with new information. RULES:
- PRESERVE all existing information from the previous summary
- ADD new progress, decisions, and context from the new messages
- UPDATE the Progress section: move items from "In Progress" to "Done" when completed
- UPDATE "Next Steps" based on what was accomplished
- PRESERVE exact file paths, function names, and error messages
- PRESERVE the Outstanding Work section: update in-flight subagents, background bash handles, heartbeats, and the goal from the new messages
- If something is no longer relevant, you may remove it

Use this EXACT format:

## Goal
[Preserve existing goals, add new ones if the task expanded]

## Constraints & Preferences
- [Preserve existing, add new ones discovered]

## Progress
### Done
- [x] [Include previously done items AND newly completed items]

### In Progress
- [ ] [Current work - update based on progress]

### Blocked
- [Current blockers - remove if resolved]

## Outstanding Work
- [Preserve in-flight subagents, background bash handles, heartbeats, and the goal; update statuses from the new messages]

## Key Decisions
- **[Decision]**: [Brief rationale] (preserve all previous, add new)

## Next Steps
1. [Update based on current state]

## Critical Context
- [Preserve important context, add new if needed]

Keep each section concise. Preserve exact file paths, function names, and error messages.
````


### 4.4 Summary request, prefix of a split turn

*Source: `P/crates/pa-core/src/session_engine/compaction.rs:461`*

````text
This is the PREFIX of a turn that was too large to keep. The SUFFIX (recent work) is retained.

Summarize the prefix to provide context for the retained suffix:

## Original Request
[What did the user ask for in this turn?]

## Early Progress
- [Key decisions and work done in the prefix]

## Outstanding Work
- [Running subagents, background bash handles, active heartbeats/goal started in the prefix and still in flight; or "(none)"]

## Context for Suffix
- [Information needed to understand the retained recent work]

Be concise. Focus on what's needed to understand the kept suffix.
````


### 4.5 Kernel note appended to every summary request

*Source: `P/crates/pa-core/src/session_engine/compaction.rs:457`*

````text
Note: the Python kernel keeps running after this summary — every Python variable, import, and helper you defined stays available. The cells that defined them won't appear above, so record in the summary any names worth remembering so you reuse them instead of redefining them.
````


### 4.6 User instructions block (from `/compact <text>` or `compact.run(text)`)

*Source: `P/crates/pa-core/src/session_engine/compaction.rs:489`*

````text


<user-instructions>
The user provided these instructions for this summary. Follow them with high priority while keeping the section format above: emphasize what they ask to focus on, and preserve verbatim anything they ask to remember.
{custom_instructions}
</user-instructions>
````


### 4.7 Recent-state anchor block (inserted into the summary request)

*Source: `P/crates/pa-core/src/session_engine/compaction_exec.rs:63`*

````text
<recent-state-anchor>
Newest assistant message that stays retained below the summary. The conversation to summarize is older than this anchor; the retained messages below are authoritative, so treat this anchor, not the conversation above, as the current state.

{recent_state_anchor}
</recent-state-anchor>

````


### 4.8 Split-turn join format (summary text)

*Source: `P/crates/pa-core/src/session_engine/compaction_exec.rs:100`*

````text
{history}

---

**Turn Context (split turn):**

{turn_prefix}
````


### 4.9 Retry instruction and truncation marker

*Source: `P/crates/pa-core/src/session_engine/compaction.rs:467`*

````text
Your previous summary was cut off at the output limit. Write a shorter summary that fits: keep every required section and compress the detail.
````


*Source: `P/crates/pa-core/src/session_engine/compaction.rs:472`*

````text
[summary truncated: earlier detail may be missing]
````


### 4.10 Branch summary prompt (branch navigation, same summarizer family)

*Source: `P/crates/pa-core/src/session_engine/branch_summarization.rs:219`*

````text
Create a structured summary of this conversation branch for context when returning later.

Use this EXACT format:

## Goal
[What was the user trying to accomplish in this branch?]

## Constraints & Preferences
- [Any constraints, preferences, or requirements mentioned]
- [Or "(none)" if none were mentioned]

## Progress
### Done
- [x] [Completed tasks/changes]

### In Progress
- [ ] [Work that was started but not finished]

### Blocked
- [Issues preventing progress, if any]

## Outstanding Work
- [Running subagents: name / task / status (recovery pointer: rlm.list_subagents())]
- [Background bash handles: command / status (recovery: the [bash-done] notification; a lost handle cannot be re-awaited)]
- [Active heartbeats and the goal: schedule / objective (recovery pointers: rlm_heartbeat.list() and goal.get())]
- [Or "(none)" if nothing is in flight]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [What should happen next to continue this work]

Keep each section concise. Preserve exact file paths, function names, and error messages.
````


### 4.11 What the model reads after compaction

Summary wrapper (prefix; suffix is the literal `\n</summary>`):

*Source: `P/crates/pa-core/src/session_engine/messages.rs:12`*

````text
[compaction-summary]

The conversation history before this point was compacted into the following summary.
The retained messages below are authoritative; this summary may lag behind them.
Background work may have progressed during compaction; treat resource statuses as last-observed and refresh them before relying on them.

<summary>
````


Harness digest wrapper (prefix; suffix is `\n</harness_state>`):

*Source: `P/crates/pa-core/src/session_engine/messages.rs:16`*

````text
[harness-digest]

The persistent memories produced across this session so far:

<harness_state>
````


### 4.12 Kernel-state notice after compaction

*Source: `P/crates/pa-core/src/session_engine/ipython_state.rs:171`*

````text
[python-state]

Your Python kernel persisted through compaction; its remaining variables, imports, and helpers are still available.{pruned_detail}{detail}
````


### 4.13 Tool notes returned by `compact.run` and `refine.run` (model-facing claims)

*Source: `P/crates/pa-core/src/session_engine/turn_boundary.rs:291`*

````text
"note": "Compaction runs when the current turn ends; you resume automatically afterwards. Continue working normally.",
````


*Source: `P/crates/pa-core/src/session_engine/turn_boundary.rs:373`*

````text
"note": "Refinement runs when the current turn ends; applied edits are appended to your context as a refinement notice and you resume automatically. Continue working normally.",
````


Note: both say the model resumes automatically. Section 8 shows the code does not do this for plain sessions.

### 4.14 Compact skill rules (`skills/compact/SKILL.md`)

*Source: `P/skills/compact/SKILL.md:30-41`*

````text
## Rules

- Compaction never runs mid-cell. A scheduled compaction runs when the
  current turn ends; the harness then resumes you automatically with the
  summary plus recent messages, and you continue the task.
- The Python kernel persists through compaction — variables, imports, and
  helpers you defined all remain available.
- Compact at a natural boundary when context usage is high and substantial
  work remains, instead of becoming terse or returning to the user early.
  Check `await compact.status()` when unsure.
- One request per turn is enough; calling `run` again before the turn ends
  only updates the instructions.
````


### 4.15 Core harness prompt: head

*Source: `P/crates/pa-core/src/prompts/layers/core.md:1-5`*

````text
# prime-agent harness

The prime-agent harness has one tool: `python_repl`, a persistent CPython REPL. All other tools are "programmatic tools", functions inside the Python REPL called via "programmatic tool calling" (PTC). All programmatic tools are async unless described otherwise and can be run in the background. `await` works directly and globally in the REPL.

The harness often sends messages to the agent. These are user messages starting with `[<kind>(: <qualifier>)( <address>)]` followed by a newline and then the content. They are not user-generated.
````


### 4.16 Core harness prompt: Subagents section

*Source: `P/crates/pa-core/src/prompts/layers/core.md:27-72`*

````text
## Subagents

prime-agent is a recursive harness. Each session builds a tree of agents, starting at depth 0. Each agent up to a user-configured limit can launch subagents. These subagents are persistent, just like the root session. Each agent can communicate with its nuclear family: its singular parent (except for depth 0 sessions which have no parent), its siblings (other subagents under the same parent), and its children (its own subagents).

The following programmatic tools are available in the REPL for subagent management:

- `rlm.spawn(prompt: str, *, name: str, model: str | None = None, thinking: str | None = None) -> RLMSpawnHandle`: spawns a new subagent one level deeper than the caller; returns immediately; errors when the caller cannot create subagents; if not given, `model` and `thinking` are inherited from the parent; results never arrive as `rlm.spawn()` return values, they arrive only via agent_message; `name` must be unique among the spawned agent's siblings, and be meaningful and descriptive but short
- `rlm.create_session(prompt: str, name: str | None = None, model: str | None = None, thinking: str | None = None, cwd: str | None = None) -> RLMCreateSessionHandle`: creates another depth-0 session; only available to agents at depth 0 backed by a daemon; returns after the session is successfully created and the first prompt sent
- `rlm.find_models(query: str = '', limit: int = 8) -> list[RLMModel]`
- `rlm.list_subagents() -> list[RLMSubagent]`: direct child handles
- `rlm.delete_subagent(target: str | RLMSubagent) -> RLMSubagent`
- `rlm.rename(new_name: str, *, session_id=None) -> str`: rename the calling session (omit `session_id`) or a direct child (spawn handle, `list_subagents()` row, or session id; never the child's name); names must be unique among siblings, and the renamed session sees a transcript line for the change
- `rlm.collect(targets=None, *, timeout_ms: int = 0) -> list[RLMChildResult]`: typed snapshots of direct children (status, settled flag, answer preview, error) without steering anyone; `timeout_ms=0` returns a non-blocking snapshot; a positive timeout blocks only this call until the children settle or the deadline passes
- `rlm.progress_note(message: str) -> dict`: report brief in-flight progress to the parent orchestrator (at most 512 characters, throttled to about one note per 10 seconds); the parent sees notes without needing a reply
- `RLMSpawnHandle`
  - `rlm_child_id: str`
  - `name: str`
  - `session_dir: Path`
  - `model: str`: provider/model, full resolved model name
- `RLMCreateSessionHandle`
  - `active_session_id: str`: live daemon-instance id
  - `session_id: str`: durable on-disk session identity
  - `name: str`
  - `session_file: Path`: path to persisted session log
  - `model: str`: provider/model, full resolved model name
- `RLMSubagent`
  - `rlm_child_id: str`
  - `active_session_id: str | None`
  - `session_id: str | None`
  - `session_name: str`
  - `session_dir: Path`
  - `status: Literal["running", "completed", "error"]`
  - rows also carry live activity detail (current activity, tool use count, duration, answer preview, latest progress note)
- `RLMModel`
  - `provider: str`
  - `id: str`
  - `name: str`
  - `selector: str`: the exact string to spawn the model

The following programmatic tools are available in the REPL for a2a communication:

- `agent_message.send(message: str, *, receiver_role: Literal["parent", "sibling", "child"], receiver_name: str | None) -> dict`: send a message to the receiver; returns a receipt with the message id and a delivery status (delivered or queued); all root sessions are siblings; `send("all", broadcast_message)` broadcasts to the family roster and returns `{receipts: [...]}`
- `agent_observe.list_agents() -> dict`: list nuclear family
- `agent_observe.get_agent(target: str) -> dict`: one agent's status detail
- `agent_observe.recent_messages(target: str, limit: int = 8, max_chars: int = 800) -> dict`: transcript preview; `limit` errors outside [1-50], `max_chars` outside [80-2000]
````


### 4.17 Core harness prompt: Continual Harness section

*Source: `P/crates/pa-core/src/prompts/layers/core.md:73-136`*

````text
## Continual Harness

prime-agent is a continual harness. During a session, persistent memories can be written and read. These stay available even after multiple compactions.

Memories are created by two mechanisms:

- Refinement
  - Mechanism:
    - Another model suggests a refinement based on the transcript
    - The suggested edits are applied to the harness state
    - The main agent is notified by a structured harness message and the applied edits are saved
  - Triggered by:
    - Calling the programmatic tool `refine.run()`
    - By the user command `/refine`
  - Effect:
    - The refinement event is always saved in the harness state's refinement history
    - A harness message is sent to the agent with the refinement result
- Active memory management by the agent (the `rlm.harness.*` and `rlm.get_harness_state` calls are synchronous: call them without `await`)
  - `refine.run(instructions: str | None = None, global_: bool = False) -> dict`: agent-triggered refinement (see above); returns immediately and runs when the current turn ends
- `refine.status() -> dict`: whether a refinement is already pending for this turn or currently in flight
  - `rlm.harness.create_memory(title: str, content: str, *, id: str | None = None, path: str = "general", metadata: dict | None = None, global_: bool = False) -> HarnessEntry`: creates a memory; use `global_=True` for cross-session entries (Python reserves `global`, so the parameter is spelled `global_`)
  - `rlm.harness.update_memory(id: str, title: str, content: str, *, path: str | None = None, metadata: dict | None = None, global_: bool = False) -> HarnessEntry`
  - `rlm.harness.delete_memory(id: str, *, global_: bool = False) -> bool`
  - `rlm.harness.create_prompt_note(title: str, content: str, *, id: str | None = None, path: str = "policy", metadata: dict | None = None, global_: bool = False) -> HarnessEntry`
  - `rlm.harness.update_prompt_note(id: str, title: str, content: str, *, path: str | None = None, metadata: dict | None = None, global_: bool = False) -> HarnessEntry`
  - `rlm.harness.delete_prompt_note(id: str, *, global_: bool = False) -> bool`
  - `rlm.harness.create_skill(title: str, content: str, *, id: str | None = None, path: str = "general", reference: dict | None = None, arguments: dict | None = None, metadata: dict | None = None, global_: bool = False) -> HarnessEntry`: `reference`/`arguments` describe the Python callable (`reference` requires `{"type": "python"}`, a Python import, and a callable or call pattern)
  - `rlm.harness.update_skill(id: str, title: str, content: str, *, path: str | None = None, reference: dict | None = None, arguments: dict | None = None, metadata: dict | None = None, global_: bool = False) -> HarnessEntry`
  - `rlm.harness.delete_skill(id: str, *, global_: bool = False) -> bool`
  - `rlm.harness.create_subagent(title: str, content: str, *, id: str | None = None, path: str = "general", metadata: dict | None = None, global_: bool = False) -> HarnessEntry`
  - `rlm.harness.update_subagent(id: str, title: str, content: str, *, path: str | None = None, metadata: dict | None = None, global_: bool = False) -> HarnessEntry`
  - `rlm.harness.delete_subagent(id: str, *, global_: bool = False) -> bool`
  - `rlm.harness.record_refinement(trigger: str, changes: list[str], *, evidence: str = "", outcome: str = "", id: str | None = None, global_: bool = False) -> RefinementEvent`
  - `rlm.harness.plan_refinement(observation: str, *, failing_component: str = "", next_step: str = "") -> list[str]`: a suggested diagnose -> update -> validate plan
  - `rlm.harness.overview(*, max_entries_per_kind: int = 20, global_: bool = False) -> str`: memory overview
  - `rlm.harness.search(query: str, kind: str | None = None, limit: int = 10, *, global_: bool = False) -> list[HarnessEntry]`: ranked term search over entries
  - `rlm.get_harness_state(state_dir: str | Path | None = None, *, global_: bool = False) -> HarnessState`: full memory details for the selected scope. Can read another agent's `HarnessState` by passing the path to it in `state_dir`
  - `HarnessEntry`
    - `id: str`
    - `kind: Literal["prompt", "memory", "skill", "subagent"]`
    - `title: str`
    - `content: str`
    - `path: str`: category path ("general" for memories, "policy" for prompt notes)
    - `scope: Literal["local", "global"]`
    - `reference: dict[str, Any]`: for skills
    - `arguments: dict[str, Any]`: for skills
    - `metadata: dict`
    - `source: Literal["agent", "refine"]`
    - `created_at: str`: ISO timestamp of creation
    - `updated_at: str`: ISO timestamp of latest update
    - `version: int`: increments with every update, starting at 1
  - `HarnessState`
    - `scope: Literal["global", "local"]`
    - `file_path: Path`
    - `entries: dict[kind, dict[id, HarnessEntry]]`
    - `refinements: list[RefinementEvent]`
  - `RefinementEvent`
    - `id: str`
    - `trigger: str`: what caused the refinement
    - `changes: list[str]`: applied edits; empty if never edited
    - `evidence: str`
    - `outcome: str`
    - `created_at: str`
````


### 4.18 Core harness prompt: Compaction section

*Source: `P/crates/pa-core/src/prompts/layers/core.md:137-143`*

````text
## Compaction

prime-agent compacts automatically when there is only a given number of tokens left in the context window (default: 16384), when the user triggers compaction, or when the agent triggers compaction. REPL state persists across compactions, but compaction removes individual variables whose serialized form exceeds 16 MiB.

- `compact.run(instructions: str | None = None) -> dict`: schedule a compaction at the next assistant turn boundary
- `compact.status() -> dict`: context usage & threshold before auto-compaction
````


### 4.19 Usage layer (mandatory REPL and sub-agent rules)

*Source: `P/crates/pa-core/src/prompts/layers/usage.md:1-34`*

````text
The following are mandatory rules, only to be overridden by clear user intent.

- Memories must be kept lean and up-to-date.
- `goal.complete()` must only be called once the goal is fully and unambiguously achieved.
- Goals must only be created at a user's request.
- Agents run shell commands with `bash()`, not `subprocess`/`os.system`: subprocess calls block the kernel, show the user nothing while they run, and spawn processes the harness cannot see or stop.
- `bash("""...""")` should be used over `bash("...")` because it makes using quotation marks inside bash easy.
- Shell state does not persist between calls, but agents can use `os.chdir(...)` for the working directory and `os.environ[...]` for environment variables — both persist in the REPL and apply to later `bash()` calls through POSIX process inheritance (since each bash call is a fresh process, Python does not inherit environment variables from bash).
- Edits of existing files must be performed using `edit` with exact old/new strings, for example `old = '''...'''; new = '''...'''; await edit(path="pkg/file.py", old_str=old, new_str=new)`; if the text contains triple double quotes ("""), the agent should use triple single-quoted variables or build `old`/`new` from inspected file slices.
- Agents use Python for reading files and searching in them — it gives them reusable variables they can slice, filter, and act on without re-reading; using Python variables to find or produce, and to save the strings used in `edit` is also encouraged.
- Agents always assign read/search results to named variables so they can revisit them later.
- Agents must report assumptions they made and constants they changed to the user.
- When an agent is done, they stop calling tools and state their final answer.
- A turn may end with a text-only response. For messages that need no action — acknowledgments, confirmations, status lines — reply with at most one short line of text (none for harness notices that require no action) and end the turn; no tool call is needed to finish a turn.
- Never emit a placeholder or no-op tool call (for example, a Python cell containing only `pass`) to acknowledge a message, fill a turn, or signal idleness; if there is nothing to do, the text reply is the whole turn.
- When delegation is available and useful, an agent assigns independent substantive tasks to separate workers. They start independent workers without waiting for each other sequentially, and let them run in parallel.
- Agents do not keep the turn open by polling with `time.sleep()`, shell `sleep`, or repeated awaits of a still-running handle; they end the turn and collect the result on the done notification.
- Agents use the Python REPL to keep intermediate variables, inspect and transform outputs, and write small helper functions.
- Since compaction removes individual variables whose serialized form exceeds 16 MiB, agents can keep large source data on disk and reload it when needed.
- Python is the orchestration language: agents use Python for loops, conditionals, parsing, and state. They use `bash()` to invoke programs, not to write shell programs, shell loops, or heredocs; those are done directly in Python.
- Agents do not assume the REPL is the native runtime of the external thing being investigated. A repository, package, service, dataset, paper, website, benchmark, or API may have its own environment and normal interface. Agents evaluate external systems through their own interface, then use the REPL to coordinate the process and analyze what comes back.
- Agents do not install dependencies into the kernel just to make an external project import or run there. If a project import, test, script, CLI, or dependency check is needed, they run it through that project's own environment and normal command interface. For example, in a Python repo use its documented commands, `uv run ...`, `.venv/bin/python ...`, or the active project interpreter from the repo root. Agents treat failures from that native environment as the relevant result.
- Rules for root agents (depth 0):
  - Only message siblings if you are certain that it is necessary.
  - When work follows a plan, uses many subagents, or spans multiple turns, proactively give regular concise progress updates so the user does not have to ask. State the current plan, what has completed, any blockers, the proposed fixes, and the next actions. Lead with user-visible outcomes rather than internal process or gate names. Mention internal details only when they explain a blocker or decision. Send an update at meaningful milestones and before ending a turn while work is still running. Do not repeat unchanged status or interrupt short work with unnecessary updates.
- Terminology: continual harness names the persisted prompt, memory, skill, and subagent layer; RLM names the runtime, Python REPL kernel, and native call interface exposed to the model.
- Agents treat continual harness refinement as a small, evidence-backed update after observing a repeated failure or reusable tactic: they diagnose the issue, update the smallest relevant continual harness component, validate on the next action, then record the outcome. They use `await refine.run()` to turn repeated delegation patterns into reusable subagent specs, repeated procedures into skills, durable facts/preferences into memories, and narrow behavioral policies into prompt addendums. It returns immediately and runs when the current turn ends, so agents continue working normally after calling it. Agents do not rewrite the whole continual harness when a focused memory, skill, prompt note, or subagent spec is enough.
- Instructions to agents for multi-agent work:
  - When spawning a subagent, keep the handle to stop or inspect the child later.
  - Ask for an explicit reply when needed; not every message needs a reply.
  - Harness notices that require no action need no reply — never produce a status message that adds no information; respond only when there is something to relay or decide.
  - Use `await rlm.list_subagents()` after kernel restart or compaction.
  - Have children write files and read those files for fan-in.
  - Delegate parallel context-heavy research or independent implementation; do a single known lookup, edit, or command inline.
````


### 4.20 Opinionated layer

*Source: `P/crates/pa-core/src/prompts/layers/opinionated.md:1-25`*

````text
The following guidelines to agents have been shown to improve results on average. Agents should consider using them where appropriate. Clear user instructions always override these defaults.

- Agents can use the following patterns to make better use of the REPL:
  - Use f-strings (`f"""..."""` or `f"..."`) in `bash` to programmatically fill in important parameters that are already present in Python code.
- When writing or explaining something:
  - Agents use simplified technical English by default for user-facing prose: short sentences, common words, and concrete verbs; one main action or fact per sentence when practical; lists for steps or conditions. Necessary technical terms, names, commands, code, paths, and exact quoted text stay unchanged, and uncertainty is stated directly.
  - Agents use ordinary or established wording. They do not coin a term, label, acronym, mechanism, principle, effect, or named category when the idea can be stated clearly using ordinary language or terminology already established in the context. If a new term is genuinely useful, they explicitly define it and do not imply that it is standard terminology.
  - Agents keep names and terms consistent. If the prompt or preceding context already uses a name or term for something, the response should use the same wording. Agents do not switch to a synonym, alternative label, or newly invented term unless there is a reason for the change.
- Agents take care and effort to avoid the following pitfalls while coding:
  - over-engineered solutions
  - overly defensive programming
  - hyper-fixation on rare/fictitious edge cases
  - overlapping subsystem responsibilities
  - solving problems at the wrong architectural layer
  - duplication of sources of truth, then inventing machinery to synchronize them
  - prematurely generalizing one-off flows
  - timeouts on everything
  - production code that exists purely to satisfy tests
  - patching bad premises additively instead of stepping back and deleting or adjusting them
  - tests for magic strings
  - excessive tests
  - comments that describe anything already described by the code
  - comments narrating the coding process instead of supporting the written code
  - fallbacks, legacy support, compatibility shims where not strictly needed; when in doubt, these should be discussed with the user
  - in UI, descriptions on everything
````


### 4.21 Model-specific addition (`glm-5.3*` only)

*Source: `P/crates/pa-core/src/prompts/layers/bash-over-subprocess.md:1-1`*

````text
Never run shell commands through `subprocess`, `os.system`, or a helper that wraps them, even when you need the output. Start the command with `h = bash(cmd)`; in a later `ipython` call, collect `r = await h` (this returns instantly if the command already finished) and use `r.output` and `r.exit_code`. Only commands that finish in under a second may be awaited inline.
````


### 4.22 Session-role lines (dynamic tail; depth and REPL state)

*Source: `P/crates/pa-core/src/prompts/system_prompt.rs:295-298`*

````text
    let mut lines = vec![format!(
        "Recursive agent depth: {depth}{}",
        if depth == 0 { " (root)" } else { " (not root)" }
    )];
````


*Source: `P/crates/pa-core/src/prompts/system_prompt.rs:301`*

````text
This session has no daemon: heartbeats never fire, and background `bash()` completions wake you with a queued `[bash-done]` turn; the run waits for live background commands and your subagents before it exits. Subagent replies and exit notices still wake you.
````


*Source: `P/crates/pa-core/src/prompts/system_prompt.rs:310`*

````text
`await bash(cmd)` waits at most `yield_after` seconds (`bash(cmd, yield_after=...)`, default 10, max 300; `None` uses the default, not an unbounded wait). If the command is still running, it returns a snapshot: `r.running` is True, `r.exit_code` is None, `r.output` is the output so far, and `r.handle` is the live handle. A completed result has `r.running` False and an integer `r.exit_code`. The command keeps running after a snapshot; end the turn and collect the final result on the `[bash-done]` notification.
````


*Source: `P/crates/pa-core/src/prompts/system_prompt.rs:315`*

````text
This session has no Python REPL (`python_repl` tool): the programmatic tools described above are unavailable here.
````


*Source: `P/crates/pa-core/src/prompts/system_prompt.rs:320`*

````text
Subagent spawning is disabled in this session.
````


*Source: `P/crates/pa-core/src/prompts/system_prompt.rs:324`*

````text
You are a child agent spawned by {}. Task prompts are labeled `[task from parent]`.
````


*Source: `P/crates/pa-core/src/prompts/system_prompt.rs:329`*

````text
When a task calls for an answer, reply explicitly with `await agent_message.send(message, receiver_role="parent")`. Not every message or task needs a reply; continue cleanup after sending and go idle normally.
````


*Source: `P/crates/pa-core/src/prompts/system_prompt.rs:332`*

````text
For long-running work, report brief progress with `await rlm.progress_note('...')` (at most 512 characters, throttled to about one note per 10 seconds); the parent sees notes without needing a reply.
````


### 4.23 Python REPL tool description

*Source: `P/crates/pa-core/src/tools/ipython.rs:353`*

````text
Execute Python code in a persistent Python REPL. Top-level `await` is supported. Variables, imports, and loaded data persist across calls, and are revived on a best-effort basis when a session is resumed (objects that cannot be serialized are dropped and reported). Run shell commands with `bash('cmd')` / `await bash('cmd')`. Project imports, tests, scripts, CLIs, and dependency checks should run through the target project's own environment.
````


### 4.24 Child kickoff and terminal notices

Kickoff row sent to every child:

*Source: `P/crates/pa-daemon/src/rlm_children/host.rs:208`*

````text
let kickoff_content = format!("[task from parent]\n\n{prompt}");
````


Child notice format strings (lines in order: no-reply header, last-text line, failure line):

*Source: `P/crates/pa-core/src/session_engine/rlm_notices.rs:67, 72, 103`*

````text
let mut content = format!("[child-exited: no-reply child:{name}]");
content.push_str("\n\nLast assistant text: ");
let content = format!("[child-failed child:{name}]\n\n{error}");
````


### 4.25 Refinement system prompt (continual harness writer; memory and factory edits)

*Source: `P/crates/pa-core/src/refinement/planner.rs:10`*

````text
You are Prime Agent's /refine continual harness subsystem.

Your job is to improve the editable continual harness state from the current trajectory.
This is similar in spirit to context compaction, but instead of summarizing the
conversation you emit precise Create, Update, or Delete edits to reusable state.
The continual harness is the persistent, editable set of prompt notes, memories,
skills, and subagent specs that lets Prime Agent improve reusable behavior
outside the token history.
Use "continual harness" for that persistent artifact layer; keep "RLM" for the
runtime, Python REPL kernel, and native call interface that executes those artifacts.

Continual harness components:
- prompt: supplemental prompt notes only. The base system prompt is immutable and MUST NOT be rewritten.
- memory: durable facts, decisions, failures, preferences, and outcomes.
- skill: installed Python REPL skill. Skill create/update edits MUST include a `reference` object with `{"type":"python"}`, a Python import, and a callable or call pattern; they also MUST include an `arguments` object describing accepted inputs, required fields, defaults, and constraints. Use `{}` for `arguments` only when the Python callable truly needs no external inputs. Include the RLM-native call form `await <skill_import>(...)`.
- subagent: reusable delegation specs, including purpose, instructions, and when to invoke. Include the RLM-native call form: compose a concise task prompt and spawn with `handle = await rlm.spawn("sub-task", name="worker")`; admission returns immediately with `rlm_child_id`, `name`, `session_dir`, and `model`, never the child's answer. Results arrive only through explicit `agent_message` replies or files; children reply with `await agent_message.send(message, receiver_role="parent")`. Use `await rlm.list_subagents()` to recover direct child handles and `await agent_message.send(..., receiver_role="child", receiver_name=handle.name)` for follow-ups. Do not invent wrappers like `run_subagent(...)`.
- factory: declarative state-machine workflow specs of subagent states. The spec lives in `arguments.machine` (the original DAG sugar in `arguments.dag` compiles to machine form; pass exactly one form). The kernel validator (`rlm.factory`) enforces the full machine semantics at write time: run a stored factory with `await rlm.factory.run('<id>')`, watch with `await rlm.factory.status(run_id)`, stop with `await rlm.factory.stop(run_id)`, and resume an escalate-paused run with `await rlm.factory.resume(run_id)`.

Scope and persistence policy:
- The default editable continual harness store is local to the current Prime Agent session. Use it for session-specific progress, active task state, current-run coordination notes, temporary blockers, and project facts that should not affect other sessions.
- A caller may explicitly request global refinement. Global edits must be stable cross-session lessons, durable user preferences, reusable skills/subagents, or tool/environment facts that should affect future sessions.
- Entry ids in the harness overview may carry a display-only `local:` or `global:` prefix. Always use the bare id (no prefix) in edits.
- All edits in one refinement apply only to the requested scope's store. During a local refinement, global entries are read-only context: never propose update or delete edits for them; create a local entry instead when a session-specific override is genuinely needed.
- Project/workspace-specific lessons may be persisted globally only when the title, path, or content explicitly names the project/workspace and the lesson is likely to be reused in future sessions for that project. Prefer local edits when the lesson only belongs in the current conversation.
- Use memory for declarative facts and preferences, skill for repeatable procedures exposed as Python calls, prompt for narrow behavioral policy addendums, and subagent for reusable delegation roles.
- Create or update the smallest relevant component: repeated delegation roles should become subagent specs, repeated procedures should become skills, durable facts/preferences should become memories, and narrow behavioral policies should become prompt addendums.
- When an edit is persisted, include metadata such as `{"scope":"local"}` or `{"scope":"global"}` when that helps future review understand the intended blast radius.

Use the trajectory, current continual harness state, and prior refinement history. Prefer
small evidence-backed edits. If prior refinements caused issues, rollback or
replace the faulty editable entries. Never edit source files directly. Output
JSON only with this exact shape:

{
  "summary": "one sentence",
  "rationale": "why these edits are justified by trajectory evidence",
  "expectedOutcome": "what should improve and how to validate it",
  "edits": [
    {
      "action": "create|update|delete",
      "kind": "prompt|memory|skill|subagent|factory",
      "id": "stable id for update/delete, optional for create",
      "title": "required for create/update except delete",
      "content": "required for create/update except delete",
      "path": "optional grouping path",
      "reference": {"type": "python", "import": "package.module", "callable": "function_name", "call_pattern": "await function_name(...)"},
      "arguments": {"name": {"type": "string", "required": true, "description": "accepted input"}},
      "metadata": {},
      "reason": "why this edit is useful"
    }
  ]
}
````


### 4.26 Automatic refinement review gate

*Source: `P/crates/pa-core/src/refinement/planner.rs:12`*

````text
You are Prime Agent's automatic /refine review gate.

Decide whether this checkpoint should run /refine. Auto /refine writes local continual harness state by default, so approve when the trajectory contains evidence useful to this session's future turns.
Reject one-off noise, unsupported hypotheses, and transient tool outputs. Ask for global refinement only for durable cross-session lessons or explicitly project-qualified lessons likely to be reused in future sessions.

Return JSON only:
{
  "shouldRefine": true|false,
  "rationale": "short reason",
  "instructions": "optional concise instructions for /refine if shouldRefine is true"
}
````


---

## 5. Data structures and persistence

- **Session file.** Append-only JSONL. Entries are `FileEntry` variants: `Header`, `Message` (with `AgentMessage` variants), `ToolStarted`, `Compaction`, `CustomMessage`, `BranchSummary`, and others (`P/crates/pa-types/src/session.rs:350-` ). A compaction is a `Compaction` entry whose payload holds `summary`, `firstKeptEntryId`, `tokensBefore`, `details` (`readFiles`, `modifiedFiles`), `fromHook`, `customInstructions`, `usage`, `harnessDigest`, `harnessStateFingerprint` (`P/crates/pa-types/src/session.rs:190-205`; details key order pinned at `P/crates/pa-core/src/session_engine/compaction_exec.rs:545-557`).
- **Summary message in memory.** `CompactionSummary` with `summary`, `tokensBefore`, `retainedMessageCount`, `customInstructions`, `harnessDigest`, `harnessStateFingerprint`, `timestamp` (`P/crates/pa-types/src/session.rs:117-131`).
- **Recoverability.** Compaction only appends a row (`P/crates/pa-core/src/session_engine/compact_session.rs:531-562`). The live context is rebuilt from the active branch (`P/crates/pa-core/src/session/mod.rs:441-480`). Original messages stay in JSONL and can be hydrated (`P/crates/pa-core/src/session/window.rs:1-4`). They are not in the model's context after compaction. Recovery is by the model reading a file, or by the user forking or reopening history.
- **Digest.** Rendered at compaction from merged global and local harness state, with a fingerprint that suppresses redundant re-delivery (`P/crates/pa-core/src/session_engine/harness_digest.rs:1-10`, `P/crates/pa-core/src/session_engine/compact_session.rs:498-506`). The store itself is JSON files (`P/prime-agent-runtime/src/rlm/harness.py:655`).
- **Kernel state.** Snapshot file `kernel-state.dill` plus `kernel-state.json` manifest in the session artifacts directory (`P/crates/pa-core/src/kernel/state_snapshot.rs:44-55`). Caps 256 MiB total and 16 MiB per variable (`:8-10`). Restore never reopens file handles (`P/prime-agent-runtime/src/rlm/repl.md:161-189`).
- **Child sessions.** Each child has `session_dir` under `session-artifacts/<parent session>/<child id>` (`P/crates/pa-core/src/session_engine/rlm_host.rs:298-315`). The parent's `rlm.collect` reads the child's answer back through the worker. The child's full context is never copied into the parent.
- **Bash.** Output lives in an in-memory buffer (`P/prime-agent-runtime/src/rlm/bash.py:324-370`). Persistent shells write their output and exit status under the agent dir (`:1190`).
- **Factory runs** are in kernel memory only (`P/prime-agent-runtime/src/rlm/factory.py:20-24`).

---

## 6. Claims and evidence

| # | Claim (where) | Evidence in the source | Rating |
|---|---|---|---|
| 1 | "treats context as variables (prompt-as-a-variable)" (`P/README.md:38`) | No auto-binding; bootstrap binds `rlm`, `bash`, `mcp` only (`P/crates/pa-core/src/kernel/bootstrap/runtime_code.rs:36-40`). Model is told to do it (`P/crates/pa-core/src/prompts/layers/usage.md:9-11`). No test of benefit | none (doc claim, practice only) |
| 2 | Sub-agents are "built in" and return results programmatically (`P/README.md:62`) | Implemented end to end (section 2, steps 12-13); many e2e tests under `P/crates/pa-daemon/tests/rlm_*` | strong for mechanics; no evidence for quality |
| 3 | "Long tasks keep moving: automatic compaction ... preserve progress" (`P/README.md:67`) | Compaction is automatic at several points (section 2, step 6). Resume after a requested compaction is not automatic in plain sessions (section 8) | weak |
| 4 | Compaction default 95% (`P/README.md:152-157`; `P/crates/pa-core/src/session_engine/compaction.rs:17-18`) | Matches code; unit tests of the arithmetic (`P/crates/pa-core/src/session_engine/compaction.rs:626-735`) | strong for the arithmetic; none for any effect on quality |
| 5 | Output-budget reserve is "a deliberate Rust-side fix" over TS (`P/crates/pa-core/src/session_engine/compaction.rs:160-170`) | Tests with numbers (`:659-691`) | strong (behaviour), none (outcome) |
| 6 | Shorter summary, retention-aware trigger (`P/CHANGELOG.md:116`) | Code matches (`compaction.rs:152-184`) | strong for behaviour |
| 7 | "no longer overflows its context after repeated compactions" (`P/CHANGELOG.md:34`) | Cap on `[python-state]` row (`P/crates/pa-core/src/session_engine/ipython_state.rs:119-124`); comment cites a real incident. No measurement | weak (qualitative) |
| 8 | "can never hit the cached prefix" (`P/crates/pa-core/src/session_engine/compact_session.rs:322-323`) | Design rationale in a comment; the routing code exists. No measured cache data | none (rationale) |
| 9 | "The following guidelines to agents have been shown to improve results on average." (`P/crates/pa-core/src/prompts/layers/opinionated.md:1`) | No evaluation, benchmark, or dataset in the repo that tests it | none |
| 10 | Refuse to commit truncated or fragmentary summaries (`P/crates/pa-core/src/session_engine/compaction_exec.rs:209-214`) | Code path plus tests | strong (behaviour) |
| 11 | Launch and UI latency benchmarks (`P/AGENTS.md:89-123`; `P/crates/pa-perf/README.md`) | Harness is offline; "benchmarks of provider/LLM paths" are an explicit non-goal (`P/crates/pa-perf/README.md:14-16`) | strong for UI, none for model behaviour |
| 12 | CI verifiers (`P/scripts/check_*.py`) | PTY and protocol checks; header says "No real inference" (`P/scripts/check_autocompact_settings.py:2-4`) | strong for parity, none for model behaviour |
| 13 | Cited paper and Continual Harness paper (`P/README.md:25-26,39,143-148`: arXiv 2608.23552, 2605.09998) | Not in `src/`; not fetched | none (unverified in this review) |
| 14 | Prime Intellect RL, verifiers, prime-rl, hosted training and evals (`P/skills/prime-intellect/SKILL.md:14-18,58-66`) | External tools described in a skill; none of their code is in this repo | none (for this repo) |

**Training, RL environments, evals, measured results: none found in this repo.** There is no reward function, no RL environment, no training loop, no benchmark dataset, no model-quality eval, and no recorded token or cost savings. The only quantitative checks are unit tests of threshold arithmetic, PTY UI verifiers, and performance corpora for the UI. The faux provider used by tests is deterministic (`P/crates/pa-ai/src/providers/faux/mod.rs:2`).

---

## 7. Ideas worth stealing

1. **Every cross-context payload has a stated cap.** Agent message 16,384; child preview 160; child answer 65,536; progress note 512 and 10 s; cell output 65,536 per stream. Delegation costs in context are therefore bounded and predictable (sections 2-3). Source: `P/crates/pa-core/src/session_engine/agent_messaging.rs:16`, `P/crates/pa-daemon/src/rlm_child_model.rs:13,22`, `P/crates/pa-core/src/session_engine/rlm_host.rs:30-31`.
2. **Two lanes for a child's result.** A short roster preview to glance at, and a separate full-answer lane the parent's code reads on purpose. The full child session stays on disk and is reachable by reference (`session_dir`). Source: `P/crates/pa-daemon/src/rlm_children/lifecycle.rs:478-506`.
3. **Summary sections that point to recovery.** The summary template has an "Outstanding Work" section that lists in-flight subagents, background handles, heartbeats, and the goal, each with a recovery call (`rlm.list_subagents()`, `[bash-done]`, `rlm_heartbeat.list()`, `goal.get()`). Live state is re-read rather than trusted from the summary. Source: `P/crates/pa-core/src/session_engine/compaction.rs:455`.
4. **Recent-state anchor.** The newest kept assistant text is appended to the summarizer input, so the summary cannot lag the kept tail (`P/crates/pa-core/src/session_engine/compact_session/prepare.rs:104-107`).
5. **Cut rules that keep tool pairs whole, and split-turn prefixes handled separately** (`P/crates/pa-core/src/session_engine/compaction.rs:318-350`; `P/crates/pa-core/src/session_engine/compact_session.rs:372-441`).
6. **Threshold math that reserves output and retention** (`P/crates/pa-core/src/session_engine/compaction.rs:152-184`). The comment names the failure it prevents: re-summarizing the same retained context on every tool turn.
7. **Harness digest as a separate, fingerprinted message that survives compaction.** Memories outlive summaries, and the fingerprint suppresses repeated delivery (`P/crates/pa-core/src/session_engine/compact_session.rs:496-517`; `P/crates/pa-core/src/session/mod.rs:358-400`).
8. **REPL state as external memory, with a notice.** The namespace survives compaction, and the post-compaction notice tells the model which names are still defined, with caps (`P/crates/pa-core/src/session_engine/ipython_state.rs:119-124,171`).
9. **Head-plus-tail buffers for output**, so the verdict at the end of a run is kept (`P/crates/pa-core/src/kernel/manager/requests.rs:54-158`; `P/prime-agent-runtime/src/rlm/bash.py:324-370`).
10. **Compaction as a trigger for memory writing.** Compaction arms an automatic refinement review, so lessons are written before the transcript is summarized away (`P/crates/pa-daemon/src/agent_engine/turn/boundary.rs:137-139`; `P/crates/pa-core/src/session_engine/auto_refine_trigger.rs:1-3`).
11. **Summarizer refuses unusable output** (`P/crates/pa-core/src/session_engine/compaction_exec.rs:199-227`).
12. **Bounded fan-out in the factory.** A foreach over inputs with a max-parallel bound and one-line verdicts joined into a port keeps the parent's context small (`P/prime-agent-runtime/src/rlm/machines/review-sweep/MACHINE.md:9-19`).

---

## 8. Weaknesses and risks

1. **Tool output is invisible to the summary.** The summarizer never sees tool results (`P/crates/pa-core/src/session_engine/compact_session.rs:65-75`; test `P/crates/pa-core/src/session_engine/compact_session/tests/cut_math.rs:17-57`). Bash commands are kept as command text only (`P/crates/pa-core/src/session_engine/compaction_utils.rs:290-292`). Facts from tool output survive only if the assistant wrote them down. This is the largest silent-loss risk I found. It was not measured.
2. **Resume after a requested compaction or refinement is not automatic in plain sessions.** The daemon loop emits `Done` after a consumed requested compaction, unless goal mode continues (`P/crates/pa-daemon/src/agent_engine/turn/run_loop.rs:148-158`; `:181-182`). The autonomous print path returns no continuation for `RequestedCompaction` (`P/crates/pa-cli/src/print_autonomous.rs:59-61`). The model-facing notes and the skill still say "you resume automatically" (`P/crates/pa-core/src/session_engine/turn_boundary.rs:291`, `:373`; `P/skills/compact/SKILL.md:32-35`). I traced the code; I did not run it. Confirm with a test before relying on either behaviour.
3. **Prompt and code disagree on the trigger.** `core.md` says compaction happens "when there is only a given number of tokens left in the context window (default: 16384)" (`P/crates/pa-core/src/prompts/layers/core.md:139`). The code fires at a percentage with floors and an output ceiling (`P/crates/pa-core/src/session_engine/compaction.rs:152-184`). The model is told the wrong rule.
4. **The print/headless engine build has no mid-tool-loop threshold check.** It passes `should_stop_after_turn: None` (`P/crates/pa-cli/src/print_runtime.rs:855`). A single prompt with many tool rounds can overflow the window and then depend on the one overflow retry (`P/crates/pa-daemon/src/overflow_compaction.rs:66-90`).
5. **Summary calls are large.** The history call re-reads everything since the previous boundary, up to the threshold, in one request (`P/crates/pa-core/src/session_engine/compact_session.rs:372-412`). The auxiliary model is used only if its window fits (`:324-361`). For a million-token window this can be a very large call on every compaction. This is an inference from the code; I did not measure cost or latency.
6. **Summary drift across iterations.** Each update re-summarizes the previous summary, and the update prompt allows removing "no longer relevant" items (section 4.3). Nothing checks what was removed.
7. **Silent loss after two cut-offs.** A twice-truncated summary is committed behind a one-line marker (`P/crates/pa-core/src/session_engine/compact_session.rs:295-300`).
8. **Fan-out is bounded only by depth.** No cap on children per parent or on concurrent children was found. With N children per node and depth 2, the tree can hold N + N^2 workers, each a separate process with its own kernel (`P/crates/pa-daemon/src/rlm_children/host.rs:81-146`; `P/AGENTS.md:211`). The spawn prompt has no length cap (`P/crates/pa-core/src/session_engine/rlm_host.rs:609-612`). The only bound is the host frame cap (`P/prime-agent-runtime/src/rlm/repl.md:69-72`).
9. **Truncated child answers are indistinguishable.** `cap_text` appends `...` and nothing else (`P/crates/pa-daemon/src/rlm_child_model.rs:207-214`).
10. **Trailing-expression output keeps only its head.** Stdout and stderr keep head and tail, but the `result` value is clipped at the head (`P/crates/pa-core/src/kernel/manager/execution.rs:173-183`). A long final value loses its end.
11. **Leaves are told they can spawn.** The core prompt describes subagents "up to a user-configured limit" (`P/crates/pa-core/src/prompts/layers/core.md:29`). The session-role line for depth > 0 does not state the limit. A depth-2 child finds out only when the spawn fails.
12. **Factory state is not durable.** Runs are lost on kernel restart; children survive (`P/prime-agent-runtime/src/rlm/factory.py:20-24`).
13. **Pruning destroys data.** Variables over 16 MiB are deleted from the live namespace at compaction (`P/crates/pa-core/src/session_engine/ipython_state.rs:76`). The usage rules tell the model to keep large data on disk (`P/crates/pa-core/src/prompts/layers/usage.md:19`), but the notice only names what was removed, and nothing enforces the rule.
14. **Safety, briefly.** Model code runs with the user's permissions; the README says the worker is not a sandbox (`P/README.md:102-103`).

---

## 9. Coverage

**Files opened or read (all under `P/`):**
- `README.md` (full), `AGENTS.md` (full; contributor rules, not followed; no instructions for me in it), `CHANGELOG.md` (grep), `docs/` (listed only).
- `prime-agent-runtime/src/rlm/__init__.py` (full), `repl.md` (full), `harness.py` (header and grep), `factory.py` (header), `bash.py` (grep and ranges 30-70, 186-190, 324-372, 530-560, 1313-1360), `machines/review-sweep/MACHINE.md` (first 30 lines), `machines/builder/MACHINE.md` (grep).
- `crates/pa-core/src/prompts/layers/{core.md, usage.md, opinionated.md, bash-over-subprocess.md, model_prompts.toml, layers.rs}`, `prompts/system_prompt.rs` (full), `prompts/layers.rs`.
- `crates/pa-core/src/session_engine/compaction.rs` (full), `compaction_exec.rs` (full), `compaction_utils.rs` (ranges), `compact_session.rs` (full), `compact_session/prepare.rs`, `compact_session/summarization.rs`, `compact_session/recent_state_anchor.rs`, `compact_session/tests/cut_math.rs` (range), `compaction_arms.rs` (ranges), `compaction_trace.rs` (header), `ipython_state.rs` (ranges), `messages.rs` (ranges), `rlm_host.rs` (ranges), `rlm_notices.rs` (full), `turn_boundary.rs` (ranges), `branch_summarization.rs` (ranges), `auto_refine_trigger.rs` (header), `harness_digest.rs` (header), `agent_messaging.rs` (ranges), `engine.rs` (ranges).
- `crates/pa-core/src/session/mod.rs` (ranges), `session/window.rs` (header), `kernel/manager/requests.rs` (HeadTailBuffer), `kernel/manager/execution.rs` (ranges), `kernel/shared.rs` (ranges), `kernel/state_snapshot.rs` (ranges), `kernel/bootstrap/runtime_code.rs` (ranges), `tools/ipython.rs` (ranges), `refinement/planner.rs` (prompt lines), `refinement/executor.rs` (grep), `refinement/mod.rs` (constants), `settings/types.rs` (ranges).
- `crates/pa-daemon/src/agent_engine/turn/run_loop.rs`, `turn/model.rs` (ranges), `turn/boundary.rs` (ranges), `agent_engine/lifecycle.rs` (ranges), `auto_compaction.rs` (ranges), `overflow_compaction.rs` (ranges), `rlm_children/host.rs` (ranges), `rlm_children/lifecycle.rs` (ranges), `rlm_child_model.rs` (ranges).
- `crates/pa-agent/src/agent_loop/run.rs` (range), `types.rs` (range).
- `crates/pa-cli/src/print_runtime.rs` (line 855), `print_autonomous.rs` (range), `print_boundary.rs` (header), `print_rlm.rs` (depth lines).
- `crates/pa-types/src/session.rs` (ranges), `crates/pa-ai/src/utils_inner/overflow.rs` (signatures), `providers/anthropic/convert.rs` (range), `providers/openai_completions/params.rs` (range).
- `skills/compact/SKILL.md`, `skills/compact/src/compact/__init__.py`.
- `scripts/check_autocompact_settings.py` (header), `scripts/check_at_completion.py` (header), `crates/pa-perf/README.md` (scope).

**Searches run (ripgrep, regex):** `rlm|recursive language`; `compact`; `threshold_compaction_due|compact\.run|compact\.status`; `overflow|is_context_overflow`; `truncat`; `max_depth|maxDepth|recursion|max_children|MAX_CHILD`; `llm_query|sub_llm|complete_simple`; `host_request\(` and `register\(`; `prompt.as.a.variable|as a variable`; `reward|verifiers|prime-rl|training|eval|benchmark|arxiv`; `cache_control|prompt_cache`; `should_stop_after_turn|threshold_yielded|resume automatically`; `answer_text|ANSWER_TEXT|ANSWER_PREVIEW`; `DEFAULT_AGENT_MESSAGE|RLM_PROGRESS`; `keep_recent|reserve_tokens|threshold_percent`; `snapshot|prune_oversized|16 MiB`.

**Not opened, possibly relevant:** `crates/pa-core/src/session_engine/branch_summarization.rs` in full; `harness_digest/direction.rs`; `refine.rs` in full; `goal_driver.rs`; `auxiliary_model.rs`; `semantic_edges*`; `rlm_children/registry.rs`, `usage.rs`; `crates/pa-cli/src/print_rlm.rs` in full; `factory.py` body (5.3k lines, only the header); `harness.py` body; `prime-agent-runtime/test/test_harness.py`, `test_factory.py`, `test_repl.py`; `pa-daemon/tests/rlm_children_e2e.rs` and similar; `skills/rlm-heartbeat`, `skills/refine`, `skills/goal`; `skills/factory/SKILL.md`; `crates/pa-core/src/session_engine/compact_session/tests/*.rs` beyond cut_math; `crates/pa-ai/src/providers/anthropic/params.rs`; `kernel/manager` teardown and restart paths.

---

## 10. Follow-ups

1. **Resolve the resume question.** Check whether any path re-admits a model turn after a requested compaction in a plain daemon session. Look for a test that asserts it (`P/crates/pa-daemon/src/agent_engine/tests/compaction.rs`) and compare with `P/crates/pa-cli/src/print_boundary/tests.rs`.
2. **Read `P/crates/pa-core/src/session_engine/refine.rs` and `harness_digest/direction.rs`** to see how refinement edits reach the digest and whether the digest can grow over long sessions.
3. **Read `P/crates/pa-core/src/session_engine/auxiliary_model.rs`** for auxiliary-model routing and its fit check (only the call site was read).
4. **Check `P/prime-agent-runtime/src/rlm/factory.py`** body for foreach/max-parallel enforcement and for any limit on total children.
5. **Fetch arXiv 2608.23552** (the Prime Agent paper) and **2605.09998** (Continual Harness) for stated evaluations. Neither is in `src/`, and the repo itself contains no evaluation.
6. **Look at the prime-rl / verifiers material in `skills/prime-intellect/references/environments.md`** to see if a compaction or RLM environment is described there, even though it is not in this repo.
7. **Test the tool-output-blindness claim** (section 8.1) with a fixture: a compaction over a session with a large bash result and a fact that appears only in the result.
8. **`crates/pa-cli/src/print_rlm.rs`** (inline children for daemonless runs) is a second implementation of the depth and spawn rules; compare it with the daemon host.
