# R1: review of the Pi family (E01 pi, E02 pi extensions, E03 oh-my-pi, E04 snapcompact)

Reviewer R1. Paths are relative to `references/compaction/` (ROOT) unless prefixed. `PI` = `src/repos/pi/packages/coding-agent/src/core`. Verdict marks: ✔ verified, ✘ wrong, ~ partly, ? unverifiable. Everything below was re-read in the primary source, not taken from the reports. Sections are appended as the review proceeds; a section marked DRAFT is incomplete.

Summary line per report (details below):
- E01 (Pi): accurate; no mechanism claim was wrong. Missed: tool-call arguments and `bashExecution` output are not truncated in the summarizer input; Pi has a cost-gated cache warmer; the blog's quoted prompt is the branch prompt, not the compaction prompt.
- E02 (pi-cached-compaction, omp-optchat): mechanisms accurate. HANDOFF misreads two eval numbers (they compare recall-tool variants, not OptChat vs plain compaction); the "merges at the view head" inference is imprecise; the omp-optchat 128 KB view does derive from Taelin's spec (UniiChat), independently implemented.
- E03 (oh-my-pi): accurate; handoff-before-shake confirmed (with a reachability qualifier); omp fixes Pi's summarizer-overflow hole; omp handoff lacks pi-cached's boundary marker and prefix proof and uses `tool_choice: none` everywhere.
- E04 (snapcompact): accurate; the blog's own primary table shows images costing more than text for 3 of 4 models, and the CHANGELOG supersedes the blog's headline configs for code-like content.

---

## 1. R1 on E01 (Pi, `src/repos/pi`)

### 1.1 Verification table

