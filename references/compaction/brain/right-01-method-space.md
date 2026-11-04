# Right brain (Opus 5.5): method space, first pass

Written 2026-10-29 (session 2) while reviews R1–R3 and the left brain run.
Facts about sources come from the explorer summaries in HANDOFF.md "Early
findings" and are **unverified until the reviews land**; each is tagged with
its report (E##). Everything else is my reasoning, tagged **[INF]** where it
is a claim about the world rather than a design choice. The left brain must
not read this file.

## 0. Reframe: compaction is a projection over a lossless log

Every serious source already separates an append-only store from what the
model sees: Pi's JSONL tree (E01), Shelley's SQLite log with compactions
applied at send time (E05), headlong's trajectory log with per-call
projection (E07), jcode's on-disk transcript (E09), uniichat's message log
plus summary tree (E14). The user's hard requirement "lossy view, lossless
store" makes this the frame, not an option.

So the design is three functions over the log:

1. **Projection** `V(log, state) → prompt`: which layers, in what order,
   at what resolution.
2. **Schedule**: when the projection changes in a way that edits earlier
   tokens (an *event*), versus only appending.
3. **Recovery**: how lost detail gets back into the view when it matters.

The two forces are cache physics (any edit at position p re-bills
everything after p at the write price) and information loss (any
reduction can drop something needed later). The rest of this note searches
the method space under those two forces.

## 1. Cache physics → layout by mutation frequency

Per call, cost/P = r·L + w·(C−L) + o·O (Anthropic r=0.1, w=1.25, o=5;
left brain §1.1). Prefix caching means **the cost of an event is the
write price of everything after its first edited token**. Hence a layout
ordered by how often each layer changes, stablest first:

| # | Layer | Changes | Notes |
|---|---|---|---|
| 1 | System prompt + tool schemas | never in a session (addition-only tool updates, E12) | static/dynamic system split (E09) |
| 2 | Ledger: user text verbatim, pins, standing constraints | only at events | round-2 Q2/Q3 |
| 3 | Compacted past, coarse → fine | only at events, and coarse levels rarely | §3 |
| 4 | Verbatim recent (L0) | append-only between events | the "sliding window" |
| 5 | Volatile tail: plan/state doc, pushed recall, reminders | every call, small | after the conversation; the paper re-injects the plan outside history (E06); jcode puts memory in a trailing user message (E09) |

Layer 5 sits after the newest turn, so replacing it each call only re-bills
itself plus the new turn [INF: prefix matching stops at the old tail, and
everything after it is new anyway]. This is how per-call state can be fresh
without touching the cache.

Two consequences:

- **Events must be rare, batched, and cheap.** Continuous trimming (decay
  of old images in jcode E09; per-message rewrites at the view head in
  omp-optchat E02) pays a rewrite per call. Slate CLI's window that moves in
  23-entry jumps (E15) is the batched version of the same idea.
- **When to fire is a cost question, not a fullness question.** The left
  brain's EOQ result: n* = sqrt(2K/(r·g)) calls between events, independent
  of window size; the window only caps the worst case. A Pi-style
  "window − 16k" trigger (E01) on a 1M model lets the average context sit
  near 500k, about 5× the per-call read cost of an EOQ cycle (left brain
  §1.2). Round-2 Q6 (working-set budget well under the window) agrees.

### 1.1 Making K (event cost) small

K = summarizer cost + rewrite cost + stall cost.

- **Summarize on the warm cache** (pi-cached-compaction E02, deepseek
  -harness E12): resend the exact cached request plus one appended
  instruction, so the summarizer reads the history at r, not w. Must check
  the prefix before sending and fall back otherwise (E02 does). Adopt.
- **Hindsight bonus [INF]**: a fork of the live context sees everything
  *after* the span it summarizes, so it knows which old details turned out
  to matter (the error that recurred, the path edited again, the approach
  that failed). A standalone summarizer (Pi, E01) sees only the span plus
  the previous summary. This is a quality argument for the fork, beyond
  cost.
- **Compact when the cache is dying anyway.** omp schedules idle-time
  compaction ahead of the 1-hour cache expiry (E03 follow-up 10;
  pi-cached-compaction "20 s before the 1-hour entry expires", E03
  follow-up 1). When the prefix is about to be lost (TTL expiry, model or
  provider switch, user away), the rewrite is paid regardless, so K
  collapses to the summarizer's own cost. Adopt as an opportunistic
  trigger next to the EOQ trigger.
- **No stall: double-buffer.** Start the summarizer in the background when
  the cycle reaches ~70% of its planned growth; keep appending; swap the
  result in at the next turn boundary at or after the trigger. Turns never
  wait (unlike uniichat, where turns wait for summaries, E14). If the hard
  cap arrives first, fall back to deterministic elision (no LLM), as omp's
  "shake" and jcode's hard drop at 95% do (E03, E09). The background call
  also keeps the cache warm. [INF: the swap point must lie on a tool-call /
  tool-result pair boundary; Pi never cuts at a tool result, E01.]

## 2. Information loss: what must survive

Needed later in long coding sessions (my list; the left brain derives its
own):

| Kind | Typical loss mode | Countermeasure in this design |
|---|---|---|
| User constraints and preferences | paraphrased away in summaries | Ledger: user text verbatim forever, big pastes → pointer + digest (round-2 Q2) |
| Decisions and their reasons | reason dropped, decision kept | structured summary section "Key Decisions (why)" (Pi's schema, E01/E03) |
| Failed approaches and lessons | dropped as "noise" | explicit "Tried and failed (why)" section; hindsight fork knows what failed |
| File and environment state | stale after edits; bash edits invisible (E01) | deterministic facts table (below), rebuilt from the log, not from the LLM |
| Open tasks / plan | lost at cut | state doc in the volatile tail, rewritten each call (E06) |
| Exact strings (paths, commands, errors, ids) | paraphrase, OCR loss (Snapcompact E04) | extractive-first compaction (§3.2) + facts table + pushed recall |

**Deterministic facts table [INF]**: Pi already keeps read/modified file
lists (E01). Extend it, with no LLM: files read/written (with last-known
hash), commands run with exit codes, distinct error signatures with first
and last seen, test status, URLs, identifiers the user typed. Built by
scanning the log, so it cannot hallucinate and it costs no output tokens.
It lives in layer 2 or 3 and changes only at events.

**Push, don't pull.** The harness paper finds the recall tool almost never
called (36/64 settings never call it, E06). So the store must come back
into view without the model asking: at each call, cheap local retrieval
(BM25 over the archive, keyed on the newest turn's paths, error strings
and identifiers) injects the best few archived snippets into the volatile
tail when the match is strong. Keep a recall/expand tool as a backup, not
the mechanism. [INF: precision matters; a noisy injection costs tokens on
every call. Threshold and size set by evals.]

**Later reference = importance [INF].** The cheapest signal for "very
important old text" (the user's remark 2) is that later turns refer back to
it: a path edited again, an error that recurs, a user constraint quoted.
Track back-references in the log; referenced items stay verbatim longer and
are promoted to the ledger. Pins (round-2 Q3) are the strongest signal.

## 3. The core proposal: levelled (LSM-style) context

### 3.1 Why a single rolling summary is the wrong shape

Pi, omp, jcode and unreal all keep **one** summary that is regenerated at
each event (E01, E03, E09, E14). Two costs grow with it [INF]:

- **Output**: the update call re-emits the whole summary, at o = 5×, every
  event. That pressure keeps summaries short, and short means lossy:
  everything older is squeezed into a fixed few thousand tokens.
- **Saturation**: each regeneration paraphrases the previous paraphrase.
  Old detail decays by repeated rewriting, not by any judgement that it is
  unimportant. This is the mechanism behind remark 2's risk.

DeepSeek-harness anchors its summary span right after the system prompt,
so every event re-bills the whole history (E12). uniichat's binary summary
tree is multi-resolution but stalls turns until summaries finish (E14).

### 3.2 Levelled context

Borrow the log-structured merge tree's levelled compaction:

```
[1 static][2 ledger][L2: epoch digests][L1: segment summaries][L0: verbatim][5 volatile]
```

- **Flush** (frequent event): when L0 exceeds its budget, the oldest chunk
  of L0 (cut at an episode or turn boundary, §3.3) becomes one new L1
  segment, *appended* after the existing L1 segments. The prefix up to the
  end of L1 stays cached; only the new segment and the rest of L0 are
  re-billed, which is about what Pi's event re-bills anyway.
- **Merge** (rare event): when L1 holds more than F segments, the oldest F/2
  merge into one L2 digest. This re-bills from the L2 end onwards; it
  happens about every F/2 flushes.
- **Output cost per flush is one segment**, not the whole summary, so the
  compacted past can afford to be large and detailed (tens of thousands of
  tokens), read at r = 0.1 each call. The trade is per-call read cost of the
  compacted past against the value of the detail; it has its own optimum,
  to be set by evals [INF].
- Older material is still coarser (it passes through more levels): this is
  OptMem's "temporal cover" (recent items whole, older items progressively
  coarser; E02 via Ori-Mnemos docs) and matches the user's remark 1 that
  the Slate author tested something like it. The difference here is the
  cache-aware append-only shape and the escape hatches below.

**Extractive-first flush (Shelley + LSM).** Shelley has the model propose
edits over an ID-indexed history: truncate this tool output, squish this
span into a sentence with a pointer to the original; a linter checks size
(E05). Use that as the flush operator: the model emits an *edit script*
over the chunk's entries (keep · keep head/tail of tool output ·
squish(span → sentence) · drop), and the harness applies it, copying kept
text verbatim from the log. Kept exact strings cost **zero output tokens**
(the harness copies them), and every squish carries a pointer into the
store. This attacks the exact-string loss that abstractive summaries
cause, at lower output cost than a free-text summary [INF].

