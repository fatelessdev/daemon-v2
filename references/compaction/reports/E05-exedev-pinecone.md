# E05: exe.dev / Shelley blog (compaction, cost curve, topology) and Pinecone Nexus

Explorer E05. Sources: `src/web/exedev-compaction.md` (+ `.html`), `src/web/exedev-expensively-quadratic.md` (+ `.html`), `src/web/exedev-topology.md` (+ `.html`), `src/web/pinecone-nexus.md` (+ `.html`). All paths below are relative to ROOT. Line numbers (`:N`) refer to the `.md` files. All four are web posts. There is no code in `src/` for any of them, so every mechanism below is a **claim in a blog/doc**, not verified in code. Derived arithmetic is labelled **[derived]**.

---

## Part A: exe.dev / Shelley

### 1. What it is

- Shelley is exe.dev's general-purpose coding agent. It runs on the user's exe.dev VM, with the model hosted remotely (`exedev-topology.md:71`: "the model is hosted, and the agent and the tools run on the VM"). The authors also run four other bespoke agent loops (`exedev-topology.md:129`).
- The loop is a plain append-everything loop: `msgs += [msg]`, then `llm(msgs)`, then tool calls, repeat (`exedev-expensively-quadratic.md:33-47`; `exedev-topology.md:137-149`). Every call resends the full history.
- Message history lives in SQLite on the VM (`exedev-topology.md:101`: "Storing it in SQLite for Shelley remains a decision I'm very happy with").
- Maturity: production product, posts dated 2026-02-03 (cost curve), 2026-10-20 (topology), 2026-10-27 (compaction). The compaction design is the third iteration (`exedev-compaction.md:41`). No source code, eval harness, or dataset is published in `src/`.

### 2. Context pipeline (one long session)

1. **What enters context each turn.** The full message stack: "it starts with a system prompt, descriptions of the tools, and your instructions. Messages upon messages get added. Tool responses ... usually end up being the majority of the context" (`exedev-compaction.md:27`).
2. **Caching.** The provider bills the prefix as cache reads. Each call "reads the story so far from the cache, writes the previous call's output to the cache (as well as any new input), and gets an output" (`exedev-expensively-quadratic.md:53`). Cache reads are the quadratic term (`:55`, `:73`).
3. **How tokens are counted.** The exe.dev LLM gateway tracks token counts per conversation but does not store messages (`exedev-expensively-quadratic.md:65`). The post does not say how the 200k trigger measures tokens. Presumably it is provider usage, which is not stated.
4. **Trigger.** A harness "nudge" message at "about 200k tokens" (`exedev-compaction.md:33`). The threshold is "left ... configurable" (`:33`). The nudge text is not published. There is no overflow-error path described. A manual "Compact and Send" button exists, and auto compaction is on by default (`:47`).
5. **Round 1: index.** "First, the model gets an 'index' so that it can identify the messages by a sequential id" (`:35`).
6. **Round 2: propose.** "Then, the model suggests messages to collapse or trim" (`:35`). The tool has two operations: "(a) truncate specific tool outputs and (b) 'squish' together sections of history into smaller, rewritten segments (which will then have pointers to the originals)" (`:33`).
7. **Gate: linter.** "Shelley has a 'linter' that verifies that the compaction isn't too big or too little. The model tries again, and usually the second time is just right" (`:35`).
8. **Materialize.** Compaction is stored as special "compaction" messages in an append-only log. At send time, the harness "replaces the relevant chunks with their rewrites and trimmed results" (`:37`).
9. **After.** "the conversation continues as it always did, except the squished chunks are shorter, the verbose tool outputs are trimmed, and evidence of the compaction is no longer visible to the LLM" (`:35`).
10. **Recovery.** "If the model ever wants to read something that got compacted away, the data is in SQLite, and Shelley has a skill to hint at the right query" (`:37`).

### 3. Mechanism inventory (exe.dev)

