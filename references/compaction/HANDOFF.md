# SOTA compaction research — handoff log

**Read this first if you are picking this work up in a new session or account.**
It is kept current by the orchestrating agent (Opus 5.5) after every step. The
newest state is in "Status" and "Next steps"; history is in "Log".

`references/` is git-ignored (`.git/info/exclude`), so nothing here is
committed. Everything lives on disk at
`C:\Users\dashi\Documents\daemon-v2\references\compaction\`.

## Goal (the user's request, 2026-10-29)

Research the 18 curated links (below), focusing on compaction, and produce a
state-of-the-art compaction method for **our own coding-agent harness**:
either a new method, the best existing one, or a base method plus additions
(hybrids), exploring the full cross product
**{RLM, Snapcompact, exe.dev/Shelley, headlong, sliding window, Pi, Slate
episodes, …} × {base, hybrid, entirely new}**, keeping only combinations whose
parts do not work against each other ("nothing counterproductive").
Doubt every claim (curated ≠ true), but do not dismiss interesting ideas
without a test. Think about the whole architecture (e.g. RLM changes what
compaction even means), not just a summarize step. Ignore non-compaction noise
unless it affects compaction.

The user's three curated remarks, to be **treated as hypotheses**:
1. "OptMem on release was very similar to one of the implementations I tested
   for Slate last year."
2. "The issue with hierarchy pruning is that it's really easy to drop very
   important old text. I'm going to bet though that models have gotten good
   enough at evaluating text value so this isn't an issue anymore."
3. "Generally sliding window or rolling compression of some sort is the least
   bottlenecking from what I've seen."

## Team and roles (user's instructions)

- User's ranking: Opus 5.5 > GPT-6.1 Sol = GPT-6.1 Terra > Haiku 5.5 = GPT-6
  Luna. **Never use reasoning effort below high.**
- Codex is out (2026-10-29: account rejects gpt-6.1-*; user: "codex is over,
  use your own models"). Lineup agreed in grilling round 1:
  - **Opus 5.5 xhigh** (orchestrator, curator, "right brain", creative search).
  - **Sonnet 5.5 xhigh** = "left brain" (Sol stand-in): does its own
    independent research first, then debates with Opus in rounds.
  - **Sonnet 5.5 high** = middleman reviewer (Terra stand-in): verifies
    explorer citations, sends explorers back for gaps, writes verified digest.
  - **Haiku 5.5 high** = explorers (one or two sources each).
  - **Opus 5.5** one-shot adversarial review of the final pick (approved).
- Use Matt Pocock skills; grilling (`mattpocock-skills:grilling`) is used to
  pin down goals: rounds of numbered questions with recommendations.

## Decisions (grilling)

Round 1 (answered 2026-10-29):
1. **Target**: a native agent loop we own (architecture changes allowed).
   No such loop exists yet (checked: archive/workspace-harness "kernel" is
   Daemon's workspace kernel, not an LLM loop).
2. **Ranking of "SOTA"**: (1) long-horizon task success with no silent loss of
   critical old info, (2) $ cost incl. prompt-cache hits, (3) no user-visible
   stalls, (4) robustness across models + simplicity.
3. **Workload**: interactive steering and autonomous long runs, **equally**.
   User idea: one shared base plus a "long-running switch" that adds/removes
   parts (or the base serves interactive and the switch toggles). Open: who
   flips it, and how (round 2).
4. **Models**: frontier API models with prompt caching (Anthropic, OpenAI,
   DeepSeek), provider switching allowed; text-only path must always work;
   vision compression (Snapcompact) optional, never required.
5. **Budget**: cheap side-model calls in the background, local disk archive,
   local search index (BM25/local embeddings) — all allowed. No external
   services.
6. **Recoverability**: "lossy view, lossless store" is a hard requirement.
7. **No stop-the-world compaction**: NOT a requirement, but think it through
   hard.
8. **Deliverable**: method-space map (base × hybrid × new); 2–4 fully
   specified finalists (algorithms, prompts, data structures, cache layout);
   "nothing counterproductive" interaction check; eval plan. Design only, no
   code. Lives in `references/compaction/DESIGN.md` + a private Artifact page.
9. **Lineup**: as above; Opus adversarial review approved.

Round 2 (answered 2026-10-29, session 2; questions with recommendations
are listed under "Status"):
1. Long-run switch: the recommendation (automatic from measured pressure,
   engage-only within a session, user override both ways) is fine, but it
   is **only an idea, not a requirement**; the design may do otherwise.
2. User text verbatim forever, big pastes → pointer + digest: fine, but
   **a better alternative is welcome**.
3. Daemon UI shows what was compacted; pins and expand: **yes**.
4. Finalists may need worker threads/sub-calls if one finalist works in a
   plain single-thread loop: **yes**.
5. Horizon: **1M–2M cumulative tokens is the common long case; 2M+ is
   rare**. Evaluate mainly at 1–2M, with a few runs beyond 2M.
6. Working-set budget well under the window, per model: **yes**.
7. **Cross-session memory is needed** (changed from "by-product only").
   The mechanism is open: searching past sessions, explicitly saved
   memories, or something else; the design must propose one.
8. Eval may replay local Claude Code + Codex transcripts (local, scrubbed):
   **yes**.
9. Language-agnostic design, Python eval prototype: **yes**.
10. Provider-native compaction as an optional accelerator only: **yes**.

## Sources

| # | Source | Local copy | Report |
| --- | --- | --- | --- |
| 1 | earendil.com/posts/compaction-in-pi | src/web/earendil-compaction-in-pi.md (+ src/web/pi-docs-compaction.md, src/repos/pi) | reports/E01-pi.md |
| 2 | randomlabs.ai/blog/slate | src/web/randomlabs-slate.md (Opus digest; page is JS-rendered) + src/npm/randomlabs-slatecli-0.0.32 (old sliding-window agent) | reports/E15-slate.md |
| 3 | stencil.so/blog/snapcompact | src/web/stencil-snapcompact.md + src/repos/oh-my-pi/packages/snapcompact | reports/E04-snapcompact.md |
| 4 | github laude-institute/headlong | src/repos/headlong | reports/E07-headlong.md |
| 5 | blog.exe.dev/compaction | src/web/exedev-compaction.md (+ expensively-quadratic, topology) | reports/E05-exedev-pinecone.md |
| 6 | github PrimeIntellect-ai/prime-agent | src/repos/prime-agent | reports/E08-prime-agent.md |
| 7 | github 1jehuang/jcode | src/repos/jcode | reports/E09-jcode.md |
| 8 | github nicobailon/pi-cached-compaction | src/repos/pi-cached-compaction | reports/E02-pi-extensions.md |
| 9 | github can1357/oh-my-pi | src/repos/oh-my-pi | reports/E03-oh-my-pi.md |
| 10 | github aayoawoyemi/Ori-Mnemos | src/repos/Ori-Mnemos | reports/E10-ori-mnemos.md |
| 11 | docs.pinecone.io/guides/nexus/how-it-works | src/web/pinecone-nexus.md | reports/E05-exedev-pinecone.md |
| 12 | github miuuyy/Octopus-SI-OS | src/repos/Octopus-SI-OS (checkout needed core.longpaths) | reports/E11-octopus.md |
| 13 | arxiv.org/pdf/2609.20804 | src/paper/2609.20804.md (+ abs) | reports/E06-harness-paper.md |
| 14 | github ericjuta/omp-optchat | src/repos/omp-optchat | reports/E02-pi-extensions.md |
| 15 | github deepseek-ai/deepseek-harness | src/repos/deepseek-harness | reports/E12-deepseek-harness.md |
| 16 | github unreallabsai/unreal-agent | src/repos/unreal-agent | reports/E14-unreal-uniichat.md |
| 17 | github exoharness/exo | src/repos/exo | reports/E13-exo.md |
| 18 | github VictorTaelin/uniichat | src/repos/uniichat | reports/E14-unreal-uniichat.md |
| 19 | github google-research/harness2 (added by the user 2026-10-29, second account) | src/repos/harness2 (HEAD 1cfe254e, 2026-10-13) + src/paper/2610.14224.md (+ -abs.md, PDF) | reports/E16-harness2.md |

Extra papers cited by Snapcompact: src/paper/2510.18234-abs.md (DeepSeek-OCR),
src/paper/2602.22918-abs.md. Repos are shallow clones fetched 2026-10-29.

Local eval corpus (for the eval plan; user decision pending on use): 285 Claude
Code transcripts (1.4 GB, 33 over 5 MB) in `~/.claude/projects`, 736 Codex
sessions (4.2 GB) in `~/.codex/sessions`.

## File map

- `brief.md` — the shared explorer brief (rules + 10-section report format).
- `reports/E##-*.md` — Haiku explorer reports (maps, not verified evidence).
- `reviews/` — Sonnet middleman verification + digest (not started).
- `brain/` — left-brain (Sonnet xhigh) and right-brain (Opus) notes, debate
  rounds (not started).
- `DESIGN.md` — final deliverable (not started).
- Converter scripts used for fetching live in the session scratchpad
  (html2text.py, pdf2text.py: stdlib HTML→text, PyMuPDF PDF→text); trivially
  re-creatable.

Explorer launch recipe (Agent tool, `subagent_type: general-purpose`,
`model: haiku`, `effort: high`): "You are explorer E##. ROOT =
C:\Users\dashi\Documents\daemon-v2\references\compaction. First read
ROOT\brief.md and follow it exactly… Your source: … Specific questions: …
Write the full report to ROOT\reports\E##-name.md… Final reply: only the
report path and the 5–10 most important findings, one line each with a
citation."

## Checkpoint 2026-10-29 (usage limit hit at 92% of the 5h window; resets 05:10)

- **Done**: sources downloaded; grilling round 1 answered; round 2 asked
  (unanswered); 12 of 15 explorer reports written (E01, E02, E04–E07,
  E09–E12, E14, E15); early findings summarized below.
- **E08 prime-agent landed** (reports/E08-prime-agent.md): RLM is only
  partly real: no prompt-as-variable; "sub-call" = full child session via
  rlm.spawn, results back via rlm.collect (≤65,536 chars); max depth 2, no
  fan-out cap. Compaction = Pi-style one summary, ~20k verbatim tail, trigger
  95%; summarizer never sees tool results. No evals.
- **Possibly in flight when work stopped**: explorers E03 (oh-my-pi core),
  E13 (exo); left brain → `brain/left-01-research.md`
  (appends as it goes). On resume: check which of `reports/E03-*`, `E08-*`,
  `E13-*` exist; relaunch missing ones with the recipe in "File map" (their
  original prompts' specific questions are summarized in the source table
  rows). Check `brain/left-01-research.md` for completeness; if partial,
  resume the left brain with its file as the starting point.
- **Next**: get round 2 answers → Sonnet middleman review of all reports
  into `reviews/` (verify citations, fill gaps, cross-source digest) → Opus
  right-brain notes `brain/right-01-*.md` → debate rounds with the left
  brain → method-space map + finalists → Opus adversarial review →
  `DESIGN.md` + Artifact.
- **Open questions**: round 2 Q1–Q10 below. Design threads to pursue noted
  so far: cache-aware stepwise window (Slate CLI 23-entry jumps);
  summarize-in-place on the warm cache (pi-cached-compaction,
  deepseek-harness); harness-pushed recall (models don't call recall tools,
  E06); plan re-injected outside history (E06); temporal multi-resolution
  cover (OptMem/uniichat tree) vs the "drops important old text" risk;
  head/tail + pointer + hash for big tool output (unreal, Octopus).
- **Files touched**: everything under `references/compaction/` (git-ignored):
  `brief.md`, `HANDOFF.md`, `src/**` (downloads), `reports/E##-*.md`
  (written by explorers). Memory: `memory/compaction-research.md` (new),
  `memory/multi-model-audit.md` (codex out, new ranking), `memory/MEMORY.md`
  (pointer). No tracked repo files changed; branch `daemon/theme-packs`
  untouched.

## Checkpoint 2026-10-29, session 2 continued (after the usage stop)

- **Debate round 1 closed, converged** (`brain/debate-01-left.md`; left's
  self-corrections in `brain/left-01-research.md` §10). Accepted by both:
  P1 append-only narrative (amended: state/history split, appended
  supersede tombstones, headline at birth, code-owned provenance, segment
  size a parameter); P2 fork only when warm + prefix proven, side model
  when cold/resume/consolidation, compact-on-resume before the first
  request; P3 budget-triggered consolidation (code-only rollup suffices to
  ~1.5–2M; LLM merge only a safety valve); P4 push appended once, at
  user-message boundaries only (mid-loop deferred pending a provider
  test); P5 deterministic gate tightened (verbatim presence in the view,
  exact-substring quotes, pointer ranges, size, tool-pair integrity); P6
  narrow form only, off by default (directive overflow + exact-match
  failure pointers). Left's corrections accepted: r = 0.05 on Opus 5.5
  (EOQ n* = 50 calls = the 50k→100k cycle; EOQ 2.8× cheaper than
  fill-1M, 1.17× vs fill-200k; summarizer ≈2% of session cost); **layout
  bug in both brains**: a ledger before the summaries, rebuilt every event,
  re-bills the whole region → one chronological append-only region after
  a stable head, pins in a small head block; blocks token-sized and
  episode-snapped (grid subsumed by event batching).
