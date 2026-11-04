# Sources: what each one said, and what the design took

2026-10-29. One entry per source in `HANDOFF.md`'s table (19 links; exe.dev
and Pinecone share a report). Evidence comes from the explorer reports
(`reports/E*.md`) as verified by the reviews (`reviews/R1`–`R4`, `FU-A`,
`FU-B`); section numbers point into `DESIGN.md`.

**Bottom line:** no source measures any compaction method on long coding
sessions. The sources settled *which mechanisms exist and what they cost*;
they could not rank designs on your priority 1. So the design takes
mechanisms that are verified in code and the eval (§12) does the ranking.

## Where each part of the design came from

| Design part | Taken from | New here |
|---|---|---|
| Lossless log, view is a projection (§5.1) | Pi, headlong, Shelley, jcode, uniichat | |
| Ingest envelope: head + tail + pointer that names its loss (§5.2) | Octopus, unreal-agent, deepseek-harness, headlong | fail closed |
| Rare events that batch every prefix change | Slate CLI jumps, headlong grid, jcode hysteresis | |
| Growth trigger at the cost-optimal interval (§3, §5.5) | | ✔ |
| Background record job | jcode, oh-my-pi, uniichat's cheap compactor | |
| Writer prompt rules (§6.4) | Pi's section schema, deepseek's errors and pending sections, uniichat's value order and exact-copy rules, pi-cached-compaction's boundary wording | |
| Ops with source ids, applied by the harness; ledger (§6.1, §6.3) | Shelley squish + linter, headlong supersession by ids | ✔ ledger after history |
| Commit gate (§6.6) | Shelley's linter (extended), oh-my-pi sharpshooter's exact-substring rule | ✔ content checks |
| Facts card | Pi's file-op ledger, extended | |
| Your messages verbatim | uniichat's fits-verbatim rule; your round-2 answer | |
| Pushed recall, `recall` / `open` tools (§6.8, §6.9) | omp-optchat (raw search found 16/16), harness paper (models rarely pull), uniichat `zoom` | ✔ push inside tool results |
| Cost-gated keep-alive, events at idle and close | Pi cache warmer, pi-cached-compaction, oh-my-pi idle | |
| Static system prompt, tools change only at events, KV-miss classifier, `max(estimate, observed)` | jcode; Anthropic caching docs (FU-A) | |
| Todo tool | harness paper's plan kept outside history | persisted in the log |
| Cross-session memory (§9) | Octopus, Harness², oh-my-pi, Ori-Mnemos, exo | evidence gates combined |
| Finalist Pi-EOQ (§8) | Pi | growth trigger |
| Finalist Lean (§7) | Slate's dialogue-only summary, headlong's FINAL lines | ✔ detectors |
| Fork-writer arm (§6.5) | pi-cached-compaction, deepseek-harness, oh-my-pi | |

## Per source

### 1. Pi (earendil blog, Pi docs, Pi code), E01
- **What it does:** keeps an append-only session tree and projects the context from it. It compacts at window − 16k: one structured summary (Goal, Constraints, Progress, Decisions, Next, Critical Context) of everything before a ~20k verbatim tail. Each compaction rewrites the previous summary. It has a cache warmer with an expected-savings check, and on overflow it compacts and retries once.
- **Taken:** store plus projection; the cut rules (never between a tool call and its result); token counts anchored on provider usage; the section schema (writer prompt); the file-op ledger (as the facts card); overflow retry; the cost-gated keep-alive. Pi's whole method is the finalist **Pi-EOQ**, so the eval measures whether Levels beats it.
- **Not taken:**
  - The window − 16k trigger: it fills a 1M window, which costs about 2.8× more.
  - A summary of the summary at every event.
  - Cutting tool results to 2,000 characters before the summarizer sees them.

### 2. Slate (Random Labs blog, slatecli 0.0.32 bundle), E15
- **What it does:**
  - The blog describes threads and "episodes": a worker writes up a unit of work when it finishes. There is no code and no numbers.
  - The old CLI slides its window in jumps every ~23 entries, so the prefix stays stable between jumps. It summarizes only the user and assistant dialogue, and re-derives live state (edits, terminal, errors) every step.
