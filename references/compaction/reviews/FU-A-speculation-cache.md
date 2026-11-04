# FU-A: background compaction speculation and the Anthropic cache

Paths are relative to ROOT = `C:\Users\dashi\Documents\daemon-v2\references\compaction`. "Verified in code" means read in the source here. "Claimed in docs" means stated in a README, doc or spec and not confirmed by code or a measurement. Anthropic quotes are short fragments of https://platform.claude.com/docs/en/build-with-claude/prompt-caching (fetched from docs.claude.com, which redirects there).

## Q1. Pi durable background compaction

**Cut point: reused from start time, never recomputed at swap.** Verified in code.
- `selectCut` runs once, in the `select` phase, over the context captured then: `src/repos/pi/packages/durable/src/harness/compaction.ts:128-131`, and `firstKept` plus `tail` are stored in the checkpoint at `compaction.ts:146-158`.
- The `summarize` phase re-reads the context at the immutable `tail` and finds `firstKept` in it: `compaction.ts:166-168`. Retries keep the same pinned request, including `firstKept` and `tail`: `compaction.ts:198-213`, `224-236`.
- Placement writes the summary entry with `head: firstKept` from the checkpoint: `compaction.ts:439-447`. Nothing recuts at swap.
- The threshold trigger calls `selectCut` only to decide whether to start, `src/repos/pi/packages/durable/src/harness/generation.ts:441-461`. A background compaction is created only when the threshold is `background` and no compaction is listed in `LiveDoc`: `generation.ts:243-250`. Background means conversation-owned and not manual: `compaction.ts:259`.

**Entries appended during summarization: kept verbatim, never summarized, never discarded.** Verified in code.
- The summarized messages are those before `firstKept` in the `tail` snapshot: `compaction.ts:166-177`, `327-329`.
- A context is the newest head marker `H`, followed by entries from `H.head` through the *current* tail: `src/repos/pi/packages/durable/src/harness/context.ts:126-127`, `256-259`. So anything appended after `tail` lies after `firstKept` and is shown in full after the new summary.
- The spec's own example matches: `src/repos/pi/packages/durable/docs/spec.md:2958-2980`.

**Revalidation before apply: one check only, a head-ordering test. Verified in code.**
- `isStale(boundary, entry)` is `typeof entry.head === "number" && boundary.head !== undefined && entry.head < boundary.head`: `src/repos/pi/packages/durable/src/harness/inbox.ts:155-157`. `boundary.head` is the newest head marker's `head`, the start of the active range: `inbox.ts:30-41`, `prepareBoundary` at `inbox.ts:52-53`.
- Idle admission: `src/repos/pi/packages/durable/src/harness/submissions.ts:303-310` settles a stale write as `unanswered`/`stale`.
- Queued writes are re-checked when a boundary applies them: `inbox.ts:98-103`.
- Nothing checks that the branch prefix still matches, that `firstKept` still exists, or that the model or settings are unchanged. The log is linear and entries are never removed, so an id comparison is enough for this rule.
- Equal heads are not stale (strict `<`). Two summaries with the same `firstKept` would both be placed. Not tested in code here.

**What discards a result.** Verified in code.
- Discard means a newer head marker already exists with `head` greater than this summary's `firstKept`. The summary is then settled `stale`: `submissions.ts:304-310`, `inbox.ts:100-102`.
- The compaction task still completes as `completed`, with only a `submissionId`, whatever the submission later settles as: `compaction.ts:439-467`. Callers must read the submission. README: `src/repos/pi/packages/durable/README.md:609-617` says so, and spec says `Harness.submission()` observes placement: `docs/spec.md:5258-5276`.
- A blocking (generation-owned) compaction appends directly with `tx.appendEntry` and has no `isStale` check: `compaction.ts:439-467`. The spec's reason is that the owning generation holds the run (`docs/spec.md:5258-5262`). Whether a newer head can appear during a blocking pass was not traced.
- Abort removes the status and writes nothing: `compaction.ts:239-244`.
- A failed or retried attempt is not placed: `compaction.ts:199-221`.

**Cost of a stale result. Claimed in docs.** `docs/spec.md:6241-6242`: a manual or background compaction pays for one summarization request per attempt, even when its summary ends stale.

**Concurrency rule. Claimed in docs, consistent with code.** Background B cut at 70 is discarded if blocking A cut at 150 places first. If A cut at 60 instead, B is placed after it: `docs/spec.md:2968-2980`. The spec also says compactions do not coordinate: `docs/spec.md:5149-5153`.