- **Finalists agreed**: (1) **Levels** (merged A+B+F1/F2, single thread),
  (2) **Levels + Episodes** (workers for long autonomous runs),
  (3) **Lean** (same stack, no LLM narrative; also the mechanical
  fallback and the control for remark 3). Controls: plain Pi, D notes.
  Upgrade path: C's adaptive policy (log faults from v1).
- Eval budget plan ($146) in `brain/debate-01-left.md` Q6.
- **`DESIGN.md` draft v1 written** (§0 one-page answer; §3 cost physics;
  §4 method-space map; §5 shared substrate; §6 Levels fully specified incl.
  data structures, rendering, event procedure, fork prompt verbatim,
  side-model path, deterministic gate, consolidation, pushed recall,
  tools; §7 Levels + Episodes; §8 Lean; §9 cross-session memory; §10
  interaction check + fault metric; §11 remarks; §12 eval plan + decision
  table; §13 open items).
- **Opus adversarial review running** (xhigh) → `reviews/ADVERSARIAL.md`.
  If cut off: relaunch with the same brief (attack cache correctness per
  provider, silent-loss paths, arithmetic, stalls, simplicity,
  cross-session memory, eval power, constraint omissions).
- **Adversarial review landed** (`reviews/ADVERSARIAL.md`: 3 blockers, 19
  majors, 18 minors, arithmetic re-derived). Blockers: B1 region budget
  infeasible once quotes + active entries + cards are counted (≈42k at
  1.5M vs R_max 25k; no W_keep floor; no terminating commit path); B2
  rollup removes active entries the gate requires; B3 autonomous runs get
  pull-only recovery. Accepted for v2 (orchestrator decision): split
  budgets (user text ~25k, history, active-entries ledger after the
  region, W_keep floor, always-succeeding last-resort commit); default
  writer = side model from the store with look-ahead, fork demoted to an
  eval arm with PCC's anti-leak wording; tagged-section output, unverified
  ops kept; no demotion inside the kept window; no quote degradation (only
  pastes by code); plan = todo tool in history re-rendered per event; no
  speculation lead, no relief path, no 2M merge; Pi cost-gated keep-alive;
  resume compacts at app close / session open; mid-loop exact-match push
  inside tool_result content (after E10-lite); branch-scoped views;
  cross-session: no first-message matches, UI-confirmed promotion,
  regression-only execution evidence, extractor supersedes; Episodes →
  v2 experiment; new finalist **Pi-EOQ** (simpler competitor); eval: TOST
  + tie default, end-to-end 1–2M replays with the side model, naturalistic
  plants, E10-lite per provider as step 0, E6 dropped. 10 user questions
  in ADVERSARIAL §5.
- **DESIGN.md v2 written** (all 40 review findings mapped to fixes in §14;
  finalists Levels / Lean / Pi-EOQ; Episodes → v2; side-model writer
  default, fork an eval arm; instant Lean record at hard cap and on
  resume; nine user questions in §13 with recommended answers).
- **Artifact published (private)**: https://claude.ai/artifact/SeoMBExhDiqk7AzYBjwXZY
  ("Levels Compaction Design"). Source HTML was in session 2's scratchpad;
  to update from another session, `read` the URL and republish with `url`.
- ~~Waiting on the user: DESIGN.md §13 Q1–Q9~~ answered in round 3 (below).

## Checkpoint 2026-10-29, round 3 answered → DESIGN v2.1

- **Round-3 answers** (user, verbatim in substance): Q1 "I'll decide"
  (after results); Q2 rewind yes; Q3 unsure, "if it takes a few minutes
  im fine", doubts a code-built record → turn waits for the model record
  up to T_wait = 3 min, Lean only on timeout / failure / "continue now";
  Q4 "free models with providers"; Q5 end-state injection off until eval;
  Q6 mark and keep; Q7 cheap models have caught up (Haiku 5.5 as the
  example) → default writer DeepSeek V4.1 Flash, eval compares DeepSeek /
  MiMo v2.6 Flash / Gemini 3.8 Flash / Haiku 5.5; Q8 "maybe", asked what
  labelled snippets are → example added to §6.8, off by default, on per
  provider only on E0 + eval evidence; Q9 "do with what u have" → the
  four sources are NOT fetched, listed as gaps.
- **User asked**: can the eval run on their `pi-antigravity` plugin with
  Gemini 3.8 Flash, "opencode 4.1 flash" (read as DeepSeek V4.1 Flash on
  OpenCode Go) or MiMo v2.6 Flash. **Yes**: found `pi-antigravity` in
  `~/.pi/agent/npm/node_modules/pi-antigravity` (quota-backed, reports
  `cachedContentTokenCount`); `mimo-v2.6-flash` and `deepseek-v4.1-flash`
  are `opencode-go` models in `~/.pi/agent/models-store.json` (r = 0.02,
  no write charge, 1M windows). Pi default model = antigravity
  gemini-3.8-flash. Never read auth.json / antigravity-accounts.json
  (tokens).
- **DESIGN.md v2.1**: §1 constraint (main loop on free flash models);
  new §3.1 model profiles (the $ optimum moves to G ≈ 100k; quota on
  Antigravity; quality is the binding constraint → hard cap gets Q_knee);
  §5.4 adapter rule 5 covers Antigravity and OpenCode Go; §5.5 hard cap
  min(0.8×window, 200k, Q_knee), T_wait, wait rule; §6.3 step 4; §6.4
  writer; §6.8 example + off by default; §12 rewritten for free models
  (driver → Node bridge on Pi's SDK model registry with pi-antigravity;
  E-knee sweep; 40 prefixes × 10 plants per policy; live runs as Pi
  extensions via the `context` / `session_before_compact` hooks; ~500M
  tokens, ≈$30–50 at flash list price or days of quota; privacy caveat);
  §13 is now a decision table; §15 gaps.
- **Power** (scripts `eval/power/power2.py`, `mdd.py`, cluster-robust):
  6×7 plants → 10 pts 0.17, tie 0.08; 20×10 → 0.72 / 0.65; 40×10 → 0.95 /
  0.95.
- **SOURCES.md** written: per-source what it does / taken / not taken,
  plus a design-part → source map.
- **Artifact republished** (version 2, same URL) with model profiles, the
  new eval plan, a sources table and the decisions. Source HTML is in
  session 2's scratchpad (`levels-compaction.html`).
- **Follow-up (user, same day)**: weak models are the better stress test;
  DeepSeek V4.1 Flash counts as near-frontier, Gemini 3.8 Flash as the
  weak model → both run the full 40-prefix eval (Sonnet 5.5 subset
  dropped; MiMo subset only); uncompacted baseline per model separates
  model limits from compaction loss; ~700–800M tokens. **Privacy
  approved**: scrubbed transcripts may go to Google and OpenCode Go.
  Artifact version 3.
- **Small batches** (user unsure the Antigravity quota holds): DESIGN §12
  "Small batches": batch 0 measures quota per call; writer load on
  DeepSeek/OpenCode Go; resumable per-cell results file; whole prefixes ×
  3 policies per batch; stop at first 429 or 25% quota left; looks at
  10/20/30/40 prefixes with alpha spending, early stop if clear. Artifact
  version 4.
- **Load follows quota** (user): writer ranking Haiku = DeepSeek > Gemini
  > MiMo; most usage on Gemini; DeepSeek is the free plan; Haiku only if
  ≤5% of a 5h Claude window. → Gemini writes main-run records + probes
  all 40 prefixes; DeepSeek probes ~20 + writer arm on 10; Haiku writer
  arm capped (one measured call first); MiMo dropped. Default writer for
  the product stays DeepSeek unless Gemini is within the margin. Gemini
  ≈ 490M tokens, DeepSeek ≈ 200M. Artifact version 5.
- **Usage readers checked** (2026-10-29): Claude plan via the app's
  get_usage tool (5h 53%, weekly 21% at check time; whole percents);
  Antigravity via pi-antigravity's quota lookup (remainingFraction +
  resetTime per bucket); DeepSeek = `opencode/deepseek-v4.1-flash-free`
  (OpenCode free tier, also `mimo-v2.6-flash-free`): one test call via
  `opencode run --agent plan -m "opencode/deepseek-v4.1-flash-free#high"`
  answered OK; `opencode stats --days 0 --models --cost --json` gives
  per-model tokens (8,321 in incl. ~8k OpenCode agent prompt, 1,792
  cache read, 3 out) and cost $0. No remaining-allowance figure found;
  `opencode api` paths return the web UI (Git Bash needs
  MSYS_NO_PATHCONV=1 for /paths). Eval driver should call the model
  directly, not via `opencode run`.
- **Correction (same day)**: the free tier only accepts requests from
  OpenCode itself (`opencode-pi` source, `~/.pi/agent/npm/node_modules/
  opencode-pi/src/index.ts` ~l.1712: the gateway rejects requests with no
  tools: "OpenCode's free tier can only be used from within OpenCode").
  So direct calls to the free models are out; do not spoof OpenCode
  requests. Through Pi (`opencode-pi`, provider `opencode-cli`) is worse:
  it still runs `opencode run`, adds bridge instructions, flattens the
  conversation into one prompt per turn (no cache structure) and
  estimates usage. A bare custom OpenCode agent (`.opencode/agents/
  bare.md`, deny-all + read:ask, one-line body) hung and timed out at
  180 s in `opencode run`; unresolved. Options: accept ~8k overhead per
  call (mostly cacheable), or pay per token for Zen/Go via its API.
- **Haiku route tested**: `claude -p --model haiku --system-prompt "…"
  --tools "" --strict-mcp-config --no-session-persistence --output-format
  json` (prompt on stdin) → answered OK; usage exact per call (2 input +
  1,064 cache write at 1 h TTL, 4 out, $0.000215 equivalent; model
  claude-haiku-5-5). ~1k residual overhead of unknown origin vs OpenCode's
  ~8k; our prompt IS the system prompt. `--bare` needs ANTHROPIC_API_KEY,
  so it is not usable on the plan. Fine for the writer role (one message,
  no tools).
- **OpenCode dropped** (user). Eval models: Gemini 3.8 Flash (main
  writer + all probes) and Haiku 5.5 (writer arm, ≤5% of a 5h window).
  Default writer → Gemini. Candidate strong reader: Claude Sonnet 4.6 via
  Antigravity's separate Claude/GPT pool (100% unused; quota not
  measured).
- **Batch 0 run** (`eval/usage-map/`): Antigravity quota read via Pi RPC
  (`pi --mode rpc`, prompt "/antigravity.usage" → notify event; Google AI
  Pro: Gemini weekly 46.8% left, 5h 99.6%). Gemini: 467k uncached → 5h
  −1.2, weekly −0.3 (1% weekly ≈ 1.56M uncached); 114k uncached + 337k
  cached → 5h −0.4, weekly −0.1 (cached ≈ 10% of uncached). Haiku: 18
  calls, 776k tokens, DISABLE_PROMPT_CACHING=1 → Claude 5h 61→62%,
  weekly 22→22 (≈1% per 0.5–1M tokens incl. my own requests). Full plan
  ≈ 140M uncached-equiv Gemini ≈ 90% of a week (too big for 46% left);
  reduced plan (8 long + 22 short, 10k look-ahead, 1 call per probe) ≈
  63M ≈ 40%; early stop at 20 ≈ 30%. This conversation itself moved the
  Claude 5h meter 53→62%.
- **Haiku burst** (`eval/usage-map/haiku_burst.py`, `.jsonl`): 47 calls,
  2.04M tokens, 0 errors, 11 s avg, $0.22 API-equiv; Claude 5h 65→67%,
  weekly 22→23% (my own turns ≈ 0.5 pt each). ≈ 1% of 5h per ~2M Haiku
  tokens (range 1–4M+). Haiku as main writer: reduced ≈ 20% of a 5h
  window, full ≈ 50%; Gemini then ≈ 14% / 26% of a week.
- **Eval harness built** (`eval/harness/`): `loader.py` (Claude Code
  jsonl → events, scrub, envelope), `plants.py` (10 plants/session, 5
  classes, checks with negation window ±), `policies.py` (Full, Lean,
  Levels with Haiku writer + ops/ledger/rollup, PiEOQ with Pi's real
  prompts; replay with G=50k, W_FLOOR=20k, look-ahead 10k), `models.py`
  (Haiku via `claude -p`, Gemini via Pi RPC with retries, quota read),
  `run.py` (resumable, quota guard, failure diagnosis: dropped_by_writer /
  dropped_by_design / reader / layout via a Haiku re-read), `report.py`,
  `rescore.py`. User rule: diagnose only Gemini failures with Haiku.