- **Taken:** batching every prefix change onto rare boundaries (our events); building Lean from the agent's own narration; environment facts in the ledger.
- **Not taken:**
  - Episodes, moved to v2: blog-only evidence, and they can't be tested by replay.
  - Dropping tool output with no summary: silent loss.
  - An unpinned task statement: we keep all your text verbatim.
  - A silent `catch {}` when the summary fails.

### 3. Snapcompact (Stencil blog, oh-my-pi package), E04
- **What it does:** renders old context as images to save tokens.
- **Taken:** principles only. Derive every tier from the original text, never from a summary of a summary. Base each decision only on earlier content, so it never changes bytes already sent.
- **Not taken:** images as the carrier.
  - They lose exact strings: F1 .351 vs .806 on code-like text.
  - They save only 6–11%, and cost more than text on 3 of 4 models in the blog's own table.
  - The whole archive is re-rendered each time.

### 4. headlong (laude-institute), E07
- **What it does:** projects over an append-only log, with the window snapped to a grid so the cache resets periodically instead of on every call. It cuts fields to head + tail with an exact retrieval command and pins the task. It builds a log-scale pyramid of immutable summaries keyed by range. Child agents merge back whole.
- **Taken:** the projection; grid stepping (as events); head + tail with a retrieval pointer (as the envelope); immutable records keyed by range (as history records); bookkeeping fields hidden from the model (headlong's model learned to emit them).
- **Not taken:** the tail-only default (it loses the task); the pyramid as working context; child merges with no size cap.

### 5. exe.dev blog (Shelley), E05
- **What it does:** stores conversations in append-only SQLite, with compaction as an overlay. The model that holds the context proposes spans to "squish", and a size-only linter checks them. It trims tool output first.
- **Taken:** the overlay on the log; tool output trimmed first. Its linter became our **commit gate**, extended with content checks: your text verbatim, paths and errors present, pins untouched. The model shapes compaction only through ops that the harness applies.
- **Not taken:** edits anywhere in the prefix at any time, which bust the cache. The post has no retention test, so it does not test your remark 2.

### 6. Pinecone Nexus docs, E05
- **What it does:** offline curated artifacts over read-mostly corpora.
- **Taken:** the principle that only evidence gets admitted.
- **Not taken:** the system itself: offline batch processing, with no evals.

### 7. prime-agent (PrimeIntellect), E08
- **What it does:** runs RLM-style sub-calls as child sessions with capped returns. It compacts at 95% of the window with a cold helper model that never sees tool results. It handles turns split by the cut, and its summary keeps a recent-state anchor and an "Outstanding Work" section.
- **Taken:** the threshold formula (reserve output, floor at retention); the cut rules and mid-loop yield; overflow retry; the recent-state anchor (as look-ahead and the ledger); capped child payloads (for v2 episodes).
- **Not taken:**
  - A summarizer that never sees tool output: the worst silent-loss pattern in the corpus.
  - The 95% trigger.
  - "Remove what is no longer relevant": we retire entries with pointers instead.

### 8. jcode, E09
- **What it does:** a Rust harness.
  - Compaction is an offset over an append-only store; summaries run in the background with stale and abort guards.
  - Token pressure is `max(estimate, observed)`, and a classifier explains every cache miss.
  - It splits the system prompt into static and dynamic parts.
  - It also deletes decayed images, uses a 1 h TTL on everything, and returns ±50-byte search snippets.
- **Taken:** the background summary; `max(estimate, observed)`; the cache-miss classifier; the static system prompt; tool-list changes only at events; hysteresis on rewrites.
- **Not taken:**
  - Deleting images: we store them by hash.
  - 1 h TTL everywhere: it doubles every write.
  - ±50-byte snippets as recovery.
  - Its generic summary prompt.
  - Trend-based triggers: no evidence.

### 9. pi-cached-compaction (nicobailon), E02
- **What it does:** writes the summary on the warm prefix. The request is the live request plus one appended instruction, with a byte-level prefix proof and a `<kept-start>` marker; it falls back to a standalone call.
  - Live tests: a fork after a tool result read everything cached on Opus.
  - Its old wording leaked kept work into the summary 6/6 times; the new "as if the conversation ended right there" wording leaked 0/6.
- **Taken:**
  - The boundary wording, now in our writer prompt.
  - The fork writer, as an eval arm with a full-key proof.
  - A 5-minute TTL for short runs.
  - Compaction before the cache expires, which became keep-alive plus events at close.
- **Not the default:** the fork saves only ~2% of session cost, and it ties compaction to the main request's cache key, thinking budget and tools. A side model reading the store works on any provider.

### 10. oh-my-pi (can1357), E03
- **What it does:**
  - A Pi fork with a cheap-first ladder: reversible elision with artifact pointers first, then a summary.
  - A recovery band with hysteresis, a speculative summary before the threshold, idle compaction, a handoff document, and notes-backed rollover.
  - An irreversible prune, the mnemopi memory, and "sharpshooter": evidence must be an exact substring of your prompt.
- **Taken:**
  - Elision with pointers (envelope), hysteresis, background and idle events, escaping tags in untrusted input.
  - Sharpshooter's exact-substring rule, now in gate check 2 and the memory write gates.
  - A frozen memory block per session, from its persisted first-turn recall.
- **Not taken:**
  - The irreversible prune.
  - The speculation lead: cut by the adversarial review (a discard path, gate conflicts, stale ops).
  - A handoff with no cut marker.
  - Notes the model must remember to update as the only carrier.
  - Its memory extraction, which sees about 0.4% of a long session (FU-B).

### 11. Ori-Mnemos, E10
- **What it does:**
  - A memory system: markdown is the truth, with a derived index.
  - An age-tiered "cover" that credits OptMem: keep a block whole only while its size ≤ α·age.
  - Graph, bandit and Q-learning ranking.
  - Its own test ranked the stale fact first 50% of the time.
- **Taken:** files or log as truth with a disposable index; superseded entries hidden but kept, with dates (ranking alone failed); dry runs and caps on anything destructive.
- **Not taken:** the cover for transcripts, which collapses old entries to a count and supports the first half of your remark 2. Also the graph, bandit and Q-learning layers (unmeasured) and titles-only search results.

### 12. Octopus-SI-OS, E11
- **What it does:**
  - A truncation envelope that names its loss (counts, hash, source pointer) and fails closed.
  - A catalogue frozen at task start.
  - An observer that searches existing notes before writing and supersedes them.
  - Reads pinned to a revision.
- **Taken:** the envelope (§5.2); a frozen memory block per session; the session-end extractor that searches first and supersedes; hide-and-keep supersession.
- **Not taken:** bytes/4 as the only token count; usage counts as a signal for what to keep; black-box upstream compaction; giving up on context overflow.

### 13. Harness paper (arXiv 2609.20804), E06
- **What it does:** an empirical study on SWE-bench Verified and Terminal-Bench 2.1 with open models at 32k–128k budgets.
  - Any management that prevents overflow recovers most of the loss. At ≥96k every tier is within ~1 point, and summarize-only matches elide-plus-summarize.
  - Models rarely called recall tools: 36 of 64 settings never did.
  - Plans are kept outside history.
- **Taken:**
  - Stubs that say what was cut and offer the cheap alternative.
  - The plan outside history, which became the todo tool, persisted.
  - Harness-side read-before-write state.
  - Its budget-sweep trick, now in the eval (E-knee).
- **Not taken:** the head-anchored summary; fraction-of-window thresholds; recall-only recovery; its "raw events remain retrievable" line, which licenses dropping detail.
- **Limit:** its tasks never need old information, so it cannot rank methods on your priority 1.

### 14. omp-optchat (ericjuta), E02
- **What it does:** a port of Taelin's OptChat spec: a per-message summary tree with zoom, plus a planted-fact test.
- **Taken:**
  - Exact-text search over the full log as the recovery path: raw search found 16/16 dropped facts. The 3/12 and 5/12 misses were the fake summarizer dropping topics, not navigation failing (FU-B).
  - Summary lines addressed by range, with code-owned provenance.
- **Not taken as the view:**
  - Waits of up to 25 s per turn for summaries.
  - $311 spent on the compressor, 40% of it on cold rebuilds; live cache reads of only 38–55%.
  - The judge recalled 10 of 52 real rules.

### 15. deepseek-harness, E12
- **What it does:**
  - A warm-prefix summary that replays the exact bytes, behind a head-anchored single checkpoint.
  - A proposed "recallable compaction": frozen stubs plus a state checkpoint plus recall tools.
  - Spill (head + tail inline, full text to file), a shrink guard, and durable start/end records for compaction.
- **Taken:**
  - Frozen stubs, which became immutable history records.
  - Summarize first, then reduce.
  - Spill, the shrink guard, and crash-safe event records.
  - Its rejection of model "aging" of stubs: no model merges, rollup by code only.
  - Its errors and pending sections in the writer prompt.
- **Not taken:** the head-anchored checkpoint, which loses the most cache each pass; replaying reasoning on every turn (provider-specific).

### 16. unreal-agent, E14
- **What it does:** bounds tool output to head + tail, saves the full stream, and puts its path in the marker. It compacts at 50% of the window into one bare summary.
- **Taken:** head + tail with the full output saved (envelope); compaction as a logged, replayable turn (event records).
- **Not taken:** the 50% threshold; the single bare summary; the missing overflow path.

### 17. exo, E13
- **What it does:** resends the full history every call. It keeps an always-on fact list that the agent writes with remember and forget.
- **Taken:** a small always-on memory tier, which became the frozen block, capped, with visible overflow. Degrading with a message when memory is corrupt.
- **Not taken:** the full resend; the agent editing always-on memory mid-session (cache cost, wrong anchors); the README's "−68%" claim, which has nothing behind it.

### 18. uniichat (VictorTaelin), E14
- **What it does:**
  - A full message log, a per-message summary tree, and `zoom` by id, with a cheap compactor model in the background.
  - The best summarizer prompt in the corpus: value-ordered (your words > lasting effects and failures > findings > tool steps), copy ids, paths and errors exactly, "name a minor item in a word rather than drop it".
  - The turn waits for summaries, and there is no verbatim tail.
- **Taken:** read by id (`open`); short text never summarized (we extended this to all of your text); the cheap background compactor; its prompt rules (§6.4); Anthropic cache-layout details (one mark per block, 20-block lookback).
- **Not taken:** turns that wait on summaries; summarizing every tool step; a refusal fallback that keeps 512 bytes; having no verbatim tail.

### 19. Harness² (google-research/harness2, arXiv 2610.14224), E16
- **What it does:** evolves an agent's harness by contrastive probing. It does nothing to the executor's context.
  - Its retrieval-memory control (ReasoningBank) scored up to 6.6 points *below* the plain harness on coding.
  - Its memory has write gates: required fields, `NO_ENTRY` as a legal answer, a "confounded" verdict, and a cited evidence moment.
  - Recalled facts must be re-verified.
- **Taken:**
  - The write gates for cross-session memory.
  - The wrapper "memory is a hypothesis; the repo and your current words win".
  - A hard size cap on always-on memory.
  - No injecting matches of the first message at session start (that is ReasoningBank's shape).
- **Not taken:** its method (it has no compaction); head-only clipping of observations; an unbounded index.

### Also used: Anthropic's prompt-caching docs (FU-A)
Cache invalidation rules (a tool change invalidates everything; a `tool_choice` change invalidates message blocks), 4 breakpoints, the 20-block lookback, and that automatic caching plus explicit breakpoints is rejected. These shaped the adapter rules (§5.4).

## Not fetched (your call, round 3: work with what we have)

- **LCM paper** (arXiv 2605.04050, "lossless context management"): the closest published match to "lossy view, lossless store". It is the gap most likely to matter.
- **VictorTaelin/OptMem:** would settle your remark 1.
- **Shelley source:** where its compaction messages sit relative to the cache.
- **Slate native build or original blog page:** threads and episodes.