## Q2. oh-my-pi speculation (`src/repos/oh-my-pi/packages/coding-agent/src/session/session-maintenance.ts`)

Relevant structures and entry points, all verified in code:
- `ArmedSpeculation` (armed result plus `snapshotLeafId`, `contextTokensAtStart`): `session-maintenance.ts:340-349`.
- `SpeculationRun` (controller, promise, `armed?`): `session-maintenance.ts:363-368`.
- `speculationState` returns `running` or `armed` (`:652-656`). `cancelSpeculation` aborts and clears (`:664-669`).
- `maybeStartSpeculativeCompaction` (`:2233-2270`), `#startSpeculationRun` (`:2273-2301`), `deferThresholdCompactionToSpeculation` (`:2330-2362`), `#runSpeculation` (`:2366-2456`), `#armedSpeculationValid` (`:2470-2552`), `#claimArmedSpeculation` (`:2562-2581`). The claim site is `:4990-4991`, and the armed apply is `:5040-5059`.
- Other callers of `cancelSpeculation`: manual `compact()` (`:1202-1204`), experimental rollover (`:1829`), and `handoff()` (`:2183`).

**Band and lead. Verified in code.**
- `resolveSpeculationLeadTokens(threshold) = min(32000, max(8192, floor(threshold * 0.125)))`: `src/repos/oh-my-pi/packages/coding-agent/src/session/speculation-lead.ts:13-24`.
- Fires only when `ctx < threshold` and `threshold - ctx <= lead` (`session-maintenance.ts:2246-2247`). The method is the first configured LLM method (`remote`, `handoff`, `soft`), `src/repos/oh-my-pi/packages/coding-agent/src/session/compaction-methods.ts:119-136`. Snapcompact and shake are not speculated.
- The docs match: `docs/compaction.md:518`.

**Start-time gates, which skip speculation entirely.** Verified in code.
- Setting `asyncEnabled` false, compaction disabled, no configured method, `isCompacting` or handoff in progress, a `session_before_compact` extension handler, or experimental context management: `session-maintenance.ts:2236-2246`, and `deferThresholdCompactionToSpeculation` at `:2335-2343`.

**Discard or rebuild conditions. Verified in code.**
1. A new speculation is not started while an unarmed run is in flight: `session-maintenance.ts:2249-2250`.
2. An armed result is replaced (`cancelSpeculation` at `:2261`, restart at `:2269`) when either:
   - the context has grown by more than `max(keepRecentTokens, 8192)` since `contextTokensAtStart` (`:2254-2257`). This is exempt for Anthropic native results (`preserveData.anthropicCompaction`); or
   - `#armedSpeculationValid` fails at the current token count (`:2258`).
3. The grace-band path cancels an armed result that fails validity and returns false, so the blocking pass runs: `:2352-2355`.
4. At a real maintenance pass, `#claimArmedSpeculation` removes the run. An unarmed run is aborted (`:2565-2567`). An armed result is returned only if `asyncEnabled` is on, no `session_before_compact` handler exists, and `#armedSpeculationValid` holds (`:2568-2579`). Otherwise the pass falls back to synchronous summarization.
5. The real pass uses snapcompact: the armed result is ignored (`:4990-4991`).
6. A manual `compact()`, a rollover, or `handoff()` cancels speculation first (`:1202-1204`, `:1829`, `:2183`).
7. The run is dropped if aborted or superseded (`:2451`), or if it errors. A non-retriable remote failure is remembered per model (`:2280-2301`).

**Validity checks in `#armedSpeculationValid` (`:2470-2552`).**
- The result's preserve data must be reusable by the current model and method settings (`:2474-2481`).
- The snapshot leaf must still be on the active branch (`:2485-2486`).
- No `compaction` or `reset_boundary` entry may follow the snapshot leaf (`:2487-2490`). This covers `/tree` navigation through the leaf check.
- If the branch grew, `firstKeptEntryId` must still be on the branch, unless it is the native Anthropic empty id (`:2491-2495`).
- Projected post-compaction tokens must stay below the max of the current branch, `contextTokensAtStart`, `tokensBefore` and the trigger (`:2517-2521`), and below current branch tokens (`:2524`).
- For non-native results on a grown branch, projected tokens plus the pending prompt must stay within `COMPACTION_RECOVERY_BAND` (0.8) times the threshold (`:2527-2536`; constant at `src/repos/oh-my-pi/packages/agent/src/compaction/compaction.ts:214`). Projected tokens must also stay below stored current tokens (`:2543`) and the trigger (`:2549`).

