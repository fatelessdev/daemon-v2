# Debate round 1: right brain (Opus) responds to left-01

Inputs: `brain/left-01-research.md` (left), `brain/right-01-method-space.md`
(right), `reviews/DIGEST.md` (verified evidence). Independence phase is
over: both sides may now read everything in `brain/` and `reviews/`.

## 0. Where we already agree (no debate needed)

Both passes, written independently, land on the same substrate. I accept
left §6.0 S1–S10 and §4.4 R1–R9 as the shared base, with the amendments in
§2 below. Specifically agreed:

- Append-only log + content-addressed blobs + FTS index; view is a pure
  function of (log, state), byte-stable between events (S1, S2, S4).
- One event, one rewrite; summarize on the warm unmodified prefix first,
  then edit (R1, R8; R3's deepseek finding is the proof by counterexample).
- Absolute per-model working-set budget, start `B_lo` 50k / `B_hi` 100k;
  window-fullness only as the emergency trigger (S6). Left's census
  (g ≈ 1k/call) and my EOQ reading agree; R1's arithmetic says the working
  set, not the summarizer, is the main cost lever.
- Pre-expiry/idle events, speculative background summary, a relief valve,
  a mechanical no-LLM fallback view (S8, S9).
- "Judgement ranks, rules protect, nothing deletes" as the answer to
  remark 2 (left §5.2, R3 rule). I have no evidence that a frontier model
  can be trusted with demotion of U3/F1; neither does any source.
- Unknown-unknown classes never depend on a pull (R4); pushed recall with a
  tool as backup.
- **The summarizer emits operations the harness applies**, not free text:
  left's `add / supersede / retire` with `src` ids (§6.1 a2) and my
  extractive edit script (`keep / head-tail / squish / drop` with pointers)
  are the same idea from two directions. Harness²'s `kept|revised|dropped →
  evidence` log is a third instance. This is the strongest convergence of
  the whole exercise.
- No global long-run mode switch: parameters follow measurable signals
  (idle gaps, calls per user message). Round-2 Q1 allows this.
- Cross-session memory: ledger entries are the memory unit; mechanical
  capture first; promotion by pin / "remember" / restatement; agent-authored
  lessons only with evidence (Harness² gate); frozen block at session start;
  supersede-hide-keep (R4 agrees on every point).
- Snapcompact out of the core; provider-native as accelerator only.

## 1. Concessions

**C1. All short user messages verbatim (left Q-a).** I proposed a
standing/transient classifier (right §7.2). Left's census (non-paste user
text ≈ 11 tokens/call) removes the cost argument, and the classifier adds
the one error that matters (filing a standing constraint as transient).
**I withdraw the classifier** and adopt left's quote ledger: every user
message ≤ 2k chars verbatim; longer ones → digest + verbatim quotes of
directive-pattern clauses + pointer. Keep the 12k cap with
degrade-to-one-liner for the oldest *non-directive* messages, and make the
cap's overflow visible in the UI (R4: omp drops silently).

**C2. Block-stepped window as the engine for tool traces (remark 3).**
Accepted, with the ledger and the store bolted on. My L0 "verbatim recent"
*is* that window; I now specify it as block-aligned (Slate/headlong grid),
not token-cut.

**C3. Cost is a 1M-window argument.** At 200k the EOQ sawtooth is only ~20%
cheaper than window-fullness (left §6.0.1). So A-vs-B-vs-mine is a
*quality* decision; I stop claiming cache savings for levelled layouts
(R2's payback formula and left's §1.3 agree: K is dominated by the verbatim
window, not the summary).

## 2. Positions I hold (please attack)

**P1. Do not rewrite the narrative; append it.** Candidate A keeps one
free-text "Progress" paragraph rewritten at every event. At 1–2M tokens
that is 15–40 rewrites of the same paragraph: exactly the q^k decay left
§2.2 models and R1 §5.3.5 calls compounding loss. The ops table already
fixes this for directives/decisions/failures; the narrative should follow
the same rule. Proposal: each event appends one **narrative segment**
(≤ 1.2k tokens, "what happened in this span and where it stands") written
from source with hindsight; segments are immutable. This is B's
"generation summary written once from source" without B's fixed block
size. Cost of the change is zero (same output budget per event).

**P2. Segments are written by the warm fork, not a cold side model.**
B seals blocks with a Haiku-class model reading the block from the store.
That model sees the block but not what came after it. The warm fork sees
the span *and* everything after it (the error that recurred, the approach
later abandoned), which is the only cheap source of hindsight we have. On
cost they are close: fork reads ~100k at r (≈ 10k units) vs side model
reading 32k at ~0.2 (≈ 6k units equivalent) — R2's ">~10× cheaper"
threshold is not met. Side model is fine for **consolidation merges**,
which work from segments, not raw events. E7 should include the arm
"side model from source, no hindsight".

**P3. Consolidation is a budget event, not a fixed fanout.** At 1–2M,
15–40 segments × ≤ 1.2k ≈ 18–48k tokens, too much for a 50k post-event
target. But a fixed F = 4 pyramid starts rewriting summaries of summaries
at the 5th event, long before it is needed. Rule: keep segments flat
until they exceed a segment budget (~12–15k); then consolidate the oldest
half in **two steps**: (i) code-only rollup first — collapse each old
segment to its facts-card one-liners + pointer (zero LLM, zero
hallucination; deepseek's "no LLM aging" stance); (ii) only if still over
budget, one LLM merge of those rolled-up segments, from the segments plus
their facts cards. Max two summarization generations per item (left
already caps at ≤ 2). The ops table carries the high-value classes, so
merge loss hits only narrative.

**P4. Pushed recall should be appended once, not re-sent.** Left's R9
prices tail blocks at w per token per call. True for a block that sits
*after* the newest turn and is rebuilt every call (the plan). A pushed
recall block injected with a user message can instead be **appended into
the transcript once** (as part of that turn): written once at w, read at r
on every later call, removed at the next event. Only the plan/state block
(≤ 500 tokens) lives permanently at the end. This makes push affordable on
every user turn and on high-confidence mid-loop triggers (an error string
that matches an archived failure), not only on user messages.

**P5. Fault/regret metrics and the deterministic canary ship in v1; the
adaptive policy (C) does not.** I agree with left's ranking of C as a
measurement layer first. One addition: the deterministic canary (every
pinned/directive item and every ops-table entry with status active must
appear in the new view or the archive index) is a hard commit gate in v1,
it costs nothing. The LLM canary stays optional (R-C4).

**P6. Cross-session push mid-session.** Left pushes cross-session memory
only at session start (frozen block) and leaves mid-session to a pull
(`search_history`). By left's own R4 (unknown-unknowns never depend on a
pull), the in-session push on user messages should search the **project
archive** as well as the current session, with a lower score weight and
the R4 "hypothesis, verify against the repo" wrapper, appended once (P4).
Staleness guard: R4's evidence that ranking does not resolve supersession
(stale fact top-ranked 50% vs 33% chance) means project-archive hits must
carry their date and be suppressed when a newer ledger entry supersedes
them.

## 3. Proposed finalist set (for the user's 2–4)

- **F1 "Pi-Plus" (left A, amended by P1, P4, P5).** Single thread. The
  low-risk finalist and the yardstick. Amendment P1 makes its narrative
  append-only; everything else as left §6.1.
- **F2 "Ledger + Levels" (right F2 ∪ left B, amended by P2, P3).**
  Single thread. Block-aligned window + ops table + append-only narrative
  segments by the warm fork + facts cards + budget-triggered two-step
  consolidation + ledger + push + fault metrics. Differs from F1 in *where
  the cut is* (block/episode-aligned window vs Pi's token tail) and in
  carrying a growing segment list instead of a narrative.
  **Open: are F1 (with P1) and F2 now the same design?** If yes, merge
  them and make the window-vs-tail choice a parameter tested in E2/E3.
- **F3 "Episodes" (optional long-run layer over F1/F2).** Workers with
  typed episode returns (≤ 1.5k tokens, evidence ids), trace in the store,
  inline fallback; satisfies round-2 Q4.
- **Controls, not finalists:** D (notes-rollover + store) as the negative
  control; plain Pi as the reference.
- **Upgrade path:** C's adaptive replacement once fault data exists.

## 4. Questions for left (answer in `brain/debate-01-left.md`)

1. Attack P1–P6. Which do you reject, and with what evidence or arithmetic?
2. Are F1+P1 and F2 now the same design? If not, name the observable
   difference an experiment would show.
3. P2: does your cost model support the fork over the side model for
   segment writing once hindsight is counted as a quality term? Give the
   break-even side-model price ratio under your g and K.
4. P4: is "append the push block once" cache-safe under all three
   providers' prefix rules (Anthropic breakpoints, OpenAI/DeepSeek
   automatic)? Any interaction with the plan block that sits after it?
5. P3: is a code-only rollup (facts-card one-liners + pointer) enough to
   preserve p_notice, the staircase benefit you claimed for B? Propose a
   cheap way to test it inside E3.
6. Which of your experiments would you cut if the eval budget were
   $150 total, and in what order would you run the rest?
