# E13 explorer report: exo (exoharness/exo)

Source: `src/repos/exo` at commit `58fa2ff` ("Surface typed egress rejections to sandbox clients (#405)"). Every citation is relative to ROOT and starts with `src/repos/exo/`. Labels used below: **[code]** read in source, **[test]** backed by a test in the repo, **[doc]** README/docs/blog text only, **[demo]** scripted website text, **[inference]** my reasoning from code, not measured.

**Path key.** Later citations sometimes use a bare file name. Short names resolve as follows; two names are ambiguous and are always written with a directory below.

| Short name | Full path under `src/repos/exo/` |
|---|---|
| `turn-loop.ts`, `responses.ts`, `shared.ts`, `cost.ts` | `exoharness/typescript/model-runtime/` |
| `index.ts`, `tools.ts`, `client.ts`, `client-tools.ts`, `built-in-tools.ts`, `skill-tools.ts`, `tool-modules.ts`, `index.test.ts` | `exoharness/typescript/harness/` |
| `codex/harness.ts`, `codex/replay.ts`, `replay.test.ts` | `exoharness/typescript/codex/` |
| `claude-code-harness.ts`, `pi-harness.ts`, `cursor-sdk-harness.ts`, `rlm-harness.ts` | `exoharness/examples/typescript/` |
| `memory-tools.ts`, `todo-tools.ts`, `web-tools.ts`, `introspection-tools.ts` | `examples/self-improving-agent/tools/` |
| `rlm.rs`, `message_history.rs`, `harness_js_repl.rs`, `harness_tool.rs`, `shell_tool.rs`, `scheduler_runtime.rs`, `scheduler_types.rs`, `executor_types.rs`, `harness_helpers.rs`, `model_events.rs`, `conversation_events.rs` | `crates/executor/src/` (`native/` for `rlm.rs`, `harness_js_repl.rs`, `harness_tool.rs`, `scheduler_*.rs`, `conversation_events.rs`) |
| `types.rs` (event model), `basic.rs` (storage) | `crates/exoharness/src/` |
| `basic.rs` (executor loop) | `crates/executor/src/basic.rs` |
| `harness.ts` (self-improving agent) | `examples/self-improving-agent/harness.ts` |
| `harness.ts` (Game Boy agent) | `exoharness/examples/gameboy-agent/agent/harness.ts` |

No prompt-injection-style text aimed at the reader was found in the files I opened. The imperative text in the repo is ordinary documentation or agent-facing tool descriptions.

---

## 1. What it is

- Exo is an open-source runtime that hosts agents behind an API with durable threads, sandboxes, vaults, and egress policy. Its README says some documented features are still being implemented (`src/repos/exo/README.md:18`). License MIT.
- Code is a Rust workspace (`crates/exoharness` about 64k lines, `crates/executor` about 41k, `crates/cli` about 25k) plus a TypeScript harness layer (`exoharness/typescript/`, which includes `harness/index.ts`, `harness/tools.ts`, and `model-runtime/turn-loop.ts`).
- The split is deliberate. The exoharness is the durable substrate (events, artifacts, sandboxes, vault). The executor or harness owns "prompt assembly, model calls, tool use, and memory or compaction policy" (`src/repos/exo/exoharness/docs/spec.md:7,14,24`). The README says Exo "has no opinions about how to manage context or run LLMs and delegates this to the harness" (`src/repos/exo/README.md:86-87`) **[doc, matches code: no core compaction exists]**.
- Harness kinds (`src/repos/exo/crates/executor/src/executor_types.rs:46-52`, `Basic` is the default):
  - `basic`: Rust `BasicExecutor`, `src/repos/exo/crates/executor/src/basic.rs`.
  - `rlm`: Rust `RlmExecutor`, `src/repos/exo/crates/executor/src/native/rlm.rs`.
  - `typescript` / `exo`: TypeScript module loop, `src/repos/exo/exoharness/typescript/model-runtime/turn-loop.ts` (`runResponsesHarnessTurn`). The `exo` harness is the self-improving example module, `src/repos/exo/examples/self-improving-agent/harness.ts`.
  - Presets `codex`, `claude-code`, `cursor`, `pi` load example modules that hand the loop to a vendor runtime (`src/repos/exo/crates/executor/src/managed_agents/config.rs:29-36`). Codex is pinned to 0.153.4 (`src/repos/exo/exoharness/containers/codex-sandbox/version`).
- Loop shape: materialize prompt from the event log, call the model, append events, run tools, repeat until no tool calls or the round budget ends it (`turn-loop.ts:102-210`).
- Two parallel implementations of the basic loop exist: Rust (`basic.rs`) and TypeScript (`turn-loop.ts`). They handle tool results differently, which matters for section 2.

---

## 2. Context pipeline (one long session)

Walkthrough of the TypeScript responses loop (used by `exo`, `basic-harness.ts`, and the self-improving agent). Differences for the Rust `basic` path and the other harnesses follow.

**Step 0. Admission and queueing.** A submitted input is queued durably and runs when the thread's queue head is claimed (`src/repos/exo/exoharness/docs/design/architecture.md:394-404`) **[doc]**. A turn can span many model rounds, and a thread can span many sessions (`src/repos/exo/website/docs-src/architecture/data-model.md:20-30`) **[doc]**.

**Step 1. Instructions are rebuilt every round.** `turn-loop.ts:150-155` calls `options.instructions(context)` (or `basicHarnessInstructions`) inside `for (let round…)` (`turn-loop.ts:113`). The self-improving hook (`src/repos/exo/examples/self-improving-agent/harness.ts:57-135`) returns: agent instructions, identity prompt, display name, a long static "Exo harness" developer block (scheduling, snapshots, guardian, tool creation, sandbox scoping, memory, todos, skills, web), a self-map pointer, an optional local profile file, then three dynamic blocks read from artifacts on every round: memory (`src/repos/exo/examples/self-improving-agent/harness.ts:122-124`), todos (`src/repos/exo/examples/self-improving-agent/harness.ts:126-128`), and skills catalog (`src/repos/exo/examples/self-improving-agent/harness.ts:130-132`).

**Step 2. The full event log is re-read every round.** `materializePromptMessages` returns `[...instructions, ...materializeConversationMessages(conversation)]` (`src/repos/exo/exoharness/typescript/harness/index.ts:754-762`). `materializeConversationMessages` calls `conversation.getEvents` with `direction: "asc"` and types `messages`, `tool_requested`, `tool_result`, `agent_runtime.frontend_tool_response`, with no limit and no turn filter (`index.ts:664-677`). The server side loads and parses every event batch file on each call (`src/repos/exo/crates/exoharness/src/basic.rs:2718-2760`), and the TypeScript client does not cache (`src/repos/exo/exoharness/typescript/harness/client.ts:909-920`). **[code]** Consequence: a full scan of the conversation per model round, on the TypeScript path. The Rust `basic` path instead keeps an in-process cursor cache per conversation and appends only new events (`src/repos/exo/crates/executor/src/basic.rs:80-126`). Neither path trims.

**Step 3. Events become messages.** `materializeEventsToMessages` (`index.ts:679-752`) turns each `tool_result` into a `role: "tool"` message whose `output` is the entire stored ToolResult object (`index.ts:738-746`, `index.ts:787-805`). Frontend-tool model inputs are appended as user messages after the round (`index.ts:704-752`; `src/repos/exo/exoharness/typescript/harness/client-tools.ts:31-49`). Dangling tool calls get a synthetic failure result, `"tool execution did not complete before the previous turn ended"` (`index.ts:692-703`). The Rust path does the same (`src/repos/exo/crates/executor/src/message_history.rs:130-150`).

**Step 4. Tool definitions are rebuilt and sent every round.** `turn-loop.ts:122-124` creates a new registry each round. It registers built-ins, library modules, installed agent tools (`src/repos/exo/exoharness/typescript/harness/tool-modules.ts:114-128` re-loads every installed tool module each round), and runtime tools (`turn-loop.ts:128-144`). All definitions are sent (`turn-loop.ts:145-160`). Nothing defers schemas. Skills are the exception, using three-stage disclosure (`src/repos/exo/exoharness/typescript/harness/skill-tools.ts:18-19`).