**Escape hatches against "dropping very important old text"**:
promotion of user text, pins and back-referenced items to the ledger (they
never get merged); the facts table; pushed recall from the lossless store.
Remark 2's bet (models now judge text value well) is then tested where it
is cheap to be wrong, because nothing is unrecoverable.

### 3.3 Where to cut: episodes, not token counts

Pi cuts at a token count (with a split-turn prompt for mid-turn cuts, E03
§4.4). A completed subtask (plan step done, tests green, user moved on) is a
natural cut: its outcome is known, its dead ends can be distilled into a
lesson, and nothing in flight is severed [INF]. So: the *schedule* decides
**when** (EOQ / cache-death / cap), the *episode detector* decides
**where** (latest closed episode boundary inside the flushable range, else
the latest turn boundary). Episode boundaries are cheap to detect in a loop
we own: plan-step completion, a user turn that changes topic, a passing
test run after edits.

### 3.4 Big observations never enter whole (RLM-lite)

RLM's point is that large inputs live outside the context and the model
works on them through code (E08: prime-agent only partly implements this;
child sessions via rlm.spawn, results ≤65,536 chars via rlm.collect).
The single-thread version every good harness already ships: tool output
over a threshold is stored in full, and the view gets head + tail + a
handle (unreal saves the full stream to a file named in the marker, E14;
Octopus adds a blake3 hash and source artifact, E11; jcode refuses outputs
over min(30% budget, 50k) unless asked, E09). This lowers g (growth per
call), which by EOQ stretches the interval between events as sqrt(1/g)
and shrinks every flush. Adopt for the base; full RLM sub-calls only in
the long-run mode.