| Mechanism | What it does | Trigger | Kept verbatim / summarized / dropped | Where dropped material goes | Prompt-cache effect | Citation |
|---|---|---|---|---|---|---|
| Nudge + in-place compaction tool (current, v3) | Model is nudged to shrink context; it trims tool outputs and rewrites history segments in one conversation | ~200k tokens (configurable); also manual "Compact and Send" | Verbatim: uncompacted tail. Trimmed: chosen tool outputs. Rewritten: chosen history spans, with pointers to originals. | Originals stay in SQLite, reachable via a skill-provided query | Not discussed. Rewriting a span changes the prefix (see Section 8) | `exedev-compaction.md:24,33,35,37` |
| Sequential-ID index | Model sees messages by id to pick what to trim/squish | Round 1 of the compaction tool | Index only | n/a | n/a | `exedev-compaction.md:35` |
| Linter gate | Checks that a proposed compaction is neither too big nor too small; forces a retry | After each model proposal | n/a | Rejected proposal is discarded (implied) | n/a | `exedev-compaction.md:35` |
| Materialized compaction messages | Compactions are log entries; concatenation at send time applies them | Each compaction | Log is append-only | Original messages remain in the log/DB | Changes the sent prefix at the first edited message (inferred; not stated) | `exedev-compaction.md:37` |
| Tool-output trimming | Shortens verbose tool results in place | Part of the compaction tool | Trimmed text replaces raw output | SQLite | Same as above | `exedev-compaction.md:33,35` |
| Gen-1 "new generation + summary" (retired) | Starts a fresh context inside the same conversation with a summary | Earlier iteration | Summary kept, old context dropped | Not stated | Full cache miss on new generation (inferred) | `exedev-compaction.md:41` |
| Gen-2 "keep recent messages" (retired) | Starts a new generation but keeps the last N messages | Earlier iteration | Recent kept, older summarized | Not stated | Full cache miss (inferred) | `exedev-compaction.md:41` |
| Keyword search tool (LLM-assisted grep) | Iteration outside main context: a sub-LLM searches and returns results | Model calls it | Only search results return to main context | Source files stay on disk | Not discussed | `exedev-expensively-quadratic.md:87` |
| Refuse-large-tool-output threshold (criticized) | Some agents, "Shelley included", refuse tool output above a threshold | Output size | Output dropped and not returned | Not returned | Not discussed | `exedev-expensively-quadratic.md:85` |
| Restart conversation (argued) | Start fresh; re-establish context from repo | Human choice | Everything except repo state | Old conversation | Fresh prefix, cache-cold start | `exedev-expensively-quadratic.md:89` |
| Subagents / tools that call LLMs (argued) | Do iteration outside the main context window | Design choice | Only results returned | Subagent context | Not discussed | `exedev-expensively-quadratic.md:87` |
| Remote MCP tools (topology) | Tools may run elsewhere; their output still enters context | n/a | n/a | n/a | n/a | `exedev-topology.md:75,120` |

### 4. Prompts (exe.dev)

**No prompt text is published.** The following are absent from both the `.md` and `.html` sources:
- the "nudge" message text,
- the compaction tool's description or schema,
- the summary/rewrite instruction,
- the linter's size rules,
- the index format.

The HTML was checked with grep and by extracting figure captions, alt text, and `aria-label`s. The closest text to a prompt is a harness-loop pseudocode block:

```
def loop(llm):
    msgs, msg = [], user_input()
    while True:
        msgs += [msg]
        output, tool_calls = llm(msgs)
```
(`src/web/exedev-topology.md:137-149`, same logic at `exedev-expensively-quadratic.md:33-47` without the `msgs` list. That version rebuilds the input from `msg` only, so it is not the same loop.)

Note: `exedev-expensively-quadratic.md:33-47` shows `llm(msg)` with no accumulating list, while the topology post (`:137-149`) shows `msgs += [msg]`. The two loops differ. The topology version is the one that matches the quadratic cost story.

### 5. Data structures and persistence (exe.dev)