**Step 5. Provider request.** For Anthropic, `buildAnthropicBody` sets `model`, `max_tokens` (default 4096 when unset), `system`, `messages`, and `tools` only (`src/repos/exo/exoharness/typescript/model-runtime/responses.ts:416-419, 488-499`). There is no `cache_control` anywhere in the repo. For OpenAI Responses, requests go out with `store: false` (`responses.ts:673, 689`). Replay drops `reasoning` items and strips item ids because the ids would 404 with `store: false` and encrypted reasoning content is not preserved (`responses.ts:999-1010`).

**Step 6. Token counting.** None before the call. There is no tokenizer, estimator, or input budget. `src/repos/exo/crates/executor/src/native/harness_runtime.rs:295` sets `max_input_tokens: None`. The LiteLLM price table is fetched for cost only (`src/repos/exo/exoharness/typescript/model-runtime/cost.ts:95-100`; `src/repos/exo/crates/cost/src/loader.rs:11`), and its context-window field is not read. Usage is recorded after each call (`responses.ts:570-586` for Anthropic; `src/repos/exo/crates/executor/src/model_events.rs:43-66`) and stored on `messages` events (`src/repos/exo/crates/exoharness/src/types.rs:592-600`).

**Step 7. Response handling.** The response becomes events (`turn-loop.ts:181-184`). Tool calls run sequentially, and each result is appended (`turn-loop.ts:197-208`).

**Step 8. Tool-result normalization. This is the only size control on the TypeScript path** (`src/repos/exo/exoharness/typescript/harness/tools.ts:126-182`):
- The full JSON is always written to an artifact `tool-results/<tool>/<callId>/result.json` (`tools.ts:160-166`). For shell-like results, `stdout.txt` and `stderr.txt` artifacts are written too (`tools.ts:184-208`).
- `value` keeps the result only if its pretty-printed JSON is at most 8,000 characters (`tools.ts:14, 167-170`). Otherwise `value` is `null`.
- `preview` is the first 4,000 characters plus `"\n...[truncated]"` (`tools.ts:15, 248-252`). It is computed unconditionally (`tools.ts:179`), so small results carry the same content twice, once in `value` and once in `preview`. The test helper encodes this (`src/repos/exo/exoharness/typescript/harness/index.test.ts:1316-1355`, `preview: serialized` alongside `value`) **[test]**.
- The model receives the wrapper object `{ok, toolName, toolCallId, source, resultArtifact, artifacts, truncated, preview, value}` as the tool message content (`tools.ts:171-181`).
- There is no model-facing way to read the artifact. Built-in tools are `shell`, `inspect_tools`, `manage_tool`, and the agent-tool install and uninstall pair (`src/repos/exo/exoharness/typescript/harness/built-in-tools.ts:86-160, 397-455`). Host tools expose no artifact read (`src/repos/exo/crates/executor/src/native/harness_tool.rs:72-180`). Artifacts are readable only by harness code and the HTTP API (`client.ts:740-763`; `src/repos/exo/crates/executor/src/managed_agents/http.rs:211,244`). The architecture doc admits this: "callers should follow artifact references for full output" (`src/repos/exo/exoharness/docs/design/architecture.md:756-758`) **[doc]**.

**Step 9. Loop continuation and termination.** Continue while tool calls exist, stop when none exist (`turn-loop.ts:186-195`). The `maxToolRoundTrips` check (`turn-loop.ts:113-120`) returns silently. No summarization, pruning, or windowing happens at any step.

**Step 10. Compaction triggers.** There are none. I searched the whole repo for `compact|summar|truncat|sliding|window|token budget|context_length|too many tokens|prompt is too long|context_window_exceeded|cache_control|context_management`. Hits were the Codex replay compaction (`src/repos/exo/exoharness/typescript/codex/replay.ts`), CLI display width (`src/repos/exo/crates/cli/src/render.rs:18-20`, display only), and docs. There is no manual compaction command in the CLI. There is no overflow detection or retry: a provider error ends the turn. The Claude path throws on an error result (`src/repos/exo/exoharness/examples/typescript/claude-code-harness.ts:144`) and aborts after two API retries (`claude-code-harness.ts:59, 478-489`).

**Step 11. Next turn or session.** Back to step 2. No summary is persisted by the harness.

**Rust `basic` differences.** Tool results are stored and replayed verbatim with no normalization (`message_history.rs:107-114`). Shell reads stdout and stderr to EOF (`src/repos/exo/crates/executor/src/shell_tool.rs:9-31`). The round budget returns `Ok(())` silently (`src/repos/exo/crates/executor/src/basic.rs:168-172`). The only per-stream cap in the chain is the Firecracker guest's 4 MiB capture (`src/repos/exo/crates/firecracker-guest/src/linux.rs:33-35, 785-806`), and over-limit output becomes a command error (`linux.rs:625-631`).

**Codex (`harness: codex`).**
- Warm path: the native Codex thread persists in the sandbox (`thread/start` with `ephemeral: false` and `persistFullHistory: true`, `src/repos/exo/exoharness/typescript/codex/harness.ts:875-921`). When the thread is reused, `priorItems = []` and only the new user input is sent (`codex/harness.ts:571-583`). Reuse is decided at `codex/harness.ts:463-512`.
- Cold path: prior Exo history is replayed with `thread/inject_items` in chunks of at most 256,000 JSON characters (`src/repos/exo/exoharness/typescript/codex/replay.ts:54-57, 89-101`). Between chunks, Exo calls `thread/compact/start` and waits for `turn/completed`, with a 600 s timeout (`replay.ts:104-143`). Tool call and result pairs are never split (`replay.ts:58-70`). System and developer messages are excluded from replay (`replay.ts:20-24`) and passed as `developerInstructions` (`codex/harness.ts:881-883`).
- Native auto-compaction during a live turn is neither configured nor handled. Unknown Codex item types become `codex_item_completed` custom events and are not projected into the prompt (`codex/harness.ts:1322-1335`).

**Claude Code (`harness: claude-code`).** `persistSession: false` (`src/repos/exo/exoharness/examples/typescript/claude-code-harness.ts:273`), with no resume option anywhere in the file. Each turn is a fresh SDK query whose prompt is the full conversational transcript (`claude-code-harness.ts:515-535`; `claudePrompt` calls `messagesToTranscript`, `claude-code-harness.ts:531-535`). The system prompt is the agent instructions (`claude-code-harness.ts:538-544`). Raw SDK messages are stored once as a `claude_sdk_messages` custom event and never read back (`claude-code-harness.ts:589-601`). Any compaction happens inside the Claude Code CLI and is not configured here. I could not verify it from this repo.

**Pi (`harness: pi`).** `--no-session` (`src/repos/exo/exoharness/examples/typescript/pi-harness.ts:131-137`). The full transcript goes in one `prompt` RPC message every turn (`pi-harness.ts:114-120`). The Pi extension has no compaction hook (`pi-harness.ts:28-60`). Pi has no `resumeTurn` (`src/repos/exo/website/docs-src/agent-definition.md:531-532`) **[doc]**.

**Cursor.** Transcript plus current input in one user prompt, with prior messages excluding the current turn (`src/repos/exo/exoharness/examples/typescript/cursor-sdk-harness.ts:459-473, 482-488`).

**RLM (`harness: rlm`).** The root model sees metadata and a 400-character preview. The full transcript is a JavaScript variable (section 3, rows 21-24).

**Scheduler wakeups.** A completed scheduled run enters the conversation as a new user turn carrying a 4,000-byte stdout and stderr preview plus an artifact pointer (`src/repos/exo/crates/executor/src/native/scheduler_runtime.rs:551-600`). This is notification, not compaction.

