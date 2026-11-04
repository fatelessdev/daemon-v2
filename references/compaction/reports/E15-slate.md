# E15: Random Labs Slate (slatecli 0.0.32 bundle, slate 1.0.45 wrapper)

Scope: `src/web/randomlabs-slate.md` (blog digest), `src/npm/randomlabs-slatecli-0.0.32/package` (deprecated May-2025 sliding-window CLI, 11.8 MB minified bundle), `src/npm/randomlabs-slate-1.0.45/package` (current wrapper, native binary not present).

Citation key. Paths are relative to ROOT. Bundle citations are `src/npm/randomlabs-slatecli-0.0.32/package/dist/index.js`, all of which sit on bundle line 3, so they are given as **byte offsets** (`@b<offset>`, from `rg -b` or a byte search). Confidence tags:
- **[V]** verified in code (decoded and read)
- **[C]** claimed in docs, README or blog only
- **[I]** inferred from code, not directly observed
- **[U]** unknown; the code needed sits server-side or was not traced

Method note. The bundle is a javascript-obfuscator build. Its string table is a literal array of 13,975 entries (`@b5205123`, closing at `@b5652064`). I parsed that array with a local Python script (scratchpad `decode_strtab.py`, `subst.py`) and replaced `_0x5277(0xNNN)`-style lookups with their strings so the control flow could be read. No bundle code was executed. Spot checks: `0x135d`=`tokenCount`, `0x1d7b`=`claude-3-5-sonnet-latest`, `0x130a`=`tool`. Decoded excerpts are quoted with the decoded names, so the raw bytes at the cited offsets differ (they are hex-mangled).

---

## 1. What it is

- **Slate CLI** (`@randomlabs/slatecli` 0.0.32, license "Commercial", description "New CLI"). A Node/TypeScript TUI bundled with esbuild into one file (`package.json`, `dist/index.js`). Dependencies: ink/React (TUI), better-sqlite3 (session store), @cdktf/node-pty (terminal), posthog-node (telemetry), and a devDependency `@entropy-research/agent` 1.0.86 whose agent code is inlined into the bundle. [V] `src/npm/randomlabs-slatecli-0.0.32/package/package.json`
- **Agent loop**: a single loop. The class is `ReflexAgent` (`AGENT_NAME`, extends `BaseAgent`, `@b1835953`), with no threads, subagents or delegation tool. Each step builds a request from one message history plus live tracker state, then POSTs to `https://agent-worker-<ver>.randomlabs.workers.dev/reflex` (`@b5324619` area). [V] No strings for `thread`, `delegate`, `subtask` or `dispatch` in the tool namespace (the hits are React, highlight.js or Node internals).
- **Tools** (`availableTools` default, `Lg`): `explorer` (file view with viewed-range tracking), `text_search` (ripgrep), `terminal`, `websearch`, `edit`, `todo`, `document` (list/view/create), `message` (plus `exit` in background mode). Modes `plan`, `execution`, `autoaccept`, `yolo` pick subsets. [V] `@b1315678` (`Lg`), `@b1317120` (mode lists)
- **Turn boundary**: a `message` tool call without `continue=true` terminates the session after the step. [V] post-step hook `@b1837408`.
- **Maturity**: shipped and used (TUI, worktrees, `/bug`), described as deprecated in the blog (`src/web/randomlabs-slate.md` lines 24–26); the npm listing itself was not fetched. No tests, eval harness or benchmark ships in `dist/`. The `package.json` has a `test` script but no tests in the package.
- **Context management** lives in two places: `MemoryManager` (rolling dialogue summary plus a message-count window, `@b1816779`) and a token-budget packer (`packFlatHistory`/`promptBottleneck`, `@b1828234`, `@b1832693`).
- **Slate 1.0.45 wrapper** (`@randomlabs/slate`, license "Proprietary"): `bin/slate` spawns a native binary from `@randomlabs/slate-<platform>-<arch>` optional packages (not downloaded). It contains no context code. `postinstall.mjs` sends a PostHog `package_installed` event to `us.i.posthog.com` with an anonymous id stored in `~/.slate/anonymous-id`, and skips it if `SLATE_TELEMETRY_DISABLED=true` or `EVAL_MODE=1`. [V] `src/npm/randomlabs-slate-1.0.45/package/bin/slate`, `postinstall.mjs`.
- **Naming note**: `dist/package.json` (`@b`-free, separate file) says version 0.0.21 and has a devDependency path pointing at a local `/Users/mihir/...` checkout. The top-level `package.json` says 0.0.32. Treat the bundle as 0.0.32 and the dist metadata as stale. [V]

---