## 4. Method-space map (base × addition), first cut

Bases: P = Pi summarize + verbatim tail · S = sliding window (Slate CLI) ·
X = Shelley in-place squish · H = headlong projection + rollups · E =
Slate threads/episodes · R = RLM · V = Snapcompact (vision) · N = provider
-native · LSM = levelled context (§3, new).

| Addition ↓ / base → | P | S | X | H | E | LSM |
|---|---|---|---|---|---|---|
| warm-cache fork summarizer | ✔ | ✔ | ✔ (the squish call) | ✔ | n/a (child ends) | ✔ |
| double-buffered async event | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ |
| EOQ + cache-death trigger | ✔ | ✔ (step size) | ✔ | ✔ | per child | ✔ |
| ledger (user text verbatim, pins) | ✔ | ✔ (S lost the task, E15) | ✔ | ✔ | ✔ (pass down) | ✔ |
| facts table | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ |
| tool output → handle + head/tail | ✔ | ✔ | overlaps (X does it by model) | ✔ | ✔ | ✔ |
| pushed recall | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ |
| episode cut points | ✔ | ✘ (fixed entry count) | ✔ | ✔ | is the base | ✔ |
| continuous per-call trimming | ✘ cache | ✘ cache | ✘ cache | ✘ cache | – | ✘ cache |
| Snapcompact pages | ✘ exact strings | ✘ | ✘ | ✘ | ✘ | ✘ |

Snapcompact is out as a core mechanism: lossy on exact strings (indentation
removed, glyphs → "?"), parity only on Claude, ~6–11% estimated savings
in its shipped default (E04). It could still serve as an optional cheap
fallback for a provider without caching; low priority.