**Growth, derived not measured [inference].** In the TypeScript loop, each tool call adds one assistant message plus a tool message. An inline result contributes up to about 8,000 characters of `value` plus a 4,000-character `preview`, so a small result is duplicated. A large result contributes about 4,000 characters of preview plus artifact metadata. Nothing caps the total. Input tokens across a T-round turn grow roughly O(T²) without provider prefix caching, and the only ceiling is the provider's limit, which is not checked.

---

## 3. Mechanism inventory

Columns: # · mechanism · what it does · trigger · verbatim / summarized / dropped · where dropped material goes · prompt-cache effect · citation.

| # | Mechanism | What it does | Trigger | Verbatim / summarized / dropped | Where dropped goes | Prompt-cache effect | Citation |
|---|---|---|---|---|---|---|---|
| 1 | Full-history replay, TS responses loop | Rebuilds full prompt from event log each round | Every model round | All messages and tool results since thread start / none / none | n/a | Appended growth is cache-friendly; head churn (row 8) breaks it | `src/repos/exo/exoharness/typescript/harness/index.ts:664-677, 754-762`; `src/repos/exo/exoharness/typescript/model-runtime/turn-loop.ts:150-162` |
| 2 | Full-history replay, Rust basic | Same, with in-process cursor cache per conversation | Every round | Verbatim / none / none | n/a | Same | `src/repos/exo/crates/executor/src/basic.rs:80-126`; `src/repos/exo/crates/executor/src/harness_helpers.rs:104-127` |
| 3 | Tool-result inline/preview split (TS) | Inline if pretty JSON at most 8,000 chars, else 4,000-char preview plus artifact refs | Every TS tool result | Inline or preview / middle and tail of large output summarized away | Full text in artifact `tool-results/...` (host side, no model read tool) | Stable once written | `src/repos/exo/exoharness/typescript/harness/tools.ts:14-15, 156-182, 248-252`; test `src/repos/exo/exoharness/typescript/harness/index.test.ts:178-240` **[test]** |
| 4 | Duplicate preview on small results | `value` and `preview` both carry the content | Every TS tool result under 8,000 chars | Content present twice | n/a | Roughly doubles content per small result [derived] | `tools.ts:169-181`; `index.test.ts:1316-1355` **[test]** |
| 5 | No tool-result bound (Rust basic) | Full stdout and stderr replayed verbatim | Every tool call | Verbatim / none / none | Event log only | Prompt grows with output size | `src/repos/exo/crates/executor/src/shell_tool.rs:9-31`; `message_history.rs:107-114` |
| 6 | Firecracker guest output cap | 4 MiB per stream; over-limit is a command error | Firecracker sandbox only | Capped and errored | Dropped beyond 4 MiB | n/a | `src/repos/exo/crates/firecracker-guest/src/linux.rs:33-35, 625-631, 785-806` |
| 7 | Synthetic results for dangling tool calls | Inserts `{ok:false, error:"...did not complete..."}` | Materialization after a crash or interruption | Adds a result that never existed | n/a | Keeps the prefix valid | `index.ts:692-703, 749`; `message_history.rs:130-150` |
| 8 | Per-round dynamic instructions (memory, todos, skills, local profile) | Rebuilt each round from artifacts, placed at head of prompt | Every round | Current state only, not stored in history | Not in history; state lives in artifacts | Any change early in the prompt invalidates the reusable prefix for everything after it. Memory and todos change mid-turn through tool calls | `src/repos/exo/examples/self-improving-agent/harness.ts:122-133`; `turn-loop.ts:150-155`; `index.ts:754-762` |
| 9 | Gameboy screen injection | Latest screen as text plus image user message at head, not accumulated | Every round | Current screen / older screens dropped | Not stored | Image at head changes every round, so no prefix reuse past it | `src/repos/exo/exoharness/examples/gameboy-agent/agent/harness.ts:82-95`; tutorial `src/repos/exo/website/docs-src/tutorials/game-emulator-integration.md:278` **[doc]** |
| 10 | Durable memory (`remember` / `forget`) | Agent-scoped list of facts, 200 entries, 600 chars each; oldest evicted on overflow | Write by tool; read every round | Entries verbatim / none / evicted entries deleted | Artifact `memory/exo-memory.json` (prior versions remain as artifact versions, no read path) | Head placement (row 8) | `src/repos/exo/examples/self-improving-agent/tools/memory-tools.ts:19-22, 71-76, 118-133, 190-218` |
| 11 | Todo list (full rewrite) | Conversation-scoped list, 50 items at 300 chars; shown only while open items exist | Rewritten by tool; read every round | Full list verbatim / previous list overwritten | Artifact `todos/exo-todos.json` | Head churn on each update | `src/repos/exo/examples/self-improving-agent/tools/todo-tools.ts:18-21, 110-135, 161-186` |
| 12 | Skills progressive disclosure | Catalog (name and description) every round; body via `use_skill`; files via `read_skill_file` | Catalog every round; body on demand | Catalog verbatim; body up to 100,000 chars returned as a tool result, then subject to row 3 | Artifacts `skills/index.json`, `skills/<name>.json` | Catalog at head | `src/repos/exo/exoharness/typescript/harness/skill-tools.ts:18-22, 27-32, 66-68, 383-398, 507-535` |
| 13 | Installed agent tools | Every installed tool module reloaded and its schema sent each round | Every round | All schemas sent / none | Lockfile and artifacts | Schema bloat grows with installed tools | `turn-loop.ts:122-124`; `tool-modules.ts:114-128` |
| 14 | Frontend-tool model input | Client-supplied text or images injected as user content after the tool round | Client tool response | Injected verbatim | Event log | n/a | `src/repos/exo/exoharness/typescript/harness/client-tools.ts:31-49`; `index.ts:704-752` |
| 15 | Codex warm thread reuse | Native thread keeps history; only new input is sent | Same sandbox process and resumable thread | Native history retained / native behavior, not inspected | Native rollout in sandbox; Exo events canonical | Native cache, unknown | `src/repos/exo/exoharness/typescript/codex/harness.ts:463-512, 571-583, 917-919` |
| 16 | Codex cold replay with native compaction | Replays history in chunks of at most 256,000 chars, calling native compaction between chunks | New process or failed resume | Chunks verbatim; compaction summary is native | Native thread state; Exo events remain canonical | Fresh prefix after each compaction | `src/repos/exo/exoharness/typescript/codex/replay.ts:54-143`; `src/repos/exo/exoharness/docs/managed-agents.md:309-312` **[doc]** |
| 17 | Codex replay timeout and failure | 600 s per compaction; error or non-completed turn aborts replay | Each chunk boundary | n/a | n/a | n/a | `replay.ts:104-143` |
| 18 | Claude Code transcript replay | Whole transcript as one prompt, new process each turn | Every turn | Verbatim / none / none | Raw SDK messages stored once, never reloaded | Opaque to this repo | `claude-code-harness.ts:265-273, 515-535, 589-601` |
| 19 | Pi transcript replay | Whole transcript as one RPC prompt, `--no-session` | Every turn | Verbatim / none / none | n/a | Opaque | `pi-harness.ts:114-137` |
| 20 | Cursor transcript replay | Whole transcript plus current input in one user prompt | Every turn | Verbatim / none / none | n/a | Opaque | `cursor-sdk-harness.ts:459-473, 482-488` |
| 21 | RLM transcript-as-variable | Full transcript in REPL `context`; `getMessages()` snapshot at turn start | Turn start | Root prompt holds metadata and 400-char preview; full text in variable / none | In REPL memory, turn-scoped | Prompt stays small; REPL re-embeds the whole transcript JSON on every `repl_execute` | `src/repos/exo/crates/executor/src/native/rlm.rs:54-60, 613-685`; `harness_js_repl.rs:27-31, 89` |
| 22 | RLM REPL output clamp | stdout cut to 12,000 chars with no flag | Every `repl_execute` | Prefix only / cut tail, unflagged | Discarded | n/a | `rlm.rs:30-31, 560-571, 495-501, 752-757` |
| 23 | RLM subquery (sub-LLM) | Single completion: agent instructions plus one prompt; no tools, no history. Result clamped to 12,000 chars with `truncated` flag | `subquery` / `subquery_variable` | Fresh context / result clamped | Optional JS variable (turn-scoped) | Fresh prefix each call | `rlm.rs:319-331, 336-386`; `rlm.rs:350-353` |
| 24 | RLM growing history | Assistant and tool messages appended every round; never trimmed | Every round | Verbatim / none | n/a | Append-only | `rlm.rs:72-130, 288-289` |
| 25 | Round budget | `maxToolRoundTrips` ends the loop. Basic and TS responses return silently; RLM bails; `assertRoundBudget` throws | Each round | n/a | n/a | n/a | `turn-loop.ts:113-120`; `crates/executor/src/basic.rs:168-172`; `rlm.rs:84-89`; `index.ts:482-497` |
| 26 | Output token cap | `max_output_tokens` passed through; Anthropic default 4096. Not honored by Codex, Claude, or Pi | Every request | n/a | n/a | n/a | `responses.ts:416-419, 495`; `harness_runtime.rs:296`; `agent-definition.md:528` **[doc]** |
| 27 | Reasoning drop on replay | `reasoning` items removed from replayed history; item ids stripped | Every request (`store: false`) | Dropped | Not stored in replay | n/a | `responses.ts:999-1010` |
| 28 | Prompt caching | No `cache_control` on Anthropic. OpenAI `store: false` with no cache key. Only cache-read tokens recorded | n/a | n/a | n/a | None designed | `responses.ts:488-499, 570-586, 673`; grep for `cache_control` returns only two `None` values in Rust |
| 29 | Usage and cost accounting | Usage recorded per call; cost from LiteLLM table | After each call | n/a | Usage on `messages` events | n/a | `types.rs:592-600`; `cost.ts:95-100`; `model_events.rs:43-66` |
| 30 | Agent-readable event history | `list_conversation_events`: lifecycle kinds by default, 50 events default, 200 max, cursor | Agent asks | Returned as JSON | Event log | n/a | `src/repos/exo/crates/executor/src/native/conversation_events.rs:24-25, 184-216`; `harness_tool.rs:148-149`; example only: `examples/self-improving-agent/tools/introspection-tools.ts:9-40` |
| 31 | Scheduler wakeup previews | 4,000-byte stdout and stderr preview plus artifact pointer; full output capped at 200,000 bytes by default, 2,000,000 max | Each completed scheduled run | Preview / rest dropped | Artifact | n/a | `scheduler_runtime.rs:551-600, 593-597`; `scheduler_types.rs:8-9` |
| 32 | Web fetch truncation | `maxChars` default 20,000 (range 1,000 to 100,000); body capped at 5 MB; `truncated` flag returned | Each fetch | Head of page / tail cut | None | n/a | `src/repos/exo/examples/self-improving-agent/tools/web-tools.ts:37-40, 708-716, 777-787`; then row 3 applies |
| 33 | Thread fork at event | Copies history up to an event id; sandbox not restored | User or API | Prefix copied / later events not in fork | New thread | n/a | `src/repos/exo/website/docs-src/architecture/data-model.md:58-67` **[doc]**; `src/repos/exo/crates/exoharness/src/basic.rs:2037-2039` |
| 34 | Durable turn queue, suspend, resume | Head persisted per thread; recovery replays from events | Restart or suspend | n/a | `turn_queue.json` per thread | n/a | `architecture.md:394-440` **[doc]** |
| 35 | Sandbox snapshot and rewind | Restores filesystem only, not conversation | Agent tool call | n/a | Snapshot registry artifact | n/a | `src/repos/exo/examples/self-improving-agent/docs/SELF-CONTROL.md:121` **[doc]**; `harness_tool.rs:165-185` |
| 36 | Adapter rule: no unrelated history | Adapters must not pull channel history into context | Design rule | n/a | n/a | n/a | `src/repos/exo/docs/managed-adapters.md:299` **[doc]** |
| 37 | Summary by prompt (tutorial) | Model ends turn with one-line summary; summary appended as assistant message | Prompt instruction | Raw history still sent (no compaction) | n/a | n/a | `game-emulator-integration.md:334-339` **[doc]** |
| 38 | Compaction event and `compaction_ref` | Designed as namespaced custom event and a checkpoint field | Design only | n/a | n/a | n/a | `src/repos/exo/exoharness/docs/spec.md:47`; `exoharness/docs/design/local-sandbox.md:3` ("Status: proposed"), `:386, 464, 654`. No implementation found by grep **[doc]** |
| 39 | Stream chunks | `LinguaStreamChunk` broadcast to live subscribers, not persisted on the managed path | Live streaming | Transient | Dropped | n/a | `src/repos/exo/crates/executor/src/managed_agents/service.rs:765-790` |