## 2. Context pipeline (one long session)

### 2a. Direct answers to the specific questions

| Question | Answer | Conf |
|---|---|---|
| Window size and unit | **70 history entries** (`_0x198621=0x46`, `@b1835924`). Unit is *entries*, one per queued message: user, assistant, and tool results (`role:'tool'`, `@b1812063`). Not tokens. Effective raw window is **47–69 entries** once history ≥73 (see step 4). | V |
| Token budget | **100,000** estimated tokens (`0x186a0`, passed to `promptBottleneck`, `@b1841575`–`@b1842249`) for history plus live components together. Estimator `ceil(content.length/4)` (`@b1824281`). | V |
| What is evicted first | Two layers. **(i) Count layer**: anything older than the window is not sent raw; of those older entries only user messages and assistant messages that carried a `message` tool output survive, as summary input or the 15–19 raw dialogue entries. All other older entries (tool calls and outputs, non-message assistant text) are **silently excluded** from the prompt, not summarized. **(ii) Token layer**, once over budget, the ladder is: minify search results, drop search results (oldest first), drop other tool results (oldest first), drop all non-user entries (oldest first, which includes the summary and assistant text), then drop user messages (oldest first). Details in step 5. | V |
| Are evicted turns summarized? | Only **dialogue** (user + `message`-tool assistant text). Batches of 5, once ≥20 dialogue entries are pending, go to a server summary call. Tool traces are not summarized. | V (logic); prompt text U |
| Summary prompt | **Not in the client bundle.** A string-table scan for summar/compress/compact/ConversationHistory found only keys and wrappers (see section 4). The request sent is `{messages:[{id,timestamp,role,content}], clientConfig, modelConfig}`, carrying no instructions. | V (absence); U (server prompt) |
| What is pinned | Live components are rebuilt each step from trackers, not from history. The system prompt, tool schemas and rule files are not in the budget. See the pinned table in section 5. | V |
| Memory or scratchpad that survives eviction | `compressedSummary` and `lastCompressionIndex` (persisted in `memoryState`); the `document` store (`providerState.document`); the UI transcript and checkpoints in the session store. The model reads the summary and documents only when they reach the prompt or it calls a tool. | V |

### 2b. Step by step

**Step 0. Session state.** New sessions start with `history:[]`, `inflightState{priorityQueue:[],backgroundQueue:[]}` and `memoryState:{lastCompressionIndex:0, compressedSummary:''}`. [V] `@b2648159` (default state shape), `@b952789`.

**Step 1. Messages enter the queue.** Tool results are queued as `{role:'tool', content:'<tool>NAME</tool>\n<success>\n…\n</success>', metadata:{toolResponse: toolData}}` (`@b1812063`, `@b1812200`). Assistant outputs carry `metadata.agentResponse.outputs` (tool calls, message outputs). User messages carry `attachments` and `metadata.references`.

**Step 2. Queue to history** (`processMessageQueue`, `@b1838297`–`@b1838449`). For each queued entry:
- If `history.length > 0` and `history.length % 23 == 0`, set `entry.cache = true`. The interval is `floor(70/3)=23` (`_0x44e303=Math.floor(N/3)`). So flagged entries sit at indices 23, 46, 69, 92, ...
- User attachments are converted to `data:` URLs. User `references` are rendered and appended to `content` (`renderFileInteraction`), so the file snippet becomes permanent text in history.
- `push_step` appends to `state.history` (`@b1817395`–`@b1817512`).

**Step 3. Refresh live state.** `buildRequestInput` (`@b1841100`–`@b1841575`) refreshes syntax, interaction, related-files and user-reference trackers, then renders: `renderSyntaxErrorState`, `getRunningContext` (terminal), `renderEditState`, `renderRelatedPaths`, `renderMachineInfo`. [V] `@b1841100`–`@b1841575`.

**Step 4. Window selection** (`MemoryManager.getActiveContext(70, false, 3, ctx)`, `@b1817661`). Let `len = history.length`:
1. If `len >= floor(70 + 3) = 73`: find the first index `i` in `[len-70, len)` with `i>0` and `history[i].cache === true`. If found, `start = i+1`. If not, `start = max(len-70, 0)`. If `len < 73`, `start = 0`.
2. Window `= history.slice(start)`. If longer than 70, trim to the last 70 (`@b1818297`–`@b1819164`).
3. Dialogue `= history[lastCompressionIndex .. start)` filtered to `role==='user'` or (`role==='assistant'` and `metadata.agentResponse.outputs` contains a `toolName==='message'`) (`@b1818756`–`@b1818803`).
4. If `dialogue.length >= 15+5 = 20`: take the first 5, `await compress(batch, indexOf(5th)+1, ctx)`, then keep the last 15 as raw dialogue. Otherwise keep all pending dialogue raw (up to 19 entries).
5. Output `messages = [ {role:'system', content:'<ConversationHistory>\n'+summary+'\n</ConversationHistory>'} if summary exists ] + dialogue + window` (`@b1819760`).

