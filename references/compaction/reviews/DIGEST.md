# Review digest (Opus, 2026-10-29, session 2)

Consolidates R1–R4 (`reviews/R1-pi-family.md`, `R2-architectures.md`,
`R3-harnesses.md`, `R4-misc-memory.md`). Every item below is a reviewer
-verified finding unless marked; citations live in the review named in
brackets. Use this as the evidence base for the design; go to the review
for path:line.

## 1. Evidence quality, whole corpus

| Claim class | Best evidence | Quality |
|---|---|---|
| Mechanism behaviour (what code does) | code + unit tests (Pi, omp, pi-cached-compaction, omp-optchat, headlong) | strong |
| Retention of old info after compaction | omp-optchat planted facts (synthetic, fake summarizer, n=12; 8 q × 3 seeds); Snapcompact SQuAD QA | weak |
| Cost / cache | pi-cached-compaction one replayed session; omp-optchat audit totals; uniichat fake-cache simulation; harness paper list prices (no caching) | weak |
| Accuracy vs strategy | harness paper Tables 3–4 (SWE-Verified, TB 2.1, one run per cell): all managed tiers within ~1pp at ≥96k | moderate, but cannot discriminate |
| Cross-session memory utility | ReasoningBank control in Harness² (negative on coding, −6.6 max); Ori FactConsolidation (stale at rank 1 50% vs 33% chance) | weak, mostly negative |
| Long-horizon coding success under any compaction method | **none** | none |

Reviewers spot-checked ~300 citations across 16 reports: no fabrications.
Docs-vs-code gaps are common (README claims in headlong, Ori, exo,
Harness², Snapcompact), so no README number is trusted without code.

**Consequence:** the sources fix the *mechanism* menu and the *cost
physics*; they do not rank designs on priority 1. Our eval must.

## 2. Consolidated verdicts, by design layer

### 2.1 Store
- **Adopt** append-only lossless log; every view is a projection; masks
  apply to the view, never the store [R1 5.3.2, R2 E05/E07, R3 4.2.1].
- **Adopt** exact fetch by id (uniichat `zoom`, deepseek's proposed
  `history_read`, file pointers) [R3 4.2.1].
- **Skip** anything irreversible: omp prune (rewrites JSONL), mnemopi
  overwrite/delete, jcode image decay that deletes, refuse-and-discard,
  Snapcompact dropped frames [R1, R3, R4].

### 2.2 Tool output at ingest
- **Adopt** spill-with-pointer at write time: head + tail in the view, full
  output in the store, a marker that names its loss (Octopus envelope:
  counts, blake3, `source_artifact`, fails closed if the header won't fit)
  [R3 4.2.2, R4 cross 1–2].
- **Skip** head-only clipping (Harness², exo, mnemopi, Ori): tails hold test
  results and final errors [R4 cross 1].
- **Adopt** caps on tool-call arguments in summarizer input (Pi caps only
  results) [R1].

### 2.3 Layout and cache
- **Adopt** "never mutate the warm region between events"; batch every
  prefix-rewriting edit (elision, image tiers, merges) into one event
  (hysteresis) [R1 5.3.1, R2 X5, R3 4.2.4].
- **Adopt** grid/jump-aligned windows: Slate CLI's 23-entry jumps (all
  prefix changes, summary rewrites included, land on jump boundaries),
  headlong's grid-snapped window + byte band [R2 E15/E07].
- **Skip** head-anchored summary that rewrites everything after the preamble
  each pass (Pi, deepseek, unreal, jcode, prime, paper) as the default
  shape; anchor at the boundary between a frozen older block and the live
  tail [R3 4.3].
- **Adopt** one provider-adapter layer owning breakpoints/TTL; the
  compaction design only guarantees an append-only prefix [R3 4.3].
- 1h TTL on every breakpoint doubles every rolling write (jcode); keep
  short-lived/headless runs on 5 min (pi-cached-compaction does) [R1, R3].
- **Adopt** observability of prefix changes: jcode's KV-miss classifier,
  deepseek "request series" events [R3 4.2.3].
- **Adopt** `max(estimate, observed)` token counting [R3].

### 2.4 Scheduling and stalls
- **Adopt** absolute, per-model working-set budgets; skip
  fraction-of-window triggers (95% prime, 0.6/0.85 paper, 16k reserve Pi)
  [R1 5.5, R2 X5].
- **Adopt** compact-before-cache-expiry / idle timing (pi-cached-compaction,
  omp), gated by an expected-savings check (Pi's cache warmer) [R1 5.2,
  5.5].
