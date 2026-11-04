# Adversarial review of DESIGN.md (draft v1, 2026-10-29)

Reviewer: Opus 5.5, one-shot adversarial pass. Scope: `DESIGN.md` against
`HANDOFF.md` "Decisions", `reviews/DIGEST.md`, `FU-A`, `FU-B`, R1–R4, the
debate files, and spot checks in `src/`. Paths are relative to
`references/compaction/`. "[MEM]" marks a provider fact from memory, not
from a source in ROOT. Arithmetic was done with `python -I` scripts in the
session scratchpad (`arith.py`, `cost.py`, `power.py` in
`C:\Users\dashi\AppData\Local\Temp\claude\C--Users-dashi-Documents-daemon-v2\2058641a-661e-4d65-bd73-3d43529148be\scratchpad\`,
temporary); the numbers are reproduced inline.

Severity: **blocker** = the design as written cannot meet a hard constraint
or priority 1 inside the stated 1–2M horizon; **major** = a silent-loss
path, a cost or stall bug, or an eval flaw that would change a decision;
**minor** = spec gap or overstated number that does not change a decision.

## 1. Findings

| id | sev | DESIGN § | flaw | evidence | proposed fix |
|---|---|---|---|---|---|
| B1 | blocker | 5.5, 6.3 step 1, 6.6, 6.7 | **The region budget is infeasible under the design's own gate, and nothing defines what happens then.** R_max = 25k must hold "records + quotes + ops + cards", but the "≈14k at 1.5M / 15.5k at 2M" figure counts narratives and rollups only. Quotes (gate-protected, Q_max 12k), active directive/decision/failed_approach entries (gate-protected, untouched by rollup and by merge) and facts cards (~1k per full record) are left out. Re-derived: ≈30k at 0.5M, ≈42k at 1.5M, ≈44k at 2M with K_full = 10. Step 1's cut formula has no floor for W_keep, so the overflow comes out of the verbatim window (window[b:] ≤ R_max + W_keep − region' → ~0 at 1.5M). Gate check 4 (budget) then contradicts check 1 (everything protected verbatim). Retry → Lean fails the same check. No path commits, C climbs to the hard cap, overflow retry fails, session surfaces an error. | left §P3 arithmetic (`brain/debate-01-left.md:93`) uses "segment 1.2k" = narrative only; census 11 tok/call of short user text (`brain/left-01-research.md:129`) → Q_max hit at ~1.09M; `arith.py` region model | Budget the parts separately: `region = rollups + full records` and `ledger = quotes + active entries`, each with its own cap and visible overflow. Give W_keep a hard floor in step 1. Define a last-resort commit: over budget with a UI warning, never an empty window. Re-derive R_max from the full record (≈3–4k each), or make K_full a token budget, not a count. |
| B2 | blocker | 6.1, 6.6 check 1, 6.7 | **Rollup deletes from view the entries the gate requires to be there.** A rolled-up record is "headline + card one-liners + pointer". Active entries are rendered only as `ops_delta` lines inside their record. So the first rollup of a record that holds an active decision or failed_approach fails gate check 1. No other block renders active entries: the pinned-directive block holds only pinned items and directives of scope ≥ project. | §6.1 Record / Pinned directive block; §6.6 check 1; §6.7 rollup definition | Add an explicit **active-entries ledger** rendered once at the region end and rebuilt at each event. It costs w × ledger per event, which is already paid, since the window after it is rewritten. Or keep the active ops lines inside rolled-up records, and re-cost B1 accordingly. |
| B3 | blocker | 6.8, 10.2, 13 | **Autonomous runs (half the declared workload) get pull-only recovery, a combination §10.2 itself rejects.** Push fires only at user messages. In a 300-call autonomous turn there are none, so after the first events anything the ops and narrative dropped is reachable only through `recall`, which the design calls unreliable (§2). The stated reason, the Anthropic thinking/cache hazard, (a) applies equally to the plan block that §5.4 appends to every tool-result turn, and (b) is partly answered in ROOT: a mid-run fork on Opus 5.5 at thinking high, appended after a tool result, read everything the previous request had cached. | HANDOFF Decisions round 1 Q3 ("equally"); DIGEST §2.6; `src/repos/pi-cached-compaction/docs/live-tests.md:147-157` (8/10 copied, 39,329 of 51,491 = everything previously cached); live-tests.md:43 (Claude keeps earlier thinking at full length) | Add a **mid-loop exact-match push**. Its trigger is a path, error string, test name or command in the latest tool call or result that exactly matches demoted or rolled-up material. Its content is ≤ 1 pointer line + ≤ 300-token snippet. Its placement is *inside the tool_result content* (harness-owned bytes, not a new non-tool-result block), and it counts toward the 4k resident cap. Run the per-provider cache test (M19) before shipping either push. |
| M1 | major | 6.4 | **The fork's boundary marker drops the only measured anti-leak design and asks for the behaviour that leaked.** PCC quotes the first kept message, gives the kept count, and tells the model to write "as if the conversation ended right there". The old wording leaked kept work into the summary 6/6 times; the new one 0/6. §6.4 instead names log ids, which §6.2 never renders on window messages, and says "use it to judge what in the span turned out to matter". That is the hindsight invitation PCC removed. | `src/repos/pi-cached-compaction/cached-request.ts:172-217` (instruction text), `docs/live-tests.md:45-55`; R1 PCC-add 2 | Render `[log:N]` on user and tool_result content only (harness-owned bytes, fixed at first send). Use PCC's quote + count marker for b. Treat hindsight as an E3 arm with a leakage metric ("ops or narrative claims about ids ≥ b"), not as the default. |
| M2 | major | 6.4, 3 | **The fork's output cap conflicts with thinking.** Same thinking settings means the same `budget_tokens`, and Anthropic budget thinking needs max_tokens > budget_tokens. A cap of "4× narrative + 2k" (≈7k) is below any high-effort budget: the request either errors or changes the budget, and the budget is part of the message-cache key. On adaptive models the cap truncates thinking plus answer, so the output "stops on length" → reject → retry → Lean. K also omits thinking output (o × thousands of tokens). | `src/repos/pi/packages/coding-agent/src/core/cache-warmer.ts:47-58` (budget derived from max_tokens; Anthropic keys the message cache on it); `src/repos/pi/packages/ai/src/api/anthropic-messages.ts:986-1000` (budget clamped to max_tokens − 1024); FU-A:94 | Fork max_tokens = the main loop's max_tokens. Bound length in the instruction, not the cap. Add o × thinking to K: K rises from ~50k to ~90k units at 8k thinking tokens, n* from 44 to 60, so G is not sensitive. Log "stop on length" separately. |
| M3 | major | 6.3 step 3, 6.4 | **Rejected ops vanish from view, and the output format makes rejection likely.** "Reject ops that fail (log them)" drops a correct decision or failed approach whose only fault is a wrong src id or an inexact quote. The model is told to emit one JSON object containing exact paths and error text. On this user's Windows workload every `C:\path` needs `\\` escaping, and error lines carry quotes. One escape slip fails the parse of the whole record → retry → Lean, and loses the narrative too. | §6.4 output spec; census: Windows/Bash-heavy (`brain/left-01-research.md:119`) | Keep a failed-verification op, with src = the span range and flag `unverified`, visible to the model; never drop it. Parse leniently per field. Use tagged text sections (`<headline>`, `<op kind=…>`) or a static `submit_record` tool defined from session start; tools never change, so it costs nothing for the cache. |
| M4 | major | 6.3 step 4, 6.4 | **Demotion inside the kept window hides the full text from every later narrative written by the fork.** Step 4 demotes tool results > 2k chars older than 10 calls *inside the window that stays*. At the next event that window is the span, and the fork reads the live (demoted) bytes. A fact in the middle of a large result (config value, version, one failing test among many) is then never narrated from source. It is not in the facts card either (which records only "file read"). The side-model path reads the store, so the two paths have different inputs. | §6.3 step 4; §6.4 "built from the exact bytes of the last request sent"; §6.5 item 4 | Demote only the span being cut, not the kept window. Or give the fork the salient-line extracts of anything demoted since the last event, at cost 1.0 × extracts. |
| M5 | major | 5.5 Q_max, 6.4 prompt, 6.6 | **Quote degradation brings back the classifier the debate withdrew, and the prompt licenses the loss.** Quotes reach Q_max at ~1.09M cumulative tokens (11 tok/call), inside the horizon. "Non-directive" means "no regex hit". Constraints without trigger words ("targets Python 3.9", "the customer needs X") degrade to one-liners, and gate check 1 stops checking them once degraded. The fork prompt meanwhile says "Do not restate the user's messages: they are kept word for word". That is the "details remain retrievable" claim the design itself bans (§10.2, R2 X5). | `brain/debate-01-right.md:44-52` (classifier withdrawn because its error mode is the costly one); `brain/left-01-research.md:129`; DIGEST §2.5 | Budget user text separately at ~25k (it is only ~16.5k at 1.5M, ~22k at 2M by the census) and degrade only pastes. If degradation stays, make the summarizer emit a directive or convention entry for every constraint in a message *before* it degrades, and drop the "kept word for word" sentence. |
| M6 | major | 6.1 quotes, 6.10 | **Long user messages pass through a model or a regex.** Messages over 2k chars (the census p90 is 1.9k, and messages over 8k hold 67% of user bytes) become "digest + directive-pattern clauses". Task specifications and multi-point instructions are usually this long. Who writes the digest is unspecified. If a model writes it, §6.10's "your words never pass through a model" is false. If the digest is code-only, constraints without a trigger word are lost. | `brain/left-01-research.md:128-129` | Keep messages 2k–8k chars verbatim (or count them in the separate user-text budget). Auto-pin the first message of each task. Digest only paste-shaped content (code or log blocks over 8k) by code, head + tail + pointer. |
| M7 | major | 5.4, 6.1 plan | **No one is specified to write the plan block, yet it is the only carrier of "where things stand".** The narrative is forbidden to describe current state or next steps (§6.4), so after a cut the T class (open tasks, current step) depends on a ≤500-token block whose author and update rule are unspecified. As specified, it is also non-tool-result text appended to a tool-result turn on every call, the exact hazard §13 uses to forbid mid-loop push, and it is uncached input at 1.0 (≈0.75M units ≈ $3.75 per 1.5M session). | §6.1 "rewritten every call"; §13 open item 1; `cost.py` | Make the plan a model-maintained todo tool, append-only in history (cache-safe by construction). Re-render its latest state once per event at the region end. Let the narrative's final sentence state the outcome at the cut. Drop the per-call tail block. |
| M8 | major | 6.3 step 2, 6.6 check 4, 10.1 | **Speculation fails the gate, or loses its hindsight under steering.** The speculative cut is fixed lead tokens (≥ 8k) before the trigger. By swap time the window is ≥ 8k over target, and the gate allows target + 5% (≈ 3k at a 65k target), so every speculative result fails check 4 → retry, or the tolerance is never enforced. With one user message per ~7.5 calls, P(a user message arrives during an 8-call lead) ≈ 0.66. The speculative ops are still applied, so a decision the user just reversed becomes a protected active entry and is fed to the cross-session extractor (§9 item 5). | `cost.py` (1 − e^(−8/7.5)); census 13.3 user msgs / 100 calls | Measure check 4 against the cut that was actually used. Better: drop the lead entirely and start the job at G (G is a soft cost trigger with 66–123k of headroom below the hard cap). Mark ops from a span that has user messages after its cut as provisional, and confirm them at the next event. |
| M9 | major | 6.3 step 2 "relief only" | **The relief path is per-call trimming.** Below the hard cap, if the summary is not ready, relief (step 4) runs and retries at the next boundary. Each boundary pushes one more result past the 10-call age threshold, and each such demotion is a mid-window edit that re-bills everything after it at w. §10.2 rejects exactly this. Relief also buys nothing below the hard cap, because G is a cost trigger, not a capacity limit. | §5.5 hard cap; §3 edit-depth rule | Below a high-water mark (e.g. hard cap − 2 × lead), keep appending until the summary is ready, then swap. Use relief only above that mark, and at most once per event. |
| M10 | major | 5.5 trigger 3, 6.10 | **Resume blocks the first turn**, which contradicts "no turn waits on a summary below the hard cap". The side model must summarize the uncompacted span before the first request, ≈10–30 s at Haiku speed on a 50–70k span. The case is common: the user closes the app, so pre-expiry never fires. | §5.5 trigger 3; §6.10 (3) | Compact at app close or idle exit. Otherwise start when the session is *opened*, before the user types. If the user sends before it finishes, the user picks the policy (Q2 in §5). |
| M11 | major | 5.5 triggers 2–3, 5.4 TTL | **There is no cost-gated keep-alive, and pre-expiry compaction has no savings gate.** R1 rates Pi's warmer "adapt" and DIGEST §2.4 says "gated by an expected-savings check". The design drops both. A cold return costs (w − r)·C: $0.42 at 70k, $0.60 at 100k ($5/M). One keep-alive costs r·C, so 24 pings (≈1.8 h of idle at a 5-min TTL) break even against one cold return. With C_post ≈ 69k always ≥ 60k, pre-expiry also fires on every idle period, including just after an event. | `src/repos/pi/packages/coding-agent/src/core/cache-warmer.ts:14-31` (expected-savings ≥ $0.05, P(continuation) 0.15); R1:63, 326; `cost.py` | Adopt Pi's warmer gate for idle periods. Run pre-expiry compaction only when growth since the last event ≥ G/2 and the expected idle is long. Decide the TTL tier once at session start (moving up a tier costs a full rewrite: live-tests.md "Cache tiers"). |
| M12 | major | 12 | **The eval cannot tell the finalists apart, and its decision table turns that into a verdict.** Simulated McNemar power at the stated n, two-sided α = 0.05: per class (n = 12–24) power is 7–40% for a *25-point* difference and 2–15% for 15 points. Pooled U1 + F1 (n = 42) gives 67–83% at 25 points and 34–43% at 15. The decision table flips "keep the LLM narrative" when Lean is "within noise on every class", which is the expected result even if Levels is 15 points better. Two probes per plant are not independent samples. | `power.py`; §12 decision table | Pre-register an equivalence margin (TOST) and the tie default. Pool classes for the narrative decision. Raise plants per prefix (plants are cheap; prefixes are the cost). Report CIs, not "no difference detected". |
| M13 | major | 12 | **The eval runs in the regime where the risk does not live.** On 150–250k prefixes Levels runs 2–4 events: no rollup (K_full = 10), no Q_max degradation, no R_max pressure, no merge. B1, B2, M5 and the rollup-advertisement loss never fire. Finalist 2 (Episodes) has no arm in E3 or anywhere else funded, and transcript replay cannot test a worker architecture. E7 (look-ahead) is unfunded, yet the decision table's "fork as default" row depends on it. | §12 policies and order; census: 4 of 41 large sessions in the 1–2M band (`brain/left-01-research.md:130`) | Replay the 1–2M sessions end to end through each policy with the side model: ≈1.5M input at Haiku prices per session-policy is a few dollars. Probe at the end. Drop E6 (it changes nothing in v1) to fund this. Either fund a live Episodes arm or demote Episodes from finalist to "v2 experiment". |
| M14 | major | 12, 8.2 | **The plants and the free gate are confounded with the mechanisms under test.** Synthetic F1 plants (error → different command on the same target) are exactly the pattern Lean's detector matches. U1 plants written with "never" or "don't" are exactly what the regex protects, and at 150–250k every short user message is verbatim in both Levels and Lean, so U1 cannot discriminate them. E2 "faults" are computed on actions taken under Claude Code's own compaction (a counterfactual mismatch). E2 cannot see U1 violations the user did not catch, yet "near-zero U1/F1 faults" can stop the paid eval. | §12 step 1 gate; §8.2; `brain/left-01-research.md:570` (R-C5 counterfactual bias) | Plant naturalistic variants: constraints without trigger words, abandonment by reasoning (no error), failures across targets. Hand-label detector recall on ~20 real transcripts. Remove U1 from the E2 stop gate. |
| M15 | major | 8.1, 8.2 | **Lean's detectors flood and miss, and Lean is empty exactly where it is the fallback.** False positives: every red→green TDD cycle becomes a failed_approach, and the regex (`no`, `use X`, `always`) matches most steering messages. Both kinds are protected by the gate (feeding B1) and, by restatement, promoted across sessions. False negatives: abandonment after reading docs, wrong output with exit 0, a switch from library A to B (different targets), more than 10 calls of distance, user rejection in the UI. In autonomous runs the turn does not end inside a 50k span, so Lean's headline and narrative ("end-of-turn reports") are empty. | §8.1 headline/narrative definitions; §6.6 check 1 | Use interstitial assistant text (the model's narration between tool calls) in Lean's narrative. Deduplicate detector entries by target, and retire them on green. Exempt detector-made entries from gate protection and promotion; protect only model- and user-made ones. |
| M16 | major | 7 | **Episodes can silently drop user directives, and the return is unverified.** A worker gets "the active entries relevant to the task (by kind and BM25 on the brief)". A session-scope directive ("don't touch the tests") that does not match the brief lexically is not passed. The return has no decisions or env_facts lane, and it is the worker's self-report with no facts card and no gate. The parent never re-summarizes it ("one owner"), so an over-claimed "all tests pass" is the only record. | §7 bullets 1–3 | Pass all active directives and all directive quotes unconditionally. The return carries the worker's harness-applied ops (all kinds) and a mechanical facts card (commands, exit codes, files written). Keep the worker's head byte-identical to the parent's bp1 so its first request is a cache read. Or cut Episodes from v1 (§3). |
| M17 | major | 9 | **Cross-session memory repeats the negative-evidence pattern it cites, and its gates admit noise.** (a) The frozen block's "top matches of the first user message against project entries" is the ReasoningBank setup: items retrieved from similar past work and prepended to the task prompt, which fell up to 6.6 points on coding. §9 cites that result to keep mid-session push off, but does the same thing at session start. (b) Promotion by lexical restatement promotes context-free quotes ("no, use the other one"), which then crowd real directives out of the 4k block. (c) "Execution contrast" (a fail id plus a pass id on the same target) is satisfied by every red→green cycle, so it is not a friction gate. (d) Cross-session supersession needs the extractor to see older project entries, but it reads only this session's ops and headlines, so stale entries stay active and the 50%-stale-at-rank-1 problem stays. | R4:207, 269, 275; DIGEST §2.8 (sharpshooter "admit by friction", Octopus observer "searches existing notes first and supersedes"); FU-B Q2 | (a) Drop first-message matches from the frozen block. Keep directives and the previous end-state, the latter behind a flag (stale-anchor risk). (b) Promote by restatement only after the user confirms in the UI. (c) Require a regression or the same failure repeated across sessions. (d) Have the extractor search existing project entries first and emit explicit supersedes; rank by date when entries tie. |
| M18 | major | 5.1, 6.1, 6.3 | **Branches and rewinds are not modelled.** The log is linear and append-only, and §6.3 mentions "branch" only for speculation. Entries, records, quotes and `src_range [first,last]` carry no branch. If the user rewinds past an event (edit-and-resend, `/tree`-style), the region keeps records of abandoned work as history, and that branch's decisions and failed approaches stay active, gate-protected and promotable. | §6.1 Entry has no branch field; FU-A Q2 (omp checks the snapshot leaf on the branch) | Give entries and records a leaf/branch id and make the view a function of the active branch. Rewinding past an event recomputes the region from the log, costing one full write. Document it in the UI. |
| M19 | major | 5.4, 12, 13 | **The per-provider cache claims have no test in the plan.** The debate's E10-lite (a scripted 40-call session per provider asserting the cache-read share, `brain/debate-01-left.md:135`) was dropped from §12. Unverified hazards, all [MEM]: DeepSeek thinking mode drops `reasoning_content` from earlier turns at each user turn, a prefix change at every user turn. OpenAI reasoning items are encrypted and model-bound. Provider switch must strip thinking and reasoning artifacts and images from the kept window, so it is not "verbatim". | §13 "from memory, not sources"; debate-left Q4 | Restore E10-lite as step 0 of the eval (≈$2). Assert the cache-read share for plan-block placement, both push placements, fork after a tool result, and the first call after an event, on Opus 5.5, Haiku 5.5, one GPT-6.1 and one DeepSeek model. |
| m1 | minor | 3, 0 | **The $70 assumes C_post = 50k, but the design's own budgets give ≈69k** (head 20k + memory 4k + R_max 25k + W_keep 20k + plan). With that, Levels ≈ $79 against window-fullness@200k ≈ $90 (1.14×, not 1.17×). With the B1-corrected region (C_post ≈ 86k): $88 against $96 (1.09×). A Pi-style head rewrite at the *same* EOQ interval costs ≈ $87 against $79, so the append-only region is worth ≈10%. The 2.8× against "fill a 1M window" stands. | `cost.py` | Restate §3 with C_post from §5.5. Present the append-only region as a quality choice that saves ~10%, not as the main cost lever. |
| m2 | minor | 3 | The EOQ result is robust: K between 40k and 120k gives n* between 40 and 69. K omits thinking output, the fork's uncached instruction and active-entries table (~6k at 1.0), and discarded speculations. With rollup at nearly every event (m6), K is ≈ 80k, not 64k. | `arith.py` | Report n* as a range and keep G = 50k. |
| m3 | minor | 6.8 | "≈12× cheaper" compares against a tail block re-sent at w. A block after the last breakpoint is uncached input at 1.0, so the ratio is ≈10× at n = 25 and ≈6–7× at n = 10. | `cost.py` | Correct the number; the conclusion holds. |
| m4 | minor | 5.4 | The 20-block lookback is safe **only** if bp4 is re-placed on every request ("turn" = request, not user turn) and each record is its own content block, so the previous bp2 entry is 1–5 positions back after an append. FU-A:96: automatic caching plus 4 explicit breakpoints returns a 400, so the adapter must not enable automatic caching. | FU-A:96-97 | Write these three rules into the adapter spec and its unit test. |
| m5 | minor | 5.4 | "[Unverified: whether 1 h entries must precede 5 min ones]": FU-A:99 reads the docs as saying they must, and the layout already complies. Missing instead: moving an entry up a tier costs a full rewrite at 2× (live-tests.md "Cache tiers"), so "1 h on bp1/bp2 if E4 says so" must be decided at session start. | FU-A:99; `src/repos/pi-cached-compaction/docs/live-tests.md` (cache tiers table) | Fix the open item; decide the tier at session start. |
| m6 | minor | 6.7 | No hysteresis is specified. In steady state each event appends a 3–4k record over R_max, so rollup edits the oldest position at nearly every event, re-billing the region (≈31k units per event), and the region then behaves like a head rewrite. A merge past 2M cannot relieve B1, because quotes and entries, the parts that grow, are untouched by merges. | §6.3 step 6; `arith.py` | Roll up to R_max − 3 records' worth. Replace the merge with a visible over-budget state, or merge the ledger as well. |
| m7 | minor | 5.4 tools | "Tool additions wait … or for a new session if they would change bp1": tools come first, so *every* addition changes bp1. MCP tools added mid-session never arrive in a multi-day session. | §5.4 | Allow them at an event, at the cost of one full write (~w × C_post ≈ $0.43). |
| m8 | minor | 5.4, 5.7 | Unpinning takes effect only at the next event, so the head shows a revoked directive for up to ~50 calls. Pins have no size cap, so large pins break gate check 4. The pinned-directive block also repeats the frozen block's project directives, and including newly promoted ones contradicts "new entries take effect next session". | §5.4 pins; §6.1; §9 last bullet | Inject an immediate `<unpinned>` tail notice. Cap pins with visible overflow. Pick one home for project directives. |
| m9 | minor | 5.3, 3 | Thinking is excluded from g ("hidden/encrypted reasoning not counted", left-01:119), but Claude keeps earlier thinking in context at full length (live-tests.md:43: reasoning ≈ 10% of a 500k xhigh session). g is understated. The log holds only the summarized thinking, so "lossless" excludes the reasoning, and the side model never sees it. | as cited | Count reported reasoning tokens in g; state the exception to "lossless". |
| m10 | minor | 5.4, 1 | System-prompt content must be frozen: no date, git status or cwd that changes. A multi-day session then carries a stale date. On a switch to a text-only model, images in the kept window must become placeholders at once, not "at events". | §5.4 "static system"; HANDOFF round 1 Q4 | Specify both. |
| m11 | minor | 5.5 | There is no per-model feasibility rule. On a 128k-window model the hard cap is 102k, so with C_post 69–86k, G must fall to 8–25k, giving events every 8–25 calls and voiding the EOQ result. | `cost.py` | Require head + ledger + region + W_keep + G + lead ≤ hard cap per model; flag models that fail it. |
| m12 | minor | 6.4, 8.3 | §8.3 says the §8.2 detector candidates are "shown to the summarizer", but the §6.4 template has no slot for them. The fork instruction repeats the active-entries table already in view (~5k uncached tokens per fork). | §6.4, §8.3 | Add the slot; reference entries by id instead of repeating them. |
| m13 | minor | 6.1 | `veracity` and `last_verified` are never used. Rendering the "last hash" in the facts card costs tokens the model cannot use. | §6.1 | Cut or use them. |
| m14 | minor | 5.1, 9 | Secrets printed in tool output are indexed project-wide, and pushed recall can re-send them, including to another provider after a switch. Scrubbing exists only for the eval. | §5.1, §6.8 | Run a secret detector at ingest that marks spans never-push. |
| m15 | minor | 3 | "Shallow, frequent trims never pay" contradicts the rule as written (small x pays easily). It is probably meant as "small Δ", which is the depth ambiguity again. | §3 | Reword. |
| m16 | minor | 12 | The reference arm is "plain Pi", which lacks the store, quotes and push. E3 therefore measures the safety nets and the structure together, and cannot show whether the region, ops and gate machinery beats "Pi-EOQ": Pi's summary on the 50k growth trigger, plus store, quotes and push. That design is far simpler and ≈ 10% costlier. | `cost.py` ($87 against $79) | Replace plain Pi with Pi-EOQ in E3 (§3). |
| m17 | minor | 6.6 | **The gate has blind spots beyond paraphrase loss**, the only one §6.10 admits. It cannot see entries that were never created. It does not check env_fact, open_item or convention entries, or degraded quotes. Nothing checks that the files, commands and errors the narrative names exist in the span, although the prompt demands exact text. Check 2 does not say how it finds "quoted user strings" in free narrative. | §6.4 "Name every file, command and error by its exact text"; §6.6 | Add a deterministic check that every path, command and error-shaped string in the narrative is a substring of the span. Render open_items (M7). Define check 2's scope as `<user>` blocks and op text only. |
| m18 | minor | 6.8, 5.1 | Push queries hit the whole session log, including earlier `harness_inject` records and the region's own records, so pushes can retrieve pushes. The "exact-substring path" for `/`, `:` and digits has no index (a linear scan over a 1–2M-token log plus blobs at every user turn). | §5.1, §6.8 | Exclude `harness_inject` from the push index. Use an FTS5 trigram table for exact-substring search. |

## 2. Details: blockers and majors

### B1. The region budget does not close, and the failure path does not terminate

**What §6.7 counts.** "With 1.2k-token records and K_full = 10, the region
stays ≈14k at 1.5M." That is the left brain's P3 arithmetic
(`brain/debate-01-left.md:93`), where a "segment" is the narrative alone:
10 × 1.2k + 19 × 0.12k = 14.3k.

**What §6.1 defines.** A record is headline + narrative + quotes +
ops_delta + facts card, and §5.5 makes R_max cover "records + quotes + ops
+ cards".

**What the gate forces to stay.** §6.6 check 1 requires these verbatim in
the view, whatever rollup does:
- every non-degraded user message ≤ 2k chars;
- every active directive, decision and failed_approach entry.

Rollup (§6.7) reduces a record to 120 tokens. That frees the narrative and
the card, but not the quotes or the active entries.

**Model** (`arith.py`). Assumptions:
- G = 50k, so 30 events at 1.5M;
- narrative 1.25k; facts card ~1k;
- quotes 11 tokens per call (census), with 40% of them carrying a
  directive-pattern word and therefore never degraded;
- 5 ops per event, 70% still active, 45 tokens each;
- Q_max 12k.

Card size check: a 50-call span holds ~30 Bash commands at ≤120 chars plus
exit codes (~1k tokens alone), files with hashes, distinct errors and test
lines. So 1k per card is conservative.

| cumulative | events | §6.7's count | quotes | active entries | full region (K_full 10) |
|---|---|---|---|---|---|
| 0.5M | 10 | 12.5k | 5.5k | 1.6k | **29.6k** |
| 1.0M | 20 | 13.7k | 11.0k | 3.1k | **37.9k** |
| 1.5M | 30 | 14.9k | 12.0k | 4.7k | **41.6k** |
| 2.0M | 40 | 16.1k | 12.0k | 6.3k | **44.4k** |

Even K_full = 1 gives 22.5k at 1.5M and 25.2k at 2M. Lean's detector
entries (M15) and §9's regex directive entries (one per matching user
message, duplicating the quote) push the totals higher.

**What happens at the cap.**
- Step 1 picks b so that `window[b:] <= R_max + W_keep - region' - plan`.
  W_keep is a budget term, not a floor. When region' > R_max, the window
  pays: at 1.5M the formula allows about −17k, i.e. an empty window. The
  agent loses its working context, the thing W_keep exists to protect.
- If the implementer floors the window instead, gate check 4 ("≤ target
  + 5%") fails.
- §5.6 then retries once and falls back to Lean. Lean carries the same
  quotes, the same entries and the same check, so it fails too.
- Nothing is specified after that. Below the hard cap the old view
  presumably stays, C keeps growing, the hard cap blocks, the overflow
  retry fails, and the user sees an error.

That is a liveness failure inside the stated 1–2M horizon, triggered by
the protected items, which is exactly what priority 1 cares about.

**Fix:**
1. Split the budget into a **ledger** (user text + active entries, own cap
   ≈ 25–30k, overflow visible) and a **history region** (records and
   rollups, own cap).
2. Give W_keep a hard floor in step 1.
3. Add a final commit rule that always succeeds: over budget with a UI
   warning, protected items kept, rollups pushed to headline-only.
4. Re-run the arithmetic per model (m11).

User text is cheap (~16.5k at 1.5M, ~22k at 2M). The budget was simply
never sized for it.

### B2. Rollup and gate check 1 contradict each other

`ops_delta` is part of the record (§6.1). The rendered example in §6.2
shows ops lines inside `<record>`. A rolled-up record keeps "headline +
facts-card one-liners + pointer" (§6.7). Active decision and failed_approach
entries have no other home: the pinned-directive block holds pinned items
and directives with scope ≥ project only.

So the first rollup of any record with a still-active decision or
failure fails check 1. Every implementer will resolve this one of two
ways, and both break something:

| Resolution | What it breaks |
|---|---|
| Keep the ops lines in rolled-up records | The 120-token figure is wrong (feeds B1) |
| Re-render all active entries somewhere | §5.4 never says where, and the location decides the cache cost |

The cache-cheap location is **after the region and before the window**,
rebuilt each event. It is rewritten at w at every event, and that is
already paid, because the window behind it is rewritten anyway. A head
location would re-bill the whole region whenever an entry changes, which
is the C5 bug the debate fixed (`brain/debate-01-left.md:51`).

Supersede tombstones need the same decision: §6.1 says the old line stays
as a one-line tombstone, while §10.1 says it becomes one "at the next
rollup". The spec has to choose.

### B3. Recovery in autonomous runs is pull-only

**The workload.** Round 1 Q3 fixes the workload as interactive and
autonomous "equally". In an autonomous run one user message may be
followed by hundreds of calls.

**What the design does there.**
- §6.8 pushes at user messages only.
- §9 keeps mid-session cross-session push off.
- Once the first events have cut the run's early spans, anything that the
  narrative, the ops and the facts card all missed exists only in the
  store.
- The only way back is `recall` or `open`. §2 says models rarely call
  them, and §10.2 lists "recall-only recovery" as rejected.

**The stated reason for "user messages only" does not hold up.**
- **(a) It cuts both ways.** It is the unverified thinking/cache hazard
  (§13). But the plan block already adds non-tool-result text to every
  tool-result turn (§5.4), so if the hazard were real, the design would
  already pay it on every call.
- **(b) ROOT has partial evidence against it.** On Opus 5.5 at thinking
  high, a fork appended after a tool result in the middle of a run read
  39,329 of 51,491 tokens from the cache, which is everything the previous
  request had cached (`src/repos/pi-cached-compaction/docs/live-tests.md:145-157`).
  Line 43 says Claude keeps earlier thinking at full length. So there is no
  stripping-induced invalidation on that model. Caveat: that run went
  through the Claude Code bridge, n = 2.

**Fix: a mid-loop push whose trigger and placement keep it cheap and safe.**
- **Trigger:** exact match only. A path, test name, error line or command
  in the latest tool call or result matches material that is no longer
  verbatim in view: a demoted result, a rolled-up record's span, or an
  archived failed_approach.
- **Placement:** append the pointer and snippet **inside the tool_result
  content**. The harness already owns those bytes (the ingest envelope is
  written there), so no new block type appears in a tool-result turn.
- **Size:** ≤ 1 line + ≤ 300 tokens per push, inside the 4k resident cap.
  Demote to a pointer at the next event.
- **Cost:** written once at w, read at r.

Run the M19 test before relying on it.

### M1. Fork boundary marker and hindsight wording

**What PCC tested and found.**
- PCC's request design is what §2 calls "the safe request design". Its
  instruction (`src/repos/pi-cached-compaction/cached-request.ts:172-217`)
  quotes the first kept message, says how many messages are kept, and
  says: summarize "as if the conversation ended right there", and
  whatever comes after "has not happened as far as your summary knows".
- The leak test (`docs/live-tests.md:45-55`): the earlier wording, which
  only quoted the boundary and said "summarize only what came before",
  leaked 6/6 on Haiku 5.5. The models "often summarized the whole
  conversation anyway".

**What §6.4 does instead.**
- It replaces the quote with log ids. §6.2 never renders ids on verbatim
  window messages; only records, quotes and ops carry them. So the model
  has no anchor for b.
- It adds an explicit invitation to use the kept part ("use it to judge
  what in the span turned out to matter").

That is the pre-fix wording plus a stronger reason to look past the
boundary.

**What a leak costs here.** A record or op that describes kept-window work
as done is now **immutable** (records are never rewritten), and if it
produced an op, it is **protected**.

**Where the hindsight value comes from.** It is entirely the debate's
inference. Nothing measures it (DIGEST §2.5 lists hindsight nowhere).

**Fix:**
1. Render ids on harness-owned content: user text and tool_result text.
2. Keep PCC's quote + count anchor.
3. Make "hindsight" an arm whose cost is measured as a leak rate.

### M2. Fork output cap and thinking

The Pi cache warmer refuses to replay a request with a 1-token cap when
budget thinking is on. Its comment
(`src/repos/pi/packages/coding-agent/src/core/cache-warmer.ts:47-58`) says
the budget is derived from `max_tokens` and that Anthropic keys the
message cache on it.

§6.4 requires "same thinking settings" *and* sets "output cap 4× the
narrative budget + 2k". At S = 1.25k that is about 7k, far below a
high-effort thinking budget. Anthropic requires budget_tokens <
max_tokens, so the fork either:
- errors; or
- runs with a smaller budget, which is a cache-key change and a cold read
  at w of the whole prefix: ~125k units instead of ~5k.

On adaptive-thinking models the cap is shared by thinking and answer, so
long thinking produces "stops on length" → reject → retry → Lean, which
wastes two K and loses the narrative.

**Fix:**
- Use the main loop's max_tokens.
- Constrain length in the instruction.
- Put thinking output in K. That raises K from ≈ 50k to ≈ 90k units at 8k
  thinking tokens and n* from 44 to 60 calls (`arith.py`), so G = 50k
  stays.
- Log "stop on length" as its own failure class.

### M3. Op rejection and the output format

Step 3 drops any op whose src id does not exist or whose quote is not an
exact substring. Those are exactly the errors a model makes when it has
the right content and a slightly wrong locator, and M1 makes locators
harder to get right. The decision or failure then exists nowhere in view,
and the narrative was told to leave such items to the ops.

The JSON-in-chat format adds a whole-record failure mode on this user's
Windows workload. Every path has backslashes, every error string can hold
quotes, and one bad escape fails the parse of headline, narrative and ops
together.

**Fix:**
- Keep the op with `src = span range` and a visible `unverified` tag.
- Use a tag format parsed per field. Or define a `submit_record(headline,
  narrative, ops[])` tool from session start: tools never change, so the
  schema is cache-neutral, and providers validate tool arguments.

### M4. Demotion inside the kept window feeds the fork demoted text

**How the loss happens.** Step 4 runs "inside the kept window (same
rewrite)". Event j keeps [b_j, end) and demotes old large results in it.
At event j+1, [b_j, b_{j+1}) becomes the span. The fork is "built from the
exact bytes of the last request sent", which by then contain the
envelopes, not the results.

**What gets lost.** A value in the middle of a 10k-char result never
reaches any narrative:
- a migration's printed schema version;
- the one failing test among 300;
- a config key in a long file read.

The facts card records only that the file was read or the command run.
Only the side-model path (§6.5 item 4, "tool results as stored") sees the
full text, so the two paths silently differ in input. That also confounds
the E3 fork-versus-side comparison.

**Fix:** demote only what is being cut, or pass the fork the salient-line
extracts of everything demoted since the last event. Either way the
window that §0 calls "verbatim" stays verbatim.

### M5 and M6. User words: degradation, long messages, and a false prompt claim

**The debate withdrew a classifier.** The right brain withdrew its
standing/transient classifier because "the classifier adds the one error
that matters (filing a standing constraint as transient)"
(`brain/debate-01-right.md:44-52`).

**§5.5 rebuilds it as a regex.** Q_max degrades "non-directive" quotes,
and "directive" is decided by trigger words. The census puts short-message
user text at 11 tokens per call (`brain/left-01-research.md:129`), so
Q_max = 12k is reached at about 1,090 calls, inside the horizon. A
constraint phrased without a trigger word is then degraded, and gate
check 1 stops checking it once degraded.

**The fork prompt licenses the same loss.** It says "Do not restate the
user's messages: they are kept word for word". R2 (`R2-architectures.md:155,
399`) and DIGEST §2.5 / §3 item 4 make "delete the false retrievable line"
a rule, and this sentence is false for every degraded message.

**Long messages are a second hole.** Messages over 2k chars are the top
~10% by length and carry most user bytes; messages over 8k alone hold 67%.
They include:
- task specifications;
- reviewer feedback;
- multi-point instructions.

Their "digest" has no named author. If a model writes it, §6.10's "your
words … never pass through a model" is false. If code writes it with a
regex, constraints without trigger words are lost.

**Fix:**
- Budget user text separately and generously (it is cheap).
- Degrade only paste-shaped content.
- Auto-pin the first message of each task.
- Never tell a summarizer that something is kept unless the gate
  guarantees it.

### M7. The plan block

**Nobody writes it.** The narrative must not say "where things stand now
or what to do next; that lives in the plan block" (§6.4), yet §6.1 gives
the block no author and no update rule. The paper's per-turn plan
re-injection that left-01 adopted (`brain/left-01-research.md:334`) relies
on a model-written plan tool.

**What breaks if it goes stale.** If the model rarely updates it, the T
class (open tasks, current step) after a cut lives only in W_keep. Pi's
own summary has "Progress / Next Steps" sections, and the PCC prompt keeps
"In Progress" and "Next Steps". Levels removed both from the narrative
and put them in a block nobody maintains.

**It is also the hazard §13 forbids.** As text appended to every
tool-result turn, it is exactly the "non-tool-result content inside a
tool-result turn" that §13 uses to forbid mid-loop push. And it costs
≈ $3.75 per 1.5M session as uncached input (`cost.py`).

**Fix:**
- Make the plan a todo tool. Its calls and results sit in history, so it
  is append-only and cache-safe.
- Re-render the latest plan once per event at the end of the region.
- Let the narrative's last sentence state the outcome at the cut.
- Gate check: open_item entries are rendered.

### M8. Speculation: the gate tolerance and steering

**The gate tolerance.** At swap, the window holds everything since the
speculative cut, at least lead (8k) more than the target. Check 4 allows
5% (~3.3k at a 65k target), so every speculative result fails the gate.
If the implementer relaxes the check, the "inflation guard" is gone.

**Steering.** Under interactive steering (one user message per ~7.5
calls), P(at least one user message arrives during an 8-call lead) ≈ 0.66
(`cost.py`). The speculative fork never saw those messages. Its ops are
applied anyway. A decision the user just reversed becomes:
- a protected, active entry;
- input to the session-end extractor (§9 item 5), and through it a
  candidate for project memory.

**Speculation adds nothing here.** omp needs the lead because its
threshold is where blocking starts. In Levels, G is a soft cost trigger
with 66–123k of headroom below the hard cap (`cost.py`). Starting at G
with a fixed cut and swapping when ready gives the same no-stall property
without the lead, the "armed" state, or most discard rules.

### M9. The relief valve is per-call trimming

Step 2: "if neither is ready and C < hard cap: relief only (step 4), retry
at the next boundary". At each boundary while the summary is pending,
another result crosses the "older than 10 calls" line. Demoting it edits
the window at depth ≈ 10 calls, so every token after it (≥ 10k) is
re-billed at w, every boundary. That adds 12–19k units per call on top
of ≈ 10k for a normal call (r·C + w·g + o·O at C ≈ 110k), roughly
doubling or tripling per-call cost until the summary lands.

It buys nothing. Below the hard cap the context is allowed to be large;
G only marks when compaction becomes worth its cost.

**Fix:** remove relief below a high-water mark.

### M10. Stalls on resume and switch

Trigger 3 (resume with a cold cache) and trigger 4 (provider or model
switch) both run the side model *before the first request*. A 50–70k span
on a Haiku-class model takes on the order of 10–30 s [MEM, latency
unmeasured in ROOT]. The user is waiting, having just typed. §6.10 ("no
turn waits on a summary below the hard cap") and §0 ("so turns don't
stall") do not hold for these paths.

Pre-expiry does not cover them. It needs the process alive at minute 4 of
idle, and a closed app is the common case.

**Fix:** precompute at close or idle-exit, or at session open. If the
user beats it, the choice between waiting and sending cold is a
priority-2-versus-3 call for the user (§5 Q2). A cold send costs about
$0.42–0.84 at $5/M for C = 70–140k.

### M11. No keep-alive

**Pi's warmer** refreshes only when P(continuation) × missCost − warmCost
≥ $0.05, with P = 0.15 measured idle
(`src/repos/pi/packages/coding-agent/src/core/cache-warmer.ts:14-31`). R1
rated it "adapt" and DIGEST §2.4 carries the gate. §5.5 has neither.

**What a cold return costs.** At C = 100k it is 120k units (≈ $0.60); a
ping is 5k. The break-even is 24 pings ≈ 1.8 h of idle at a 5-min TTL.
For interactive use with 5–30 min breaks, a gated warmer beats
pre-expiry compaction on most breaks. PCC's author chose the 1 h tier for
the same reason (R1 PCC-add 3).

**Pre-expiry as written misfires.**
- C_post ≈ 69k is always ≥ 60k, so it fires on every idle period over
  4 min.
- When growth since the last event is small, it summarizes a tiny span,
  but the event still runs (the fork read and output; at the next request
  the window is written fresh) for almost no shrink.

**Fix:** add the warmer. Gate pre-expiry on growth ≥ G/2 and on an
expected-savings test.

### M12. Statistical power

**Power at the funded sample sizes** (`power.py`: exact McNemar,
two-sided α = 0.05, 4,000 simulated replications):

| per-arm n | true difference | power |
|---|---|---|
| 12 (U3) | 25 pts | 0.07–0.10 |
| 18 (F1, E2) | 25 pts | 0.24–0.27 |
| 24 (U1) | 25 pts | 0.36–0.47 |
| 24 | 15 pts | 0.15 |
| 42 (U1 + F1 pooled) | 25 pts | 0.67–0.83 |
| 42 | 15 pts | 0.34–0.43 |

**Why the decision table is biased.** It flips "keep the LLM narrative"
on "Lean within noise of Levels on every class". With four classes at
these powers, "within noise on every class" is the likely result even if
Levels is better by 15 points everywhere. So the plan, as written, is
biased toward the cheaper option by construction, not by evidence.

The same holds for "fork as default" (flip on "no gain") and "episode
snap" (flip on "< 20% relative difference").

**Fix:**
- Pre-register equivalence margins and say which way ties go.
- Pool classes for the narrative decision.
- Spend on plants rather than prefixes: plants are probes into one view,
  so they need no new view writes.

### M13. The eval regime

At 150–250k prefixes with G = 50k, each policy runs 2–4 events. K_full =
10 means no rollup, Q_max = 12k is not reached (that takes ~1.1M), R_max
never binds, and no merge happens. So the eval never exercises:
- B1 (region overflow);
- B2 (rollup versus gate);
- M5 (quote degradation);
- the advertisement-by-rollup loss, outside the synthetic probe.

Finalist 2 has no funded arm. Transcript replay cannot create a worker
split, so the plan cannot rank it at all.

**A cheap fix exists.** Replay the ~4 real 1–2M sessions (census:
`brain/left-01-research.md:130`) through each policy with the side model
writing records. Input is ~1.5M per session-policy, a few dollars at
Haiku prices. Probe at the end, then drop E6, which changes nothing in v1.

### M14. Confounds in the eval

**Plants match the detectors.**
- F1 plants built as "error, then a different command on the same target"
  are Lean's detector pattern (§8.2).
- U1 plants are likely to be written with "never" or "don't", which is
  the regex.
- At these prefix lengths both Levels and Lean keep every short user
  message verbatim, so U1 measures nothing between them.

**E2 is counterfactual on the wrong agent.** Its "faults" are actions the
*original* agent took under Claude Code's own compaction. For example, a
re-read after Claude Code's auto-compact counts as a fault under every
policy. R-C5 flagged this (`brain/left-01-research.md:570`).

**E2's stop gate is blind to its own class.** It can stop the paid eval
on "near-zero U1/F1 faults", but a U1 violation is visible to E2 only if
the user restated the directive. The common case, a violated constraint
nobody noticed, produces no signal.

### M15. Lean's detectors and the regex directive capture

**The detectors produce the protected-entry flood in B1.**
- The failed_approach detector fires on every red→green iteration of
  ordinary TDD.
- §9 item 2 makes every directive-pattern user message a directive entry,
  in **every** finalist, not only Lean.
- Both kinds are gate-protected and promotable.

**They also miss whole classes of failure:**
- abandonment after reading documentation (no error);
- wrong output with exit 0;
- switching from library A to library B (a different target);
- recognition more than 10 calls later;
- rejection by the user in the UI.

**Lean is empty in long turns.** Its headline and narrative come from
"end-of-turn reports", which do not exist inside a long autonomous turn,
so Lean is weakest exactly where events fire most.

### M16. Episodes

- **Lexical filtering drops directives.** The worker receives entries "by
  kind and BM25 on the brief". A user directive with no lexical overlap
  with the brief does not reach the worker.
- **The return is an unverified self-report.** Returns are typed but
  model-authored. "One owner per region" means the parent never checks
  them.
- **Lanes are missing.** There is no `decisions` or `env_facts` lane,
  although the Entry schema has both kinds.
- **There is no cache plan for the worker head.** If its head differs
  from the parent's bp1 bytes by one character, every episode pays a cold
  head write.
- **It cannot be ranked (M13).** Nothing in the eval plan can rank it.

### M17. Cross-session memory

ReasoningBank is the only cross-task retrieval control in the corpus: R4
lines 207 and 269 describe it as items from the most similar past task,
prepended to the task prompt, falling up to 6.6 points on coding. §9 uses
it to keep mid-session push off, yet its session-start block injects "top
matches of the first user message against project entries", the same
shape.

The design differs in that entries are typed and evidence-gated. But the
execution-contrast gate is satisfied by every red→green pair, so it admits
nearly everything a coding session produces, and DIGEST's "admit by
friction" (corrective, regression, subtle) is not implemented.

**Restatement promotion admits context-free quotes.** A quote like "no,
not that one, use the other" means nothing out of context. Such quotes
compete with real directives for a 4k block, and overflow pushes real
ones into "N more: search_history".

**Supersession across sessions is not wired.** The extractor reads only
this session's ops and headlines (§9 item 5), so it cannot supersede an
older project entry it never sees. The Octopus observer (DIGEST §2.8)
searches existing notes first.

**Fix:** see the table.

### M18. Branching

The log is called append-only and linear, yet §6.3 checks "the branch is
unchanged" and "cut entries … on the active branch". So branches exist,
but nothing in the view model is branch-scoped. A rewind or edit past an
event leaves:
- records describing abandoned work as history;
- protected entries (decisions, failed approaches) from the abandoned
  branch.

Those entries are also promotable to project memory. If the user's loop
will support edit-and-resend, this is a blocker; if not, say so in §1.

### M19. Untested provider claims

The debate's required E10-lite (`brain/debate-01-left.md:135`) is the
only place any of the cache-safety rules would be checked before the user
pays for them: plan-block tail, push-once, fork-after-tool-result, and the
first call after an event. It is missing from §12.

Provider risks that need that test [MEM, not in ROOT]:
- **DeepSeek:** thinking mode's handling of `reasoning_content` across
  user turns (if earlier-turn reasoning must be dropped, the prefix
  changes at every user turn).
- **OpenAI:** encrypted reasoning items that cannot cross providers.
- **Anthropic:** per-model differences in thinking preservation (§13
  already lists one).

A provider switch also has to strip these from the kept window, which
§5.5 trigger 4 does not mention.

### 2b. Short answers to the cache questions in the review brief

**Is §5.4 append-only between events?** Yes, apart from these leaks the
design does not close:
- a system prompt with any dynamic field (m10);
- the user changing thinking or effort mid-session (this invalidates
  message blocks, FU-A:94), which should be handled as a switch event;
- tool additions (m7);
- providers that drop earlier-turn reasoning (M19, [MEM]).

Pins and pushes are appends, so they are fine.

**Does the rolling breakpoint scheme stay within the 20-block lookback?**
Yes, if bp4 is re-placed on every request. Each call adds ~2–5 positions
(thinking, text, a tool_use run, a tool_result run, and plan text, which
sits after the breakpoint). The previous bp4 entry is therefore always
within reach. bp3 adds nothing in a tool loop except insurance against
one failed request.

The risky point is bp2 right after an event. It finds the previous bp2
entry only if record j is appended as separate block(s) and nothing
earlier changed. Any rollup, degradation or pin change means a fall back
to bp1, which K must count (m6). Automatic caching must be off (m4).

**Pin at the tail, then migrate.** Cache-safe. The migration is a head
change at an event, so that event re-bills the whole region (≈ 1.25 × R ≈
31k units). That should be counted in K, which assumes m = head. It is
not a correctness bug.

**Push appended once.** Cache-safe on Anthropic when the push is the last
block of the turn that bp4 covers, and automatically safe on OpenAI and
DeepSeek.

**Plan block after the last breakpoint.** Cache-safe on Opus 5.5 by the
PCC mid-run evidence (B3), and billed at 1.0 because it is never cached.
Its problems are semantic (M7), not cache.

**Extended thinking across events and pushes.**
- Events drop the span's thinking blocks along with the span, which is
  allowed.
- Thinking blocks in the kept window stay signed and untouched.
- Because Opus 5.5 keeps earlier thinking in context, those blocks count
  in C and in g (m9).
- The store holds only the "summarized" display text (Pi defaults display
  to summarized, `src/repos/pi/packages/ai/src/api/anthropic-messages.ts:1287-1291`),
  so the side model never sees the reasoning.
- A provider switch must strip these blocks from the kept window (M19).
- The fork's budget coupling is M2.

**Can the fork's prefix proof pass when it appends an instruction after a
tool result?**
- Yes, as a byte check. The fork is the last request's bytes plus
  appended text, and PCC measured full reuse of the previously cached
  prefix for exactly this shape: Haiku 5.5 direct 77%, Opus 5.5 at
  thinking high through the bridge 76% (`live-tests.md:145-157`).
- The weakness is the proof's *scope*. It must cover every field that is
  in the cache key, not only `messages`: `thinking` (budget, display),
  `output_config.effort`, `tool_choice`, and any provider-specific
  trailing configuration item. On budget-thinking models the budget is
  derived from `max_tokens`, so §6.4's output cap changes the key (M2).
- The event fires *after* new tool results arrive, so "the last request
  sent" does not contain them. The fork must either omit them (less
  hindsight) or send the next request plus the instruction (cached only
  up to the previous bp4, which costs the same). §6.4 should say which.

## 3. What I would cut or simplify

The defensible core is narrow:
- a lossless log with exact search;
- verbatim user text;
- append-only history records written from source (no summary of a
  summary);
- protected entries in a ledger;
- a growth trigger near the EOQ interval;
- a deterministic gate;
- a no-model fallback.

Most of the rest is either unmeasured or coupled to something fragile.

| Component | Verdict | Why |
|---|---|---|
| **Warm fork as default writer** | Cut to an E3 arm. Ship side-model-with-look-ahead first. | Cost difference ≈ 2% of the session (left Q3: break-even k* 3.5–5). It carries most of the coupling: prefix proof, thinking settings (M2), tool-call risk with tools enabled, JSON in a live context (M3), demotion blindness (M4), the departure from the measured marker (M1), and it is useless on a cold cache. Its only argument, hindsight, is unmeasured and conflicts with the anti-leak wording. |
| **Speculation lead and armed-result logic** | Cut. Start the background job at G with a fixed cut and swap when it is ready. | G is soft, with 66–123k of headroom (M8). The lead only adds a discard path, gate conflicts and stale ops. |
| **Relief path below the hard cap** | Cut (M9). | It is per-call trimming that buys nothing. |
| **Pre-expiry compaction** | Replace with Pi's cost-gated keep-alive, plus compaction at app close. | M11. |
| **Levels + Episodes as a finalist** | Demote to a v2 experiment. | No eval arm, not replayable (M13), and three spec holes (M16). The single-thread constraint is already met by Levels. |
| **1 h TTL option** | Defer until E4 data exists; decide per session. | A mid-session tier change costs a full 2× rewrite (m5). |
| **LLM merge past 2M** | Cut. Replace with a visible over-budget state. | It cannot relieve the parts that grow (m6), and 2M+ is "rare". |
| **Session-start first-message matches** | Cut, or put behind a flag. | It is the ReasoningBank shape (M17). |
| **Entry schema** | Cut `veracity` and `last_verified`. Treat `scope: global` as UI-only. Drop hashes from rendered cards. | Never used (m13). |
| **JSON output** | Replace with tagged sections or a static tool. | M3. |
| **Per-call plan block** | Replace with a todo tool in history plus one re-render per event. | M7. |

**Is there a simpler design that meets the same constraints?**

- **Lean alone: no, not as specified.** It is empty in autonomous spans
  and its detectors flood the ledger (M15). With interstitial assistant
  narration and deduplicated detectors it becomes a credible v1. It must
  be built first anyway, as the fallback.
- **Pi plus store, quotes and push, on the EOQ trigger ("Pi-EOQ"): a
  real competitor the plan never tests.** It is far simpler: no ops, no
  ledger gate, no rollup arithmetic, no region budget. It costs ≈ 10% more
  (`cost.py`: $87 against $79 at the same C_post). Its known weakness,
  summary-of-summary compounding over ~30 rewrites, is an argument, not a
  measurement. The eval's "plain Pi" reference lacks the store, quotes
  and push, so it measures the safety nets and the structure *together*
  and cannot show whether Levels' region and ops machinery is worth its
  complexity.

**Recommendations:**
- Replace "plain Pi" in E3 with Pi-EOQ.
- Build order: substrate (log, index, ingest envelopes, quotes ledger,
  push, warmer, gate checks 2/3/5) → Lean view → side-model records. Add
  ops and the fork only if E3 at 1–2M shows a gain over Pi-EOQ and Lean.

## 4. Claims stated more strongly than the evidence allows

**§0 and the evidence base**
1. **§0 "every mechanism here is verified in some source's code".** §4.2
   itself lists five pieces as "entirely new relative to the corpus":
   hindsight records, harness-applied ops, the commit gate, the EOQ
   trigger and the fault metric. None has a source implementation.
2. **§2 "Settled: models rarely call recall tools (36/64), so recovery
   must be pushed".** The left brain's own reading is "confounded … the
   stable reading is 'no evidence either way'"
   (`brain/left-01-research.md:177`). The paper's stub offered "re-read /
   re-run" instead. Push may still be right, but this is not settled
   evidence.
3. **§2 "pi-cached-compaction's … `<kept-start>` marker [is] the safe
   request design".** §6.4 does not use it and inverts its key sentence
   (M1).

**Cost (§3, §6.8)**

4. **§3 table "$70".** It assumes C_post = 50k, but the design's own
   budgets give ≈ 69k (≈ $79), and the B1-corrected region gives ≈ 86k (≈
   $88). The advantage over window-fullness@200k is 1.09–1.14×, not
   1.17×. The append-only region itself is worth ≈ 10% against a head
   rewrite at the same interval (m1).
5. **§3 "On the user's own sessions g ≈ 1k tokens/call".** That figure
   excludes hidden reasoning, which Claude keeps in context (m9).
6. **§6.8 "≈12× cheaper".** It is ≈ 10× against the right baseline and ≈
   6–7× for pushes that live 10 calls (m3).

**Budget and safety claims (§6.7, §6.10, §10.3)**

7. **§6.7 "The rollup alone covers the 1–2M horizon".** False once quotes,
   active entries and cards are counted (B1).
8. **§6.10 "No turn waits on a summary below the hard cap" and §0 "turns
   don't stall".** Resume and switch both wait (M10).
9. **§6.10 "Your words and pins never pass through a model".** It depends
   on who writes the >2k-char digest, which is unspecified. It is false
   for messages degraded at Q_max, whose one-liners are then all the model
   sees (M5, M6).
10. **§6.10 "Decisions and failures live in entries that change only by
    an explicit, cited supersede".** Ops that fail verification are
    dropped, and never become entries (M3). Speculative ops are applied
    without the steering that followed (M8).
11. **§10.3 "the narrative is … never the carrier of user words … or of
    decisions/failures".** After degradation (M5) and op rejection (M3),
    the narrative or nothing is the carrier.

**Provider and cache claims (§5.4)**

12. **§5.4 "bp3/bp4 roll forward each call and stay within the 20-block
    lookback".** True only under the three conditions in m4.
13. **§5.4 OpenAI / DeepSeek "loses at most one cache granule".** This is
    [MEM] and untested. DeepSeek's thinking mode may change the prefix at
    every user turn (M19).

**Lean, memory and the eval (§8, §9, §11, §12)**

14. **§8.1 End-of-turn reports "already are full-context summaries written
    at the time".** They are written for the user, not for a successor.
    They do not exist inside long autonomous turns, and no evidence says
    they carry decisions or failures (M15).
15. **§9 The extractor "avoids omp's failure where only ~0.4% … reaches
    extraction".** It avoids the truncation, but FU-B (c) also asked for
    the session's compaction summaries as input and for chunked
    map-reduce. The extractor reads headlines and ops only, never the
    narratives, so it inherits every op the summarizer missed.
16. **§11 remark 3 "Levels keeps the property (… no stalls)".** See item 8.
17. **§12 "Below ~25-point differences the result is 'no difference
    detected'".** Even *at* 25 points, per-class power is 7–47% (M12).
    The honest statement is that per-class results are uninformative and
    pooled results resolve ~25 points at best.
18. **§12 E2 as a free "fault" measurement.** It is counterfactual on the
    original agent and blind to unnoticed U1 violations (M14).

## 5. Questions only the user can answer

1. **Tie default.** At the funded sample sizes, E3 will most likely not
   separate Lean, Levels and Pi-EOQ. If it does not, which ships: the
   simplest (Lean or Pi-EOQ) or the hedge (Levels)? Or will you fund ~3×
   more plants, about +$60–80, so ties resolve at ~15 points?
2. **Resume and switch.** When a session reopens cold, or you switch
   provider or model, may your first turn wait ~10–30 s for compaction?
   Or should it send uncompacted (≈ $0.4–0.8 per resume at Opus prices)
   and compact in the background? This is your priority 2 against
   priority 3.
3. **Rewind and edit-and-resend.** Will the loop let you rewind or edit
   earlier messages? If yes, branch-scoped views (M18) are a blocker.
4. **User text in view.** Should user text ever be degraded inside the
   2M horizon? Keeping all non-paste user text verbatim costs ≈ 16.5k
   tokens at 1.5M and ≈ 22k at 2M (census). Is that acceptable as a
   separate budget?
5. **Main-loop models.** Which models and thinking modes will the main
   loop actually run: budget thinking or adaptive, and will any have a
   128k window? Fork feasibility (M2) and G per model (m11) depend on it.
6. **Promotion confirmation.** Is one UI confirmation per promoted
   cross-session entry acceptable, instead of automatic promotion by
   restatement? Do you want the previous session's end state injected by
   default when you open the same project?
7. **Episodes.** Do you require a worker finalist now, knowing it cannot
   be ranked by replay within $150? Or is it a v2 experiment after Levels
   or Lean ships?
8. **Secrets.** Should the store redact secrets at ingest (a deliberate
   exception to "lossless") or keep them and mark them never-push and
   never-index?
9. **Writer.** Is a frontier-written narrative (the fork, Opus) a
   preference in itself, or is a cheaper side model acceptable as the
   default if E3 cannot tell them apart?
10. **Autonomous recovery.** May the harness inject exact-match recall
    snippets inside tool results during autonomous runs (B3)? It is a
    change to what the model sees from its own tools, labelled as harness
    content.
