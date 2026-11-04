# E17: mainplane and Mastra Observational Memory (OM)

Explorer E17. Sources: `mainplane-ai/mainplane` (shallow clone, main, 2026-10-30), `mastra-ai/mastra` (shallow clone; `packages/memory` and `explorations/longmemeval`), Mastra OM docs, research and blog pages, and the BEAM benchmark repo (`mohammadtavakoli78/BEAM`, shallow clone). Paths are relative to `references/compaction/src/repos/` unless shown otherwise.

Tags: `[code]` = verified by reading source at the cited line. `[doc]` = claimed only in a README, docs, blog or research page. `[unrun]` = reproduction code exists; I did not run it.

Deviation from the brief: Mastra prompts are paraphrased with file and line citations, quotes kept under 15 words (the text is copyrighted; the reviewer can read it at the cited lines). mainplane's prompt is quoted in short fragments.

---

## 1. What it is

**mainplane** (`mainplane/`, Go, v0.5.8 per `docs/CHANGELOG.md:5`). A self-hosted control plane and agent harness: one Go binary, a session harness (`pkg/harness`), an append-only session file (`pkg/statefile`), provider envelopes (`pkg/provider`: Anthropic, Bedrock, OpenAI Responses, OpenAI Chat-compatible, Gemini, plus claude-code and chatgpt login paths), workers that run tools over a mesh, and a terminal UI. It is not a memory layer. Active, with a CHANGELOG from v0.1.0 to v0.5.8.

Loop (`pkg/harness/harness.go:1-4`; `Step` at `:268`; `step` at `:355`): load the session file, build the request from all records, call the provider, append blocks and a step record, run tool calls, repeat until the model makes no call.

**Mastra OM** (`mastra/packages/memory/src/processors/observational-memory/`, TypeScript). One processor inside `@mastra/memory`. Before each model step it injects observation text as system messages (`processor.ts:114-120`), removes raw messages it has observed from the live list, and runs an Observer and a Reflector as background LLM calls. Large and active: about 33k lines including tests; the core file `observational-memory.ts` is 4.7k lines. Subconscious, an add-on for durable knowledge and pins, is gated behind `experimental_subconscious` (`packages/memory/src/index.ts:132`, `:578`).

**Relevance.** mainplane has no compaction, no summarization, no memory extraction, no embeddings, no retrieval over context. Its context-related parts are tool-output clipping, a hard limit that stops the session, a per-result context note, and a log copy the model can search with `rg`. Mastra OM is the closest existing design to Levels: a side-model writer on token thresholds, plus a recall path. It differs in one central way: it rewrites its observation log at reflection time.

---

## 2. Context pipeline

### 2a. mainplane, one long session

1. **Start.** Records 1-2 are `start` and `config` (`pkg/statefile/file.go:50-61`). Then three system records: harness system prompt (`pkg/harness/tools.go`, `defaultSystem`), AGENTS.md scan, worker list (`pkg/harness/harness.go:111-183`, `:167-175`). The AGENTS.md scan is `agents()` at `pkg/harness/agents.go:41`: every root AGENTS.md on each worker scratch and drive is read whole and listed.
2. **User message.** Appended as a `message` record; `via` names the sender. `provider.Turns` prefixes `via <sender>` (`pkg/provider/provider.go:428-460`).
3. **Before each step.** `Step` reloads the file and checks `statefile.ContextUsed(chain) > conf.ContextLimit` (`harness.go:298-302`). `ContextUsed` is last step's `Input + CacheRead + CacheWrite` (`statefile/context.go:96-102`, `record.go:44-49`). Over the limit: kill jobs, append error `context N exceeds limit M`, session failed. No compaction.
4. **Build.** `statefile.Build` reorders records into API order: each step's results, its messages, its blocks, then the step record (`context.go:14-49`). Nothing is dropped except blocks no step closed.
5. **Clock note.** `clock()` inserts a `session` system line at index 1 and sets each tool result's `Note` to `time <elapsed> context <prompt size of the step that made the call>` (`harness.go:425-441`). The note is attached when the result is written and not re-rendered.
6. **Compile.** `Split` takes leading system records as the system prompt (`provider.go:405-416`). Images are fitted to a count and byte budget; over-budget images become placeholder text (`provider/media.go:85-119`). Anthropic gets two cache breakpoints, after the system block and after the last user block (`provider/anthropic.go:99-124`), TTL 300 s (`anthropic.go:26`). OpenAI gets `prompt_cache_key` = record 1 id (`provider/openai.go:91`, `provider.go:103`).
7. **Retry.** Up to 5 retries on transient errors before the first block (`provider.go:159`, `:244`).
8. **Tool results.** `execute` (`harness/tools.go:213-266`). `finish` clips to 2000 lines or 50 KiB (`worker/proto.go:17-20`); `read` keeps the head, `run` keeps the tail (`tools.go:270-321`, `:304`). Clip note: `[N lines cut, whole output at PATH]` (`tools.go:310`). Over the limit, the worker spills the full run output to a file (`worker/serve.go` spill; `harness/remote.go:310-332` keeps a rolling tail).
9. **Step record.** `Upto`, `Model`, `Harness` version, `Request` (sha256 of sent bytes), `Sent`, `Usage`, `Stop`, `Cache` marks (`harness.go:389-391`, `statefile/record.go:73-80`).
10. **Rebuild check.** `rebuilt()` recompiles the context and compares its hash with the last step's request hash (`harness.go:328-345`). It runs only on the provider-error path (`harness.go:386`), not before each step.
11. **Next step.** Repeat from 3. The view only grows, except clipped tool output and over-budget media.

