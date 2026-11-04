# FU-B: retention and memory follow-up

Scope: three questions on how long-session content is kept, searched and extracted. All paths are relative to ROOT = `C:\Users\dashi\Documents\daemon-v2\references\compaction`. Everything under `src/` was read only; nothing from it was run. Numbers below were computed with my own Python scripts (`python -I`) over the data files `seed-1.json`, `seed-2.json` and the Ori-Mnemos rankings JSON.

## Q1. omp-optchat planted-fact test (CHANGELOG line 155)

**Which test produced the numbers.** `bun run evidence:retrieval`, entry `src/repos/omp-optchat/scripts/retrieval-compare.ts`, with the logic in `src/repos/omp-optchat/scripts/retrieval/` (`synthetic.ts`, `strategies.ts`, `report.ts`). The CHANGELOG entry is `src/repos/omp-optchat/CHANGELOG.md:155`. The ticket is `src/repos/omp-optchat/.scratch/optchat-jev/issues/10-codemode-retrieval.md`, and its artifacts are `src/repos/omp-optchat/.scratch/optchat-jev/retrieval/seed-1.json` and `seed-2.json`. The test `src/repos/omp-optchat/tests/retrieval-compare.test.ts:61-75` pins the planting and the "chat_search finds a dropped topic" property.

**How facts are planted.** `synthetic.ts:110-148` builds 256 messages. Each of 12 facts gets its own slice of history, at a seeded position in that slice. The fact is one user message containing `Noting for later: the <topic> is <value>.` (`synthetic.ts:96`, `:137`). A topic is `<qualifier> <subject> <attribute>` drawn from fixed word lists (`synthetic.ts:25-27`). A value is a unique 5-digit number (`:125`). Each fact gets a `keep` level drawn uniformly from 1..5 (`:129`). Filler messages contain decoy sentences that repeat the topic words without the value (`synthetic.ts:42-46`, `:143`). Probes are `What is the <topic>?` (`scripts/retrieval/report.ts:56-62`), so they name the topic exactly and never the value.

**What the fake summariser keeps.** `fakeSummarizer` at `synthetic.ts:171-209`:
- Leaf requests (`Compaction: compress message ...`) keep a fact's topic phrase if its sentence is in the input (`:174-186`).
- Merge requests compute `level = log2(covering width)` (`:191`). A child's topic survives only while `(keepOf.get(topic) ?? 0) >= level` (`:196`).
- `render` never emits digits and pads to a fixed size (`:158-168`). The policy text says so explicitly: "It never contains a digit, so no value survives any level" (`:51-52`), and the test asserts it (`tests/retrieval-compare.test.ts:63`).

So the fake summaries contain the planted facts only in topic form, up to the keep level. The value is never in any summary at any level. A topic with keep k survives in lines covering at most 2^k messages.

**How "found" is scored.** Every navigator counts a hit when the bytes the agent receives contain the value: `strategies.ts:163` (zoom), `:227` (search pages), `:253` (prefetch block), `:280` (recall text), `:309` (beam output). The header of `strategies.ts` (lines 5-13) states this rule. There is no judgement step. The judge is a lexical overlap fake (`strategies.ts:95-122`).

**Navigation or content?** Both seed artifacts show the same pattern. I tabulated `seed-1.json` and `seed-2.json`:

| seed | view lines | fact topics named in view | zoom-only found | chat_search found | navigators found with topic in view | navigators found with topic NOT in view |
|---|---|---|---|---|---|---|
| 1 | 16 | 3 of 12 | 3/12 | 12/12 (9 of them not in view) | 3 of 3 | 0 |
| 2 | 16 | 5 of 12 | 5/12 | 12/12 (7 of them not in view) | 5 of 5 | 0 |

The navigators are zoom-only, zoom-depth, prefetch, chat_recall and beam. Every probe whose topic appeared in a view line was found, and no probe whose topic was dropped was found by a navigator. So the misses are content failures created by the fake summariser's drop rule. They are not navigation failures in these runs. The `inView` column is `line.text.includes(topic)` over view lines only (`scripts/retrieval/report.ts:71`).

The 3/12 and 5/12 numbers therefore measure the seeded keep rule, not a navigation strategy. The ticket says this itself: "a dropped topic gives them nothing to steer by" (`.scratch/optchat-jev/issues/10-codemode-retrieval.md:32`), and "the summariser is a rule" (`:34`). chat_search's 12/12 is a lexical match on the raw log, and the probes name the exact topic words (`:34`), which favours search.