---

## 4. Prompts (verbatim)

**No compaction, summarization, or handoff prompt exists in the repo.** The only summarization instruction is a tutorial line, quoted in 4.10. The prompts below are the ones that shape context.

### 4.1 RLM system prompt (verbatim, Rust escapes removed)

Source: `src/repos/exo/crates/executor/src/native/rlm.rs:614-635` (the TypeScript copy at `src/repos/exo/exoharness/examples/typescript/rlm-harness.ts:511-537` is near-identical).

> You are tasked with answering a query with associated context. You can access, transform, and analyze this context interactively in a persistent JavaScript REPL environment that can recursively query sub-LLMs, which you are strongly encouraged to use as much as possible. You will be queried iteratively until you provide a final answer.
>
> The REPL is secure and intentionally limited:
> - no filesystem access
> - no network access
> - only JSON-compatible values persist across calls
> - persistent values should be stored on `globalThis`
>
> The REPL is initialized with:
> 1. A `context` variable that contains the full prompt as a string. This variable contains extremely important information. You should inspect it explicitly before answering.
> 2. A `getMessages(role = null)` JavaScript helper function backed by a turn-start snapshot of exoharness conversation history. It returns an array of `{ index, role, content }` objects, optionally filtered by role.
> 3. A `repl_execute` tool that runs JavaScript in the persistent REPL namespace.
> 4. `subquery` and `subquery_variable` tools that let you recursively query the underlying LLM over prompt strings or stored JavaScript variables.
> 5. A `print(...)` function in the REPL that lets you inspect short outputs between iterations.
>
> Use the tools this way:
> - `getMessages(...)` is the easiest way to retrieve prior messages without regexing the transcript manually, and you can compose its array results with normal JavaScript filtering, slicing, mapping, and searching however you like.
> - `repl_execute` runs JavaScript in the persistent REPL with `context` already loaded.
> - `subquery` asks a direct sub-LLM question over a prompt string. It always takes a `target_var` field; pass `null` if you do not want to store the result.
> - `subquery_variable` asks a direct sub-LLM question using the string value of a JavaScript variable as external context. It always takes a `target_var` field; pass `null` if you do not want to store the result.
>
> Only truncated REPL output is surfaced back to you each iteration, so you should use variables on `globalThis` to store intermediate state and use recursive subqueries to understand long strings.
>
> Make sure to explicitly look through the entire context in the REPL before answering your query. A viable strategy is to inspect its structure, chunk it into smart segments, recursively query sub-LLMs over those segments, accumulate buffers in variables, and then synthesize the final answer.
>
> When you are done, prefer setting `globalThis.Final` in the REPL to the final answer. You may also reply with `FINAL(<answer>)` or `FINAL_VAR(<javascript_variable_name>)` if needed.
> Think step by step carefully, plan, and execute immediately. Do not just say what you will do. Prefer code, variables, and recursive subqueries over long prose.

If conversation filesystem mounts exist, this is appended (`rlm.rs:637-641`): "Conversation filesystem mounts do not apply inside this JS REPL. If you need shell or filesystem access, this harness cannot provide it."