- **Adopt** background summarization with stale/abort guards (jcode) and a
  non-stalling "not ready" path; speculation gated by the cost model
  (omp discards armed speculation on branch change; discard rate unknown)
  [R1 5.3.4/6, R3 4.2.5].
- **Adopt** overflow compact-and-retry once; recovery band + progress guard;
  never cut between a tool call and its results; split-turn summary
  [R1 5.5, R2 E08].
- **Skip** turns gated on summaries (uniichat; omp-optchat settle stalls up
  to 25 s) [R1, R3].

### 2.5 Summarizer request and prompt
- **Adopt** summarize-on-warm-prefix with pi-cached-compaction's request
  design: fail-closed byte-level prefix proof, `<kept-start>` marker so the
  summary stops at the cut, standalone fallback; `tool_choice` set only
  where it is not part of the cache key [R1 3.3]. Take omp's scheduler,
  not its handoff request (no proof, no marker, overlaps the tail).
- **Order at an event**: summarize the exact bytes last sent *first*, then
  prune/mask in the same boundary (deepseek's pruner-first order breaks the
  warm prefix) [R3 4.3].
- Warm in-place saves ~10% of a cycle; the bigger levers are a smaller
  working set (~26% per turn in R1's model) and avoiding cold rewrites at
  large contexts ($5.33 at 667k vs ~$1.12 at 140k) [R1 5.2].
- **Skip** summarizers blind to tool output (prime-agent) and cold side
  models by default; warm in-place wins unless the side model is >~10×
  cheaper [R2 X3/E08].
- **Prompt**: structured sections (Primary Request and Intent, Constraints,
  Key Decisions + why, Errors and Fixes, Pending, Next Step, Critical
  Context; quote user wording verbatim) + uniichat's value-ordered,
  exact-copy, "name a minor item in a word rather than drop it" rules +
  a verbatim-anchor slot. Remove any claim that raw events "remain
  retrievable" from the summarizer prompt (it licenses dropping detail)
  [R1 5.5, R2 X5, R3 4.2.6].
- **Derive from source, not from the previous summary**, wherever possible;
  iterative summary-of-summary compounds loss (Pi update prompt,
  OptChat merges) [R1 5.3.5]. deepseek's proposal rejects LLM "aging" of
  frozen stubs for this reason [R3 4.3].

### 2.6 Recovery
- Exact-text search beat summary-tree navigation 12/12 vs 3/12 and 5/12
  (mechanics-only) [R1]. **FU-B correction**: those misses were *content*
  failures (the fake summarizer drops topics by a seeded rule); navigation
  found every probe whose topic was still in the view, and raw-log search
  found 16/16 dropped-topic probes. Supports raw search as the recovery
  path behind lossy summaries; says nothing against navigation itself.
- Models rarely call recall tools (36/64 settings never), and the paper's
  stub offered "re-read/re-run", so this is not evidence on facts the model
  doesn't know it lost [R2, left brain].
- **Adopt** harness-pushed recall (exact/lexical search over the lossless
  log, injected into the volatile tail) with a recall tool as backup.
- **Skip** recall-only recovery; ±50-byte snippets (jcode) are not recovery.

### 2.7 Structure beyond one loop
- RLM: prime-agent has no prompt-as-variable; sub-calls are full child
  sessions (≤65,536-char collect, depth 2). **Adapt** capped child payloads
  with two lanes; variables-as-working-memory only with handles the harness
  enforces [R2 E08].
- Slate threads/episodes: blog digest only, no code, no numbers. **Adapt,
  conditional** [R2 E15].
- headlong: child answer merges back whole, probably twice (inference).
  **Adapt** bounded child merge, FINAL handoff [R2 E07].
- Episodes + parent-level LLM summary = summary of summary of the same
  material; choose one owner per region [R2 X5].

### 2.8 Cross-session memory (R4 M.4–M.5)
- **Verdict: hybrid.** Lossless archive + search is the backbone; a tiny
  curated tier with source pointers, supersede-hide-keep (never delete),
  revision-pinned reads; write gates (required evidence, a legal
  `NO_ENTRY`, evidence = exact substring of the user's words, admit by
  friction: corrective/regression/subtle — omp sharpshooter); extraction
  off the turn path (idle / session end; Octopus observer, which searches
  existing notes first and supersedes).
- **Freeze injected memory per session** (omp persisted first-turn recall +
  next-session `learn`; Octopus frozen catalogue); recall into the
  volatile tail wrapped as "hypothesis, verify against the repo".
- Hard caps on injected size with a *visible* overflow (omp silently drops
  lessons when its summary fills the 5,000-token budget).
- Evidence: ranking alone does not resolve supersession (stale 50% at rank
  1); retrieved cross-task experience can hurt (ReasoningBank −6.6 on
  coding). Untested anywhere: coding over a drifting repo, push vs pull,
  the re-verify wrapper, curated vs archive-only, memory cost.
- **Skip** Ori's graph/bandit/Q-learning stack, titles-only results, usage
  receipts as retention signal, FIFO eviction, destructive tiering.

### 2.9 Out
- Snapcompact as a core mechanism (≈4.4 chars/token per frame, 6–11%
  savings; images cost more than text for 3 of 4 models in its own blog
  table; F1 .351 vs .806 on code-like content; whole-archive re-render;
  no read-back) [R1 4.4].
- Per-message summary views as the base (uniichat has no verbatim tail;
  omp-optchat: $311 compressor spend, 40% cold rebuilds, 38–55% live cache
  reads) [R1, R3].
- Harness²'s method for this problem (it never touches executor context;
  contrastive probing is not our setting) [R4].