- **Session state:** "a Shelley conversation has some mutable state (slug name, model choice, current draft) and an append-only log of messages" (`exedev-compaction.md:37`).
- **Compaction:** "materialized as special 'compaction' messages", applied at concatenation time (`:37`).
- **Storage:** SQLite (`exedev-topology.md:101`).
- **Recoverable?** Yes, by claim: originals stay in SQLite and a skill "hint[s] at the right query" (`exedev-compaction.md:37`). No recovery test is reported.
- **Tension to flag:** `:33` says rewrites "will then have pointers to the originals", but `:35` says "evidence of the compaction is no longer visible to the LLM". The model may not know a pointer exists unless the skill or a tool surfaces it. Whether pointers are visible is not stated.
- The post also says a 2026 Shelley "refuse[s] to return a large tool output" (`exedev-expensively-quadratic.md:85`). That is the older behaviour, which the authors call a mistake. Whether it was replaced by the trimming design is not stated.

### 6. Claims and evidence (exe.dev)

Every quantitative claim below is from a blog post. The source contains no benchmark, eval, or dataset release.

| Claim | Where | Evidence in source | Rating |
|---|---|---|---|
| 200k is "the sweet spot for current frontier models" | `exedev-compaction.md:33` | None. Stated as opinion; "we've left the exact number configurable" | none |
| Compaction linter "tuned" by Shelley introspecting and backtesting its own past conversations | `exedev-compaction.md:37` | Anecdote; no numbers, no before/after | weak |
| Single Opus 5.5 conversation: ~$25, 4 compactions, context capped near 200k | `exedev-compaction.md:43` | One conversation, figure only | weak |
| "Second time is just right" for the compaction tool | `exedev-compaction.md:35` | Anecdote | weak |
| Auto compaction "works quite well" | `exedev-compaction.md:47` | Author experience; no comparison | weak |
| Single conversation: cache reads 87% of total cost at the end; $12.93 total | `exedev-expensively-quadratic.md:61` | One conversation; the figure is an unreleased chart | weak |
| Cache reads were half the cost at 27,500 tokens | `exedev-expensively-quadratic.md:61` | Same single conversation | weak |
| "By 50,000 tokens ... probably being dominated by cache reads" | `exedev-expensively-quadratic.md:27` | Inconsistent with 27,500 (`:61`) and 20,000 (`:77`) elsewhere in the same post | weak; internally inconsistent |
| Simulator default: 20,000 tokens to cache-read dominance | `exedev-expensively-quadratic.md:77` | Simulator is client-side JS (`/assets/quadratic.js`, not in `src/`). Cannot verify | none (unverifiable here) |
| Sample of 250 random conversations; median input ~285, output ~100 | `exedev-expensively-quadratic.md:65,71` | Aggregate stats from gateway; no released data or method | weak |
| "Cache reads ... times the number of calls" | `exedev-expensively-quadratic.md:73` | Algebra, consistent with the loop model (see derived numbers below) | strong (as arithmetic) |
| Refusing large tool outputs "is a mistake" | `exedev-expensively-quadratic.md:85` | Opinion/argument | none |
| Restarting conversations "very likely cheaper" than continuing | `exedev-expensively-quadratic.md:89` | Argued from pricing structure; no experiment | none |
| Five agent loops used daily | `exedev-topology.md:129` | Experience | none (not a quality claim) |
| Price model: input 1x, cache write 1.25x, output 5x, cache read 0.1x, with x = $5/MTok (Opus 4.5) | `exedev-expensively-quadratic.md:77` | Author's stated pricing; no price sheet in `src/` | weak (stated, not sourced here) |

**[derived] cost arithmetic, using the post's own inputs.** Units: 1 "x-token" = one token at the input rate. At x = $5/MTok, one x-token = $0.000005.

- **Per-call cost** (median new input 285, median output 100, previous output 100 written to cache):
  - non-read cost = 1.25 × (285 + 100) + 5 × 100 = 981 x-tokens ≈ $0.0049.
  - cache read = 0.1 × C x-tokens for a prefix of C tokens.
  - Per-call crossover (read = rest of that call): C ≈ 9.8k tokens.