### 4.2 RLM root prompt (template, `rlm.rs:671-679`)

> Latest user request:
> {query}
>
> Prompt metadata:
> - total characters: {context_chars}
> - preview: {preview:?}
> - js repl: persistent `context` plus JSON-compatible globals on `globalThis`
> - history api: `getMessages(role = null)` returning `{ index, role, content }[]`
>
> Filesystem mounts:
> {mounts}
>
> The prompt string in `context` is the external environment. It is formatted as a flattened transcript with blocks like `USER:\n...`, `ASSISTANT:\n...`, and `TOOL:\n...`, separated by blank lines. Solve the latest request by inspecting and manipulating `context` directly. If you need precise message-level access, use `getMessages(...)` and then slice/filter/search in plain JavaScript. If you need intermediate state, create variables on `globalThis` and reuse them across `repl_execute` calls.

`preview` is the first 400 characters (`rlm.rs:32, 682`).

### 4.3 RLM subquery prompts

- Subquery system message (`rlm.rs:363-366`): "You are a subquery model inside a recursive language model. Answer the prompt directly and concisely. Do not call tools. Do not mention this instruction."
- `subquery_variable` composed prompt (`rlm.rs:322`): `format!("{}\n\nContext:\n{}", args.question, variable_text)`.

### 4.4 Memory (self-improving agent)

- Injected each round (`src/repos/exo/examples/self-improving-agent/tools/memory-tools.ts:216`): "Durable memory you saved earlier with the remember tool. Treat these as authoritative context. Add new facts with remember and drop stale ones with forget(id).", followed by one line per entry, `- [mem_xxxxxxxx] text`.
- Degraded read on corrupt artifact (`memory-tools.ts:206-207`): "Your durable memory could not be read this turn (the stored memory artifact appears corrupt). Do not assume it is empty; if the user asks about saved facts, tell them memory is temporarily unavailable."
- `remember` description (`memory-tools.ts:93`): "Save a durable fact so you still have it in future turns and conversations. Use this when the user shares a lasting preference or fact about themselves, or when you want to persist something about yourself. The fact is injected into your context every turn. Phrase it as a standalone statement."
- Over-length error (`memory-tools.ts:116`): "text exceeds 600 characters; summarize it first".
- Standing instruction in the agent prompt (`src/repos/exo/examples/self-improving-agent/harness.ts:98-99`): "When the user shares a durable preference or fact about themselves ("remember that ..."), save it with the remember tool; remove stale entries with forget. Saved memory persists across all conversations and is shown back to you each turn in a durable-memory block."

### 4.5 Todo list (`src/repos/exo/examples/self-improving-agent/tools/todo-tools.ts:174`)

> Your current task list for this conversation (from todowrite). Keep it updated as you work: rewrite the full list, keep one item in_progress, and mark items completed only once verified.

Followed by `- [status] content` lines. Over-limit error (`todo-tools.ts:124`): "list exceeds 50 items; consolidate steps".

### 4.6 Skills catalog (`src/repos/exo/exoharness/typescript/harness/skill-tools.ts:533`)

> Installed skills. Before performing a task that matches a skill's description, call use_skill(name) and follow the returned instructions; read bundled files with read_skill_file as needed. Manage skills with install_skill and uninstall_skill.

Followed by `- name: description` lines. Degraded read (`skill-tools.ts:517-518`): "Your installed skills could not be read this turn (the skills index artifact appears corrupt). Do not assume none are installed; if a task seems to match a skill, tell the user skills are temporarily unavailable."

### 4.7 Cursor prompt framing (`src/repos/exo/exoharness/examples/typescript/cursor-sdk-harness.ts:462-470`)

> You are Cursor running inside exo's exoharness sandbox.
> Exoharness is the source of truth for durable conversation history. Treat the transcript below as the canonical prior state.
> You may inspect and modify files exposed through the sandbox filesystem. The sandbox mount and network policy are controlled by exo.

Then `Conversation so far:` followed by the transcript, then `Current user input:`.

### 4.8 Transcript serialization (code, not prompt; `index.ts:774-778`, `index.ts:870-886`)

`messagesToTranscript` emits `ROLE:\n<content>` blocks joined by blank lines. Tool results render as `<tool_name> => <output>` and tool calls as `[tool_call <name>] <arguments>`. Text parts within a message are joined with an empty string, not a separator. This transcript is what Claude Code, Pi, Cursor, and the RLM variable receive.

### 4.9 Scheduler wakeup (`src/repos/exo/crates/executor/src/native/scheduler_runtime.rs:557-562`)

> Scheduled task `{name}` completed.
>
> Run id: `{run_id}`
> Exit code: {exit_code}
> Result artifact: `{artifact_id}` version {version} at `{path}`
> Output truncated: {truncated}
>
> Report instructions:
> {report_prompt}
>
> stdout preview:
> {stdout preview, 4,000 bytes}
>
> stderr preview:
> {stderr preview, 4,000 bytes}

### 4.10 The only summarization instruction in the repo

Tutorial, `src/repos/exo/website/docs-src/tutorials/game-emulator-integration.md:339`: `"Continue playing. Make real progress; end with a one-line summary."` **[doc]** The summary is appended as an ordinary assistant message. The raw turn history is still sent on later turns (row 37).

### 4.11 Gameboy per-round user message (`src/repos/exo/exoharness/examples/gameboy-agent/agent/harness.ts:88-93`)

> Current Game Boy screen (refreshed for this model round): {RAM-decoded state}

Plus the screenshot as an image part. This message is placed at head, before all history (`turn-loop.ts:150-155`).

### 4.12 Codex and Claude system content

Codex receives agent instructions as `developerInstructions` only (`codex/harness.ts:881-883`). Claude receives agent instructions as `systemPrompt` (`claude-code-harness.ts:538-544`). Neither receives a compaction or summary prompt from Exo.

---

## 5. Data structures and persistence

- **Event** (`src/repos/exo/crates/exoharness/src/types.rs:548-556`): `{id: UUIDv7, thread_id, session_id, turn_id, created_at, data}`. `EventData` variants (`types.rs:568-630`) include `Messages{messages, response_id, usage}`, `ToolRequested{tool_call_id, response_id, request}`, `ToolResult{tool_call_id, result}`, `LinguaStreamChunk`, `Custom{event_type, payload}`, `ArtifactWritten`, `SandboxCreated`, and others. Message content is Lingua universal messages.
- **Storage (BasicExoHarness)**: a filesystem object store under the harness root. Event batches are `<thread>/events/<first>_<last>.batch.json` (`crates/exoharness/src/basic.rs:161, 2898-2902`). Records are `record.json` (`crates/exoharness/src/basic.rs:1334`). The turn queue is `turn_queue.json` per thread (`architecture.md:428-431`). Artifacts are versioned and written separately from metadata. Writes are serialized by one in-process async lock (`architecture.md:625-645`) **[doc, consistent with code]**. There is no SQL store for events. SQLite appears only in the proposed local-sandbox design (`local-sandbox.md:3`).
- **Artifacts used for context**: tool results `tool-results/<tool>/<call>/result.json|stdout.txt|stderr.txt` (`tools.ts:160-208`); memory `memory/exo-memory.json` (`memory-tools.ts:19`); todos `todos/exo-todos.json` (`todo-tools.ts:18`); skills `skills/index.json` and `skills/<name>.json` (`skill-tools.ts:20, 66-68`).
- **Codex**: native thread state lives inside the sandbox (`codex/harness.ts:917-919`). Exo stores only ids and warm-session records, not the native rollout.
- **Claude Code**: raw SDK messages are stored once per turn as `claude_sdk_messages` (`claude-code-harness.ts:589-601`) and never re-read.
- **RLM**: REPL state is in-process and turn-scoped (`rlm.rs:59-60`). The `rlm_*` custom events record the clamped results (`rlm.rs:249-258`), so the unclamped stdout is discarded after the call.
- **Recoverability.**
  - The original conversation is recoverable from the event log. No code path deletes events from the core loops. Fork copies history up to an event (`crates/exoharness/src/basic.rs:2037-2039`).
  - Full tool output on the TypeScript path is recoverable only through artifacts, which the model cannot read.
  - Full tool output on the Rust path is recoverable from the event log.
  - The model-facing prompt is not stored. It is re-derived each round, so any "view" that changes between rounds is not recoverable except by re-deriving it.
  - Evicted memory entries are removed from the current artifact, but earlier artifact versions remain (`memory-tools.ts:128-131` and the artifact versioning in `data-model.md:120-125`). **[inference]** no code path reads prior versions.
  - Codex's native compaction discards native context, but Exo's event log remains the canonical record and is replayable (`replay.ts`).