| # | Claim in E01 | Verdict | Evidence (primary source) |
|---|---|---|---|
| 1 | Defaults `reserveTokens 16384`, `keepRecentTokens 20000`, `enabled: true` | ✔ | `PI/compaction/compaction.ts:126-130` |
| 2 | Trigger: `contextTokens > contextWindow - reserveTokens` | ✔ | `compaction.ts:267-270` |
| 3 | `estimateTokens` is `ceil(chars/4)` per role; thinking counted; image = 4800 chars | ✔ | `compaction.ts:298-349` (read; thinking counted at the `assistant` case). Image constant in `ai/src/utils/estimate.ts:16` |
| 4 | Second estimator 3.5 chars/token exists (`ai/estimate.ts`) | ✔ | `src/repos/pi/packages/ai/src/utils/estimate.ts:15` |
| 5 | Usage anchor valid only if newer than latest compaction/context_edit; else re-estimate | ✔ | `compaction.ts:227-262` and `agent-session.ts:3028-3040` (the guard `assistantIsFromBeforeCompaction`) |
| 6 | Check sites: before next assistant response after a tool batch (T1) | ✔ | `agent-session.ts:776-785` (`_compactBeforeNextAssistantResponse`), `:898-906` |
| 7 | Overflow: explicit error, one compact-and-retry, bounded by `_overflowRecoveryAttempted` | ✔ | `agent-session.ts:3084-3112`; flag set at 3107, reset at 1123 and 1174 |
| 8 | Silent overflow (success but usage > window): compact, no retry | ✔ | `agent-session.ts:3078-3082` (`willRetry = stopReason !== "stop"`) |
| 9 | Recoverable `length` stop → one compact-and-retry | ✔ | `src/repos/pi/packages/ai/src/utils/overflow.ts:186-188`; `agent-session.ts:3073-3074` |
| 10 | Cut = walk back from newest summing chars/4 until >= keepRecentTokens; cut at first valid cut point >= crossing entry; toolResult never a cut point | ✔ | `compaction.ts:804-816` (`cutPoints.find(c => c >= i)`), `isCutPointMessage` at 351-364 |
| 11 | Tail may be smaller than the budget (cut snaps forward) | ✔ | same lines; a snap-forward only removes tokens from the tail |
| 12 | Split turn: `[turnStart, cut)` summarized separately, merged with `---\n\n**Turn Context (split turn):**` | ✔ | `compaction.ts:850-856`, `:980-1019` (merge string at 1018) |
| 13 | Previous summary passed in `<previous-summary>`; update prompt says "If something is no longer relevant, you may remove it" | ✔ | `compaction.ts:714-729`, `:546` |
| 14 | Previous kept tail is re-summarized on the next compaction | ✔ | `prepareCompaction` sets `boundaryStart = prevCompactionIndex + 1`, which is the first entry of the old kept tail (`compaction.ts:867-882`) |
| 15 | Summarizer request: standalone, `cacheRetention: "none"`, fresh session id unless caller supplies one | ✔ (nuance) | `compaction.ts:628-632`: `sessionId: options.sessionId ?? uuidv7()`. `_runDefaultCompaction` passes `undefined` (`agent-session.ts:2809`), so in practice always fresh. Not the warm session id: that is exactly why Pi cannot hit the cache it just wrote |
| 16 | Summary uses the session's current model, no cheaper model without an extension | ✔ | `agent-session.ts:572-609` (`_getSummarizationRequestAuth` resolves the selected model only) |
| 17 | No `maxTokens` set; relies on provider clamp (#9512) | ✔ | `compaction.ts:640-690`: `_reserveTokens` unused, comment "summaries use the model's output limit (#9512)" |
| 18 | Guards: `length` stop or error rejected; tool-call in summary rejected | ✔ | `compaction.ts:683-690` (`getSummarizationFailure`, "Summarization attempted to call a tool") |
| 19 | Serializer truncates each tool *result* to 2000 chars, thinking omitted | ✔ (but see 1.3 for what it does not truncate) | `PI/compaction/utils.ts:93-104`, `:114-118`, `:146-149` |
| 20 | File ops tracked from `read`/`write`/`edit` tool calls; carried forward through `details` (not through the summary text) | ✔ | `compaction.ts:60-88` (`extractFileOperations` merges `prevCompaction.details` unless `fromHook`) |
| 21 | Weakness 9: file blocks may duplicate across rounds because the summary text carries `<read-files>` blocks and is fed back as `<previous-summary>` | ✔ (plausible, untested) | `compaction.ts:1043-1044` appends blocks to the stored summary; `:726-728` feeds the stored summary back. Details-based lists are the authoritative copy, so duplication is cosmetic |
| 22 | Projection = `[compaction (+system snapshot), raw from firstKeptEntryId, entries after]`, newest compaction only; nothing deleted | ✔ | `PI/session-manager.ts:476-512`, `appendCompaction` at 1271-1297 |
| 23 | Compaction summary reaches the model as a *user* message with prefix/suffix | ✔ | `PI/messages.ts:11-24`, `:176-183` |
| 24 | Extension `firstKeptEntryId` not validated; wrong id drops all pre-compaction raw context | ✔ | `session-manager.ts:499-509` (`foundFirstKept` never set → loop pushes nothing) |
| 25 | `findCutPoint` (raw) is not used by `prepareCompaction` | ✔ | `compaction.ts:859-885` calls `findProjectedCutPoint` only |
| 26 | Tool truncation: read 2000 lines/50 KB head; bash 2000 lines/50 KB tail with temp file; grep 100 matches/500 chars/line; find 1000 | ✔ | `tools/truncate.ts:11-13`; `bash.ts:255,352`; `read.ts:96,182-192`; `grep.ts:41,78`; `find.ts:41` |
| 27 | Branch summaries silently drop oldest entries over budget (`contextWindow - 16384`, default window 128000) | ✔ | `branch-summarization.ts:305-316` (exact: `contextWindow = model.contextWindow || 128000`), `:221-246` (summary entries get a 90% exception) |
| 28 | Context edits (`context_edit` null/replace) are the append-only masking primitive; used for failed attempts | ✔ | `session-manager.ts:519-540`; `agent-session.ts:1239-1272` (`_omitRecoveryAttempt` also omits paired tool results, #11227), `:3851-3852` |
| 29 | Durable harness has `backgroundTokens` and blocking vs background compaction | ✔ | `src/repos/pi/packages/durable/src/harness/generation.ts:441-459` (`thresholdCompaction`: `blocking` above `window - reserve`, `background` above `blocking - backgroundTokens`, only if a cut exists), `compaction.ts:249-260` (background unless manual). Same ~32k pre-threshold band as omp's speculation lead |
| 30 | Blog: "Pi checks for auto-compaction after a turn ends" | ✘ (blog stale) | E01 C9 is right: threshold is also checked mid-run (`agent-session.ts:898-906`) and the docs say so (`PI/../docs/compaction.md`, "During a multi-turn agent run, Pi checks ... after tools finish") |
| 31 | Blog quotes the user prompt as "a structured summary of this conversation branch for context when returning later" | ✘ (not flagged by E01) | That sentence is the *branch* prompt P6 (`branch-summarization.ts:260`), not the compaction prompt P2 (`compaction.ts:507`: "Create a structured context checkpoint summary that another LLM will use to continue the work"). The blog's pinned commit `47610217` may have had different text; either way the blog text does not match HEAD. Do not cite the blog for the prompt |
| 32 | HANDOFF early finding: "summary input uncapped" | ✔ | No chunking or window check anywhere in `compaction.ts` (rg `contextWindow` in the compaction dir hits only `shouldCompact`). The only caps: tool results 2000 chars each |
| 33 | HANDOFF: "checked between tool batches" | ✔ | T1 above |
| 34 | HANDOFF: "bash edits invisible" to file lists | ✔ | `utils.ts:47-61` tracks tool names read/write/edit only |

### 1.2 Corrections

1. Blog prompt quote (row 31) is the branch prompt. Use the code (P2/P3), not the blog.
2. (Checked, no correction needed.) E01 says the kept tail can be smaller or larger than 20k. Confirmed, with the exact mechanism: the cut is the first cut point `>= i` (crossing entry). Tail is smaller than budget when the crossing entry is not itself a cut point (snap forward); tail is larger when the crossing entry is a cut point (tail = accumulated >= budget, unbounded if that entry is huge) or when no cut point exists at or after `i` and the code falls back to the *last* cut point, which lies before `i` (`compaction.ts:811-813`), e.g. history ending `[assistant(tool call), toolResult(huge)]` keeps both whole. Nothing shrinks an oversized tail entry (E01 weakness 3 stands).

### 1.3 Additions (gaps in E01)

A1. **Tool-call arguments and `[Assistant]` text are not truncated in the summarizer input.** `serializeConversation` renders `name(k=JSON.stringify(v), ...)` for every tool call with no cap (`PI/compaction/utils.ts:125-137`). Only `[Tool result]` is cut to 2000 chars. For a coding agent, `write`/`edit` calls carry the whole new file or the old/new strings. The summarizer therefore sees *every written line* but only 2000 chars of what was read. This is the opposite of what a summary needs (reads are re-obtainable from disk; a write's rationale is not). It also means the summary-call input can be far larger than the tool-result cap suggests. E01 M14 says "tool result tails cut", which is accurate but incomplete.
A2. **`bashExecution` (user `!` commands) output is not truncated** in the summarizer input, because `convertToLlm` rewrites it to a plain `user` message (`PI/messages.ts:148-157`) and the serializer only truncates the `toolResult` role. Same for `custom` messages. Minor for the agent's own `bash` tool (that is a toolResult), real for user-initiated `!` commands.
A3. **Prompt-cache warmer.** `PI/cache-warmer.ts` (453 lines) + settings `cacheWarming: off | streaming | idle` (`settings-manager.ts:54`). It re-sends the last real request with a 1-token output cap to refresh the cache entry at `min(0.9*TTL, TTL-10s)` (`cache-warmer.ts:28-31`), only when `P(continuation) * missCost - warmCost >= $0.05` (`:15`, `:94-110`), `IDLE_CONTINUATION_PROBABILITY = 0.15` "measured from our own usage" (`:21-24`), max age 60 min streaming / 30 min idle (`:14-18`). It refuses to replay when Anthropic budget-thinking would change the cache key (`isReplayable`, `:50-62`). This is a worked example of a cost-model-gated keep-alive, directly relevant to priority 2 and to the "summarize in place on warm cache" trick (the warm entry is exactly what the in-place summary would reuse). E01 listed the file as "not got to".
A4. **Compaction entries snapshot the system message** (E01 M17 has this) and, importantly, the replay order is `[systemMessage, summary]` placed at index 0 of the projection. So the summary always sits at the *head* of the conversation, immediately after the system prompt. Consequence for cache: every compaction invalidates the *entire* conversation portion of the cache, not only the tail (the whole `[summary][kept tail]` must be re-written once at cache-write price). With a 20k tail plus summary this is cheap on Pi's scale (~25-30k tokens); it would be expensive with a large kept tail.
A5. **Trigger uses `contextWindow - 16384`**, i.e. at ~92% of a 200k window, ~98% of a 1M window. There is no percentage trigger; this is why the E06 paper's "elide at 60%" tiers and deepseek's ~69% are far more conservative. At 1M windows Pi would compact at ~984k tokens and the summary call would carry up to ~960k tokens of input.
A6. **The summary call is not size-checked against the summarizer's own window.** If the session model is changed to a smaller model (model switching is allowed) the pre-cut history can exceed the new window; summary fails with overflow; `_overflowRecoveryAttempted` handling is for the main request, not the summarizer. E01 weakness 2 is correct; add this concrete trigger (model downgrade, plus A1).

### 1.4 Judgement (Pi base)

Ordered by the priority list.

| Idea | Verdict | Reason |
|---|---|---|
| Append-only tree store; context = projection; compaction = node with `firstKeptEntryId` | **adopt** | This is "lossy view, lossless store" in its simplest form (priority 1). Recovery is by branch navigation only; we need a model- or harness-addressable recovery path on top (Pi has none; see Cross-source notes) |
| `context_edit` (omit/replace by target id) as append-only masking primitive | **adopt** | Gives us observation masking and failed-attempt hiding without touching the store. Works against prompt cache if it edits entries before the cache point (A4), so edits should only be applied at a compaction boundary |
| Cut on turn-like messages, never at a toolResult; split-turn summary | **adopt** | Coding turns are long (50 tool calls); a naive cut mid-turn loses the task framing. The durable harness `isCandidate` (never cut between a call and its results even with interleaved users) is the stricter rule and should be the one we use |
| Provider-usage-anchored token count with invalidation after compaction | **adopt** | Cheap, accurate; avoids re-trigger loop |
| Threshold `window - 16k` | **skip** | Priority 1 and 4: fills the window just because it is there (Round 2 Q6 says do not). Use a working-set budget |
| Single-shot summary of everything before the cut, iteratively re-summarizing the old summary | **adapt** | Simple, cache-unfriendly, and the summary-of-summary compounds loss ("you may remove it", `compaction.ts:546`). If used, keep goals/constraints/user messages out of the rewrite path (anchor them) |
| Structured summary schema (Goal / Constraints / Progress / Decisions / Next / Critical Context) | **adapt** | Good fixed skeleton for a rolling note; add an explicit "verbatim anchors" slot, since "Critical Context" is the only place exact strings survive |
| Standalone summarizer (no cache, fresh id) | **skip** | Pays full input price for ~the whole window every time; pi-cached-compaction exists because of this |
| Tool-result 2000-char cut in the summarizer input | **adapt** | Right instinct (reads are re-obtainable), wrong asymmetry (see A1): cap tool-call args too, but keep a hash/pointer into the store |
| File-op ledger in structured `details` (not only in text) | **adopt** | Deterministic, no LLM, survives iterations; extend to bash-detected writes |
| Cache warmer with expected-savings gate | **adapt** | Only matters for interactive idle gaps. Cheap to specify; the model is the contribution, constants are Pi's |
| Overflow recovery: omit failed attempt, compact, retry once | **adopt** | Mandatory safety net regardless of the main design |
| Extension hook `session_before_compact` | **adopt (as an internal seam)** | Lets the summarizer be swapped (cheap model, in-place, handoff) without forking the loop. Fix its sharp edges (unvalidated `firstKeptEntryId`, `{}` overwrite) |

Counterproductive combinations flagged: (a) `context_edit` masking applied *before* the cache point while also wanting the prefix to stay stable (do masks only at compaction, as one cache rewrite); (b) "summary at head of conversation" + "large kept tail": every compaction re-writes tail at 1.25x cache-write price.

---

## 2. R1 on E02 (pi-cached-compaction, omp-optchat, OptMem hits)

### 2.1 Verification table

`PCC` = `src/repos/pi-cached-compaction`; `OC` = `src/repos/omp-optchat`.

| # | Claim in E02 | Verdict | Evidence |
|---|---|---|---|
| A1 | Summary is requested as the next turn of the live conversation: `sent = [...transcript, ...trailing, instruction]`; system prompt and tools are not in the call's context but are copied from the captured payload | ✔ | `PCC/index.ts:339-352` (`sent`, `streamSimple`), `PCC/cached-request.ts:121-134` (`summaryPayload` copies every payload field the host dropped, then `prefixMismatch`) |
| A2 | Prefix is verified and a mismatch throws before any network I/O, then falls back to Pi | ✔ | `PCC/index.ts:352-357`, `fallBack` at 296-300. Pi calls `onPayload` before the request: `src/repos/pi/packages/ai/src/api/anthropic-messages.ts:654-657` |
| A3 | `maxTokens = min(0.8*reserveTokens, model.maxTokens)` (13,107 at defaults); a `length` stop falls back | ✔ | `PCC/index.ts:345-346`, `:385` |
| A4 | `tool_choice: none` only on OpenAI Responses | ✔ | `PCC/index.ts:63-66`, `:334`. E02 reports the 72-token cost but misses the worse measurement in `PCC/docs/live-tests.md` section "tool_choice": on Grok through opencode-go `tool_choice: none` cut the cache after the tool definitions (62-69% hit instead of 90%) |
| A5 | Compact-before-expiry: idle, auto-compaction on, context >= `minContextTokens` (140k), fires 20 s before expiry, relabelled "expiry" | ✔ | `PCC/index.ts:61` (`EXPIRY_LEAD_MS`), `:148-182`, `:288-290`; `PCC/config.ts:12` |
| A6 | Default retention "long"; sets `PI_CACHE_RETENTION=long` process-wide for interactive sessions; 1 h write costs 2x vs 1.25x | ✔ | `PCC/config.ts:12`; `PCC/index.ts:80-92`; `PCC/README.md:116`; Pi side `anthropic-messages.ts:75-99` |
| A7 | Expiry derived from usage tiers, declared model lifetime, OpenAI 30-min minimum. E02 follow-up: who writes `cache_warm` usage entries? | ✔ + answered | `PCC/cache-state.ts:23-53`. The writer is **Pi's own cache warmer**: `src/repos/pi/packages/coding-agent/src/core/cache-warmer.ts:343`; read in `cache-stats.ts:120`. PCC's countdown therefore depends on Pi's warmer entries |
| A8 | Pi ignores a hook-made compaction's `details`, so PCC merges file lists itself | ✔ | `src/repos/pi/.../compaction/compaction.ts:60-70` (`!prevCompaction.fromHook`); `PCC/cached-request.ts:235-251` |
| A9 | Instruction P1 (with `<kept-start>` quoting) verbatim | ✔ (first and last paragraphs spot-checked) | `PCC/cached-request.ts:176-217` |
| A10 | $0.19 vs ~$1.40, 99% from cache, 667k Opus session | ~ | Arithmetic is consistent: 665,973 read x $0.20/M = $0.133, 2,598 out x $20/M = $0.052, ~1.1k uncached = ~$0.19; Pi side 328k x $4/M = $1.31 + output (`PCC/docs/live-tests.md:113-119`). But the session was **replayed through pi-claude-bridge on Claude Code's cache with dollars recomputed**, Pi's side is the card's own *estimate* (README says 2-12% high), one sample. And 667k is far above where Pi compacts a 200k model; README:166-167 concedes Pi is cheaper on small sessions |
| A11 | Summary sees all tool output; Pi cuts 61% | ✔ mechanism, ~ magnitude | Pi: `utils.ts:93-104`; PCC sends the whole transcript (`index.ts:340`). 61% and 35-57% are from the author's private sessions (README:18) |
| B1 | OptChat never summarizes at host compaction; answers with a fixed marker; may move the cut to the open turn's first message | ✔ | `OC/src/index.ts:1662-1730`; `OC/src/prompts.ts:61-68`; `OC/CHANGELOG.md` 0.12.0 (line 53) and 0.13.3 (line 16: a huge open turn made the marker compaction free too little, cut now stands inside the turn when the turn is most of the drop) |
| B2 | View 128,000 B upper / 64,000 B target; compactor view 32,000 / 16,000; node 512 B; jobs 8; tries 5; tool cap 30,000 chars; model `@smol` | ✔ | `OC/src/config.ts:8-25`; `OC/src/memory.ts:490-498` |
| B3 | Merge rule: oldest-due adjacent sibling pair; merges repeat until view <= target; merge is never undone | ✔ | `OC/src/memory.ts:812-838` (`coarsen`), `commit` 855-884 (latch `compacting` until <= target) |
| B3b | "Age-ordered merges start at the view head, likely rewrite most of the cached view" (E02 B8.2, HANDOFF) | ~ | The pair merged is the one with the largest *relative* age, `(end - lastMessage)/width` (`memory.ts:821-826`), not the head by rule. The real invariant is UniiChat's: "a view changes only at its end between batches" (`uniichat/Memory.ts:28-37`): the view is append-only between batches, and a batch rewrites from its first merged line. Author's own loopback measurement (`OC/CHANGELOG.md:51`): the turn-start request shares 92% of bytes with the previous turn's last request "except when the view coarsens, which rewrites the view", and this "does not explain the live 38-55% turn-start cache reads". Direction confirmed, magnitude unexplained |
| B4 | Turn waits up to 25 s for every admitted node to be built; else the turn is refused, message stays logged unanswered | ✔ | `OC/src/index.ts:124`, `:1482-1527`. Stall risk (priority 3) stands |
| B5 | In-turn growth unbounded: a 330k-token tool-heavy turn was 88% open-turn messages | ✔ | `OC/CHANGELOG.md:51`. Decisive for autonomous runs: the apparatus acts at turn boundaries; inside a long autonomous turn only the 30k-char tool cap and the host's marker compaction apply |
| B6 | Compressor prompt priorities: user words > lasting effects > findings > tool steps; "name a minor item in a word or two rather than drop it" | ✔ | `OC/src/prompts.ts:26-39` |
| B7 | Evals "116/180 vs 61/180; 65/96 vs 21/96" (HANDOFF early finding, E02 C5/C6) | ~ **misattributed** | Both compare *variants of the `chat_recall` tool* (relevance scan vs previous recall: `OC/CHANGELOG.md:98`; raw-log seeding vs none: `:126`). They are not OptChat versus plain compaction. The only whole-system comparison is `OC/README.md:315-323`: 160 records of 4 KB, 200k window, 8 questions per seed, 3 seeds: ON 8/8, 8/8, 8/8 correct and grounded at $1.10-1.18; OFF 1/8, 7/8, 8/8 correct (grounded 1/8, 7/8, 2/8) at $0.05-0.56. Synthetic, n=8, no intervals. When history fits, ON costs $0.13-0.20 more (`README.md:305-313`) |
| B8 | Offline retrieval check: summary navigation found 3/12 and 5/12 planted facts, `chat_search` 12/12 | ✔ and understated | `OC/CHANGELOG.md:155`. Fake summarizer and judge, so mechanics only, but it is the only direct evidence in the family on "does hierarchical summary lose old facts": the tree lost the topic of 7/12 and 9/12; exact search over the lossless log recovered all |
| B9 | Audit: 361 cold compressor rebuilds (3.6% of calls) were 40% of $311 spend | ✔ | `OC/CHANGELOG.md:45`. About 10,000 compressor calls; background compression is not cheap and cold-cache calls dominate it |
| B10 | Does omp-optchat's 128 KB view derive from uniichat? (HANDOFF open question) | ✔ answered | Both implement Taelin's OptChat/UniiChat spec: `OC/README.md:3,352` ("Design and compression prompt: Victor Taelin"), `OC/docs/design/optchat-jev.md` constants table with a "Spec reference" column (128,000 B VIEW, 512 B NODE); `uniichat/README.md:17-30` ("a view of the whole chat, up to 128 KB"), `uniichat/Memory.ts:28-37`. omp-optchat is an independent OMP re-implementation of the same spec, not a copy of uniichat code; its sawtooth (merge to half) matches uniichat's "down to half" |
| C | OptMem appears only in Ori-Mnemos; no OptMem source in ROOT | ✔ | `rg -i optmem src` reproduces 7 lines: `Ori-Mnemos/src/core/indexstore.ts:21`; `docs/wake-nap-design.md:5,6,22,36,75,82`. Added: `uniichat/Memory.ts` has `Memory.cover(view, id)` (865-892) and tiles the chat with parts under an age/width rule; Ori's "keep a block whole iff size <= alpha * age" (`wake-nap-design.md:38`) is the same family. It is plausible that OptMem's `_cover` is this tiling; unverifiable for remark 1 |

### 2.2 Corrections

1. HANDOFF "Evals exist ... (116/180 vs 61/180; 65/96 vs 21/96)" reads as evidence for OptChat compaction. It is evidence for two retrieval-tool tweaks (B7). Cite README:315-323 (n=8) for the system-level result.
2. E02 B8.2 "merges start at the view head" is imprecise (B3b).
3. E02 gives `tool_choice: none` as a 72-token cost; the same doc records a cache cut after the tool block on another provider. Matters for omp (section 3).
4. All other E02 mechanism claims I checked held.

### 2.3 Additions (E02 gaps)

PCC-add 1. **What pi-cached-compaction does not fix.** It changes only the summary request. After compaction Pi still rebuilds the context as `[system][summary][kept tail]`, a new prefix, so the next request writes summary plus ~20k tail fresh. PCC's own README says "your next message rewrites a summary-sized context" (lines 100-104). Per compaction event the cost is: summary call (cheap read) plus one cache write of the new working set. Any design that shrinks the head pays that write; the lever is the size of the post-compaction working set.
PCC-add 2. **Boundary leakage is a real failure mode of summarize-in-place.** The request contains the kept tail too, so the model may summarize or claim as done work that is still in the verbatim tail. PCC solved it with `<kept-start>` quoting and reports leaks 6/6 (old wording) to 0/6 (`PCC/docs/live-tests.md:45-55`; n=6, weak, but the failure is structural). Whatever we build on "summarize on the warm prefix" needs an explicit cut marker. omp's handoff has none (section 3).
PCC-add 3. **Cache-lifetime economics.** PCC picks the 1 h tier for interactive use because a 5-minute entry "expires during most breaks", and notes that moving a cache up a tier requires rewriting it, so "5 min while working, 1 h when idle" costs more than 1 h from the start (`live-tests.md` cache-tier section). At the doc's Opus 5.5 prices ($4/M in, $0.20/M read, 2x write at 1 h, `live-tests.md:113-119`) a cold restart costs $5.33 at 667k and ~$1.12 at 140k (my arithmetic). For interactive steering this idle rewrite is a larger cost than the compaction call.
OC-add 1. **Provenance corruption by the summarizer is measured.** "Since 0.10.3, 6 leaves and 44 merges had carried a false `user:` tag" and "the compressor had invented finding:/decision: labels on up to 26% of a store's lines" (`OC/CHANGELOG.md:41-42`). The fix was code-owned kind labels plus rejection of false user attribution. Any LLM-written tier needs code-owned provenance.
OC-add 2. **Real-world judge accuracy on standing rules is weak:** 10 of 52 real trials vs 70 of 74 synthetic (`OC/CHANGELOG.md:117`). The "models are good at valuing text" bet (user remark 2) is not supported by this family's own real-data result, though that is a rule-detection task, not a drop-risk task.
OC-add 3. **The side-call-on-live-prefix pattern appears four times independently**: PCC, omp handoff, omp-optchat's compactor (`uniichat/Memory.ts:12-14` "with the same system prompt (`share`)... no tools, and its own view"; `OC/CHANGELOG.md` 0.13.0 "compressor cache anchor"), and uniichat. It is the field's consensus answer to "summary calls re-bill the whole prefix".

### 2.4 Verdicts (E02 sources)

| Idea | Verdict | Reason (priority) |
|---|---|---|
| Summarize on the warm prefix, explicit cut marker, fail-closed prefix proof, standalone fallback | **adopt** as an optional accelerator, fallback mandatory | (2) cuts the compaction event cost roughly in half (cross-source notes); (1) summarizer sees full tool output; (4) fallback keeps it robust. Valid only while the cache is warm and the provider keeps tools and tool_choice out of the key |
| Compact-before-expiry (idle + size + cache lifetime gates) | **adopt** for interactive | (2) converts a certain cold rewrite into a smaller one; (3) invisible because idle. omp has the same timer (omp 18.12.2, 2026-10-18, predates PCC 0.1.0, 2026-10-22) |
| Global switch to the 1 h tier | **adapt** | Per-session policy from expected gaps; it doubles the write price of every write |
| File-list ledger in structured details, stripped from model text | **adopt** | deterministic, survives any summarizer (also E01) |
| Per-message summary tree + `zoom` as the primary context (OptChat/UniiChat) | **skip as primary; adapt parts** | Fails autonomous workload (in-turn growth unbounded), up to 25 s settle stall (3), compressor spend not small, real-data evidence absent. Adapt: range-addressed summary lines, exact-text search over the lossless log, code-owned provenance |
| Append-only-between-batches view (sawtooth) | **adapt** | The right cache shape for any rolling tier: one forced rewrite amortized over many turns. Thresholds in tokens per model, not bytes |
| Exact-text search over the lossless log as the recovery path | **adopt** | The only measured recovery result in the family (12/12 vs 3-5/12). Local BM25 is allowed (Decisions 5) |
| Fixed-marker answer to host compaction | **skip** | Only coherent when a second system owns context |
| Judge-gated rules/prefetch | **adapt (rules only)** | Pin user rules outside the lossy path (Round 2 Q2/Q3); prefetch costs a judge call per turn |

Counterproductive combinations: (a) OptChat-style per-turn *replacement* of history x summarize-on-warm-prefix: the live prefix is no longer the conversation, PCC's proof never passes; choose one. (b) Background per-message summarizers x cache: cold rebuilds were 40% of spend; any background summarizer must share the live prefix or pay full input.

---

## 3. R1 on E03 (oh-my-pi core, mnemopi)

`OMP` = `src/repos/oh-my-pi/packages`. `CA` = `OMP/coding-agent/src/session`. `AG` = `OMP/agent/src/compaction`.

### 3.1 Verification table

| # | Claim in E03 | Verdict | Evidence |
|---|---|---|---|
| 1 | Default `methodOrder = remote, snapcompact, handoff, shake, soft`; first usable method wins | ✔ | `CA/compaction-methods.ts:45-51`; loop `CA/session-maintenance.ts:4925-4960` (`for index... isCompactionMethodUsable ... break`) |
| 2 | `handoff` usable for every reason except overflow; `shake` and `soft` always usable | ✔ | `CA/session-maintenance.ts:192-205` |
| 3 | **Handoff-before-shake (E03 follow-up 4):** a threshold pass on a model with no native route and no image input runs an LLM handoff; free `shake` is reached only if handoff is unusable or fails or leaves residual > 80% of threshold | ✔ confirmed | Shake branch only entered if `method === "shake"` (`session-maintenance.ts:4998-5015`), which requires every earlier method to be skipped; a handoff failure/guard miss resumes at `methodIndex + 1` (= shake). The code comment on the default list says "server-native first, portable summary last" (`compaction-methods.ts:44`); the order contradicts the stated intent of cheap-first. Severity: on vision models without native compaction snapcompact comes first, on native-capable models `remote` first, so shake is mostly a fallback tier in practice |
| 4 | Manual `/compact` honors only `remote`, `snapcompact`, `soft`; docs claim it honors the method order | ✔ | `CA/session-maintenance.ts:1249-1283`; docs `src/repos/oh-my-pi/docs/compaction.md:216` |
| 5 | Trigger = window - max(15% window, 16,384) (85% of 200k and of 1M); recovery band 0.8 of threshold; kept tail capped to the band | ✔ | `AG/compaction.ts:204-214, 330-336, 365-370`; keep cap claim not re-read (~) |
| 6 | `MAX_SUMMARY_TOKENS = 16,384` with the comment "at that size the model copies rather than compresses" | ✔ (rationale unmeasured) | `AG/compaction.ts:216-225` |
| 7 | Summarizer input is folded into windows when it exceeds `0.8*window - maxTokens - 16,384`; a single oversized message is clamped | ✔ **omp fixes Pi's uncapped-summary-input weakness** | `AG/compaction.ts:849-905` (`summaryInputBudgetTokens`, `clampConversationToBudget`, `planSummaryWindows`). E03 lists it (step 9) but does not note that this closes E01 weakness 2 |
| 8 | Soft path: tool results cut to 2,000 chars head-only; `useless` pairs dropped; handoff path sends untruncated live history | ✔ | `AG/utils.ts:209-218` (also escapes `</conversation>`/`</previous-summary>` in untrusted text, `:219-226`, which Pi lacks), `:231-290`; handoff `CA/session-handoff.ts:134-160` |
| 9 | Prune thresholds protect 40k tokens, min savings 20k, 50-token floor; superseded-read and useless elision | ✔ | `AG/pruning.ts:77-82`, `:125-135`, `:536-` |
| 10 | Pruning rewrites the session JSONL, so originals are unrecoverable, and the placeholder has no pointer | ✔ | `CA/session-maintenance.ts:700-737` (`rewriteEntries`), `AG/pruning.ts` `createPrunedNotice` => `[Output truncated - N tokens]`. **Directly violates "lossless store"**; the authors chose it deliberately so forks/resume rebuild the same prefix (`session-maintenance.ts:751-757`) |
| 11 | Cache guards for pruning: only when the suffix after the target is <= 8,000 tokens, or the session is idle > 90 min; Anthropic lookback 20 positions with 6 reserved | ✔ | `CA/session-maintenance.ts:308-324`; `AG/pruning.ts:62-75, 186-280` |
| 12 | Shake: auto protects newest 16k tokens, min savings 4k, fenced/XML blocks >= 400 tokens; manual 4k/0; originals to `artifact://` | ✔ | `AG/shake.ts:28-75`; placeholder `CA/session-maintenance.ts:1095-1099`. Without an artifact id the placeholder is a plain `[shaken ~N tokens]` and is irrecoverable |
| 13 | Speculative summary in band `[threshold - lead, threshold)`, lead = clamp(12.5% threshold, 8,192, 32,000); armed result discarded if the branch changed | ✔ | `CA/speculation-lead.ts:9-24`; `CA/session-maintenance.ts:2222-2262, 2360-2440, 5013-5090` (armed result committed with `firstKeptEntryId` from snapshot time) |
| 14 | Idle compaction timed ~5 s before the cache warmer's refresh, i.e. ~54 min on the 1 h tier | ✔ | `docs/compaction.md:142`; `coding-agent/CHANGELOG.md` 18.12.2 (line ~565, PR #16198/#16204). Predates pi-cached-compaction's 0.1.0 (2026-10-22) by four days |
| 15 | Handoff request built through the live pipeline with live prompt-cache key and a unique side session id | ✔ | `CA/session-handoff.ts:134-160` |
| 16 | Experimental notes mode: notebook <= 16,384 B, `new_context`, raw history at `history://current/full`, no summarizer | ✔ | `docs/compaction.md:154-201`; prompts as quoted |
| 17 | Anthropic breakpoint plan: tools, system, tail, plus decimation checkpoints every 15 user turns | ✔ | `OMP/ai/src/providers/anthropic.ts:4759-4850` (breakpoint priority list in the comment; `ANTHROPIC_DECIMATION_INTERVAL`) |
| 18 | Mnemopi: recall only on first turn; retention every 4 user turns; unconsolidated rows older than 24 h or beyond newest 1,000 are hard-deleted; sleep joins by regex shorthand, no LLM | ✔ | `coding-agent/src/mnemopi/state.ts:623-668`; `settings.ts:290`; `OMP/mnemopi/src/core/beam/store.ts:222-262`; consolidation `consolidate.ts:1073-1110` |
| 19 | No retrieval/compaction-quality evals in repo except snapcompact SQuAD | ✔ | Nothing found in `rg -il "eval|benchmark" OMP/mnemopi OMP/coding-agent/test`-style searches by E03; I found none either |
| 20 | Remote native lanes (OpenAI V1/V2, Anthropic `compact-2026-09-04`) | ~ | Constants confirmed (`V2_RETAINED_MESSAGE_TOKEN_BUDGET = 64_000`, `AG/compaction-v2-streaming.ts:46`; Anthropic `compaction: {type: "summarize"}` at `OMP/ai/src/providers/anthropic.ts:5830`). Replay semantics and the opaque payload were not re-read; provider-owned |

### 3.2 Corrections

1. E03 8.1 stands but needs the qualifier above (3): reachability depends on the model's capabilities.
2. E03 mechanism row 4 ("superseded-read pruning ... suffix <= 8k tokens, or idle past 90 min") is right; note that **this makes the per-turn pruners nearly inert in a warm session**: they may only touch results inside the last 8k tokens of context (plus whatever protectTokens spares). The substantial reclaim happens at compaction/shake. So the value of "prune" in omp is mostly the cold-cache flush, not steady-state savings.
3. E03 does not quantify handoff's summary size: `generateHandoffFromContext` sets **no `maxTokens`** (`AG/compaction.ts:1159-1192`; `CA/session-handoff.ts` has no `maxTokens`), unlike the soft path's 16,384 cap. The Stencil blog's own complaint ("agents waste precious context writing an unnecessarily detailed diary", `src/web/stencil-snapcompact.md`, "The Case Against Compaction") applies to omp's default handoff.

### 3.3 Head-to-head: omp handoff vs pi-cached-compaction (E03 follow-up 1, E02 D)

| Aspect | pi-cached-compaction | omp handoff | Consequence |
|---|---|---|---|
| Request = live prefix + one instruction | yes, captured bytes | yes, built through the same side-request pipeline | same idea, independent convergence |
| Byte-level proof before sending | **yes**, canonical-JSON diff, fail closed (`PCC/cached-request.ts:65-134`) | **no**; structural identity only. Uses the *base* system prompt, not the per-turn hook override (`session-handoff.ts` comment "Base system prompt, not a per-turn before_agent_start hook override"), so any per-turn prompt state silently changes the prefix | omp can silently pay a cold prefix; PCC cannot |
| Summary boundary | explicit `<kept-start>` quote so the summary stops at the host cut | **none**: the document is written from the whole live history, then committed with `firstKeptEntryId = preparation.firstKeptEntryId` (`session-maintenance.ts:2185-2214`), so the document and the verbatim tail overlap | duplicated tokens, and "done" claims for work that is in the kept tail |
| `tool_choice` | not sent except OpenAI (measured cache cuts elsewhere) | `toolChoice: "none"` on every provider, retried with `auto` on rejection (`AG/compaction.ts:1164-1182`) | untested cache hazard in omp: PCC measured a cache cut after the tool block on one provider; Anthropic is documented (outside ROOT; I did not verify in sources) to invalidate message-level cache on `tool_choice` changes. No omp measurement found (`rg handoff.*cache` in CHANGELOGs: nothing) |
| Session id / cache key | same session id as the live turn | unique `<sid>:side:<snowflake>` id plus the live `promptCacheKey` | omp's is the safer pattern for stateful OpenAI/Codex append-only state |
| Output cap | `min(0.8*reserve, model max)` (~13k) | none (soft path 16,384) | omp handoff size unbounded by design |
| Tool output seen | all, from cache | all, from cache | equal; both beat Pi |
| Scheduling | threshold, `/compact`, 20 s before expiry (idle, >= 140k) | threshold, speculative band below threshold, idle ~54 min before expiry (default off), manual `/handoff` | omp has more triggers; PCC is idle-only plus Pi's threshold |
| Failure fallback | standalone Pi summary, or cancel in expiry mode | next method in order | both bounded |
| Iterative merge with the previous summary | prompt asks to fold it | previous summary is a message in the live history the model reads | equivalent |
| Extension-handler time cap | n/a | omp caps extension handlers at 30 s (`coding-agent/src/extensibility/extensions/runner.ts:136`); PCC's 667k run took 29.5 s | PCC as-is would be at the edge in omp |

Judgement: PCC is the better-engineered *request*, omp the better-engineered *scheduler*. A design should take PCC's proof + boundary marker with omp's speculative band, and drop both `tool_choice` hazards and handoff's unbounded output.

### 3.4 Additions (E03 gaps)

OMP-add 1. **The speculative band is the stall answer.** Compute the summary while context is in `[threshold - lead, threshold)`; at threshold, commit the armed result if the branch prefix is unchanged. The cost: a speculation that is discarded (branch changed, user steers) is a wasted summary call. Durable Pi harness does the same with `backgroundTokens = 32768` below the blocking threshold (`src/repos/pi/packages/durable/src/harness/generation.ts:441-459`, `agent.ts:26-32`). Two independent codebases converged on a ~32k band. Neither reports a discard rate.
OMP-add 2. **omp adds the progress guard that Pi lacks.** A pass counts as having resolved pressure only if residual context <= 80% of threshold; otherwise the next method runs or auto-continue is blocked (`#compactionCreatedHeadroom`, `session-maintenance.ts:4279-4300`; rescue and no-progress handling around `:5100-5200`). E03 step 12 says "commits only if"; the code gates continuation and method fall-through, the entry itself is appended regardless. This prevents the "compact, immediately re-trigger" loop (#2275 comment, `AG/compaction.ts:204-214`). Pi has the usage-invalidation guard but no explicit hysteresis.
OMP-add 3. **Anthropic cache lookback is a hard design constraint for any in-place rewrite**: a rewrite at position p invalidates every cache entry from p; the next request's breakpoint can reach a surviving entry only within the lookback (20 positions), else the whole conversation since the last checkpoint is rewritten (`AG/pruning.ts:186-215`). omp therefore (a) restricts rewrites to a small suffix, (b) places "decimation" breakpoints every 15 user turns. We need an equivalent rule if the view is ever rewritten between compactions.
OMP-add 4. **Reversible elision exists only in `shake` and spilled output; every other omp reducer is lossy at the store level** (prune rewrites JSONL; mnemopi trim hard-deletes; episodic degradation overwrites). Recoverable-store coverage is therefore a property of one method, not of the harness.
OMP-add 5. **Mnemopi is cross-session memory, not compaction.** It does not touch within-session context except one first-turn system-prompt block. Per HANDOFF Round 2 Q7 (by-product only), nothing here changes the design. Its two reusable ideas: (a) extract memories only from user-authored text (limits poisoning via tool output), (b) pin the first-turn recall as a transcript entry and replay it byte-for-byte so resume keeps the cache.

### 3.5 Verdicts (E03 sources)

| Idea | Verdict | Reason (priority) |
|---|---|---|
| Ordered cheap-first ladder: reversible elision (shake) -> summary; each rung must pass a progress guard | **adopt the principle, not omp's default order** | (2)(3) free steps first; (1) every elision keeps a pointer. omp's own default puts the LLM handoff ahead of shake |
| Recovery band + hysteresis (re-trigger guard) | **adopt** | (4) prevents compaction thrash; cheap |
| Shake with `artifact://` pointer per elision | **adopt** | (1) "drop now, fetch later" with a few tokens of pointer; coding agents re-read files anyway |
| Irreversible prune (rewrite JSONL) | **skip** | (1) violates lossless store. Keep the cache-guard logic; apply the mask on the *view* only |
| Cache-aware rewrite guard (suffix limit, lookback, idle flush) | **adopt as constraints** | (2) a rule set any view-rewriting tier must obey |
| Speculative summary in a pre-threshold band, commit if prefix unchanged | **adopt** | (3) removes the stall; (2) costs wasted calls on discard, so gate by the cost model |
| Idle compaction before cache expiry | **adopt** (shared with PCC) | (2)(3) |
| Handoff document (free-form, uncapped, no cut marker) | **adapt** | Take "live-prefix request + explicit successor register" but add PCC's `<kept-start>`, an output cap, no `tool_choice` |
| Windowed folding of oversized summarizer input | **adopt** | (1)(4) closes Pi's overflow-the-summarizer hole |
| Escape `</conversation>` tags in untrusted summary input | **adopt** | (4) cheap robustness |
| Notes-backed rollover (agent-maintained <= 16 KiB notebook + raw history URI) | **adapt (test)** | Closest in the family to "lossy view, lossless store" with a model-visible recovery path; but depends on the model updating notes on time ("model's responsibility", docs footnote), so use as a supplement to a harness-owned ledger, not the only carrier. Unevaluated |
| Native provider compaction (opaque) | **skip as dependency; allowed accelerator** (Round 2 Q10) | opaque payload, provider lock-in (E03 weakness 5) |
| Mnemopi / local memory / sharpshooter | **skip** for this pass | cross-session; no in-session context effect |
| Sharpshooter's "evidence must be a byte-exact substring of the user prompt" | **adapt** | A cheap verifier for any LLM-extracted pin/ledger entry: reject entries whose evidence is not found in the store |

Counterproductive combos inside omp's own menu: (a) snapcompact archive x later LLM method: switching method strips frames and rewrites the prefix (E04 row "Legacy migration"); (b) per-turn pruning x idle/threshold compaction: prune rewrites changed JSONL that a speculative summary snapshot was based on, hence the "armed result valid only if branch unchanged" check; (c) `remote` first x provider switch: opaque replay forces a full local re-summary.

---

## 4. R1 on E04 (Snapcompact: blog + `packages/snapcompact`)

`SC` = `src/repos/oh-my-pi/packages/snapcompact`; `BLOG` = `src/web/stencil-snapcompact.md`.

### 4.1 Verification table

| # | Claim in E04 / HANDOFF | Verdict | Evidence |
|---|---|---|---|
| 1 | Deterministic, no LLM: serialize -> normalize -> paginate -> render PNG; one text page kept at each edge | ✔ | `SC/src/snapcompact.ts:2348-2501`; `planArchive` 2122-2206 (`TEXT_EDGE_PAGES = 1`) |
| 2 | Serialization caps: tool result 2,000 chars (60% head / 40% tail with `[...Nch elided...]`), tool-call arg 500 per value and 2,000 per call, `useless` pairs dropped | ✔ | `SC/src/snapcompact.ts:812-864, 1090-1125`. Better than Pi on two counts (tail kept where errors land; tool-call args capped) and than omp's soft path (head-only) |
| 3 | Normalize destroys indentation: whitespace runs containing a line break become one U+2588 glyph, others collapse to a space; unrenderable chars -> `?` | ✔ | `SC/src/snapcompact.ts:1225-1232`; pinned by `SC/test/snapcompact.test.ts:240-245`. The shipped prompt tells the reader "Plain text: verbatim transcript; rely on it exactly" (E04 4.1) while the text is normalized: internally inconsistent |
| 4 | Oldest middle silently dropped when frames exceed `maxFrames` (default 80); counted in `truncatedChars` and announced to the model | ✔ | `SC/src/snapcompact.ts:2181-2197`, `:510`; contradicts blog "it's going to lose nothing" (`BLOG` "The Case Against Compaction") |
| 5 | Re-compaction unfolds the previous `archive.text` and re-renders everything; frame layout is recomputed each time | ✔ | `SC/src/snapcompact.ts:2395-2414`. Consequence not drawn by E04: **every snapcompact event rewrites the whole image prefix** (up to 80 frames, ~250-400k tokens) at cache-write price, versus Pi's ~25-30k summary+tail. Frames are byte-identical only *between* compactions (E04 step 12) |
| 6 | Shipped Claude default `11on16-bw` at 1568 px holds 13,916 chars/frame, ~3,136 tokens: ~4.4 chars/token, i.e. ~1/3 of the blog's 40,716-char frame and ~6-11% fewer input tokens than prose text | ✔ (I re-derived) | cells 11x16 (`SC/src/snapcompact.ts:165-168`): floor(1568/11)=142 cols, floor(1568/16)=98 rows = 13,916 chars (`geometry`, `:1647-1655`); 28 px patches: (1568/28)^2 = 3,136 (`:417-421`); prose text is 3.97 chars/token (`BLOG` token table: 150k chars = 37,793 tokens). High-res variant (1932 px, Opus 4.7+/Fable): 175x120 = 21,000 chars / 4,761 tokens = 4.41. **Caveat E04 notes only in passing:** code and JSON tokenize denser than prose (~3 chars/token), and an image's price is content-independent, so the saving on code history is more like 25-30% (my estimate, unmeasured). Still nowhere near the blog's "÷3" |
| 7 | Headline configs are not what ships: blog bars use `6x12-dim` (Fable) and `doc-8on16` (Opus); the tool-result legibility bench showed `6x12-dim` at F1 .351 vs .806 for `11on16-bw` | ✔ | `SC/CHANGELOG.md:236-240` ("the prose-era density erases the line numbers and indentation that code/search output depends on") - i.e. the authors' own later bench contradicts the blog's headline config for code-like content |
| 8 | "F1 parity" holds only for Claude: GPT-5.5 -12 pt, Gemini -6 pt | ✔ | `BLOG` hero chart lines ("GPT-5.5 ÷1.8 −12PT F1", "Gemini ÷2.9 −6PT F1") |
| 9 | Main table at 150k chars: image runs are not cheaper than raw text for 3 of 4 models | ✔ **new, stronger than E04 row 3** | `BLOG` main table (the "text (ceiling)" vs "img-6×10-sent" rows): Fable text $0.4984 vs image $0.6400 (F1 .904 vs .882); Opus $0.6367 vs $0.2430 (F1 .911 vs **.601**); GPT-5.5 $0.0847 vs $0.2452 (F1 .861 vs .822); Gemini $0.0577 vs $0.0970 (F1 .898 vs .805). Cause is the decode tax: thinking tokens 9-27k vs ~1-2k for text (`BLOG` token table). The blog waves it off as "a nitpick at 40k tokens ... the decode happens once"; that is untested for agent loops (the model may re-read frames on every turn that needs old detail) |
| 10 | GPT-5.5 server-side compact scored .896 (> text .861) at 150k chars | ✔ (not in E04) | `BLOG` main table row "compact" gpt-5.5: 0.896 at $0.3393 (4x text cost). The hero chart's ".54" for the same system is at the longer 170k-char context. Provider-native compaction is not uniformly weak; its cost is |
| 11 | "Prose compaction is a fact shredder" (Gemini 240/240 UNREADABLE, Opus 209) | ~ (strawman risk confirmed) | Baselines use a task-state template and score extractive SQuAD recall: they are *designed* to drop trivia. The authors wrote an extractive baseline (`SC/research/exp13_extractive.py`, prompt in E04 4.6) whose results are not published. The blog's comparison therefore says nothing about summaries that must retain code-relevant facts |
| 12 | Results/data missing: `research/results`, `.cache`, `toolbench.py` absent | ✔ | `ls SC/research/results` -> no such directory; `toolbench.py` referenced in CHANGELOG:238 but not present |
| 13 | No timing data for "instant"; no measurement of image prefix caching | ✔ | `SC/research/exp09_cacheappend.py` docstring describes the append-only-pages cache experiment but no results are shipped; the harness sets no `cache_control` on images (E04 row 24) |
| 14 | omp makes snapcompact the second method (fallback where no native route) and requires image input | ✔ | `CA/compaction-methods.ts:45-51`; `isCompactionMethodUsable` `session-maintenance.ts:192-205` |
| 15 | Original session entries survive snapcompact (E04 follow-up 6) | ✔ answered | Snapcompact commits as an appended `CompactionEntry` with `preserveData.snapcompact` (`SC/src/snapcompact.ts:2483-2499`; E03 row "Commit is an append", `session-maintenance.ts:2603`). The JSONL keeps the raw entries; the model has **no tool to read them** (unlike notes mode's `history://current/full`), so for the model the loss is silent. Rescue tiers can additionally truncate the oldest archive text and drop images (`docs/compaction.md:223`) |
| 16 | Carrier-convergence / logit-lens figures are mechanistic support | ~ | Scripts exist; no outputs; E04 row 12-14 (n=12; centering artifact; model attribution unclear) stands. Irrelevant to the compaction decision |
| 17 | Blog hero "170K TOKENS -> 46K (÷3.7)" | ? | Units appear mixed: the blog's own table gives 150k chars = 37.8k tokens, so "170K tokens" is probably characters; cannot reproduce 46K |

### 4.2 Corrections

1. E04 row 3 understates the cost problem: in the blog's own primary table images cost *more* than raw text for Fable, GPT-5.5 and Gemini at 150k chars (row 9). The "÷2.0 frontier bill" badge comes from different (tuned, later-superseded) configs and a different chart. HANDOFF's "weak claims" verdict is right; the strongest evidence against the headline is the authors' own CHANGELOG (row 7).
2. E04 weakness 7 notes cache rebuild "at each compaction" as expected; the size is the issue (row 5): up to ~80 frames re-written, an order of magnitude more than a summary-based event.
3. "Exact-string loss is disqualifying for code" (HANDOFF) is right for the archive as the *only* carrier of old history, because the model cannot recover the originals. It is not disqualifying as a lossy view over a lossless store with a retrieval tool; but then the image layer adds nothing a text tier at the same size lacks except per-token density, which at the shipped Claude shape is 6-11% on prose.

### 4.3 Additions (E04 gaps)

SC-add 1. **Snapcompact is a FIFO sliding window over serialized text rendered as images.** Nothing is summarized or valued; the oldest slice goes when the budget is hit (`planArchive`). It is thus the sliding-window arm of the design space (user remark 3) with a different codec, and it inherits the sliding window's failure: old but important text (task statement, early constraints) is dropped by age only. The text edge pages (oldest and newest) partially protect the very first page, which is the one genuinely useful property.
SC-add 2. **Archive sizing couples to the compaction trigger** (frames get half of the room the threshold leaves; whole compacted context kept within 60% of threshold; `docs/compaction.md:219`). So snapcompact's per-event cache rewrite is bounded by roughly half the trigger room, not by 80 frames, in practice. Rewrite size is still tens of thousands to ~100k+ tokens.
SC-add 3. **Provider-specific hazards** that violate "robustness across models" (4): OpenRouter silently drops images beyond 8 (`SC/CHANGELOG.md:256`); Claude's classifier refuses reasoning reproduced as text (`reasoning_extraction`, issue #6093), so `¶think:` sections are scrubbed and a fail-closed text-only view exists (`SC/src/snapcompact.ts:2215-2333`); per-request byte budget (3 MB default) evicts the oldest frames per request with a notice (`:1906-1985`); 0/O digit confusion was a shipped bug (`SC/CHANGELOG.md:105`). A vision path is a source of provider-specific failure; Decisions 4 already require it to be optional.
SC-add 4. **Reusable non-vision details**: head+tail truncation (60/40) for tool results and capped tool-call arguments in the summarizer input; drop `useless` pairs; elide data URLs; remember `¶call:name(args)//intent` compact transcript syntax (a denser text serialization than Pi's `[Assistant tool calls]`). These apply to any text summarizer.

### 4.4 Verdicts (E04)

| Idea | Verdict | Reason (priority) |
|---|---|---|
| Image archive as the compaction carrier | **skip as a core mechanism; optional accelerator for the oldest prose tier only** | (1) silent, unrecoverable-by-model loss (indentation, `?` glyphs, oldest frames dropped) with a store the model cannot query; (2) only 6-11% input saving at shipped Claude shape, cache rewrite of the whole archive per event, decode tax in the authors' own table; (4) needs a vision model and provider-specific workarounds |
| Verbatim edges + coarse middle | **adapt (idea only)** | Keep the first user request/constraints and the newest tail verbatim in whatever codec; this is the same as "pins + tail" |
| Canonical text, re-render from source each time (no OCR-on-OCR) | **adopt (as principle)** | Never summarize a summary of a summary when the source is still in the store (also the answer to Pi's iterative drift): derive every tier from the lossless store |
| Prefix-stable swap decisions (decide from earlier content only) | **adopt (as constraint)** | Any per-request transformation of old content must be a pure function of that content, so it never changes sent bytes (also what the omp cache guards enforce) |
| 60/40 head-tail cap, arg caps, `useless` drop, data-URL elision | **adopt** | (2)(1) cheap, deterministic, in the summarizer input |
| Indentation-as-brackets for code reads | **skip** | only needed because frames collapse whitespace |
| Foveated tiers (HQ edges, LQ middle) | **skip** | tied to the image codec |

Interactions: image tiers x summarize-on-warm-prefix (PCC/omp handoff) - the summarizer would be reading images (decode tax, reasoning blocks) and a Claude reader must not see scrubbed thinking; avoid combining. Image tier x lossless store: only coherent if the store keeps originals and a text-search recovery tool exists.

---

## 5. Cross-source notes (Pi family)

### 5.1 How the four relate and what each changed

Lineage: Pi (`earendil-works/pi`, TypeScript) is the base. oh-my-pi (omp, `can1357`, Stencil Labs) is a Pi fork that added a portfolio of context reducers and snapcompact. pi-cached-compaction (PCC) is a third-party Pi extension (released 2026-10-22) hooking Pi's `session_before_compact`. omp-optchat is a third-party omp plugin implementing Victor Taelin's OptChat/UniiChat spec. Snapcompact is an omp package (blog 2026-06-10, Can Bölük). Omp ported Pi's cache warmer (`CA/cache-warmer.ts` header). Chronology note: omp's idle-compaction-before-expiry (18.12.2, 2026-10-18) preceded PCC.

| Project | What it changed relative to its parent | Why (as stated) | What it left unchanged |
|---|---|---|---|
| Pi | Defined the baseline: append-only tree, projection, one standalone LLM summary at `window - 16k`, 20k verbatim tail, structured summary, file ledger, `context_edit` masks, overflow compact-and-retry | "handoff briefing", simplicity | Summary call is cold (no cache), summary at the head of the context, summary input uncapped, no recovery tool for the model |
| PCC | Only the summary *request*: live prefix + one instruction, byte-proven, `<kept-start>` marker; fires also before cache expiry | Summary call billed full price; 2,000-char tool-result cut hides failures | What is kept, the schema, post-compaction cache break, recovery |
| omp | Scheduler and reducers: 5-method ladder, 85% trigger, recovery band, speculation band, idle timer, progress guard, windowed summarization, pruning, shake with artifact pointers, handoff on live prefix, snapcompact, native lanes, notes mode | Stalls, dead loops (#2275), overflow rescue, cost | Default order puts LLM handoff before free shake; pruning destroys originals; handoff has no cut marker or cap |
| omp-optchat | Replaces compaction-as-event with a continuously built, range-addressed summary tree + `zoom`/`chat_search`/`chat_recall`; host compaction answered by a marker | "one chat that never ends", recall | Within-turn growth; settle stall; compressor cost; real-data evals |
| Snapcompact | LLM-free codec: render discarded history to PNG frames | "compaction cripples the model"; cost; latency | Retrieval by the model; code fidelity (indentation, glyphs); evidence beyond SQuAD QA |

### 5.2 Cost model (my arithmetic; assumptions stated)

Prices from `PCC/docs/live-tests.md:113-119` (Opus 5.5): $4/M input, $20/M output, $0.20/M cache read, cache write 2x input at 1 h ($8/M), 1.25x at 5 min ($5/M). Assumptions: 200k window, Pi trigger ~184k, post-compaction working set ~25k (1.5k summary + 20k tail + prompt), 3k tokens added per turn, serialized pre-cut input ~50% of raw (PCC README: Pi sent 328k of 667k on a tool-heavy session, 53k of 895k on a read-only one, so it varies 6x).

| Item | Pi (standalone) | In-place on warm prefix (PCC / omp handoff) |
|---|---|---|
| Summary input | ~80k x $4/M = $0.33 | ~184k x $0.20/M = $0.04 |
| Summary output (3k) | $0.06 | $0.06 |
| First request after the event writes the new ~25k prefix | $0.20 (1 h) / $0.125 (5 min) | same |
| Event total | ~$0.59 (1 h) | ~$0.30 |
| Standing cost per turn at working set W | read W x $0.20/M + write 3k x $8/M (= $0.024) | same |

Two consequences:
1. **The compaction call is 10-20% of a cycle; standing cache cost dominates.** One cycle is (184k-25k)/3k = ~53 turns at mean W ~105k: read ~$1.1, new-token writes ~$1.3, event $0.3-0.6. Summarizing in place saves ~$0.29 per event (~50% of the event, ~10% of the cycle). Worth having, not the main lever.
2. **Cheap, stall-free events let the working set be smaller, which is the real lever.** Per-turn amortized (event x g / (Wmax-Wmin)) + read: Wmax=184k with Pi: $0.0111 + $0.0209 = $0.032/turn; Wmax=100k with in-place events ($0.28): $0.0112 + $0.0125 = $0.024/turn (-26%). The price is more frequent summarization (priority 1 risk), so the benefit is conditional on a store+recovery path that makes frequent lossy views safe. This is the quantitative form of Round 2 Q6.
3. **Idle rewrite dominates interactive cost.** A cold restart of 140k costs ~$1.12 at the 1 h write rate; of 667k, $5.33 (PCC). Compact-before-expiry (PCC, omp idle) and cache warming (Pi, omp) are the two answers; Pi's warmer refreshes only if P(continue) x missCost - warmCost >= $0.05, with P = 0.15 for the idle phase "measured from our own usage" (`cache-warmer.ts:21-24`), refresh at 90% of TTL, only while the expected saving >= $0.05.

### 5.3 What works against what (interaction findings)

1. **Every head-side rewrite busts the cache from its position onward**, and the family contains five of them: summary-at-head (Pi), view merges (optchat), prune/shake (omp), snapcompact re-render, `context_edit` on early entries. They are only cheap when batched into one event whose cost is already being paid. Rules observed in the code: never mutate the warm region between events (omp's 8k-token suffix guard, Anthropic lookback 20 positions with decimation breakpoints every 15 user turns, `AG/pruning.ts:186-280`, `OMP/ai/src/providers/anthropic.ts:4759-4850`); batch merges between append-only phases (UniiChat sawtooth).
2. **Irreversible reducers vs "lossless store".** omp prune (rewrites JSONL), mnemopi trim and episodic degradation, snapcompact's dropped oldest frames and normalization all destroy information the store would otherwise hold. Only shake/spill/notes-mode and Pi's append-only tree keep it. An adopted design must apply masks to the view, not the store.
3. **Summarize-on-warm-prefix vs anything that makes the sent request differ from the stored conversation**: per-turn history replacement (optchat), image tiers, extensions loaded later that rewrite the payload (`PCC/README.md:206`), `tool_choice: none` on providers where it is part of the cache key, per-turn system-prompt overrides (omp handoff pins the base prompt). PCC's proof is the safety net; omp has none.
4. **LLM value judgments in the hot path vs stalls.** OptChat's judge gates run per turn/message; turns wait up to 25 s. Pi/omp's summary blocks until done unless speculated. A background or speculative design needs a "not ready" path that does not stall (OptChat's refusal path is a stall by another name).
5. **Iterative summary-of-summary vs anchors.** Pi's update prompt lets the model drop anything "no longer relevant"; snapcompact re-renders from canonical text but drops by age; OptChat merges lines of lines. All compound loss. The two cures observed: derive from the source each time (snapcompact `archive.text`; optchat's compactor sees built lines *and* may recover details from the raw messages "authorized in the task", `OC/src/memory.ts:1106-1113`) and keep user words/rules outside the rewrite path (OptChat rules ledger).
6. **Speculation vs steering.** An armed speculative summary is discarded when the branch changes (omp `#claimArmedSpeculation`). In interactive steering the discard rate may be high; no data in either omp or Pi durable. Gate speculation on the cost model, not on a fixed band.
7. **Global 1 h cache (PCC) vs short/headless sessions**: doubles every write; PCC keeps headless runs on 5 min, correctly.

### 5.4 The user's three remarks, as hypotheses, against this family

1. *"OptMem on release was very similar to one of the implementations I tested for Slate."* Not checkable: no OptMem source, no Slate material mentioning it (E02 Part C reproduced here). Family evidence only shows that Taelin's tiling-by-age idea (UniiChat/OptChat; Ori's `coverDaily`) is the same shape, and what its measured limits are: in-turn growth unbounded, 25 s settle stall, compressor spend $311 in one audit, recovery by tree navigation 3-5/12 vs exact search 12/12 (mechanics-only test), real-rule judge recall 10/52. These are plausible reasons to pick a simpler rolling scheme; whether they are the user's reasons is theirs to say.
2. *"Hierarchy pruning easily drops very important old text; models are now good enough at valuing text."* **Untested here; weakly counter-indicated.** No source in the family measures the drop rate of important old facts. Real-data signals: judge recall on real standing rules 10/52 (`OC/CHANGELOG.md:117`), summaries inventing provenance (6 leaves + 44 merges false `user:`; 26% invented labels), 7/12 and 9/12 planted facts lost by summary navigation (synthetic). What the family does *not* do is rely on the model's value judgment for safety: every system keeps the raw log and adds exact-text search or a pointer. Treat the bet as acceptable only with that net.
3. *"Sliding window or rolling compression is least bottlenecking."* **Supported on latency/throughput, with a caveat.** Rolling pieces that run off the critical path (omp speculation band, durable Pi `backgroundTokens`, optchat's background builder) hide the summary latency; snapcompact has no LLM latency at all. But the family's own rolling system (optchat) still stalls up to 25 s when the compressor lags, and the pure sliding window (snapcompact FIFO) silently drops by age. Bottleneck is cost-of-forced-sync, not rolling per se.

### 5.5 Net contribution of the Pi family to a design (shortlist)

Adopt: append-only tree + projection + `context_edit`-style masks on the view; turn-boundary cut rules (never between a call and its results; durable `isCandidate`); split-turn summary; usage-anchored token counts with invalidation; overflow compact-and-retry once; recovery band/hysteresis + progress guard; windowed summarizer input + tag escaping; summarize-on-warm-prefix with `<kept-start>` marker and fail-closed prefix proof, standalone fallback; speculative band + idle/expiry-timed compaction under a cost gate; cheap-first ladder with reversible elision and pointers; exact-text search over the lossless log; code-owned provenance and file ledger; tool-result head+tail caps with spill-to-file and arg caps in summarizer input.
Adapt: structured summary schema with a verbatim-anchor slot; sawtooth append-only-between-batches for any rolling tier; notes-backed ledger as a supplement; cache warmer's expected-savings gate.
Skip: 16k-reserve trigger on large windows; standalone cold summary as the default; irreversible pruning; image archive as carrier; per-message summary tree as primary context; marker answer to host compaction; mnemopi/local memory for this pass.

### 5.6 Evidence quality across the family

| Claim class | Best evidence | Quality |
|---|---|---|
| Mechanism behaviour | code, unit tests (Pi 655-line test file; omp ~89 test files; PCC 18 cases; optchat 944 test declarations) | strong |
| Summary-quality / retention | none for Pi, PCC, omp; synthetic recall (optchat, n=8 x 3 seeds); SQuAD QA (snapcompact) | weak |
| Cost | PCC single replayed session; optchat audit totals; snapcompact blog table (contradicted by its own CHANGELOG) | weak |
| Cache behaviour | structural reasoning; PCC live tables (hand-kept); optchat loopback 92% shared bytes but live 38-55% unexplained | weak to moderate |
| Long-horizon coding success | none | none |

No source in this family reports a long-horizon coding-task outcome for any compaction method. That is the central evidence gap for priority 1.

---

## 6. Follow-ups (for cheap explorers; each could change a verdict)

1. `src/repos/pi/packages/durable/src/harness/generation.ts` and `compaction.ts`: when a `background` threshold compaction finishes, is its cut recomputed or reused, and what happens to entries appended while it ran (kept tail grows? discarded?). Settles whether the speculative-band design needs revalidation logic (compare omp `#claimArmedSpeculation`).
2. `src/repos/oh-my-pi/packages/coding-agent/src/session/session-maintenance.ts` `#claimArmedSpeculation` and the `speculat` entries in `packages/coding-agent/CHANGELOG.md`: list every condition that discards an armed speculation, and any reported discard rate or cost. Decides whether speculation should be gated by a cost model.
3. `src/repos/oh-my-pi/packages/ai/src/providers/anthropic.ts` around `:5873-5896` and `packages/coding-agent/test`: does the handoff request (`toolChoice: "none"`) actually put `tool_choice` on the wire for Anthropic, and does any test assert `cacheRead > 0` for a handoff? Decides whether omp's handoff is a real cache hit on Anthropic. Also fetch Anthropic's prompt-caching "what invalidates the cache" table and report the `tool_choice` row.
4. `src/repos/omp-optchat/scripts/retrieval/` and `docs/evals/`: for the 12 planted facts, do the (fake) summaries contain the fact in any form? i.e. is 3/12 and 5/12 a navigation failure or a summary-content failure. Decides how much to credit hierarchical zoom vs exact search.
5. `src/repos/uniichat/cache.test.ts` and `Memory.ts` batch merge code: in the simulated 3,000-message chat, what fraction of the view's bytes is rewritten per merge batch and how often is a batch triggered (bytes between batches)? Gives the real rewrite amortization of the sawtooth.
6. `src/repos/pi/packages/coding-agent/test/compaction-extensions*.test.ts`: are `{}`-overwrite and invalid `firstKeptEntryId` covered? (E01 follow-up 5; low impact, but determines whether Pi's extension seam can be trusted as our internal seam.)
7. `src/repos/oh-my-pi/packages/coding-agent/src/session/session-maintenance.ts` rescue path (`#rescueCompactionDeadEnd`, around `:5100-5300`): which rescue tiers are lossy (image drop, archive text truncation) and what is told to the model. Relevant to "no silent loss" in a dead-end.