Consequence: for `len >= 73` the raw window is 47–69 entries. For `len <= 70`, everything is raw. Between those, the model sees the summary, 15–19 dialogue entries, and the window.

**Step 5. Token packing** (`promptBottleneck('', messages, lastContent, 100000, syntax, terminal, edit, related, undefined, machine)`, `@b1832693`). 
- Each history entry becomes a fresh object (`_0x31fb0b`). It is `canMinify` **only** for search-result tool messages (`metadata.toolResponse.responseType==='search'`). Other messages are `canMinify:false`, so the default whitespace minifier is **not** applied on this path. [V] `@b1832841`–`@b1833130`.
- `packFlatHistory(items, 100000, {allowAssistantDrop:false, allowUserDrop:false})` (`@b1828234`). Since the objects are per-call copies, all edits here are **view-only**; `state.history` is not mutated. Ladder when `total > budget`:
  1. Minify search tool results, oldest first, to `metadata.toolResponse.minifiedItems.join('\n')`, only if smaller. Snippet bodies are dropped; the minified form is `<result path=… lines=[…] overflow=N />` (`@b2337557`–`@b2340012`).
  2. Drop search tool results, oldest first.
  3. Drop other tool results, oldest first.
  4. Assistant-drop block: skipped (`allowAssistantDrop` false).
  5. User-drop block: skipped (`allowUserDrop` false).
  6. **Drop all remaining non-user entries, oldest first.** Not gated by the flags. This includes the summary system message, which is always the oldest entry, so it goes first among non-user entries.
  7. **Drop user messages, oldest first.** Also not gated. The last user message is never pinned.
  - The step-"minify" that targets non-search `canMinify` entries is dead code on this path, since only search results are minifiable.
- Components then get the **leftover** budget `max(0, 100000 - historyUsed)` (`@b1834150`), greedy in fixed order via `_0x395092` (`@b1831951`): syntax-state, terminal-state, edit-state, related-files, user-workspace-state, machine-state. Non-fitting items are dropped unless minifiable (only the terminal is). Weights (60/55 etc.) are **not** used on this path (no sort). [V]
- The user-workspace component is never created: the caller passes `undefined` in that slot. [V] `@b1841575`–`@b1842249`
- Returns `{history, syntaxState, terminalState, relatedFilesState, userWorkspaceState, machineState, maxTokens}`. `maxTokens` is never read by the caller. [V] (`_0x31827f.maxTokens` has no reader.)

**Step 6. Request assembly** (`buildRequestInput` return, `@b1843559`–`@b1843925`). Fields sent: `messages` (history, including summary and the cache flag and `metadata`), `lastMessage` (also the last history entry), `syntaxState`, `terminalState` (**always** `minifiedTerminalState` from the tracker, not the budgeted component, `@b1843559`), `relatedFilesState`, `userWorkspaceState` (undefined), `machineState`, `toolNames` (names only), `agentRules`, `reasoning`, `clientConfig`, `modelConfig` (chat model), `platform`. No system prompt field; the server composes it (not in this bundle). [V] for what is sent; [U] for server composition.

**Step 7. Response handling.** `executeStep` streams the response. Post-tool hook cancels the step on any tool error (`errors.length>0` or thrown error, `@b1836360`). Pre-tool hook blocks `message` or `todo` after a write tool (`terminal` or `edit`) has run in the same step. [V]

**Step 8. Summary maintenance** (only when Step 4.4 fires; `compress`, `@b1821182`):
- Request: `POST https://agent-worker-<ver>.randomlabs.workers.dev?model=<modelSettings.summary>` with body `{messages:[{id,timestamp,role,content}], clientConfig, modelConfig: modelSettings.summary}`. Auth header required, otherwise throws. [V]
- Success: `compressedSummary += '\n\n' + response.summary` (or set it if empty); `lastCompressionIndex = index of batch end + 1`; then `recompressSummaryIfNeeded`. [V]
- Failure: whole block in `try { … } catch {}`. Silent. Index not advanced, so the same 5 entries retry next step. [V]
- `recompressSummaryIfNeeded` (`@b1822616`): if `countLines(compressedSummary) > 100`, send `[{id:'recompression-'+now, role:'assistant', content: compressedSummary}]` to the same endpoint and replace the summary with the returned text. [V] No re-check after replacement.
- Cadence (derived): with a steady stream of dialogue, one summary call roughly every 5 new dialogue entries. [I]