**Caveats.** The summariser is rule-based and deterministic, so the drop rate is a design input, not a measured property of model summaries. The judge is word overlap. The value appears in the raw log by construction (`tests/retrieval-compare.test.ts:61-68` checks this).

## Q2. Ori-Mnemos LongMemEval by question type

**Harness.** `src/repos/Ori-Mnemos/bench/longmemeval-eval.ts`. Each question becomes a vault with one note per session, titled by session id (`:78-96`). The ranking is BM25 plus composite embedding, fused by RRF (`:146-175`). `vitality` is a constant 0.7 for every note (`:158-159`), so there is no recency signal. Frontmatter `created` dates are written (`:91`), but BM25 uses title, description and body only (`:117-132`). The record format is `question_id`, `question_type`, `corpus_ids`, `rankings`, `correct_docs` (= `answer_session_ids`) and `n_sessions` (`:205-212`). topK defaults to 50 (`:185`).

**Files.** `src/repos/Ori-Mnemos/bench/results/`. The 500-question run is `longmemeval-rankings-2026-09-19T22-56-38-787Z.json` (raw rankings) and `.jsonl` (metrics written by the official scorer through `bench/longmemeval-score.py:26-52`). The 3-question file `...22-45-26-734Z` is a smoke run and was not used.

**Method.** recall_any@k = 1 if any gold session is in the top k; recall_all@k = 1 if all gold sessions are. I recomputed both from the raw rankings. My any@1, @5 and @10 values match the official-scored `.jsonl` exactly on all 500 rows (0 mismatches). The official `evaluate_retrieval` source is not in the repo (`longmemeval-score.py:24` imports it from an external checkout), so I trusted the match, not the code.

**Abstention.** The file has 500 rows, including 30 with `_abs` ids. `docs/research/benchmarks.md` (section 5 protocol) says retrieval metrics should exclude the 30 abstention instances. The table below excludes them (n = 470). The all-500 totals are in the last paragraph.

Recall at k, 470 non-abstention questions:

| question_type | n | any@1 | any@5 | any@10 | all@5 | all@10 | gold sessions per question |
|---|---|---|---|---|---|---|---|
| knowledge-update | 72 | 0.944 | **1.000** | 1.000 | 0.944 | 0.986 | always 2 |
| temporal-reasoning | 127 | 0.827 | **0.953** | 0.976 | **0.772** | 0.850 | 1 to 6 (mostly 2) |
| multi-session | 121 | 0.876 | 0.959 | 0.983 | **0.653** | 0.826 | 2 to 5 |
| single-session-user | 64 | 0.938 | 1.000 | 1.000 | 1.000 | 1.000 | 1 |
| single-session-assistant | 56 | 1.000 | 1.000 | 1.000 | 1.000 | 1.000 | 1 |
| single-session-preference | 30 | 0.400 | 0.833 | 0.867 | 0.833 | 0.867 | 1 |
| **all** | 470 | 0.866 | 0.966 | 0.981 | 0.830 | 0.904 | |

Over all 500 rows, any@5 is 0.966, any@10 is 0.982 and all@5 is 0.820. The 30 abstention rows show any@5 0.967 and all@5 0.667 (small n).

Knowledge-update detail: top-1 is a gold session in 68 of 72 questions. Both gold sessions are in the top 5 in 68 of 72. Temporal-reasoning detail: 29 of 127 questions lack at least one gold session in the top 5.

## Q3. How much of a long session reaches omp's memory extraction

**Selection (which sessions).** Extraction runs at session startup, not at session end. `startMemoryStartupTask` runs only when `memory.backend` is local and the session is not a subagent (`src/repos/oh-my-pi/packages/coding-agent/src/memories/index.ts:133-143`). Phase 1 then phase 2 run in order (`index.ts:358-362`). Phase 1 scans the `.jsonl` files in the current session's session directory (`collectThreads`, `index.ts:673-736`, which reads `getSessionDir()` and excludes the current thread at `:726`). The claim query in `src/repos/oh-my-pi/packages/coding-agent/src/memories/storage.ts` does the following:
- takes the newest `threadScanLimit` = 300 threads (`storage.ts:207`);
- caps claims per startup at `maxRolloutsPerStartup` = 64 (`:218`);
- keeps only `source_kind` cli or app (`:220`);
- skips sessions newer than 12 h idle and older than 30 days (`:221-222`);
- skips sessions already extracted at their current mtime (`:224-227`).

Defaults are in `src/repos/oh-my-pi/packages/coding-agent/src/memories/settings.ts:31-37, 39-45, 77-81`. Concurrency is 8 (`settings.ts:39-40`).