- **Cumulative crossover** (growth a = 385 tokens/call, N calls):
  - cumulative reads ≈ 0.1 × 385 × N²/2 ≈ 19.25 N².
  - cumulative non-read ≈ 981 N.
  - Equal at N ≈ 51 calls, C ≈ 19.6k tokens. This is close to the simulator default of 20,000 (`:77`).
  - So the 20k figure is consistent with cumulative accounting under median assumptions. The 27.5k and 50k figures come from other assumptions (e.g., larger output share) and are not reproduced here.
- **Read cost at 200k:** 0.1 × 200,000 = 20,000 x-tokens ≈ $0.10 per call.
- **Compaction vs. no compaction (one-time cost):** If a compaction shrinks the prefix from 200k to 50k and rewrites the whole new prefix, the rewrite call costs 1.25 × 50k = 62.5k x-tokens instead of the 0.1 × 200k = 20k x-tokens of a cached read. Extra one-time cost ≈ 42.5k x-tokens ≈ $0.21. Savings per later call ≈ 0.1 × 150k = 15k x-tokens ≈ $0.075. Break-even ≈ 2.8 later calls. These numbers are an estimate; the blog does not do this accounting.
- **Rewriting the full 200k prefix** (what a non-tail compaction risks, if it touches the start): 1.25 × 200,000 = 250k x-tokens ≈ $1.25 at Opus 4.5 rates. The post's cost graph shows "$1 cache misses" (`:43`) but attributes them to idle expiry, not compaction.

### 7. Ideas worth stealing (exe.dev)

1. **Two-phase, validator-gated compaction.** The model picks spans from a sequential-ID index, a deterministic linter checks size bounds, and the model retries (`exedev-compaction.md:35`). This gives a checkable contract and avoids free-form summarization drift. It fits a coding agent, where the harness can verify that a compaction kept the tool calls and file paths it must keep.
2. **Compaction as an overlay on an append-only log.** Compactions are new records; the send path applies them (`:37`). Nothing is destroyed, and the same history can be re-rendered at a different threshold. This is the cleanest answer to "is the original recoverable" and it is cache-friendly if the overlay is only appended at the tail (not stated; see Section 8).
3. **Trim tool outputs first, not the conversation.** The post says tool responses "usually end up being the majority of the context" (`:27`). Targeting outputs is the biggest lever for a coding agent (file reads, test logs).
4. **Pointer-back plus a retrieval skill.** Rewrites carry pointers, and a skill gives the query to fetch originals (`:33,37`). This turns compaction into lossy-but-recoverable, with recovery under the model's control.
5. **Cost-aware reasoning about calls, not only tokens.** The key line is "the number of tokens times the number of calls" (`exedev-expensively-quadratic.md:73`). For a coding agent this argues for fewer, larger tool calls and for keeping the prefix stable. The post's "one call rather than five" point (`:85`) is the concrete form.
6. **Keep raw reads out of main context** via a sub-LLM search tool (`:87`) or subagents. The main context receives only the answer.
7. **Introspective backtesting** of compaction heuristics against past transcripts (`exedev-compaction.md:37`). This is a cheap way to tune thresholds without a benchmark, though the post reports no results.

### 8. Weaknesses and risks (exe.dev)