---

## 6. Claims and evidence

| # | Claim | Where | Evidence in source | Rating |
|---|---|---|---|---|
| 1 | Exo has no opinion on context management; the harness owns it | `README.md:86-87`; `spec.md:24` | Holds: no core loop compacts, summarizes, or windows | **Strong** (for the claim as stated) |
| 2 | Compaction is a namespaced custom event, not a substrate feature | `data-model.md:97-100`; `spec.md:47` | Design only. No compaction custom event anywhere (grep) | **None** (design statement) |
| 3 | Codex cold start "compacting between batches instead of truncating history" | `managed-agents.md:309-312` | `codex/replay.ts:89-143` and `replay.test.ts:10-42` verify ordering and failure handling | **Strong** for mechanism; **none** for summary quality |
| 4 | Codex local replay compaction is counted in usage; remote compaction usage is not exposed | `coding-agent-harnesses.md:47-50` | Replay does not read usage from `thread/compact/start`. Usage comes from `thread/tokenUsage/updated` (`codex/harness.ts:1162-1166`). Remote endpoint not inspected | **Weak** |
| 5 | Large tool results become a compact preview plus reference | `tools.md:113-116`; `architecture.md:583-585` | Verified (`tools.ts:156-182`; test `index.test.ts:178-240`). The reference is not model-readable, so the claim does not make the content recoverable for the model | **Strong** for mechanism; **weak** for usefulness |
| 6 | Memory caps mean always-injected memory "cannot grow the prompt without bound" | `memory-tools.ts:20` | Entry cap and per-entry cap enforced. Worst case 200 times 600 = 120,000 characters every round. Not token-budgeted. No eviction test found | **Weak** |
| 7 | Adapter state "survive[s] compaction" | `examples/self-improving-agent/docs/tools-and-adapters.md:20-21` | No compaction exists to survive | **None** |
| 8 | "turn setup 420ms -> 83ms; prompt tokens -68%" | `website/index.html:1280-1285, 1493, 1584` | Test `harness_cache_reuses_prompt_view` does not exist in the repo (grep). Scripted terminal animation | **None** [demo] |
| 9 | Eval results (terminal-bench, SWE-bench Lite, smoke tests) | `eval/harbor/README.md`; `datasets/*` | Harness and task recipes exist. No result files, leaderboard, scores, or token tables committed. SWE-bench Lite is generated on demand (`datasets/swebench-lite/README.md`) | **None** (no numbers) |
| 10 | Trials share agent memory and tools, so learning carries across tasks | `eval/harbor/README.md:9-12`; `eval.example.toml:8-9` | Verified by design (`memory-tools.ts`, installed tools). `n_concurrent = 1` for exo. Means exo trial scores mix context management with cross-task learning | **Strong** mechanism; no measurement |
| 11 | Stale screenshots never accumulate in history | `src/repos/exo/exoharness/examples/gameboy-agent/agent/harness.ts:5-10`; tutorial `game-emulator-integration.md:209, 278` | Verified: injected per round, not stored (`src/repos/exo/exoharness/examples/gameboy-agent/agent/harness.ts:82-95`) | **Strong** (mechanism) |
| 12 | "prior summaries are already in history" | `game-emulator-integration.md:334` | True literally. Raw history is still sent, so summaries do not reduce context | **Weak** (as a compaction claim) |
| 13 | RLM "recursively query sub-LLMs" | `rlm.rs:614-615` | Subqueries have no tools and no history (`rlm.rs:376`), so recursion is depth 1. No paper or eval cited in repo. grep for `arxiv` or "recursive language" finds nothing in code | **None** for benchmarks; depth overstated |
| 14 | "The REPL is secure ... no filesystem access, no network access" | `rlm.rs:616-620` | Rust uses Boa (`harness_js_repl.rs:1-6`). No test found for the absence of fs or network. TS example uses `node:vm` (`rlm-harness.ts:231`), which Node documents as not a security boundary **[inference from Node docs, not in repo]** | **None** (unverified) |
| 15 | Round budget bounds the turn | `tools.md`; `custom-coding-agent.md:23` | Bound enforced, but no test asserts the exhaustion outcome (grep). Behavior differs by path (row 25) | **Weak** |
| 16 | Hist cache improves turn setup | `crates/executor/src/basic.rs:29-51` | No test or benchmark for the cache found | **None** |
| 17 | Codex resume and recovery | `codex/harness.ts:463-512` | Recovery tests exist (`exoharness/examples/typescript/codex-harness.recovery.test.ts`, not read) | Not assessed |

---

## 7. Ideas worth stealing

1. **Result offload with bounded preview and metadata** (`tools.ts:156-182`). The pattern is right: full output to an artifact, a bounded preview, and a reference. The missing piece is a model-visible read tool. Add `read_artifact(path, offset, limit)`, and the offload becomes recoverable.
2. **Ephemeral per-round injection hooks** (`src/repos/exo/exoharness/examples/gameboy-agent/agent/harness.ts:82-95` and `src/repos/exo/examples/self-improving-agent/harness.ts:122-133`, `turn-loop.ts:150-155`). Live state (screen, memory, todo list) is rebuilt each round and never accumulates in history. Pair this with placing volatile content at the tail of the prompt, after the history, not at the head (see weakness 8).
3. **Replay with native compaction, chunked on tool-unit boundaries** (`codex/replay.ts:54-143`). Chunks close only when no tool call is pending, so pairs are never split. The next chunk waits for native compaction to finish. Failure stops the replay. This is a clean migration path for any native-runtime session.
4. **Small caps with actionable errors** (`memory-tools.ts:113-117` "summarize it first"; `todo-tools.ts:121-125` "consolidate steps"). The model is told how to shrink state rather than being silently truncated.
5. **Full-rewrite todo lists** (`todo-tools.ts:161-186`). A list that is replaced, not appended to, does not grow over a long session, and its shape is easy for the model to maintain.
6. **Context as a variable, not as prompt** (`rlm.rs:613-685`). The transcript lives in a REPL variable, and the model queries it with code. The root prompt carries only metadata and a short preview.
7. **Isolated subqueries** (`rlm.rs:357-386`). A sub-LLM gets instructions and one prompt, with no history and no tools. This is the cheapest form of context offload in the repo.
8. **Three-stage skill disclosure** (`skill-tools.ts:18-19, 507-535`). Catalog always, body on demand, bundled files on demand. Good shape for a large library of procedures.
9. **Event log as canonical, prompt as derived view** (`spec.md:73-75`; `data-model.md:102-105`). A compaction policy can change without migrating the log. Forks and rewinds give "try another strategy" for free (`spec.md:51`).
10. **Synthetic results for dangling calls** (`index.ts:692-703`; `message_history.rs:130-150`). Interrupted transcripts remain valid for the provider.
11. **Transient streaming** (`managed_agents/service.rs:765-790`). Stream chunks reach live subscribers and are not persisted, so the log stays lean.
12. **Adapter rule: do not fetch unrelated history** (`managed-adapters.md:299`). The context is built from the event that woke the agent, not from channel scrollback.

---

## 8. Weaknesses and risks