**Entries appended during speculation. Verified in code, plus test coverage.**
- The summary covers only the snapshot prefix. Later entries stay verbatim after the summary's first-kept entry. The summary is applied with `firstKeptEntryId` from speculation time (`:5059`).
- Growth is bounded by the refresh budget and the headroom checks above.
- Tests: `src/repos/oh-my-pi/packages/coding-agent/test/compaction-speculation.test.ts:279-336` (applies after append-only growth), `:338-368` (rewound prefix invalidates), `:514` (native history exceeds headroom), `:666` (reset discards), `:735` (manual clears), `:947-1056` (branch growth, custom messages, pending prompt).
- For native replay, `providerReplayThroughEntryId` records the snapshot leaf, not the commit position: `docs/compaction.md:345`.

**Docs versus code.**
- `docs/compaction.md:518` says refresh happens when "context grows past keepRecentTokens". The code uses `max(keepRecentTokens, 8192)` and exempts Anthropic native results (`session-maintenance.ts:2254-2258`).
- `docs/compaction.md:507` says non-shrinking candidates are rejected before commit. This was not traced in the commit path.

**Discard rate, cost and latency numbers.** None found. The searches covered `packages/coding-agent/CHANGELOG.md` (no entries about async or speculative compaction), `docs/compaction.md`, `docs/settings.md:792`, `docs/handoff-generation-pipeline.md:121`, the `coding-agent/bench` directory, and the tests. The docs say the design "hid[es] summarization latency" (`docs/compaction.md:518`) without a number. The `packages/agent` speculation code is speculative tool execution, not compaction (`packages/agent/src/speculative-execution.ts`).

## Q3. Does changing tool_choice break the Anthropic prompt cache?

### (a) Anthropic documentation (platform.claude.com, fetched via the docs.claude.com redirect)

Quoted fragments are short; the page itself is long and was read in part only (see gaps).

- **Hierarchy.** Quote: "the cache follows the hierarchy: `tools` → `system` → `messages`." Changes at a level invalidate that level and all later ones. Section "What invalidates the cache".
- **Tool definitions.** Table row, all three flags off: "invalidates the entire cache".
- **Tool choice.** Row with flags on for the first two columns and off for the third: "Changes to the `tool_choice` parameter only affect message blocks".
- **Images.** Row: adding or removing images "affects message blocks".
- **Thinking parameters.** Row: the configuration "is rendered into the prompt, so changing it always invalidates message blocks", and on some models "tool and system caches are also invalidated".
- **System prompt.** No dedicated row. The closest rows are the web-search and citations toggles, which "modif[y] the system prompt". A mid-conversation system message is an alternative that keeps the cached prefix.
- **Breakpoints.** "up to 4 cache breakpoints". The automatic breakpoint uses one slot. Four explicit breakpoints plus automatic gives a 400.
- **Lookback.** "The lookback window is 20 blocks." Runs of consecutive `tool_use` blocks, or of `tool_result` blocks, count as one position.
- **Minimum cacheable length.** Shorter prompts are not cached. The listed minimums include 512 tokens for Claude Haiku 5.5, Opus 5.5, Sonnet 5.5, Fable 5 and Mythos 5. 1,024 for Opus 4.8, Sonnet 5, Sonnet 4.6. 2,048 for Opus 4.7. 4,096 for Haiku 4.5, Opus 4.5 and 4.6.
- **TTL and multipliers.** Default 5-minute lifetime, "refreshed for no additional cost" on use. A 1-hour option. Writes at 1.25 times base input for 5 minutes and 2 times for 1 hour. Reads at 0.1 times, except 0.025 times on Fable 5.1 and Mythos 5.1, and 0.05 times on Opus 5.5 and Sonnet 5.5. Longer-TTL entries must come before shorter ones.
- Column headers were not returned with the table. Reading the three flags as tools, system and messages is my inference from the row text.

### (b) oh-my-pi Anthropic wire and pi-cached-compaction

**What goes on the Anthropic wire. Verified in code.**
- A string `toolChoice` becomes `tool_choice: {type}`, and a named one becomes `{type:"tool", name}`: `src/repos/oh-my-pi/packages/ai/src/providers/anthropic.ts:5873-5881`.
- For a compaction request, or a model without forced-choice support, `any` and `tool` are downgraded to `auto`: `anthropic.ts:5887-5896`. Native remote compaction does the same in `stripCompactionIncompatibleParams`, `anthropic.ts:4589-4597`, called at `:2741`.
- The Bedrock compaction path deletes `toolChoice`: `anthropic.ts:5946`.
- A forced choice (`any` or `tool`) also deletes `thinking`: `anthropic.ts:4605-4614`, called at `:5900`.
- Who sets it: the handoff summary sets `toolChoice: "none"` (`src/repos/oh-my-pi/packages/agent/src/compaction/compaction.ts:1163-1168`). It retries once with `auto` when a 400 says tool_choice is unsupported (`compaction.ts:1175-1181`, predicate at `:688-691`).
- So on Anthropic, the handoff request puts `tool_choice: {type: "none"}` on the wire. The generic summary path passes `tools` but sets no `toolChoice` in that file (`compaction.ts:1773`, `1902-1965`; `toolChoice` appears only at lines 1096-1179). I did not trace an end-to-end default.