Provider-native compaction (N) is opaque (we cannot audit what it drops),
so per round-2 Q10 it stays an optional accelerator and never replaces the
store or the ledger.

## 5. Finalists, first cut

**F1 "Pi+" (base + additions, single thread, interactive default).**
Pi's structured summary + verbatim tail + JSONL store, plus: warm-cache
fork summarizer, async double-buffer, EOQ + cache-death trigger with a
working-set cap, ledger, facts table, tool-output handles, pushed recall,
batch elision of old tool output at events only (the paper's T4 order:
elide first, then summarize, E06; omp's cheap-reductions-first, E03).
Lowest risk; the yardstick.

**F2 "Levelled" (new: LSM context with extractive flushes).** §3: L0/L1/L2
levels, Shelley-style edit-script flushes, episode cut points, escape
hatches. Same additions as F1. Bet: more retained detail per dollar than
F1, because flushes emit only one segment and copy exact strings for free.
Risk: more moving parts; merge quality; the per-call read cost of a larger
compacted past.

**F3 "Episodic" (recombination: Slate episodes + headlong + RLM-lite,
long-run mode).** The main loop is an orchestrator whose own context is
managed by F2; long subtasks run as child episodes in fresh contexts with
the ledger and the relevant facts passed down; a child returns a structured
result plus handles into the store (headlong: children don't inherit
context and their final answer merges back whole, E07). Compaction happens
by construction at episode end. Risk: user steering mid-episode must reach
the child; the child's return size needs a cap (prime-agent ≤65,536 chars,
E08; deepseek-harness leaves subagent closing text unbounded, E12).

**Long-run switch** (round-2 Q1): one machinery, two parameter sets.
Interactive = F2 with small L0 and no children. Long-run = engage F3
children and larger levels. Engage-only within a session, flipped
automatically by measured pressure, user override both ways.

## 6. Interaction check ("nothing counterproductive"), first cut

| Pair | Effect | Resolution |
|---|---|---|
| Any edit deep in history × prompt cache | re-bills the rest | edits only at events; layout by mutation frequency |
| Head-anchored summary × cache | every event re-bills all (E12) | levels; static layers first |
| Iterative full-summary regeneration × old detail | paraphrase-of-paraphrase decay | append-only segments; ledger promotion |
| Recall tool × model reluctance | tool unused (E06) | push recall; tool as backup |
| Summary wait × no stalls | turn blocks (E14) | double-buffer; deterministic fallback |
| Snapcompact × exact strings | lossy glyphs (E04) | excluded |
| Image decay rewrite × cache (E09) | per-call re-bill | decay only at events |
| Pushed recall × cache | tail churn | lives in the volatile tail only |
| Episodes × interactive steering | child misses user turns | long-run mode only; forward user turns into the running child |
| Provider-native × auditability | opaque loss | accelerator only |
| Large compacted past × per-call read cost | r·size every call | size is a tuned budget, not "as big as fits" |

## 7. After the round-2 answers (2026-10-29)

### 7.1 Horizon 1–2M cumulative tokens (Q5)

With EOQ cycles of roughly 50–90k growth (left brain §1.2 worked example),
a 1–2M-token session has about 15–40 flush events. So merges into L2 are
not an edge case: a long session merges several times, and old detail
passes through two or three levels. The escape hatches (ledger promotion,
facts table, pushed recall) carry real weight at this horizon, and the
eval must measure retention of items introduced in the first 10% of a
1–2M replay.

### 7.2 User text: a better rule than "verbatim forever" (Q2)

At 1–2M tokens a session has hundreds of user turns, many of them
transient ("ok", "run the tests", "continue"). Keeping all of them verbatim
in the view wastes the ledger. Proposal:

- The store keeps every user turn verbatim (lossless store, unchanged).
- In the view, a user turn is **standing** (constraint, preference,
  definition of done, "never do X") or **transient** (a request scoped to
  the current work). Standing turns go to the ledger verbatim and never
  compact. Transient turns stay in their episode and compact with it,
  as a quoted one-liner, never paraphrased.
- The classifier is the flush model itself (it already sees the chunk with
  hindsight) and errs toward standing. Pins override it. A later user turn
  that contradicts a standing one marks the old one superseded (kept in
  the store, dropped from the ledger, both shown in the UI).
- Big pastes: handle + digest, as recommended.

### 7.3 Cross-session memory (Q7): memory as the coarsest level