1. **No compaction, summarization, pruning, or windowing in any loop.** The TypeScript responses loop, Rust basic, RLM, Claude, Pi, and Cursor all grow monotonically (`turn-loop.ts:102-210`; `crates/executor/src/basic.rs:80-126`; `rlm.rs:72-130`). There is no overflow detection or retry, so the failure mode is a provider error at the limit (Step 10). **[code]**
2. **The TypeScript path re-reads the whole event log every round, with no cache** (`index.ts:664-677`; `crates/exoharness/src/basic.rs:2718-2760`; `client.ts:909-920`). Storage I/O per round is O(N), and total work over a long turn is O(N²). **[code]**
3. **Small tool results are duplicated** (`tools.ts:169-181`; `index.test.ts:1316-1355`). `value` and `preview` both carry the content, so for common small results the model receives roughly twice the content it needs. The token effect is derived from the wrapper, not measured. **[code, test]**
4. **Cliff at 8,000 characters** (`tools.ts:14, 170`). A 7,999-character result is inline plus preview. An 8,001-character result is cut to 4,000 characters. The same cut applies to `use_skill`, which returns the full `SKILL.md` body (`skill-tools.ts:383-398`), so skills longer than about 8 KB are effectively truncated for the model. No test covers this. **[code]**
5. **Truncated content is not recoverable by the model** (no artifact read tool, `built-in-tools.ts:86-160`, `harness_tool.rs:72-180`). The architecture doc acknowledges this (`architecture.md:756-758`). The model can only re-run commands with narrower ranges. **[code, doc]**
6. **Rust `basic` path has no output bound.** Shell reads to EOF (`shell_tool.rs:9-31`), and the full output enters the prompt on every subsequent round (`message_history.rs:107-114`). The only cap in the chain is Firecracker's 4 MiB guest capture (`linux.rs:33-35, 625-631`). I did not verify each other sandbox provider's behavior. **[code, partial]**
7. **Silent truncation in RLM stdout.** `clamp_preview` cuts without a marker and the result has no `truncated` field (`rlm.rs:566, 495-501, 752-757`). The TypeScript copy is the same (`rlm-harness.ts:245, 715-721`). The only hint is the system prompt sentence at `rlm.rs:632`. **[code]**
8. **Volatile content sits at the head of the prompt.** Memory, todos, skills, the local profile, and the Gameboy screenshot are all placed before history (`src/repos/exo/examples/self-improving-agent/harness.ts:122-133`; `gameboy `src/repos/exo/exoharness/examples/gameboy-agent/agent/harness.ts:82-95`; `turn-loop.ts:150-155`; `index.ts:754-762`). Any change early in the prompt invalidates the cached prefix for everything after it, for providers with automatic prefix caching. Memory can reach 120,000 characters at head every round (`memory-tools.ts:21-22`). **[code, inference on cache effect; not measured]**
9. **No Anthropic prompt caching.** There is no `cache_control` (`responses.ts:488-499`). Cache-creation tokens are not mapped from Anthropic usage (`responses.ts:570-586`), so cost estimates for cache writes are off. **[code]**
10. **Reasoning items are dropped on every replay** (`responses.ts:999-1010`). With `store: false`, reasoning continuity across tool rounds is lost. **[code; quality effect inference]**
11. **Round-budget exhaustion behaves inconsistently.** Basic and TS responses end the turn silently (`crates/executor/src/basic.rs:168-172`; `turn-loop.ts:113-120`). RLM bails (`rlm.rs:84-89`). `assertRoundBudget` throws (`index.ts:482-497`). No test asserts the exhaustion outcome. **[code]**
12. **Memory writes are not atomic.** `remember` and `forget` are read-modify-write without compare-and-swap. The code's own TODO acknowledges lost updates across concurrent conversations (`memory-tools.ts:71-76`). Eviction is FIFO and silent beyond the `dropped` count in the tool result (`memory-tools.ts:127-133`). **[code]**
13. **Prompt-injection persistence.** Agent-writable memory and skills are injected every round as "authoritative context" (`memory-tools.ts:216`). A poisoned web page summarized into `remember` becomes a standing instruction in every later turn. **[inference from code; high impact]**
14. **Tool definitions and installed tools cost every round.** All schemas are sent every round, and installed modules are re-imported each round (`turn-loop.ts:122-124`; `tool-modules.ts:114-128`). **[code]**
15. **RLM REPL overhead.** `JsReplState::execute` creates a new Boa context and embeds the full `context_json` and `history_messages_json` into the source on every call (`harness_js_repl.rs:27-31, 89`). I found no timeout in the Rust REPL, while the TypeScript copy has a 2-second timeout (`rlm-harness.ts:47`). The root history `Vec` grows without trimming (`rlm.rs:130, 288-289`). **[code]**
16. **Codex replay sizing is by characters, not tokens** (`replay.ts:54-57`). Cold start costs one native compaction per chunk and waits up to 600 seconds each (`replay.ts:94-101, 113-116`). The compaction call's own cost is not captured (`coding-agent-harnesses.md:47-50`). **[code, doc]**
17. **Output budget not enforced for presets.** Codex, Claude Code, and Pi ignore `max_output_tokens` (`agent-definition.md:528`, roadmap) **[doc]**.
18. **Claude Code path cannot resume.** `persistSession: false` and no resume option (`claude-code-harness.ts:273`). The raw SDK messages are stored for audit and never reused (`claude-code-harness.ts:589-601`). **[code]**
19. **Storage amplification.** Each TypeScript tool result writes `result.json` (which contains the full output) and also `stdout.txt` and `stderr.txt` (`tools.ts:160-208`). Full output is stored twice. **[code]**
20. **Multi-process safety.** Writes use an in-process lock, and subscribers are in-memory (`architecture.md:631-644`) **[doc]**.
21. **Doc drift.** Several docs refer to compaction as if it exists (`tools-and-adapters.md:20-21`; `README.md:67-69`). Roadmap items "Skills in agent definitions" and "Memory store" are unchecked (`agent-definition.md:533-534`), while the self-improving example already implements both. **[doc, code]**

---

## 9. Coverage

### Files opened (read in full or in the ranges noted)

Docs:
- `src/repos/exo/README.md` (full)
- `src/repos/exo/AGENTS.md` (full)
- `src/repos/exo/website/docs-src/architecture/harnesses.md` (full)
- `src/repos/exo/website/docs-src/architecture/data-model.md` (full)
- `src/repos/exo/website/docs-src/agent-definition.md` (225-262, 500-535)
- `src/repos/exo/website/docs-src/tutorials/write-your-own-agent.md` (147-186)
- `src/repos/exo/website/docs-src/tutorials/game-emulator-integration.md` (200-212, 270-282, 326-370)
- `src/repos/exo/website/index.html` (1105-1130, 1262-1300)
- `src/repos/exo/exoharness/docs/spec.md` (full)
- `src/repos/exo/exoharness/docs/coding-agent-harnesses.md` (full)
- `src/repos/exo/exoharness/docs/tools.md` (95-129)
- `src/repos/exo/exoharness/docs/design/architecture.md` (394-462, 554-602, 625-645, 750-762)
- `src/repos/exo/exoharness/docs/design/tool-support.md` (372-392)
- `src/repos/exo/exoharness/docs/design/skills.md` (50-83)
- `src/repos/exo/exoharness/docs/design/local-sandbox.md` (1-30, 375-392, 455-470, 648-660)
- `src/repos/exo/docs/managed-adapters.md` (295-302, 362-368)
- `src/repos/exo/examples/self-improving-agent/docs/prompts.md` (30-175, 257-300, 348-364)
- `src/repos/exo/examples/self-improving-agent/docs/SELF-CONTROL.md` (1-60, 69-127)
- `src/repos/exo/examples/self-improving-agent/docs/tools-and-adapters.md` (16-24, 222-229)
- `src/repos/exo/examples/self-improving-agent/docs/EXO-BASICS.md` (50-56)
- `src/repos/exo/eval/harbor/README.md` (full), `eval.example.toml` (full), `datasets/swebench-lite/README.md` (full), `src/exo_harbor/trajectory.py` (1-40)

Code, Rust:
- `crates/executor/src/basic.rs` (30-260)
- `crates/executor/src/message_history.rs` (full)
- `crates/executor/src/harness_helpers.rs` (95-190, 400-460)
- `crates/executor/src/native/rlm.rs` (full)
- `crates/executor/src/native/harness_js_repl.rs` (1-135)
- `crates/executor/src/native/conversation_events.rs` (1-260)
- `crates/executor/src/native/harness_tool.rs` (grep; 72-180)
- `crates/executor/src/shell_tool.rs` (full)
- `crates/executor/src/native/scheduler_runtime.rs` (520-600)
- `crates/executor/src/executor_types.rs` (35-75, 380-390)
- `crates/executor/src/managed_agents/config.rs` (29-36, 130-200)
- `crates/executor/src/native/managed_executor.rs` (60-110)
- `crates/executor/src/model_execution.rs` (1-40)
- `crates/executor/src/native/harness_basic_tests.rs` (760-800, partial)
- `crates/exoharness/src/basic.rs` (grep; 1815-1850, 2030-2040, 2700-2800, 2898-2906)
- `crates/exoharness/src/types.rs` (548-630, grep)
- `crates/exoharness/src/server.rs` (445-460)
- `crates/firecracker-guest/src/linux.rs` (25-40, 615-640, 785-812)
- `crates/cli/src/render.rs` (18-22, grep)
- `crates/cost/src/loader.rs` (grep)

Code, TypeScript:
- `exoharness/typescript/harness/index.ts` (1-120, 280-300, 470-500, 600-900)
- `exoharness/typescript/harness/tools.ts` (full)
- `exoharness/typescript/harness/built-in-tools.ts` (60-160)
- `exoharness/typescript/harness/client-tools.ts` (full)
- `exoharness/typescript/harness/client.ts` (909-935, grep)
- `exoharness/typescript/harness/skill-tools.ts` (1-80, 370-400, 500-540)
- `exoharness/typescript/harness/tool-modules.ts` (114-130)
- `exoharness/typescript/harness/index.test.ts` (73-102, 178-240, 244-260, 1316-1360)
- `exoharness/typescript/model-runtime/turn-loop.ts` (full)
- `exoharness/typescript/model-runtime/responses.ts` (400-520, 560-590, 655-700, 990-1010)
- `exoharness/typescript/model-runtime/shared.ts` (80-110, 215-240, 320-360)
- `exoharness/typescript/model-runtime/cost.ts` (1-35, 95-100)
- `exoharness/typescript/codex/replay.ts` (full)
- `exoharness/typescript/codex/replay.test.ts` (full)
- `exoharness/typescript/codex/harness.ts` (grep; 350-600; 855-975; 1305-1340; 1162-1166)
- `exoharness/typescript/codex/usage.ts` (grep)
- `exoharness/examples/typescript/codex-harness.ts`, `basic-harness.ts` (full)
- `exoharness/examples/typescript/claude-code-harness.ts` (1-260, 265-300, 440-560, 589-610)
- `exoharness/examples/typescript/pi-harness.ts` (28-60, 100-175)
- `exoharness/examples/typescript/cursor-sdk-harness.ts` (455-500)
- `exoharness/examples/typescript/rlm-harness.ts` (1-140, 217-260, 510-540, 700-720)
- `exoharness/examples/gameboy-agent/agent/harness.ts` (1-33, 80-114)
- `examples/self-improving-agent/harness.ts` (full)
- `examples/self-improving-agent/tools/memory-tools.ts` (full)
- `examples/self-improving-agent/tools/todo-tools.ts` (1-60, 110-195)
- `examples/self-improving-agent/tools/introspection-tools.ts` (full)
- `examples/self-improving-agent/tools/web-tools.ts` (30-40, 670-790)
- `examples/self-improving-agent/profiles/practical.ts` (full), `profiles/index.ts` (full)

### Searches run (ripgrep, repo-wide unless noted)

- `compact|summari[sz]|truncat|sliding|context window|token budget|max_tokens|prompt.cach|cache_control|memory|subagent|handoff|retriev`
- `compaction|compacts?\b|before_compact|compact\(`
- `cache_control|cacheControl|context_management|prompt_cache_key|previous_response_id|thread/compact|compact/start`
- `context_length|maximum context|too many tokens|prompt is too long|context_window_exceeded|max_input_tokens`
- `tiktoken|tokenizer|count_tokens|estimate.*token`
- `read_artifact|readArtifact|get_artifact|artifact_read` (exoharness/typescript, crates/executor/src)
- `list_conversation_events`
- `subagent|sub-agent|spawn_agent|delegat|fork (thread|conversation)`
- `arxiv|recursive language|benchmark|sota|accuracy|longmemeval|locomo|swe-bench|terminal-bench`
- `faster|cheaper|reduc|savings|bounded|unbounded` (docs)
- `harness_cache|prompt_view|420ms|68%`
- `limit|MAX_|_CHARS|truncat` in crates and TS
- `round budget|budget exceeded`, `max_tool_round_trips|maxToolRoundTrips`
- `resume|continue:` in the Claude Code harness; `resumeTurn` in example harnesses

### Relevant areas not read

- `src/repos/exo/exoharness/typescript/codex/app-server.ts` (559 lines), `codex/recovery.ts`, `codex/mcp-approval.ts`, `codex/fixtures/*`
- `src/repos/exo/exoharness/typescript/harness/runner.ts` (340), `sandbox-process.ts` (206), `tool-registry.ts` (702), `claude-runtime-tools.ts`
- `src/repos/exo/exoharness/typescript/cursor/*.ts`
- `src/repos/exo/exoharness/examples/typescript/codex-harness.recovery.test.ts` (360), `coding-agent-harness.ts`, `sysmon-harness.ts`
- `src/repos/exo/exoharness/docs/design/cost-tracking.md`, `remote-server.md`, `server-plan.md`, `http.md`
- `src/repos/exo/examples/self-improving-agent/SELF.md` and `docs/design/*.md`
- `src/repos/exo/website/docs-src/archive/*`
- `src/repos/exo/eval/harbor/src/exo_harbor/agent.py`, `exo.py`, `eval.py`
- `src/repos/exo/exoharness/examples/gameboy-agent/emulator/server.py`
- `src/repos/exo/crates/managed-agents/`, `crates/worker-runtime/`, `crates/executor/src/harness_executor.rs`, `native/harness_runtime.rs` (beyond grep)
- Sandbox providers beyond the Firecracker guest (docker, smolvm, local_process) for output limits

---

## 10. Follow-ups

1. Read `codex/app-server.ts` and `codex/recovery.ts` to confirm what native compaction notifications look like and whether live-turn auto-compaction is ever surfaced. Also read `codex-harness.recovery.test.ts`.
2. Read `harness/tool-registry.ts` and `claude-runtime-tools.ts` for any tool-result path that bypasses `normalizeToolResult`.
3. Confirm whether Claude Code CLI auto-compacts inside an SDK query and whether exo can disable it. This needs the SDK docs, which are not in the repo.
4. Empirically test OpenAI and Anthropic prefix cache hit rates with volatile head content versus tail content. This is the cleanest test of weakness 8.
5. Check `crates/executor/src/native/harness_runtime.rs` for any tool-result truncation in the model runtime path, and the default limit on the remote `events` endpoint.
6. Read `examples/self-improving-agent/SELF.md` and `docs/design/*.md` for planned context or memory work.
7. Read `eval/harbor/src/exo_harbor/agent.py` and `exo.py` to see whether token and cache counts reach Harbor's reports. If they do, a comparison run would give real numbers; none are committed.
8. Read `exoharness/docs/design/cost-tracking.md` for cache-creation accounting.
9. Check whether Pi's own session and compaction code is reachable under `--no-session`. Pi is external to this repo.
10. Check `website/docs-src/archive/concepts/lifecycles.md` and `canonical-agent.md` for older context design.