**Compaction triggers, summarized.** There is no token-threshold trigger for summarization: it is count-based (≥20 pending dialogue entries). The token packer runs on every step and only acts above 100k estimated tokens. There is no manual `/compact` command in the bundle (no string match for `/compact`; the `Compact` string at `@b` is UI). [V] No client handling for provider context-length errors (no `context_length`, `too long`, `token limit`, `prompt is too` strings). A server-side overflow surfaces as a step error. [V]

---

## 3. Mechanism inventory

| # | Mechanism | What it does | Trigger | Verbatim / summarized / dropped | Where dropped material goes | Prompt-cache effect | Cite | Conf |
|---|---|---|---|---|---|---|---|---|
| M1 | Count window | Sends last 70 entries raw, shifted to the entry after the first cache-flagged entry in that range | Every step; `len ≥ 73` for the shift | Raw: window (47–69 once shifted). Older: see M2 | Entries stay in `state.history` (never truncated in code); not sent | Start moves only at flagged entries (every 23), so the prefix is stable between them | `@b1817661`, `@b1817858`, `@b1818297`, `@b1819164` | V |
| M2 | Dialogue carry-forward | Keeps user and `message`-tool assistant entries that fall before the window | Entry falls before window | Pending dialogue kept raw until ≥20 pending | Summarized by M3 once batched | Changes when batch is summarized (every ~5 dialogue entries) | `@b1819063`, `@b1819164` | V |
| M3 | Dialogue batch summary | Summarizes the 5 oldest pending dialogue entries via server call; appends to rolling summary | ≥20 pending dialogue, one per step, awaited inline | Summarized: user text and message-tool text only (no tool outputs). Kept raw: last 15 | Summary in `memoryState.compressedSummary`; source stays in history | Summary is a system message at the front; changes invalidate the prefix | `@b1821182`, `@b1819063` | V (logic); prompt U |
| M4 | Summary recompression | Re-summarizes the whole summary when >100 lines | After each successful batch | Whole summary re-summarized; no size check after | Earlier wording lost | Prefix changes | `@b1822616` | V |
| M5 | Cache-flag cadence | Flags every 23rd history entry (N/3) | Every queued entry at `len % 23 == 0` | Not a transform; sets `cache:true` | n/a | Flags are forwarded on `messages[].cache`; server placement of cache breakpoints not visible | `@b1838297`–`@b1838449` | V (flag); U (placement) |
| M6 | Token packer | Fits history under 100k tokens via the ladder in step 5 | History tokens > 100k | View-only: search minified, then search results, other tool outputs, non-user (incl. summary), user messages dropped, oldest first | Per-call copy only; original in `state.history` | Oldest-first removal shifts the prefix every turn at saturation | `@b1828234`–`@b1831951` | V |
| M7 | Search minification | Replaces search results with per-file path plus matched line numbers | Ladder step 1 | Snippet text dropped; paths and line numbers kept; overflow count | Model must re-search to see code | Content change shifts the prefix | `@b2337557`, `@b2340012`, `@b1832999` | V |
| M8 | Live component budget | Syntax errors, edit state, related files, machine info fitted in leftover budget | Leftover after history | Greedy in fixed order; dropped if no fit; terminal minifiable | Not stored; recomputed next step | Varies with history size | `@b1831951`, `@b1834150` | V |
| M9 | Terminal minify | Request always carries the minified terminal state (count and ids) | Always | Full terminal text never sent (budget result unused) | Live terminal output rebuilt by tool | Stable | `@b1843559`, `@b1374513` | V |
| M10 | Rule cascade | Loads `AGENTS.md`, `CLAUDE.md`, `.cursorrules`, `.github/copilot-instructions.md`, `GEMINI.md`, other rule files for paths touched in the windowed messages | Each step | Not budgeted; sent as `agentRules` | Rules for paths only touched in evicted entries disappear | Changes when touched paths change | `@b2629587`, `getRulesFromContext` (`@b2629587`), `@b5358363` | V |
| M11 | Turn boundary | Last `message` tool call without `continue` terminates the step; blocks `message` after writes | Each step | n/a | n/a | n/a | `@b1836360`, `@b1837408` | V |
| M12 | Memory persistence | Persists `{lastCompressionIndex, compressedSummary}` with the session | Session save | Kept | SQLite session store | n/a | `@b1820430` (load), `@b1820835` (persist), `@b2670295` (agent persist), `@b2671737` | V |
| M13 | Checkpoints | Snapshots agent state (minus history) with an id; rollback by checkpointId finds the history index | Explicit checkpoint | Snapshot | Session store | n/a | `@b2655106`, `@b2656061` | V |
| M14 | Document store | `document` tool: `list` (names only, returned as tool output), `view`, `create`; contents persisted in `providerState.document` | Model calls the tool | Not pinned; list appears only in tool results | Session store; retrievable by `view` | Tool output is evictable | `@b2365904`, `@b2366726`, `@b2670295` | V |
| M15 | Todo service | In-memory `TodoService` Map (pending/completed, next todo); not a prompt component | Model calls `todo` | Todo list not pinned; visible only via tool results in history | Memory; tool output evictable | n/a | `@b3865300`, `@b2605489` | V (not a component); U (persistence) |
| M16 | Explorer view ranges | Tracks viewed file ranges per path; feeds related-files component | Each `explorer view` | Ranges tracked (not contents) | Interaction map | Budgeted (M8) | `@b1351783`, `@b1931450` | V |
| M17 | Provider usage aggregation | Records real input, output and cache token counts per session | Each completion | Not used for budgeting | Session stats | n/a | `@b2641491`, `@b2637705` | V (recorded, unused for budget) |
| M18 | Silent summary failure | `catch{}` around the whole compress path | Any error | Batch stays raw; dialogue backlog grows | n/a | n/a | `@b1821182`–`@b1823643` | V |