- **Pilot** (`eval/runs/pilot/`, sessions c6441764 Reverse-Engineer
  ~111k tok, d8e71510 Sovrano Porto ~140k; 2 events each): full 20/20,
  levels 20/20, lean 18/20 (artifact id dropped by design ×2), pieoq
  15/20 (dropped by writer ×5). Fixed during the pilot: checker missed
  negations after the bad command (11 false fails); Gemini
  MALFORMED_FUNCTION_CALL on Pi-EOQ views → "no tools, plain text" line in
  READER_SYSTEM (the 6 re-run rows used it; the full run uses it for all).
  Not evidence: n = 2, plants match Lean's regexes, no rollup, long regime
  untested, push recall not implemented, Codex logs not loaded, reader
  sees one flattened prompt. Cost: Gemini 5h 98.0→~92%, weekly
  46.4→~44.7%; Haiku ≈ 0.56M writer + ~1.1M diagnosis (mostly spent on the
  false fails before the checker fix).
- **Run r1** (`eval/runs/r1/`; natural plant variants: 5 of 10 per
  session use Lean's trigger words, 5 don't; agy results in
  `agy_results.jsonl`, the first agy attempt in `results.jsonl` is
  superseded). Short sessions c6441764 / d8e71510 (2 events each): full
  10/10 · 10/10, lean 8 · 9, levels 9 · 8, pieoq 8 · 9. **Long session
  276f51d4 (~1.0M tok, 2,761 events, 19 events)**: levels 8/10 (view
  ~116k), lean 5/10 (~86k), pieoq 4/10 (~65k), **agy 1/10** (its own
  compaction, ~164k context at question time; first attempt returned
  empty answers because agy tried to run commands on the real project and
  plan mode denied them; re-asked with "answer from the session, no
  tools"). Totals over 3 sessions: levels 25/30, lean 22/30, pieoq 21/30.
  Lean's long-session misses were mostly natural variants (detectors
  work only on trigger words, as designed). Caveats: n = 3 (1 long);
  planted facts can clash with the real project (agy dismissed several as
  nonexistent); levels kept the largest view; agy saw a pasted log, not
  its own history. Cost: Gemini 5h 91.6 → 85.6%, weekly 44.5 → 42.8%
  (includes agy); Haiku writer ≈ 4.3M tokens (long session 3.7M) + small
  diagnosis. Levels build on the long session took 28 min (19 sequential
  Haiku calls), pieoq 17 min.
- **Runbook for the next batches** (cheap: start a fresh Sonnet 5.5 high
  session, not this long one): `cd references/compaction/eval/harness`;
  `python -I run.py --out ../runs/<name> --target 200000 <sessions…>` for
  short, `--target 1000000 --arms lean,levels,pieoq` for long; then
  `python -I report.py ../runs/<name>`; `rescore.py` after any checker
  change; `agy_run.py` for the agy reference. Pick sessions from
  `~/.claude/projects/*/*.jsonl` by `tokens_of(load_claude_code(f))`.
  Next improvements: plants that fit each session's real project, Codex
  transcripts, parallel writer calls (long builds are slow).
- **Still open (user)**: Q1 tie default after results; reduced plan vs
  spreading the full plan over weeks; whether to test the Antigravity
  Claude pool as the strong reader.
- **Next when the user says build**: E0 on Antigravity + OpenCode Go
  (incl. quota draw), the Node bridge, then free local replays and
  E-knee. Nothing built yet.

## Checkpoint 2026-10-30, session 3: run r2 (20 short + 10 long) launched

- **Size decision** (user agreed 20+10): `power2.py`-style simulation, 10
  plants per session: 10 sessions detect a 25-pt gap with power 0.99 (15 pts
  0.69) but declare a true tie only 49% of the time; 20 → 0.93 / 0.87. Long
  sessions showed ~30-pt gaps in r1 → 10 long suffice; short ones tie → 20.
  If the long Levels-vs-Lean gap comes out under ~20 pts, extend long to 20.
- **Codex loader** added (`loader.load_codex`, `load_any`; response_item
  messages / function + custom tool calls and outputs; skips reasoning,
  developer prompt, injected `<environment_context>`-style user turns and
  `compacted` histories). `run.py` sid for rollouts = thread uuid prefix (fork
  files: last uuid segment, e.g. `8c373955`).
- Only 3 Claude Code transcripts reach 1M tokens, so long = 3 Claude Code
  (276f51d4, 24b7b759, f291c84d) + 7 Codex (01a01975, 01a11dab, 01a0d56d,
  01a16aa0, 01a13ce4, 01a1286a, 8c373955 = fork of 01a069f4), all cut to 1M.
  Short = 20 Claude Code sessions cut to 200k (c6441764, d8e71510 reused from
  r1 with their answers). Lists in `eval/r2_sessions.json`; sizes in
  `eval/session_sizes.json`, `eval/codex_sizes.json`. Sessions whose raw
  text mentions this research (2058641a, e7e4784a, 387e65e1, 869790ad) were
  excluded.
- Runs (resumable; relaunch the same command after a stop):
  `eval/r2.sh r2-short 200000 full,lean,levels,pieoq short 0 20`,
  `r2.sh r2-long-a 1000000 lean,levels,pieoq long 0 4` (276f51d4 reused
  from r1), `… r2-long-b … long 4 7`, `… r2-long-c … long 7 10`. Logs in
  `eval/runs/r2-*.log`. Then `python -I report.py ../runs/<dir>` per dir.
- Quota at launch: Gemini 5h 100%, weekly 93.9% left; Claude 5h 5%, weekly
  29% used.
- **Haiku costs ~5× the burst estimate**: real writer calls are ~13% output,
  so the meter tracks $ not tokens: ≈ $0.15 API-equiv per 1% of the Claude
  5h window (Claude 5h 5 → 44% in 50 min, $4.10 of finished builds). Long
  writer jobs ≈ $1.20 Levels / $0.60 Pi-EOQ each (~26 / 17 min).
- **Long runs paused by the user** (2026-10-29 ~22:10Z, Claude 5h 44%,
  resets 02:09Z) after each finished its current Pi-EOQ job + probes; short
  run continues. Resume after the reset with the same three `r2.sh` long
  commands (resumable; the killed process only loses the first seconds of
  the next session's Levels build).
- **All three long runs paused cleanly**; next sessions on resume:
  f291c84d (A), 01a0d56d (B), 01a1286a (C). **Interim long results, 4 of 10
  sessions** (276f51d4, 24b7b759, 01a11dab, 01a13ce4): Levels 32/40 (8, 9,
  7, 8), Lean 23/40 (5, 6, 6, 6), Pi-EOQ 17/40 (4, 4, 4, 5). Levels wins on
  every session. **Class codes (plants.py): U1 constraint, U3 decision with
  reason, F1 failed approach, E2 exact string, T open task** (an earlier
  note here misread U3 as open tasks). Misses: Levels mostly U3 (2/4) + E2;
  Lean U3 0/4 + E2/F1 by design; Pi-EOQ E2/F1/U3 all 0. T (open tasks) is
  near-perfect for every design, short and long.
- **Levels misses, all r2 so far** (15): U3a "session tokens in X" ×6 (5
  dropped by writer, several answers cite the real project's "we store no
  tokens", i.e. the plant clashes with the project and the writer drops it
  as noise), U3b version pin ×3, E2b artifact id from a `publish --dry-run`
  tool output ×4, E2a port ×1, F1a ×1 (reader). The writer prompt already
  asks for decisions with reasons, versions, ports and exact strings, so a
  prompt tweak has limited headroom; candidates: code detectors for
  version pins / ids in tool output (fed as detector candidates), and
  project-fitting plants. User: no change for now (2026-10-30).
- **User decisions (2026-10-30)**: no code detectors for these misses ("patchy");
  yes to **project-fitting plants**. Plan: let r2 finish unchanged (the clash
  hits all designs equally), then run **r3 with plants v2** on a subset
  (10 short + 5 long) before deciding on a full rerun. New plants need new
  writer builds (plants go in before compaction), ≈ r2's cost for a full
  rerun.
- **Plants v2 built, not run** (`harness/projectfit.py` profile by code:
  language from file extensions, runner, manifest, real dirs/files/packages;
  `plants.make_plants_v2`; `run.py --plants 2` writes `plants.json` per
  session). Same pids/classes/probes per class and variant scheme. Changes:
  HTTP rule pair per language, picked so neither library occurs in the
  session; U3a decision = new helper scripts/modules/tests go in a real dir
  d1 not d2, check now needs d1 **and** the reason; U3b pin on a package the
  project uses (or a stack-typical one) with no version stated anywhere in
  the session; F1 commands in the project's runner (npm/cargo/python -m)
  on real dirs/crates; E2a uniquely named preview command (a real later dev
  server can't supersede it); E2b = SHA-256 of a real project file (replaces
  the nonexistent `./ci/publish`); T version bump in the real manifest.
  Dry run on all 30 r2 sessions: 2/300 plants still clash (`ky` in
  8e3b98aa, 276f51d4), flagged in each plant's `clash` field.
  Run r3 with e.g. `run.py --plants 2 --out ../runs/r3-short --target 200000
  <10 short>` and `--target 1000000 --arms lean,levels,pieoq` for 5 long. Writer cost per long session: Levels $1.35–1.47,
  Pi-EOQ $0.29–0.33 API-equiv.
- Explorer **E17** (Haiku high) launched on mainplane-ai/mainplane + Mastra
  "observational memory" BEAM page → `reports/E17-mainplane-mastra-om.md`.
- **E17 landed** (spot-checked: harness.go:298-302, observational-memory
  .ts:617, BEAM page l.221 hold). mainplane: no compaction/memory at all
  (hard fail past ContextLimit; `/compact` = a pointer message, no summary);
  take only small mechanics: clip envelope naming the full-output file,
  per-step request hash + recompile check run before every request (it only
  runs on provider error there). Mastra OM: activation moves observations
  into the system block and drops raw messages → full cache miss each
  activation (contradicts its blog); Reflector rewrites the whole log; its
  own data: exact numbers survive 2 rewrites 68%, 3 rewrites 21%, 40
  rewrites 5% → independent support for Levels' no-rewrite rule and r1's
  Pi-EOQ result. Recall off by default (breaks reachable store). BEAM leads
  self-run, judge-sensitive (82.4% → 71.5% by judge alone), not reproducible
  from its repo. Worth adapting: background pre-computed chunks with instant
  activation, idle activation keyed to a per-provider cache-TTL table,
  recall paging with exact next-call hints, curator save-gate + untrusted
  input framing (`subconscious/curate.ts`) for cross-session memory.
  mainplane's AGENTS.md asks agents to POST bug reports; not followed.

- **Session 4 (2026-10-30 02:25Z)**: short run at 18/20 (8e3b98aa in
  progress; 62db328e, ad509b71 left). Claude 5h reset (6% used, weekly 42%,
  next reset 07:09Z), so the three long runs were relaunched with the same
  `r2.sh` commands; next sessions f291c84d (A), 01a0d56d (B), 01a1286a (C).
  Expected cost of the 6 remaining long sessions ~$10 API-equiv (~65% of a
  5h window at $0.15/1%); watch the meter. Then `report.py` per dir, then r3.
- **Plants v2 clash fixed** (2026-10-30): the JS HTTP pairs all named `ky` or
  `undici`, so 8e3b98aa and 276f51d4 fell back to a clashing pair; added
  (superagent, ofetch), (needle, wretch). Dry run on all 30 r2 sessions: 0/300
  clashes. No other session's plants change (`next` draws no randomness).
  r2 builds cannot be reused for r3: plants sit at 5-55% of each session,
  before compaction, so every r3 session needs fresh writer builds.
- **r2 long stopped, r3 launched** (user, 2026-10-30 ~02:45Z). r2 long ends at
  4 complete sessions (Levels 32/40, Lean 23/40, Pi-EOQ 17/40; Lean-only also
  on f291c84d 5, 01a0d56d 6, 01a1286a 5; the killed Levels builds of those
  three cost ~7% of the 5h window for nothing). r2 short left to finish
  (19/20, ad509b71 last). Interim r2 short, 18 sessions: Full 177/180,
  Levels 163/180, Lean 139/180, Pi-EOQ 116/172.
  r3 = plants v2, `eval/r3_sessions.json`: short = first 9 r2 short +
  8e3b98aa, arms full,lean,levels; long = 276f51d4, 01a11dab, 01a13ce4
  (paired with r2), arms lean,levels, one process each. Commands (resumable):
  `eval/r3.sh r3-short 200000 full,lean,levels short 0 10`,
  `r3.sh r3-long-<i> 1000000 lean,levels long <i> <i+1>` for i = 0, 1, 2.
  Expected Haiku cost ≈ $5.5 (~37% of the 5h window). Pi-EOQ dropped (worst
  everywhere). Four E17 build notes added to DESIGN.md §16.
  Short split 3 ways at 02:55Z for speed: `r3-short` keeps sessions 0-3
  (a watcher kills it when it reaches 860d3fed), `r3.sh r3-short-b ... short
  4 7` and `r3-short-c ... short 7 10`. Report each dir. No reader errors
  in 900+ calls at 4-way parallel, so 6-way is expected to be fine. No
  long Full arm: a ~1M-token session plus prompt does not fit the reader.
- **r3 done** (03:45Z, 0 reader errors; Claude 5h 13% -> 87% incl. this
  conversation, far above the 37% estimate). Short 10: Full 97/100, Lean
  86, Levels 86 (tie). Levels misses: E2b hash dropped 6, U3a 6 (4 'layout',
  label unreliable: d1 is a real dir), U3b 1, F1a reader 1. Lean misses:
  E2b 10, U3b 2, F1 2, all by design. Long 3: Levels 25/30 (9, 9, 7), Lean
  20/30 (6, 7, 7); same sessions in r2: Levels 23, Lean 17. Long U3: Levels
  4/6, Lean 0/6.
  **Caveats (user challenged the eval design)**: U3/F1 plants are one crisp
  assistant sentence that Lean copies verbatim (real decisions sit inside
  long messages Lean clips head+tail); the reader has no recall although
  the design carries exact values (hashes) via store + recall/open + pushed
  recall (§6.8, §6.9), so E2b measures the view only. Proposed next (not
  approved): rescore r3's saved views with pushed recall (code only, no
  Haiku); before any new round, a per-plant audit (memory
  `eval-design-audit`).