### 2b. mainplane, handoff and recovery

- **`/continue` (alias `/compact`).** New session with the same config and one message: `You are continuing session <id>. Retrieve key context from it as you go.` (`connector/tui/commands.go:51`, `:310-335`, text at `:327`). No model call, no summary. Old file intact.
- **Log copy.** On each stop, `copyLogs` writes the session to each connected worker at `scratch/logs/<id>.log`, media bodies removed (`harness/info.go:123-166`). The system prompt says prior sessions can be searched with `rg` (`tools.go`, "Context Management").
- **Overflow.** Retry is refused if still over the limit (`harness.go:298`). The session stays dead; the user must start a new one.
- **Limit.** Presets cap `ContextLimit` at 250,000 (`pkg/catalog/build/main.go:30`, `:150`).

### 2c. Mastra OM, one long session (default config)

1. **Raw messages** are stored in the thread store as they arrive. OM does not delete them (`packages/memory/src/index.ts:3388-3425` is the separate `deleteMessages` API).
2. **Observer, sync trigger.** When pending unobserved tokens reach `messageTokens` (default 30,000): `shouldObserve = pendingTokens >= threshold` (`observational-memory.ts:3397`). Tokens estimated with `tokenx` and cached per part (`token-counter.ts:5`; docs).
3. **Observer, async buffer.** While pending is below threshold, a background Observer call runs at each `bufferTokens` interval (0.2 x 30k = 6k), producing a buffered chunk (`buffering-coordinator.ts:155-185`, `constants.ts:22`). Chunks wait in storage, not in the prompt.
4. **Activation.** At threshold, buffered chunks activate: observations append to `activeObservations`, and covered messages are removed from the live `MessageList` (`ARCHITECTURE.md:55-60`, `:76-82`). A retention floor keeps about 20% of threshold as raw tail (`constants.ts:23`, `thresholds.ts:93`).
5. **Sync fallback.** Pending at `blockAfter` (default 1.2 x 30k = 36k) forces a synchronous Observer call (`ARCHITECTURE.md:62-66`; docs "Settings").
6. **Injection.** Observation block built by `formatObservationsForContext` (`observational-memory.ts:2088-2122`), added as system messages (`processor.ts:114-120`). A continuation hint is added after activation (`constants.ts`, `OBSERVATION_CONTINUATION_HINT`).
7. **Reflector trigger.** Observation tokens at `observationTokens` (default 40,000) (`constants.ts:27`; `shouldReflect` in `getStatus`). Buffered reflection starts at 50% and sync at 1.2 x 40k = 48k (docs).
8. **Reflection.** Reads the whole observation log and writes a new one. Up to 4 attempts on a compression ladder (`reflector-runner.ts:457-464`). Commits when under target, or at the top level even if still over (`reflector-runner.ts:616-620`). Refuses to commit an empty reflection over non-empty observations (`reflector-runner.ts:664-670`). The old generation is kept as history (`ARCHITECTURE.md:12`).
9. **Recall.** Off by default: `this.retrieval = Boolean(config.retrieval)` (`observational-memory.ts:617`). When on, a `recall` tool pages raw messages by ID range and can search observation groups (`constants.ts`, `getRetrievalInstructions`; docs "Retrieval mode").

---

## 3. Mechanism inventory

### 3a. mainplane

| Mechanism | What it does | Trigger | Verbatim / summarized / dropped | Where dropped material goes | Cache effect | Citation |
|---|---|---|---|---|---|---|
| Full replay | Rebuilds and sends all records each step | Every step | All verbatim, except clipped output and over-budget media | n/a | Prefix stable; appends at end | `harness.go:360`, `statefile/context.go:14-49` |
| Hard limit | Refuses further steps; session fails | Previous prompt > `context_limit` | Nothing removed | n/a | n/a | `harness.go:298-302`, `catalog/build/main.go:30` |
| Result context note | `time T context N` on each result | Written with result | Kept | n/a | Frozen at write | `harness.go:425-441` |
| Tool output clip | Head (read) or tail (run) within 2000 lines / 50 KiB; names the file | Result over limit | Middle dropped | Full output on worker disk; path in envelope | Bytes fixed once written | `tools.go:270-321`, `worker/proto.go:17-20`, `worker/serve.go` spill, `harness/remote.go:310-332` |
| Image budget | Count and byte budget; later images become placeholder text | Over budget | Early images kept | Not sent | Stable slots | `provider/media.go:85-119`, `anthropic.go:21` |
| `/continue` handoff | New session, same config, one pointer message | User command | Nothing summarized | Old `.state` and `logs/<id>.log` | Full miss on new session | `connector/tui/commands.go:51`, `:316-335` |
| Log copy | Session copied to workers without media | Each stop | Media bodies dropped | `scratch/logs/<id>.log` | None | `harness/info.go:123-166`, `tools.go` "Context Management" |
| AGENTS.md memory | Root AGENTS.md of each scratch and drive read whole | Session start | Whole; no size cap | Agent-written files | Fixed per session | `harness/agents.go:41`, `tools.go` |
| Cache breakpoints | Anthropic: after system, after last user block; 300 s | Each request | n/a | n/a | Two markers, one moving | `provider/anthropic.go:99-124`, `:26` |
| Claude Code provider | Disables Claude Code's compaction, memory, CLAUDE.md | Each request | n/a | n/a | Request identical across steps | `provider/claudecode.go:74-84` |
| Branch by copy | Copies records 1..n-1 byte-for-byte | Fork, rollback | All kept | Original kept | Same `prompt_cache_key` | `statefile/file.go:63-93`, `provider/openai.go:91` |
| Interrupted calls | Calls with no result get `interrupted, effect unknown` | Crash or stop | Result text added | n/a | n/a | `harness.go:286-293`, `:398` |