Not traced: `truncateContent` (exported as `@b2340236` with 1000-char limit; call sites not located), `renderExecutionView` (terminal output cap unknown), explorer `view` line limits (delegated to `fileSystemProvider.view`), `runBottleneck` (exported, no callers found), `getEpisodes` (returns the whole history as one "episode"; only used by the dead `getCurrentEpisode`).

---

## 4. Prompts

### 4a. Summarization / compaction prompt: not present in the client

Evidence: the decoded string table (13,975 entries) contains no instruction text for summarization. Relevant matches for `summar`, `compress`, `compact`, `ConversationHistory`, `recompression`, `checkpoint`, `episode` are the strings below; no instruction text among them. Their full decoded values:
- `'summary'` (response key), `'compressedSummary'`, `'lastCompressionIndex'`, `'memoryState'`, `'getEpisodes'`, `'compressed-summary-'`, `'<ConversationHistory>\n'`, `'recompression-'`, `'Compression API error ('`, `'Authentication required for recompression'`. [V]

The request body is the whole contract (`@b1821182`, `@b1822616`):
```
{ messages: [{id, timestamp, role, content}], clientConfig, modelConfig: <summary model id> }
POST https://agent-worker-<version>.randomlabs.workers.dev?model=<summary model id>
```
Summary model ids come from the profile config (`@b1315678`): normal `randomlabs/normal-sonnet4.5-beta`, smart `randomlabs/smart-opus4.1-beta`, extended `randomlabs/extended-gpt5-beta`. The `DEFAULT_LLM_SETTINGS.summary` fallback is Google's `gemini-2.5-pro-preview-03-25` (`@b2990504`).

Summary wrapper injected into the prompt (system role, `@b1819760`):
> `'<ConversationHistory>\n' + this.compressedSummary + '\n</ConversationHistory>'`

### 4b. Other verbatim text in the context path

Agent rules header (`@b2629587`), verbatim:
> `# Agent Rules (Cascading)` / `Generated from N rule source(s)` / `Rules are applied in priority order:` / `0. Custom/injected rules (highest priority)` / `1. AGENTS.md` / `2. CLAUDE.md` / `3. .cursorrules` / `4. .github/copilot-instructions.md` / `5. GEMINI.md` / `6. Other rule files` / `Within same priority level, closer files (lower depth) take precedence.`

Empty-case text: `# No agent rules found for current context` (`@b2629587`).

Search result wrapper (`@b2337557`), verbatim template:
> `<result path=PATH>\n<content>\n…snippets…\n</content>\n<overflow>N more matches found in PATH not listed</overflow>\n</result>`

Minified search form (`@b2340012`):
> `<result path=PATH lines=[12,40,88] overflow=N />` (or without `overflow` when zero)

Tool result wrapper (`@b1812063`):
> `<tool>NAME</tool>\n<success>\n…\n</success>` or `<tool>NAME</tool>\n<failure>\n…\n</failure>`

Document list (`@b2366726`): `<available_documents>\n…paths…\n</available_documents>`

Active terminals (`@b1374513`): `\n<ActiveTerminals count="N">\n…\n</ActiveTerminals>` (minified form starts with `<ActiveTerminals count="N"` plus ids; partially decoded)