The levelled view already distils a session at increasing coarseness:
L1 segments, L2 epoch digests, the ledger, the facts table. Cross-session
memory is the next level up, **L3 = lifetime**, produced by the same
pipeline at session end (and at L2 merges in long sessions), not by a
separate system the model must remember to call. [INF]

Two stores, two jobs:

1. **Curated memory (precision).** Short typed entries (user preference,
   project fact, lesson from a failure, reference), each with provenance
   (session id + entry ids in the store) and an optional `supersedes`
   link. Written by a promotion step over what the session produced:
   standing user turns, key decisions with reasons, tried-and-failed
   lessons. The hindsight fork knows whether a decision was later reversed,
   so it can avoid promoting stale ones. This is the shape this very
   conversation's Claude Code auto-memory uses (one fact per file, typed,
   small index always loaded), which is evidence it is workable, though not
   that it is optimal. [INF]
2. **Session archive (recall).** Every past session's lossless log plus its
   L1/L2 summaries, indexed locally (BM25 first, local embeddings
   optional). No write decision, nothing lost, but noisy and possibly
   stale.

Injection, cache-aware:
- At session start, a small memory index (titles + one-liners, relevance
  ranked by the first user turn and the working directory) goes into
  layer 2 and stays **fixed for the session** (no mid-session rewrite).
- During the session, pushed recall (§2) searches both stores, curated
  first, and injects into the volatile tail only.
- Memories written mid-session take effect next session, or via the
  volatile tail if needed now.

Evidence so far is weak for every memory system in the sources: Ori-Mnemos
returns titles not text and its own falsification docs are negative
(stale@1 50% vs 33% chance; multi-hop hit@10 11–26%, E10); mnemopi
consolidates with regex and injects once per session (E03). Harness²'s
cross-task improvement library (E16, pending) is the closest analogue to
curated lessons and may say how to keep it bounded.

Risks: staleness and contradiction (needs supersede links and
provenance); unbounded growth (needs its own consolidation pass, like a
merge at L3); wrong anchors (the Harness² paper text near its line 2985
warns that durable memory can become "wrong anchors for the next task";
verify via E16).

### 7.4 After R2 (reviews/R2-architectures.md)