- **Fixed trigger.** One threshold (200k) with no model-specific or task-specific tuning; the authors call it a sweet spot without evidence (`:33`).
- **Self-editing.** The same model decides what to drop. There is no measured loss, no retention test, and no report of compaction-induced errors. "Evidence of the compaction is no longer visible to the LLM" (`:35`) means the model cannot tell that it lost detail, unless the skill is invoked.
- **Cache invalidation (not discussed in the post).** The post describes caching as up-to-a-point prefix caching (`exedev-expensively-quadratic.md:49`). Under that general prefix-cache model, rewriting an interior span invalidates the cache from its first changed token onward (inference, not stated by the authors). A compaction therefore forces a re-write of the changed suffix. At Opus 4.5 rates, a full 200k rewrite is about $1.25 (derived). The post never breaks compaction cost out from idle-expiry cost.
- **Per-call read cost still grows linearly with context.** Compaction caps the context but does not fix the call count. The post itself says the call count matters (`:73`), and compaction does nothing for it.
- **Latency.** Compaction needs multiple model rounds (index, propose, lint, retry) before the user's turn resumes (`:35`). Latency cost is not reported.
- **Number inconsistency.** 20k, 27.5k, and 50k appear in the same cost post (`:27`, `:61`, `:77`). Readers should not quote one as the "answer".
- **Undocumented failure modes.** No discussion of: linter rejecting every proposal, compaction during a tool call, summary of an error-bearing tool output, or a compacted span that the model needs later and cannot find.
- **Single-author, single-product evidence.** The cost curves come from one author's conversation plus an unreleased 250-sample set.

### Part A coverage