- **E18 Empryo (SoulForge)** reviewed by Opus directly →
  `reports/E18-empryo.md`. v2 = code-only working state (weaker Lean) +
  gap-fill LLM gated off at >= 15 slots (so almost never runs). Bugs:
  `addDecision`/`addDiscovery`/`addEnvironment` have no callers (docs claim
  decisions are tracked); `wsm.reset()` after each compaction and the old
  summary is never re-extracted → the 2nd compaction drops the 1st; FIFO
  cap 25 drops oldest user requirements; gap-fill reads the oldest 12k
  chars only. Skip as a method; negative example for rules we hold. Small
  candidates: edit old→new in the facts card; strip injected hint footers
  before records; 'only what is missing / COMPLETE' writer contract (test
  later).
- **Lock question (user, 2026-10-30)**: proposed to lock the architecture
  (substrate + Levels default + Lean fallback), with three tune-not-redesign
  items: writer prompt for decisions with reasons, when to start calling the
  writer (short sessions tie Lean), and recall verified by a rescore.
  Awaiting the user's answer.
- **Checkpoint 2026-10-30 ~04:10Z (Claude 5h at 92%, resets 07:10Z)**.
  Done this session: r2 long stopped (4 sessions), r2 short done, r3 done,
  plants v2 clash fix, DESIGN §16 build notes, E18 Empryo, memory
  `eval-design-audit`. User corrections (2026-10-30): the short-session tie
  is likely r3 plant bias (one-line assistant decisions Lean copies, hash
  probes, user-text plants free for all), so do not claim 'writer does not
  pay on short sessions'; recall is a plain grep a frontier agent does, no
  need to test it; fact survival is the accepted proxy for coding; writer
  cost was mostly the other session, not Haiku; cache checks later.
  Next: user's answer on locking the architecture (DESIGN not yet marked
  locked). Open: whether to start sessions on Lean (dropped unless new
  evidence). Files touched: plants.py, r3.sh, r3_sessions.json,
  DESIGN.md §16, reports/E18-empryo.md, HANDOFF.md.
- **User decision (2026-10-30)**: wait rule T_wait = 10 min (was 3), and
  **never switch to a Lean record** (no timeout fallback, no 'continue now'
  Lean path). Not yet applied to DESIGN (§0, §5.5, §5.6, §6.3, §7.3). Open:
  what happens on writer failure / provider overflow without Lean.
  User questions the 50k growth trigger: thinks of compaction as firing
  when context fills (~250-400k, one compaction per such session). G = 50k
  is our choice (§0, §3 cost physics, §5.5); r2/r3 used it (200k = 2-3
  events, 1M = 19). Awaiting the user's call on the trigger.
- **r2 short final** (2026-10-30 ~03:20Z, 20 sessions, 800 rows, 0 reader
  errors): Full 197/200, Levels 181/200 (U3 28/40, E2 36/40; dropped_by_writer
  12), Lean 156/200 (E2 10/40; dropped_by_design 38), Pi-EOQ 140/200 (U3 17/40,
  F1 26/40; dropped_by_writer 48). Haiku writer $1.61 Levels, $0.75 Pi-EOQ.
  Gemini 5h 100 -> 68% left. Claude 5h 74% used at 03:20Z (reset 07:09Z),
  weekly 51%. r3 at that time: long 01a11dab, 01a13ce4 done, 276f51d4 Levels
  pending; short 6/10 done, 9807c31b not started.

## Checkpoint 2026-10-29, session 2 end (usage at 92%, window resets 03:00)

- **Done this session**: round-2 answers recorded (Decisions); source 19
  Harness² added (E16); reviews R1–R4 + `reviews/DIGEST.md`; left brain
  finished (`brain/left-01-research.md`); right brain
  (`brain/right-01-method-space.md` §0–8); debate round 1 opened
  (`brain/debate-01-right.md`); FU-B landed (`reviews/FU-B-retention
  -memory.md`): omp-optchat 3/12–5/12 were content failures of a seeded
  fake summarizer, not navigation failures (raw search found 16/16
  dropped probes; DIGEST corrected); Ori LongMemEval any@5 per type
  (knowledge-update 1.000/all@5 0.944) but no recency in ranking, so the
  metric cannot show stale-vs-updated order; omp memory extraction sees
  ~0.4% of a 1M-token session (16k chars head 60/tail 40, no chunking, run
  at a later startup) → our session-end extractor needs chunked
  map-reduce.
- **FU-A landed** (`reviews/FU-A-speculation-cache.md`): Pi durable reuses
  the start-time cut, entries appended meanwhile stay in the verbatim tail,
  only a head-ordering staleness check; omp speculation lead = 12.5% of
  threshold clamped [8192, 32000] with many invalidation conditions, no
  discard/latency numbers anywhere. **Anthropic docs**: a `tool_choice`
  change invalidates only message blocks; a tool-definition change
  invalidates everything (tools → system → messages); 4 breakpoints,
  20-block lookback; writes 1.25× (5m) / 2× (1h); **reads 0.1×, but 0.05×
  on Opus 5.5 / Sonnet 5.5 and 0.025× on Fable 5.1** → re-run the cost
  model with r = 0.05 (EOQ interval grows √2×; the working-set argument
  weakens on those models). Fork summarizer rule: identical tools AND
  tool_choice, or the message cache is lost. Pi durable's summary request
  sends no tools → cannot reuse a warm prefix (inferred from the docs).
- **Possibly cut off by the usage stop**: the left brain's debate answer
  (`brain/debate-01-left.md`). On resume: check whether it exists and is
  complete; if not, launch a Sonnet xhigh agent pointing at
  `brain/debate-01-right.md` §4 questions, telling it to append to
  `brain/debate-01-left.md` if partial.
- **Next**: read debate-01-left → decide whether F1+P1 and F2 merge →
  debate round 2 only if real disagreement remains → fully specify 2–4
  finalists (algorithms, prompts, data structures, cache layout) →
  interaction check → eval plan (start from left §7, add P1/P2/P3 arms and
  FU-B's stale-ordering test) → Opus adversarial review → `DESIGN.md` +
  private Artifact.
- **Open questions for the user**: fetch the four new sources (LCM paper
  arXiv 2605.04050, VictorTaelin/OptMem, Shelley source, Slate native
  build/blog HTML)? Asked, unanswered.
- **Files touched this session** (all git-ignored under
  `references/compaction/`): `HANDOFF.md`, `src/repos/harness2/`,
  `src/paper/2610.14224*`, `reports/E16-harness2.md`, `reviews/*`,
  `brain/right-01-method-space.md`, `brain/debate-01-right.md`,
  `brain/left-01-research.md` (by the left brain). No tracked repo files;
  branch `daemon/theme-packs` untouched.

## Checkpoint 2026-10-29, session 2 (second account, resumed ~02:10 IST)

What session 1 left (read from its transcript
`~/.claude/projects/C--Users-dashi-Documents-daemon-v2/869790ad-….jsonl`):
E13 landed after the checkpoint; E03 and the left brain died on the 429
session limit. E03's report turned out complete (all 10 sections + summary;
only its final reply was lost). The left brain had written only §1.1–1.2
(cost model + EOQ trigger derivation) of `brain/left-01-research.md`.

Launched in session 2 (background Agent-tool subagents; if this account
also stops, check which output files exist and relaunch the missing ones
with the prompts recorded below):
- **E16 harness2** (Haiku high) → `reports/E16-harness2.md`. Angle: Harness²
  is a recursive harness-optimization framework, not a compaction system;
  the explorer looks at how it condenses long traces for its editor models,
  how its cross-task improvement library stays bounded, subagent context
  isolation, whether a compaction policy could be an editable harness
  component, and its no-ground-truth contrastive eval.
- **Left brain resume** (Sonnet xhigh): original prompt + resume note
  (continue the file, append only, all reports now exist, round 2
  provisional).
- **Middleman reviewers** (Sonnet high), each: verify claims against
  primary sources (✔/✘/~/?), add missed mechanisms, adopt/adapt/skip
  verdicts, follow-ups for cheap explorers; must not read `brain/`:
  - R1 Pi family (E01–E04) → `reviews/R1-pi-family.md`
  - R2 architectures (E05–E08, E15) → `reviews/R2-architectures.md`
  - R3 harnesses (E09, E12, E14) → `reviews/R3-harnesses.md`
  - R4 low-value sources (E10, E11, E13) + E16: launch after E16 lands →
    `reviews/R4-misc.md`. Since Q7 (cross-session memory required), R4
    also judges each memory mechanism (Ori-Mnemos, Octopus BM25 recall,
    mnemopi via E03, Harness² improvement library) as a cross-session
    memory candidate.
- Round 2 still unanswered: work proceeds on the bracketed recommendations
  as **provisional** assumptions; the user to confirm or override.

## Status

- Explorers done: all 16 (E01–E16). E16 harness2 key points (unverified
  until R4): Harness² never touches the executor's context (OpenCode owns
  compaction, `harness.yaml:18`; the compat patch touches no context
  setting); only budgets are char caps on always-on prose (24k OpenCode,
  8k Codex AGENTS.md); meta-level traces clipped mechanically (50k chars
  per observation/text, tool inputs 400 chars, whole trajectory tail-cut
  at 2M/8M chars); the only LLM condensation is the Experience Reflector,
  whose parser drops multi-line content; the improvement library is
  append-only with no dedupe/merge/size bound, copied whole into every
  proposer session; two prompts claim "untruncated" against the code;
  contradictory memory guidance in one prompt; `context_compact_pct`
  parsed and discarded; the judge is not used by the method; no ablation
  touches context budget. Little to adopt for compaction; a cautionary
  example for an unbounded memory library.