**Truncation (which part of a session the extractor sees).**
- Only `type === "message"` entries are considered (`index.ts:759`). Compaction entries are not, so a session's own compaction summary never reaches the extractor. The entry type is `compaction` (`src/repos/oh-my-pi/packages/coding-agent/src/internal-urls/history-protocol.ts:264-272`).
- Per message, `shouldPersistResponseItemForMemories` (`index.ts:738-750`) keeps user, assistant, system and developer messages. Tool results are kept only for `bash`, `eval`, `read` and `grep`, and only when 1 to 32,000 characters long. Edit, write, web and other tool results are dropped. Thinking and redacted-thinking blocks are removed (`index.ts:768-770`).
- The budget is `budgetTokens = min(phase1InputTokenLimit, floor(modelMaxTokens * rolloutPayloadPercent))` (`index.ts:885-888`). `phase1InputTokenLimit` defaults to **4000** (`settings.ts:77-81`) and `rolloutPayloadPercent` to 0.7 (`settings.ts:71-75`). `modelMaxTokens` is the model's context window (`index.ts:1361-1367`), so the budget is 4000 tokens for any model with a window of at least about 5,700 tokens, including 1M-context models.
- The builder `buildStage1RolloutItems` (`index.ts:829-864`) uses `maxChars = tokenLimit * 4` = **16,000 characters**. The head gets 60% (9,600 characters) and the tail 40% (6,400 characters) (`index.ts:834-836`). Head messages are read from the front until the head exceeds 16,000 characters, then the first 9,600 are kept (`:838-850`). Tail messages are read from the back, then the last 6,400 are kept (`:852-863`). The middle is replaced by the literal string `...[truncated]...` (`:863`).
- If the whole persistable transcript is under 16,000 characters, nothing is truncated (`:847-849`).
- The same 60/40 rule is applied again at `index.ts:1352-1358`, for `truncateByApproxTokens`, used for consolidation input and injection.
- **There is no chunking.** Phase 1 makes one completion call per session (`index.ts:895-915`). Output is capped at `max(1024, min(4096, 0.2 * modelMax))` tokens (`index.ts:907`). The extraction prompt is `stage_one_system.md:1-19` and `stage_one_input.md:1-6`.

**What fraction of a 1M-token session reaches the extractor.** The extractor sees at most 16,000 characters. For a session of about 1M tokens, which I assume is roughly 4 MB of text (about 4 characters per token), the share is about 16,000 / 4,000,000 = **0.4%**, or about 0.8% if half of the session is non-persistable. The share is the same for every session above about 4,000 tokens, because the budget does not scale with session size. The head is roughly the first 9,600 characters, which is about the first few messages. The tail is roughly the last 6,400 characters, about the last few messages. The middle of the session is excluded, and the extractor is told only `...[truncated]...`, with no count or summary. The unit tests check parity with a whole-file reference and cover reasoning removal (`src/repos/oh-my-pi/packages/coding-agent/test/memories/stage1-input.test.ts:8-31, 82-116`), but nothing checks that the middle is represented.

**Documentation.** `src/repos/oh-my-pi/docs/memory.md:76` says phase 1 "reads a session history". It does not mention the 4000-token head/tail cut. `docs/memory.md:130` documents `phase1InputTokenLimit` as a "per-session extraction input cap", which is accurate but not explained.

**Stage 2 (consolidation).**
- Input is the newest 200 per cwd, ordered by `source_updated_at` descending (`storage.ts:528-537`; `index.ts:525`).
- `raw_memories.md` is written with one block per session, headed by `thread_id` and `updated_at` (`index.ts:977`, `:986-996`).
- `rollout_summaries` are written one file per session (`index.ts:954-974`), and read back sorted by filename, not by date (`index.ts:998-1013`). Filenames are the thread id plus a slug (`index.ts:1191-1199`).
- Consolidation input is truncated to 20,000 tokens (80,000 characters) for raw memories and 12,000 tokens (48,000 characters) for summaries, each with the 60/40 cut (`index.ts:1034-1039`). Output is capped at 8,192 tokens (`index.ts:1053`).
- The model is asked for `memory_md`, `memory_summary` and `skills`, and told to "remove stale or contradictory guidance" and to treat memory as advisory (`src/repos/oh-my-pi/packages/coding-agent/src/prompts/memories/consolidation.md:21-30`). That staleness judgement is left to the model. Code only prunes stale rollout summary files (`index.ts:969-974`). `MEMORY.md`, `memory_summary.md` and `skills/` are rewritten wholesale (`index.ts:1119` and the skill writer).