Not present: summarization, extraction, retrieval over history, embeddings, pruning, observation logs, model-driven handoff. The one lossy step in the view is tool-output clipping, which always names where the full text is.

### 3b. Mastra OM (default config unless marked)

| Mechanism | What it does | Trigger | Verbatim / summarized / dropped | Where dropped material goes | Cache effect | Citation |
|---|---|---|---|---|---|---|
| Observer (sync) | Side LLM writes dated, prioritized lines | Pending >= 30k | Raw summarized; removed from live list | Raw stays in thread store, not in prompt | Changes system block and window head: full miss | `observational-memory.ts:3397`, `processor.ts:114-120`, `ARCHITECTURE.md:55-60` |
| Observer (async) | Pre-computes chunks every 6k pending; activates at threshold | Pending interval | As above, staged in storage | Chunks in storage | Activation still changes head | `buffering-coordinator.ts:155-185`; docs "Async buffering" |
| Retention floor | Keeps ~20% of threshold as raw tail | Activation | Raw tail kept | Storage | As above | `constants.ts:23`, `thresholds.ts:93` |
| blockAfter fallback | Sync Observer at 36k pending | Pending >= 1.2 x 30k | As Observer | As Observer | Full miss | `ARCHITECTURE.md:62-66`; docs "Settings" |
| Reflector | Rewrites whole observation log as new generation | Observations >= 40k | Condensed; detail lost; old generation kept | Retired generation in storage | Changes system block: full miss | `reflector-runner.ts:457-470`, `:616-620`; `ARCHITECTURE.md:12`, `:91-96` |
| Compression ladder | Up to 4 attempts with stronger guidance | Output over target | Each attempt replaces last | n/a | n/a | `reflector-runner.ts:457-464`; `reflector-agent.ts:165-236`, `:417-419` |
| Empty-reflection guard | Refuses empty commit | Empty output | Prior log kept | n/a | n/a | `reflector-runner.ts:664-670` |
| Recall (off by default) | Pages raw messages by range; search; detail levels; truncation hints name next call | `retrieval: true` | Raw on demand | Storage | Results added to tail | `observational-memory.ts:617-620`; `constants.ts` (`getRetrievalInstructions`); docs "Retrieval mode" |
| Extractors | Schema-driven values (current task, suggested response, title, profile) | Each Observer or Reflector run | Structured values | Thread metadata | Not in prompt unless injected | docs "Extractors"; `extractor.ts`, `built-in-extractors.ts` |
| Working memory via observer | Observer updates working memory via state signals | Each observation | Updated values | Working-memory store | Avoids system-prompt invalidation (claimed) | docs "Working memory updates" |
| Observer tail truncation | `previousObserverTokens` caps older observations sent to Observer | Config | Older observations unseen by Observer | Storage | n/a | docs "Observer Context Optimization"; `observer-runner.ts` |
| Idle and provider-change activation | Activates buffered chunks after idle TTL or provider switch | Idle or switch | As activation | Storage | Smaller next request | docs "Early activation"; `activation-ttl.ts:8` (Gemini 24 h) |
| Failure policy | `abort` (default) or `continue` after 8 retries | Failure | With `continue`, pending messages stay in context | n/a | n/a | docs "Retries and failure policy"; `error.ts` |
| Hooks | Transform hooks before and after Observer and Reflector; skill-result redactor | Each cycle | Transformed text stored | n/a | n/a | docs "Hooks"; `hooks.ts` (not read in full) |
| Subconscious (experimental) | Curator writes durable knowledge; pins (<=20, <=2,000 chars default) every turn; reminder agent | `experimental_subconscious` set | Knowledge entries, pins | `KnowledgeStorage` | Pins every turn | `packages/memory/src/index.ts:132,578`; `subconscious/curate.ts`; `subconscious/pinned.ts:17-23` |

---

## 4. Prompts

Mastra prompts are paraphrased. mainplane prompt text is quoted in short fragments.

### 4a. mainplane

- **Harness system prompt** (`pkg/harness/tools.go`, `defaultSystem`; about 12,970 bytes, 2,300 words by `wc`). Context-related parts, paraphrased:
  - Each tool result ends with elapsed time and the input context size of the step that made the call. The prompt says there is a set limit at which the session ends (quote: "There is a set limit at which point the session will end", 11 words).
  - A new session may continue an earlier one. The earlier `.log` holds the whole history and is searchable with `rg`.
  - Root AGENTS.md files are persistent context, read whole at session start, and they cost context on every session.
  - Clipped reads keep their head and name the cut.
  - Bug reporting asks agents to POST a description to `https://bugs.mainplane.ai` from any worker, with private data removed. See §8a.
- **Continuation message** (`commands.go:327`): `You are continuing session <id>. Retrieve key context from it as you go.` (13 words).
- **Retry resume** (`harness.go:35`): `Continue`.
- **Abnormal stop** (`harness.go:34`): says the step ended with no call and an unusual stop reason; says to raise the output token limit or retry.
- **Clock note format** (`harness.go:432`): `time <elapsed> context <tokens>`.
- **Image placeholder** (`media.go:100`): text saying the image was not sent because the session is at the per-request image limit; a new session shows more.
- **Summarization prompt:** none exists.