- The payback formula (1.25S' − 0.1S)/(0.1(S − S')) applies to an L0 flush
  with S = L0 before and S' = new segment + remaining L0: a flush pays back
  in ~3 calls only if it removes about three quarters of L0, so **flush big
  chunks** (S' ≤ S/2) rather than trimming often. This also fixes the flush
  size for F1's elision batches.
- The paper does not support preferring elision over summarization on
  accuracy (T3 = T4); elision's case is cost only, and only if done at
  events. Keep "cheap stages first" as a cost rule, not a quality claim.
- Recall rarely called, and mostly by the weakest model: pushed recall
  stays the mechanism.
- A summarizer blind to tool results (prime-agent) is a counterexample to
  avoid: the flush must see tool output, which the warm fork does by
  construction.
- Slate CLI = batched prefix changes on a fixed entry grid; headlong's
  grid-snapped window + byte band is the same idea with a size guard.
  Both support the event-batched schedule; neither tests retention.
- Nothing in the sources tests silent loss of old info at 1–2M tokens.
  Our eval must create that test; we cannot borrow one.

### 7.5 After R3 (reviews/R3-harnesses.md)

- **deepseek-harness's unimplemented "recallable compaction" note is the
  nearest prior art to F2**: frozen index stubs (≈ append-only L1
  segments), one mutable state checkpoint, pointer footers, history
  read/search tools, inflation guard, prefix `[system][stubs][state]
  [tail]`. Two differences to argue in the debate:
  1. It puts the mutable state *before* the tail, so every state update
     re-bills the tail. My layout puts it after the newest turn (layer 5).
  2. It rejects LLM "aging" (re-summarizing summaries), which is exactly
     my L2 merge. At the 1–2M horizon, 15–40 flushes × ~2k-token stubs
     ≈ 30–80k tokens of frozen stubs, read at 0.1 ≈ 3–8k token-equivalents
     per call. That may be affordable without any merge. **Open: make L2
     merges optional (only past ~2M or past a stub budget), and make them
     extractive (drop or collapse stubs, keep pointers) before any
     abstractive re-summary.**
- uniichat has **no verbatim tail**: the agent sees its own last diff only
  as a summary line. A coding agent needs L0 verbatim; this sinks pure
  per-message-summary views (and omp-optchat's port) as a base.
- Silent-loss patterns to forbid in our design, all seen in R3: a pruned
  middle with no locator (deepseek), refused output discarded with no
  pointer (jcode), recovery via ±50-byte snippets (jcode). Rule: **every
  reduction leaves a pointer that fetches the exact original by id.**
- Warm-prefix summarization is only warm if nothing rewrites the surface
  first (deepseek's pruner breaks it). Order at an event: fork the
  summarizer on the untouched live prefix first, then apply reductions to
  the new view.
- Adopt from jcode: async summary with stale/abort guards,
  `max(estimate, observed)` token counting, a KV-miss classifier (detects
  when the provider did not hit the cache, so the cost model stays honest).
- 1h TTL on every breakpoint doubles every rolling write (jcode). TTL
  choice is per layer: 1h for layers 1–3 (stable), 5 min for the moving
  tail [INF; check provider rules on mixing TTLs].

### 7.6 After R1 (reviews/R1-pi-family.md)

- **Exact-text search beat summary-tree navigation 12/12 vs 3/12 and
  5/12** on planted facts (omp-optchat CHANGELOG:155; fake summarizer, so
  mechanics only). The only direct evidence on remark 2 in the sources,
  and it favours the escape hatches: the levels are for the *view*, the
  *recovery* path must be exact-text search over the lossless store
  (BM25/substring on the raw log), pushed by the harness. Navigating
  summaries is not a recovery path.
- **Cost lever re-ranked.** Warm in-place summarization saves only ~10% of a
  cycle (R1's arithmetic). The bigger levers are (a) a small working set,
  which cheap, stall-free events make affordable (~26% per turn in R1's
  model), and (b) not paying the idle cold rewrite at a large context
  ($5.33 at 667k vs ~$1.12 at 140k). So F1/F2's value is mostly in
  enabling a small working set and compacting before cache expiry; the
  warm fork matters more for its hindsight quality than for its dollars.
- **Warm-fork request must not change the prefix.** pi-cached-compaction
  proves the prefix byte-for-byte before sending, fails closed, marks the
  cut with `<kept-start>` so the summary stops there, and sets
  `tool_choice` only on OpenAI because `tool_choice: none` cut the cache on
  one provider. [MEM, unverified: Anthropic documents that changing
  `tool_choice` invalidates cached message blocks.] Rule for our fork: same
  tools, same tool_choice, same system; the instruction is appended as the
  last user turn; prefix proof before send.
- **Order of reductions**: reversible, free reductions (elide old tool
  output to head/tail + pointer, drop duplicate file reads) first; the LLM
  summary only when those are not enough (omp runs them in the opposite
  order by default, so shake rarely fires). Matches the paper's T4 order,
  but justified by cost, not by accuracy (R2: T3 = T4).
- **Pi's summarizer input is uncapped**; omp folds oversized input into
  windows. With the fork design the summarizer reads the live context, so
  its input is bounded by the working-set cap by construction.
- omp-optchat (the OptChat spec in a real harness) shows the per-message
  summary family's practical costs: 25 s settle stalls, $311 compressor
  spend with 40% in cold rebuilds, 38–55% live cache reads. Strong reason
  not to make per-message summarization the base.
- No source in the whole set reports a long-horizon coding outcome for
  any compaction method. Our eval is the evidence; design for testability.

## 8. Questions for the debate and the evals

1. Does the extractive edit-script flush actually keep more task-relevant
   detail per token than a Pi-style abstractive summary? (Replay probe QA
   on the user's transcripts at equal view size.)
2. Hindsight fork vs standalone summarizer: retention difference at equal
   cost?
3. Pushed-recall precision: how often does BM25 on paths/errors/ids hit the
   right archived chunk, and at what injection size does it stop paying?
4. Optimal compacted-past size per model at r = 0.1 (Anthropic) vs
   OpenAI/DeepSeek cache pricing.
5. Episode-boundary cuts vs token cuts: does cutting at closed subtasks
   reduce re-asks and repeated failures?
6. Is the working-set budget effect (paper: gains shrink with budget, E06)
   strong enough that we should evaluate at a deliberately small budget
   (32–64k) to see differences at all?
7. Standing/transient user-turn classifier: how often does it misfile a
   standing constraint as transient (the costly error)?
8. Cross-session: on replayed consecutive sessions of the same project,
   does curated memory + archive recall cut re-asked questions and
   repeated mistakes, and how often does it inject a stale fact?