**Injection caps.**
- `memory_summary.md` is injected at session start, truncated to `summaryInjectionTokenLimit` = **5000** tokens, about 20,000 characters, with the 60/40 cut (`index.ts:222-223`). Captured lessons share the same budget (`index.ts:231-233`). The default is in `settings.ts:89-93`.
- `MEMORY.md` is not injected. It can be read on demand as `memory://root/MEMORY.md` (`docs/memory.md:38-41`).
- `learned.md` holds at most 100 lessons, each up to 2,000 characters (`index.ts:1421-1424`).
- Injected memory is labelled "may be stale, verify against repo" (`src/repos/oh-my-pi/packages/coding-agent/src/prompts/memories/read-path.md:14-16`).

## Implications

- **(a) Recovery path.** Use exact-text search over the raw log as the recovery path, with summaries as the first hop. In the planted-fact runs, chat_search reached every fact whose topic the summaries had dropped (16 of 16 such probes across two seeds), and no summary navigator did (`src/repos/omp-optchat/.scratch/optchat-jev/retrieval/seed-*.json`). This is a synthetic result: the summariser is a rule, and probes name the exact topic words, which favours lexical search.
- **(b) Stale facts.** Search over past sessions does not, as built, handle stale facts. Ori's harness has no recency signal (`longmemeval-eval.ts:158-159`). Knowledge-update recall is high (any@5 = 1.000), but gold is two sessions per question and the metric does not check which one ranks higher, so a stale session can outrank the updated one unnoticed. Add time ordering or supersession to the reader, and do not claim staleness is handled from retrieval recall alone. The gold-pair structure is inferred from the 2-session count; the dataset is not in the repo, so I could not confirm the dates.
- **(c) Session-end extraction.** A single 4,000-token head/tail call covers about 0.4% of a 1M-token session, and omp extracts at the next startup after 12 h idle, not at session end. If we build extraction, use chunked map-reduce over the whole session, keep the session's compaction summaries as input (omp drops them at `index.ts:759`), and extract at session end.
- **(d) Consolidation scale.** omp's stage 2 sees at most 200 sessions and 80k plus 48k characters of text, with the middle silently cut. If we exceed that, consolidate hierarchically: merge per-session extractions in groups, then merge groups.
- **(e) What extraction keeps.** omp keeps only bash, eval, read and grep results of 32 KB or less, and drops edit and write results (`index.ts:745-748`). Decisions made through edits are therefore invisible to the extractor unless the user or assistant states them in text.
- **(f) Docs gap.** `docs/memory.md` does not state the 4000-token cap or the middle exclusion. Treat the docs as incomplete on this point.

## Sources

- `src/repos/omp-optchat/CHANGELOG.md:155`
- `src/repos/omp-optchat/scripts/retrieval/synthetic.ts:110-209`
- `src/repos/omp-optchat/scripts/retrieval/strategies.ts:5-13, 95-122, 163, 227, 253, 280, 309`
- `src/repos/omp-optchat/scripts/retrieval/report.ts:56-71`
- `src/repos/omp-optchat/.scratch/optchat-jev/issues/10-codemode-retrieval.md:19-36`
- `src/repos/omp-optchat/.scratch/optchat-jev/retrieval/seed-1.json`, `seed-2.json`
- `src/repos/omp-optchat/tests/retrieval-compare.test.ts:61-75`
- `src/repos/Ori-Mnemos/bench/longmemeval-eval.ts:78-96, 146-175, 183-212`
- `src/repos/Ori-Mnemos/bench/longmemeval-score.py:24-52`
- `src/repos/Ori-Mnemos/bench/results/longmemeval-rankings-2026-09-19T22-56-38-787Z.json` and `.jsonl`
- `src/repos/Ori-Mnemos/docs/research/benchmarks.md` (section 5 protocol)
- `src/repos/oh-my-pi/packages/coding-agent/src/memories/index.ts:133-143, 358-362, 673-736, 738-770, 829-864, 885-915, 954-1013, 1034-1058, 1191-1199, 1352-1367`
- `src/repos/oh-my-pi/packages/coding-agent/src/memories/storage.ts:207-227, 528-537`
- `src/repos/oh-my-pi/packages/coding-agent/src/memories/settings.ts:31-93`
- `src/repos/oh-my-pi/packages/coding-agent/src/internal-urls/history-protocol.ts:264-272`
- `src/repos/oh-my-pi/packages/coding-agent/src/prompts/memories/stage_one_system.md`, `stage_one_input.md`, `consolidation.md`, `read-path.md`
- `src/repos/oh-my-pi/packages/coding-agent/test/memories/stage1-input.test.ts`
- `src/repos/oh-my-pi/docs/memory.md:24-132`