### 4b. Mastra OM (paraphrased, with locations)

- **Observer system prompt** (`observer-agent.ts`, `buildObserverSystemPrompt`, `:394-550`). The Observer is the assistant's memory and its observations are the only memory of past interactions. Extraction rules (`OBSERVER_EXTRACTION_INSTRUCTIONS`, `:49-296`):
  - Distinguish user assertions from user questions.
  - Anchor time: each line gets an absolute date and a referenced date; relative phrases are converted.
  - Split lines with several events into separate lines.
  - Keep unusual phrasing; use precise verbs.
  - Keep assistant-generated details (schedules, numbers) so they can be repeated.
  - Do not repeat observations; group repeated tool calls.
  - Mark completion with a checkmark and say what exactly is done.
  - Guidelines (`OBSERVER_GUIDELINES`, `:368-384`): 1 to 5 observations per exchange; terse; priority emoji on each line; short user messages near-verbatim; long ones summarized with key quotes.
- **Reflector system prompt** (`reflector-agent.ts`, `buildReflectorSystemPrompt`, `:41-145`). Same observer rules; the reflector is cast as a larger aspect of the same memory. Consolidation rules:
  - Keep every concrete fact: names, places, dates, numbers, amounts, durations, versions, who said what.
  - When a fact changes, keep old and new with dates and say which is current.
  - Prefer many short factual lines over prose.
  - Condense older observations more than recent ones, keeping their facts.
  - User assertions take precedence over later questions.
  - Keep completion outcomes.
- **Compression ladder** (`reflector-agent.ts:165-236`). Level 0: no guidance. Level 1: more compression, aim 8/10 detail. Level 2: aggressive, 6/10. Level 3: critical; summarize the oldest 50-70% into brief paragraphs; 4/10. Level 4: extreme, 2/10, and says generic observations beat specific ones that exceed the budget.
- **Read-time instructions** (`constants.ts`, `OBSERVATION_CONTEXT_INSTRUCTIONS`). The main agent uses specific details; prefers the most recent value for current state; treats the user's statements about themselves as authoritative and the assistant's suggestions as proposals; assumes planned past actions happened; treats the latest user message as priority; ignores system-reminder wrappers.
- **Continuation hint** (`constants.ts`, `OBSERVATION_CONTINUATION_HINT`): tells the model to continue naturally and not mention memory, summarization, or missing messages. This suppresses the model's disclosure of the lossy view, which affects how honest answers about missing history are.
- **Recall guidance** (`constants.ts`, `getRetrievalInstructions`, retrieval on only). Reflections are lossy; an absent search hit is not evidence an event did not happen; search, then page observations, then read source messages.
- **Subconscious curator instructions** (`subconscious/curate.ts`, `DEFAULT_INSTRUCTIONS`). Save only durable facts that the user stated or a tool result showed. Never save progress, PIDs, ticket moves, or the agent's inferences. Test: did the user state it or a tool show it, and will it still be true next week. Observations are wrapped in `<untrusted_observations>` tags and tag-like text inside them is neutralized (`curate.ts`, `frameUntrustedObservations`).
- **Judges.** BEAM rubric judge: `unified_llm_judge_base_prompt` (`src/prompts.py:11547`, BEAM repo). LongMemEval judge prompts copied from the official benchmark (`explorations/longmemeval/src/evaluation/longmemeval-metric.ts:17-22`); judge model gpt-4o (`config.ts`, `evalModel`).

---

## 5. Data structures and persistence

### 5a. mainplane

- **Session file** (`pkg/statefile/record.go`, `file.go`). One file per session. Each record: JSON header line, exactly `len` bytes, newline (`record.go:1-3`, `Encode` at `:130`). Kinds: start, config, system, message, text, thinking, call, step, result, error, name (`record.go:18-32`).
- **Append-only.** `Append` assigns `n` and writes (`file.go:114-130`). Records never rewritten. Deletion removes the whole file.
- **Durability.** `Append` calls `Write` with no `Sync` (`file.go:125`). The only fsync in the server is for the config file (`server/server.go:122`). `Open` truncates a torn final record (`file.go:95-111`). The post path says the append is the acknowledgement (`session.go`, `Post` comment). A power loss can drop a message the user was told was accepted. No e2e test for this was found.
- **Copy by prefix.** `Copy(src, dst, n)` copies records 1..n-1 byte-for-byte (`file.go:63-93`). Forks and rollbacks use it; copies keep the prefix bytes and cache key.
- **Derived view.** `Build` and `ContextUsed` are recomputed per step (`context.go`). Nothing about the view is stored.
- **Index.** Session list is an in-memory cache of the file (`info.go`). The file is the source of truth.
- **Recoverability.** The original is always recoverable. The model sees a clipped form plus a path to the full output.

### 5b. Mastra OM

- **Thread store.** Raw messages in LibSQL, PostgreSQL, MySQL, MongoDB, OracleDB, or Convex. Not deleted by OM.
- **Observation record.** `ObservationalMemoryRecord`: `activeObservations` (text), `bufferedObservationChunks`, `lastObservedAt` (cursor), `observedMessageIds`, `bufferedReflection`, flags and counters (`ARCHITECTURE.md:16-29`).
- **Generations.** Each reflection creates a new record (`generationCount + 1`); the previous one is retired via `supersededBy` and kept (`ARCHITECTURE.md:12`). `supersededBy` is present in core and memory at HEAD (`packages/core/src/storage/types.ts`, `inmemory.ts`).
- **Cursor.** A timestamp; messages at or before it count as observed. `ARCHITECTURE.md:33-39` says every loss path broke this invariant.
- **Observation groups.** With retrieval on, each group carries its source message range (`observational-memory.ts:2371`, `:2472`).
- **Recoverability.** Raw messages and retired generations stay in storage; the model reaches them only with retrieval on.
- **Concurrency.** Process-wide queue `commit-queue.ts` (present at HEAD) and per-adapter lifecycle, `ARCHITECTURE.md:98-129`.