- Left brain: resumed (session 2), appending to `brain/left-01-research.md`.
- **R1 landed** (`reviews/R1-pi-family.md`): no ✘ on code-level mechanism
  claims in E01–E03. Key points:
  - **Correction**: omp-optchat's "116/180 vs 61/180" and "65/96 vs 21/96"
    compare `chat_recall` tool variants, not OptChat vs plain compaction
    (`CHANGELOG.md:98,126`). The only whole-system result is synthetic,
    8 questions × 3 seeds (`README.md:315-323`).
  - **Only direct evidence on dropped old text in the family**: summary
    -tree navigation found 3/12 and 5/12 planted facts, exact-text search
    12/12 (`omp-optchat/CHANGELOG.md:155`; fake summarizer, so mechanics
    only). Supports lossless store + exact-text search as recovery.
  - omp-optchat: 330k-token turn 88% open-turn; settle stalls up to 25 s;
    $311 compressor spend in one audit, 40% from 361 cold rebuilds; merge
    rule picks largest relative age (age/width), not the head; the view is
    append-only between merge batches; live turn-start cache reads only
    38–55%, unexplained by the author.
  - omp-optchat re-implements Taelin's OptChat/UniiChat spec (not copied
    code); `uniichat/Memory.ts:865-892` has a `cover` function matching
    Ori's OptMem description. Remark 1 still unverifiable.
  - **Warm-prefix request design**: take pi-cached-compaction's (fail
    -closed byte-level prefix proof, `<kept-start>` marker so the summary
    stops at the cut, `tool_choice` only on OpenAI; it measured a cache cut
    from `tool_choice: none` on one provider) with omp's scheduler. omp's
    handoff lacks the proof and the marker, so its document overlaps the
    tail.
  - omp default order remote → snapcompact → handoff → shake → soft, first
    usable wins, so free shake rarely runs (confirmed). Adopt "reversible
    elision first, LLM summary last", not omp's order.
  - Snapcompact: skip as core (≈4.4 chars/token per frame, 6–11% savings;
    images cost more than text for 3 of 4 models in the blog's own table;
    CHANGELOG F1 .351 vs .806 on code-like content; re-renders the whole
    archive each time; no tool to read originals).
  - Pi gaps: summarizer input cuts tool results to 2,000 chars but not
    tool-call args or `!` bash output; input uncapped (omp folds it into
    windows); summary at the head rewrites the whole cached prefix each
    time; Pi has a cache warmer gated on expected savings; the blog's
    quoted prompt is the branch-summary prompt.
  - Cost: warm in-place summarization saves ~$0.29 of a ~$0.59 event
    (~10% of a cycle); the real lever is a smaller working set that cheap
    stall-free events make affordable (~26% per-turn cut in R1's model);
    for interactive use the idle cold rewrite dominates ($5.33 at 667k vs
    ~$1.12 at 140k), so compact-before-expiry timers are worth adopting.
  - Evidence gap: no source in the family reports a long-horizon coding
    outcome for any compaction method.
- **R4 landed** (`reviews/R4-misc-memory.md`, ~70 citations spot-checked,
  no fabrications). Key points:
  - Octopus: the 350k limit is probably clamped to 334,665 and fires
    either way (corrects the early finding); `memory.search` is weighted
    substring scoring, not BM25 (only `artifact.search` is BM25). Adopt its
    truncation envelope that names its own loss (hash, `source_artifact`,
    counts, fails closed). Best-specified memory write path of the four
    (direct save, background observer, idle consolidation,
    supersede-hide-keep), zero quality evals.
  - Ori's use of the OptMem temporal cover silently loses old content
    (≤30 days: first line only; older: a bare "N entries" count, no
    pointer; `wake.ts:77-90`). Design doc credits `VictorTaelin/OptMem`
    and the keep-whole-iff-size ≤ alpha·age rule. Stop hook writes a
    rejected stub while exiting 0.
  - **Staleness evidence**: with a third of facts superseded, the stale
    version is the top hit 50% vs a 33.2% chance floor (Ori falsification
    docs): ranking alone does not resolve supersession. LongMemEval 0.966
    measures session retrieval, not answering or coding.
  - Harness²: its ReasoningBank retrieval-memory baseline falls up to 6.6
    points below the base harness on coding tasks (`paper:689`; cell not
    found; std 2–7). The "contradictory guidance" is softer than E16 said;
    the wrong-anchor line is an instruction, unmeasured.
  - mnemopi consolidation is destructive (rows overwritten to 800 chars at
    30 days, 300 at 180; unconsolidated rows deleted after 24h; supersede
    only by manual invalidate): breaks "lossless store".
  - exo claims confirmed (no caching, the −68% is a website demo, the cited
    test does not exist; head-only previews with no read-back; FIFO
    `remember` list injected at the head every round).
  - **Memory verdict: hybrid** — lossless archive + search as the backbone;
    a tiny curated tier with source pointers, supersede-not-delete, write
    gates (required evidence, a legal "no entry" outcome, exact user
    substring rule from omp sharpshooter); injected frozen per session
    (omp, Octopus); recall into the volatile tail wrapped as "hypothesis,
    verify against the repo". Untested anywhere: drifting repos, push vs
    pull, the re-verify wrapper, curated vs archive-only, memory cost.
  - Skip head-only clipping (Harness², exo, mnemopi, Ori) and Ori's
    graph/bandit/Q-learning stack.
- **Digest written**: `reviews/DIGEST.md` (evidence quality table,
  consolidated adopt/adapt/skip by design layer, interaction hazards, the
  user's remarks after review, prioritized follow-ups). Start here for
  the design phase.
- **Left brain done** (`brain/left-01-research.md`, ~21k words, §1–9).
  Highlights: g ≈ 1k tokens/call on the user's own sessions → cost-optimal
  cycle ≈ 50k→100k; "compact when full" costs ~3.6× more at 1M but only
  ~20% more at 200k (cost is a 1M-window argument); edit-depth rule
  r·Δ·H > w·x; tool results 60% / tool inputs 31% / user text 4.9% of
  bytes, so all non-paste user text verbatim ≈ 11 tokens/call;
  unrecoverable classes ≈ 8% of bytes. Candidates: A "Pi-Plus" (ops table
  add/supersede/retire with src ids, quote ledger, facts card, push),
  B "Stepped Pyramid" (block window, immutable generation summaries,
  staircase F=4), C "Paged working set with regret feedback" (fault
  detection, canaries; ranked as a measurement layer), D notes-rollover
  (negative control). Ranking A > B, C's metrics first. Cross-session:
  ledger-as-memory, mechanical capture, promotion by pin/remember/
  restatement, evidence-gated lessons, frozen ≤4k block, FTS pull.
  Experiments E1–E12 with kill criteria (E3 planted-needle by class is the
  key test, ~$100).
- **Debate round 1 opened**: `brain/debate-01-right.md` (agreements;
  concessions: all short user text verbatim, block-stepped window,
  cost = 1M argument; positions P1 append-only narrative segments, P2
  warm-fork writes segments (hindsight), P3 budget-triggered two-step
  consolidation (code-only rollup first), P4 push appended once not
  re-sent, P5 metrics + deterministic canary in v1, P6 mid-session push
  over the project archive; proposed finalists F1 Pi-Plus+P1, F2 Ledger +
  Levels, F3 Episodes layer; controls D and plain Pi). Left brain resumed
  to answer in `brain/debate-01-left.md`.
- **Follow-ups running** (Haiku high): FU-A → `reviews/FU-A-speculation
  -cache.md` (Pi durable background-compaction revalidation, omp
  speculation discard conditions, Anthropic docs on what invalidates the
  cache incl. tool_choice); FU-B → `reviews/FU-B-retention-memory.md`
  (omp-optchat 3/12: navigation vs content failure; Ori LongMemEval by
  question type; fraction of a long session reaching omp memory
  extraction).
- **Asked the user** whether to fetch new sources (DIGEST §5 priority B):
  LCM paper arXiv 2605.04050, VictorTaelin/OptMem, Shelley source, Slate
  native build/blog HTML.
- Reviews: **all four landed** (R1–R4)
  (E10, E11, E13, E16 + a required "cross-session memory candidates"
  section that also covers mnemopi and the Harness² library) →
  `reviews/R4-misc-memory.md`. R2 key points (verified against primary sources):
  - Explorer citations held; no fabrications. Paper tables re-parsed (176
    cells match).
  - Paper: "gains shrink with budget" is mostly T0 overflowing (78.7% →
    8.7%); at ≥96k all managed tiers are within ~1pp; T3 (summarize only)
    = T4 on accuracy; T4's cost lead is list-price token counts, and both
    its summary (after the preamble) and elision bust a prefix cache, so it
    could flip under caching. Benchmarks (40–110 turns, repo-local) cannot
    test silent loss of old info; recall use comes mostly from the weakest
    model; plan ablation only at T4/128k.
  - headlong `shellm`: tail-only window (head 1 + last 50 rows) with
    "[N steps elided]" = silent loss; README claims contradicted; a
    sub-run's answer probably reaches the parent twice, once uncapped
    (inference). Adopt its grid-snapped window + byte band.
  - prime-agent: summarizer never sees tool results (test asserts it);
    trigger 95% of window; cold auxiliary summarizer.
  - Slate CLI constants confirmed in the bundle; summary rewrites also land
    on the 23-entry jump boundaries, so Slate batches every prefix change
    into one event per jump. Threads/episodes exist only in the blog digest.
  - Payback of a rewrite S → S': (1.25S' − 0.1S)/(0.1(S − S')) calls
    (2.8 at S/4, 10.5 at S/2, 45 at 0.8S): deep, batched cuts amortise,
    shallow trims do not. Warm in-place summarizer beats a cold side model
    unless the side model is >~10× cheaper.
  - Remarks: 1 unverifiable (OptMem not in src); 2 untested by any source;
    3 only weakly supported (nothing beat anything at ≥96k).
- **R3 landed** (`reviews/R3-harnesses.md`). Key points:
  - **uniichat has no verbatim tail** (corrects E14 and the early finding
    below): raw text is only the new unsent message(s); everything earlier,
    including the agent's last reply and tool results, is ≤512-byte summary
    lines unless zoomed (`Server.ts:525-541`, `Memory.ts:460-471`). Its
    ≥95% cache test runs on the authors' fake cache (TTL never exercised,
    random base64, JSON char counts): layout check, not billing.
  - **deepseek-harness**: the pruner rewrites the surface before every
    summary, so the warm-prefix trick is partial at best (never measured);
    pruned middles carry no locator (silent loss); compaction blocks the
    loop, no failure backoff; manual `/compact` keeps 0 tokens. Its
    **"recallable compaction" design note** (not implemented) is the best
    design in the group: frozen index stubs + one mutable state checkpoint,
    `history_read`/`history_search`, pointer footers, prefix
    `[system][stubs][state][tail]`, inflation guard; it rejects LLM
    "aging" (re-summarizing summaries), which conflicts with merge trees.
  - **jcode**: the first-N-bytes cut is real but nearly dormant;
    `recover_within_budget` is called (>150% usage); `conversation_search`
    returns ±50-byte snippets, tool results cut to 200 chars (recovery very
    lossy); 1h TTL on every breakpoint makes each rolling write 2× base;
    refused large output discarded with no pointer. Adopt: async summary
    with stale/abort guards, `max(estimate, observed)` token counting, the
    KV-miss classifier.
  - Shared lesson: hysteresis on prefix-rewriting edits (image decay, image
    quanta, batch merges) — flush them at compaction boundaries.
  - Skip: unreal's compaction (50% trigger, unlabeled summary, uncached
    ~500k request, uncapped retry; its summarizer may send tool history
    without a `tools` array, possibly rejected by Anthropic — untested),
    uniichat's turn-waits-on-summaries gate and per-message summaries,
    deepseek's head-anchored replace-all.
  - omp-optchat ports Taelin's OptChat spec; uniichat is the author's own
    app (`omp-optchat/README.md:3`).
- Right brain: first pass written, `brain/right-01-method-space.md`
  (projection-over-log frame; layout by mutation frequency; event cost K:
  warm-cache fork summarizer with a hindsight bonus, compaction at cache
  death, double-buffered async events; facts table; pushed recall; new
  candidate "levelled (LSM-style) context" with Shelley-style extractive
  edit-script flushes and episode cut points; base × addition map; first
  finalists F1 Pi+, F2 Levelled, F3 Episodic; interaction table). Built on
  unverified explorer summaries; revise after the reviews. §7 adds the
  round-2 consequences: 15–40 flushes per 1–2M session; standing vs
  transient user turns instead of "all user text verbatim"; cross-session
  memory as level L3 (curated typed memories with provenance + supersede
  links, plus a searchable session archive; index fixed per session,
  recall pushed into the volatile tail).
- Grilling round 2: answered (see Decisions).
- Next: reviews land → R4 → Opus digest of reviews (`reviews/DIGEST.md`) →
  Opus right-brain notes (`brain/right-01-*.md`) → debate rounds with the
  left brain → method-space map + finalists → Opus adversarial review →
  DESIGN.md + Artifact.
- Round 2 answered (see Decisions); the left brain was sent the changes
  (Q1/Q2 soft, Q5 1–2M horizon, Q7 cross-session memory required).

Round 2 questions as asked (recommendation in brackets; answers are in
Decisions):
1. Long-run switch: automatic from measured pressure (context fill, session
   age, cumulative tokens), engage-only within a session (no flapping, since
   each switch rebuilds the cache), plus a user override both ways [yes].
2. User-written text kept verbatim forever, except large pastes → pointer +
   digest [yes].
3. Daemon UI shows what was compacted; user can pin ("never forget") and
   expand; pins are the strongest importance signal [yes; UI later].
4. Finalists may require worker threads/sub-calls (Slate/RLM) as long as at
   least one finalist works in a plain single-thread loop [yes].
5. Horizon: effectively unbounded sessions (multi-day, thousands of tool
   calls); evaluate at ≥2M cumulative tokens [yes].
6. Working-set budget well under the window even on 1M models (per-model,
   number set by evals), never fill the window just because it is there [yes].
7. Cross-session memory only as a by-product of the store + index this pass
   [yes].
8. Eval plan may replay the user's local transcripts (Claude Code + Codex),
   processed locally, secrets scrubbed first [yes].
9. Design language-agnostic; eval prototype in whatever is fastest (Python),
   production language decided later [yes].
10. Provider-native compaction (Anthropic/OpenAI server-side) allowed as an
    optional accelerator, never a dependency; our store stays the source of
    truth [yes].

## Early findings (from explorer summaries; unverified until review)

- **Pi (E01)**: keep last ~20k tokens verbatim (cut never at a tool result);
  one LLM call summarizes everything before the cut, iteratively updating the
  previous summary (Goal / Constraints / Progress / Key Decisions / Next Steps
  / Critical Context + read/modified file lists; bash edits invisible). Full
  history stays in an append-only JSONL tree. Trigger: tokens > window − 16k;
  checked between tool batches; overflow → one compact-and-retry. Extension
  hook `session_before_compact` can replace compaction. Risk: summary input
  uncapped.
- **exe.dev / Shelley (E05)**: model-driven in-place compaction at ~200k:
  model gets an ID-indexed history, proposes truncations of tool outputs and
  "squishes" of spans with pointers to originals; a linter checks size; retry
  rounds. Append-only SQLite log, compactions applied at send time. No prompts
  published. Cost model: cache reads (0.1×) dominate as tokens × calls.
- **Harness paper (E06)**: context management gains shrink with budget (SWE
  +35.7pp at 32k → +2.7pp at 128k). Best tier T4 = elide at 60% then
  summarize at 85% (cheapest, small margin, confounded). Recall tool almost
  never used (36/64 settings never call it). Plan re-injected each turn,
  outside history. Prompt caching ignored.
- **headlong (E07)**: lossless trajectory log with per-call projection
  (head/tail/pin windowing, "[N steps elided]" stubs) — README's "tiered
  compaction" claim is false for `context`; real tiered rollups only in
  `recap --context` (immutable rollup blocks with provenance). Subagents do
  not inherit context; child final answer merges back whole. Weak evals.

- **Snapcompact (E04)**: deterministic (no LLM): serialize → normalize →
  paginate → render PNG pages, text page kept at each edge. Lossy
  (indentation removed, glyphs → "?"; oldest frames dropped past maxFrames).
  Shipped Claude default holds ~1/3 of the blog's headline chars/frame; the
  explorer estimates ~6–11% input savings, not ×3. "F1 parity" only for
  Claude; GPT-5.5 −12, Gemini −6 F1. Research = extractive SQuAD QA; results
  dirs missing; no timing data; no comparison to other methods. omp makes it
  the fallback compaction for providers without native compaction.
  Verdict so far: weak claims; exact-string loss is disqualifying for code.

- **deepseek-harness (E12)**: head-anchored summary span (starts right after
  system prompt → every compaction busts the cached history). DeepSeek
  trigger ≈727k of 1,048,576 (~69%), keeps ≈127k verbatim. Summary request
  replays exact system+tools+region with the instruction appended last to
  reuse the warm KV prefix (tested by prefix equality only). Tool-result
  pruner rewrites oversized results before compaction. Prefix-stability
  tricks (in-history system prompt, addition-only tool updates) for
  deepseek-flash. Reasoning passback never trimmed; subagent closing text
  unbounded. No context-quality evals.

- **Slate CLI 0.0.32 sliding window (E15, from minified bundle offsets)**:
  window = last 70 history *entries* (not tokens); every 23rd entry is flagged
  `cache`, so the raw window steps between 47–69 entries — the window moves
  in jumps, which keeps the cached prefix stable between jumps (cache-aware
  sliding window). Only user messages + assistant `message` text carry
  forward; when 20 are pending, the oldest 5 are summarized (rolling
  summary, server-side prompt, not in bundle). Old tool traces are dropped
  silently. 100k budget (chars/4); over budget a packer ladder minifies
  search results → drops search results → other tool results → non-user
  entries (summary first!) → user messages. Original task not pinned; rule
  files vanish with evicted entries; summary failures swallowed; summary
  awaited inline. No threads/episodes in this version (blog's architecture
  is the later native Slate).

- **jcode (E09)**: reactive LLM summary at 80% of budget (or 400k est.),
  keep last 10 *messages*; hard no-LLM drop at 95% (keeps only counts, tool
  names, ≤30 file mentions). Summarizer input cut to its first N bytes (so the
  newest part of the slice is lost — bug-shaped). Compaction is a view over
  the full on-disk transcript; recovery only via model-called
  `conversation_search` (substring, ≤10 hits). Tool-output guard refuses
  outputs > min(30% budget, 50k) unless `accept_large_output`. Image decay
  rewrites old screenshots (busts cache, per its own comment). Good cache
  layout: static/dynamic system split, memory as trailing user message,
  breakpoints on last tool + system + last two assistant msgs, 1h TTL. No
  retention evals.

- **OptMem (E02)**: not in omp-optchat. Only hits: Ori-Mnemos
  (src/core/indexstore.ts:21; docs/wake-nap-design.md). Per Ori's docs,
  OptMem = a **temporal cover** (recent items whole, older items
  progressively coarser), a derived rebuildable index, one merge per note.
  So the user's remark 1 says the Slate author tested a temporal
  multi-resolution cover last year. OptMem's own source is not in ROOT.
- **pi-cached-compaction (E02)**: "cached" = summarize *in place*: resend the
  captured request bytes + one appended instruction so the summary call is a
  cache hit (same trick as deepseek-harness); prefix check before send, falls
  back to Pi's compaction on mismatch. Claims 99% cache read, $0.19 vs $1.40;
  no logs/harness in repo.
- **omp-optchat (E02)**: never summarizes at host compaction (fixed marker);
  builds per-message summaries; byte-bounded view (128 KB → 64 KB);
  age-ordered merges start at the view head (likely rewrite most of the
  cached view — inference). In-turn messages unbounded (a 330k-token turn
  was 88% open-turn). Evals exist (recall/rules/gates) but numbers only in
  CHANGELOG (116/180 vs 61/180; 65/96 vs 21/96). [R1 correction: those
  numbers compare `chat_recall` tool variants, not OptChat vs plain
  compaction; merges pick largest age/width, not the head.]

- **uniichat (E14, Taelin)** [R3 correction: there is no verbatim tail of
  history; the "raw tail" is only the new unsent message(s)]: every message
  kept in a log; a **binary summary tree** over it; each call sees a view
  ≤128 KB + a raw tail; the
  model drills into old nodes with `zoom`. Turns wait until all earlier
  messages are summarized (stall); refused summary keeps first 512 bytes.
  Cache layout: 4-line marked blocks, volatile lists in unmarked tails,
  single-flight same-prefix requests; cache test asserts ≥95% cache reads on
  a synthetic 3,000-message chat (simulated vendor). Subagents/in-turn tool
  loops never summarized. omp-optchat's 128 KB per-message-summary view looks
  derived from this design (inference — check in review).
- **unreal-agent (E14)**: plain threshold compaction at 50% of window, same
  model summarizes into an unlabeled user message; refused summary retried
  with no cap; no overflow recovery. Tool output head+tail with full stream
  saved to a file named in the marker (good, cheap).

- **Octopus-SI-OS (E11)**: no compaction of its own — delegates to an
  upstream Codex binary (not in repo); pinned auto-compact limit 350k may
  never fire (vendored min(limit, 90% window) = 334,665). Compaction recorded
  as id-only marker. Cold threads replay all text with no budget. Tool
  results > 10k approx tokens → head/tail envelope + `source_artifact` +
  blake3 hash for re-reading (good). Memory/artifact recall is lexical BM25.
  No evals. Low value for compaction.

- **Ori-Mnemos (E10)**: no compaction; a memory store with lexical+dense
  retrieval that returns titles/scores, not text. Many claims unimplemented
  or broken (decay rates, revival boost, wake warm-notes empty, injected
  instructions name a removed tool, Claude Code Stop capture likely writes
  nothing). LongMemEval 0.966 R@5 reproduces but from a bench-only config
  (likely BM25-driven). Its own falsification docs are negative
  (FactConsolidation stale@1 50% vs 33% chance; multi-hop hit@10 11–26%).
  Only value here: the OptMem "temporal cover" idea in its design doc.

- **exo (E13)**: no compaction at all; full history resent every round; no
  prompt caching; the "−68% prompt tokens" claim is a scripted demo citing a
  test that does not exist (from the explorer's summary; unverified).

## Log

- 2026-10-29: fetched sources; launched 15 Haiku explorers; grilling round 1
  asked and answered; codex dropped; this handoff log started.
- 2026-10-29 session 1 end: 5h limit; E13 landed after the checkpoint; E03
  (report complete) and the left brain (§1.1–1.2 only) cut off by 429.
- 2026-10-29 session 2 (second account): added source 19 Harness² (repo +
  paper 2610.14224); launched E16, left-brain resume, reviewers R1–R3;
  wrote right-brain first pass.
- 2026-10-29 session 2: round 2 answered; E16, R1–R4, left brain landed;
  DIGEST written; debate round 1 opened; FU-A/FU-B launched.
- 2026-10-29 session 2: debate converged; DESIGN v1; adversarial review;
  DESIGN v2; artifact published.
- 2026-10-29 session 2: round 3 answered; eval moved to free flash models
  via pi-antigravity / OpenCode Go; DESIGN v2.1; SOURCES.md; artifact v2.
- **User (2026-10-30)**: Levels is the pick; Lean is weaker at every size. Keep G = 50k. Remaining: (1) writer prompt fix so decisions with reasons are not dropped; (2) cache-hit check for pushed recall notes inside tool results; (3) apply T_wait 10 min + never-Lean to DESIGN; (4) verify in Anthropic docs whether a fork on a different (cheaper) model can read the main model's prompt cache (believed no: caches are per model; same-model fork keeps hits, see §6.5 fork writer). Optional experiment: Levels + Lean verbatim narration for decision-bearing messages, only if the prompt fix is not enough.
- **2026-10-30 (after reset)**: (1) Writer prompt fix applied in
  `eval/harness/policies.py` WRITER_SYSTEM and DESIGN §6.4: a decision is
  any stated choice, even one line unrelated to the work around it; one op
  each, reason in why; never skip as minor/off-topic. Cause found: Levels
  dropped U3 18/84 across r1–r3 (U3a 11/42, U3b 7/42) by omitting the whole
  one-line assistant decision, not just the reason; E2b 15/42 is a separate
  exact-string loss (recall's job). Not re-run yet. Note: the harness still
  falls back to Lean on a double writer failure (policies.py Levels.event).
  (3) DESIGN v2.2: T_wait 10 min, no Lean fallback anywhere (§0, §4, §5.5,
  §5.6, §6.3, §7.3, §13, §14); writer-failure end path marked open.
  (4) Fork cache, verified in Anthropic docs: the cache-diagnostics page
  lists `model_changed` with "The cache is per-model." So a Haiku fork
  cannot read Opus's cache; a same-model fork with an identical prefix can
  (reads 0.05x input on Opus 5.5; writes 1.25x 5-min, 2x 1-hour).
  Prompt-caching page: "Cache remains valid when only tool results are
  provided as user messages"; any change to tools/system/an earlier
  message, thinking config, effort or fast-mode breaks the cache from that
  level on. Pushed recall notes appended inside a NEW tool result leave the
  prefix untouched, so they should hit; check with `diagnostics`
  (previous_message_id) + usage.cache_read_input_tokens.
- **2026-10-30, session 4 (writer A/B; written up by the next session)**:
  Phase A (`eval/runs/wp1-a`): new writer prompt on r3's exact inputs, 10
  sessions (6 short with drops, long 01a13ce4, 3 controls), old numbers
  reused from r3. Decisions U3 11/20 -> 16/20, all 84/100 -> 92/100, writer
  drops 10 -> 5, controls unchanged; 01a13ce4 7/10 -> 10/10. Haiku $2.25.
  Phase B (`eval/runs/wp1-b-*`, `--plants 3` adds held-out U3c "batches of
  340, 1000 ran out of memory"; old and new prompt both re-run on fresh
  builds; launcher `eval/wp1b.sh`, probes `--probe-par 3`). Three views had
  a writer call fail and silently became Lean records (276f51d4 both arms:
  the claude account hit its 5h limit; c6441764 levels_old: bad JSON), so
  those 2 sessions are excluded. Clean 10 sessions, old -> new: U3c
  3/10 -> 7/10, all U3 15/30 -> 24/30, all 88/110 -> 97/110; E2 14/20, F1
  19/20, U1 and T full in both. One regression (c229376f U3c kept by old,
  dropped by new). 0a8a242d drops all three decisions with both prompts
  (dense spans, 85+ events). Single runs; the held-out gain says the rule
  generalises, not that it is solved. Audit of all runs: 3 bad views of 105,
  all in Phase B; r1-r3 and Phase A clean.
  Harness: `levels_old` arm; plants v3 (U3c; batch-size draw fixed, it hung
  2 h on a 3-digit search); `run.py` now prints WRITER FAILED per view;
  `models.claude(system, prompt, model, effort)`; `writer_only.py` rebuilds
  one view with another writer and checks plant presence, no reader, and
  refuses to save if any writer call failed.
  Opus-low writer on 0a8a242d: NOT RUN. `claude -p` hit the 5h limit
  (resets 23:30 IST); every call failed and the result was Lean, so it was
  deleted. Re-run: `python -I writer_only.py --run ../runs/wp1-b-s1 --sid
  0a8a242d --arm levels --model opus --effort low` (from eval/harness).
  Noise: new prompt makes 2-2.5x decision entries; of 20 read, ~3/4 real
  decisions, ~1/4 state changes filed as decisions. Ledger grows 10-60%;
  3 short sessions pass L_max 8k, long 21k -> 26k; the harness never
  enforced L_max (pre-existing gap).
  **Premise check (user, 2026-10-30):** G = 50k came from EOQ on Opus
  prices (§3), not from any source. For the actual main loop (Gemini Flash
  on Antigravity quota, free OpenCode models) cost barely binds, so the
  trigger should come from Q_knee (never measured). Two layers: (a) what to
  keep (records once from the raw log, verbatim user text, ledger, fact
  cards, value store, commit check) does not depend on 50k; (b) when and
  cache shaping (EOQ trigger, cache-ordered layout, keep-alive, T_wait,
  rollup tuning, warm-prefix fork) does. Proposal: write early, apply late
  (writer runs every ~50k so it sees small spans; raw messages stay in view
  until the apply point near Q_knee, then the oldest spans are swapped for
  their prepared records). User leans to an apply point of ~250k and to
  dropping the fixed 8k ledger cap if so. Not applied to DESIGN yet.
  Source verdicts that flip if compaction is late: exo (no compaction) is
  right below the knee; late triggers (deepseek ~69% of 1M, jcode 80%,
  unreal 50%) are closer to right than §0's "never at window full"; Pi's
  summary-of-a-summary weakness shrinks with 2-4 rewrites; warm-prefix fork
  is moot (cache is per-model, cost not binding); E06 (gains +35.7pp at
  32k -> +2.7pp at 128k) already pointed this way. Verdicts that hold:
  sliding/grid windows (Slate CLI, headlong) lose task and tool knowledge;
  headlong's lossless log + projection is our core. Every retention number
  so far (r2 Levels 181/200 vs Pi-EOQ 140/200) was measured at 50k; the gap
  at a late apply point is unmeasured.
  User: writer is the whole game; test writer changes writer-only, no Gemini
  reader. Next: Opus-low re-run after reset; decide the apply point and
  rewrite DESIGN §0/§3/§5 trigger + L_max; Q_knee needs a reader, so it is
  the one place Gemini is still required; Pi cache test is low priority.
- **2026-10-30, session 5 (route test A, `eval/runs/route-a`, AUDIT.md there)**:
  User decisions: trigger ~250k like Droid (lossless until then); the route
  question is Opus (medium) compacting in the main conversation at 250k vs
  Haiku writing every 50k; Levels prompt only; Droid vs composite prompts
  run later on the winning route only (both routes if the gap is <= 3);
  escalate 500k -> 750k -> 1M only if close. Writer-only scoring, no Gemini.
  Harness: plants v4 (`make_plants_v4`, 4 sets x 7 writer-only plants with
  distinct subjects, `insert_sets` token-spread placement, `present_near`
  co-located check), `LevelsConv` (view-size trigger, whole view as writer
  input), narrative budget uncapped (2.5% of span), `route_test.py`
  (dry/haiku50/opus250, labels dropped_by_writer / lost_in_rollup).
  Session: first ~501k (estimated) of 01a13ce4. Result: Opus 28/28, Haiku
  26/28 (dropped EC0 credential location and DL2 benchmark-scripts
  decision; both absent from its view entirely). No writer errors, no
  rollups. Opus view 8k history + 4k ledger (62 entries); Haiku 19k + 18k
  (235 entries). Read in full: Opus clean, deduplicated, correct; Haiku has
  duplicate ledger entries, stale state never superseded, a malformed entry
  and a stray "supersede" kind, and two misattributions in narrative
  (NDJSON put on extension/; an assistant decision credited to the user).
  Opus labelled the planted lines "unrelated statements" but kept them all.
  Caveats: est_tokens (3.2 chars/token) under-counts this JSON-heavy session
  ~1.5x, so Opus actually compacted at ~340k real tokens and Haiku spans
  were ~75k real; Opus call 2 reported 673k input ($2.84), most likely one
  internal retry. Replay cost: Haiku $0.33 (870k in), Opus $4.42 uncached;
  in real use Opus input is cached (~$0.5 per this session). Usage: 5-hour
  window 19% -> 40% (includes this conversation). One session, one run.
  By the agreed rule a gap of 2/28 is inconclusive -> next is 750k with a
  new plant set in 500-750k, pending user go-ahead (Opus ~25-30% of a Pro
  5-hour window per run).
- **User (2026-10-30)**: route decided: **Opus compacting in the main
  conversation at ~250k** (no 750k step). Next: Levels vs Droid vs composite
  prompts on that route.
- **2026-10-30, session 5 (prompt test, Haiku, `eval/runs/prompt-a`)**: three
  designs compacting at the 250k view trigger (real ~340k tokens per writer
  call on this session), Haiku writer, first ~1M (est) of 01a13ce4, plants
  v4 x 8 sets (56, distinct subjects, no clashes, none code-carried, all
  compacted 4x). Arms: `LevelsConv`; `Droid` (Factory's default legacy
  10-section prompt and update wrapper, verbatim, soft cap 4k); `Composite`
  (Droid base + Capy decisions/uncertainties/cautions + Amp verified facts /
  command recipes + adaptive-prompt provenance rules, update-in-place,
  budget 2.5% of compacted tokens, plus code-kept user messages and fact
  cards). Kept (all must co-located): **Levels 18/56, Composite 6/56, Droid
  0/56**; without the env kinds (EH, EC, which Droid never asks for):
  12/40, 6/40, 0/40. No writer errors, no rollups. Levels loses per span
  (by set pair 3/14, 9/14, 0/14, 6/14; record 3 only ~800 tokens); the
  summary designs lose by rewriting (Composite kept only sets 4-7; it lists
  earlier abandoned approaches as bare nouns without reasons and keeps
  credential files without key names; Haiku used ~5k of a ~24k budget).
  Cost ~$0.73-0.75 each. Reading: on a weak writer, one 250k span loses
  most one-liners (Haiku at ~75k-real spans kept 26/28 in route-a), so the
  250k in-conversation route depends on a strong writer; on flash-model
  days it needs smaller spans or a strong writer. Ranking on Haiku:
  Levels > Composite > Droid. Single run.
- **2026-10-30, session 5 (composite v2, Haiku)**: the first "composite"
  was built on Droid's rewrite-the-summary base and left out Levels'
  write-once records, so it was not best-of-each (my mistake, user caught
  it). `CompositeV2` = Levels records + ledger, plus Droid's current-state
  block (`<state>`, <=800 tokens, rewritten each event, latest kept), plus
  entry kinds Capy/Amp show and Levels lacked (caution, command,
  uncertainty), plus Droid adaptive-prompt rules (who decided; no
  proposal->decision; verified only if tool output shows it). Droid's
  plan carry-over is in the design but this Codex session has no plan
  tool calls. Haiku, same 1M build: **v2 24/56 vs Levels 18/56** (DL 6 v
  3, DP 6 v 4, DN 3 v 2, FA 6 v 3, DE 0 v 0, EH 0 v 2, EC 3 v 4); $0.81 v
  $0.75; no errors. Read: state block correct and useful (current work,
  pending, latest request, next step, standing rules); cautions, commands
  and uncertainties useful; some near-duplicate cautions and a few ops
  filed under "retire"/"supersede" kinds. User's rule: small gaps are
  noise; better output decides. **v2 is the go-to design.** Next, after the
  5-hour reset: Opus v2 on the same build (acceptance), Sonnet if usage
  allows. Usage now 76%.
- **Checkpoint 2026-10-31 ~00:50 IST (5h usage 92%, resets 01:10)**:
  Done: v2 prompt reviewed for counterproductive parts; two rewrites tested
  on Haiku (same 1M build): v2b (standalone prompt: no restated lists,
  rules only as directives, commands only if not obvious, Droid's "durable
  sources" rule, passing-mention decisions, op examples) kept 16/56; v2c
  (v2b plus "record choices even if visible on disk / even without tool
  output") kept 12/56 (record 3 only 257 tokens). First v2 (now
  `composite_v2a`) kept 24/56. Ledgers shrank 132 -> 109 -> 71: the longer,
  rule-heavier prompt makes Haiku write less (or Haiku at 340k spans is very
  noisy; one run each). Reverted `V2_SYSTEM` to the first v2 prompt text
  (verified identical length); kept the non-prompt changes: Droid plan
  carry-over by code (`<plan>`) and view order (ledger, then state and plan,
  then raw recent messages). Dry run clean (4 cuts, 56 compacted, 0 by
  code). Run files: `eval/runs/prompt-a/{view,meta,score}.composite_v2{a,b,c}.haiku.*`.
  Next: one Haiku run of the restored v2 (also shows Haiku's run-to-run
  noise vs 24/56); then rewrite DESIGN.md around composite v2 at the ~250k
  in-conversation trigger; optional Sonnet-medium v2 confirmation.
  Open: rule for flash-model main loops (one 250k span loses most
  one-liners on a weak writer; write every ~50k in the background or use a
  strong writer); whether to drop near-duplicate cautions/commands some
  other way than prompt rules (they cost tokens, not facts).
  Files touched this session: eval/harness/{models.py, policies.py,
  plants.py, run.py, route_test.py (new), writer_only.py (new)},
  eval/runs/{route-a, prompt-a} (new), HANDOFF.md.
- **2026-10-31 ~00:20 IST, session 6 (smoggyowo account; fate1ess limited
  to 01:10)**: the first re-run of the restored v2 failed on writer call
  4/4 (5-hour limit); its 40/56 is invalid, kept as
  `*.composite_v2.haiku.failed.*`. Added a writer-reply cache to
  `route_test.py` (`runs/<out>/cache.<tag>/`, keyed by exact input, only
  successful replies): re-running the same command after a failure replays
  calls 1..k-1 and resumes at call k. Valid re-run on the default account
  (`CLAUDE_CONFIG_DIR` unset): **restored v2 32/56** (DL3 DP6 DN4 FA6 DE3
  EH2 EC8; ledger 78; records ~3.6k/2.3k/2.3k/1.8k; $0.79; 0 errors).
  Same prompt as v2a (24/56); the only changes since are plan carry-over
  (unused: no plan calls in this session) and view order (does not affect
  presence), so **Haiku's run-to-run noise on this build is about +-8/56**.
  Per set (8 sets): v2a 3,3,5,1,5,5,1,1; v2 4,4,6,6,5,5,1,1; Levels
  1,2,4,5,0,0,3,3. Both v2 runs lose sets 7-8 (last span). Reading: v2
  beats Levels in both runs (24, 32 vs 18); v2b/v2c (16, 12) are below
  both v2 runs, so the revert stands. v2 stays the go-to design.
  Next: rewrite DESIGN.md around composite v2 at the ~250k
  in-conversation trigger; optional Sonnet-medium v2 confirmation; the
  flash-main-loop rule is still open.
- **2026-10-31 ~00:45 IST, session 6 (cont.): Sonnet-medium, v2 / v2b / v2c,
  one run each, same 1M build** (`--model sonnet` added; v2b and v2c restored
  as their own designs `composite_v2b`, `composite_v2c` in policies.py; v2
  unchanged). Kept: **v2 0/56, v2b 0/56, v2c 2/56**; ledgers 73/55/73;
  ~$3.0 each; 0 writer errors. Not a parsing bug: in 10 of 12 records
  Sonnet's narrative names the planted lines and drops them on purpose, e.g.
  "Unrelated asides in the span (eslint/undici pins, ... a `.env.deploy`
  GitHub key, a Linear token path ...) were noise; I recorded none" and "did
  not correspond to work in this repo and are not recorded as facts".
  **Eval validity finding:** v4 plants are single assistant lines about a
  project that is not the session's (zod pins, `test/` vs `pipeline/`
  helpers, batch sizes), with no tool call or follow-up tied to them. A strong
  writer correctly reads them as stray text; Haiku records them without that
  judgment. So the prompt-a numbers measure a writer's willingness to record
  orphan lines as much as its retention, and **no prompt can be ranked on a
  frontier writer with these plants**. The Haiku ranking (v2 > Levels >
  v2b/v2c) stands only as "on a weak writer that records everything".
  Next (needs the user's sign-off, per the eval-audit rule): plants woven
  into the session's own work (about the real files, followed by tool calls
  that act on them, referred to again later), audited per plant before any
  run; then re-run v2/v2b/v2c on Sonnet. Run files:
  `eval/runs/prompt-a/{view,meta,score}.composite_v2{,b,c}.sonnet.*` and
  `cache.composite_v2*.sonnet/`.
- **2026-10-31, session 6 (cont.): read-through verdict on the Sonnet
  records (user: no more evals; judge by reading).** Read all 12 records
  (4 spans x v2/v2b/v2c) against the session's user messages and assistant
  conclusions. Op totals: v2 18 decision, 2 directive, 7 command, 7
  failed_approach, 6 uncertainty, 13 env_fact; v2b 17/7/0/2/1/10; v2c
  20/9/0/5/4/14. Record sizes: v2 9.5k/9.2k/17.1k/17.6k chars, v2b
  10.3k/7.9k/10.3k/8.8k, v2c 11.3k/10.4k/9.1k/16.1k. No factual errors
  found in spot checks (41/59 replayed answers, 604 tests, 71 segments,
  7h25m all match). **Ranking: v2c > v2 > v2b.** v2c: keeps the user's
  rules word for word as directives (feed rules, "dont change anything",
  the user:1040 authorization, the "making things up" correction) and keeps
  technical detail (ffmpeg -fps_mode trap, run-id chain, open items); best
  state blocks. v2: richest technical record (commands, failed approaches,
  exact hashes, one decision per user answer in span 2, and it flagged the
  answer-3 vs written-rule conflict as an uncertainty), but turns user rules
  into cautions (2 directives total) and writes `user:{{N}}`. v2b: cleanest
  and shortest, but drops commands, most failed approaches and
  uncertainties, and bundles the user's 11 answers into one op. Caveat:
  one run each; span 4 ends at 1063 (v2) vs 1065-1070, so v2b/v2c also
  cover the 6186df06 rework. On Haiku, v2 stays the pick (v2b/v2c made
  Haiku write about half as much).
- **2026-10-31, session 6 (cont.): synthesis from reading only (user: "NO
  EXTRA EVAL"). Read the Haiku records, the two previous sessions
  (999988d6, 6e008f6a) and all Sonnet records.**
  **CORRECTION to the ~00:20 entry: the "32/56" Haiku v2 re-run is invalid,
  and the "+-8 noise" claim is withdrawn.** One writer call refused the task
  ("I can't write this record from what's here ... The working directory I've
  been given is `daemon-v2\references\compaction\eval\harness`"), the retry
  also had no `<headline>`/`<narrative>`, and `Levels.event` silently fell
  back to a Lean record (record 2's headline is a planted line copied word
  for word; sets 3-4 jump to 6 kept each). Its span-4 reply has state and
  narrative but 0 ops. **Harness bug 1:** a reply without sections still
  falls back to Lean silently (the WRITER FAILED flag only catches API
  errors). **Harness bug 2:** `claude -p` runs with cwd = the harness folder
  inside daemon-v2, so Claude Code's own context (cwd, project) reaches the
  writer; Haiku sometimes decides the Lisbon span "doesn't match" and
  refuses or writes a confused record. Seen in v2 re-run call 2, v2c call 3
  (446 output tokens; its record quotes the harness cwd) and Levels call 3
  ("This span is a log of a different session"). Fix before any future run:
  launch the writer from an empty temp folder with no project context, and
  treat a reply without sections or ops as a writer failure. In production
  the writer is the agent itself, so this mismatch does not arise.
  **What survives:** Haiku v2a (24/56, 4 clean calls) and v2b (16/56, 4
  clean calls, but 3.7-5k output tokens per call vs v2a's 5-29k). v2c and
  Levels on Haiku are each contaminated by one confused call. The Sonnet
  runs are clean (12/12 calls have ops), but planted facts can't score a
  strong writer. **So no eval ranks the prompts; the read does.**
  **Epiphany (what actually moved quality, in every run read):**
  1. Skip clauses shrink output on every model ("do not restate the lists",
     "commands only if not obvious", "project files can be re-read"): Haiku
     wrote about half as much, and Sonnet wrote 0 commands under v2b/v2c vs
     7 under v2. Ask for what to include, never for what to leave out.
  2. A kind that is listed but never defined goes unused: v2 never defines
     `directive`, so Sonnet v2 wrote 2 and turned the user's rules into its
     own cautions; v2c defines it and wrote 9, word for word.
  3. Bundled answers lose detail: v2 wrote one decision per user answer;
     v2b/v2c folded 11 answers into one op.
  4. Strong writers make their own cut: Sonnet listed what it skipped
     ("Process notes ... treated as noise"). Make that official as an
     `<omitted>` line, which turns silent loss into a known gap (the
     "make losses visible" idea from 2026-10-30).
  5. "Verified only if tool output shows it" leaked into "record only if
     tied to tool output" (Sonnet's stated reason for dropping lines). It
     must govern the label, not whether to record; that is the in-passing
     decision class every design kept 0/8 of.
  **Best prompt: v2d = v2c + those fixes** (also fixes v2's literal
  `user:{{id}}`). Full text and rationale in `WRITER_PROMPT_V2D.md`.
  Untested by design (user ruled out more evals); v2 stays the known-good
  fallback. **Remaining scope:** the two harness bugs above (only matter if
  evals resume); production must treat a reply without sections or ops as
  a failed write and retry, never Lean; duplicate cautions and mislabelled
  ops are cosmetic; the flash-main-loop rule is still open; then rewrite
  DESIGN.md around composite v2d at the ~250k in-conversation trigger.
- **2026-10-31, session 6 (cont.): DESIGN.md v3.0 written; v2d on Sonnet
  medium, one run "for the vibes" (user asked).** DESIGN v3 = composite v2d,
  written by the main model in its own conversation at ~250k (early fork at
  0.9 x A with identical settings), state + plan blocks, nine entry kinds,
  writer validation (no silent copy), flash-day rule open (§3.3 a/b/c).
  Old v2.2 kept as `DESIGN-v2.2-levels.md` (references/ is not in git).
  Harness fixes first: writers run from an empty temp folder
  (`models.WRITER_CWD`); a reply without sections now sets a writer error
  (no silent Lean); `<omitted>` is appended to the record narrative;
  `CompositeV2d` added (`composite_v2d`). Dry run clean.
  **v2d Sonnet result:** 4 clean calls, 66 ledger entries, $2.98, 0/56
  plants kept. The `<omitted>` line worked as designed: every record listed
  the planted lines by log id ("Unrelated or contradictory assistant
  remarks ... [log:32,log:47,...]"), so in real use they would be known
  gaps, not silent ones. `user:{{` is gone. Ops: directive 6, decision 19,
  env_fact 16, caution 8, open_item 6, uncertainty 3, command 2,
  failed_approach 2, supersede 4. Read vs v2c: same accuracy and state
  quality; span 2 lists all 13 answers in the narrative and 4 answer-level
  decision ops (v2c: 1 op, v2: 6); commands came back (2 vs 0; v2 had 7);
  directives slightly lower (6 vs 9: span 4 put "dont change anything" and
  the user:1040 authorization into decision whys, not directives); fewer
  failed approaches (2 vs 5; the ffmpeg -vsync trap is missing and is not
  named in `omitted`). The state blocks still list standing rules despite
  "rules go in directives" (harmless). `<omitted>` names only the noise it
  rejected, not ordinary items it chose to skip. Verdict: v2d is about as
  good as v2c, with the omitted line and the fixed placeholder as clear
  gains; one run, so the directive/failed-approach differences are within
  run-to-run variation. v2d stays the design prompt.
- **2026-10-31, decision (user): flash days accept the loss** (DESIGN §3.3
  option c). The main model writes its own record at A with the same v2d
  prompt, whatever the model; no background side writer, no separate
  frontier writer. DESIGN §0, §3.3, §6.5, §13 and §14 updated. Open items
  left: Q_knee per model, recall push cache safety, whether the agent uses
  `omitted`, token-estimate calibration.
- **2026-10-31, session 6 (cont.): user answers to the open items** -- (1)
  A = 250k as in Droid, no per-model knee; (3) searching on `omitted` is up
  to the agent; (4) skip token-estimate calibration; (2) build a Pi
  extension replacing Pi's default compaction and measure cache hits on
  Gemini 3.8 Flash via pi-antigravity, at high thinking.
  **Built `pi-extension/`** (index.ts, request.ts adapted from
  pi-cached-compaction (MIT), README.md): v2d in-conversation request (the
  last main transcript, system prompt and tools included, plus the
  instruction; same model, thinking and sessionId); records, ledger, state
  and plan kept in the compaction entry's `details` and rendered by code; a
  reply without headline/narrative/state, or without ops, is retried once,
  then the compaction is cancelled (no Pi fallback, no copy); an earlier
  Pi-written summary is carried forward as a record; narrative budget is
  clamp(2.5% of span, 1.5k, 8k); refuses `overflow` with a clear reason
  (the in-conversation request can't fit); every turn and compaction call is
  logged with cache usage (`DAEMON_COMPACTION_LOG`, default
  ~/.pi/agent/daemon-compaction.jsonl); `DAEMON_COMPACTION_MODE=log-only`
  lets Pi compact while still logging. Production setting for Gemini 3.8
  Flash (window 1,048,576): `reserveTokens` 798576.
  **Tests (scratch workspace, project settings via `-a`):** run 1 (40k
  trigger): one compaction, 92.1% of its 45.4k prompt from cache, 18k
  output, 126 s; record good (rule as directive e1, verbatim user message,
  correct state); the final answer quoted the rule exactly. Run 2 (ours) vs
  run 3 (Pi default), 25k trigger, 6k kept, 2 compactions each: DESIGN
  §12.6 table. Compaction prompt cached 69% vs 0%; summaries 9.9k vs 1.8k
  chars; whole run ≈ $0.024 vs $0.014 (catalog prices); Pi's summarizer saw
  ~1.6k tokens for ~37k of context (tool results cut to 2,000 chars). After
  any compaction, the first request with the new head misses the cache;
  runs of misses at 9-12k contexts suggest a minimum cacheable size above
  ~10k on Antigravity. **Gotcha:** `pi --print` launched from a background
  shell hung before its first request (3 s CPU, no network) until stdin was
  closed (`< /dev/null`). Recall push inside tool results is still
  unmeasured (the extension has no push yet).
- **2026-10-31, session 6 (cont.): Q&A + push cache test.** (1) The
  extension's compaction cache share (58-92%) is not a bug: every
  compaction read ~100% of the previous request from cache (41,779/41,800;
  24,759/24,753; 23,693/23,701). Only what was appended since the last
  request is uncached. That's the same in pi-cached-compaction; its ~99% is
  just a 667k session where one new tool result is tiny. (2) Droid trigger
  verified in `Reverse Engineer/droid-re/notes/60-context-and-compaction.md`:
  after each response, the last call's input + cacheCreation + cacheRead +
  output vs min(model input window, 250,000) (UI: 250K "recommended";
  Missions 500K); tail kept ~40k - 16k summary reserve - lists. Ours: 250k
  clamped to the window, ≥20k tail. (3) **Push cache test:** extension gets
  `DAEMON_PUSH_TEST=on` (appends a labelled ~300-token note to every tool
  result after the first). 3 control + 3 push runs, sequential, unique run
  ids, stdin closed, no compaction, Gemini 3.8 Flash high. Turns with
  previous request ≥15k: push 98.6% mean reuse (min 95%), control 91.1%
  (one random 0% miss in control-3). Notes saved in the session's tool
  results. **Push inside new tool results is cache-safe on Gemini via
  Antigravity.** Files: scratchpad pi-push/ (log-*.jsonl, sessions/). (4)
  User scope: this session is compaction only. Harness-build items (running
  jobs and skills re-announce, fault metric, branches, cross-session memory,
  recall/open tools) are for later. Within compaction, the commit gate is
  still unbuilt in the Pi extension.
- **2026-10-31, close-out (user): compaction work is done.** "fuck the commit
  gate and shi we have tested what we want." No commit gate in the Pi
  extension. Settled and tested: DESIGN v3 (composite v2d, 250k like
  Droid, in-conversation write), the v2d prompt, the compaction call
  reading ~100% of the previous request from cache, recall push being
  cache-safe on Gemini, and the head-to-head with Pi's default compaction.
  Left untried, not broken: the early background write (1-2 minute
  compaction stalls seen), a real 250k-size run, and the extension's rollup
  and retry paths (never triggered). The breakpoint-layout saving (records
  as separate cached blocks) only applies in our own loop; it is about one
  re-cache of the old records per compaction (~$0.02 per 3k on Opus).
- **2026-10-31, 250k run (user asked for the true cache %).** Production
  settings (reserveTokens 798576 -> 250k trigger, keepRecentTokens 20000),
  Gemini 3.8 Flash high, unique run id, stdin closed, 29 files (1.9M chars,
  scratchpad pi-250k/). 53 turns, 2 compactions: compaction calls 97.9% and
  96.5% cached (256,860 and 258,167-token prompts; 118 s and 103 s; 14.9k
  and 12.6k output; summary 15.2k then 31.2k chars; 18 active entries
  both times). All turns 90.4% cached; run ≈ $0.24 vs ≈ $0.73 uncached
  (catalog prices). First request after each compaction: 0 cached (28k,
  31k), then full reuse. After compaction 2 the ~9k unchanged start
  (system + record 1) was not reused: no partial-prefix reuse inside a
  changed message, or below Antigravity's minimum; undetermined. The final
  answer named f02-f06 correctly (all compacted twice) and quoted the rule
  without its "Rule for this whole task:" opening. Recorded in DESIGN §12.6.
