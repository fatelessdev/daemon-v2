# R3 review: production harnesses (E09 jcode, E12 deepseek-harness, E14 unreal-agent + uniichat)

Reviewer R3 (Sonnet). Paths are relative to ROOT = `references/compaction` unless noted. `JC` = `src/repos/jcode/crates`.
Verdict key: ✔ verified, ✘ wrong, ~ partly, ? unverifiable. Line numbers re-checked against the primary source.
Status: sections are appended as finished (jcode first; deepseek, unreal/uniichat, cross-source notes, follow-ups follow).

---

# 1. E09 jcode

## 1.1 Verification table (report sections 2, 3, 6, 7, 8 + HANDOFF early finding)

| Claim | Verdict | Evidence |
|---|---|---|
| Reactive trigger: usage >= 0.80 OR est >= 400k tokens, and > 10 active msgs; default mode reactive | ✔ | `JC/jcode-base/src/compaction.rs:859-882`; defaults `JC/jcode-config-types/src/lib.rs:343-361` |
| Critical 95%: wait <= 15 s for in-flight summary, else synchronous no-LLM hard compact | ✔ | `compaction.rs:44` (`HARD_THRESHOLD_PENDING_WAIT_MS = 15_000`), `:959-1055`; `JC/jcode-compaction-core/src/lib.rs:13` |
| Keeps last 10 *messages* (named "turns") | ✔ | `jcode-compaction-core/src/lib.rs:19`; cutoff `active.len().saturating_sub(RECENT_TURNS_TO_KEEP)` in `compaction.rs:~899` |
| **HANDOFF early finding: summarizer input cut to its first N bytes (newest part lost)** | ✔ direction; ~ impact | `lib.rs:153-158` keeps `truncate_str_boundary(text, budget)` = the first bytes (`:240-249`). The marker even says "[earlier conversation truncated ...]" though the *later* part is what is cut (mislabeled). But it is nearly dormant: `max_prompt_chars = (context_window - 4000) * 4` (`compaction.rs:1770`), the slice is <= ~95% of the window, and tool results are already cut to 500 bytes (`lib.rs:216-221`), so it fires only if the rendered text exceeds the whole window (huge untruncated ToolUse inputs). The previous summary is placed first so it is retained. Real defect, low frequency. |
| Summarizer is rolling: previous summary + new slice | ✔ (explorer implied) | `lib.rs:162-171`; no cap on summary growth anywhere |
| SUMMARY_PROMPT, summarizer system string, injected wrapper | ✔ verbatim | `lib.rs:85-93`; `compaction.rs:1773-1777`; `lib.rs:142-144` |
| Summarizer input: text verbatim, ToolUse input untruncated, ToolResult <= 500 bytes, reasoning dropped, images "[Image]" | ✔ | `lib.rs:178-239` |
| Summary call = same provider/model, fresh one-shot prompt, NOT on the warm prefix | ✔ (consequence not stated) | `compaction.rs:1773`: `complete_simple_with_usage(&prompt, "You are a helpful assistant ...")`. The summary input shares no prefix with the main conversation, so it is billed uncached each time (up to ~80% of window). Contrast deepseek-harness / pi-cached-compaction. |
| Background summary; stale-result guard (`pending_cutoff > active_len - 2` -> discard); abort on hard compact | ✔ | `compaction.rs:1171-1215`, `:1531-1545`. Since messages are append-only the guard is belt-and-braces, as its comment says. |
| On apply: caches reset, tool lock cleared, provider session id cleared | ✔ | `JC/jcode-app-core/src/agent/compaction.rs:25-31` (`note_compaction_applied`) |
| View = `[user: "## Previous Conversation Summary ..."] + active[..]` | ✔ | `lib.rs:142-144`; `compaction.rs:1321` |
| Anthropic breakpoints: last tool, static system block, two newest assistant messages (<= 4) | ✔ | `JC/jcode-provider-anthropic/src/lib.rs:555-565, 673-730, 759-830`. Detail: breakpoint lands only on the last Text/ToolUse block of an assistant message (`:799-801`), never on a ToolResult. |
| 1h TTL default on, applied to every breakpoint (tools, system, messages) | ✔ | `JC/jcode-config-types/src/lib.rs:1293`; `provider-anthropic/src/lib.rs:640-655`. Consequence the report omits: 1h writes cost 2x base input on every rolling message breakpoint, not just the static prefix. |
| Dynamic system part uncached; memory = trailing ephemeral `<system-reminder>` user message, not persisted by default | ✔ | `JC/jcode-app-core/src/agent.rs:806-828`; `JC/jcode-config-types/src/lib.rs:1189` (doc: "request-only ephemeral suffix messages"), default false `:1210` |
| Tool-output guard: refuse if projected > 90% budget or single output > min(30% budget, 50k tokens); `accept_large_output` returns head slice; >= 90% used refuses outright | ✔ | `JC/jcode-app-core/src/tool/mod.rs:825, 927-938, 1179-1300` |
| ...refused output is discarded | ✔, worse than implied | Text says "Nothing was added to the context except this message" (`tool/mod.rs:945-975`). No file/pointer is written; the model must re-run the (possibly slow or side-effecting) command narrower. Contrast unreal-agent (full stream saved to a file) and deepseek spill. |
| Guard uses stale token figure | ✔ mechanics, ~ impact | `tool/mod.rs:1190` -> `compaction.rs:819-846` (0 active chars). Observed input tokens are refreshed after every provider response, so only the current batch of parallel tool results is uncounted, not "long multi-tool turns" in general. After a compaction `observed_input_tokens = None`, so until the next response the guard sees only summary + 18k. |
| Per-tool caps (512K chars history; bash 30k bytes; read 5000 lines) | ✔ spot-check | `JC/jcode-app-core/src/agent/tools.rs:5-18` |
| MCP result budget 8k tokens head 3/4 + tail 1/4 | ? not re-opened | `JC/jcode-base/src/mcp/budget.rs`; low design value |
| Image decay: trigger > 12 tool images or > 48 Mi chars; keep newest 6; rewrites persisted transcript; hysteresis because rewrite busts cache | ✔ | `jcode-compaction-core/src/lib.rs:814-893` (the doc comment states the cache cost); persisted at `JC/jcode-base/src/session.rs:1383-1395`, on load `session/persistence.rs:417` |
| Image decay/strip destroys data on disk | ✔ | mutates `self.messages` (`session.rs:1392-1401`). The only place jcode violates "lossless store". |
| **"No production caller of `recover_within_budget`"** (report Step 17, weakness 14, follow-up 4) | ✘ | Production callers: `JC/jcode-tui/src/tui/app/model_context.rs:1341, 1503, 1864` in `auto_recover_context_limit`: when usage > 1.5 (e.g. switch to a smaller-window model, resume over budget) it runs hard compact then `emergency_truncate_with` (`compaction.rs:1629-1657`). Explorer grep missed the TUI crate. |
| Emergency summary is "metadata only" | ~ | `build_emergency_summary_text` retains the existing LLM summary and appends "[Emergency compaction]", `Tools used`, <= 30 `Files referenced` (`lib.rs:521-565`). Only the messages since the last soft compaction collapse to metadata. File hints come from `Text` blocks only, not ToolUse inputs (`:567-580`). |
| Semantic mode may silently fall back | ✔ | default build `JC/jcode-base/src/embedding_stub.rs:121-127` returns `Err("Embeddings feature not compiled in this build")`; mode is opt-in, default is reactive. |
| Recovery only via `conversation_search` (substring, <= 10 hits) | ✔ but understated | `JC/jcode-app-core/src/tool/conversation_search.rs:135, 160-212, 300-318`. Substring over Text + ToolResult text, one hit per message, **snippet = +-50 bytes around the first match**. The `turns` range view returns Text cut at 1000 chars, **ToolResult cut at 200 chars, ToolUse as `[Tool call: name]` with no arguments**. "Turn" = message index in the full session. Lossless on disk, but the model-facing recovery cannot reproduce a tool output or tool input past ~200 chars. |
| Compaction state persisted; reload does not re-trigger | ✔ | `compaction.rs:342, 402`; `suppress_compaction_until_new_message` |
| No quality eval of summaries or retention | ✔ | none found; C9/C12 numbers narrow and self-reported (explorer's ratings agree) |

## 1.2 Corrections to the explorer report
1. `recover_within_budget` / `emergency_truncate_with` are live in the TUI (`model_context.rs:1341/1503/1864`), not dead code.
2. Emergency summary keeps the previous LLM summary; "metadata only" applies to the newly dropped slice.
3. Recovery tool is lossier than reported: +-50-byte snippets, 200-char tool results, no tool inputs in the range view.
4. Summarizer-truncation bug is real but near-dormant; marker text wrongly says "earlier" (see table).
5. 1h TTL on all breakpoints = 2x write price on the rolling message breakpoints too.
6. Guard undercount is limited to the current parallel batch, not whole turns.

## 1.3 Additions (mechanisms missed or shallow)
- **Prefix edits batched at the compaction boundary**: `note_compaction_applied` clears `locked_tools` (`agent/compaction.rs:25-31`), so late tool/skill/MCP changes surface exactly when the cache is rebuilt anyway.
- **Rebuild cost is small by construction**: compaction goes to summary + 10 messages, so the re-cached prefix is small; the expensive item is the uncached *summary call input*. No cost numbers in tree either way.
- **Two-tier backstop**: async LLM summary at 80% (no stall), sync lossy drop at 95% only if the async job did not finish within 15 s (`compaction.rs:959-1055`). Cleanest "never stall, never overflow" pair in the group, but the fallback violates priority (1).
- `message_timestamps` default true (`config lib.rs:~1185`): timestamps are injected into user messages and tool results; harmless to prefix caching only because history is append-only.
- Todos are a model tool whose results live in the transcript; no separate re-injection found (not fully traced; low value).

## 1.4 Judge: ideas
| Idea | Verdict | Reason (priority tie) |
|---|---|---|
| Compaction as view over append-only store (`compacted_count` offset) | adopt | (1) lossless store; trivial |
| `max(local estimate, provider-observed input tokens)` pressure signal, split Anthropic/OpenAI accounting | adopt | (2),(4) cheap, no undercount; but do NOT clear the observed value at compaction (jcode does, weakness 9) |
| Background summary + stale/abort guards + sync fallback after N s | adapt | (3). Keep async; make the sync fallback elide tool outputs (pointer stubs) rather than drop turns, so (1) holds |
| Tool-pair-safe cutoff | adopt | (4) |
| Refuse-and-narrow guard with price in message, absolute 50k-token ceiling (comment cites a real 233k-token grep) | adapt | (2). Save the full output to the store and name the handle (unreal/deepseek pattern) so the model can slice instead of re-running |
| Hysteresis on destructive rewrites (decay at 12, keep 6) | adapt | (2). Batch any prefix-rewriting prune into infrequent jumps; swap in a pointer stub, never delete bytes |
| Static/dynamic system split; memory as trailing ephemeral message; late announcements as tail reminders | adopt | (2) |
| Tool-list unlock at compaction | adopt | (2) |
| KV-miss classifier with reason + `prefix_unchanged` bit | adopt | (2),(4) observability for the eval plan |
| Emergency metadata summary | skip as primary; keep as last ditch | violates (1) |
| Proactive EWMA / semantic triggers | skip | (4) complexity, no evidence, semantic not even live by default |
| Image decay that deletes | adapt: hash-store images, marker in view | (1) |
| Summary prompt | skip | generic 4 sections, no evals; "you can search later" is only half true (recovery row) |
| Fixed 18k overhead | skip | measure |
| conversation_search as sole recovery | skip as built | needs ranked search with fetch-by-id at full fidelity |

## 1.5 Interactions (jcode-specific)
- 10-message cut + summary-of-summary with no cap: lossy chain; nothing preserves verbatim user constraints across repeated compactions.
- 1h TTL (2x writes) with a rolling breakpoint rewritten every turn is cheaper only for continuous sessions; with idle gaps the 5m tier would not be worse. Unevidenced.

---

# 2. E12 deepseek-harness

`DS` = `src/repos/deepseek-harness/packages`. Citations below are re-checked against the files.

## 2.1 Verification table

| Claim | Verdict | Evidence |
|---|---|---|
| Default-route threshold 727,040 (~69% of 1,048,576); retain 126,812; headroom (not the 0.8 ratio) binds | ✔ numbers, ✘ some line cites | `DS/compaction/compaction-basic/src/config.ts:20,23,75,181-197` (`thresholdTokens = floor(min(W*0.8, W-O-headroom))`, `retainTokens = floor(messageBudget*0.16)`); W=1,048,576 `DS/llm/llm-deepseek/src/models.ts:5`; O=256,000 is `DEFAULT_MAX_TOKENS` at `DS/llm/llm-deepseek/src/defaults.ts:8` (explorer cites `defaults.ts:31/:29/:35-39`, but the file has 24 lines; unlisted-model window is `:6`, image quanta `:10-16`). The 727,040 holds only if the envelope has no explicit `maxTokens`. |
| HANDOFF: head-anchored summary span, every compaction busts the cached history | ✔ | `DS/compaction/compaction-basic/src/region.ts:117-155` (`firstIdx` = first non-system node; range = `[first, cutoff]`); README "Each checkpoint invalidates reuse from the first replaced history token" (`compaction-basic/README.md:190`, confirmed). Everything after the system prompt (checkpoint + ~127k retained tail) is cold on the next request. The prior checkpoint is always inside the next range, so summary-of-summary is built in (prompt tells the model to merge a prior `<compacted-summary>`, explorer §4.1). |
| Summary request = system + tools + shadowed region replayed, instruction last | ✔ | `compaction-basic/src/summarizer.ts:145-160` (`messages = [...input.messages, {user: COMPACTION_INSTRUCTION}]`, `tools` forwarded, no `system` override); test only asserts structural equality with `session.deriveMessages()` (`tests/compaction-basic.spec.ts:1389-1405,1464-1492`). Archived note states the design and that it is "the guaranteed-hit case" (`.agents/notes/archived/bug-fix/2026-07-21-compaction-summary-prefix-cache-reuse.md`, "Cache reuse is best-effort"). |
| **Warm-prefix claim holds in the shipped flow** (explorer §7.1, claim 2) | ✘ in practice (new finding) | Before every pressure/overflow compaction the harness runs `pruneSession` over the *whole surface* and summarizes the **pruned** surface: `compaction-basic/src/index.ts:303` (overflow), `:347` (pressure); tests assert it (`tests/compaction-basic.spec.ts:987-1001, 2106-2124`: summary input contains "tool result middle pruned"); README "Model-free pruning ... reduces that call's transcript before the summary replaces an older range". The pruner rewrites every tool result > 8,192 chars (`compaction-tool-result-pruner/src/config.ts:7-14`, `src/index.ts:136-180`), and a replacement starts a new request series (note `implemented/bug-fix/2026-10-22-series-start-unchanged-prompt-prefix.md`: "A surface replacement (compaction, tool-result prune, image offload) starts a new request series"). So the replayed prefix diverges from the last routed request at the oldest not-yet-pruned oversized result, which after a prior compaction is near the head of the retained tail. Expected result: the summary call hits the cache only for system + tools + checkpoint (+ messages before the first newly pruned result) and pays cold prefill for most of the ~600k-token region. No measurement exists either way (no cache-hit numbers committed). The cost of the idea is real; the benefit is partly self-cancelled by the pruner. |
| Pruner: "Original event stays in log; replacement cites it" | ~ | `compaction-tool-result-pruner/src/index.ts:153-171` keeps `sourceEventSeqs`, but the marker `"[... tool result middle pruned ...]"` (`config.ts:7`) carries **no path or id**, and no tool can read shadowed events (proposal Problem). For results 8,192 chars to ~50k chars (below the 12,500-token spill threshold) the middle is therefore unrecoverable by the model: a silent loss against priority (1). If a result had already been spilled, its footer notice with the file path sits in the last 1,024 chars and happens to survive the 4,096+1,024 prune (inference from layout, `spill-policy/src/index.ts:113-122`). |
| Spill: head/tail within 12,500 tokens, notice with path, `read` exempt, full text saved | ✔ | `DS/spill/spill-policy/src/index.ts:92-151` (exclusion `exec.name === 'read'` at `:136`); base yml `bundle/base/cordis.patch.yml:407-414` |
| Compaction is synchronous in the loop (explorer did not state) | ✔ (added) | `index.ts:157-175`: `agent/pre-step` awaits `compactIfNeeded`; the next model request does not leave until the summary returns. Summary is a ~600k-input, up-to-65,536-output call with thinking on: expect a long visible stall. Progress-visibility notes exist but no async/background path (the "amortized stub drafting" idea is only in the proposal's follow-ups). |
| Summary calls run with reasoning effort `high` by default and share the 65,536 cap with reasoning | ✔ | `summarizer.ts:152-162` (no `reasoningEffort`), `DS/llm/llm-deepseek/src/serialize.ts:147`; `finish: max-tokens` throws (`summarizer.ts:203-208`) |
| Failed pre-step compaction continues the turn; **no backoff** (added) | ✔ | `index.ts:157-172` logs and continues; `rg backoff|cooldown` in `compaction-basic/src` finds nothing. A deterministic failure (MAX_TOKENS from reasoning, shrink-guard throw `region.ts:417-422`) is re-attempted on every subsequent step, each a ~600k-token request, until the provider overflows. Inference from code; no test of a repeated failure loop found. |
| Manual `/compact` "same as 1, below threshold" | ✘ | `compactNow` selects with `retainTokens = 0` (`index.ts:418-422`) and does **not** run the pruner: it summarizes almost the entire surface, only the last balanced unit survives. Same for overflow recovery (`index.ts:302-308`, explorer had this right). |
| Overflow: prune, then retain-0 summary, retry once; durable prune counts as progress | ✔ | `index.ts:213-262`, `config.ts:106` (`maxOverflowRetries` 1) |
| Image offload quanta (20 images / 10-64 MiB) | ✔ numbers, ✘ cite | `DS/llm/llm-deepseek/src/defaults.ts:10-16` |
| Subagent closing text unbounded, not pruned/spilled | ✔ | `DS/subagent/subagent/src/continuation-messages.ts:140-170` (full `closingText` blocks; only the `notice` summary is bounded); pruner handles `tool/result` only, spill likewise |
| Reasoning passback never trimmed | ✔ | `DS/llm/llm-deepseek/src/serialize.ts:26-39` |
| Real-session incident 722,332 uncached vs 1,152 read | ✔ (quoted from a note, session file not in repo) | `.agents/notes/implemented/bug-fix/2026-10-22-series-start-unchanged-prompt-prefix.md:11`. More informative than the explorer says: the miss was triggered by a **single-tool-result prune** (seq 34669) via an unnecessary re-baseline of system node 0, i.e. even a tiny surface replacement can bust the entire history unless the prefix is byte-stable; fixed by not rewriting node 0. |
| No context-quality evals; only latency budgets and gated live cache tests | ✔ | `ls benchmarks/` = continuation/fold/session latency suites only; recallable-compaction proposal's "long-horizon bench suite" and "bench report pipeline" do not exist in the tree |
| Recallable compaction is the closest thing to a redesign | ✔ and under-reported | `.agents/notes/proposed/feature/2026-07-06-recallable-compaction.md` (status **proposed**, 16.5 KB). No `history_read`/`dsh-tool-recall`/`compact-recallable` exists in code (`rg` over repo outside `.agents`). Treat as a design paper by the same authors, not shipped. See 2.3. |

## 2.2 Corrections to the explorer report
1. The warm-prefix summary trick is undermined by the same module's pruner (summary input is the pruned surface). Present it as "designed for reuse, defeated for the pruned portion", not as a clean win.
2. Manual compaction retains 0 tokens and skips the pruner.
3. Line cites in `llm-deepseek/src/defaults.ts` are wrong (file is 24 lines); values are right.
4. Pruner marker has no locator; middle of 8k-50k-char tool results is silently unrecoverable by the model.
5. Compaction blocks the loop (no background path) and has no failure backoff.

## 2.3 Additions
- **Recallable-compaction proposal (design only)**, worth reading by every finalist designer. Core ideas: (a) split the checkpoint into **frozen index stubs** (100-200 tokens each, 2-3 lines + a keyword line of literal anchors such as error strings/config keys + a code-assembled footer `[checkpoint c<seq>: shadows conversation span #a-#b; originals retrievable via history_read]`) that are byte-stable and never re-summarized, and **one mutable state checkpoint** after them (decisions/current state/constraints/next steps), rewritten each pass; (b) prefix after a pass = `[system][stubs...][state][tail]`, so the miss starts at the old state checkpoint instead of position 0; (c) `history_read(checkpoint, offset?)` and `history_search(query, checkpoint?, limit?)` tools, recalled bytes land at the tail as ordinary tool results; (d) chunk summaries run concurrently, committed left to right; an inflation guard commits nothing unless the post-compaction size is strictly smaller; (e) estimated summarize input ~2x baseline per pass; (f) follow-up ideas: amortized stub drafting at pre-step ("the deterministic equivalent of background compaction"), code-only rollup of the oldest stubs, echo detection. Self-identified risks: untrained models under-use recall, "unknown unknowns" get no recall, the stub directory occupies attention. It rejects LLM aging of frozen chunks ("summary-of-summary loss and frozen-prefix churn"), FTS/vector sidecar, model-chosen boundaries and model-authored pointers.
- **Series-start rule**: any surface replacement (compaction, prune, image offload) starts a "request series"; the loop deliberately records it in `request/header`. Useful as an observability concept: every prefix-changing event is a first-class logged event with a reason.
- Runtime-context delta messages (`runtime-context.ts:157-169`) and in-history system updates (`serialize.ts:106-116`) only work on routes declared `systemPromptUpdate: 'in-history'` (deepseek-flash); on `deepseek-v4-pro` a prompt change rewrites node 0 and cold-starts the cache (`models.ts:18-21`, `runtime-context.ts:93-116`). Model-specific, not portable to Anthropic/OpenAI.
- Session-log upload (full canonical log sent to the provider by default) is a data-egress property, irrelevant to compaction quality.

## 2.4 Judge
| Idea | Verdict | Reason |
|---|---|---|
| Summarize on the warm prefix (instruction appended last, replay system+tools+messages byte-identical) | adapt | (2) Large saving when the replayed bytes truly match the last request; the lesson is to **never run any rewriting pass (prune, mask) before the summary call**, and to run the summary on exactly the bytes that were sent. Also conflicts with head-anchored rewrite: the saving is on the *summary call*, the loss is on the *next main request*. |
| Head-anchored single checkpoint replacing everything after the system prompt | skip | (2) maximal cache loss each pass, cold re-prefill of the retained tail; (1) summary-of-summary every time. |
| Recallable compaction: frozen stubs + state checkpoint + recall tools + footers | adopt (the structure), adapt (the details) | (1)+(2): byte-stable older prefix (miss starts late), lossless store reachable by id. It is a design not a result: needs our eval. Combine with a deterministic pointer footer; do not rely on the model to call recall (E06 shows models rarely do) so also push-recall at the harness side. |
| Frozen stubs vs rolling summary tree: **do not combine** with uniichat-style age-weighted batch merges | flag | Merging old stubs rewrites a previously frozen prefix; deepseek rejects LLM aging for exactly this reason. Pick one aging policy (rare, batched, code-only rollup) or none. |
| Spill policy (head+tail inline, full text file, budgeted notice) | adopt | (1),(2) append-only at write time, no prefix rewrite, recoverable. Make the notice carry an id the store resolves, and keep it inside the retained part. |
| Model-free pruner of old oversized results | adapt | (2) good idea only if the replacement carries a locator (pointer stub) and runs in rare batches *at* a compaction boundary; as built it silently loses data and busts the prefix. |
| Shrink guard / inflation guard | adopt | (4) cheap invariant: a compaction that does not shrink commits nothing. |
| `compaction/start..end` durable bracket, orphan detection | adapt | (4) crash safety; our design needs an equivalent for background jobs. |
| Image offload in quanta | adopt the quantization idea | (2) same hysteresis lesson as jcode. |
| Subagent fork seeded at last completed turn; settlement notice with full child text | adapt | forks inherit the warm prefix (good), but cap/pointer the child's closing text (spill it). |
| PTC (`run_code`) returning only the curated result | note | context reduction by program; relevant to the RLM question, no compaction mechanism itself. |
| Reasoning replay of every turn | skip (provider-specific) | (2) grows prefix unboundedly; DeepSeek requires it, others do not. |

## 2.5 Follow-ups answered
- E12 FU3 (session-reference budget): formula in explorer is plausible; low priority.
- E12 FU4 (settlement bound): no cap, confirmed (`continuation-messages.ts:150-165`).
- E12 FU1 (measure cache cost): cannot run; but see the pruner-before-summary finding, which predicts a partial miss on the summary call.

---

# 3. E14 unreal-agent + uniichat

`UA` = `src/repos/unreal-agent/harness`; `UI` = `src/repos/uniichat`.

## 3A. unreal-agent

### 3A.1 Verification table

| Claim | Verdict | Evidence |
|---|---|---|
| HANDOFF: plain threshold at 50% of window | ✔ | `UA/settings/settings.go:106-111` (`CompactionThreshold == 0` -> `ContextWindow/2`); shipped defaults 500,000 on 1M models `UA/settings/default_settings.json:13`. Trigger = previous response's `input+output` (provider-reported, cache read/write re-added for Anthropic) `UA/contextbuilder/compaction.go:41-48`, `builder.go:110-116` |
| Retained tail ~20k tokens, cut on whole responses via usage checkpoints; nothing compacted if latest <= 20k | ✔ | `UA/contextbuilder/compaction.go:13` (`compactionRetainedTokens = 20_000`), `:86-102` |
| Same model summarizes, own system prompt, **no tools**, native history replayed incl. reasoning, final user message | ✔ | `compaction.go:18-39` (`newBuilder(compactionPrompt)`, `SetModel(current model)`, no `AddTool`) |
| Prompt text (`prompts/compaction.md`) and trailing user message | ✔ verbatim | `UA/contextbuilder/prompts/compaction.md`; message string at `compaction.go:37` ("This is system message. You are performing context compaction. Return only the text of a handoff summary for another LLM assistant to resume the original task.") |
| Summary installed as bare user message = last assistant text block, no wrapper/label | ✔ | `compaction.go:68-83` |
| Rejected summary (stop != complete) dropped, immediately retried, no cap | ~ plausible, not independently traced | `UA/coordinator/loop.go:497-505` drops it and leaves the builder unchanged so `NeedsCompaction()` stays true and `buildModelRequest` (`loop.go:352-359`) re-issues compaction on the next model call; the explorer's trace of what re-triggers the call (`loop.go:215,231-238`) and the test (`compaction_scheduling_test.go:95-120`, two attempts then forced stop) I did not re-run. Mark as inference. |
| No overflow recovery; context-length errors are non-retryable | ✔ | `UA/llm/responsesapi/retry.go:23` (`context_length_exceeded` in the non-retry set); no overflow path in `loop.go` (grep) |
| Summarizer request has tool items in history but no `tools` array | ✔ fact, ? consequence | `UA/llm/messagesapi/request.go:81-86` sets `params.Tools` only when non-empty; no dummy tool injected (grep). My recollection (unverified here) is that Anthropic's Messages API rejects `tool_use`/`tool_result` history when `tools` is absent; if so compaction on the Anthropic route fails and falls into the retry loop above. High-value to test (Follow-ups). |
| Tool output: head+tail (half each) of 40,000 chars per stream, model may raise to 1,000,000, marker names the file with the complete stream | ✔ | `UA/operation/output.go:9-10, 17-37`, `UA/operation/shell.go:447-448` (passes `paths.out/err`), `UA/tool/static.go:100-110`, `UA/tool/bash/bash.go:60-76` |
| ...full streams stored under `operations/<session>/<op>/` with no cleanup | ✔ | cleanup grep: only `os.Remove` of a store temp file (`sessionstore/localfile/store.go:396`) |
| Anthropic: top-level `cache_control` always set, 5m default, `ANTHROPIC_CACHE_TTL=1h` option; Responses API: `prompt_cache_key` = sha256(session) | ✔ | `UA/llm/messagesapi/request.go:57-65`; `cmd/internal/providers/providers.go:101-115`; `responsesapi/adapter.go:105-111` |
| Summary call shares no cache prefix with the session | ✔ (inference, sound) | different system prompt + no tools (`compaction.go:15-16,25`); both come first in the cached prefix. So each compaction pays full-price, uncached input for ~half a window (~500k tokens on a 1M model). |
| Context-change report declared but never populated | ✔ | `contextbuilder.go:9-30`, `builder.go:157-165` |
| No quality evals; Terminal-Bench recipe has no results | ✔ | `benchmarks/harbor/README.md:46-54`; no result files |

### 3A.2 Additions
- **Cost shape**: with threshold = 50% and retain 20k, compaction fires about every ~480k tokens of growth; the average request carries ~250k cached-read tokens and each compaction costs one ~500k-token cold request. This favors few, huge contexts over a small working set; it contradicts the round-2 answer "working-set budget well under the window" and gives no quality-vs-length evidence.
- **Pending tool calls carried across the cut** with their latest running result (`compaction.go:146-163`) is the only part with careful engineering; the rest is the Pi-style single summary.
- Compaction is a logged turn (`session.TurnCompaction`), replay-identical (`loop.go:626-650`; `coordinator/compaction_test.go:17-60`): crash-safe without a sidecar. Good for our store design.
- **Anthropic top-level `cache_control`** = automatic caching of the last block: simplest correct cache layout for append-only history, but it moves the breakpoint each request and relies on the 20-block lookback; fine when history grows by a few blocks per request.

### 3A.3 Judge
| Idea | Verdict | Reason |
|---|---|---|
| Head+tail bound with **full stream saved and path in marker** | adopt | (1),(2) cheapest lossless guard, append-only, no prefix rewrite. Add retention policy and an id/hash. |
| Cut on whole responses from provider usage checkpoints; no local tokenizer | adapt | (4) accurate; combine with jcode's `max(estimate, observed)` for the first request after a model switch (unreal skips that check, `builder.go:81-84`). |
| Pending-call carry-over; compaction as logged replayable turn | adopt | (4)/(1). |
| Threshold at 50% of window, 20k tail, single bare summary, same model, no tools | skip | (1) summary-of-summary, nothing recoverable, no overflow path; (2) uncached 500k request per event. |
| Top-level automatic cache_control + session-keyed `prompt_cache_key` | adopt as the per-provider baseline | (2),(4) |
| Heartbeat user message during long tool waits | skip for compaction | irrelevant; but note it appends to history and is dropped at compaction. |

---

## 3B. uniichat

### 3B.1 Verification table

| Claim | Verdict | Evidence |
|---|---|---|
| Constants: NODE 512 B, HIGH 128,000 B, SEEN 32,000 B, BLOCK 4 lines, TRIES 5, PICS 20 | ✔ | `UI/Memory.ts:142-149, 159` |
| Binary tree over an append-only log; a source <= 512 B is its own node (no model call) | ✔ | `UI/Memory.ts:5-12` (header), `:646-650` (`bytes(text) <= NODE` -> free) |
| Compactor = Haiku 5.5 (effort high), same MASTER system prompt, **no tools**, own `seen` view <= 32 KB ending at the node; patient retries every 60 s | ✔ | `UI/Config.ts:33-35`; `Memory.ts:733-756` (`build`), `AskAI.ts:137-140` (`AGAIN = 60e3`) |
| Refusal/no-line fallback = first 512 bytes of the flattened source | ✔ | `Memory.ts:754` (`Memory.cut(Memory.flat(text))`, `cut` = `subarray(0, NODE)` at the end of the source's start). The prompt-side contract "what your line omits is lost for good" is therefore also enforced mechanically by truncation. |
| Over-length lines retried with a "Too long" note up to 5 tries, shortest kept even if still > 512 B | ✔ | `Memory.ts:739-754, 811-816` |
| Age-weighted batch merges when view > 128 KB, down to half; view changes only at its end between batches | ✔ | `Memory.ts:29-40` (header comment), `:837-860, 903-956`. CHANGELOG of the omp-optchat port later moves its default batch to 64 KB. |
| **Turn gated on summaries (`settle`)** | ✔ | `UI/Server.ts:525-541`, `Memory.ts:962-977`. Only the nodes before `from` must be *built at level 0*; waits through outages (60 s retry) unless a payer hold or abort ends it |
| **HANDOFF/E14 framing "view + raw tail of recent messages"** | ✘ (important) | `from = Memory.whole(mem, chat.wait[0].id)` (`Server.ts:524-526`, `Memory.ts:460-471`): the raw text is only the **new, not-yet-sent user message(s)** (HIGH merely bounds a burst of queued messages). `view = Memory.view(mem, from)` renders **every earlier message, including the assistant's last reply and its tool calls/results, as <= 512-byte lines**; README says so: "recent messages one line each" (`README.md:17-21`). There is no verbatim window of recent history between turns. Verbatim context exists only inside the running call (`Agent.ts:176-224`, items grow unbounded). |
| Zoom: open a line into its two children / message in full (paged 30,000 chars) / `date` | ✔ | `UI/Memory.ts:1028-1040`, `Tools.ts:347-356`; system prompt demands zoom-before-act (`prompt.txt:39-44`) |
| Cache layout: 4-line blocks, one mark on the last whole block, volatile device/agent lists unmarked before the marked tail; local single flight | ✔ | `Memory.ts:1000-1018`; `Server.ts:553` (`[...view, devices, at_work, {HEAD+text, mark:true}]`); `AskAI.ts:19-26, 218-249` |
| TTL: Anthropic sends no `ttl` (5-minute default), emulator uses 300 s / 1800 s | ✔ | `UI/AskAI.ts:143-146`, `Anthropic.ts:35` (`MARK = {type: "ephemeral"}`) |
| **Cache test: >= 95% cache reads on a synthetic 3,000-message chat** | ✔ the assertion; ~ what it proves | `UI/cache.test.ts:252-257`. See 3B.2: the cache is the authors' fake Anthropic (TTL 300 s, 20-block lookback, 1,500 ms write delay); sizes are JSON text length not tokens; content is random base64; compactor replies are synthetic strings; the **compaction task text is subtracted from "input"** (`cache.test.ts:190`); the largest gap between user messages is 240 s (< TTL), so **TTL expiry and idle gaps are never exercised**; turns add <= 1,500 chars of new text onto a <= 128 KB view, so a >= 95% share is almost arithmetic. Nothing is measured against real vendor billing; printed percentages are not recorded. |
| Shell output clip 30,000 chars head+tail, **middle not stored anywhere** (main/ logs the clipped text) | ✔ | `UI/Clip.ts:19-43`, `Machine.ts:161-191`, `Server.ts:645-675` |
| Subagents get the view snapshot at spawn + whole raw agent log (never summarized); in-call items never trimmed | ✔ | `UI/Tools.ts:491-497, 581-599`; `Agent.ts:167-224` |
| omp-optchat derives from this design | ✔ | `src/repos/omp-optchat/README.md:3`, `docs/design/optchat-jev.md:17`: it implements "Victor Taelin's OptChat specification" (gist), of which uniichat is the author's own app. So omp-optchat's 128 KB view is the spec's number, not a coincidence. |
| No recall/answer-quality eval | ✔ | none in tree |

### 3B.2 What the cache test actually simulates (`UI/cache.test.ts`)
- Fake `fetch` computes, per request, `read/write/input` characters under Anthropic-like rules written by the authors: entry written only at a breakpoint, keyed by the prefix hash, read by walking back at most `LOOK = 20` blocks from each breakpoint, usable `FIRST = 1500` ms after its writer started, living `TTL = 300 s` since last use (`:29-31, 85-125`). At most 4 marks asserted (`:96`).
- Workload `synthetic(3000)`: turns of a random 40-1500 char user message, 0-6 fake tool steps (`tool` 80-600 chars, `echo` 40-8000 chars) and a reply (100-2500 chars), all random base64; gaps 20-240 s between user messages, 1-12 s between steps (`:223-241`). Compactor replies are fake lines of 120-860 chars (a quarter deliberately too long to exercise the retry path) (`cache.test.ts:191-192`).
- Turn = `settle` then `AskAI.ask([...Memory.view(mem, id), {text, mark:true}])` through the real AskAI/Agent loop (`:214-221`); the fake emits `tool_use` until `done >= steps` so a few in-turn resends occur, but tool results carry no realistic payload.
- Passing = per-kind aggregate `read / (read + write + input) >= 0.95` for turns and compactions (`:254-257`).
- Not simulated: model/effort switch (the key includes them), TTL expiry, parallel chats, real tool-output sizes (10-100 KB), real token counts, provider behavior beyond the authors' model.
- What it does validate: the *layout logic* (append-only view, one mark on the last whole 4-line block, batch merges rewriting once per batch, volatile blocks unmarked) is internally consistent with an Anthropic-style prefix cache.

### 3B.3 Corrections and additions
1. Correct the framing in HANDOFF/E14: uniichat has **no verbatim recent-history tail**; "recent messages one line each".
2. **Cost the explorer did not quantify**: every message > 512 B needs a leaf call and every pair-merge > 512 B (nearly all, as lines are 460-510 B) needs a merge call, so ~2 Haiku calls per message, each with a 16-32 KB cached view. The authors fitted a per-call price `base 187 + 735*byte-doubling + 628*depth` micro-USD on 5,617 real calls (`UI/Import.ts:62-72`; fit data not in repo). Cheap per call but unbounded in count with chat length; this is a standing background cost, not paid at compaction time.
3. **Each message is a node, including every tool call and tool result** (kinds `tool`, `echo`, `prompt.txt:15-22`); for a coding agent a 200-step turn produces ~400 leaf nodes, each squeezed to <= 70 words. The prompt ranks user words first, tool steps last (`prompt.txt:73-96`), and tells the agent to restate "what you learned that will matter later" in its reply because "Summaries keep little of tool output" (`prompt.txt:42-44`), i.e. the harness pushes the retention burden onto the main model.
4. Recovery is exact for messages (`zoom(id,1)`) but navigation depends on the model deciding, from a <= 70-word line, that detail is inside: precisely the user's remark #2. No test measures it. Shell/command output beyond 30,000 chars is not in the log at all (the one lossy-store breach).
5. Merge summaries are not blind summary-of-summary: each call sees the compactor's `seen` view (recent detail up to 32 KB) and the prompt says "<chat> may hold their messages ... take details of them from there too" (`Memory.ts:186-188`, `MERGE` task text), which mitigates but does not remove compounding (depth-weighted cost term suggests the authors expect depth to matter).
6. Interaction: all prior turns summarized after the turn ends means the **previous turn's results are always a summary line when the next turn starts**; for interactive steering ("fix the thing you just did") the agent must zoom to see its own last diff.

### 3B.4 Judge
| Idea | Verdict | Reason |
|---|---|---|
| Lossless message log + derived tree + zoom by id | adopt (log+ids+zoom/read-by-id); adapt (tree) | (1) exact recovery by id is the right store interface. The tree itself is a *view policy*: use a temporal cover only for the cold region. |
| Fits-verbatim rule (<= N bytes never summarized) | adopt | (1) cheap, removes loss for short user text; extend to "user messages verbatim, pastes pointer+digest" (round-2 Q2). |
| Age-weighted **batched** merges; view changes only at its end between batches | adapt | (2) the cache-friendly way to age a view; but keep the verbatim window of recent steps (uniichat has none) and keep batches rare. |
| Cheap compactor model + small compactor view + incremental/background building | adopt | (2),(3) background Haiku-class calls, off the critical path. Avoid putting the turn behind them (see next row). |
| Turn waits for all earlier summaries | skip (replace) | (3) stall on the critical path and fragile in outages; serve unsummarized messages verbatim until their summary lands (uniichat shows "(not summarized yet: zoom it)" instead). |
| Cache layout: 4-line blocks with one mark on the last whole block, unmarked volatile blocks, 20-block lookback awareness, single flight for same-prefix concurrent requests | adopt | (2) Anthropic-specific details (explicit breakpoints, lookback window) matter for any append-only view. |
| Refusal = first 512 bytes; "Too long" retry keeping the shortest | skip / adapt | (1) refusal fallback silently drops content; prefer a flag-marked line "[summary failed; zoom]" or keep the source verbatim if short. Retry-with-cut-marker is a good small trick. |
| Summarize every message including each tool step | skip | (2) ~2 calls per message; summarize only the cold region and per-span, not per step. |
| Model-pushed retention ("say in your reply what you learned") | adapt | (1) cheap; cannot be the only mechanism. |
| Raw in-call history with no trimming | skip | (1)/(2) autonomous runs have no answer here. |
| Prompt (value-ordered: user words > lasting effects/failures > findings > tool steps; "name a minor item in a word rather than drop it"; copy ids/paths/errors exactly; credit authorship) | adapt | (1) the best-reasoned summarizer prompt in the group (`prompt.txt:57-96`); keep the priority ordering and exact-copy rules, drop the one-line/512 B shape. |

---

# 4. Cross-source notes (jcode, deepseek-harness, unreal-agent, uniichat)

## 4.1 Comparison on the priority order
| | (1) no silent loss of old info | (2) cost / cache | (3) stalls | Recovery path for the model |
|---|---|---|---|---|
| jcode | LLM summary rolled forward; 95% fallback drops to metadata; images destroyed on disk | summary call uncached; all breakpoints 1h (2x write); compaction resets caches; tool-list unlock at compaction | async soft (none); sync hard after 15 s | `conversation_search`: +-50 B snippets, 200-char tool results, no tool inputs (`conversation_search.rs:176-212, 300-318`) |
| deepseek-harness | summary-of-summary every pass; pruner discards tool-result middles with no locator | head-anchored: everything after system cold; summary call reuses the prefix only until the pruner's first rewrite; trigger 69% of a 1M window | sync in `pre-step`, no backoff | none shipped; `history_read/search` only in a proposal |
| unreal-agent | single bare summary, rolled forward; tool-output middles saved to file | summary call fully uncached (different system prompt, no tools); compaction every ~480k tokens | sync; retry loop on refusal | files named in tool-output markers; nothing for summarized turns |
| uniichat | every message kept; prior turns reduced to <= 70-word lines; refusal keeps first 512 B; shell middles never stored | view append-only, one batch rewrite per ~64 KB growth; ~2 Haiku calls per message; 5 m TTL | turn waits for summaries | `zoom(id,n)`: exact message by id (best of the four) |

None of the four has a retention eval for compacted content. The only numeric evidence in the group is a cache-layout simulation (uniichat), a prefix-equality unit test and one incident (deepseek), and OpenAI-tier-cache anecdotes (jcode).

## 4.2 Ranking of ideas for our design (priority order)
1. **Lossless store + exact fetch by id** (uniichat zoom-to-message, deepseek's proposed `history_read`, unreal's file pointers): the only mechanism that serves priority (1) without depending on summary quality.
2. **Spill-with-pointer at write time** (deepseek spill-policy, unreal head+tail+path): append-only, no cache cost, recoverable. Beats jcode's refuse-and-narrow (output lost) and uniichat's clip (middle lost).
3. **Observability of prefix changes** (jcode KV-miss classifier with reasons; deepseek "request series" events): needed for the eval plan and to catch accidental busts like the 722k-token miss.
4. **Hysteresis / batching of every prefix-rewriting edit** (jcode image decay 12->6; deepseek image quanta of 20; uniichat batch merges 128->64 KB): the shared lesson; flush all such edits at compaction boundaries (jcode clears its tool lock there).
5. **Background summarization with stale/abort guards** (jcode) over synchronous summarization (deepseek, unreal): the only one of the four that satisfies priority (3).
6. **Summarizer prompt**: take uniichat's value-ordered, exact-copy, "name a minor item in a word rather than drop it" rules and deepseek's structured sections (Primary Request and Intent, Errors and Fixes, Pending Jobs, Next Step, Critical Context; quote user wording verbatim). Do not take jcode's or unreal's generic prompts.

## 4.3 Mechanisms that work against each other if combined
| Combination | Conflict | Resolution |
|---|---|---|
| Summarize on the warm prefix (deepseek, pi-cached) + pruning/masking/image decay before summarizing (deepseek, jcode) | any earlier rewrite changes the replayed bytes, so the summary call loses the cache from the first changed byte (deepseek's pruner does exactly this: `compaction-basic/src/index.ts:347`) | order the operations: summarize the exact bytes last sent first, prune/mask afterwards in the same boundary |
| Head-anchored replace-all (deepseek, unreal, jcode) + stable cached prefix | every pass cold-starts everything after the system prompt, including the verbatim tail | anchor compaction at the boundary between a frozen older block and the live tail (deepseek's proposed frozen stubs; uniichat's append-only view); never rewrite frozen blocks |
| Frozen stubs (deepseek proposal) + age-weighted merge tree (uniichat/OptChat) | merging old lines rewrites previously cached prefix and compounds summary-of-summary; deepseek explicitly rejects LLM aging for this reason | choose one: frozen stubs with rare code-only rollup, or a tree with rare large batches; not both |
| Summary tree/zoom as the only history view (uniichat) + interactive steering | previous turn's results exist only as 70-word lines | keep a token-budgeted verbatim window of recent steps (unreal, jcode, deepseek all do) and tree/stubs only for the cold region |
| Turn gated on summaries (uniichat) + "no user-visible stalls" | cheap-model calls and outages sit on the critical path | serve unsummarized messages verbatim until their summary lands |
| Refuse-and-narrow (jcode) + lossless store | refused output is thrown away, forcing re-execution of slow or non-idempotent commands | spill-with-pointer; refuse only above an absolute ceiling and still store |
| Image decay that deletes (jcode) + "lossless store" | violates the hard constraint | store by hash; marker in view; decay in hysteresis batches |
| Auto top-level cache_control (unreal) / last-two-assistant breakpoints (jcode) / 4-line block marks (uniichat) | provider-specific (Anthropic: 4 breakpoints, 20-block lookback; OpenAI/DeepSeek: automatic prefix + key) | one provider-adapter layer owns breakpoints; the compaction design only guarantees an append-only prefix |
| Summarizer on the same model as the agent (jcode, unreal) vs cheap background model (uniichat) | cost vs judgment of value (user's remark 2) | cheap model for cold-region merges with the value-ordered prompt; the main model writes the checkpoint that carries current intent |

## 4.4 Early findings and the user's hypotheses (scope: my sources)
- Remark 1 (OptMem ~ a Slate-era implementation): uniichat is the author's own app of the OptChat spec and omp-optchat is a port of it (`src/repos/omp-optchat/README.md:3`; `docs/design/optchat-jev.md:17`). Whether OptMem = OptChat is for the E02/R1 reviewer; if so, Ori's "temporal cover" and uniichat's tree are one family.
- Remark 2 (hierarchy pruning drops important old text; models can now judge value): uniichat is the only live implementation in my scope. Its prompt asks for value-ordered retention and uses a cheap model; nothing tests whether the agent later finds the dropped detail. Safety net = zoom-by-id plus "name a minor item", which depends on the agent suspecting the detail exists. Unresolved; needs a planted-fact retrieval eval at depth.
- Remark 3 (sliding window / rolling compression least bottlenecking): jcode, unreal and deepseek are rolling-summary; none measures bottlenecks. Only jcode's async variant has no user-visible stall; deepseek's and unreal's block and are expensive. Supports the remark only for the async form.

---

# 5. Follow-ups (concrete, for cheap explorers)

1. `src/repos/unreal-agent/harness/llm/messagesapi/` plus `harness/contextbuilder/compaction.go`: is the Anthropic Messages request built for the summarizer (history with tool_use/tool_result, `Tools` empty, `request.go:81-86`) accepted by the API? Look for tests/fixtures exercising a compaction request on the Anthropic wire and any code adding placeholder tools. Decides whether unreal's compaction works on its default provider.
2. `src/repos/deepseek-harness/packages/compaction/compaction-basic/tests/*.spec.ts` and `compaction-loop-repro.spec.ts`: is there a test where the pruner changes a result inside the shadowed region and the summary request prefix is compared with the last routed request (not `deriveMessages()`)? Tells whether the warm-prefix claim is tested under the shipped pruner configuration.
3. `src/repos/deepseek-harness/packages/core/agent-loop/src/agent.ts`: after a failed `agent/pre-step` compaction (`compaction-basic/src/index.ts:157-175`), is there any per-session failure memory or throttle, or is it retried on every step?
4. `src/repos/jcode/crates/jcode-app-core/src/tool/session_search*.rs`: does `session_search` return fuller tool inputs/outputs than `conversation_search`? If yes, jcode's recovery-fidelity verdict changes.
5. `src/repos/jcode/crates/jcode-base/src/compaction_tests.rs`: is there a test of `build_compaction_prompt` truncation direction and marker? Confirms whether the bug is unguarded.
6. `src/repos/uniichat/Agent.ts` and `Server.ts:645-675`: how are tool inputs (kind `tool`) and results (`echo`) turned into logged messages, and what text is logged for a large `edit`/`write`? Decides how much of a coding turn survives into zoom-able leaves.
7. `src/repos/omp-optchat/scripts/evidence-recall.ts` and CHANGELOG (116/180 vs 61/180): the E02 reviewer should say whether these are the only retention evals of the OptChat design in ROOT; reuse the task format for our planted-fact test.
8. `src/repos/deepseek-harness/.agents/notes/implemented/architecture/2026-07-20-routed-model-context-and-compaction-policy.md` and archived `2026-07-30-queued-manual-compaction.md`, `2026-08-05-context-meter-blind-to-compaction.md`: any recorded latency or cache-loss measurements from production sessions (the only place real numbers might sit, like the 722k-token incident).