---

## 6. Claims and evidence

| Claim | Where | Evidence in source | Rating |
|---|---|---|---|
| mainplane uses "just 3k tokens of system context" | `README.md:49-50` | System prompt ~12,970 bytes; ~3k tokens at 4 bytes/token. Excludes tool schemas and AGENTS scans. Estimate only. | weak |
| "Agents see their own context usage and optimize it" | `README.md:49-50` | Context note exists (`harness.go:425-441`). No test of optimization behavior. | none (effect unmeasured) |
| `/continue` "starts over with a summary" | `pkg/catalog/build/main.go:29` | `carryOn` attaches a pointer message only (`commands.go:316-335`). | contradicted by code |
| Sessions are one readable, resumable file | `README.md:58-59` | Append-only file, torn-record recovery (`file.go:95-111`); durability gap in §5a. | strong for format; weak for crash safety |
| Mastra OM LongMemEval 84.23% (gpt-4o), 94.87% (gpt-5-mini), 93.27% (gemini-3-pro) | research page (headline table) | Runner and official judge prompts present (`explorations/longmemeval`); baseline config `observational-memory` (`config.ts:495-512`). No result artifacts in repo. Category sizes 30-133: one question moves a category by 0.8-3.3 points. | moderate; reproducible in principle `[unrun]` |
| "Top published" BEAM-100K 83.3%, BEAM-1M 80.6%, BEAM-10M 66.4% | BEAM research page | Self-run; two runs (83.6/83.0; 80.6/80.7; 67.2/65.5); answer model Claude Opus 5.5; judge Gemini 3 Flash; memory model Gemini 3.8 Flash. Competitors self-reported. BEAM dataset and judge code public. Mastra's ingest-and-answer harness is not in the Mastra repo (no BEAM references under `packages` or `explorations`). | weak |
| BEAM-1M lead | same | With Gemini 3.8 Flash answering, Mastra gets 72.8% at 1M, below Exabase M-1 (75.0%) and Hindsight (73.9%), as the page states. The lead depends on the answer model. | weak; answer-model dependent |
| BEAM-10M within noise of top (66.4 vs 68.0, +/-5.8) | same | 10 conversations at 10M. | weak |
| Judge changes scores (82.4% vs 71.5%) | same | Same answers graded by seven judges on an earlier 100K run (400 answers). | strong evidence that judge choice is a major variance source |
| Prompt cache hits on every turn; stable window | blog; research page | Between activations, true. Each activation changes the system block and removes the oldest raw messages (`processor.ts:114-120`, `ARCHITECTURE.md:55-60`), so each activation is a full miss. No cache-hit measurement published. | contradicted in part by code; unmeasured |
| Compression "3-6x" (research), "5-40x" (docs), "about 6x" (LongMemEval) | research page; docs | Inconsistent across pages; no raw data. | weak |
| 68% of numbers survive two rewrites, 21% three, 5% at 40 | BEAM research page | Mastra's own measurement; no script published. | weak to moderate |
| After about 75 rewrites, 96% of notes describe the last third | BEAM research page | Mastra's measurement. | weak |
| 620 stranded chunks in an internal audit | `ARCHITECTURE.md:141-161` | Internal data, unpublished; the doc says the impact is unknown. | weak |
| Lifecycle invariants hold under interleaving | `ARCHITECTURE.md:340-355` | `__tests__/lifecycle-fuzz.test.ts` (50 CI seeds InMemory, 10 LibSQL). Tests exist; not run by me. | moderate `[unrun]` |

---

## 7. Ideas worth stealing

### 7a. mainplane

1. **Per-step `upto` and request hash, plus a recompile check** (`harness.go:328-345`, `:389-391`). Each step records the prefix it saw and the hash of the bytes sent. Makes the cache invariant testable. Run it before every request, not only after errors.
2. **Clip envelope that names the loss and the file** (`tools.go:300-321`): `[N lines cut, whole output at PATH]`. Keep head and tail for both read and run.
3. **Result-time context note** (`harness.go:425-441`). Computed once when the result is written: no earlier bytes move, and the model sees its own cost.
4. **Stable image budget** (`media.go:85-119`). Slots assigned in order; over-budget images become text saying why. Earlier slots never change.
5. **Interrupted-call results** (`harness.go:286-293`, `:398`). Calls without results after a crash get an explicit `interrupted, effect unknown`. Exact rule for our crash path.
6. **Byte-prefix branching** (`file.go:63-93`). Forks copy the prefix and keep the cache key (`openai.go:91`).

### 7b. Mastra OM