Workflow todo nudge (`@b5921526`, sent as a user message): `I've already set up a todo list for you to follow. DO NOT CREATE A TODO LIST, START BY VIEWING THE TODO LIST.`

No handoff prompt, plan-summary prompt, or memory-writing prompt was found. A `'Plan Summary:'` string exists (`@b` string index `0x342e`); its usage was not traced.

---

## 5. Data structures and persistence

**Per-entry shape** (`state.history` items, `@b1817395`, `@b1812207`): `{id, role: user|assistant|tool, content, timestamp, cache?: true, attachments: [], metadata: {agentResponse?, toolResponse?, references?}}`. The window and summary are rebuilt from this array every step.

**Memory state**: `memoryState: {lastCompressionIndex: number, compressedSummary: string}`, stored on the agent state, saved in `persist()` and restored in `load()` (`@b1820430`, `@b1820835`). Index is a raw position into `state.history`.

**Session**: `better-sqlite3` is a dependency. The session holds `chatHistory` (UI transcript) and `currentAgentState` (agent state incl. `history`, `memoryState`, `providerState`, `trackerState`), saved via `persist()` (`@b2670295`, `@b2671737`). Whether `chatHistory` is ever trimmed by the context code was not found: the pruner only reads `state.history`. [V for this path]

**Original recoverable after compaction?**
- Raw `state.history`: yes, in code it is never truncated (no splice or slice mutates it; `reset()` clears only on explicit reset). The model cannot see it unless it is in the window or a tool re-reads it. [V]
- Dialogue: its content survives in the summary text (lossy), and the raw entries remain in `state.history`.
- Tool outputs before the window: not in summary, not in prompt. Recoverable only by re-running the tool or from the session store. [V]

**Pinned (what survives eviction without being re-derived)**

| Item | Pinned? | Where | Conf |
|---|---|---|---|
| System prompt | Not in client; server-side | No field | U |
| Tool schemas | Names only (`toolNames`) | `@b1843791` | V |
| Rule files | Yes, unbudgeted; derived from paths in windowed messages | `agentRules` | V |
| Task statement (first user message) | No. Summarized like any dialogue entry once 20 are pending | history | V |
| Last user message | Recency only; dropped only at ladder step 7 | `lastMessage` and history | V |
| Live state (syntax errors, edits, related files, machine info) | Rebuilt each step; budgeted after history | components | V |
| Terminal state | Rebuilt each step; always minified | `terminalState` | V |
| Plan / todo | Not a component; tool outputs only | TodoService | V |
| Documents | Not pinned; `view` retrieves | document store | V |
| Summary | Injected as system message inside the history budget; first non-user item dropped at ladder step 6 | `messages[0]` | V |

---

## 6. Claims and evidence

| Claim (source) | Evidence in source | Rating |
|---|---|---|
| Sliding-window agent ran sessions "up to 2 days" (blog, `src/web/randomlabs-slate.md` line 24–26, user reports) | Window is 70 entries; no time-based logic. No duration evidence in package | none |
| "Compaction is largely unsolved"; "most compaction is lossy" (blog) | Opinion; this bundle's compaction is lossy (M2, M6, M7) | none (opinion) |
| Compaction "not deterministically lossy" (blog) | Partly true: drop order is deterministic for given inputs (oldest first), but summary content is a model output. [I] | weak |
| "Each thread action produces a compressed episode" (blog) | No threads or episodes in this bundle; `getEpisodes` returns the whole history as one array | none (not present in 0.0.32) |
| Real bottleneck is context management not intelligence (blog) | No eval, no numbers | none |
| Token estimator | `ceil(len/4)` on content only; no tokenizer, not calibrated against provider usage (which is recorded but unused) | V (implementation), no accuracy evidence |
| Package has tests | `test` script in `package.json`; no test files in package | none |

No quantitative benchmarks, token-savings figures or quality evaluations exist in either the blog digest or the package.

---

## 7. Ideas worth stealing

1. **Cache-aligned sliding window** (M1, M5). Flags every N/3 entries and anchors the window start to a flag, so the prompt prefix is byte-stable for about 23 steps between anchors. A coding agent can get most of the cache benefit of a fixed prefix while still rolling the window. Caveat: the summary and packer break this (see weaknesses).
2. **State from trackers, not transcript** (M8, M9, M16). Edits, terminal, related files, syntax errors and machine info are re-rendered each step from live sources. The model never relies on old tool output for "what is true now". This is the strongest idea here for coding agents.
3. **Summarize only intent-bearing turns** (M2). User messages and message-tool text are summarized; tool noise is not. Turns are then well-defined by the `message` tool.
4. **View-only, reversible pruning** (M6). Pruning works on per-call copies; stored history is intact and can be re-derived. This allows changing the budget policy without migrating data.
5. **Graded minification before dropping** (M6, M7). Search results shrink to file plus line numbers before any entry is dropped. Cheap, lossy in a predictable way, and the model can re-run search for detail.
6. **Rule cascade keyed to touched paths** (M10). Project rules load for the directories the agent is working in, not globally.
7. **Dialogue batch with fixed keep-tail** (M3). Summarize 5 oldest while keeping the last 15 raw, so recent exchanges stay verbatim. Simple, bounded per-step work.