## 3. Interaction hazards (do not combine naively)

1. Warm-prefix summarizer × anything that changes the sent bytes first
   (pruner, image tiers, per-turn system overrides, `tool_choice` on some
   providers) → order: summarize first, reduce after; prove the prefix.
2. Frozen stubs × age-weighted merge tree → pick one: frozen stubs with
   rare code-only rollup, or a tree with rare large batches.
3. Model-chosen squish (Shelley) × grid window → restrict squish to the
   region older than the window, apply at jump boundaries.
4. Pull-only recall × "raw events remain retrievable" in the summary
   prompt → the summarizer drops detail the model will not fetch.
5. Episodes × parent summary → one owner per region.
6. Speculation × interactive steering → discard on branch change; gate by
   cost model.
7. Always-on memory edited mid-session (exo) × prefix cache → freeze.
8. Fraction-of-window triggers × 1M windows → absolute budgets.

## 4. The user's remarks, status after review

1. OptMem ≈ a Slate-era implementation: **unverifiable** (no OptMem or
   Slate-era source). Ori's design doc credits `VictorTaelin/OptMem` with a
   cover rule "keep whole iff size ≤ α·age"; uniichat's `cover` function
   and omp-optchat (a port of the OptChat spec) are the same family. The
   family's measured limits (stalls, compressor spend, navigation recall)
   are plausible reasons to prefer a simpler rolling scheme.
2. Hierarchy pruning drops important old text, but models now judge value
   well: **first half supported** (Ori's cover collapses old entries to a
   count; summary navigation lost 7/12 and 9/12 planted facts; real-rule
   judge recall 10/52), **second half untested**; every designer added
   write gates, no-op outcomes or exact-evidence rules rather than trust
   the judge. Design must not depend on it: make every value judgement
   reversible.
3. Sliding window / rolling compression least bottlenecking: **supported
   on latency only in its async form**; supported on accuracy only by
   absence of discrimination (nothing beat anything at ≥96k); pure sliding
   windows (Slate CLI, plain headlong) silently drop tool-derived knowledge
   and the original task.

## 5. Follow-ups worth running (each could change a finalist verdict)

Priority A (cheap, local, decisive):
1. R1-FU3: does `tool_choice` change invalidate the Anthropic message
   cache? (Anthropic prompt-caching docs, "what invalidates the cache".)
   Decides the fork summarizer's request shape.
2. R1-FU1/FU2: how Pi durable background compaction and omp
   `#claimArmedSpeculation` revalidate a speculative summary (cut reused?
   entries appended meanwhile?) and every discard condition. Decides the
   double-buffer swap logic.
3. R1-FU4: in omp-optchat's 3/12 and 5/12, did the fake summaries contain
   the facts at all (navigation failure vs content failure)?
4. R4-FU2: Ori LongMemEval recall per question type, esp.
   knowledge-update (data file only). Does raw-log search degrade where
   memories go stale?
5. R4-FU4: what fraction of a long session reaches omp's stage-1 memory
   extraction (4,000-token cap, head 60%/tail 40%)?

Priority B (needs new downloads; ask the user):
6. R2-FU5: LCM paper, arXiv 2605.04050 ("lossless context management"):
   closest published match to "lossy view, lossless store".
7. R2-FU7: `VictorTaelin/OptMem` source, if public (remark 1).
8. R2-FU1: Shelley source (exe.dev): where compaction messages sit relative
   to the cached prefix; the compaction tool schema and linter.
9. R2-FU6: Slate native build / original blog HTML (threads/episodes).

Lower value (skip unless time allows): R1-FU5/6/7, R2-FU2/3/4/8, R3-FU1–8,
R4-FU1/3/5/6/7.
