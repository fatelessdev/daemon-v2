# E01: Pi coding agent (earendil-works/pi) compaction

Explorer E01. Working directory for citations: `C:\Users\dashi\Documents\daemon-v2\references\compaction` (ROOT). All paths below are relative to ROOT.

Sources read:
- `src/repos/pi` shallow clone, HEAD `97553d1` ("docs(chord): design text after the audit of slices 1-6a").
- `src/web/earendil-compaction-in-pi.md` (blog; it cites an older pinned commit `47610217`, see section 6).
- `src/web/pi-docs-compaction.md` (reference docs; same substance as `src/repos/pi/packages/coding-agent/docs/compaction.md`, spot-checked).

Tags used: **[code]** verified by reading the cited source; **[doc]** claimed in docs/README; **[blog]** claimed in the blog; **[changelog]** claimed in `CHANGELOG.md`; **[inf]** my inference, not run.

Two implementations exist in the repo. This report covers both, because the docs point to both:
1. `packages/coding-agent` (the `pi` CLI). This is the primary path the blog and docs describe. Sections 2 to 8 center on it.
2. `packages/durable/src/harness` ("Pi Durable", the task/checkpoint harness). Its own compaction task is a separate implementation with different defaults and hooks. It is covered in section 2.6 and in the inventory.

---

## 1. What it is

- Pi is an open-source terminal coding agent from Earendil. TypeScript monorepo with packages `agent`, `ai`, `coding-agent`, `durable`, `chord`, `codemode`, `tui`, `mcp`, `evals`, `env`, `telemetry` (`ls packages` in `src/repos/pi`). Blog and docs say "Pi 1.0" shipped [doc: `src/web/pi-docs-compaction.md:3`]. Changelog history reaches back many versions [changelog: `src/repos/pi/packages/coding-agent/CHANGELOG.md`].
- Language: TypeScript on Node. Compaction is pure functions in `src/repos/pi/packages/coding-agent/src/core/compaction/` (`compaction.ts` 1104 lines, `branch-summarization.ts` 386, `utils.ts` 163) plus session plumbing in `src/repos/pi/packages/coding-agent/src/core/session-manager.ts` (2028 lines) and orchestration in `src/repos/pi/packages/coding-agent/src/core/agent-session.ts`.
- Maturity: large unit and regression suite around compaction (`src/repos/pi/packages/coding-agent/test/compaction.test.ts`, 655 lines; `compaction-extensions*.test.ts`; `test/suite/regressions/*` keyed to GitHub issue numbers). No summary-quality evals found: `rg -il "compaction|compact" src/repos/pi/packages/evals` returned nothing.
- Agent loop: `src/repos/pi/packages/agent/src/agent-loop.ts` runs a turn loop (lines 182-300): `prepareNextTurn` (195), steering poll, `prepareRequest` (228), `streamAssistantResponse` (which calls `transformContext`, then `convertToLlm`, then the stream function, lines 399-412), tool execution, `finishTurn` (261, 295). Pi's session is an append-only JSONL tree. The LLM context is a **projection** recomputed from that tree on each request (`buildSessionProjection`, `session-manager.ts:543-573`).

---

## 2. Context pipeline (one long session)

### 2.1 What is stored and what enters context each turn

1. Every message, compaction, branch summary, custom message, and context edit is appended as a tree entry with `id` (8 hex chars), `parentId`, `timestamp`. [code] `src/repos/pi/packages/coding-agent/src/core/session-manager.ts:57-62` (base), `:64-67` (message), `:91-104` (CompactionEntry), `:106-116` (BranchSummaryEntry), `:159-165` (CustomMessageEntry), `:175-180` (ContextEditEntry), `:268-284` (id generation, `randomUUID().slice(0, 8)`).
2. Each LLM request uses `agent.prepareRequest`, installed in `agent-session.ts:787-809`. It rebuilds `context.messages` from `this.sessionManager.buildSessionProjection()` (line 793) and does not reuse the in-memory array.
3. Projection [code]:
   - `buildSessionPath` walks `parentId` from the leaf to the root (`session-manager.ts:390-416`).
   - `buildContextEntries` keeps only the **newest** compaction on that path. It emits `[compaction] + raw entries from firstKeptEntryId up to the compaction + all entries after it` (`session-manager.ts:476-512`). Entries before `firstKeptEntryId` are dropped from context, not from disk.
   - `buildSessionProjection` applies context edits by `targetId`. A `null` replacement omits the entry; a content replacement swaps its content (`session-manager.ts:519-540`, `:543-573`). Only the newest compaction at index 0 contributes messages (`:561-565`).
   - System messages in the kept range are skipped (`session-manager.ts:506`). The compaction carries its own system-message snapshot instead (`session-manager.ts:461-464`, `:1280-1293`).
4. Summary insertion [code]: `sessionEntryToContextMessages` turns a compaction into `[systemMessage?, compactionSummary]` (`session-manager.ts:461-464`). `convertToLlm` wraps the summary text in the prefix and suffix and sends it as a **user** message (`src/repos/pi/packages/coding-agent/src/core/messages.ts:11-17`, `:148-196`, `:176-183`).
5. Request transform [code]: `sdk.ts:428-432` sets `transformContext` to `runner.emitContext(messages)`. Extension `context` and `context_with_system` handlers run here, per LLM call, without persisting anything (`src/repos/pi/packages/coding-agent/src/core/extensions/runner.ts:1305-1335`). Then `convertToLlm`, then `normalizeContext`, then the stream (`agent-loop.ts:399-412`).
6. Provider output cap [code]: each provider calls `buildBaseOptions`, which sets `maxTokens` through `clampMaxTokensToContext` (`src/repos/pi/packages/ai/src/api/simple-options.ts:18-22`, `:36-46`; e.g. `src/repos/pi/packages/ai/src/api/anthropic-messages.ts:964`, `:994`). That clamp caps **output** only. Input is never truncated.

### 2.2 How tokens are counted

- **Anchor (provider usage).** Use the last assistant message that is not aborted, not error, and has nonzero usage. Its size is `calculateContextTokens(usage) = usage.totalTokens || input + output + cacheRead + cacheWrite` (`src/repos/pi/packages/coding-agent/src/core/compaction/compaction.ts:136-161`, `:166-175`). Messages after the anchor are estimated and added (`compaction.ts:196-224`).
- **Projection-aware anchor.** `estimateProjectedContextTokens` (`compaction.ts:227-262`) trusts the anchor only if its usage entry is newer than the latest `compaction` or `context_edit` on the branch (`:244-253`). Otherwise it re-estimates the whole projection (`:256-261`).
- **Estimator.** `estimateTokens` is `chars / 4` (`compaction.ts:298-349`, `Math.ceil(chars / 4)` on every branch). Text and tool-call name plus JSON args count, and so does thinking (`:321-330`). An image counts as 4800 chars (`:276`, `:288`). The comment at `:295-297` calls this "conservative (overestimates tokens)". That is unmeasured.
- **Second estimator.** `src/repos/pi/packages/ai/src/utils/estimate.ts:15` uses `CHARS_PER_TOKEN = 3.5`. It is used for `clampMaxTokensToContext` and by the durable harness (`src/repos/pi/packages/durable/src/harness/compaction.ts:3`). The coding agent's threshold and cut logic use `chars / 4`. The two disagree by about 14%.

### 2.3 What triggers compaction

Threshold rule [code]: `shouldCompact(contextTokens, contextWindow, settings)` returns `contextTokens > contextWindow - settings.reserveTokens` (`compaction.ts:267-270`). `enabled: false` disables it (`:268`).

Trigger sites in `src/repos/pi/packages/coding-agent/src/core/agent-session.ts`:

| # | Site | Lines | Kind |
|---|---|---|---|
| T1 | Between a finished tool batch and the next assistant response. `prepareNextTurn` calls `_compactBeforeNextAssistantResponse`, which checks `_exceedsCompactionThreshold` on the projection and runs `_runAutoCompaction("threshold", false)`. | 898-906, 776-785, 766-774 | threshold, mid-run |
| T2 | Inside `prepareRequest`, when the request is routed to a virtual model whose projection exceeds the threshold. | 838-841 | threshold |
| T3 | Before a new prompt: `_prepareRun` calls `_checkCompaction(lastAssistant, false)`, which also catches aborted responses. | 1931-1937 | threshold / overflow |
| T4 | After the run (`agent_end`): `_handlePostAgentRun` calls `_checkCompaction`. | 1984-2020 (check at 2013) | threshold / overflow |
| T5 | Overflow, explicit: a provider error matching `isContextOverflow`, and the failed attempt is still retained. One compact-and-retry. | `_checkCompaction` 3042-3112 (retry 3075-3112) | overflow, retry |
| T6 | Overflow, silent: a successful response whose usage exceeds the window. Compact, no retry. | 3068-3072, 3078-3082 | overflow, no retry |
| T7 | Recoverable length stop (`stopReason: "length"` with output below the model's original `maxTokens`). One compact-and-retry. | `ai/src/utils/overflow.ts:186-188`; agent-session 3073-3074, 3075-3112 | overflow, retry |
| T8 | Manual `/compact [instructions]`, RPC, or extension `ctx.compact()`. It aborts the current run first (2834) and never retries. | 2833-2978; `extensions/types.ts:320-324`, `:366-368` | manual |

Overflow recovery is bounded by `_overflowRecoveryAttempted` (`agent-session.ts:406`, set at `:3107`, checked at `:3084-3104`). The second failure emits an error and does not compact again.

Thresholds and defaults [code]:
- `DEFAULT_COMPACTION_SETTINGS = { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 }` (`compaction.ts:126-130`). Same values in `src/repos/pi/packages/coding-agent/src/core/settings-defaults.ts:9-13`.
- Per-model override by exact `provider/modelId`, field by field with fallback (`settings-manager.ts:846-893`, `settings-schema.ts:13-27`). The docs describe the same behavior [doc: `src/web/pi-docs-compaction.md:591-616`].

Cross-check: `_exceedsCompactionThreshold` uses `this.settingsManager.getCompactionSettings(this.model)` and the projection, even when T2 has routed the request to another model (`agent-session.ts:766-774`, `:838-841`). I did not trace whether this matters in practice.

### 2.4 What happens step by step when T1 fires (threshold)

1. `_runAutoCompaction("threshold", false)` (`agent-session.ts:3162`).
2. `prepareCompaction(pathEntries, settings)` (`agent-session.ts:3176`; `compaction.ts:859-923`):
   - Return `undefined` if the last branch entry is already a compaction (`compaction.ts:863-865`).
   - Build the projection. The newest projected compaction (if any) gives `previousSummary`, and `boundaryStart` becomes the entry after it (`compaction.ts:867-882`). That entry is the previous kept tail, so it gets re-summarized.
   - `tokensBefore = estimateProjectedContextTokens(...)` (`compaction.ts:884`).
   - `findProjectedCutPoint(projectedEntries, boundaryStart, end, keepRecentTokens)` (`compaction.ts:885`; details in section 2.5).
   - `messagesToSummarize` = projected messages in `[boundaryStart, historyEnd)` (`compaction.ts:892-894`). `turnPrefixMessages` = `[turnStartIndex, firstKept)` when split (`:895-899`).
   - Return `undefined` if nothing is summarizable (`:901`), which surfaces as "Nothing to compact (session too small)" in manual mode (`agent-session.ts:2856`).
   - File ops from `messagesToSummarize` and the turn prefix (`compaction.ts:904-911`).
3. Emit `compaction_start` (`agent-session.ts:3184`). Emit `session_before_compact` (extension hook, section 7; `agent-session.ts:3189-3209`). Extension cancel or replacement is applied here.
4. Default summary, if no extension supplied one: `_runDefaultCompaction` (`agent-session.ts:2788-2811`) calls `compact(...)` with `this.agent.streamFunction`, `settingsManager.getRetrySettings()`, and no `sessionId` (`:2809`). `compact()` is in `compaction.ts:952-1057`.
   - Normal case: `generateSummaryWithUsage` once (`compaction.ts:1022-1040`).
   - Split turn: a history summary (or "No prior history." / previous summary when nothing new is summarized) plus a turn-prefix summary, merged with `\n\n---\n\n**Turn Context (split turn):**\n\n` (`compaction.ts:980-1019`).
   - Append file lists: `formatFileOperations` puts `<read-files>` and `<modified-files>` blocks after the summary text (`compaction.ts:1042-1044`; `utils.ts:77-87`).
   - Failure guards: a `length` stop or an error is rejected (`compaction.ts:585-593`, `:742-745`). A summary that contains a tool call is rejected (`compaction.ts:746-748`).
5. `sessionManager.appendCompaction(summary, firstKeptEntryId, tokensBefore, details, fromExtension, usage)` (`agent-session.ts:3242`; `session-manager.ts:1271-1297`). Nothing is deleted.
6. `_refreshFinalizedContext()` rebuilds the in-memory messages from the projection (`agent-session.ts:3244`, `:938-944`). `estimatedTokensAfter` is computed (`:3245`).
7. Emit `session_compact` (extension, `agent-session.ts:3252-3260`) and `compaction_end` (`:3270`).
8. Continue. If `willRetry`, return true so the caller continues the turn (`:3272`). Otherwise return whether queued messages exist (`:3274-3276`).

Cache effect [doc + code]: the summary request sets `cacheRetention: "none"` and a fresh `sessionId` (`compaction.ts:628-632`), so it does not write the cache. The main request after compaction has a different prefix (`[system][tools][summary][kept tail]`), so the cached prefix ends at the summary. The docs say this explicitly [doc: `src/web/pi-docs-compaction.md:59`]. The blog describes the same break [blog: `src/web/earendil-compaction-in-pi.md:140-161`].

### 2.5 Cut-point selection (where the verbatim tail starts)

Used by production code: `findProjectedCutPoint` (`compaction.ts:789-857`). The raw-entry `findCutPoint` (`compaction.ts:446-501`) is exported and tested but **not called** by `prepareCompaction` (grep: definition plus `test/compaction.test.ts:297-400` and `test/suite/regressions/8989-fork-compaction-label-boundary.test.ts` only).

Valid cut points [code]: entries whose context messages include a `user`, `assistant`, `bashExecution`, `custom`, `branchSummary`, or `compactionSummary` message (`compaction.ts:351-364`, `:789-799`). `toolResult` is never a cut point (`:360-361`, comment at `:389-393`). A cut at an assistant message with tool calls keeps its results, because they follow it (`:389-393`).

Walk-back [code] (`compaction.ts:804-816`):
- Walk from the newest entry backwards, summing `estimateTokens` of each entry's projected messages.
- When the running sum reaches `keepRecentTokens`, set `cutIndex = first valid cut point >= i` (`:811-813`). If none exists, use the last valid cut point (`:813`).
- If the budget is never reached, `cutIndex = cutPoints[0]` (`:806`).

Consequences:
- The kept tail is at least the budget only when the crossing entry is itself a cut point. Otherwise the tail is smaller, by up to the entries between the crossing entry and the next cut point.
- Very large trailing tool results can exceed the budget alone. The comment at `compaction.ts:473-476` covers this case: it keeps the preceding assistant tool call.

Recovery-omission adjustment [code] (`compaction.ts:818-843`): if the suffix after the cut contains only omitted or context-invisible entries and includes an omitted assistant attempt, the cut advances one entry past it. This is for failed attempts that were hidden by `context_edit` null (section 2.7). Docs describe the same rule [doc: `src/web/pi-docs-compaction.md:216`].

Back-scan [code] (`compaction.ts:845-849`): move the cut backwards over adjacent context-invisible metadata entries, stopping at a compaction or a context-visible entry.

Split turn [code] (`compaction.ts:850-856`): if the cut point is not a turn start (`user`, `bashExecution`, `custom`, `branchSummary`, `compactionSummary`, per `compaction.ts:366-379`), find the last turn start between `boundaryStart` and the cut. If it exists, the span `[turnStart, cut)` becomes `turnPrefixMessages` and is summarized separately (`:895-899`, `compact()` at `:980-1019`). The docs example is at `src/web/pi-docs-compaction.md:162-186`.

Tool-pair safety [inf]: the coding agent checks only the role of each entry (`findValidCutPoints`, `compaction.ts:394-406`). It does not explicitly check that a tool result is not separated from its call. It relies on message ordering: the loop pushes tool results right after the assistant message (`agent-loop.ts:260-263`, `:286-290`). The durable harness does an explicit check (section 2.6).

### 2.6 Durable harness compaction ("Pi Durable"), for comparison

Source: `src/repos/pi/packages/durable/src/harness/compaction.ts` (500 lines), `generation.ts`, `agent.ts`, `types.ts`.
- Defaults: `reserveTokens 16384`, `keepRecentTokens 20000`, `backgroundTokens 32768` (`durable/src/harness/agent.ts:26-32`). Policy shape `types.ts:555-568`. Per-model overrides `compactionPolicy` (`compaction.ts:267-282`).
- Threshold: `blocking` above `contextWindow - reserveTokens`, `background` above `blocking - backgroundTokens`, only when a cut exists (`generation.ts:441-459`). A blocking compaction makes the generation wait (`generation.ts:228-240`). Overflow: an error matching `isContextOverflow` creates a child compaction, then retries once (`generation.ts:780-800`).
- Cut selection: `selectCut` walks back summing `estimateMessageTokens` (ai `estimate.ts`, 3.5 chars/token). It cuts at the first candidate at or after the crossing entry (`compaction.ts:284-302`). `isCandidate` (`:304-325`) is stricter than the coding agent's: a user entry is not a candidate if a tool result of the preceding assistant's calls still follows it. That closes the pairing gap noted in 2.5.
- Summary request: `system` = same text as P1, `user` = `summaryPrompt(...)` built from the head marker plus the messages before the cut (`compaction.ts:327-329`, `:160-190`). It uses `maxTokens: Math.min(Math.floor(0.8 * policy.reserveTokens), model.maxTokens)` (`compaction.ts:151-154`). That is a fixed cap derived from `reserveTokens`. The coding agent removed its fixed cap in favor of the model limit (section 6, changelog #9512).
- Placement: a `CompactionEntry` with `head: firstKept` and the summary as a user-role model message, prefixed and suffixed (`compaction.ts:68-70`, `:439-470`).
- Hook: `beforeCompact(compaction, api, context)` returns `{decline: true}` or `{summary}`. First decision wins (`durable/src/harness/types.ts:1041-1056`, call site `durable/src/harness/compaction.ts:141-145`). This differs from the coding agent's `session_before_compact` (section 7).
- Iterative update: the previous summary is the head marker and is the first message of the summarizer input (`compaction.ts:327-329`, `selectCut` `start = view.head === undefined ? 0 : 1` at `:285`). The prompt tells the model to fold the new messages into it (`compaction.ts:76`).
- Failure: a retryable error with backoff (retry decision `compaction.ts:193-196`, `retry` phase `compaction.ts:224-236`), restart limit (`live.ts:249-255`), and summary-shape checks: no tool call, text required, not `length` (`compaction.ts:354-372`, `summaryText` and `summaryFailure`).

---

## 3. Mechanism inventory

Columns: name · what it does · trigger · kept verbatim / summarized / dropped · where dropped material goes · prompt-cache effect · citation.

| # | Mechanism | What it does | Trigger | Kept verbatim | Summarized | Dropped from context | Where it goes | Cache effect | Citation |
|---|---|---|---|---|---|---|---|---|---|
| M1 | Auto-compaction (threshold) | Summarizes everything before the cut since the last compaction, appends a compaction entry | T1, T3, T4 | Last ~`keepRecentTokens` (20k) of projected entries, raw, cut at a valid point | Previous summary + everything before the cut, including the previous kept tail | Pre-cut entries | Stays in JSONL, unchanged; reachable by navigating to an earlier leaf | Prefix breaks once at the summary | `compaction.ts:859-923`, `:952-1057`; `session-manager.ts:1271-1297`, `:476-512` |
| M2 | Manual `/compact [instructions]` | Same as M1; `customInstructions` appended as "Additional focus" | T8 | Same | Same, plus focus | Same | Same | Same | `agent-session.ts:2833-2978`; `compaction.ts:715-717` |
| M3 | Overflow recovery, retry | Omits the failed attempt and its tool results (context_edit null), compacts, retries once | T5 | Kept tail | Same as M1 | Failed attempt + its tool results | Raw, hidden by context edit | Prefix breaks once | `agent-session.ts:3075-3112`, `:1239-1272`; `compaction.ts:818-843` |
| M4 | Overflow, no retry | Compacts after a successful response that exceeded the window; keeps the response | T6 | Kept tail | Same as M1 | Pre-cut | On disk | Prefix breaks once | `agent-session.ts:3078-3082` |
| M5 | Recoverable length stop | Same as M3 for a `length` stop below the desired output limit | T7 | Kept tail | Same | Failed attempt | Raw, hidden | Prefix breaks once | `ai/src/utils/overflow.ts:186-188`; `agent-session.ts:3073-3074` |
| M6 | Transient-error retry omission | Before sleeping and retrying a retryable error, the failed attempt is omitted persistently | Retryable stream error | Everything else | None | Failed attempt | Raw, hidden by context edit | None (no compaction) | `agent-session.ts:3851-3852` |
| M7 | Split-turn summary | When the cut falls inside a user-message span, summarizes `[turnStart, cut)` separately and merges | Cut is not a turn start | Kept tail from the cut | Prefix of the span, in its own summary | Nothing extra | On disk | Same | `compaction.ts:850-856`, `:980-1019` |
| M8 | Iterative summary update | Passes previous summary in `<previous-summary>`, asks to merge | Any compaction with a previous compaction | Kept tail | Previous summary + new messages | Old kept tail is re-summarized | On disk | Same | `compaction.ts:714-729`, `:577-579` |
| M9 | Retain-none compaction | `firstKeptEntryId` = the compaction's own id, so nothing before it is kept | Extension or `appendCompaction(summary, null, ...)` | Nothing before | Everything | Everything before | On disk | Same | `session-manager.ts:1288`; `types.ts:998-1005`; changelog line 578 |
| M10 | Context edit (omit or replace) | Append-only change to one earlier entry's model contribution (user, assistant, toolResult, custom_message). Replace or omit. | Recovery (M3/M6), or extensions via turn-end and before-settle boundary drafts | Everything not edited | None | Omitted entry | Raw, hidden | Changes prefix if the edit lands before the cache point | `session-manager.ts:167-180`, `:1370-1408`; `agent-session.ts:962-963`, `:1239-1272` |
| M11 | Tool output truncation, read | First 2000 lines or 50 KB of a file; notice with `offset=` to continue | Tool call | Head of the file | No | Rest of the file | Re-readable via `offset` | Persisted in transcript | `tools/read.ts:96`, `:182`, `:192`; `tools/truncate.ts:11-12` |
| M12 | Tool output truncation, bash | Keeps the last 2000 lines or 50 KB; full output spilled to a temp file | Tool call | Tail | No | Head | Temp file, path in the notice | Persisted | `tools/bash.ts:255`, `:348-352`; `tools/output-accumulator.ts:1-60`, `:72-117`, `:239` |
| M13 | Search tool caps | grep: 100 matches, 500 chars per line. find: 1000 results. ls: entries. Limit notice only. | Tool call | Head | No | Rest | None (notice only) | Persisted | `tools/grep.ts:41`; `tools/truncate.ts:13`; `tools/find.ts:41`; `tools/grep.ts:78` |
| M14 | Summary input truncation | Each tool result in the summarizer input cut to 2000 chars with a marker | Every summary | Visible text, tool calls | Tool results cut | Tool result tails (summary only) | Not stored; the raw entry is unchanged | None | `compaction/utils.ts:93-104`, `:146-149` |
| M15 | Thinking omitted from summarizer input | Thinking blocks never serialized | Every summary | Text, tool calls | Thinking dropped | Thinking | Not stored in summary | None | `compaction/utils.ts:114-118`, `:130-141` |
| M16 | File-operation tracking | Collects read, written, edited paths from tool calls; carries them forward in `details` | Every summary and branch summary | n/a | n/a | n/a | `details.readFiles`, `details.modifiedFiles` on the entry; text appended to summary | None | `compaction.ts:51-88`, `:904-911`; `utils.ts:12-87` |
| M17 | System-prompt snapshot | Compaction entry stores the system message at its boundary; replayed before the summary | Every compaction | System message | No | Older system messages in kept range | In the entry | Keeps prefix stable across prompt drift | `session-manager.ts:1280-1293`, `:461-464`, `:506` |
| M18 | Branch summarization (`/tree`) | Summarizes the abandoned branch and attaches it at the navigation target | User picks "summarize" in tree navigation | Target branch as-is | Abandoned branch (newest first, within budget) | Oldest entries beyond budget, silently | `branch_summary` entry at target | New branch prefix differs | `agent-session.ts:4060-4185`; `branch-summarization.ts:110-148`, `:197-249`, `:295-386`; `session-manager.ts:1610-1635` |
| M19 | Extension compaction override | Extension replaces or cancels the default summary | `session_before_compact` | Whatever the extension keeps | Extension decides | Extension decides | Compaction entry with `fromHook: true` | Prefix breaks once | `types.ts:791-801`, `:1517-1520`; `agent-session.ts:3189-3224`; `runner.ts:1096-1124` |
| M20 | Extension per-request transform | `context` / `context_with_system` handlers rewrite the messages sent to the model, per call | Every LLM call | Extension decides | Extension decides | Extension decides | Not persisted | Changes prefix every call if it changes content | `runner.ts:1305-1335`; `types.ts:891-905`; `sdk.ts:428-432` |
| M21 | Durable harness compaction | Own task, own cut, own summary entry (see 2.6) | `threshold` / `overflow` / manual | Kept tail from `head` | Previous head marker + pre-cut | Pre-cut | Entries stay in storage | Same | `durable/src/harness/compaction.ts:114-471` |

---

## 4. Prompts (verbatim)

Citations give the file and lines of the quoted text. Interpolations are shown as `${...}`.

### P1. Summarizer system prompt (coding agent)
Source: `src/repos/pi/packages/coding-agent/src/core/compaction/utils.ts:161-163`. Used by every summary call (`compaction.ts:682-693`, `branch-summarization.ts:352`).

```
You are a context summarization assistant. Your task is to read a conversation between a user and an AI assistant, then produce a structured summary following the exact format specified.

Do NOT continue the conversation. Do NOT respond to any questions in the conversation. ONLY output the structured summary.
```

The durable harness copy is identical except `export` (`src/repos/pi/packages/durable/src/harness/compaction.ts:72-74`).

### P2. Compaction summary prompt, initial (no previous summary)
Source: `src/repos/pi/packages/coding-agent/src/core/compaction/compaction.ts:507-538`. Used when `previousSummary` is absent (`compaction.ts:714`).

```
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

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [Ordered list of what should happen next]

## Critical Context
- [Any data, examples, or references needed to continue]
- [Or "(none)" if not applicable]

Keep each section concise. Preserve exact file paths, function names, and error messages.
```

### P3. Compaction summary update prompt (with previous summary)
Source: `src/repos/pi/packages/coding-agent/src/core/compaction/compaction.ts:540-579`. Chosen at `compaction.ts:714`.

`UPDATE_SUMMARIZATION_PROMPT` (577-579):
```
The messages above are NEW conversation messages to incorporate into the existing summary provided in <previous-summary> tags.

${UPDATE_SUMMARIZATION_INSTRUCTIONS}
```

`UPDATE_SUMMARIZATION_INSTRUCTIONS` (540-575):
```
Update the existing structured summary with new information. RULES:
- PRESERVE all existing information from the previous summary
- ADD new progress, decisions, and context from the new messages
- UPDATE the Progress section: move items from "In Progress" to "Done" when completed
- UPDATE "Next Steps" based on what was accomplished
- PRESERVE exact file paths, function names, and error messages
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

## Key Decisions
- **[Decision]**: [Brief rationale] (preserve all previous, add new)

## Next Steps
1. [Update based on current state]

## Critical Context
- [Preserve important context, add new if needed]

Keep each section concise. Preserve exact file paths, function names, and error messages.
```

### P4. Summarizer user message wrapper (history)
Source: `src/repos/pi/packages/coding-agent/src/core/compaction/compaction.ts:715-729`.
```
<conversation>
${conversationText}
</conversation>

<previous-summary>
${previousSummary}
</previous-summary>

${basePrompt}
```
The `<previous-summary>` block is present only when there is a previous summary. `basePrompt` is P2 or P3. With custom instructions (`compaction.ts:715-717`): `${basePrompt}\n\nAdditional focus: ${customInstructions}`.

### P5. Turn-prefix (split turn) prompt
Source: `src/repos/pi/packages/coding-agent/src/core/compaction/compaction.ts:929-942`. Wrapper at `compaction.ts:1078-1081`.

```
The messages above are earlier context from an ongoing conversation. Later messages are stored separately and do not need to be reconstructed.

Create a concise checkpoint of the user's request and the progress shown above. This checkpoint will be placed before the later messages so the conversation can continue with the necessary context.

## Original Request
[What did the user ask for?]

## Progress So Far
- [Key decisions and work completed in these messages]

## Context Needed to Continue
- [Information from these messages needed to understand the later work]

Only summarize information explicitly present above. Do not infer or recreate later messages.
```

Wrapper (`compaction.ts:1078`): `# Conversation\n${conversationText}\n\n# Instructions\n${TURN_PREFIX_SUMMARIZATION_PROMPT}`, plus `\n\nAdditional focus: ${customInstructions}` when set (`:1079-1081`).

Merge of the two summaries (`compaction.ts:1018`):
```
${historyText}

---

**Turn Context (split turn):**

${turnPrefixResult.text}
```

### P6. Branch summary prompt and preamble
Source: `src/repos/pi/packages/coding-agent/src/core/compaction/branch-summarization.ts:255-287` (preamble 255-258; prompt 260-287). Wrapper at `branch-summarization.ts:338`.

Preamble (`:255-258`), prepended to the model output (`:374`):
```
The user explored a different conversation branch before returning here.
Summary of that exploration:

```

Prompt (`:260-287`):
```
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

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [What should happen next to continue this work]

Keep each section concise. Preserve exact file paths, function names, and error messages.
```

Branch wrapper (`branch-summarization.ts:338`): `<conversation>\n${conversationText}\n</conversation>\n\n${instructions}`. `instructions` is the prompt, or `BRANCH...PROMPT\n\nAdditional focus: ${customInstructions}`, or `customInstructions` alone when `replaceInstructions` is set (`:331-337`).

Note: the branch prompt has no "## Critical Context" section (docs confirm: `src/web/pi-docs-compaction.md:347`).

### P7. Summary wrappers as the model sees them
Source: `src/repos/pi/packages/coding-agent/src/core/messages.ts:11-24`.
```
COMPACTION_SUMMARY_PREFIX:
The conversation history before this point was compacted into the following summary:

<summary>

COMPACTION_SUMMARY_SUFFIX:
</summary>

BRANCH_SUMMARY_PREFIX:
The following is a summary of a branch that this conversation came back from:

<summary>

BRANCH_SUMMARY_SUFFIX:
</summary>
```
These wrap the summary text when it is converted to a user message (`messages.ts:170-183`). Note that the branch prefix and the branch preamble (P6) both exist, so a branch summary reaches the model with two introductions.

### P8. Durable harness summary prompt
Source: `src/repos/pi/packages/durable/src/harness/compaction.ts:76`. Identical to P2 except this first sentence, which is added:
`If the conversation starts with an earlier summary, preserve its information and fold the newer messages into it.`
(Verified by `diff` of the two prompt blocks.)

### P9. Example extension summary prompt (custom compaction)
Source: `src/repos/pi/packages/coding-agent/examples/extensions/custom-compaction.ts:55-70`. The extension calls a different model here (`:28`).
```
You are a conversation summarizer. Create a comprehensive summary of this conversation that captures:${previousContext}

1. The main goals and objectives discussed
2. Key decisions made and their rationale
3. Important code changes, file modifications, or technical details
4. Current state of any ongoing work
5. Any blockers, issues, or open questions
6. Next steps that were planned or suggested

Be thorough but concise. The summary will replace the ENTIRE conversation history, so include all information needed to continue the work effectively.

Format the summary as structured markdown with clear sections.

<conversation>
${conversationText}
</conversation>
```
`${previousContext}` is `\n\nPrevious session summary for context:\n${previousSummary}` when present (`custom-compaction.ts:46`). Note the sentence "The summary will replace the ENTIRE conversation history", which is not true of this example (see section 8).

---

## 5. Data structures and persistence

- **File format.** JSONL. First line is a header `{type: "session", version: 3, id, timestamp, cwd, parentSession?}` (`session-manager.ts:41`, `:43-50`). Each following line is an entry (`:57-62`). Current version is 3. Migrations v1 to v2 (add tree ids, convert `firstKeptEntryIndex` to `firstKeptEntryId`) and v2 to v3 (rename `hookMessage` to `custom`) are in `session-manager.ts:286-347`.
- **Location.** `~/.pi/agent/sessions/--<cwd-encoded>--/<timestamp>_<id>.jsonl` (`session-manager.ts:589-594`, `:1080`; `src/repos/pi/packages/coding-agent/src/core/config.ts:581`, `:610`).
- **Compaction entry.** `{type: "compaction", id, parentId, timestamp, summary, firstKeptEntryId, tokensBefore, details?, usage?, fromHook?, systemMessage?}` (`session-manager.ts:91-104`). `details` for pi-generated summaries is `{readFiles, modifiedFiles}` (`compaction.ts:51-55`, `:1055`).
- **Branch summary entry.** `{type: "branch_summary", fromId, summary, details?, usage?, fromHook?}` (`session-manager.ts:106-116`).
- **Context edit entry.** `{type: "context_edit", targetId, replacement: null | {content}}` (`session-manager.ts:175-180`). Replacement is limited to editable message kinds (`:1384-1390`).
- **Writes.** Every entry is appended with `appendFileSync` (`session-manager.ts:1187`). Whole-file rewrites happen only on first flush (`:1177-1181`, `wx`), migration (`:1043`, `:1093`), and fork or new-file branching (`:1683-1730`, `:1870-1873`). There is no path that deletes entries. Compaction only appends.
- **Recoverable after compaction?** Yes. The full raw history stays on disk. A compaction is a node in the tree; `buildContextEntries` only changes what is projected for the path through it (`session-manager.ts:476-512`). Navigating to a leaf before the compaction gives the full pre-compaction context back, because that path has no compaction node (`buildSessionPath`, `:390-416`). Docs say omitted raw entries "remain stored" [doc: `src/web/pi-docs-compaction.md:138`].
- **Persisted summary text.** Plain text, with the file blocks appended (`compaction.ts:1043-1044`). Blog says so too [blog: `src/web/earendil-compaction-in-pi.md:137`].
- **Tool output.** Truncated tool outputs are stored truncated (the tool's returned text). Bash full output is in a temp file (section 3, M12). Read output is re-readable via `offset` (M11).
- **Durable harness storage.** Entries and a `LiveDoc` holding compaction status (`durable/src/harness/live.ts`), summary entries as `CompactionEntry` with `head` (`durable/src/harness/compaction.ts:439-470`).

---

## 6. Claims and evidence

| # | Claim | Where claimed | Evidence in the source | Rating |
|---|---|---|---|---|
| C1 | Default `reserveTokens` 16384, `keepRecentTokens` 20000 | doc `src/web/pi-docs-compaction.md:79`, `:93`, `:569-571`; blog `src/web/earendil-compaction-in-pi.md:110` | Code: `compaction.ts:126-130`, `settings-defaults.ts:9-13` | Strong (config, not evaluated) |
| C2 | "Pi's current default of 20 thousand tokens comes out to roughly 5 to 20 turns" | blog `src/web/earendil-compaction-in-pi.md:110` | No measurement in repo. Token estimate is chars/4, so the turn count depends on tool output size. | None |
| C3 | Summary requests use the model's output limit, reduced to fit | doc `src/web/pi-docs-compaction.md:79` | Code: `compaction.ts:603-608` sets no `maxTokens`; provider clamp `simple-options.ts:18-22`, `:36-46`; `anthropic-messages.ts:964`, `:994`. Changelog `CHANGELOG.md:36`, `:60` (#9512, #9075). | Medium (code plus changelog; no test checked) |
| C4 | Summary requests do not write prompt cache | doc `src/web/pi-docs-compaction.md:59` | Code: `compaction.ts:628-632` (`cacheRetention: "none"`, fresh session id) | Strong (code); no measurement |
| C5 | Compaction breaks the prompt cache and the post-compaction prefix is recomputed | doc `src/web/pi-docs-compaction.md:59`; blog `src/web/earendil-compaction-in-pi.md:140-161` | Structural only: the projection changes the message prefix. No cache-hit measurement in repo. | Weak (structural) |
| C6 | Tool results truncated to 2000 characters in summaries | doc `src/web/pi-docs-compaction.md:409` | Code: `compaction/utils.ts:93-94`, `:146-149` | Strong (code); no tuning evidence |
| C7 | Thinking omitted from summaries to keep requests small | doc `src/web/pi-docs-compaction.md:407`; changelog `CHANGELOG.md:162` | Code: `compaction/utils.ts:114-118`. No test measuring the size effect. | Weak (rationale only) |
| C8 | The compaction request "doesn't use any of the existing conversation history, which means it can use a different LLM model without incurring any unnecessary cost" | blog `src/web/earendil-compaction-in-pi.md:124` | Code: summary context is standalone (`compaction.ts:682-693`). But the default summarizer uses the session's current model (`agent-session.ts:572-609`, `:2796-2805`). A cheaper model needs an extension (`examples/extensions/custom-compaction.ts:28`). | Weak (structural; cost claim not measured) |
| C9 | Pi "checks for auto-compaction after a turn ends" | blog `src/web/earendil-compaction-in-pi.md:100` | Code shows several sites, including mid-run (T1, `agent-session.ts:898-906`). Blog is out of date. | Contradicted in part by code |
| C10 | Compaction prompt "focuses on the fact that there is a lot ... no longer relevant" | blog `src/web/earendil-compaction-in-pi.md:115` | Qualitative. Prompt text is P2, which says "another LLM will use to continue the work". | None (no evaluation) |
| C11 | Summaries preserve exact file paths, function names, error messages | prompts P2, P3 | Instruction only (`compaction.ts:538`, `:575`). No test checks it. | None |
| C12 | Summary is accurate and "a handoff briefing" | blog `src/web/earendil-compaction-in-pi.md:115` | No quality eval in repo (`packages/evals` has none). | None |
| C13 | "This is conservative (overestimates tokens)" for chars/4 | code comment `compaction.ts:295-297` | Not measured. The ai package uses 3.5 chars/token (`ai/src/utils/estimate.ts:15`), which estimates more tokens per char than chars/4. | None |
| C14 | Summarization retries transient provider failures using the configured policy | changelog `CHANGELOG.md:1304`, `:1312` | Code: `compaction.ts:618-638` (`retryAssistantCall`). Test coverage not checked. | Medium (code, no test checked) |
| C15 | Regression coverage for named bugs (split turn instructions, tree during compaction, cancellation races, recovery omits tool results) | changelog `CHANGELOG.md:70`, `:694`, `:684`; test names `test/suite/regressions/11227-recovery-omits-tool-results.test.ts`, `9340-9777-auto-compaction-cancellation.test.ts` | Test files exist. Assertions not read in full. | Medium (existence confirmed) |
| C16 | Mechanics unit tests: cut point, split turn, re-summarization, repeated compaction | `test/compaction.test.ts:297-400`, `:523-569` | Read: tests assert the cut and re-summary behavior. | Strong for mechanics |

No benchmark, token-savings figure, or "SOTA" claim appears in the sources read. The blog ends with an "Experiment" section that asks the reader to try a custom prompt [blog: `src/web/earendil-compaction-in-pi.md:166`]; it has no data.

Blog drift: the blog cites `utils.ts#L152-L158` and `compaction.ts#L463-L498` at commit `47610217` [blog: `src/web/earendil-compaction-in-pi.md:120`, `:122`]. In HEAD the same text sits at `utils.ts:161-163` and `compaction.ts:507-538`. The blog also says the compaction is appended "after the compaction request" and that the summary is the only thing kept; that is still true for kept tails.

---

## 7. Extension and hook API (exact)

Sources: `src/repos/pi/packages/coding-agent/src/core/extensions/types.ts` (event types), `runner.ts` (dispatch), `agent-session.ts` (call sites), `index.ts` (exports).

### 7.1 `session_before_compact`
- **Fired** before any summarization, for manual, threshold, and overflow compactions. Manual: `agent-session.ts:2861-2870`. Auto: `:3189-3198`.
- **Input** `SessionBeforeCompactEvent` (`types.ts:791-801`):
  - `preparation: CompactionPreparation` (`compaction.ts:759-775`): `firstKeptEntryId`, `messagesToSummarize`, `turnPrefixMessages`, `isSplitTurn`, `tokensBefore`, `previousSummary?`, `fileOps`, `settings`.
  - `branchEntries: SessionEntry[]` (full current branch).
  - `customInstructions?` (manual only; always `undefined` for auto, `agent-session.ts:3194`).
  - `reason: "manual" | "threshold" | "overflow"`.
  - `willRetry: boolean`.
  - `signal: AbortSignal`.
- **Output** `SessionBeforeCompactResult` (`types.ts:1517-1520`): `{cancel?: boolean; compaction?: CompactionResult}`.
  - `cancel: true` aborts. Manual throws "Compaction cancelled" (`agent-session.ts:2872-2875`). Auto throws the same, with `aborted` set (`:3200-3203`, `:3279`).
  - `compaction` supplies the summary. `CompactionResult` (`compaction.ts:104-114`): `{summary, firstKeptEntryId, tokensBefore, estimatedTokensAfter?, usage?, details?}`. Used as given (`agent-session.ts:3218-3224`). The entry is marked `fromHook` (`:3207`, `:3242`).
  - Returning nothing falls through to Pi's default summarizer.
- **Dispatch rules** (`runner.ts:1096-1124`): handlers run in extension load order. A truthy result replaces the running result (`:1105-1106`). `cancel` returns immediately (`:1107-1109`). A handler that throws is reported with `emitError` and the loop continues (`:1110-1118` area). **Consequence:** a later handler that returns `{}` overwrites an earlier `{compaction}`, since `{}` is truthy.
- **No validation** of the returned `firstKeptEntryId`. `appendCompaction` stores it (`session-manager.ts:1288`). If it does not occur on the path, `buildContextEntries` never sets `foundFirstKept` and drops **all** raw pre-compaction entries from context (`session-manager.ts:499-509`).

### 7.2 `session_compact`
- Fired after the compaction entry is appended. Input `SessionCompactEvent` (`types.ts:803-812`): `{compactionEntry, fromExtension, reason, willRetry}`. Emitted at `agent-session.ts:2926-2934` (manual) and `:3252-3260` (auto). No return value.

### 7.3 `session_compact_failed`
- Fired on failure or abort. Input `SessionCompactFailedEvent` (`types.ts:814-827`): `{reason, errorMessage?, aborted, willRetry, fromExtension}`. Emitted at `agent-session.ts:2967-2973`, `:3096-3102` (overflow with recovery exhausted), `:3294-3300`. Docs say it exists for telemetry pairing [doc: `src/web/pi-docs-compaction.md:506`].

### 7.4 Boundary drafts that can append a compaction
- `turn_end` and `agent_before_settle` return `BoundaryResult` (`types.ts:1028-1031`) with `entries?: SessionBoundaryDraft[]`. Drafts can be `custom`, `custom_message`, `context_edit`, or `compaction` (`types.ts:1007-1011`).
- `CompactionEntryDraft` (`types.ts:998-1005`): `{type: "compaction", summary, firstKeptEntryId: string | null, details?, usage?}`. `null` makes a retain-none compaction.
- Applied in `agent-session.ts:946-985`. For `compaction` drafts, `tokensBefore` is recomputed by the session (`:965-978`).
- `context_edit` draft: `{type: "context_edit", targetId, replacement: null | {content}}` (`types.ts:992-996`). This is the public primitive for masking or replacing any earlier model-visible entry, append-only (`agent-session.ts:962-963`, `session-manager.ts:1370-1408`).

### 7.5 `context` and `context_with_system` (per call)
- `context` (`types.ts:891-898`): `{messages: AgentMessage[]}` without system messages. Handler may return `{messages}` or edit in place.
- `context_with_system` (`types.ts:899-905`): full transcript. Output used as returned.
- Runner and order: `runner.ts:1305-1335` (context first, then context_with_system). These run before every LLM call. Results are not persisted. Pi restores the prompt and tool state after `context` handlers (`types.ts:884-889`).

### 7.6 `session_before_tree` (branch summary)
- Input `SessionBeforeTreeEvent` (`types.ts:853-857`): `{preparation: TreePreparation, signal}`. `TreePreparation` (`types.ts:838-850`): `{targetId, oldLeafId, commonAncestorId, entriesToSummarize, userWantsSummary, customInstructions?, replaceInstructions?, label?}`.
- Output `SessionBeforeTreeResult` (`types.ts:1521-1534` area): `{cancel?, summary?: {summary, details?, usage?}, customInstructions?, replaceInstructions?, label?}`.
- Emitted at `agent-session.ts:4087-4100` area. Default summarizer at `:4125`. Summary attached at `:4175`.

### 7.7 Extension-callable helpers
- `ctx.getContextUsage(): ContextUsage | undefined` where `ContextUsage = {tokens: number | null; contextWindow: number; percent: number | null}` (`types.ts:312-318`, `:366`).
- `ctx.compact(options?)`: `CompactOptions = {customInstructions?, onComplete?(result), onError?(error)}` (`types.ts:320-324`, `:367-368`, `:2230-2231`).
- Exported from the package (`src/repos/pi/packages/coding-agent/src/index.ts:30-50`): `compact`, `prepareCompaction`-related types, `generateSummary`, `generateSummaryWithUsage`, `generateBranchSummary`, `serializeConversation`, `estimateTokens`, `calculateContextTokens`, `shouldCompact`, `findCutPoint`, `prepareBranchEntries`, `collectEntriesForBranchSummary`, `DEFAULT_COMPACTION_SETTINGS`, `convertToLlm`. Docs list these [doc: `src/web/pi-docs-compaction.md:249-250`, `:465-469`].

### 7.8 Example extension
`src/repos/pi/packages/coding-agent/examples/extensions/custom-compaction.ts`. Summarizes `[...messagesToSummarize, ...turnPrefixMessages]` (`:35`) with Gemini Flash (`:28`), then returns `{compaction: {summary, firstKeptEntryId, tokensBefore, usage}}` (`:102-109`). The header says it "Summarizes ALL messages ... keeping only the summary" (`:4-8`). The code keeps the tail because it returns `firstKeptEntryId` from the preparation. See section 8.

### 7.9 Durable harness hook (for comparison)
- `beforeCompact(compaction: {reason, entries, messages, firstKept, instructions?}, api, context)` returns `{decline: true}` or `{summary: string}`. First decision wins (`durable/src/harness/types.ts:1041-1056`, `durable/src/harness/compaction.ts:131-136`).

---

## 8. Ideas worth stealing, and weaknesses

### 8.1 Ideas worth stealing
1. **Context is a projection of an append-only tree.** Compaction is a node with `firstKeptEntryId`, not a deletion. The raw history stays, branching still works, and `/tree` can recover pre-compaction context (`session-manager.ts:476-573`, `:390-416`).
2. **Cut selection that never splits a tool pair, plus a split-turn summary.** Cuts are on turn-like messages (`compaction.ts:351-364`, `:389-393`). When one user span is too big, the early part gets its own summary and the recent part stays raw (`compaction.ts:850-856`, `:980-1019`). This is the right shape for coding agents, where one user request can run 50 tool calls.
3. **Failed attempts are hidden, not deleted.** Overflow and transient-retry failures are omitted with append-only `context_edit null`, with tool results kept paired (`agent-session.ts:1239-1272`, `:3851-3852`). The attempt is still auditable.
4. **Usage-anchored estimation with invalidation.** Provider usage is trusted only if newer than the last compaction or edit (`compaction.ts:227-262`; `agent-session.ts:3122-3145`). This prevents stale usage from re-triggering compaction after a compaction (`agent-session.ts:3032-3040`).
5. **System-prompt snapshot in the compaction entry** (`session-manager.ts:1280-1293`, `:461-464`). The post-compaction prefix keeps the system bytes, which helps the cache.
6. **Standalone summary request.** No conversation history, no tools (`compaction.ts:682-693`, `:746-748`), no cache writes (`:628-632`), fresh session id (`:631`). It can run on a different model via an extension.
7. **Guards against bad summaries.** A `length` stop or a tool call in the summary is rejected (`compaction.ts:585-593`, `:746-748`). The durable harness additionally requires text and rejects tool calls (`durable/src/harness/compaction.ts:354-372`, `summaryText`).
8. **Plain-text serialization that stops continuation.** `[User]:`, `[Assistant]:`, `[Assistant tool calls]:`, `[Tool result]:` tags plus the "Do NOT continue" system prompt (`compaction/utils.ts:120-155`, `:161-163`).
9. **File-operation ledger carried through summaries** (`compaction.ts:60-88`; `utils.ts:12-72`), with an explicit rule that extension-generated summaries do not inherit it (`compaction.ts:70`).
10. **Per-model budgets** (`settings-manager.ts:846-893`; durable `compaction.ts:267-282`). Small and large windows share a harness.
11. **Durable harness defensive candidate rule** (`durable/src/harness/compaction.ts:304-325`): never cut between an assistant's tool calls and their results, even when user messages are interleaved.
12. **Tool-output spill to file** with the path in the notice (`tools/output-accumulator.ts`, `tools/bash.ts:348-352`). Keeps the model's context small without losing the output.

### 8.2 Weaknesses and risks

1. **Lossy compounding summaries.** Each compaction re-summarizes the previous summary plus the previous kept tail (`compaction.ts:876-894`). The update rules say "If something is no longer relevant, you may remove it" (`compaction.ts:546`). Nothing anchors goals or constraints across rounds. Drift accumulates with each cycle. [inf, untested]
2. **Summary request can itself overflow.** `generateSummaryWithUsage` sends all of `messagesToSummarize` in one request (`compaction.ts:721-725`). `clampMaxTokensToContext` only shrinks output (`simple-options.ts:18-22`). `reserveTokens` is explicitly unused (`compaction.ts:648-649`, `:698-700`). If the pre-cut history is larger than the window (for example after a very long single run that never triggered), the summary call fails with the same overflow. No chunking or hierarchical fallback found. [inf, not run]
3. **Kept tail is raw and not bounded.** The tail keeps full tool outputs. `keepRecentTokens` counts their size, but nothing shrinks a big tool result that lands in the tail. A single `read` can add about 12.8k estimated tokens (50 KB at chars/4). The cut snaps forward (`compaction.ts:472-476`), so the tail can be a lot smaller or larger than 20k.
4. **Two estimators.** chars/4 for the threshold and the cut (`compaction.ts:298-349`) versus chars/3.5 for output clamping (`ai/src/utils/estimate.ts:15`, `simple-options.ts:20`). Without usage, the threshold uses chars/4, which underestimates dense code and JSON relative to 3.5. The "conservative" comment (`compaction.ts:295-297`) is unverified. [inf]
5. **Extension `firstKeptEntryId` not validated.** A wrong ID silently drops the whole pre-compaction raw context (`session-manager.ts:499-509`). Nothing in `appendCompaction` (`:1271-1297`) or the call sites (`agent-session.ts:3218-3242`) checks it.
6. **Extension handler chaining overwrites.** A later truthy result overwrites an earlier `compaction` (`runner.ts:1105-1106`). `{}` counts. Errors inside a handler are reported but do not stop the chain (`runner.ts:1110-1118` area). [code]
7. **Example docs contradict code.** `custom-compaction.ts:4-8` says it "Summarizes ALL messages ... keeping only the summary". Lines 35 and 102-109 show that it summarizes only messages before `firstKeptEntryId` and keeps the tail. The example prompt also says "The summary will replace the ENTIRE conversation history" (`:64`). Anyone copying this example gets the wrong mental model.
8. **File lists miss shell edits.** Only `read`, `write`, and `edit` tool calls with a `path` are tracked (`compaction/utils.ts:47-61`). Changes made through `bash` (for example `sed -i`, `>` redirection) are invisible to `modifiedFiles`. Files touched only in the kept tail do not appear until they are summarized (`compaction.ts:904`, which uses only `messagesToSummarize`). [code]
9. **File blocks may be duplicated across rounds.** The stored summary text includes `<read-files>` and `<modified-files>` blocks (`compaction.ts:1043-1044`). The next round feeds that text back as `<previous-summary>` (`:726-728`), and the new summary is again followed by freshly computed blocks. If the model echoes the old blocks, they appear twice. No test found for this (`rg "read-files" test` returned nothing). [inf, not run]
10. **Thinking is dropped from summary input** (`compaction/utils.ts:114-118`). Decisions reasoned out only in thinking do not reach the summary. The changelog frames this as a size fix [changelog: `CHANGELOG.md:162`]. It is a real loss.
11. **Branch summaries silently drop old entries.** `prepareBranchEntries` walks newest to oldest and breaks at the budget (`branch-summarization.ts:221-246`). No marker is inserted. The budget is `contextWindow - 16384` (`branch-summarization.ts:315-316`), defaulting to a 128k window if unknown (`:315`). The preamble still says "Summary of that exploration" (`:255-258`).
12. **Two cut algorithms.** The exported `findCutPoint` (`compaction.ts:446-501`) is not used by production (grep). It lacks the recovery-omission logic (`:818-843`). Its test is named "based on actual token differences" (`test/compaction.test.ts:298`), but it estimates from chars, not usage. Dead-code drift risk.
13. **Mid-run compaction breaks cache mid-task.** T1 can fire between tool batches of one user request (`agent-session.ts:898-906`). The prefix changes in the middle of work, not just at the turn boundary the blog describes.
14. **Summary model is the session model by default** (`agent-session.ts:572-609`). A small model cannot be chosen without an extension. Quality depends on the expensive model.
15. **Full-file load and per-request projection.** `parseSessionEntries` reads the whole JSONL (`session-manager.ts:355-370`). `_compactBeforeNextAssistantResponse` rebuilds the projection each turn (`agent-session.ts:777`), and `buildSessionPath` is O(depth) (`:390-416`). Cost grows with session length. Not measured. [inf]
16. **Threshold check uses the session model's limits.** `_exceedsCompactionThreshold` reads the settings and window from `this.model` (`agent-session.ts:766-774`), even when T2 routes to another model. [code, impact not tested]
17. **Durable harness uses a fixed output cap** `min(0.8 * reserveTokens, model.maxTokens)` (`durable/src/harness/compaction.ts:151-154`), while the coding agent moved to the model limit (changelog `CHANGELOG.md:36`). Two implementations disagree on summary budget.

---

## 9. Coverage

### 9.1 Files opened (read in full or in the cited ranges)

Pi repo, coding agent, compaction:
- `src/repos/pi/packages/coding-agent/src/core/compaction/compaction.ts` (1-1104, full)
- `src/repos/pi/packages/coding-agent/src/core/compaction/branch-summarization.ts` (1-386, full)
- `src/repos/pi/packages/coding-agent/src/core/compaction/utils.ts` (1-163, full)
- `src/repos/pi/packages/coding-agent/src/core/compaction/index.ts` (1-7, full)

Pi repo, coding agent, session and orchestration:
- `src/repos/pi/packages/coding-agent/src/core/session-manager.ts` (40-200, 268-600, 1120-1300, 1360-1420, 1600-1640 ranges)
- `src/repos/pi/packages/coding-agent/src/core/agent-session.ts` (355-380, 572-609, 755-1000, 1239-1272, 1920-2025, 2784-3300, 3835-3870, 4040-4185, 4393-4400 ranges)
- `src/repos/pi/packages/coding-agent/src/core/messages.ts` (1-30, 140-200)
- `src/repos/pi/packages/coding-agent/src/core/settings-defaults.ts` (1-25)
- `src/repos/pi/packages/coding-agent/src/core/settings-schema.ts` (10-40)
- `src/repos/pi/packages/coding-agent/src/core/settings-manager.ts` (50-62, 830-905)
- `src/repos/pi/packages/coding-agent/src/core/sdk.ts` (425-435)
- `src/repos/pi/packages/coding-agent/src/core/config.ts` (grep only, lines 581, 610)

Pi repo, extensions:
- `src/repos/pi/packages/coding-agent/src/core/extensions/types.ts` (ranges 308-330, 780-930, 990-1050, 1036-1085, 1450-1460, 1505-1540, 1615-1660, 2225-2235)
- `src/repos/pi/packages/coding-agent/src/core/extensions/runner.ts` (200-225, 1075-1130, 1300-1335)
- `src/repos/pi/packages/coding-agent/src/index.ts` (30-60, export list)
- `src/repos/pi/packages/coding-agent/examples/extensions/custom-compaction.ts` (1-117, full)

Pi repo, tools:
- `src/repos/pi/packages/coding-agent/src/core/tools/truncate.ts` (1-40, plus grep)
- `src/repos/pi/packages/coding-agent/src/core/tools/output-accumulator.ts` (1-60, grep for temp file)
- `src/repos/pi/packages/coding-agent/src/core/tools/bash.ts` (grep for truncation text, lines 59, 255, 348-352)
- `src/repos/pi/packages/coding-agent/src/core/tools/read.ts` (grep, lines 96, 182, 192)
- `src/repos/pi/packages/coding-agent/src/core/tools/grep.ts`, `find.ts`, `ls.ts` (grep for limits)

Pi repo, agent loop and AI:
- `src/repos/pi/packages/agent/src/agent-loop.ts` (180-300, 385-420)
- `src/repos/pi/packages/ai/src/utils/overflow.ts` (1-195, full)
- `src/repos/pi/packages/ai/src/utils/estimate.ts` (1-117, full)
- `src/repos/pi/packages/ai/src/api/simple-options.ts` (1-80)
- `src/repos/pi/packages/ai/src/api/anthropic-messages.ts` (grep lines 68, 964, 994)

Pi repo, durable harness:
- `src/repos/pi/packages/durable/src/harness/compaction.ts` (1-500 read in ranges 1-250, 250-500)
- `src/repos/pi/packages/durable/src/harness/agent.ts` (20-40)
- `src/repos/pi/packages/durable/src/harness/generation.ts` (grep, 228-252, 436-470)
- `src/repos/pi/packages/durable/src/harness/types.ts` (550-600, 1036-1065)
- `src/repos/pi/packages/durable/src/harness/context.ts` (grep for head marker)
- `src/repos/pi/packages/durable/src/harness/live.ts` (grep, 249-272)

Pi repo, docs, changelog, tests:
- `src/repos/pi/packages/coding-agent/docs/compaction.md` (1-60 read; rest spot-checked against the web copy)
- `src/repos/pi/packages/coding-agent/CHANGELOG.md` (grep for compaction, selected lines)
- `src/repos/pi/packages/coding-agent/test/compaction.test.ts` (test names, 297-400, 523-569)
- `src/repos/pi/packages/coding-agent/test/suite/regressions/11227-recovery-omits-tool-results.test.ts` (existence only)

Web (ROOT):
- `src/web/earendil-compaction-in-pi.md` (1-172, full)
- `src/web/pi-docs-compaction.md` (1-620, full)

Scratch (not under ROOT, not in the reports): diffs of prompts were written to the session scratchpad only.

### 9.2 Searches run

- `rg -n "compact|Compact" --type ts -l packages` (file list)
- `rg -n "compaction|Compaction" --type ts -l packages`
- `rg -n "compact|Compact|overflow|Overflow" coding-agent/src/core/agent-session.ts`
- `rg -n "compaction|keepRecent|reserveTokens"` in settings files
- `rg -n "CompactionEntry|ContextEditEntry|BranchSummaryEntry|buildSessionProjection|sessionEntryToContextMessages|getLatestCompactionEntry|appendCompaction|appendContextEdit|_rewriteFile|appendFileSync|writeFileSync"` in session-manager.ts
- `rg -n "findCutPoint|findValidCutPoints|findTurnStartIndex|buildContextEntries|getMessagesFromProjectedEntryForCompaction|isTurnStartEntry"` (dead-code check)
- `rg -n "_omitRecoveryAttempt|_failedResponse|appendContextEdit|context_edit"` in agent-session.ts
- `rg -n "session_before_compact"` across the repo (found docs, examples, tests, types, runner, agent-session)
- `rg -n "DEFAULT_MAX_(LINES|BYTES)|export function truncate"` in tools
- `rg -n "tempfile|fullOutput|tmp|spill"` in tools
- `rg -n "utils/estimate|estimateMessageTokens|estimateTextTokens"` in packages
- `rg -n "buildBaseOptions|clampMaxTokensToContext"` in ai/src/api
- `rg -n "emitContext|type: \"context\""` in coding-agent
- `rg -n "read-files|modified-files"` in coding-agent (test and src)
- `rg -il "compaction|compact" packages/evals` (no results)
- `rg -n "compaction" CHANGELOG.md` (selected lines)
- `rg -n "isCandidate|selectCut|summarizedMessages|estimateContext|cutOffTooOften"` in durable

### 9.3 Relevant things I did not get to

- `src/repos/pi/packages/coding-agent/src/core/session-manager.ts` lines 600-1120, 1300-1360, 1420-1600, 1640-2028 (session listing, forks, labels, export helpers). Not read in detail.
- `src/repos/pi/packages/coding-agent/src/core/agent-session.ts` other parts (queueing, retries, cache warmer `cache-warmer.ts`, cache stats `cache-stats.ts`, `usage-totals.ts`).
- `src/repos/pi/packages/coding-agent/src/core/extensions/types.ts` lines 1-300, 330-780, 930-990, 1085-1450 (other events, UI types, `ExtensionAPI`).
- `src/repos/pi/packages/coding-agent/src/core/compaction/compaction.ts` test-visible helpers `estimateProjectedContextTokens` callers in TUI.
- `src/repos/pi/packages/coding-agent/src/core/tools/output-accumulator.ts` lines 60-260 (streaming and temp-file details).
- `src/repos/pi/packages/coding-agent/src/core/export-html/*` and `session-export.ts`: whether exports include omitted entries (docs say yes).
- `src/repos/pi/packages/coding-agent/src/core/bug-report.ts` (uses `serializeConversation`).
- Codemode nested calls (`src/repos/pi/packages/coding-agent/src/extensions/codemode/*`, `compaction-nested-calls.test.ts`).
- `src/repos/pi/packages/durable/src/harness/generation.ts` (full), `live.ts` (full), `context.ts` (full), `submissions.ts`: the durable harness's background compaction and boundaries.
- `src/repos/pi/packages/coding-agent/examples/extensions/` other examples mentioned in the changelog (handoff, Q&A) [changelog: `CHANGELOG.md:1133`].
- `src/repos/pi/packages/coding-agent/docs/extensions.md` (the extension API doc, which lists `session_before_compact`).
- `src/repos/pi/packages/coding-agent/docs/sessions.md` (user workflow referenced by the docs).
- `src/repos/pi/packages/ai/src/utils/retry.ts` (`retryAssistantCall`).
- `src/repos/pi/packages/coding-agent/src/core/cache-warmer.ts` and `cache-stats.ts` (prompt-cache behavior that interacts with compaction; `CACHE_WARMING_MODES` in `settings-manager.ts:53-54`).

---

## 10. Follow-ups

1. **Verify** section 8.2 items 2 (summary overflow), 9 (duplicated file blocks), and 13 (mid-run cache break) with a targeted test that runs the summary path on an over-window history. Not run here per the brief.
2. **Read** `src/repos/pi/packages/coding-agent/docs/extensions.md` for the documented contract of `session_before_compact` and the `context` event, and compare with `types.ts`.
3. **Read** `src/repos/pi/packages/durable/src/harness/generation.ts` and `live.ts` in full. The durable harness has background compaction (`backgroundTokens`), a restart limit, and a submission-based placement that may differ from the coding agent in ways the docs do not describe.
4. **Trace** the changelog history of `compaction.ts`: `CHANGELOG.md` lines 36, 60, 162, 578, 586-588, 684, 806, 1287, 1304, 1312. These record the fixes that produced the current design, including the removal of the fixed summary cap (#9512) and the retain-none input.
5. **Check** `src/repos/pi/packages/coding-agent/test/compaction-extensions.test.ts` and `compaction-extensions-example.test.ts` for what extension compaction behavior is tested (for the `{}`-overwrite and `firstKeptEntryId` cases).
6. **Outbound links** cited by the sources (not fetched): `https://pi.dev/docs/latest/compaction` (blog link target), `https://github.com/earendil-works/pi/blob/47610217098d9ba8f22d223fa7c1413f9f5fd759/...` (blog's pinned commit), `https://www.trychroma.com/research/context-rot` (blog, on context degradation, `src/web/earendil-compaction-in-pi.md:74`), `https://earendil.com/posts/pi-durable/` and `https://earendil.com/posts/pi-1-0/` (docs banner, `src/web/pi-docs-compaction.md:3`).
7. **Compare** Pi's default against the other sources in this pipeline on the same axes: verbatim tail sizing (20k estimated), summary schema (Goal / Constraints / Progress / Key Decisions / Next Steps / Critical Context), and file-list tracking (read and write tools only).

No instructions embedded in the sources were found that targeted this explorer. The only imperative text in the blog is a suggestion to the reader to ask Pi for a custom compaction extension [blog: `src/web/earendil-compaction-in-pi.md:166`], which is content and was not acted on.