---

## 8. Weaknesses and risks

Ordered by my estimate of practical impact.

1. **Live components starve under history pressure** (M8). Components get `100k - historyUsed`. Once history saturates the budget (which the ladder ensures whenever it runs), leftover is near zero, so syntax errors, edit state and related files disappear exactly when the session is long. [V]
2. **Pre-window tool traces vanish silently** (M1). Commands run, their output, failed attempts, and non-message assistant reasoning before the window are excluded from the prompt, and summaries omit them. The model only recovers them by re-running tools. [V]
3. **The only long-term memory is the first non-user thing evicted** (M6 step 6). The summary is index 0 of the history, so under budget pressure it is dropped before assistant text, even though user messages are protected to the end. [V]
4. **Original task is not pinned**. The first user message is summarized like any other dialogue. Long sessions can lose the original goal. [V]
5. **Silent summary failure and unbounded backlog** (M18). If the summary endpoint fails repeatedly, dialogue accumulates raw until the token packer trims it, dropping oldest assistant text first, then users. No retry cap, no log at the context layer. [V]
6. **Inline network call during prompt build** (M3). `await compress(...)` runs in `getActiveContext`, on the path to sending the user's next step. No timeout is set on the POST. Latency lands on the user's turn. [V]
7. **Summary drift**. Summaries are model outputs over summaries (M4) with no check that recompression preserves facts. Error compounds over long sessions. [I]
8. **Cache thrash at saturation.** Once the packer is active, every step can remove the oldest entries, shifting the prefix every turn. Summary rewrites also change the prefix every ~5 dialogue entries. Anchoring to flags helps only below saturation. [I]
9. **Token estimate ignores non-content payload.** Only `content` is counted. `metadata` (including `toolResponse.items` with code snippets for search, and `agentResponse.outputs`) is sent on every message (`@b1843559x`, `metadata:` mapping). If the server puts it in the prompt, the budget undercounts. Server behavior unknown. [I/U]
10. **Attachments not budgeted.** Images as data URLs are not counted. [V]
11. **Window can split tool exchanges.** Count and flag cut points have no tool-call/result pairing repair. An orphan tool result or call is possible. [I]
12. **Search minification drops code** (M7). The minified form has no snippet text, so the model sees locations but not code until it re-searches. [V]
13. **Rule loss**. Rules for paths touched only in evicted entries stop loading. [V]
14. **Flags are dead.** `allowAssistantDrop` and `allowUserDrop` are false, and the later unconditional steps (6 and 7) drop those classes anyway, so the flags do not express intent. [V]
15. **Dead or unused code**: `runBottleneck` (no callers), `getEpisodes` (one "episode"), weights (unused on the live path), `maxTokens` (unread), unused params (`_0x24951f`, `_0x29f2c0`, `_0x3b3d35`). Signals an evolving design; also confusing for a reader. [V]
16. **Terminal budget is a no-op**: the component's fit decision never affects output (M9). [V]
17. **No provider context-limit handling**. Overflow errors surface as step errors. No reactive compaction. [V]
18. **Any tool error cancels the step** (post-tool hook, `@b1836360`). Not compaction per se, but errors do not reach the model as recoverable context. [V]

---

## 9. Coverage

**Files opened in full**
- `references/compaction/brief.md`
- `src/web/randomlabs-slate.md`
- `src/npm/randomlabs-slatecli-0.0.32/package/README.md`, `package.json`, `LICENSE.md` (license only)
- `src/npm/randomlabs-slatecli-0.0.32/package/dist/package.json` (version mismatch noted)
- `src/npm/randomlabs-slate-1.0.45/package/package.json`, `bin/slate`, `postinstall.mjs`, `LICENSE`

