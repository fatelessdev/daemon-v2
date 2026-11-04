# R2 review: architectures beyond summarize-and-continue (E05, E06, E07, E08, E15)

Reviewer R2. Verdict legend: ✔ verified, ✘ wrong, ~ partly, ? unverifiable. Paths are relative to ROOT
(`references/compaction`) unless absolute. Priority = HANDOFF order: (1) no silent loss of critical old info,
(2) $ incl. cache, (3) no stalls, (4) robustness/simplicity; "lossy view, lossless store" is mandatory.

Status: written incrementally, in order E05, E06, E07, E08, E15, cross-source notes, follow-ups.

---

# E05: exe.dev / Shelley + Pinecone Nexus

Overall: the explorer's citations are accurate (every `:N` I checked lands on the quoted text). The report is honest that
nothing here is code. No fabrications found. Two misses and one arithmetic gap (below).

## E05.1 Verification

| Claim | Verdict | Evidence |
|---|---|---|
| Nudge at "about 200k tokens"; tool = (a) truncate tool outputs (b) "squish" spans, rewrites carry pointers to originals; 200k configurable | ✔ | src/web/exedev-compaction.md:24,33 |
| Rounds: ID index -> model proposes -> linter checks too big/too little -> retry ("usually the second time is just right") | ✔ | exedev-compaction.md:35 |
| "evidence of the compaction is no longer visible to the LLM" vs "pointers to the originals" tension | ✔ (real tension, correctly flagged) | exedev-compaction.md:33 vs :35. Likeliest reading: the compaction tool call/index disappears, squished text keeps a pointer string; the post shows neither. Unresolvable from the post |
| Append-only log + mutable state; compaction = special "compaction" messages applied at concatenation; originals in SQLite; "a skill to hint at the right query" | ✔ | exedev-compaction.md:37 |
| Third implementation; earlier two = new "generation" + summary, then + keep recent messages | ✔ | exedev-compaction.md:41 |
| One Opus 5.5 conversation ~$25, 4 compactions, context capped ~200k; "$1 cache misses" | ✔ (the cause "probably when I stepped away" is the author's guess) | exedev-compaction.md:43 |
| Linter heuristics tuned by Shelley backtesting its own past conversations | ✔ anecdote, no numbers | exedev-compaction.md:37 |
| Cost post: 87% cache-read share, $12.93, half at 27,500 tokens; lede says 50,000; simulator default 20,000; 250 random conversations; median in 285 / out 100 | ✔ all quotes | exedev-expensively-quadratic.md:27,61,65,71,77 |
| Rates x / 1.25x / 5x / 0.1x, x=$5/MTok "for Opus 4.5" | ✔ | exedev-expensively-quadratic.md:77 |
| Shelley "refuses to return a large tool output", called a mistake | ✔ | exedev-expensively-quadratic.md:85 |
| Loop code differs between the two posts (`llm(msg)` vs `msgs += [msg]`) | ✔ | quadratic.md:36-47 vs topology.md:138-148 |
| Derived crossover N~51 calls, C~19.6k tokens | ✔ arithmetic | 1.25*(285+100)+5*100=981 x-tokens; 0.1*385*N^2/2=19.25N^2; N=51. Matches simulator default 20k |
| Pinecone: artifacts, tables, edges, code-as-query, "raw tool output stays in the code sandbox", iterate | ✔ | src/web/pinecone-nexus.md:23-25,29,33-35 |
| Injected "fetch llms.txt" note ignored | ✔ (page chrome) | pinecone-nexus.md:1-3 |
| HTML hides no prompt text (aria-labels/alts only name the figures) | ✔ I grepped exedev-compaction.html: only "Shelley's in-place compaction", "Every LLM call resends the whole context", graph alt text | |

## E05.2 Corrections and gaps

1. **Missed:** the post's last paragraph says the next topic is "switching to asynchronous tool and subagent calls" (exedev-compaction.md:49).
   Weak signal that Shelley's compaction is designed for a single-thread loop and that the authors expect topology to change it.
2. **Cost of the compaction rounds is missing from the explorer's arithmetic.** The nudge and the tool call live inside the
   conversation, so each round (index, propose, lint-retry) is an ordinary call that cache-reads the full ~200k (0.1x, about
   $0.10 each at Opus 4.5 rates) plus fresh index tokens and output at 5x. That is cheap against a cold summarizer call over 200k
   (1.25x write, about $1.25). **In-place compaction decides on a warm cache; its cost is the call *after* the rewrite**, which
   re-writes everything from the first edited message onward.
3. **Cache bust is worse than the explorer's 50k example implies.** Models choose old bulky spans, i.e. near the head. An edit at
   position p busts the cache for every token after p, so the next call costs ~1.25x the size of the new tail. The post's graph
   (cap ~200k, 4 compactions, $25) shows this is tolerable at roughly one compaction per ~50 calls but gives no numbers.
   The explorer's Section 8 "cache invalidation (not discussed)" is ✔ and correct. The nudge message itself also sits mid-log.
4. "Fixed trigger" weakness is slightly overstated: threshold is configurable (:33) and the amount cut is adaptive (linter).
5. "Introspective backtesting" is real but unevidenced; keep as an eval *method* (replaying local transcripts, HANDOFF Q8), not as evidence for linter design.

## E05.3 What Shelley-style in-place compaction means for our design

- It is the only source in this group where **the same model that holds the full context decides what is safe to drop**. That is the direct test
  of user remark 2 ("models are good enough at evaluating text value"). The post reports no retention eval, only "works quite well"
  (exedev-compaction.md:47). **Remark 2 stays untested by this source.**
- "Lossy view, lossless store" by construction (append-only SQLite, compaction as overlay). The weak link is the **recovery trigger**: the
  model must notice something was squished and query SQLite via a skill. If evidence of compaction is invisible (:35), recovery
  depends on the pointer text inside the squished segment. Our design must make pointers mandatory and visible (cf. the paper's
  stub format, E06 P2).

## E05.4 Verdicts

| Idea | Verdict | Reason (priority) |
|---|---|---|
| Overlay of compaction records on append-only log, applied at send time | **adopt** | (1) lossless store, (4) simple; allows re-render at other thresholds/providers |
| Trim tool outputs first ("the majority of the context", :27) | **adopt** | (2) biggest cut per token, (1) low risk when originals are recoverable |
| Model proposes spans from an ID-indexed view; deterministic linter; one retry | **adapt** | (1) model sees live context so value judgement is informed. Restrict *where* edits land: edits near the head bust the cache, so batch them and apply at one rewrite point, or confine to spans after the last cache breakpoint. (3) run on a snapshot in the background, apply at the next turn boundary |
| Linter gate | **adopt, extend** | (1) add content invariants the post's size-only linter lacks: all user messages kept verbatim or pointer'd; every file path / error string of a squished span kept or listed; pinned items untouched |
| Nudge as a persisted message | **adapt** | use an ephemeral system-reminder not stored in the log (as the paper injects its plan) |
| "Restart conversation is cheaper" (:89) | **skip as policy, keep as insight** | restart wins only when working set << context; it is the handoff variant of compaction |
| Pinecone curated artifacts | **skip** | offline batch, read-mostly corpora, no evals. Analogue for us = local search index over the lossless store (Decision 5) |
| Pinecone code-as-query / evidence-only admission | **adopt as principle** | same idea RLM implements for real (E08); (1)(2) |

---

# E06: "An Empirical Study of Harness Design for Coding Agents" (arXiv 2609.20804)

Overall: the best explorer report in the group. I re-parsed Tables 3 and 4 programmatically (SR, star flags and costs for all
176 cells) and every number the explorer recomputed matches. Line citations (`l.N`) land correctly. The explorer's own
threat list is good; I add the points that matter most for our design (the regime mismatch and the cache blindness).

## E06.1 Verification

| Claim | Verdict | Evidence (src/paper/2609.20804.md) |
|---|---|---|
| Thresholds B1=0.6, B2=0.85 of "usable window"; recent window budget 0.3, floor 2 turns; tool results truncated at 24k chars; 300 steps; 8 parallel read-only tools | ✔ | l.413-418 (Implementation Details) |
| Algorithm 1 verbatim; "bulky" and "usable window" undefined | ✔ | l.286-315; usable appears only at l.416 |
| T1-T3 act only at B2; only T4 elides at B1 | ✔ | "Because Tiers 1-3 each have only one action, they operate at the hard threshold B2, whereas Tier 4 elides at B1 and summarizes at B2" (l.366-368). **This is the confound the explorer flags (threat 1) and it is real.** |
| Gap managed minus T0 shrinks: SWE 35.7/15.9/5.5/2.7, TB 9.5/7.5/4.8/2.8 pp | ✔ (my parse: SWE 35.68/15.93/5.45/2.72; TB 9.50/7.51/4.84/2.81) | l.663-666; Tables 3-4 |
| T0 overflow 78.7% -> 8.7% SWE, 61.0% -> 12.1% TB; managed tiers zero | ✔ | l.666-671; Fig. 3 caption "Every managed tier overflows on exactly zero tasks" |
| Starred managed-vs-T0 cells SWE 41/64 (16,14,6,5), TB 14/64 (7,4,2,1) | ✔ my tally identical | Tables 3-4 stars |
| "T4 lowest cost in 7 of 8 panels"; lowest mean peak context at all budgets; fewer M3 calls than T3 | ✔ as claimed in text; panels/peak/M3 are figure-only (Fig. 4, 5) | l.671-690, Fig. 5 caption l.1175-1215 |
| Mean cost per tier (8 panels): 32k T4 0.84 vs T3 0.87 vs T1 1.23; 128k T4 1.37 vs T3 1.58 | ✔ (my parse: 0.84/0.87/1.23 and 1.37/1.58; T1 at 128k is 1.64) | Tables 3-4 |
| Recall: 36/64 T2/T4 settings never call; mean 0.540 -> 0.069 -> 0.011 -> 0.007 calls/task; 16 ablation settings zero | ✔ | l.919-925, Table 13 (l.4782+) |
| T2 vs T1: 15 wins/14 losses/3 ties, mean -0.36pp (SWE +0.40, TB -1.12) | ✔ my parse: SWE 11-5-0, TB 4-9-3 | l.915-918 |
| Recall use concentrated in 30B; heaviest 30B TB 32k T2 = 4.326 calls/task, 3.37% below T1 | ✔ Table 13: 30B TB 32k T2 4.326; 120B SWE 32k T4 0.318; 550B/Mistral <= 0.09 | l.925-930 |
| Summarization prompt (Fig. 18), stubs and wrapper (Fig. 19), recall_event description (Fig. 31), planning prompts (Figs. 15-17) quoted verbatim | ✔ spot-checked Fig. 18, 19, 16, 17 against l.2090-2170 | l.2121-2141, 2159-2169 |
| Wrapper says raw content "recallable via recall_event" for T3 though T3 has no recall | ✔ real inconsistency in the paper | Fig. 19 header "M3, i.e. T3 and T4" (l.2164) vs Table 1 "T2 and T4 only" (l.270-274) |
| Plan is re-supplied each turn "anew rather than appended to the persistent context history" | ✔ | Fig. 17 caption l.2118-2120; p.3 l.125-127 |
| Models are open (Nemotron-3 30B/120B/550B, Mistral-Medium-3.5-128B), temp 0, served by SGLang | ✔ | l.399-412 |
| "No prompt caching in the economics" | ✔ cost = tokens x OpenRouter list price | l.398-404; grep "cach" returns nothing |
| Planning: 30B SWE 25.2 vs 13.6 (+11.6*), 550B cost 2.33 vs 3.31 (-30%), Mistral 3.14 vs 4.65 (-32%) | ✔ | Table 3 final rows |
| Bash-only: 550B SWE 69.4* vs 65.8; Mistral SWE 45.4* vs 68.6 | ✔ | Table 3 |
| HANDOFF early finding "T4 = elide at 60% then summarize at 85% (cheapest, small margin, confounded)" | ✔ | see 6.2 below |
| HANDOFF early finding "recall tool almost never used (36/64)" | ✔ | l.919-921 |
| HANDOFF early finding "plan re-injected each turn, outside history" | ✔ | l.125-127 |
| HANDOFF early finding "prompt caching ignored" | ✔ | |

## E06.2 Every context-management number, with setup (all: SWE-Bench Verified n=500, Terminal-Bench 2.1 n=89; one run per cell; temp 0)

Setup common to all: model = Nemotron-3 30B/120B/550B or Mistral-Medium-3.5-128B; "window" = harness-enforced *nominal budget* of 32k-128k (peak context is normalised by it, l.677); thresholds 0.6/0.85/0.3; same model summarizes.

Mean success rate over the four models (my parse of Tables 3-4):

| Budget | SWE: T0 / T1 / T2 / T3 / T4 | TB: T0 / T1 / T2 / T3 / T4 | both, mean $/task: T0 / T1 / T2 / T3 / T4 |
|---|---|---|---|
| 32k | 9.9 / 44.9 / 45.7 / 46.2 / 45.7 | 18.8 / 29.4 / 25.8 / 29.5 / 28.7 | 0.30 / 1.23 / 1.26 / 0.87 / 0.84 |
| 64k | 34.2 / 50.4 / 50.0 / 51.0 / 49.2 | 23.0 / 30.6 / 28.9 / 32.0 / 30.6 | 0.78 / 1.32 / 1.27 / 1.15 / 1.07 |
| 96k | 45.2 / 50.0 / 50.6 / 51.0 / 50.9 | 24.7 / 29.5 / 28.7 / 30.1 / 30.1 | 1.13 / 1.46 / 1.54 / 1.42 / 1.25 |
| 128k | 48.1 / 50.8 / 51.4 / 50.0 / 50.9 | 26.7 / 28.4 / 30.1 / 28.7 / 30.9 | 1.38 / 1.64 / 1.65 / 1.58 / 1.37 |

Other numbers: T4 minus T3 mean SR = -0.40pp (SWE), 0.00pp (TB); T3 minus T1 = +0.56 / +0.59pp; T4 minus T1 = +0.16 / +0.58pp (my parse). Overflow rate T0: 78.7/8.7% SWE, 61.0/12.1% TB (32k/128k). Recall calls per task: Table 13 (above). Planning ablation (T4/128k only): 30B SWE 25.2 vs 13.6*, TB 13.48 vs 8.99; 550B SWE cost 2.33 vs 3.31; Mistral SWE cost 3.14 vs 4.65. Median trajectory lengths with management at 32k: 50-180 turns vs 20-30 turns for T0 on SWE (l.1660-1668). Judge: kappa 0.929 on 15,610 labels (l.2510-2523).

## E06.3 What the numbers actually say (corrections of emphasis; the explorer's data is right)

1. **The headline "management is valuable when the window binds" is nearly tautological.** T0 simply crashes at the window. The gap tracks T0's overflow rate (Fig. 3, l.666-671). The honest reading is: *any* management that prevents the crash recovers most of the loss; at >=96k all tiers are within ~1pp of each other (table above). The paper cannot rank elision vs summarization vs both on **accuracy**; it ranks them on **average-context cost** only.
2. **T3 (summarize-only, no elision, no recall) is as good as T4 on accuracy** at every budget (T3 minus T4: +0.40 SWE, 0.00 TB) and **T1 (elide-only, discarding the original!) is within ~1pp of T2/T4**. So the paper shows lossy-and-unrecoverable T1 does as well as lossless T2 on its benchmarks. That says the benchmarks do not test whether old information is needed, not that recoverability is useless. This is the single most important external-validity limit for our priority (1).
3. **Why the benchmarks cannot test "silent loss of critical old info".** SWE-Bench Verified medians at 128k are 39-42 turns (30B) and 70-74 turns (550B) (l.1669-1672), tasks are repo-local issue fixes: the model can re-read a file. TB tasks are shell workflows with short horizons. Nothing here requires remembering an early user constraint across 1000s of calls. The recall non-use finding is therefore **weak evidence** for "models don't use recall tools": the stub explicitly offers a cheaper alternative (re-read/re-run, l.2161-2163), which the explorer correctly notes (threat 8). I add: Table 13 shows recall use is concentrated in the 30B model (up to 4.3 calls/task on TB at 32k) and, much less, 120B on SWE at 32k (0.21-0.32 calls/task); 550B and Mistral stay at or below 0.09 everywhere. The heavy user is also the weakest model, so recall usage may be as much a symptom of confusion as of need.
4. **Cost ranking is a pure token-count effect.** T4's cost lead (1.37 vs T3 1.58 at 128k, 13%) is lower average context under list prices. At 128k T4 is as cheap as T0 (1.37 vs 1.38) even though T0 loses 8.7-12% of tasks to overflow. With a prefix cache, elision at 60% rewrites old interior content (cache busts from the first elided block) and the head-anchored summary (inserted "immediately after the preamble", l.2171-2173) rewrites the prefix on every refresh. **The cost comparison would plausibly flip or collapse under cached pricing**; this is untested (explorer threat 4: ✔). Also the cost mean is dominated by the two expensive models (550B, Mistral), so the "7 of 8 panels" count is the fairer statistic.
5. **Regime mismatch.** Budgets 32k-128k, open mid-size models, temperature 0. Our target is frontier models with 200k-1M windows and a working-set budget "well under the window" (Round 2 Q6). Their 32k-64k rows are an *artificial small-window stress test*; that is a useful **eval trick** (shrink the budget to force compaction cheaply, as in their sweep), but the effect sizes cannot be transferred.
6. **The plan result is a scaffold effect, not a compaction effect.** Planning was ablated only at T4/128k (l.1865-1867), where compaction is least active (managed-vs-T0 gap only 2.7-2.8pp, peak context well below the budget; elision counts are figure-only, Fig. 5b). The paper therefore **does not show** that a plan outside history helps *survive compaction*. "Plan re-injected outside history" is a sound design choice (cheap, never compacted) but its benefit for compaction is untested. Also the plan lives "in memory only, not written to disk" (Fig. 30 l.2415) - a crash loses it; our version must persist it in the store.
7. **Single run, n=89 TB**, McNemar per cell with BH; the paper itself says many TB contrasts are not significant (l.1867-1870). Explorer's variance estimate (+-6-12pp 95% on TB) is plausible and unverifiable.
8. **Summary is head-anchored and the summarizer is the model under test**; summary fidelity never measured (no needle/QA probe). The paper offers zero evidence on remark 2 (value judgement quality) or silent loss.
9. Minor: text uses "%" for percentage points (explorer ✔). The explorer's "p.12 l.1491 truncated sentence" I did not check; irrelevant to compaction.

## E06.4 Gaps the explorer missed

- **Reasoning content:** the explorer lists "whether reasoning text stays in H" as unspecified. ✔ (Algorithm 1 line 1 says "think, action, and observation" are appended, l.287; no policy on dropping thinking.) For frontier models with signed/encrypted reasoning, cache and validity rules matter and this paper is silent.
- **Fixed headings give a stable schema** (Goal/Files touched/Done/Pending/Errors & fixes/Current state/Next step). Note the schema has **no "user instructions/constraints" or "decisions" heading**; "Goal" is the only slot for user intent, and the prompt says nothing about preserving user corrections. Compare Pi (Constraints, Key Decisions, Critical Context). For priority (1) this is a hole.
- **Summarizer input = "oldest events in M" + previous summary**: iterative re-summarization (summary of summary). Drift risk after k refreshes is unmeasured here.
- Related work list (l.1896-1975) names LCM (lossless context management, arXiv:2605.04050), ACON, ReSum, MemGPT, Sculptor, "LLM agents are latent context managers". Not in `src/`; only LCM is plausibly on-point for "lossy view, lossless store" (follow-up).

## E06.5 Verdicts

| Idea | Verdict | Reason (priority) |
|---|---|---|
| Cheap deterministic stage (elide bulky tool output) before any LLM summarization | **adopt** (reshaped) | (2)(3): no LLM call, no stall. But do the elision **at ingestion or in batches**, not as a rolling interior rewrite: bounded results at source (24k chars cap, per-tool limits) never enter the prefix; batch stale-output elision into the same rewrite as a summary refresh so the cache is busted once |
| Two thresholds 0.6/0.85 as fractions of a working-set budget | **adapt** | ratios are fine; our base must be the *working-set budget*, not the window (Q6). Tune by sweeping budgets as the paper does |
| Recent window = 0.3 of budget, >=2 turns, preamble verbatim | **adopt** | (1) simple; Pi/others use ~20k tokens, same idea |
| `recall_event(id)` as the *only* recovery path | **skip as sole path** | data says pull-recall is rarely invoked (weakly); keep stub-with-size + id (cheap) but add **harness-pushed retrieval** (injection by relevance) and the "re-run" hint. Untested in this paper |
| Stubs report N_LINES/N_CHARS and name the cheap alternative | **adopt** | (1) tells the model what it lost; (4) works with any model |
| Plan outside history, re-injected each turn | **adopt**, persist to store | (1) task survives any compaction; placed in the volatile tail it does not bust the prefix cache (2). Extend beyond todo list: pinned user constraints block |
| Read-before-write state kept in harness, independent of history | **adopt** | (1)(4): eliding a read must not revoke edit safety |
| Summary prompt (Fig. 18) | **adapt** | keep the incremental UPDATE rule and "keep exact paths/errors"; add user-constraints/decisions/open-questions headings; delete the false "raw events remain retrievable" line unless the stub/recall path exists for that span |
| Budget-sweep evaluation (32k-128k) | **adopt** as eval design | (1)(2): cheap way to force compaction in tests; run also on tasks that truly need old info (not in these benchmarks) |
| Stuck detection (5/8 identical calls) | **adopt** (not compaction) | prevents repeated bulky observations |
| Summary inserted right after the preamble (head-anchored) | **skip** | busts the cache for the whole history on every refresh; compare deepseek-harness (HANDOFF) which has the same flaw |

**Works against each other:** (a) rolling interior elision at 0.6 + head-anchored summary at 0.85 vs. prefix caching; (b) a recall tool the model rarely calls vs. any design that relies on it for priority (1): the safety net must be harness-pushed or pointer-in-summary; (c) fractions of the *window* vs. a working-set budget (Q6) on 1M models: 0.6 of 1M is far above the intended budget.

---

# E07: headlong (laude-institute/headlong)

Overall: a careful, mostly correct report (very long; the main mechanisms are right). I re-read `bin/context` fully, `bin/recap` 36-100 and 505-830,
the `bin/shellm` context/loop/merge code, the README and the TB2 reports. Two corrections (the "life summary is unbounded" severity, and the
subagent-result duplication), and a few additions. All line cites below are inside `src/repos/headlong/`.

## E07.1 Verification

| Claim | Verdict | Evidence |
|---|---|---|
| Plain `shellm` runs (traj scope, the default) show only **head 1 row + last 50 rows**, older rows become `[N steps elided]`; the window start moves every call (`CTX_TAIL_BLOCK` default 1) | ✔ | bin/context:17-19, 361-367; bin/shellm:110-115 (comment: "traj (default): the trajectory's head and tail"). One iteration = ≥2 rows (reasoning + shell-output), so the default memory is ~25 iterations. **No summary of any kind in this mode** |
| Run scope (monolith): last 400 rows, start snapped to a 50-row grid, prompt pinned whole, other runs invisible | ✔ | bin/shellm:123-124, 2927-2936; bin/context:286-302 (`window_start`) |
| Cache effect: prefix changes once per block (50 rows = 25 iterations); the per-row byte band is on the same grid so a row shrinks once, at the same moment the window moves | ✔ | bin/context:286-312 comments; bin/shellm:117-132 comments |
| Per-field cut keeps first half + last half, stub `[... truncated: N bytes total. read with: traj show <sid> --full]`; 2048 B older rows, 8192 B newest block; `prompt` type never cut | ✔ | bin/context:248-257, 306-310; bin/shellm:131-132 |
| stdout/stderr spill to `blobs/`, 4,096-byte inline prefix | ✔ (spill reload at bin/context:319-325 confirmed by the render code above) | |
| `merge` rows (child final) render as `[Merged from X: <content>]` **without any truncation** | ✔ | bin/context render_step merge branch (no `truncate_field`); bin/shellm:3399-3412 |
| Child sees only its own trajectory (prompt + `-f` files), "no memory of your conversation" | ✔ | bin/shellm:2192, 2927-2938. README line 129 ("Subagents see their ancestors' trajectories") is contradicted ✔ |
| README "Tiered context compaction ... entire trajectory stays in context" is false for `context`/plain shellm; true only for `recap --context` in the monolith | ✔ | README:122-128 vs bin/context (no summary code) |
| Rollup prompt verbatim (ROLLUP_PROMPT_VERSION 5) | ✔ | bin/recap:519-523, 49 |
| Pyramid: F=10 (`ROLLUP_FANOUT`), tier k covers 10^k filtered steps, blocks sealed immutable, forward-only from an enable marker, `--backfill` manual, 20 seals/call cap | ✔ | bin/recap:50-58 (F, MAX_SEALS), 646-660, 667-691 |
| Refusal seals a placeholder; other failures stop the build | ✔ | bin/recap:573-582 |
| `auto` budget = min(0.6 x window, 4000 tokens) and it sizes only the raw tail R and citation bytes, **not** the base staircase | ✔ | bin/recap:544-566, 693-739; comment at :804-806 admits "The base staircase itself retains its pre-existing approximate budget policy" |
| Anthropic payload has no `cache_control`; cache savings rely on provider auto-caching | ✔ (grep over bin/ returns none; bin/llm only *reads* `cache_read_input_tokens`, :1123) | |
| TB2 v2: claude-opus-4-7, effort=max, 1000 iterations, 36/89 = 40.4%; "[cmd] waste" 62.7% -> 0%; failure_analysis.md says 100 tasks / 47 pass | ✔ both quoted correctly; the inconsistency is real | terminal_bench2_eval/headlong_tbench2_report_v2.md:1-21, 84-94; failure_analysis.md:3-6 |
| Context-management quality is never evaluated (no retention test, no ablation) | ✔ | none in repo; the `[cmd]` fix is a response-parsing bug, not a context-policy result |

## E07.2 Corrections / additions

1. **~ "Life summary is not budget-bounded" is true but overstated.** The base staircase is a base-F positional decomposition: at most F-1 = 9 blocks per tier,
   tiers = ceil(log10 N) (bin/recap:693-739). With 2-3 sentence blocks, a 10^5-step life is on the order of 45 blocks (~3-5k tokens). Growth is
   logarithmic. The 39,357-char figure in design/monolith_run_health.md:30-44 was measured **before** the monolith switched to raw tail 0, so most of it was the
   raw tail (R sized from 0.6 x 500k). So E07 weakness 1 should read: "not capped, but log-growth; the 4,000-token cap is mostly moot". Real problem is the opposite one: **each leaf block is 10 steps squeezed into 2-3 sentences built from rows already cut to 500 chars** (bin/recap:189-230), i.e. extremely lossy; recovery relies on <=4 `step_ids` per block.
2. **Subagent result is probably delivered twice, one copy uncapped.** The child appends a `merge` row to the *parent's* trajectory (bin/shellm:3401-3412) which the parent renders in full on its next call, while the parent's own bash step also receives the child's stdout as `shell-output` (capped 8K/2K). The system prompt tells the model to redirect child stdout to a file (bin/shellm:2170-2192 "Always redirect ... to a file") to keep it out of context, but the `merge` row bypasses that. Inference from code, not run. Net: **headlong's sub-run isolation leaks the child's whole final answer into the parent.** Cap = none.
3. **Missed:** the monolith "episode" mechanic. Each wake is a fresh `shellm --context-scope run` run whose context is (wake prompt = life staircase + recent stream + memories + goals); within a run the raw rows are windowed; when a run ends, the next wake sees only the agent-written `FINAL` line (+ a `details` command) *in place of the run's observations* (thinkers/_lib/common.sh:572-593; thinkers/monolith/prompt.md:65 as the explorer cites). That is a **Slate-like episode/handoff** implemented as render policy over a lossless log. The explorer lists it (row 17) but does not frame it.
4. **Missed:** no overflow handling and `context --max-bytes` unused (✔ explorer). With 400 rows x up to 8 KB the worst-case input is ~200K+ tokens by the authors' own estimate (design/output_budget_and_tool_cull.md:136-139). So the "window" is a row count, not a token budget.
5. **Weak signal worth keeping:** the authors report the model re-reading its own cut stubs/prompt in loops (failure_analysis.md:580-584, :749-751 as cited by the explorer) - the recovery-command design has a failure mode (agent spends iterations on `traj show`). Cannot verify the exact lines here, but it is consistent with the system prompt text (bin/shellm:2242-2251).
6. **Cost claim "$66/day"** is the repo's own estimate from one ledger (design/wake_prompt_delivery.md:46-49) - unverifiable; irrelevant to compaction.

## E07.3 What headlong's projection model changes about "compaction"

- There is **no compaction event**. Compaction is a pure function `render(log, flags)` evaluated every model call; the log is append-only (`bin/traj` has no prune). So (a) lossless store is free, (b) policy is changeable without migration, (c) what the model sees is reproducible (render + log), (d) the only thing to engineer is **cache stability of the render**, which headlong does by snapping window starts and byte-limit bands to a row grid so everything rewrites at once, every 25 iterations.
- It splits context into **three tiers of fidelity with different owners**: working window (verbatim, grid-snapped), per-field head/tail cuts (deterministic, with an exact retrieval command), and episodic/life summaries (LLM, immutable, citation-linked). Nothing in the working window is LLM-compacted.
- What it does *not* solve: when the window is a plain tail (default mode), **everything older than ~25 iterations is invisible and the model is only told "[N steps elided]"**. That is exactly "silent loss of old critical info" (priority 1) unless a summary/pinned block exists. The monolith fixes this with the staircase; the default mode does not.

## E07.4 Verdicts

| Idea | Verdict | Reason (priority) |
|---|---|---|
| Projection (render function) over an append-only log; no in-place mutation | **adopt** | (1) lossless store, (4) simplest correct model; makes provider switching and policy changes cheap |
| Grid-snapped window + per-row byte band that move together (one cache reset per block) | **adopt** (parameterise) | (2): turns a continuous cache bust into a periodic one; choose block size from cost: bust cost 1.25x tail every B iterations vs token saving. Same idea as Slate's every-23rd-entry flag (E15) |
| Head+tail field cut with exact retrieval command in the stub, budget stated in the system prompt | **adopt** | (1)(2)(4) deterministic, no LLM, robust across models; stats show a flat 2K cut caused 45% re-reads, so band newest output at a larger limit |
| Pin the task/prompt whole, never cut | **adopt** | (1) |
| Bookkeeping fields (token counts, ids) hidden from the rendered transcript | **adopt** | (4) real incident: model learned to emit them |
| Log-scale pyramid of LLM summaries, immutable, keyed by range, provenance stamped | **adapt** | (1) as a *map/index* of the lossless store, not a replacement for working context; make leaf summaries extractive-rich (paths, errors, decisions, user constraints) and cite more than 4 ids; never feed it rows already cut to 500 chars. Positional base-10 cover is cache-friendly (appends at the end of the old region) |
| Supersession by citing the older block's `[ids]` | **adapt** | (1) cheap correction trail, but unvalidated ids (explorer weakness 5 ✔: `step_ids` written as returned) |
| Refusal sealing / forward-only enable marker | **adopt** | (3)(4): avoid stalls and giant first builds |
| Agent-written FINAL handoff line + `details` pointer replacing a finished run's observations | **adapt** | (1)(2) episode collapse; needs a harness check that FINAL names open items, plus a bounded size |
| Child final returned as one `merge` row with pointer | **adapt** | cap size (headlong does not), return pointer + digest rather than full text |
| Plain tail-only default (25 iterations, no summary) | **skip** | violates (1) |
| `recap` window summaries / theme reduce (episodes) | **skip** | reporting aid, not working context |

---

# E08: prime-agent (PrimeIntellect-ai/prime-agent), RLM core and compaction

Overall: accurate and well cited. I re-verified the load-bearing claims in the Rust/Python source (paths relative to `src/repos/prime-agent/`).
One claim is wrong in a small way (refinement ordering), two are plausible-but-untested (resume after requested compaction; cache cost of the aux-model routing).
The report is right that nothing here is evaluated.

## E08.1 Verification

| Claim | Verdict | Evidence |
|---|---|---|
| No prompt-as-variable: bootstrap binds only `rlm`, `bash`, `mcp`; README's "prompt-as-a-variable" is a practice the model is told to follow | ✔ | crates/pa-core/src/kernel/bootstrap/runtime_code.rs:36-40; README.md:38; layers/usage.md ("always assign read/search results to named variables") |
| No one-shot sub-LLM call: the host request surface has no `llm_query`; every sub-call is `rlm.spawn` = full child session | ✔ my own grep of `host_request("...")` in prime-agent-runtime/src/rlm/*.py: factory.progress, mcp.config, mcp.refresh, rlm.collect, rlm.create_session, rlm.delete_subagent, rlm.find_models, rlm.list_subagents, rlm.progress.note, rlm.rename, rlm.run (+ compact/refine/goal/agent_message in other modules); no raw completion | |
| `rlm.spawn` returns a handle immediately; "results never arrive as `rlm.spawn()` return values, they arrive only via agent_message" | ✔ stronger than the explorer states | crates/pa-core/src/prompts/layers/core.md:~33 (Subagents section) |
| `rlm.collect` returns `answer_text` (full final answer, capped 65,536 chars with "...") plus `answer_preview` (roster, 160 chars) | ✔ | prime-agent-runtime/src/rlm/__init__.py:87-101; crates/pa-daemon/src/rlm_child_model.rs:22 (`ANSWER_TEXT_MAX_CHARS`), 207-214 (`cap_text`); rlm_children/lifecycle.rs:480-504. Note: the **prompt text tells the model collect gives an "answer preview"** (core.md), the code also carries the full 65K lane |
| Default max depth 2; refused at `depth >= max`; no per-parent child cap | ✔ for depth. For child count: ✔ no cap on `rlm.spawn` (grep for max_children/limit finds none); but the *factory* machine has `max_parallel` 1-64 (crates/pa-cli/src/factory_command.rs:458) and kernel boots are throttled by `PRIME_AGENT_MAX_CONCURRENT_KERNEL_BOOTS` (crates/pa-core/src/kernel/provisioner.rs:34) - explorer missed both throttles, neither is a fan-out cap | crates/pa-core/src/session_engine/rlm_host.rs:264-272; crates/pa-daemon/src/rlm_children/host.rs:85-90 |
| Trigger: 95% of window, reserve 16,384, keep-recent 20,000; effective threshold = min(max(95% W, keep+2*reserve+1), W - max_output - max(reserve, 4096)) | ✔ | crates/pa-core/src/session_engine/compaction.rs:12-18, 152-200. **On a 1M window this means ~1M-token contexts before compaction** (explorer's test value 996k). That is the opposite of our "working-set budget well under the window" decision (Round 2 Q6) |
| Summarizer input excludes tool results (and digest/python-state rows); bash rows reduced to the command | ✔ **the single most important finding in E08** | compact_session.rs:65-75 (`message_from_entry`: `ToolResult(_) => None`); test `message_extraction_skips_compaction_and_tool_results` in compact_session/tests/cut_math.rs:16-57. The serializer *has* a tool-result branch with a 2,000-char cut (compaction_utils.rs:257-281) but it is only reachable by branch-summary/refinement, not compaction. So in a `python_repl`-only agent, summaries see the model's code and prose but never its output |
| Summaries run on an auxiliary model when its window fits, because on the session model they "can never hit the cached prefix" | ✔ | compact_session.rs:320-362 (comment at :322-323) |
| Summary prompts (initial, update, split-turn prefix, kernel note, retry line, truncation marker) verbatim | ✔ I diffed the const strings | crates/pa-core/src/session_engine/compaction.rs:455-472 |
| Update prompt allows "If something is no longer relevant, you may remove it" | ✔ | compaction.rs:463 (UPDATE_SUMMARIZATION_PROMPT) |
| Overflow detection (provider text, silent over-window usage, length-stop) -> compact once -> re-issue once; second overflow reported | ✔ | crates/pa-ai/src/utils_inner/overflow.rs:57-110; pa-daemon/src/overflow_compaction.rs:19-27,66-90 |
| Compaction can run mid-tool-loop (daemon only; print engine passes `None`) | ✔ | pa-daemon/src/agent_engine/turn/model.rs:385-447; pa-cli/src/print_runtime.rs:855 |
| Cut never at a tool result; split turns summarized by a second, concurrent call and joined under "Turn Context (split turn)" | ✔ | compaction.rs:318-453; compact_session.rs:372-441; compaction_exec.rs:99-101 |
| Kernel namespace survives compaction; `[python-state]` row lists names (<=200 names / 4 KB); variables >16 MiB pruned at compaction | ✔ | ipython_state.rs:76,119-124,171 (as cited) |
| `compact.run` / `refine.run` notes say "you resume automatically", but the plain daemon turn loop emits Done after a requested compaction | ~ code reading is plausible (run_loop.rs:148-158: `StoppedForCompaction` -> `Done(Ok)`), but there are other re-admission paths (`held_autonomous_continuation`, goal boundary, "the worker services it off the settle", run_loop.rs:150-153) that I could not trace. Treat as **?** until a test confirms | |
| Idea 10: "compaction arms an automatic refinement review so lessons are written *before* the transcript is summarized away" | ✘ ordering wrong | the review is armed *after* the compaction commits and serviced off the next settle: boundary.rs:134-139 ("the worker services the armed review off the settle (never before the `Done`)"). The lossless JSONL is why this still works. It is not a "write before loss" mechanism |
| No evals, RL, training, benchmark data in repo | ✔ | grep found none; pa-perf is UI/latency only (crates/pa-perf/README.md:14-16, as cited) |
| Cache layout: static system layers then dynamic tail; Anthropic `cache_control` on last user message; OpenAI `prompt_cache_key` = session id | ✔ | prompts/system_prompt.rs:103-160; pa-ai/src/providers/anthropic/convert.rs:244-256; openai_completions/params.rs:32-41 |

## E08.2 What the explorer under-weighted

1. **The summarizer-blindness bug is a direct instance of "silent loss of critical old info".** In an agent whose only tool returns are Python outputs, the *evidence* (test logs, grep results, file contents) never reaches the summarizer; the facts survive only if the assistant restated them or saved them in a variable. The design relies on the RLM convention (assign results to variables, print slices) to make this tolerable. That convention is a prompt rule with no enforcement (usage.md), so for models that don't follow it the loss is silent. For us: a summarizer (if we keep one) must see tool-result heads/tails or a harness-maintained digest of them.
2. **The real RLM contribution here is not sub-calls, it is state location.** Working data lives in kernel variables (<=16 MiB each, dill-snapshotted, 256 MiB total; kernel/state_snapshot.rs:8-10). Compaction of the *transcript* therefore does not destroy the *working set*; after compaction a harness notice lists surviving names (ipython_state.rs:171) and the summarizer is told to record useful names (compaction.rs:457). This turns "recovery" from "re-read dropped text" into "index into live objects". Cost: a Python REPL, pickling limits, 16 MiB eviction (explorer weakness 13 ✔), no durability across kernel restart for factory runs (factory.py:20-24).
3. **Sub-agent isolation is the only context-saving mechanism that scales with parallelism:** a child's whole context stays in the child; the parent holds a handle, 160-char preview, a <=512-char progress note, <=16,384-char a2a messages, and (only if its code prints it) the <=65,536-char final answer. Every cross-context payload has a cap (explorer idea 1 ✔). There is no cap on *how many* children (✔), so total cost is unbounded by design; no budget accounting across the tree was found.
4. **Cost of summaries on a 1M window.** History call re-reads everything since the last boundary (up to ~1M tokens). On the aux model it is cold input at list price (no cache): at $5/MTok-class that is several dollars per compaction; on the session model with a warm prefix it would be 0.1x. The authors chose cold-aux (comment :322-323), the opposite trade to pi-cached-compaction / deepseek-harness (HANDOFF early findings). Which is cheaper depends on the aux model's price ratio; no data here. (Inference, not measured.)
5. **Depth-2 limit is an RLM-paper-style guard, not a context policy.** It bounds recursion, not total tokens.

## E08.3 What RLM-style sub-calls change about "compaction"

- A *context-isolating sub-call* is a compaction primitive of a different kind: it prevents tokens from ever entering the parent (read-heavy exploration runs in a child; only the answer returns). It is "compaction at write time". It composes with, but does not replace, summarization of the parent's own growth.
- With state in variables, the parent's transcript can be small without being lossy *if* the model uses the variables. The failure mode shifts from "dropped text" to "model forgot a variable exists" - mitigated here by the post-compaction name list. It needs a model that is good at programmatic access (priority 4 robustness: weaker models fail; the paper in E06 shows bash-weak models do badly with bash-only, 30B: SWE 10.2 vs 25.2).
- prime-agent's "RLM" therefore changes what must survive compaction from *text* to *(summary + names + child handles + goal/heartbeat IDs)*. Its summary template reflects this (the "Outstanding Work" section with recovery calls, compaction.rs:455).

## E08.4 Verdicts

| Idea | Verdict | Reason (priority) |
|---|---|---|
| Threshold math: reserve output, floor at retention, cap by window - output - headroom | **adopt** (formula), **adapt** (base = working-set budget, not 95% of window) | (4) prevents re-summarizing the same retained tail every turn |
| Cut rules: never split a tool call/result pair; split-turn prefix handled separately; mid-tool-loop yield; overflow compact-and-retry once | **adopt** | (4) robustness, (3) avoids dead turns |
| Recent-state anchor into summarizer input | **adopt** | (1) cheap fix for summary lag; one block of text |
| Summary template with "Outstanding Work" listing in-flight handles + recovery calls; "re-read live state, don't trust the summary" | **adopt** | (1) |
| Summarizer sees no tool results | **skip** (anti-pattern) | (1) silent loss; feed it head/tail-clipped results or a harness digest |
| Summaries on a cold auxiliary model by default | **skip as default** | (2) a warm-cache in-place summarizer or a cheap side model with a short, clipped input is the choice to price per provider; prime's choice is cold |
| Update prompt may "remove what is no longer relevant" | **adapt** | (1) allow removal only into a "retired" list with pointers (remark 2: value judgement is exactly where silent loss happens) |
| Variables/handles as external working memory + post-compaction name list | **adapt** | (1) in a native loop: tool results stored in the lossless store under handles the model can query by code/grep; harness lists live handles after a rewrite |
| Spawned child with caps on every returned payload, two result lanes (short preview, full text pulled by code) | **adopt** (caps + lanes), **adapt** (sessions: use lightweight child loops, not worker processes) | (1)(2) |
| Harness digest (pinned memories re-injected after compaction, fingerprinted) | **adapt** | (1) pinned-items block that survives any rewrite; skip the self-refinement machinery (no eval, drift risk) |
| Factory state machines, heartbeat, goal drivers | **skip** | not compaction; (4) complexity |
| Compaction triggers refinement/memory write | **skip** | wrong ordering, unevaluated |

**Works against each other:** (a) prime's cold aux summarizer vs. the "summarize in place on the warm cache" trick; (b) RLM-style "assign results to variables" vs. a summarizer that never sees tool results - together they only work if the model reliably uses variables; (c) 95%-of-window trigger vs. a working-set budget; (d) persistent child sessions (roster, restartable) vs. a "no stall, simple" loop - persistent children add lifecycle state that must itself be summarized (prime's "Outstanding Work" section exists for exactly that).

---

# E15: Random Labs Slate (slatecli 0.0.32 bundle; blog digest; slate 1.0.45 wrapper)

Overall: the bundle analysis is right on every item I re-derived directly from `dist/index.js` (I searched the raw bundle at the explorer's offsets and
read the surrounding obfuscated source; offsets are within ~25 bytes of the cited ones). The blog digest is a paraphrase, not primary evidence, and contains no numbers.
`1.0.45` has no context code (bin/slate, postinstall.mjs, LICENSE, package.json only).

## E15.1 Verification (bundle = src/npm/randomlabs-slatecli-0.0.32/package/dist/index.js, one 11.8 MB line; offsets are byte offsets)

| Claim | Verdict | Evidence (I read the raw bytes) |
|---|---|---|
| Window = 70 history entries (`_0x198621=0x46`), divisor 3 (`_0x38f159=0x3`), in `class extends BaseAgent` | ✔ | @b1835924 (`_0x198621=0x46,_0x38f159=0x3,_0xc6b214=class extends _0x51c3bc['BaseAgent']`); class itself @b1835963 |
| Every 23rd entry flagged `cache`: `Math.floor(70/3)=23`, `history.length>0 && length%23===0 => entry.cache=true` evaluated on the pre-push length | ✔ | @b1838297 (`_0x44e303=Math['floor'](_0x198621/_0x38f159) ... _0x5f1a68%_0x44e303===0x0&&(_0x3bfafe['cache']=!0x0)`). Flagged indices 23, 46, 69, 92, ... |
| `getActiveContext(70, false, 3, ctx)`; shift happens only when `len >= floor(70*(1+3/70)) = 73`; start = (first `cache===true` index in [len-70, len), index>0) + 1, else max(len-70, 0); then slice and trim to last 70 | ✔ | @b1817661 (`_0x4bc8c0=Math.floor(_0x15a1f3*(1+_0x122eae/_0x15a1f3))`), @b1818297 (`history[i].cache===true -> _0x4f659c=i+1`). Worked check: len=73 -> start 24 (49 entries); len=92 -> 24 (68); len=93 -> 24 (69); len=94 -> first flag in [24,94) is 46 -> start 47 (47 entries). So raw window 47-69 ✔ |
| So the window "steps in jumps": start is constant between flagged indices | ✔ and sharper: **everything that changes the prefix is a pure function of `start`** (the dialogue carry-forward and the summary batch are computed from `[lastCompressionIndex, start)`), so summary rewrites also land on jump boundaries. The design batches all cache busts into one event per ~23 entries (same idea as headlong's 50-row grid, E07) | @b1818700-1819400 |
| Dialogue carry-forward: entries before the window that are `user` or `assistant` with a `message` tool output; if >= 15+5 = 20 pending, first 5 summarized, last 15 kept raw | ✔ constants `_0x3bebd6=0xf` (15), `_0x4d0204=0x5` (5) | @b1817017 (constants), @b1818756-1819164 |
| Summarization = server call `POST agent-worker-<ver>.randomlabs.workers.dev?model=<summary model>` with `{messages:[{id,timestamp,role,content}], clientConfig, modelConfig}`; **no instructions in the client**; result appended with "\n\n" to `compressedSummary`; `lastCompressionIndex` advanced | ✔ | @b1821159 (`async compress`), body read in full above |
| Failure is silent: whole body in `try{...}catch{}`; index not advanced so the same 5 retry next step; awaited inline in `getActiveContext`; no timeout option on the POST | ✔ | same function: `...catch{}}` immediately after `recompressSummaryIfNeeded` call |
| Recompression: if `countLines(compressedSummary) > 100 (_0x225f22=0x64)` the whole summary is re-sent as one `assistant` message and replaced by the response; no re-check | ✔ | @b1822616; constant at @b1817017 |
| Token budget 100,000 (0x186a0) estimated as `ceil(content.length/4)`; passed to `promptBottleneck` | ✔ | @b1842441 (call), @b1824281 (estimator) |
| Packer ladder: minify search results (oldest first) -> [dead] minify other minifiables -> drop search tool results -> drop other tool results -> assistant-drop (gated, off) -> user-drop (gated, off) -> **ungated fallthrough: drop every non-user entry oldest first, then any entry oldest first** | ✔ I read `packFlatHistory` in full | @b1828234 (`function _0x1fcce2`). The summary is `messages[0]` so it is the first non-user entry dropped at fallthrough |
| Packer is view-only (per-call copies of entries); `state.history` never truncated | ✔ | @b1832693 (`function _0x1dd69d` maps each message to a fresh item via `_0x31fb0b`) |
| Live trackers (syntax errors, terminal, edits, related files, machine info) rebuilt each step and get only the leftover budget `max(0, budget - historyUsed)` | ✔ | @b1832693 (`_0x3d5d5a=Math.max(0, _0x5be45f - ...)`) |
| No threads/episodes/subagents in 0.0.32; `getEpisodes` returns the whole history as one array and only feeds an unused `getCurrentEpisode` | ✔ | @b1819436 region: `getEpisodes(){... for (history) push; return [ [all] ]}`; `getCurrentEpisode` returns the last element |
| Summary prompt is not in the client | ✔ (string table scan by the explorer; I found no instruction text near the request code either) | |
| HANDOFF early finding: "70-entry window with every 23rd entry flagged cache" | ✔ | above |
| HANDOFF early finding: "when 20 are pending, the oldest 5 are summarized" | ✔ | above |
| HANDOFF early finding: "100k budget (chars/4)... summary first" | ✔ | above |
| HANDOFF early finding: "No threads/episodes in this version" | ✔ | above |
| Blog digest claims (episodes, thread weaving, "compaction is largely unsolved", sessions "up to 2 days") | ? unverifiable: `src/web/randomlabs-slate.md:1-6` states it is an Opus paraphrase of a JS-rendered page; contains no numbers ("Formal benchmarking left as future work", line 90) |

## E15.2 Corrections / additions

1. **Cache effect, stated precisely.** The explorer says the prefix is "byte-stable for about 23 steps between anchors" ✔. Add: at a jump the *dialogue block* in front of the window also gains the entries that fell out, so the first divergence is at the dialogue/window boundary and **nearly the whole message prefix is a cache miss at each jump** (only the system prompt + summary, if unchanged, survive). Slate's trick amortises busts; it does not avoid them. Cost per jump ~ 1.25x (47-69 entries + dialogue) tokens every ~23 steps vs a continuous slide that would pay 1.25x of the full window on **every** step. What the `cache: true` flag actually does server-side is unknown (the server composes the request). Hypothesis (unverifiable here): explicit breakpoints at stable positions so that a follow-up request finds a prior write (provider auto-lookback is ~20 blocks), which would explain a spacing of ~N/3.
2. **"State from trackers, not transcript" is the most valuable idea in the bundle and the explorer ranks it right.** Because tool traces before the window are silently dropped, correctness relies on re-rendering *current* facts (edit state, syntax errors, terminal, related files) each step. These live components are only budgeted leftover (weakness 1 ✔: they vanish exactly under pressure, since the packer leaves them `max(0, 100k - history)`). A design that renders an **environment-derived state block** (git status/diff stat, last test result, open/edited files, running processes) in the volatile tail, with a *reserved* (not leftover) budget, is what Slate meant but did not implement robustly.
3. **Intent-only summary scope.** The summarizer sees only user text and assistant `message`-tool text (a chat log). With the `message` tool as the unit for "speaking to the user" this is a clean, cheap, bounded rule - but it also means *nothing the agent learned from tools* is ever summarized (✔ explorer weakness 2). It works for them only because the trackers re-derive state; research-style findings that live only in tool output are lost.
4. **Missed:** the first user message (the task) is not pinned and, once 20 dialogue entries are pending, is summarized like any other (✔ explorer weakness 4; I confirm no pin logic in `getActiveContext`).
5. **Missed:** `recompressSummaryIfNeeded` sends the whole summary as role `assistant` with id `recompression-<ts>` to the same summary model; with no instruction text on the client, the server must infer "shorten this" from the id/role, or has a separate prompt keyed by the model param. ? unverifiable.
6. **Blog vs bundle.** The blog says the CLI ran "up to 2 days" (digest line 24-26) - nothing in the bundle supports or contradicts duration; the 70-entry window plus a summary capped at ~100 lines makes unbounded sessions *mechanically possible* but loses tool-derived knowledge by design. The user's remark 1 (OptMem similar to something tested for Slate "last year") is compatible with this bundle's 3-level structure (rolling summary / 15-19 raw dialogue / 47-69 raw window = a coarse **temporal cover**), but nothing in `src/` can confirm it was what they tested.

## E15.3 What threads and episodes change about "compaction" (blog claims only; treat as hypotheses)

- An **episode** moves compaction from "summarize a transcript when it is too big" to "the worker that did the work writes the result when the unit of work ends". Properties claimed (digest lines 72-78): produced at an action-completion boundary by the thread that holds the full context; shared directly with the orchestrator; composable (another thread can start from a prior episode); the thread itself persists as a reusable store. In our vocabulary: the thread's full context is the **lossless store**, the episode is the **lossy view** that enters the orchestrator, and the boundary is a **natural, stall-free trigger** (no threshold). It also gives the summarizer something compaction normally lacks: an explicit **task spec** to judge value against - which directly attacks user remark 2's worry (importance judged blind).
- It does not remove the need for compaction: (a) the orchestrator's own context still grows by one episode per action, so it needs a rolling cover; (b) a persistent, reusable thread grows too, so it needs its own window/summary (the digest is silent). Episodes of episodes = summary-of-summary drift, unmeasured.
- Every "unit-of-work boundary" mechanism in this group is the same idea at different strengths: Slate episode (worker writes), headlong `FINAL` (agent writes, one line, `details` pointer), prime `rlm.collect` answer (child's final text, <=65,536 chars), Devin/Manus "compress & return" (digest line 52-54: "every compress boundary risks dropping critical state").

## E15.4 Verdicts

| Idea | Verdict | Reason (priority) |
|---|---|---|
| Window start snapped to anchor entries (jump every ~N/3) so prefix is stable between jumps; all other prefix changes (summary batches) land on the same boundary | **adopt** (parameterise by measured cost) | (2); same as headlong's grid. Do it with exact cost model: bust cost 1.25x(tail) vs per-step savings |
| Tool-trace drop with no summary of tool output | **skip** | (1) silent loss; only acceptable if the environment-derived state block exists and tool outputs are in the store with handles |
| Environment-derived state rebuilt each step from live trackers (edits, terminal, syntax errors, related files) | **adopt**, with reserved budget | (1)(4) robust across models, cheap; place it in the volatile tail to avoid cache busts |
| Summarize only intent-bearing dialogue (user + message-tool text), keep last 15 raw | **adapt** | (1) good for user-instruction survival (pair with "user text kept verbatim, large pastes pointer'd", Round-2 Q2); not sufficient alone |
| Rolling summary appended per batch, then recompress at >100 lines | **adapt** | (1)(3): keep *sealed* batches (like headlong blocks) rather than recompressing in place; avoids summary-of-summary drift |
| Silent `catch{}` on summary failure; inline await; no timeout | **skip** | (3) stalls; (1) hidden loss |
| Packer ladder: graded minification (search results -> locations only) before dropping | **adopt** (graded loss before any drop) | (1)(2) predictable, reversible by re-search; do it as a deterministic projection over the store |
| Packer order that drops the summary before assistant text | **skip** | (1) |
| Rule files keyed to touched paths | **skip** (not compaction); note the failure mode "rules vanish with evicted entries" | (4) |
| Threads/episodes (blog) | **adapt**, conditional on a single-thread fallback | (1)(2)(3). Needs: child writes episode against an explicit action spec; episode size cap and a pointer to the child's lossless transcript; orchestrator-level rolling cover for episodes. No numbers exist for it. Cost: each thread has its own cache and its own loop |

**Works against each other:** (a) Slate's count-based window + tail-only recency vs. Shelley-style model-chosen squish (two owners of the view); (b) episodes (child summarizes at completion) vs. a parent-level LLM summarizer (double summarization of the same content); (c) reusable persistent threads vs. "stall-free simple loop" (thread lifecycle state must itself survive compaction - the prime-agent "Outstanding Work" problem, E08).

---

# Cross-source notes (E05, E06, E07, E08, E15)

## X1. Evidence quality across the group

None of the five sources measures what our priority (1) needs: retention of critical old information across thousands of calls.
- E06 is the only controlled study, but at 32k-128k budgets with 40-110-turn tasks where the model can re-read files; managed tiers are indistinguishable at >=96k (E06.2/E06.3). It measures overflow avoidance and average-context cost, not retention.
- E05 (Shelley), E15 (Slate), E07 (headlong) are production designs with anecdote or no numbers. headlong's eval numbers are agent-framework results with a parsing fix, not context-policy results.
- E08 has zero evals.
So every "adopt" below is justified by mechanism soundness and cost arithmetic, not by measured quality. The eval plan (replay local transcripts at >=2M cumulative tokens; needle/constraint probes; budget sweeps as in E06) is the only way to rank them.

## X2. Common structure and the disagreements

| Axis | What the sources do |
|---|---|
| Lossless store | SQLite append-only log + compaction messages (Shelley); JSONL trajectory + render function (headlong); JSONL + Compaction entry, `firstKeptEntryId` (prime); in-memory history + SQLite session (Slate CLI); external file store keyed by event id, tool outputs only (paper T2/T4). All keep the original. Only the paper's T1/T3 and prime's *summarizer input* discard something permanently from the model's reach |
| Who chooses what leaves the view | deterministic rule (paper M1, headlong cut, Slate packer); model in-context (Shelley); separate summarizer on a cold prefix (paper M3, prime, Slate server); the worker at a unit-of-work boundary (Slate episodes, headlong FINAL, prime child final) |
| How old material returns | model-pulled: `recall_event` (paper; 36/64 settings never call), `traj show/search` (headlong; works but one failure mode is re-reading its own prompt), SQLite skill (Shelley), file read (prime). Harness-pushed: only headlong BM25 "related memories" (3 one-liners per wake, unmeasured) and Slate's re-rendered trackers (state, not text) |
| When it fires | size threshold (paper 0.6/0.85, prime 95%, Shelley 200k, Slate count/token) vs boundary (Slate episodes, headlong run end) vs grid (headlong 50 rows, Slate 23 entries) |
| Cache stance | ignores it (paper); head-anchored summary that busts history every refresh (paper, prime; cf. deepseek-harness in HANDOFF); amortised busts on a grid (headlong, Slate); in-place edits of interior spans (Shelley; cost never broken out) |

## X3. Cache arithmetic that constrains every combination (illustrative, uses the exe.dev price ratios 1 / 1.25 / 0.1)

Let S = tokens in the prefix, B = calls between prefix rewrites.
- A full prefix rewrite costs 1.25 S; a normal call reads 0.1 S. Overhead of busting every B calls relative to read cost = 12.5 / B. To keep it under 25% you need B >= 50 calls. The grid in headlong (25 iterations, tail only rewritten partially) and Slate (23 entries) are at the edge for full-prefix rewrites and fine when only the window region is rewritten.
- A compaction that rewrites the prefix from S to S' pays back after (1.25 S' - 0.1 S) / (0.1 (S - S')) calls: S'=S/4 -> 2.8 calls; S'=S/2 -> 10.5 calls; S'=0.8 S -> 45 calls. **Deep cuts amortise; frequent shallow trims lose money.** That is in tension with "working set well under the window" if it means trimming a little, often. Resolve by cutting to the working-set budget in one batched rewrite on a grid boundary.
- Summarizer call over a region of R tokens: warm in-place on the same model ~0.1 R p (+ output), cold same-model ~1.25 R p, cold cheap model ~(1/k) R p when the model is k times cheaper per input token. Warm in-place beats a cold side model unless k > ~10 or the prefix cache has expired (5 min default TTL). prime-agent routes to a cold aux model (E08), the paper to the same model on a rewritten prompt (cold by construction), Shelley decides in-context (warm). Prices are the exe.dev Opus 4.5 ratios and must be re-derived per provider.

## X4. What RLM-style sub-calls, Slate threads/episodes and headlong projections change about compaction

1. **From "event" to "write-time and render-time policy".** headlong shows compaction can be a pure render function over a lossless log (no compaction event, policy changeable, reproducible). prime/Slate show a second lever: *prevent* tokens from entering the parent (child context isolation, state in variables, trackers). The three together suggest the compaction of the parent is a residual: whatever escaped isolation and projection.
2. **The unit-of-work boundary is the best trigger and the best place for judgement.** At the end of a sub-task the worker knows the task spec, so it can judge relevance (partial answer to remark 2). Every source that has a boundary uses it (Slate episode, headlong FINAL, prime child answer, Devin/Manus per the digest). Threshold compaction (paper, prime, Shelley) judges value blind or with only the transcript.
3. **State location replaces text retention.** prime keeps working data in kernel variables, Slate re-derives state from the environment each step. Both make "what the transcript said" less critical than "what the world is now". For a coding agent, the repo/test/process state is the strongest anchor; an environment-derived state block is cheap and not lossy.
4. **Recovery is the unproven half.** The only controlled datum (paper) says pull-recall is rarely used; the only deployment datum (headlong) says recovery commands work but can loop. Harness-pushed retrieval is the untested alternative and is what "no silent loss" needs for the cases where the model does not know it forgot.
5. **Delegation creates new things that must survive compaction**: child handles, background shells, heartbeats, goals (prime's "Outstanding Work" section exists only for this). Any design with threads/children needs a *registry* in the lossless store plus a post-rewrite roster notice.

## X5. Mechanisms that work against each other (do not combine naively)

| Pair | Conflict |
|---|---|
| Head-anchored summary (paper, prime) + prefix cache | each refresh rewrites everything after the preamble. Compatible only if refreshes are rare/deep and aligned to a grid |
| Rolling interior elision at 0.6 (paper T4) + prefix cache | each elision edits an interior block; busts from there on. Compatible only if batched with the next rewrite |
| Shelley model-chosen squish of arbitrary spans + a grid-snapped window (headlong/Slate) | two owners of the view; squish edits positions the grid assumes are append-only. Resolve by restricting squish to the region older than the window and applying at jump boundaries |
| headlong hierarchical cover + Shelley overlay | two derived views of the same log, each with its own rewrite cadence |
| Episodes (child summarizes) + parent-level LLM summary | summary of summary of the same material (drift) |
| Pull-only recall + summary prompt that says "raw events remain retrievable" | tells the summarizer to drop detail on the assumption the model will fetch it; the paper shows it mostly will not (and T3 told the model so even without a recall tool) |
| Summarizer that never sees tool outputs (prime) + variable-assignment convention | safe only if the model reliably stores results in named variables/handles; weak models will not |
| 95%-of-window trigger (prime) / 0.6-0.85 of window (paper) + working-set budget | on a 1M window these fire at 600k-1M; budgets must be absolute and per-model |
| Persistent worker threads/sessions + simple single-loop base | thread lifecycle state is extra surface that itself needs summarizing (E08) |

## X6. The user's three remarks, as hypotheses, against this group

1. "OptMem was very similar to something I tested for Slate." Structure is compatible: Slate CLI = rolling summary + 15-19 raw dialogue + 47-69 raw window (E15). headlong's staircase is an explicit temporal cover (E07). Neither source contains OptMem. **? unverifiable.**
2. "Models are good enough at evaluating text value now." Tested nowhere here: Shelley lets the model decide in-context (no retention eval); headlong never prunes (no value judgement needed, but 10 steps -> 2-3 sentences); the paper has no fidelity metric. **Untested; design must not depend on it** (make every value judgement reversible: pointers, pins, verbatim user text).
3. "Sliding window or rolling compression is least bottlenecking." E06 is consistent with it only in the weak sense that nothing beat anything at >=96k; T3 (rolling summary) ~ T1 (drop) ~ T4. Slate CLI and plain headlong are sliding windows that reportedly ran long, but both lose tool-derived knowledge and rely on re-derivation. **~ supported by absence of discrimination, not by retention evidence.**

# Summary of verdicts by source (adopt / adapt / skip)

- E05: adopt overlay-on-append-only-log, trim tool output first, extended linter; adapt model-chosen squish (batch, background, cache-aware); skip Pinecone artifacts.
- E06: adopt staged cheap-first policy (reshaped to ingestion/batch), stubs with size + alternative, plan outside history (persisted), harness-side file state, budget-sweep eval; adapt thresholds (absolute working-set), summary prompt (add constraints/decisions, remove false "retrievable"); skip recall-only recovery, head-anchored summary.
- E07: adopt projection over append-only log, grid-snapped windows + byte band on the same grid, head/tail cut with exact retrieval command and stated budget, pinned task, refusal sealing; adapt pyramid (as a map; richer leaves; validate ids), FINAL handoff, bounded child merge; skip tail-only default.
- E08: adopt threshold formula, cut rules, mid-loop yield, overflow retry, recent-state anchor, "Outstanding Work" template, capped child payloads with two lanes; adapt variables-as-working-memory, pinned digest; skip summarizer-blind-to-tool-output, cold aux by default, refinement-on-compaction.
- E15: adopt jump-aligned window and batching all prefix changes, environment-derived state with reserved budget, graded minification before dropping; adapt intent-dialogue summary, sealed batches instead of in-place recompression, episodes (conditional); skip silent failure/inline await, summary-first drop order, untracked task statement.

# Follow-ups (concrete, for cheap explorers)

1. **Shelley source** (repo linked from exe.dev/shelley; not in `src/`): find the compaction tool schema, the nudge text, the linter rules, and where compaction messages sit relative to the cached prefix (tail or interior). Question: does a compaction rewrite messages that precede the last cache breakpoint? (changes E05 cache verdict.)
2. **src/repos/headlong/tests/** (`test_context*.sh`, `tests/golden/`): is there a fixture with a `merge` row, and what does the rendered parent context look like? Does a sub-run's final answer appear both as `[Merged from ...]` and as the `shell-output`? (changes E07 correction 2.) Also read `bin/shellm` lines 2160-2200 vs a TB2 transcript if available: do models follow "redirect sub-run output to a file"?
3. **src/repos/prime-agent/crates/pa-daemon/src/agent_engine/tests/compaction.rs** and `crates/pa-cli/src/print_boundary/tests.rs`: is there a test asserting that a session continues automatically after a model-requested `compact.run`? (E08.1 "?" item.)
4. **src/repos/prime-agent/crates/pa-core/src/session_engine/refine.rs** and `harness_digest/direction.rs`: how large can the `[harness-digest]` message grow and what evicts entries? (pinned-items design.)
5. **src/paper/2609.20804-abs.md** links: fetch arXiv HTML v1 / supplementary for code or per-task outcomes; and the LCM paper (arXiv:2605.04050, "lossless context management") abstract and architecture: does it implement lossy-view/lossless-store with harness-pushed retrieval? (closest published match to our mandatory constraint.)
6. **Slate**: ask the user before downloading `@randomlabs/slate-<platform>` 1.0.45 (native binary) or fetching github.com/entropy-research/slate-cli: does the native build contain the thread/episode code, the episode prompt, a size cap on episodes, and per-thread compaction? Also the original blog HTML (JS-rendered) via a rendered fetch to replace the Opus digest.
7. **OptMem source** (user remark 1): locate any OptMem repo/paper outside `src/` (HANDOFF says only Ori-Mnemos docs mention it) and compare its cover rules with `src/repos/headlong/bin/recap:693-739` (base-F decomposition) and Slate CLI's 3-level structure.
8. **src/repos/headlong/design/output_budget_and_tool_cull.md:36-45 and `deploy/scripts/audel-metrics`**: are the "seen whole 21/39/67/90%" and "45% of reads were repeats" numbers reproducible from a trajectory? They are the only quantitative evidence on tool-output truncation size in this group.