**What pi-cached-compaction measured. Verified in its docs and code.**
- `tool_choice: "none"` on GPT through opencode-go: the summary "read exactly 72 fewer tokens from the cache every time" (`src/repos/pi-cached-compaction/docs/live-tests.md:82`, `:92`).
- Grok through opencode-go: setting it "cut the cache off after the tool definitions (62–69% instead of 90%)" (`live-tests.md:92`).
- The extension sets `tool_choice: "none"` only for `openai` on the `openai-responses` API: `src/repos/pi-cached-compaction/index.ts:66`, `:335-349`.
- Anthropic: the live-tests Claude runs (Haiku 5.5 through opencode-go, 86% and 87%; Opus through the bridge, 96%) do not change `tool_choice` (`live-tests.md:13`, `:58-60`). No Anthropic `tool_choice` measurement exists in the repo.
- The only Anthropic claim is in README: "Elsewhere changing it costs cache (on Anthropic it drops the message cache)": `src/repos/pi-cached-compaction/README.md:200`. This matches the Anthropic doc row, but it is not measured here.
- `tests/cached-request.test.ts:112-118` tests the comparator's treatment of `tool_choice`. It is a unit test, not a cache measurement.

## Implications for a background summary on the warm prefix, swapped in at a turn boundary

- **Anchor the swap to an entry id and check ordering, not a recomputed cut.** Pi's rule (`inbox.ts:155-157`) is the minimal correct check. Add omp's branch checks (`session-maintenance.ts:2485-2495`): snapshot leaf still on the active path, no compaction or reset after it. A newer head makes the summary worthless, and it has still been paid for (`docs/spec.md:6241-6242`).
- **Budget the verbatim tail at apply time.** Entries appended during the summary stay verbatim after `firstKept`. Use omp's refresh budget and headroom checks (`session-maintenance.ts:2254-2257`, `:2521-2549`) so a summary that no longer frees enough room is refreshed or discarded.
- **Keep the warm prefix byte-identical for the background request.** Same `tools` array, same system prompt, same thinking configuration, same message blocks, with only a trailing instruction appended. Pi's durable summarizer does the opposite: no tools, a freshly serialized transcript, and `cacheRetention: "none"` (`compaction.ts:170-187`). By the Anthropic rules quoted above, removing tools invalidates the whole cache, so pi's summary cannot read the warm prefix. This is inferred from the doc, not measured.
- **Do not treat `tool_choice: "none"` as cache-neutral on Anthropic.** The doc says a `tool_choice` change affects message blocks, so the warm message prefix is lost even though tools and system survive. Omp's handoff does this (`compaction.ts:1167`, `anthropic.ts:5873-5875`). Forced choices also drop thinking (`anthropic.ts:4605-4614`), which busts message blocks as well. Measure on Anthropic before relying on it, using pi-cached-compaction's live-test harness.
- **Mind the 5-minute TTL and the 20-block lookback.** A summary started near the threshold can outlive the cache before it is applied. pi-cached-compaction's answer is to run before expiry (`live-tests.md`, README "Compacting before the cache expires"). Also keep the summary's appended blocks within 20 positions of a breakpoint, or the hit is lost.
- **Gate the start.** Each speculation that is later discarded still costs a summarization. Use omp's band and gates (`session-maintenance.ts:2233-2270`) and pi's single-compaction guard (`generation.ts:248`) to avoid starting a second background summary.

## Gaps and limits

- No discard-rate, cost or latency numbers for oh-my-pi compaction speculation exist anywhere searched.
- No Anthropic measurement of `tool_choice` and cache hits exists in the repo. The Anthropic claim rests on the docs.
- The Anthropic page was read to character 100,000 of 165,860 (the remainder is mostly the pricing table). Column headers of the invalidation table were not returned.
- Pi's equal-head case, and whether a blocking compaction can race a newer head, were not tested or traced.
- The oh-my-pi commit path's "non-shrinking candidates rejected" claim (`docs/compaction.md:507`) was not traced.