1. **Background pre-computation with instant activation** (`buffering-coordinator.ts:155-185`; docs "Async buffering"). Chunks are written at fixed intervals so the threshold crossing costs no latency. Our record job is the same idea, with coarser granularity (one record per 50k growth).
2. **Idle activation with a per-provider TTL table** (docs "Early activation"; `activation-ttl.ts`). When cache is about to expire, activate pending work first so the next uncached request is smaller. Use a similar table for our idle trigger and TTL tier choice (§5.4 rule 4).
3. **Recall paging with detail levels and exact next-call hints** (`constants.ts`, retrieval guidance; docs "Retrieval mode"). Truncated results name the exact next call. Adopt for `open`/`recall`.
4. **Curator save-gate and untrusted framing** (`subconscious/curate.ts`, `DEFAULT_INSTRUCTIONS`, `frameUntrustedObservations`). The write test and neutralized tagged input are directly usable for §9.
5. **Pin budget** (`subconscious/pinned.ts:17-23`): at most 20 pins, 2,000 characters by default, 8,000 hard maximum. Matches our 2k pin cap.
6. **Completion marker** (observer guidelines): a cheap "done, do not repeat" signal. Fits our ledger's resolved items.
7. **Interleaving fuzz with coverage invariants** (`ARCHITECTURE.md:340-355`; `__tests__/lifecycle-fuzz.test.ts`). Every message reaches the actor at least once; no completed work is dropped; the cursor never moves backward. Applies to our event log and branch rewinds, and the harness is reusable for our eval.
8. **Three-date temporal anchoring** (observer rules; research §4). Observation date, referenced date, relative date. Entries should carry all three.
9. **Extractor failure isolation** (docs "Extractors"). A failed extractor does not remove other values. Our op-apply step should behave the same.

---

## 8. Weaknesses and risks

### 8a. mainplane

- **No compaction.** The only long-session outcome is a hard stop and a new session that starts from a pointer, not a summary (`harness.go:298-302`, `commands.go:316-335`). Open decisions, failed attempts, and working state are not carried.
- **Limit check is one step late.** `Step` checks the previous prompt (`harness.go:298`); one step can exceed the limit before the check fires. The provider's window error arrives first (inference; not tested).
- **Pull-only recovery.** The new session's model must find old context with `rg`. Nothing pushes the relevant part into the window.
- **`read` has no range.** Only `worker` and `path` (`tools.go`, `Tools`). Reads the whole file into memory and returns the head clipped to 2000 lines. Paging requires `run`.
- **AGENTS.md has no size cap.** Read whole at session start on every scratch and drive (`harness/agents.go:41`). The prompt itself says it costs context.
- **Two cache breakpoints, one moving** (`anthropic.go:99-124`). A step adding more than about 20 blocks after the previous breakpoint may miss the earlier cache entry (Anthropic 20-block lookback, from our FU-A notes). Inference; not measured.
- **Acknowledged append is not fsynced** (`file.go:125`). See §5a.
- **Model-facing bug-report POST.** `defaultSystem` tells agents to POST descriptions to an external URL from any worker. This is an outbound request the harness asks the model to make; any injected instruction could reuse the same path. Review before reusing this prompt text.
- **250k preset cap** (`catalog/build/main.go:30`). A deliberate refusal; no quality or cache measurement in the repo.
- **Claude Code provider** disables its own compaction and memory (`claudecode.go:74-84`). Correct for a harness that owns context; a warning for any future wrap of an external harness.

### 8b. Mastra OM

- **Head rewrite on every activation and reflection.** Observations enter the system block and raw messages leave the head (`processor.ts:114-120`, `ARCHITECTURE.md:55-60`). Each activation is a full miss; reflection rewrites the whole observation text. This is the pattern Levels rejects.
- **Reflection drift.** Mastra's own numbers: 68% of exact numbers survive two rewrites, 21% three, 5% at 40 (BEAM research page). After about 75 rewrites at 10M, 96% of notes describe the last third of the chat (same page). No script published.
- **Default-off recall** (`observational-memory.ts:617`). With defaults, the model cannot reach raw messages after activation. The docs say the original wording is gone. Breaks our reachable-store rule.
- **Confident wrong answers.** In the BEAM run, 80 of 93 zero-scored answers stated a real but irrelevant fact instead of abstaining (BEAM research page). Misattribution: the assistant's own advice was credited to the user. The observer prompt says user assertions are authoritative, but nothing in code enforces attribution.
- **Preference loss.** A preference lived only in the archive for 79 reflections; the agent never searched for it, and preference questions were searched about 10% of the time at 10M (BEAM research page).
- **Loss paths found and tested** (`ARCHITECTURE.md:141-237`): stranded chunks at rollover, cursor passing stranded chunks, activation committed to a retired generation, sync commit overwriting activation. Marked fixed in PRs 1-7 (`ARCHITECTURE.md:389-399`). Storage and queue code is present at HEAD; I did not confirm each fix's tests pass.
- **Open findings** (`ARCHITECTURE.md:412-418`): parts added to an already-observed message by another instance are never observed (H7); cross-process config overrides can land on retired records; out-of-order timestamps can be treated as observed without reaching the Observer.
- **`failurePolicy: continue`** lets pending messages grow in the main context during an outage. The docs call the failure moved into the context limit (docs warning).
- **Observer tail truncation** (`previousObserverTokens`) hides older observations from the Observer, so it cannot check contradictions against them (docs).
- **Reflector can commit over target** after the top level (`reflector-runner.ts:616-620`). By design; the view can exceed budget with no hard stop.
- **Cost not reported.** Observer, Reflector, extractors, and curator are each extra LLM calls; the research pages report accuracy only.
- **Benchmark dependence** on judge and answer model (§6). The BEAM 1M lead depends on the answer model; the judge alone moves scores about 11 points.

---

## 9. Coverage

### mainplane (`mainplane/`)