**Bundle regions read (decoded, byte offsets in `dist/index.js`)**
- `@b1315600`–`@b1316800`: CLI model profiles and default tool lists (`Lg`, `EL`, `wL`)
- `@b1317120`–`@b1317404`: mode tool lists
- `@b1351700`–`@b1352800`: explorer tool class
- `@b1374500`: terminal running context (`getRunningContext`, raw hit)
- `@b1812040`–`@b1812600`: tool result message creation
- `@b1816700`–`@b1838500`: MemoryManager, token packer, component builder, ReflexAgent queue and hooks
- `@b1824200`–`@b1826000`: token estimator, item and component constructors, component budget
- `@b1835500`–`@b1836000`: prompt-builder return shape
- `@b1837500`–`@b1841100`: ReflexAgent post-step hook, `processMessageQueue`, cache flag, rule context
- `@b1841100`–`@b1844200`: `buildRequestInput` (caller of getActiveContext and promptBottleneck, request assembly)
- `@b1930950`–`@b1931450`: explorer executor
- `@b2337557`–`@b2340300`: search result shaping (`renderedItems`, `minifiedItems`) and `truncateContent`
- `@b2365800`–`@b2367000`: document tool executor
- `@b2605400`–`@b2608000`: todo tool output (rg hits only, not decoded)
- `@b2629400`–`@b2630000`: rules cascade and headers
- `@b2637600`–`@b2642300`: usage aggregation (raw hits only)
- `@b2648100`–`@b2648200`: default agent state (raw hits only)
- `@b2655000`–`@b2656100`: checkpoints
- `@b2670200`–`@b2671900`: agent persist and session snapshot
- `@b2988000`–`@b2990600`: LLM default settings
- `@b3865300`: TodoService (raw hits only)
- `@b5205100`–`@b5652100`: string table (decoded, all 13,975 entries scanned)
- `@b5324600`–`@b5324700`: endpoint string (raw hits only)
- `@b5921500`–`@b5921600`: workflow todo nudge

**Searches run (terms)**
`sliding`, `slid`, `summar`, `compact`, `truncat`, `maxTokens`, `contextWindow`, `tokens`, `tokenizer`, `tiktoken`, `countTokens`, `usage`, `cache`, `episode`, `thread`, `subagent`, `delegate`, `dispatch`, `scratch`, `memory`, `checkpoint`, `persist`, `todo`, `document`, `available_documents`, `overflow`, `context_length`, `too long`, `token limit`, `minifiedItems`, `AGENTS.md`, `CLAUDE.md`, `/compact`, `ConversationHistory`, `Plan Summary`, `explorer`, `message`, `terminating session`.

**Not reached or not traced**
- Server side (`agent-worker-*.randomlabs.workers.dev`, `/reflex`, summary endpoint). Not in the package. The summary prompt and cache-breakpoint placement live there.
- `@entropy-research/agent` 1.0.86 source (devDependency). Not in the package. The README points to `github.com/entropy-research/slate-cli`, not fetched.
- Native `slate` binary (1.0.45). Not downloaded (would need explicit user permission).
- Terminal output cap (`renderExecutionView`), explorer `view` line limit, `truncateContent` call sites, `runBottleneck`.
- Streaming handler and the tool-call protocol details beyond the hooks above.

No instructions aimed at the reader were found inside `src/` (README, package.json, bundle strings or the blog digest). Nothing was executed.

---

## 10. Follow-ups

1. **Server-side summary prompt and cache placement.** The highest-value unknown. Obtain the summary prompt (the `agent-worker` source or a traced request, with permission) to judge what the summarizer keeps. Also confirm whether `messages[].cache` becomes a cache breakpoint server-side.
2. **Does the server use `messages[].metadata`?** If it renders `toolResponse.items` (full snippets) into the prompt, the 100k budget undercounts (weakness 9). A trace of a request body would settle this.
3. **Current Slate (1.0.45 binary).** The blog describes threads and episodes; this 0.0.32 bundle has neither. The native binary may carry the newer design. Would need a download, so ask first.
4. **Terminal and explorer caps.** Trace `renderExecutionView` and the explorer `view` line limit to complete the tool-output picture.
5. **`truncateContent` call sites** (`@b2340236`, 1000-char limit). Find where it applies.
6. **`@entropy-research/agent` 1.0.86** source, to confirm `BaseAgent` and `ReflexAgent` behavior outside the bundle.
7. **Blog-to-code gap.** Ask Random Labs (or check their repo) whether the `message`-tool dialogue unit and the 15/5/100 constants were tuned against any eval.
8. **Verify the `minifiedItems` contract.** It is written only inside the search executor's return value and read unconditionally in the minifier. Any path producing a search `toolResponse` without it would throw in the packer. Low risk as far as the code shows.
9. **Compare against the packer's dead code.** `runBottleneck` and weights suggest an earlier weight-based packer. Diff the two designs if source history is available.