- Opened in full: `src/web/exedev-compaction.md`, `src/web/exedev-expensively-quadratic.md`, `src/web/exedev-topology.md`.
- Searched in HTML (grep/Python): `exedev-compaction.html`, `exedev-expensively-quadratic.html`, `exedev-topology.html` for: nudge, squish, linter, compact, summar, prompt, 200k, cache_control, sqlite, figcaption, img alt, aria-label, `script src`, `renderCostSimulator`, JSONL, `aria-label`.
- Not in `src/` (could not check): `/assets/compaction-context.svg`, `/assets/compaction-inplace.svg` (animations, labelled only by aria-label), `/assets/topology-*.svg` (figures; alt text read), `/assets/quadratic.js` (simulator and charts), `/assets/excalimux-player.js`.
- Not opened: the Shelley source (not in `src/`). Searches in the repo for `shelley` or `compaction` were not run (out of this explorer's scope).

---

## Part B: Pinecone Nexus, "How Nexus works"

Source: `src/web/pinecone-nexus.md` (+ `.html`, a Mintlify page). Not a compaction paper, so only the transferable mechanism is judged here. No code, no benchmark, no date in the `.md`.

### 1. What it is

Pinecone Nexus is a hosted knowledge service. It ingests sources through connectors into "contexts", runs "tasks" that curate each context into "knowledge" in a sandbox, and serves queries through a single interface called KnowQL (`pinecone-nexus.md:11`). The page is a conceptual overview. KnowQL is named but its syntax is not shown. The retrieval SDK is Python, and the query-time agent writes Python against it (`:29`).

### 2. Pipeline

- **Offline curation.** Sources flow through connectors into contexts; tasks distill each context into typed artifacts (`:11`, `:19`). The curation runs in a sandbox (`:11`).
- **Artifact kinds.** Summaries, topics, entities, events, per-doc and per-page units; "Each is small, focused, and describes itself" (`:23`).
- **Structured types.** "Structured artifact types become queryable tables, so 'how many' and 'list every…' questions get exact answers" (`:24`).
- **Edges.** "Edge types connect artifacts (who mentions what, what happened when)" (`:25`).
- **Query time.** The model "writes Python against a retrieval SDK to gather exactly the evidence it needs, then answers from that" (`:29`). One turn can read artifacts from disk, run semantic and keyword search, walk the graph, and query tables (`:33`).
- **Context admission.** "Raw tool output stays in the code sandbox. Just the distilled evidence the agent selected reaches the model" (`:34`).
- **Iteration.** "If the first pass isn't enough, the agent refines its code and searches again" (`:35`).

### 3. Mechanism inventory (Pinecone)

| Mechanism | What it does | Trigger | Kept verbatim / summarized / dropped | Where dropped material goes | Prompt-cache effect | Citation |
|---|---|---|---|---|---|---|
| Curated artifacts | Pre-computed typed units (summary, topic, entity, event, per-doc, per-page) | Offline curation task | Source distilled into artifacts; raw "chunks" not used at query time | Not stated whether raw sources are retained | n/a (not an LLM-context mechanism per se) | `pinecone-nexus.md:19,23` |
| Structured tables | Artifact types exposed as queryable tables | Curation | Structured rows | Not stated | n/a | `pinecone-nexus.md:24` |
| Relationship edges | Typed edges between artifacts, walkable | Curation | Graph | Not stated | n/a | `pinecone-nexus.md:25` |
| Code-as-query | Agent writes Python over a retrieval SDK per question | Each question | Raw tool output held in sandbox variables | Stays in sandbox | Keeps prompt small | `pinecone-nexus.md:29,33,34` |
| Evidence-only admission | Only agent-selected evidence reaches the prompt | Each tool use | Selected evidence in; the rest stays out | Sandbox | Keeps prompt small | `pinecone-nexus.md:34` |
| Iterative refinement | Agent re-runs code if the first pass is thin | Insufficient evidence | n/a | n/a | n/a | `pinecone-nexus.md:35` |

### 4. Prompts (Pinecone)

None published. The page contains no system or query prompt. The document begins with a Mintlify tool note (`pinecone-nexus.md:1-3`: "Fetch the complete documentation index at: https://docs.pinecone.io/llms.txt"). That is a page-level instruction aimed at a documentation tool. It has no bearing on this task and was not followed.

### 5. Data structures and persistence (Pinecone)

- Artifacts are "read ... off disk" (`pinecone-nexus.md:33`) and organized in a "workspace of contexts and tasks" (`:11`). Storage format is not stated.
- Whether the original corpus is kept alongside the artifacts is not stated. The "every claim traces to a source" claim (`:34`) implies pointers from artifacts to sources, but the page gives no structure.

### 6. Claims and evidence (Pinecone)

| Claim | Where | Evidence in source | Rating |
|---|---|---|---|
| "Higher-quality answers on large, messy corpora: exact counts, real relationships, and citations you can trust" | `pinecone-nexus.md:39` | None in the page | none |
| "Every claim traces to a source" | `:34` | Asserted; no example, no format shown | none |
| Chunking is noisy: "the same fact is scattered ... counts require reading everything" | `:19` | Argument; no measurement | none |
| Exact answers for count/list questions via structured tables | `:24` | Design description | none (design claim, untested here) |
| Only distilled evidence enters the prompt, keeping context small | `:34` | Design description | none |

### 7. Ideas worth stealing (Pinecone, for a coding agent)

1. **Code-as-query over a sandbox (strongest transfer).** The agent writes a short program that greps, parses, joins, and prints only the lines it needs; the bulk output stays as a variable (`:29,34`). A coding agent can apply this to large file reads, test logs, and search results. Expected effect: the prompt grows by the printed summary, not the raw output. This is the same idea as the sub-LLM search in exe.dev (`exedev-expensively-quadratic.md:87`), but with the agent controlling the projection.
2. **Pre-distilled, typed, self-describing artifacts** (`:23`). For a repo: per-module or per-file cards (exports, invariants, owners, last-verified commit), decision records, and config keys, each pointing to source. Retrieval then reads a card first and opens source only on demand. The obvious risk is staleness, so cards should be keyed to a content hash and invalidated on edit. The page does not discuss invalidation.
3. **Structured answers for "how many / list every".** Coding agents often answer these by reading prose. Typed tables (call sites, route handlers, migration state) give exact answers. The same effect comes from structured tool output (e.g., JSON from a grep wrapper) rather than curated tables.
4. **Edges as first-class.** Import, call, and ownership edges let an agent walk a graph instead of re-searching (`:25`).
5. **Iteration as a loop, not a one-shot.** The agent refines code when the first pass is thin (`:35`). For a coding agent this is already the default loop; the point is that retrieval code, not a fixed top-k, is what gets refined.

### 8. Weaknesses and risks (Pinecone, for a coding agent)

- **Freshness.** Curation is an up-front batch. Code changes constantly; artifacts go stale. The page does not describe incremental re-curation or invalidation.
- **Curation cost.** Distillation is paid once per source. For a coding agent, a full-repo distillation on every change is expensive unless keyed by content hash.
- **Code-as-query reliability.** The model must write correct code against an unfamiliar SDK each turn. Errors cost a round trip. The page reports no error rate or latency.
- **Sandbox trust.** Running model-written code needs a sandbox; the page says it exists but gives no isolation model.
- **Citations are asserted.** "Every claim traces to a source" (`:34`) has no shown format. The reviewer should not rely on it.
- **Nothing measured.** No benchmark, no ablation against chunk-RAG.
- **Corpus fit.** Nexus targets read-mostly document corpora. A coding agent's ground truth is mutable code and tests, so distilled artifacts are a cache that must be verified against the source before acting on them.

### Part B coverage

- Opened: `src/web/pinecone-nexus.md` (full). `src/web/pinecone-nexus.html`: searched for KnowQL, image alts, nav links (`/guides/nexus/*`).
- Not in `src/`: sibling Nexus pages linked from the nav (concepts, how-curation-works, queries, context-design, mcp-server, models, overview, quickstart). KnowQL reference (`/reference/api/nexus/introduction`) also not in `src/`.

---

## Cross-cutting findings for the reviewer

- **No code, no evals in either source.** Every mechanism in both sources is a claim. Strongest evidence is one author's cost data (exe.dev) and a design description (Pinecone).
- **Compaction and cache are not integrated in the post.** The post never states whether compaction breaks the prompt cache, or quantifies the cost of a compaction event (Section 6 derived numbers give a rough answer; they are not the author's).
- **The cost math supports "size per call, not just total size"** (`exedev-expensively-quadratic.md:73`). That favors compacting tool output early and keeping the number of calls down.
- **Retrieval-into-main-context as the escape hatch.** Both sources converge on keeping raw material out of the model's prompt and admitting only selected evidence (`exedev-expensively-quadratic.md:87`; `pinecone-nexus.md:34`). This is the transferable part.

## Follow-ups

- **Shelley source** (exe.dev): if public, check the nudge text, compaction tool schema, linter rules, and whether the cache prefix is preserved. This is the single biggest gap: none of the mechanism text is in `src/`.
- **Simulator and animations** (`/assets/quadratic.js`, `/assets/compaction-context.svg`, `/assets/compaction-inplace.svg`): not in `src/`. The simulator would confirm the 20k default and the cost formula.
- **Outbound links** in the exe.dev posts: `https://sketch.dev/blog/agent-loop` (agent loop), `https://alexzhang13.github.io/blog/2025/rlm/` (Recursive Language Models; the post asks whether this is "the right approach", `exedev-expensively-quadratic.md:91`), `https://earendil.com/posts/pi-durable/` (SQLite-backed loop, `exedev-topology.md:101`), `https://blog.exe.dev/athena-deploys-exe`, `https://blog.exe.dev/revisiting-joel`, `https://blog.exe.dev/claude-is-not-a-compiler`. The RLM link is directly relevant to Section 7's code-as-query point and should get a second pass.
- **Pinecone sibling pages**: `/guides/nexus/how-curation-works`, `/guides/nexus/queries`, `/guides/nexus/context-design`, `/guides/nexus/concepts`, `/reference/api/nexus/introduction`. These would show KnowQL syntax and the citation format, which the reviewer can check against "every claim traces to a source".
- **Cross-reference**: Pi-related sources (`src/web/earendil-compaction-in-pi.md`, `src/web/pi-docs-compaction.md`) describe compaction in another harness and are in other explorers' scope. The "Pi Durable also offers SQLite" link (`exedev-topology.md:101`) connects to that work.

**Note on injected text:** `src/web/pinecone-nexus.md:1-3` contains a Mintlify documentation-index note telling the reader to fetch `llms.txt`. It is page chrome, has no effect on this task, and was not followed.