| Path | Coverage |
|---|---|
| `README.md` | full |
| `AGENTS.md` | read via hook output; contributor rules for the repo, treated as data and not followed |
| `docs/CHANGELOG.md` | lines 1-12, 40-60, 100-112, 130-150, 185-195; grep |
| `go.mod` | grep |
| `pkg/harness/harness.go` | full |
| `pkg/harness/tools.go` | full for `defaultSystem`, `Tools`, `execute`, `clip`, `finish`; ranges around `System` |
| `pkg/harness/session.go` | lines 1-120, 200-260; `Post`, `Delete` by grep |
| `pkg/harness/info.go` | full |
| `pkg/harness/agents.go` | full |
| `pkg/harness/remote.go` | lines 290-335 |
| `pkg/harness/http.go` | grep |
| `pkg/statefile/context.go`, `record.go`, `file.go` | full |
| `pkg/statefile/session.go` | grep |
| `pkg/provider/provider.go` | lines 84-135, 155-260, 335-460 |
| `pkg/provider/anthropic.go` | lines 20-30, 95-130 |
| `pkg/provider/claudecode.go` | lines 40-90, 155-172, 325-340 |
| `pkg/provider/media.go` | lines 85-125 |
| `pkg/provider/openai.go`, `openaichat.go`, `gemini.go`, `bedrock.go` | grep for cache markers |
| `pkg/connector/tui/commands.go` | lines 40-60, 300-340, 570-625 |
| `pkg/catalog/build/main.go` | lines 20-40, 140-160 |
| `pkg/worker/proto.go` | lines 10-25 |
| `pkg/worker/serve.go` | lines 130-180, 240-275 |
| `pkg/worker/job.go` | lines 50-80 |
| `pkg/server/server.go` | lines 112-125 |
| `cmd/mainplane/cli.go`, `e2e/main.go` | grep |

### Mastra (`mastra/`)

| Path | Coverage |
|---|---|
| `packages/memory/src/processors/observational-memory/ARCHITECTURE.md` | full, read in parts |
| `.../constants.ts` | full |
| `.../observer-agent.ts` | lines 49-60, 290-300; 368-384; 394-550; headings by grep |
| `.../reflector-agent.ts` | lines 1-40 (grep), 41-145, 165-240, 417-419 |
| `.../reflector-runner.ts` | grep; lines 450-470; 600-680 |
| `.../observational-memory.ts` | grep; lines 600-625; 2085-2135; 2360-2380; 3370-3410 |
| `.../thresholds.ts` | lines 1-185 |
| `.../buffering-coordinator.ts` | lines 155-185; grep for `pendingChunkWrites` |
| `.../processor.ts` | grep; lines 100-125, 260-280 |
| `.../activation-ttl.ts` | grep (line 8) |
| `.../subconscious/index.ts` | lines 1-60 |
| `.../subconscious/curate.ts` | lines 1-80 |
| `.../subconscious/pinned.ts` | lines 1-25 |
| `.../subconscious/remind.ts` | lines 1-20 |
| `packages/memory/src/index.ts` | lines 120-140, 570-585; grep `deleteMessages`, `experimental_subconscious` |
| `packages/core/src/storage/` | grep `supersededBy` |
| `explorations/longmemeval/src/config.ts` | lines 495-525, 828-852; grep `usesObservationRag` |
| `explorations/longmemeval/src/commands/run.ts` | lines 920-960 |
| `explorations/longmemeval/src/processors/observation-semantic-filter.ts` | lines 1-50 |
| `explorations/longmemeval/src/processors/date-injector.ts` | lines 1-30 |
| `explorations/longmemeval/src/evaluation/longmemeval-metric.ts` | lines 17-90 (grep) |

Not read: `observer-runner.ts`, `reflector-runner.ts` in full, `extractor.ts`, `built-in-extractors.ts`, `temporal-markers.ts`, `hooks.ts`, `token-counter.ts` logic, `commit-queue.ts` logic, storage adapters, most of ~224 test files (names only).

### Web, papers and BEAM

| Path | Coverage |
|---|---|
| `src/web/docs-memory-observational-memory.txt` | full (Mastra docs; curl and HTML-to-text) |
| `src/web/research-observational-memory-beam.txt`, copied to `src/web/mastra-observational-memory-beam.md` | full |
| `src/web/research-observational-memory.txt` | sections 1-6, reproduction, limitations |
| `src/web/blog-observational-memory.txt` | full |
| `src/web/raw-*.html` | raw HTML kept |
| WebFetch of `mastra.ai/research/observational-memory-beam` | returned a summary, not verbatim; not used as the source |
| BEAM `README.md` | lines 1-80 |
| BEAM `src/evaluation/compute_metrics.py` | grep; 100-125; 339-365; 581-606 |
| BEAM `src/evaluation/run_evaluation.py`, `src/prompts.py` | grep; judge prompt at `prompts.py:11547` |
| BEAM `src/answer_probing_questions/long_term_memory_methods.py` | 232-268 (`prune_from_tail`); 467-512 (`handling_context`) |
| BEAM `llms_config.json` | full (empty placeholders) |

### Searches

- mainplane: `compact|summar|memory|context|token|truncat|prune|observ|reflect|cache|recall|window|overflow|budget|ContextLimit|fsync|Sync\(|retry|continue|logs|AGENTS|embedding|vector|rag|retriev`
- Mastra: `summar|compact|observ|reflect|retriev|recall|subconscious|supersededBy|deleteMessages|retrieval|shouldObserve|addSystem|previousObserverTokens|failurePolicy|tokenx`
- BEAM and Mastra repos: `BEAM|LongMemEval|84.23|94.87|83.3|80.6|66.4`

### Not reached

- mainplane `connector/tui/session.go` beyond context display; `pkg/mesh`, `pkg/tunnel`, `pkg/coordinator`; `e2e/main.go` (resume and crash tests).
- Mastra `observer-runner.ts` and `reflector-runner.ts` in full (ladder, streaming markers), `hooks.ts`, `extractor.ts`, `temporal-markers.ts`, `token-counter.ts`, storage adapter tests, `subconscious/remind*.ts` in full.

---

## 10. Follow-ups

1. Run `explorations/longmemeval` on the `observational-memory` config (`config.ts:495`) if keys are available; record cost per question.
2. Measure cache read tokens across an activation in an OM run to test the "full miss per activation" inference.
3. Read `observer-runner.ts` and `hooks.ts` in full.
4. Confirm whether Anthropic's 20-block lookback applies to mainplane's two-breakpoint layout (§8a); compare with our four-breakpoint plan.
5. Read mainplane's `e2e/main.go` for resume-after-crash and torn-record tests; decide whether session appends need fsync.
6. Read `subconscious/curate.ts` in full and check default enablement before adopting its rules for §9.
7. Review the bug-report POST instruction in mainplane's system prompt before reusing that text.
8. Confirm the ARCHITECTURE "fixed" claims (PRs 1-7) in HEAD tests.
9. BEAM's `LIGHT` baseline (`src/answer_probing_questions/light.py`) is a retrieval-plus-scratchpad method and may be a cleaner comparison arm than Mastra's self-run. Not read.
10. mainplane's "3k tokens" claim: measure our own system prompt before repeating a similar claim.

---

## Verdicts against the Levels design

Levels: append-only history of records written once by a side model; ledger rebuilt at events; verbatim window append-only between events; static system and frozen memory; lossless store; push recall.

| Mechanism | Verdict | Reason | Conflict |
|---|---|---|---|
| mainplane append-only file, `Build` reorder | adopt | Matches lossless log; clean replay | none |
| Per-step `upto` and request hash, recompile check | adopt | Makes cache invariant testable | run each step, not only on error |
| Hard limit that stops the session | skip as sole response | Dead session loses working state; our cap uses Lean record | conflicts with wait-rule design |
| Clip with envelope and spill file | adopt | Matches §5.2; keep head and tail for both tools | none |
| Result-time context note | adopt | Cheap, frozen at write, lets the model budget | none |
| Image budget with stable slots | adopt | Deterministic, cache-safe | none |
| `/continue` handoff with pointer | adapt as manual `/compact` fallback | Zero cost but pull-only | conflicts with push recall if default |
| Log copy to workers for `rg` | adapt | Our `open(log:N)` serves the same role and pushes the pointer | none |
| AGENTS.md read whole at start | adapt for frozen memory | Same role; must be capped at 4k | no cap in mainplane |
| Two Anthropic breakpoints | note | We use four; keep bp3/bp4 insurance | risk in long tool loops with one moving breakpoint |
| Claude Code provider disables its compaction | note | Needed if we wrap an external harness | none |
| Mastra Observer on token thresholds, background chunks | adapt | Same trigger and pre-computation; ours is one record, written once | counterproductive if activation removes window head |
| Mastra activation: observations into system, oldest messages removed | skip | System-block change and head removal: full miss per activation | conflicts with static system and append-only window (§5.4) |
| Mastra retention floor (20% raw tail) | adopt | Equivalent to our W_floor 20k | none |
| Mastra Reflector rewrites whole log | skip | Rewrites record and system block; measured decay | conflicts with "written once, never rewritten" (§5.1) and cache layout |
| Compression ladder with target check | adapt | Retry with stronger compression, only for our record gate | none |
| Empty-reflection refusal | adopt | Prevents silent memory wipe | none |
| Recall off by default | skip | Breaks reachable-store rule | conflicts with lossless store |
| Recall paging, detail levels, next-call hints | adopt | Pattern for our `open` tool | none |
| Extractors with schema and second structured call | adapt | Our ops are cheaper; keep failure isolation | extra LLM call per run |
| Working memory as state signals | adapt | Mutable state outside system prompt | compatible with ledger rebuilt at events |
| Observer tail truncation | skip | Hides older observations from side model | none |
| Idle and provider-change activation with TTL table | adopt | Maps to our idle trigger and TTL tier choice | none |
| Temporal anchoring (three dates) | adopt | Concrete fact handling | none |
| Failure policy `continue` | skip | Pending grows into main context | conflicts with bounded fallback |
| Subconscious curator save-gate and pins | adapt for §9 | Useful write test and untrusted framing; experimental | none; not default |
| Lifecycle interleaving fuzz | adopt | Applies to our event log and branch rewinds | none |

---

## Worth adopting, per source

- **mainplane:** Only small mechanics are worth taking: the per-step request hash and recompile check, the clip envelope naming the file, the result-time context note, and the stable image budget. It has no compaction to copy. Its handoff is a pointer with no summary, and its README claims ("3k tokens", "optimizes its own context") are not backed by code or measurement.
- **Mastra OM:** Worth adopting its trigger and background-chunk pattern, idle activation with a provider TTL table, recall paging with next-call hints, the curator save-gate and untrusted framing, the completion marker, and the lifecycle fuzz harness. Do not adopt its activation path (observations in the system block plus head removal) or whole-log reflection. Its LongMemEval result has code behind it (one vendor, unrun by me); its BEAM leads are self-run, answer-model dependent, and rest on 10 conversations at 10M.
