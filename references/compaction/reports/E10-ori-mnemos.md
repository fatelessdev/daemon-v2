# E10: Ori Mnemos (aayoawoyemi/Ori-Mnemos) - how it writes, retrieves and injects agent memory, and what it means for compaction

Source: `src/repos/Ori-Mnemos/` (HEAD commit `236ecaf4`, 2026-10-01; package `ori-memory` 0.8.1). All citations are relative to ROOT. Every mechanism claim below was read in code unless marked **[claimed]** (README/docs/blog only) or **[client]** (behaviour of the host agent such as Claude Code, which is not in this repo and was not verified). No repo code was executed; `node` was used only to parse JSON result files.

---

## 1. What it is

- **Ori Mnemos** is a local, markdown-first persistent memory system for AI agents, shipped as an npm package (`ori-memory`, `package.json` version 0.8.1, `bin: ori`) and as an MCP stdio server (`ori serve --mcp`, 16 tools, 5 resources; `src/repos/Ori-Mnemos/src/cli/serve.ts:514-1016`). It is not an agent loop and does not manage a context window. The host agent (Claude Code, Hermes, OpenCode, Cursor, Codex) calls it; `ori bridge <target>` writes hook scripts, MCP config and a CLAUDE.md snippet into the host (`src/repos/Ori-Mnemos/src/cli/bridge.ts:30-135, 313-334`).
- **Language and size:** TypeScript (ESM) with `better-sqlite3`, plus `.mjs`/`.js`/Python adapter scripts. About 22.5k lines across `src/cli`, `src/core`, `src/providers` and `adapters/` (my `wc -l`). Apache-2.0. Local embeddings via `Xenova/all-MiniLM-L6-v2` (`scaffold/ori.config.yaml:59`).
- **Maturity:** single primary author; the repo's own roadmap lists 324 stars (`docs/TODO-2026-09-19.md:17-27`). The repo contains its own adversarial audits (`docs/reaudit-2026-09-15/*.md`, `docs/falsification/*.md`). I used them to cross-check my own reading; where they agree with code I cite the code. The README header still says v0.7.0 while `package.json` says 0.8.1 (`README.md:9`).
- **Core idea:** notes are markdown files with YAML frontmatter; wiki-links are graph edges; a derived SQLite index (`.ori/embeddings.db`) holds vectors, BM25 postings, graph metrics and learned ranking state. The README calls this "Recursive Memory Harness" (`README.md:365-381`), which is their framing, not an external standard.
- **Context relevance:** Ori never summarises conversation text and never counts tokens (`grep -i token src` finds only BM25 tokenizer hits). Its only automatic contact with the context window is (a) the MCP `instructions` string, (b) SessionStart hook stdout, and (c) tool results that the agent asks for. There is no per-turn injection.

---

## 2. Context pipeline (one long session)

Assume Claude Code with `ori bridge claude-code` and default `auto` activation, which installs hooks SessionStart=`orient.mjs`, Stop=`capture.mjs`, PostToolUse(matcher `Write`)=`validate.mjs` (`src/repos/Ori-Mnemos/src/cli/bridge.ts:65-107`; global variant at `:109-136`).

**Step 0. Install (once).** The bridge copies the three hook scripts (`bridge.ts:313-320`), appends a CLAUDE.md snippet guarded by a sentinel (`bridge.ts:322-334`; text in Prompts P7), and registers the MCP server. The snippet tells the agent to call `ori_orient`, which no longer exists (see Section 8).

**Step 1. MCP server start (once per session).** `runServeMcp` computes `instructions` once, at start (`src/repos/Ori-Mnemos/src/cli/serve.ts:168`). `buildInstructions` returns either the first-run onboarding script (identity empty) or a fixed string plus the first 1000 characters of `self/identity.md` body (`serve.ts:94-137`, specifically `:130`). The string is set on the `McpServer` constructor (`serve.ts:432-435`). Whether the host places it in the system prompt is **[client]**. It is not refreshed when `ori_update` rewrites identity mid-session, because it is computed once.

**Step 2. SessionStart hook.** `orient.mjs` finds the vault (`ORI_VAULT` or walks up for `.ori`), runs `ori health` with an 8 s timeout, and prints up to roughly 20 lines (`adapters/claude-code/hooks/orient.mjs:21-107`):
`Vault: N notes`; inbox count and first 5 names; `Fading: N` with the top 3 notes by vitality below 0.2; orphan and dangling counts; `Project context: <git repo name>`.
Whether this stdout becomes model context is **[client]** (Claude Code documents SessionStart stdout as context; not verified here). The Hermes equivalent is `adapters/hermes/plugin/hooks.py:30-81`. In OpenCode, `session.created` injects the onboarding prompt only when identity is blank (`adapters/opencode/plugin/lifecycle.js:204-300`).

**Step 3. Session boot digest (optional, identity text asks for it).** `ori_wake` calls `runWake` (`src/repos/Ori-Mnemos/src/cli/wake.ts:10-46`). Budget default is 96 lines (`serve.ts:520`). Sections and caps (`src/repos/Ori-Mnemos/src/core/wake.ts:99-108`):
identity line (1), active goals (8, bullet lines of `self/goals.md`), reminders due (6, dated items due or upcoming), daily recent (20), warm notes (10), vault vitals (4: note count, inbox count, zones), notices (2).
Drop order when over budget: notices, vitals, warm notes, daily, reminders, goals (`wake.ts:219-226`).
**Two defects visible in code:**
- `warmNotes` is initialised to `[]` and never populated (`src/repos/Ori-Mnemos/src/core/wake-sources.ts:44`; the only non-empty use is in tests). The warm section is always empty in production.
- The "activity"/daily source is `ops/today.md` (`wake-sources.ts:21`), but the scaffold and `ori_update file=daily` use `ops/daily.md` (`scaffold/ops/daily.md`, `serve.ts:146`). On a default vault, what the agent writes to daily never reaches `ori_wake`.

**Step 4. Each turn.** Nothing is injected automatically. The bridge and adapters register no UserPromptSubmit, PreToolUse or PreCompact hook (grep of `src/` and `adapters/`). Context grows only through explicit tool calls the agent makes.

**Step 5. Retrieval calls and what comes back.**
- `ori_query_ranked(query, limit=10)` runs `runQueryRanked` (`src/repos/Ori-Mnemos/src/cli/search.ts:188-820`). Order of stages:
  DB open and index sync (`:224-266`) → graph metrics and vitality (`:284-293`) → intent classification (`:295`, `src/core/intent.ts:112-141`) → composite dense score (`:388`, `src/core/engine.ts:759-897`) → BM25 (`:420`, `src/core/bm25.ts:105-137`) → PPR from entity seeds (`:441`) → warmth (`:464`) → co-occurrence PPR (serve path only, `src/cli/serve.ts:820`) → score-weighted RRF (`:537`, `src/core/fusion.ts:93-170`) → gravity, hub, resolution dampening (`:557, :567, :577`, `src/core/dampening.ts`) → optional cross-encoder (off by default, `src/core/config.ts:212-217`) → Q-value rerank `phaseB` (`:630`, `src/core/rerank.ts`) → archived filter (`:665`) → trim → exploration injection (`:681`, `src/core/tracking.ts:81-130`) → side effects (access log `:688`, access counter `:721`, activation boosts `:742`, retrieval log `:781`).
- **Return shape:** `{success, data:{query, intent, results:[{title, score, signals, spaces, metadata}], count}}` (`search.ts:86-100`, `src/repos/Ori-Mnemos/src/core/ranking.ts:1-20`). No note body and no description. The agent must `Read` `notes/<title>.md` to see content.
- `ori_explore(query, limit=15)` (`serve.ts:852-933`) uses PPR α=0.45 and attaches a snippet per note: description (≤200 chars), first 150 characters of body, type, up to 8 links (`src/repos/Ori-Mnemos/src/core/explore.ts:152-186`; config `src/core/config.ts:246-262`). The `include_content` flag is not read by the core path (`explore.ts:421-424`), so snippets are always built.
- `ori_warmth(context)` (`serve.ts:935-952`) embeds caller text and seeds a PPR (`src/core/warmth.ts:196-256`). Pull only.
- `memory_sql` (`serve.ts:718-762`): read-only SQL, default 200 rows, cap 500, 2 s timeout.
- `ori_health` (`serve.ts:680`, `src/cli/health.ts:176-189`) returns full lists (all orphans, all dangling links, all schema violations, all fading notes). Its size grows with the vault; see Section 6.

**Token accounting.** None. Budgets are lines (`ori_wake`), rows (`memory_sql`), result counts (`ori_query_ranked` default 10, `ori_explore` default 15 max 30). Measured totals per call are in `bench/results/tokens-2026-03-03T00-30-14-489Z.json` (Section 6).

**Step 6. Writes during the session.**
- `ori_add(title, content, description, project, type="insight")` (`serve.ts:631-665`) → `runAdd` (`src/repos/Ori-Mnemos/src/cli/add.ts:70-229`):
  1. Title check: multi-word, ≥10 characters, not a UUID (`add.ts:35-45`).
  2. Frontmatter written: `description`, `type` (default `insight`, `add.ts:85, 109`), `project`, `status: inbox`, `created`, `last_accessed`, `access_count: 0` (`add.ts:103-111`).
  3. Body: template with `{Content}` replaced (`add.ts:113-120`; `composeBody` at `:57-68`).
  4. Written to `inbox/<slug>.md`; filename collisions get `-2`, `-3` suffixes (`add.ts:123-137`). **No semantic duplicate check exists** (grep for duplicate/dedup finds only the filename check in promote).
  5. Embed on write into SQLite, best-effort (`add.ts:148-182`).
  6. Validation (`add.ts:184`).
  7. Auto-promote if `promote.auto` (default true, `scaffold/ori.config.yaml:34`, `src/core/config.ts:158-163`) and the body has no `{Content` placeholder (`add.ts:191-222`).
- **Auto-promote** (`runPromote`, `src/repos/Ori-Mnemos/src/cli/promote.ts:163-380`):
  - Placeholder gate (`:243-250`); optional LLM enrichment (`:252-262`; prompt P1).
  - `computePromotion` (`src/repos/Ori-Mnemos/src/core/promote.ts:281-453`): type classification (`:297-314`), project detection (`:316-337`), auto-wrap of any mention of an existing note title in `[[...]]` (`:341-347`, `src/core/linkdetect.ts:84-130`; hubs with >128 incoming links excluded, `linkdetect.ts:9-14`), suggested links auto-applied at confidence ≥0.8 (`promote.ts:49, 361-363`), areas resolved to a map note or the default `index` (`promote.ts:238-275`), footers rewritten (`:210-228`), `access_count` incremented by 1 (`:415-419`).
  - Rename inbox→notes/, then rewrite (`promote.ts`'s caller `cli/promote.ts:326-339`); `ops/promote.log` appended (`cli/promote.ts:355-364`).
- **`ori_update(file, content)`** (`serve.ts:590-629`): file is one of identity, goals, methodology, daily, reminders. Full overwrite; previous version copied to `<dir>/.history/<file>-<ts>.md` first (`serve.ts:602-615`). Logs an update event for the reward accumulator (`serve.ts:618`).
- **PostToolUse(Write) validate hook** (`adapters/claude-code/hooks/validate.mjs:42-66`; matcher `Write` only, `bridge.ts:66-74`). It runs `ori validate` on vault files; it does not block or rewrite. Edits made with the Edit tool do not trigger it.
- **Direct file edits to notes/** (not via `ori add`) are picked up by the stat-based index sync for keyword and graph, but get no vector until `ori index build` (`README.md:620-623`; `src/repos/Ori-Mnemos/src/core/indexstore.ts:357` `syncIndex` does not call `embedText`).

**Step 7. Session end.**
- **Claude Code Stop hook** (`adapters/claude-code/hooks/capture.mjs:42-63`). Title = `tool_input.summary`, else `session_summary`, else `session_id` (normalised, truncated to 120 chars). It then runs `ori add <title> --type insight` with no body. Two consequences:
  - With no body, the note is a template stub. `hasRealContent` is false (`add.ts:192`), so auto-promote is skipped (`add.ts:218-222`). The stub stays in `inbox/`, and `orient.mjs` reports it as "ready for promotion" (`orient.mjs:49-62`) even though `runPromote` will refuse to promote it (`cli/promote.ts:243-250`).
  - If the title falls back to `session_id` (a UUID), `validateTitle` rejects it (`add.ts:38-39`). `ori add` still prints `{success:false}` and exits 0 (`src/repos/Ori-Mnemos/src/index.ts:213-214`, no exit code set), so the hook fails silently.
  - The repo contains no fixture showing that Claude Code's Stop payload carries a `summary` field. Stop fires after each main-agent response rather than once per session **[client]**, so even a working title would produce one note per turn.
- **MCP server shutdown.** `process.stdin` end or close triggers `flushAndExit` (`serve.ts:414-415`), which calls `flushSession` (`serve.ts:316-400`): NPMI recompute and homeostasis for co-occurrence, one Q-value batch from the session reward accumulator, deletion of the checkpoint row, signal counts to stderr. While running, a checkpoint row is overwritten every 60 s (`serve.ts:300-312`), so a killed server can be recovered on the next start (`serve.ts:228-288`).
- **OpenCode** `session.deleted` and `session.compacted` (`adapters/opencode/plugin/lifecycle.js:305-400`): collects every user and assistant text part of the session, joins them with `---` separators, and runs `ori add "Session capture <date>" --type insight --content-stdin`. This writes the full transcript into `inbox/` and then, because the body is real, auto-promotes it into `notes/`. It is the only path in the repo that touches compaction.
- **Hermes** `on_session_end` (`adapters/hermes/plugin/hooks.py:84-108`) uses the same title rule as the Claude Code hook, with no body.

**Step 8. Overflow and compaction.** Ori has no trigger on context size, no compaction handler and no token estimate. The bridge registers no PreCompact hook (`bridge.ts:65-107`). The only reference to compaction in the repo is the OpenCode `session.compacted` event (`lifecycle.js:6, 305`). After a host compaction, Ori sees nothing directly. The MCP process keeps its instruction string and the vault is untouched. Re-injection requires the agent to call a tool again. Claude Code's SessionStart hook has no matcher in the bridge (`bridge.ts:82-90`), so it would re-run for any SessionStart source if the host fires one after compaction **[client]**.

### Relation to compaction

- **Does it replace summarisation?** No. Ori stores curated notes and never summarises a session. Its LLM calls are optional and narrow: promote enrichment that returns type, description, project and reasoning (`src/repos/Ori-Mnemos/src/providers/anthropic.ts:37-109`; prompt P1), and sub-question generation in recursive explore (`src/repos/Ori-Mnemos/src/core/explore.ts:492-520`; prompt P2). With no LLM configured, `NullProvider` returns `{}` (`src/core/llm.ts:67-74`).
- **Does it feed summarisation?** Only in the OpenCode path, and it feeds verbatim transcript rather than a summary (`lifecycle.js:305-400`). The Claude Code path is effectively empty (Step 7).
- **Does it recover dropped material?** It can, but only what the agent already wrote to the vault, and only when the agent asks. Retrieval (`ori_query_ranked`, `ori_explore`, `memory_sql`) is pull-based. The closest analogue is agentic note-taking outside the window: the note template says "Transform the material, don't just summarize" (`scaffold/templates/note.md:53`). Nothing re-injects dropped material automatically.
- **Net:** Ori is a long-term store that sits beside a compaction system. Its useful interface for compaction work is the pull API and the boot digest. The write side depends entirely on the agent deciding what to keep.

---

## 3. Mechanism inventory

Columns: name · what it does · trigger · kept verbatim / summarised / dropped · where the dropped material goes · prompt-cache effect · citation. "None" in the cache column means the code has no cache-related handling (`grep -rn cache_control|prompt.cach src adapters` returns nothing).

| # | Mechanism | What it does | Trigger | Verbatim / summarised / dropped | Where dropped material goes | Prompt-cache effect | Citation |
|---|---|---|---|---|---|---|---|
| 1 | MCP instructions | Static string: identity (≤1000 chars) + tool-usage line | Server start | Identity truncated; rest dropped | Left in `self/identity.md` | Set once per server process; stable prefix if host caches it **[client]** | `src/repos/Ori-Mnemos/src/cli/serve.ts:94-137, 168, 432-435` |
| 2 | SessionStart health banner | Note count, inbox names, fading top 3, orphans, dangling, repo name | SessionStart hook | Summarised to counts and ≤20 lines | Not stored | Session prefix | `adapters/claude-code/hooks/orient.mjs:21-107`; `adapters/hermes/plugin/hooks.py:30-81` |
| 3 | Session boot digest `ori_wake` | Identity line, goals bullets, due reminders, daily tail, vitals | Agent call | Budget-capped; drop order fixed | Not stored; warm section always empty | Tool result (append-only) | `src/repos/Ori-Mnemos/src/core/wake.ts:95-267`; `src/core/wake-sources.ts:14-47`; `src/cli/wake.ts:10-46` |
| 4 | Claude Code Stop capture | Title-only inbox stub from summary or session_id | Stop hook (per response **[client]**) | Verbatim title only; transcript dropped | `inbox/` stub, never promoted | Outside context | `adapters/claude-code/hooks/capture.mjs:42-63`; `src/repos/Ori-Mnemos/src/cli/add.ts:38-39, 191-222` |
| 5 | Hermes session capture | Same as 4 with `summary`/`session_id` | on_session_end | Title only | Same as 4 | Outside context | `adapters/hermes/plugin/hooks.py:84-108` |
| 6 | OpenCode full-transcript capture | All user/assistant text parts into one note | session.compacted / session.deleted | Verbatim, tool output excluded, no truncation | `inbox/` then auto-promoted to `notes/` | Outside context | `adapters/opencode/plugin/lifecycle.js:305-400` |
| 7 | `ori_add` | Agent-authored note: prose title, description, body | Agent tool call | Verbatim body; only title shape is checked | `inbox/`, then auto-promote | Tool result | `src/repos/Ori-Mnemos/src/cli/serve.ts:631-665`; `src/cli/add.ts:35-229` |
| 8 | Auto-promote and heuristic classifier | Type from 53 regex patterns, or frontmatter type; footers; auto-links | Successful add with real body | Body kept; links and footers appended; type set | Nothing dropped | Outside context | `src/repos/Ori-Mnemos/src/core/classify.ts:36-157`; `src/core/promote.ts:281-453`; `src/cli/promote.ts:163-380` |
| 9 | LLM enrichment (optional) | Type, description, project suggested by LLM | Promote, when `llm.provider` set | Body truncated to 2000 chars in prompt | None | Outside context | `src/repos/Ori-Mnemos/src/providers/anthropic.ts:9-109`; `openai-compat.ts:9-145`; `src/core/llm.ts:142-176` |
| 10 | Auto-wrap links | Wraps any mention of an existing note title in `[[...]]` | Promote | Body text altered (brackets only) | None | Outside context | `src/repos/Ori-Mnemos/src/core/linkdetect.ts:48-130` |
| 11 | `ori_update` | Overwrites identity, goals, methodology, daily or reminders | Agent tool call | Full overwrite; prior version in `.history/` | `self/.history/`, `ops/.history/` (never pruned) | Tool result | `src/repos/Ori-Mnemos/src/cli/serve.ts:590-629` |
| 12 | Embed on write | Vector for new inbox note (title, description, links, not body) | `ori add` | Body not embedded | None | Outside context | `src/repos/Ori-Mnemos/src/cli/add.ts:148-182`; `src/core/engine.ts:430-484` |
| 13 | Ranked retrieval `ori_query_ranked` | Returns titles and scores; four signals + Q rerank | Agent tool call | Note bodies never returned; 10% of slots become random notes | Not stored; results logged | Tool result | `src/repos/Ori-Mnemos/src/cli/search.ts:188-820`; `src/cli/serve.ts:763-850` |
| 14 | Exploration slots | Replaces ~10% of returned slots with uniform random notes (score 0) | Every ranked query, budget 0.10 | Real results dropped from tail | Random note still gets an access count (`search.ts:721`) | Tool result | `src/repos/Ori-Mnemos/src/core/tracking.ts:81-130`; `src/core/config.ts:189` |
| 15 | Recursive explore `ori_explore` | PPR α=0.45 over wiki-links, snippets, optional LLM sub-questions | Agent tool call | Snippet: description ≤200 chars, body 150 chars | None | Tool result | `src/repos/Ori-Mnemos/src/core/explore.ts:152-186, 456-520`; `src/cli/serve.ts:852-933` |
| 16 | Warmth `ori_warmth` | Embedding seeds + PPR; "resonance" field | Agent call with context text | Titles and scores only | None | Tool result | `src/repos/Ori-Mnemos/src/core/warmth.ts:183-256` |
| 17 | Vitality (ACT-R-style sigmoid) | Score from access count and note age, plus link boost and bridge floor | Computed per query | Recency of access does not enter the term | None (score only) | None | `src/repos/Ori-Mnemos/src/core/vitality.ts:33-145`; `src/core/noteindex.ts:72-134` |
| 18 | Spreading activation (boosts) | BFS 2 hops over wiki-links; boost capped at 0.05 per query; Ebbinghaus read-time decay | Each ranked query, top 3 | Stored in SQLite `boosts` | Deleted with note on archive | None | `src/repos/Ori-Mnemos/src/core/activation.ts:45-200`; `src/cli/search.ts:716-745` |
| 19 | Co-occurrence (Hebbian) | Pair counts for top-9 results (serve path only); NPMI and homeostasis at session end; decay floor 0.05 | MCP ranked/explore query; server shutdown | Counts kept, edges never fully decay | Orphan rows persist after note removal (repo audit F7) | None | `src/repos/Ori-Mnemos/src/cli/serve.ts:806-821, 888-900, 316-330`; `src/core/cooccurrence.ts:20, 105-112, 137-160` |
| 20 | Q-value credit and rerank | Session-end credit: forward citation 1.0, update 0.5, re-recall 0.4; EMA α=0.1; λ 0.30→0.35 | Server shutdown / checkpoint | Rewards stored in `note_q` | `q_history` | None | `src/repos/Ori-Mnemos/src/core/reward.ts:54, 126-200, 274-300`; `src/core/qvalue.ts:29-57`; `src/core/rerank.ts:60-98` |
| 21 | Access counters | `access_count` and `last_accessed` in SQL on each query; frontmatter flush exists but is never called | Each query | Counts in SQLite; frontmatter stale | `flushAccessToFrontmatter` has no caller | None | `src/repos/Ori-Mnemos/src/core/indexstore.ts:668-727`; `src/core/noteindex.ts:157-179` |
| 22 | Stage bandit (LinUCB) | Run/skip/abstain for pagerank, warmth, cooccurrence PPR, gravity, hub; essentials always run | Each query | Skipped stages not in result | `stage_log` | None | `src/repos/Ori-Mnemos/src/core/stage-learner.ts:76-140, 237-262`; `src/cli/search.ts:355-520` |
| 23 | Dampening | Gravity (×0.5 if no title-term overlap and score >0.3); hub (P90 degree penalty); resolution (×1.25 for decision/learning) | Each query | Scores altered, not dropped | None | None | `src/repos/Ori-Mnemos/src/core/dampening.ts:54-161` |
| 24 | Prune | Vitality zones; candidates set to `status: archived`; embeddings and boosts deleted; dry-run unless `--apply` | `ori prune`, `ori_prune apply=true` | Frontmatter status change | File kept; vectors deleted | None | `src/repos/Ori-Mnemos/src/cli/prune.ts:69-225`; `src/core/engine.ts:90-98`; `src/cli/serve.ts:977-995` |
| 25 | Archive | Time-based: >60 days since `last_accessed` and <2 incoming links, or terminal status >30 days; **applies unless `--dry-run`** | `ori archive` | Status change; vectors deleted | File kept | None | `src/repos/Ori-Mnemos/src/cli/archive.ts:36-117`; `src/index.ts:256-265` |
| 26 | Forget: release, purge, supersede | Query-addressed; dry-run default; blast-radius cap 10 | Library call only (`src/lib.ts:42`); not exposed to CLI or MCP | Release: status; purge: unlink; supersede: status + new note | Purge deletes file | None | `src/repos/Ori-Mnemos/src/core/forget.ts:1-363` |
| 27 | Nap consolidation queue | Generates inbox, merge, fade, dangling, summary-refresh items | Not wired (tests only) | n/a | n/a | n/a | `src/repos/Ori-Mnemos/src/core/nap.ts:38-103`; `tests/core/nap.test.ts` |
| 28 | In-band notices | Update notice, what's-new, learning-reset question appended to tool JSON; learning reset asked at most 3 times | Once per session per gate | Text added to payload | None | Tool result | `src/repos/Ori-Mnemos/src/cli/serve.ts:480-512`; `src/core/learning-reset.ts:151-170` |
| 29 | Access and audit logs | `ops/access.jsonl` appended per query; `ops/promote.log` per promote; warmth audit only if `ORI_WARMTH_AUDIT` set | Every query / promote | Full event kept | Never rotated (grep) | None | `src/repos/Ori-Mnemos/src/core/tracking.ts:47-55`; `src/cli/promote.ts:153-161`; `src/core/warmth-audit.ts:28-45` |
| 30 | `memory_sql` | Read-only SQL over views (`v_note`, `v_link`, `v_retrieval`, ...) | Agent call | Rows capped at 200 default / 500 | None | Tool result | `src/repos/Ori-Mnemos/src/cli/serve.ts:718-762`; `src/core/sqlquery.ts` |

Notes on the table:
- Rows 19, 20 and 22 are the learning layers. Their live writes are only in the MCP server (rows 19, 20) and per query (row 22). The CLI path records exposure and stage logs but does not credit Q (`src/cli/search.ts:752-790`).
- Row 17: the README describes a three-space decay where `self/` decays at 0.1× and `ops/` at 3.0× (`README.md:391`). The code reads only `metabolic_rates.notes` (`noteindex.ts:123`). `self/` and `ops/` are never passed to vitality, because vitality is computed over `notes/` titles only (`src/core/vault.ts:130-140`). The three-space decay is config and a comment, not behaviour.
- Row 17: the revival term never fires. `computeAllVitality` does not pass `daysSinceNewConnection` (`noteindex.ts:117-128`), so `computeRevivalBoost` always gets `undefined` (`src/core/vitality.ts:60-64`).

---

## 4. Prompts (verbatim)

Quoted in full from the source. Interpolated values appear as `${...}`.

**P1. Promote-enrichment system prompt** (`src/repos/Ori-Mnemos/src/providers/anthropic.ts:9-26`; `src/repos/Ori-Mnemos/src/providers/openai-compat.ts:9-26` is byte-identical):

```
You are a knowledge management assistant for Ori Mnemos, a markdown-native memory system.
Your job is to enhance a note that is being promoted from inbox to permanent storage.

Given a note's title, body, and frontmatter, plus context about the vault's existing notes:
1. Suggest a better description (one sentence, max 200 chars, no trailing period)
2. Classify the type: idea, decision, learning, insight, blocker, or opportunity
3. Suggest project tags if applicable
4. Explain your reasoning briefly

Respond with valid JSON matching this schema:
{
  "type": "string (one of: idea, decision, learning, insight, blocker, or opportunity)",
  "description": "string (one sentence, max 200 chars)",
  "project": ["string array of project tags"],
  "reasoning": "string (brief explanation)"
}

Only include fields where you have a confident suggestion. Omit fields you're unsure about.
```

User message template (`anthropic.ts:45-58`): `## Note to enhance` / `Title: ${title}` / `Body: ${body.slice(0,2000)}` / `Current frontmatter: ${JSON}` / `## Vault context` / `Existing notes: ${first 50 titles}` / `Recent notes: ${first 10 with type}` / `Known projects: ${tags}`.

**P2. Sub-question generator** (`src/repos/Ori-Mnemos/src/core/explore.ts:456-466`, used at `:501-505`; `max_tokens` 256, temperature 0):

```
You are analyzing retrieved notes from a knowledge graph to identify unanswered aspects of a question.

Given the original question and the notes found so far, generate 1-3 specific sub-questions that would help answer the original question but are NOT answered by the current notes.

Rules:
- Each sub-question should target a specific gap in the current knowledge
- If the current notes fully answer the question, return an empty array
- Sub-questions should be concrete and searchable, not vague
- Do not repeat previously asked sub-questions
- Maximum 3 sub-questions

Respond with JSON only: {"sub_questions": ["question1", "question2"]}
If fully answered: {"sub_questions": []}
```

User message (`explore.ts:501-505`): `Original question: ${originalQuery}\n\nNotes found so far:\n${snippetContext}${prevStr}`.

**P3. MCP instructions, returning user** (`src/repos/Ori-Mnemos/src/cli/serve.ts:131-137`; prefix from `:96-100` when a global vault was auto-created):

```
You have persistent memory managed by Ori Mnemos. Call ori_orient at session start to load your daily status and active goals. Never start cold — always orient first.

Identity:
${first 1000 chars of identity.md with frontmatter stripped}
```

Note: `ori_orient` does not exist in the server (`serve.ts:514-998` registers 16 tools; none is `ori_orient`; `tests/mcp/server.test.ts:58-66` documents its removal).

**P4. MCP instructions, first run** (`serve.ts:103-124`), reproduced in full:

```
You have persistent memory managed by Ori Mnemos — the Git of AI memory. Memory is sovereignty.

This is a NEW vault. Run the onboarding flow:

1. AGENT NAME: Ask what they want to name their agent. Default is 'Ori'. This becomes your identity — you ARE this agent.

2. PURPOSE: Ask what this agent is for. Offer these options:
   - General-purpose AI agent (grows with you across all domains — life, work, projects, learning)
   - Personal knowledge management (second brain for ideas and connections)
   - Research project (focused knowledge capture for a specific domain)
   - Work / professional (notes tied to projects, decisions, learnings)
   - Learning journal (tracking what you learn across courses and experiments)
   - Custom (let them describe it)

3. BRAIN DUMP: Say something like 'Take a moment to tell me everything about you — what you're working on, what you care about, your projects, your goals. The more you share, the more useful I become from day one.'

4. COMMUNICATION STYLE: Ask how they want their agent to communicate — direct and opinionated? Formal? Casual? Supportive? Let them describe it.

After collecting answers, use ori_update to write:
- file=identity (name, personality, communication style, values)
- file=goals (projects and threads from their brain dump)
- file=methodology (session rhythm based on their purpose)

Make the onboarding feel warm and alive — this is their agent waking up for the first time.
```

**P5. `ori_wake` onboarding steps** (`serve.ts:533-541`, returned as JSON when `firstRun` is true): `"Ask the user to NAME their agent (default: Ori)"`; `"Ask the PURPOSE — offer: general-purpose AI agent, personal knowledge, research, work/professional, learning journal, or custom"`; `"BRAIN DUMP — ask them to share everything about themselves, projects, goals. More context = better agent from day one"`; `"COMMUNICATION STYLE — how should the agent talk? Direct? Formal? Casual? Opinionated?"`; save_with `"Use ori_update to write identity, goals, and methodology based on their answers"`.

**P6. OpenCode first-session prompt** (`adapters/opencode/plugin/lifecycle.js:146-161`; injected via `client.session.prompt` with `noReply: true`, `lifecycle.js:230-250`):

```
This is your FIRST SESSION. Your identity.md is blank.

Run the onboarding flow now:
1. Ask: "What should I call myself?" (default: Ori)
2. Ask: "What's my purpose?" — offer: general-purpose AI agent, personal knowledge base, research assistant, work/professional, learning journal, or custom
3. Say: "Tell me everything about you — what you're working on, what you care about, your projects, your goals. The more you share, the more useful I become."
4. Ask: "How should I communicate with you?" — direct, formal, casual, opinionated, supportive?

After collecting answers, use the ori_update tool to write:
- file=identity (name, personality, communication style, values)
- file=goals (projects and threads from their brain dump)
- file=methodology (session rhythm based on their purpose)

Make this feel warm and alive — this is their agent waking up for the first time.
```

**P7. CLAUDE.md bridge snippet, auto activation** (`src/repos/Ori-Mnemos/src/cli/bridge.ts:30-63`; appended once, guarded by `<!-- ori-bridge:claude-code -->`, `bridge.ts:322-334`):

```
# Ori Mnemos - Claude Code Bridge

## Session Rhythm
Every session: Orient -> Work -> Persist

### Orient (always first)
- Ori injects identity via MCP instructions automatically
- Call `ori_orient` for session briefing (daily + goals + reminders + vault status)
- Use `ori_orient brief=false` for full context including identity and methodology
- Read `ori://identity` or `ori://goals` resources for specific context

### Work
- Use `ori_query_ranked` to find related notes before creating new ones
- Use `ori add` to capture insights to inbox/
- NEVER write to notes/ directly — use `ori add` then `ori_promote`

### Persist
- Use `ori_update` file=daily to mark completed items
- Use `ori_update` file=goals to update active threads
- Run `ori validate` on notes you create
- Session capture runs automatically at stop
- Keep notes atomic and link to maps
```

Two tool names in P7 (`ori_orient` twice) do not exist. The `ori://` resources do exist (`serve.ts:439-476`).

**P8. Tool descriptions that the host puts in context** (verbatim from `serve.ts`):
- `ori_wake` (`:516-517`): "Session boot: constant-size briefing, budget-capped. Call this first in a session. On a vault with no identity written yet it also returns an onboarding script."
- `ori_add` (`:633-634`): "Create a note in inbox. Always pass description and project: you know them now, and a note without them fails the vault schema."
- `ori_promote` (`:688-691`): "Promote an inbox note to notes/ with classification, linking, and area assignment. YOU are the intelligence layer — read the note, decide its type, write a description, identify links to existing notes, and pass your decisions as overrides. Heuristics run as fallback for anything you don't specify."
- `ori_query_ranked` (`:765-767`): "Full ranked retrieval with Q-value reranking, co-occurrence PPR, and stage meta-learning. 4 base signals (composite + keyword + graph + warmth) fused via RRF, then Phase B Q-value reranking. Excludes archived notes by default. Triggers spreading activation."
- `ori_explore` (`:854-857`): "Deep memory exploration via PPR graph traversal. Propagates through wiki-links at exploration-tuned parameters (α=0.45), returns ranked notes with content snippets. Use for multi-hop questions, connection discovery, and deep recall. Heavier than ori_query_ranked but finds notes flat retrieval misses."
- `ori_update` (`:592-594`): "Update agent files: identity, goals, methodology (self/), or daily, reminders (ops/). Auto-backs up previous version before writing."

**P9. Note template writing instruction** (`scaffold/templates/note.md:51-53`):

```
# {prose-as-title: a complete thought that works as a statement}

{Content - your reasoning, evidence, context. Transform the material, don't just summarize.}
```

**P10. In-band learning-reset question** (`src/repos/Ori-Mnemos/src/core/learning-reset.ts:151-170`; attached to a tool result, at most 3 times). Template with `${}` slots:

```
Learning reset question, reminder ${n} of 3. Why: Ori found ${legacyUpdates} learned ranking updates on ${legacyNotes} notes computed under a scoring rule with a known defect (issue #37). Every note started at a score above almost any reward it could earn, so each time a note was used its score went down: notes the user actually relies on ended up ranked below notes that were never opened. The rule is fixed, and search now ignores these old scores, but they are still stored and still counted in health reports. Ask the user at a natural pause, in your own words: "Ori had a bug where notes you use a lot got ranked lower than notes you've never opened, because each use counted against them. It's fixed, and search already ignores the old scores. Want me to clear them out so the stored data is clean? Your notes aren't touched and the database is backed up first. You can say yes, not now, or no and never ask again[. This is the last time I'll ask. | (I'll ask at most 3 times).] If yes: call ori_learning_reset with decision="accepted". If no or never: call ori_learning_reset with decision="declined"; that is permanent. If not now, or no answer: do NOT call the tool[; this was the final reminder, so it will not be asked again. | ; it will be asked again next session.]
```

This is an instruction written into the agent's context from a tool result. It is product behaviour, not a prompt-injection risk in itself, but it shows the in-band channel is used for operational instructions.

**Not present:** no summarisation prompt, no compaction prompt, no session-handoff prompt, no memory-extraction prompt beyond P1. `grep -rn -i summar src` returns only the names of unrelated functions.

---

## 5. Data structures and persistence

**Vault layout** (`README.md:664-683`; `scaffold/`):
- `notes/` flat directory of `<prose-title>.md`. Title is the filename (`src/core/vault.ts:130-140`).
- `inbox/` capture buffer (`add.ts:123-139`).
- `self/identity.md`, `self/goals.md`, `self/methodology.md`, plus `self/.history/` backups (`serve.ts:602-615`).
- `ops/daily.md`, `ops/reminders.md`, `ops/promote.log`, `ops/access.jsonl` (IPS audit log, appended each query, `src/core/tracking.ts:47-55`), `ops/sessions/`, `ops/observations/` (empty in scaffold).
- `templates/` (`note.md`, `map.md`), `ori.config.yaml`.
- `.ori/` marker and `.ori/embeddings.db` (SQLite). `.ori/explore-sessions/<id>.json` for CLI explore state (`src/cli/explore.ts:583-589`).

**Note schema** (`scaffold/templates/note.md:1-41`, enforced by `src/core/schema.ts`):
- Required: `description` (≤200 chars), `type` (idea | decision | learning | insight | blocker | opportunity), `project` (array), `status` (inbox | active | completed | superseded | archived), `created`.
- Optional: `confidence` (speculative | promising | validated), `alternatives`, `rationale`, `superseded_by`, `next_step`, `source`.
- Written by code, not in the template enum: `access_count`, `last_accessed` (`add.ts:103-111`, `promote.ts:414-419`). `released` is set by `forget.ts:296-310` and is listed in `FORGOTTEN_STATUSES` (`src/core/status.ts:14-18`) but is **not** in the template's status enum (`note.md:26-31`), so `ori validate` will flag released notes.
- Body: H1 prose title, content, then `Relevant Notes:` and `Areas:` footers injected by promote (`promote.ts:210-228`).

**SQLite** (`.ori/embeddings.db`, `src/core/engine.ts:48-86`; `src/core/indexstore.ts:58-163`):
- Per note: `embeddings` (five 384-dim vectors: title, description, body, type, community; plus content hash). The "body" vector is built from title, type, description and outgoing links, not the body (see Section 8).
- Derived (rebuildable from markdown): `note`, `edge`, `dangling_link`, `graph_metric`, `note_term`, `index_meta`, `meta`.
- Accumulated (not rebuildable): `boosts`, `note_access`, `note_q`, `q_history`, `q_history_genuine`, `retrieval_log`, `stage_q`, `stage_log`, `co_occurrence` (retrieval rows), `session_checkpoint`, `memory_events`. The README says `rm -rf .ori/` destroys these (`README.md:625-636`). `ori index export-learned` / `import-learned` (`README.md:639-645`) is the escape hatch, and its round-trip is tested in `bench/learned-roundtrip.mjs` (**[claimed]**; not run).

**Is the original recoverable after compaction?** Ori never holds the raw transcript except through the OpenCode capture (Section 2 Step 7) and the bench harnesses. Lifecycle effects on notes:
- `release` (forget): status set to `released`; file kept (`forget.ts:296-310`).
- `purge` (forget): file unlinked (`forget.ts:312-326`).
- `supersede`: old note status `superseded`, new note written (`forget.ts:339-363`).
- `prune --apply` and `archive`: status `archived`, file kept, embeddings and boosts deleted (`prune.ts:165-180`, `archive.ts:94-101`, `engine.ts:90-98`). Learned Q rows and co-occurrence rows are **not** deleted (repo audit F7; `docs/reaudit-2026-09-15/safety.md:57-62`).
- `ori_update`: prior version copied to `.history/`; the directory is never pruned.

**Logs and backups with no retention:** `ops/access.jsonl`, `ops/promote.log`, `self/.history/`, `ops/.history/`, `retrieval_log`, `q_history` (no rotation or cap found by grep).

---

## 6. Claims and evidence

Rating: **strong** = reproducible from a committed artifact with the official or an external scorer; **moderate** = committed artifact and a plausible harness, but a caveat limits what it shows; **weak** = number present but harness or framing does not support the claim; **none** = no artifact in the repo.

| Claim (where made) | Number | Evidence in repo | Rating and reason |
|---|---|---|---|
| LongMemEval-S retrieval, session granularity, recall_any@5 (`README.md:248-256`) | 0.966 | `bench/results/longmemeval-rankings-2026-09-19T22-56-38-787Z.jsonl`: I recomputed the mean over the 470 scored questions and got recall_any@5 **0.9660**, recall_all@5 **0.8298**, ndcg_any@5 **0.8838**, matching README. Scoring is the official `evaluate_retrieval` run via `bench/longmemeval-score.py` | **Moderate.** The number reproduces. But the rankings come from a bench-specific pipeline (`bench/longmemeval-eval.ts:140-175`): BM25 plus composite, RRF with composite 2.0, keyword 1.0, graph 1.5, `graph: []` and `warmth: []` (`:172`), vitality fixed at 0.7 (`:158`), exploration 0.0. It is not the product path (no dampening, Q-rerank, warmth or graph). The dense side sees only title, a hex id and "Conversation session <id> on <date>" (`longmemeval-eval.ts:84-100`; `engine.ts:245-290`), so the 0.966 is probably mostly BM25 over raw session text. This is my inference; I did not run an ablation. |
| LoCoMo overall recall@5 and answer-F1 (`README.md:204-212`) | recall 0.827; answer F1 0.819; MRR 0.729; n=1,536 | `bench/results/locomo-eval-2026-09-19T22-37-31-698Z.json` (aggregate and byCategory match README) | **Weak.** Each session becomes one note whose description is the dataset's own `session_summary` and whose body adds dataset-provided observations (`bench/locomo-eval.ts:150-195`), so the input is pre-summarised, not Ori's write path. Recall is session-level (did a note containing the evidence turn land in top 5). "Answer F1" is an extractive token-recall proxy, not a generated answer (README says so, `README.md:199-202`). The README correctly warns against leaderboard comparison. |
| HotpotQA Recall@5 Ori 0.87 vs Mem0 0.29, n=50 (`README.md:164-170`) | 0.87 vs 0.29 | `bench/results/hotpotqa-2026-07-22T01-45-48-672Z.json` (flat R 0.87, explore R 0.90); `bench/results/mem0-hotpotqa-2026-03-20T19-51-38.json` (Mem0 R 0.29, version 1.0.6) | **Weak.** n=50, one run. Ori notes are titled by the gold paragraph titles and wiki-linked by the harness itself from mentions in the same question's context (`bench/hotpotqa-eval.ts:66-110`), which builds the structure bridge questions need. Mem0 was called with `m.add(...)` and no `infer=False` (`bench/mem0-hotpotqa.py:116-124`); Mem0's default is LLM fact extraction (**[claimed, from Mem0's public API, not checked]**), so the comparison includes its extraction step. The JSON's `wins` field says 50 ties while R differs (0.87 vs 0.90), which I could not reconcile. |
| FactConsolidation (MemoryAgentBench), retrieval-only (`docs/falsification/findings-factconsolidation.md:1-212`) | stale@1 50% vs 33% chance; multi-hop hit@10 11–26%; single-hop hit@10 99–100% | `bench/results/factconsolidation-retrieval.json`; `bench/results/factconsolidation-detection.json` | **Moderate** as an honest negative result. Retrieval-only, 100 questions per row, no reader. The repo's own write-up says the benchmark is adversarial to embeddings by construction. Relevant to compaction: superseded facts keep surfacing. |
| ForgetEval 978/1000 (97.8%), adversarial 65.7 (`README.md:56-116`) | 0.978 | No raw output in repo. `bench/forgeteval_ori_adapter.py` and `bench/forgeteval-bridge.mjs` are adapters only; the harness is in an external repo. `docs/falsification/forgeteval-validity.md` documents a 35% vacuous floor (a null adapter scores 350/1000) and a discriminating-subset score of 628/650 (96.6%) with purge at 64% | **None** in repo. The 35%-floor caveat is in the repo. README also says the same suite gave 0 earlier that day (`README.md:97-104`). |
| "Ori forgets offline, with no API key" (`README.md:127-129`) | n/a | `src/core/forget.ts` (release, purge, supersede) is exported only from `src/lib.ts:42`, not from CLI or MCP | **Strong** as a scope statement, **weak** as a product claim, because the operations are not reachable by a coding agent through MCP or CLI. |
| Token economics: 850 tokens per query at any vault size (`README.md:467-478`) | 850 | `bench/results/tokens-2026-03-03T00-30-14-489Z.json` (measured totals). ori_query_ranked: 626 / 952 / 703 tokens at 5 / 50 / 200 notes. ori_health: 40 / 1,197 / 7,098. Raw "read the whole vault": 1,047 / 10,200 / 40,445 | **Weak.** The 850 figure is a constant, not a measurement. The measured query cost ranges 626 to 952, and `ori_health` grows to 7,098 at 200 notes, which contradicts "flat". The baseline (about 202 tokens per note) is from the raw measurement. The script that produced the file is not in the repo. Tool-schema cost is not counted; the CHANGELOG says tool descriptions alone are about 1,950 tokens per call (`CHANGELOG.md:29-33`). |
| Ablation on 18 notes / 12 queries (`bench/results/ablation-2026-03-02T21-14-07-349Z.json`) | Full 3-signal F1 0.600, MRR 0.958; Vector-only F1 0.684, MRR 0.958 | committed file | **Weak** (tiny). Notably, the full fusion has lower F1 than vector-only on this set, with equal MRR. The README's "validated by ablation" dampening claims (`README.md:397`) are not backed by this file. |
| RRF sweep on the author's 1,423-note personal vault (`bench/README.md`; `bench/results/rrf-sweep-2026-09-06.json`) | Identifier hit@1 23/24 with score-weighted RRF; 16/24 with per-signal max-norm | committed file; gold set built by grep from the same vault | **Weak.** n=24 and n=8, tuned on the same set, no held-out split. The per-signal normalisation result is a real design dependency: raw BM25 scale (2–12) against cosine (0.3–0.6) is what the repo relies on (`bench/README.md`, "Don't normalize without retuning"). |
| Lambda for Q rerank "measured, not chosen" (`src/core/rerank.ts:40-50`) | Paired bootstrap over 1,653 logged instances; term-coverage recall@5 is the metric | no result file in `bench/results/` for `lambda-sweep.mjs` | **None** stored. The metric is the author's own term-coverage proxy, not relevance judgments. |
| Stage bandit and Q-value learning improve retrieval (README "Retrieval Intelligence", `README.md:407-447`) | none | no eval outputs in repo (`bench/bandit-remeasure.mjs` has no result file). The repo's own comments describe several earlier defects that inverted Q values (`src/core/reward.ts:1-30`; `src/core/rerank.ts:40-50`) | **None** for the quality claim. The defect history is documented, and the fixes are reasonable but unmeasured in the repo. |
| "Three memory spaces" decay 0.1× / 1.0× / 3.0× (`README.md:391`) | n/a | `metabolic_rates` read only for notes (`noteindex.ts:123`) | **None.** Not behaviour (Section 3, row 17). |
| "ACT-R base-level decay" and "Ebbinghaus" (README; `docs/TODO-2026-09-19.md:52-56`) | n/a | Code exists (`vitality.ts:33-46`; `activation.ts:116-119`). The repo's own roadmap calls them "ranking-time priors" that no benchmark measures | **None** as evidence of benefit. The roadmap says so itself. |
| "Zero API keys, no cloud dependency" (`README.md:7, 403`) | n/a | Core retrieval uses local model via transformers.js; LLM providers only when configured (`src/core/llm.ts:142-176`) | **Strong** for core paths (model downloads on first use; see `src/core/engine.ts:219-237`). |
| "874 tests" / "860+ tests" (`README.md:463, 765`) | n/a | Not run | Not checked. |

---

## 7. Ideas worth stealing

1. **Hard, deterministic boot budget with section caps and a fixed drop order** (`src/repos/Ori-Mnemos/src/core/wake.ts:95-267`). Each section has a max; drop order is fixed; no LLM in the path ("wake must be fast, deterministic, and never spend tokens to save tokens", `docs/wake-nap-design.md:33`). For a coding agent this is a cheap, predictable boot digest that does not grow with history.
2. **Age-tiered truncation without an LLM** (`wake.ts:21-93`): recent entries raw (`count <= alpha * age` and age < 2), mid-range one line per entry, old entries grouped into one line per run. This is a usable rule for rolling compaction of older turns.
3. **Credit by later use** (`src/repos/Ori-Mnemos/src/core/reward.ts:126-200, 274-300`): a retrieved note earns credit when a note created later in the session cites it with `[[link]]`. The same idea could mark which earlier tool outputs were used later, to choose what to keep when pruning.
4. **Checkpoint by overwrite, not append** (`src/repos/Ori-Mnemos/src/cli/serve.ts:300-312`). Rewards are recomputed and written to one row every 60 s, so repeated writes cannot double-count, and a killed session is recovered on next start (`serve.ts:228-288`). A good pattern for any long-running session state.
5. **Dry-run by default and a blast-radius cap for destructive operations** (`src/repos/Ori-Mnemos/src/core/forget.ts:36-60`; `prune.ts --apply`). The repo's own finding is that the matcher would have touched 159 notes for one query on a real vault. Any compaction step that deletes transcript blocks should have the same default and cap.
6. **Anchored matching on rare tokens, then embedding order** (`forget.ts:1-30`). Rarity is measured against the corpus, so no stopword list is needed. It fits selective eviction of stale facts.
7. **Exploration slots against popularity bias** (`src/repos/Ori-Mnemos/src/core/tracking.ts:81-130`). A fixed share of results is random. For compaction, the equivalent is keeping a random sample of dropped material so the agent can notice when a dropped item becomes relevant again.
8. **Write-time indexing** (`src/repos/Ori-Mnemos/src/cli/add.ts:148-182`). A note is searchable in the same session; the repo states the failure it prevented (an 8-day gap, 34 notes).
9. **Markdown is the source of truth, derived index is disposable, learned state is exported** (`README.md:613-652`). The learned state (Q values, boosts, retrieval history) is treated as the thing that must survive a rebuild. Any compaction index should follow the same split.
10. **Pre-compaction capture of the full transcript** (OpenCode, `adapters/opencode/plugin/lifecycle.js:305-400`). Tying a capture to the host's compaction event is the only compaction-aware hook in the repo. Its weakness is that it stores everything verbatim with no selection (Section 8).

---

## 8. Weaknesses and risks

**Lost information**
- Identity is cut at 1000 characters for the MCP instructions (`serve.ts:130`); the instructions are fixed for the server's life (`serve.ts:168`).
- `ori_wake`'s warm-notes section is always empty (`wake-sources.ts:44`), and the daily section reads `ops/today.md`, not `ops/daily.md` (`wake-sources.ts:21`). Agent-written daily status does not reach boot.
- Retrieval returns titles and numbers, not text (`search.ts:86-100`). Any agent that does not `Read` the file gets no content.
- Exploration replaces about 10% of returned slots with random notes (`tracking.ts:81-130`).
- Auto-wrap rewrites note bodies at promote time (`linkdetect.ts:84-130`; `promote.ts:375`). Mentions become `[[links]]`, and the text changes.
- The OpenCode capture writes a full transcript with no filtering. Secrets, credentials and personal data in the conversation are stored in `notes/`, which the README advertises as git-tracked (`README.md:685`).

**Silent failures**
- `ori add` exits 0 when it rejects a title (`index.ts:213-214`). The Claude Code Stop hook therefore fails without any signal (`capture.mjs:61-63`).
- Duplicate titles: if a note with the same title exists in `notes/`, promote refuses and the note stays in `inbox/`, but `runAdd` drops the skip reason. It falls through to `return {success:true, data:{path: destPath}}` with no warning (`add.ts:203-228`; skip reason at `cli/promote.ts:291-301`).
- Stop hook stubs accumulate in `inbox/` and are reported by `orient.mjs` as ready for promotion, though they can never be promoted (`add.ts:192, 218-222`; `cli/promote.ts:243-250`).

**Instruction drift**
- The MCP instructions (P3) and CLAUDE.md snippet (P7) both tell the agent to call `ori_orient`. The tool was removed; its onboarding moved to `ori_wake` (`serve.ts:524-525`; `tests/mcp/server.test.ts:58-66`). An agent following the instruction gets no tool and must improvise. This is the most direct effect on context in the repo.

**Decay and ranking signals that do not measure what they say**
- Access recency is absent from vitality. `computeAllVitality` uses access count and note creation date only (`noteindex.ts:86-128`), so a note used yesterday and a note unused for a year, with equal counts, score the same. The ACT-R term in `computeVitalityACTR` is a function of count and lifetime (`vitality.ts:33-46`).
- Two decay models coexist. Ranking uses the count-based sigmoid. `ori health` (and so the SessionStart "Fading" line) uses exponential decay from `last_accessed` with per-type half-lives (`src/cli/health.ts:79-100`; `config.vitality.decay` in `scaffold/ori.config.yaml:15-21`).
- `last_accessed` in frontmatter is stale when the index is available. Retrieval writes SQL only (`noteindex.ts:162-164`), and the only frontmatter flush, `flushAccessToFrontmatter`, has no caller (`indexstore.ts:695-727`; repo audit F1, `docs/reaudit-2026-09-15/safety.md:9-13`; CHANGELOG 0.7.0 claims otherwise, `CHANGELOG.md:146`). Consequence: `ori health` can report a heavily used note as fading. `ori archive` uses the same stale field and **applies by default** (`archive.ts:44-52, 86-101`; `index.ts:256-265`), so it can archive notes that retrieval keeps returning. This is my reading of the code path; I did not reproduce it.
- Gravity dampening's threshold is 0.3 (`dampening.ts:54-64`), but its input is the RRF-fused score (`search.ts:537-557`), and `fuseScoreWeightedRRF` multiplies by weight and divides by `k + rank + 1` (`fusion.ts:134`). With default weights and k=60, the fused scores are on the order of 10⁻³ to 10⁻², so the 0.3 check should essentially never pass and gravity dampening is probably a no-op in production. This is arithmetic from the code, not measured.
- The PPR "graph" signal is query-independent unless the query contains a note title. `personalizedPageRank` falls back to uniform personalisation when no seed is a graph node (`importance.ts:284-290`), and entities come only from title substring matches (`intent.ts:92-110`). For most queries the graph signal is a static importance ranking.
- Dense "body" vector excludes the body. `buildKnowledgeEnrichedText` takes `_body` and never uses it (`engine.ts:245-290`), and `indexNote` embeds that text as `bodyVec` (`engine.ts:457`). Warmth also uses `bodyVec` (`warmth.ts:214`). Only BM25 sees body text (`bm25.ts:71-73`). The dense signal therefore reads titles, descriptions and link lists. The README's "semantic embeddings" claim (`README.md:395`) overstates what the vector sees.
- Recency in composite is "time since indexed", not time since modified or created: `daysSinceIndex` is computed from `indexed_at` (`engine.ts:848-852`). `ori index build --force` makes every note "recent".
- Classification is effectively off on the default path. `runAdd` puts `type: "insight"` into frontmatter (`add.ts:85, 109`). `classifyNoteType` returns that type with "high" confidence before any pattern runs (`classify.ts:122-129`). `computePromotion` passes frontmatter type through (`promote.ts:298-302`), and without an LLM nothing else overrides it. So every note added without an explicit `type` is `insight`, and the 53 patterns (`classify.ts:36-115`) never run. The resolution boost for decision and learning (`dampening.ts:140-161`) therefore only fires for notes where the agent passed a type explicitly. The unit tests call `classifyNoteType` with no frontmatter type (`tests/core/classify.test.ts`), so they do not cover this path.
- The "update after retrieval" Q signal (+0.5, README `:418`) is effectively dead. The only `logUpdate` caller is `ori_update` (`serve.ts:618`), which accepts only self/ and ops/ file names (`serve.ts:590-596`). Edits to `notes/` are never logged, so an update can only match a note whose slug equals a file name such as "goals".

**Feedback loops and popularity**
- Spreading activation adds to vitality after each query (`activation.ts:154-200`; `noteindex.ts:127`), and vitality feeds the composite score (`engine.ts:857-868`). Retrieved notes raise their neighbours, which raises their rank, which raises retrieval. Q-value rerank adds a second loop. The repo acknowledges the exposure bias and uses exploration slots to counter it (`reward.ts:1-30`; `tracking.ts`), but no measurement of the loop is in the repo.
- Random exploration results get access counts (`search.ts:721-724` passes `withExploration`), so random notes gain vitality over time.

**Edge cases and concurrency**
- The repo's own audit reports unguarded SQLite writes on the query path, busy-timeout set on only some connections, and orphan learning rows after note removal (`docs/reaudit-2026-09-15/safety.md:21-40`, F3, F4, F7). I spot-checked the unguarded writes at `src/cli/search.ts:688-742` and they are as described.
- `flushAccessToFrontmatter` has no caller (see above). `nap.ts` is never called outside tests (`src/core/nap.ts`; `tests/core/nap.test.ts`), so the "consolidation" in the README is not running.
- The `released` status is missing from the note template enum (`scaffold/templates/note.md:26-31` vs `src/core/status.ts:14-18`), so released notes fail validation.
- `ori_add` description says "a note without them fails the vault schema" (`serve.ts:634`), but the code only warns (`add.ts:186-188`).

**Cost and storage**
- Logs and backups have no retention (Section 5).
- `ori_health` output grows with the vault (`health.ts:176-189`; measured 7,098 tokens at 200 notes).
- Co-occurrence edges decay to a floor of 0.05 and never disappear (`cooccurrence.ts:20, 105-112`), so they keep contributing to PPR.
- Optional LLM calls on each promote, with the note body (2000 chars) and 50 titles sent (`anthropic.ts:45-58`). Off by default.

**Cache invalidation**
- The MCP instructions are fixed at start, so identity edits do not reach the prompt until restart.
- Retrieval results are appended as tool output and never edited, which is cache-friendly. There is no explicit cache handling in the repo.

**Tool-surface risk**
- `ori_update` can overwrite identity, goals and methodology wholesale (`serve.ts:590-629`). The auto-backup is good, but there is no diff or validation step.
- `memory_sql` is read-only at the SQL level (`serve.ts:718-762`; `src/core/sqlquery.ts`), which I did not test.

---

## 9. Coverage

**Files opened** (line ranges where I read partially; "full" where I read the whole file). Paths relative to ROOT; the repo is `src/repos/Ori-Mnemos/`.

| File | Read | Used for |
|---|---|---|
| `brief.md` | full | task |
| `README.md` | full (782 lines) | claims |
| `package.json` | 1-60 | version, bin, exports |
| `CHANGELOG.md` | 1-40, 130-150, plus grep | version, claims |
| `docs/TODO-2026-09-19.md` | 1-60, grep | repo's own situation summary |
| `docs/wake-nap-design.md` | 1-45 | wake design intent |
| `docs/reaudit-2026-09-15/safety.md` | 1-60 | repo's own audit (F1-F7) |
| `docs/falsification/forgeteval-validity.md` | 1-60 | ForgetEval caveats |
| `docs/falsification/findings-factconsolidation.md` | 1-212 | FactConsolidation |
| `bench/README.md` | 1-120 | benchmark notes |
| `bench/results/*.json` | parsed with node: tokens, ablation, cross-domain, rrf-sweep, hotpotqa (2026-07-22), mem0-hotpotqa, locomo (2026-09-19), longmemeval (rankings jsonl, recomputed mean) | claimed numbers |
| `bench/longmemeval-eval.ts` | 1-100, 140-230 | LME pipeline and config |
| `bench/longmemeval-score.py` | 1-60 | official scorer use |
| `bench/locomo-eval.ts` | 1-20, 120-260 | LoCoMo note construction |
| `bench/hotpotqa-eval.ts` | 50-110, 180-320 | HotpotQA note construction and retrieval |
| `bench/mem0-hotpotqa.py` | 1-40, 84-135 | Mem0 config |
| `bench/forgeteval_ori_adapter.py`, `bench/forgeteval-bridge.mjs` | grep only | ForgetEval adapter presence |
| `scaffold/ori.config.yaml` | full | defaults |
| `scaffold/templates/note.md` | full | schema, placeholder text |
| `scaffold/self/*.md`, `scaffold/ops/*.md`, `scaffold/notes/index.md` | full | seeds |
| `src/cli/serve.ts` | 1-440, 440-1027 (most of it) | MCP surface, instructions, write tools, session lifecycle |
| `src/cli/search.ts` | 86-103, 188-820, 819-1009 | ranked and warmth pipeline |
| `src/cli/add.ts` | full (229) | write path |
| `src/cli/promote.ts` | 1-380 | promotion |
| `src/cli/wake.ts` | full | boot runner |
| `src/cli/archive.ts` | full | archive |
| `src/cli/prune.ts` | full | prune |
| `src/cli/health.ts` | 57-190 | fading, health output |
| `src/cli/bridge.ts` | 1-140, 313-340, grep | hooks, snippet, CLAUDE.md append |
| `src/cli/explore.ts` | grep, 583-589 | explore state |
| `src/index.ts` | 80-90, 195-270, 481-492, grep | CLI surface, exit codes |
| `src/lib.ts` | full | library surface |
| `src/core/promote.ts` | full (458) | computePromotion |
| `src/core/classify.ts` | full | classifier |
| `src/core/linkdetect.ts` | 1-60, grep | auto-link |
| `src/core/add` / `src/core/config.ts` | 1-60, 157-330, 360-420 | defaults and merge |
| `src/core/wake.ts` | full | budget ladder |
| `src/core/wake-sources.ts` | full | sources |
| `src/core/vitality.ts` | full | ACT-R and zones |
| `src/core/noteindex.ts` | full | vitality input and access writes |
| `src/core/indexstore.ts` | 180-200, 357, 565-600, 660-727, 799 (grep) | SQL views, access, flush |
| `src/core/engine.ts` | 26-98, 187-300, 430-490, 759-930 | embeddings, enriched text, composite |
| `src/core/bm25.ts` | 1-170, 169-200, 276-297 | keyword |
| `src/core/fusion.ts` | 1-240 | RRF |
| `src/core/dampening.ts` | full | gravity, hub, resolution |
| `src/core/intent.ts` | full | intent and entities |
| `src/core/importance.ts` | 260-322 | PPR |
| `src/core/ppr.ts` | 1-60 | co-occurrence PPR |
| `src/core/warmth.ts` | 1-60, 183-256 | warmth |
| `src/core/activation.ts` | 1-14, 45-60, 100-200 | spreading activation |
| `src/core/cooccurrence.ts` | 1-30, 100-180 | Hebbian |
| `src/core/qvalue.ts` | 1-60 | constants |
| `src/core/rerank.ts` | 1-130 | lambda, phase B entry |
| `src/core/reward.ts` | full | credit assignment |
| `src/core/tracking.ts` | 1-175 | access log, exploration |
| `src/core/stage-learner.ts` | 60-140, 237-262 | stage config, decision |
| `src/core/explore.ts` | 150-190, 440-520 | snippets, sub-question prompt |
| `src/core/forget.ts` | 1-60, 240-363 | forget |
| `src/core/status.ts` | full | forgotten statuses |
| `src/core/nap.ts` | 1-103 | consolidation queue |
| `src/core/learning-reset.ts` | 151-176 | in-band notice |
| `src/core/llm.ts` | full | provider factory |
| `src/core/schema.ts` | 1-103 (grep) | enum validation |
| `src/core/warmth-audit.ts` | 1-45 | audit env flag |
| `src/core/sqlquery.ts` | grep | memory_sql |
| `src/providers/anthropic.ts` | full | P1, enrichment |
| `src/providers/openai-compat.ts` | 1-30, grep | P1 identity |
| `src/core/vault.ts` | 125-140 | note titles |
| `adapters/claude-code/hooks/orient.mjs` | full | SessionStart |
| `adapters/claude-code/hooks/capture.mjs` | full | Stop capture |
| `adapters/claude-code/hooks/validate.mjs` | full | PostToolUse validate |
| `adapters/hermes/plugin/hooks.py` | full | Hermes hooks |
| `adapters/hermes/plugin/__init__.py` | full | registration |
| `adapters/opencode/plugin/lifecycle.js` | full (442) | OpenCode hooks, compaction capture |
| `tests/mcp/server.test.ts` | 55-70, 160-172 | tool-list expectation |
| `tests/core/classify.test.ts` | 1-70 (grep) | classifier coverage |
| `tests/core/wake.test.ts`, `tests/core/wake-sources.test.ts` | grep | wake defaults |

**Searches run** (ripgrep or grep over `src`, `adapters`, `bench`, `docs`, `tests`):
`compact`, `precompact`, `UserPromptSubmit`, `PreToolUse`, `summar`, `token`, `cache_control`, `prompt.cach`, `ori_orient`, `ori_recall`, `flushAccess`, `runArchive`, `runPrune`, `removeNoteFromDB`, `metabolic`, `daysSinceNewConnection`, `computeRevivalBoost`, `warmNotes`, `today.md`, `daily.md`, `content-stdin`, `classifyNoteType`, `embedText`, `indexNote(`, `logUpdate`, `logAdd`, `logRetrieval(`, `recordCoRetrieval`, `isForgotten`, `FORGOTTEN_STATUSES`, `forget`, `purge`, `supersede`, `nap`, `generateNapQueue`, `duplicate`, `dedup`, `already exists`, `rotat`, `truncat`, `retention`, `last_accessed`, `includeContent`, `dueKeywords`, `hooks/`, `matcher`, `SYSTEM_PROMPT`, `SUB_QUESTION_PROMPT`, `ONBOARDING_PROMPT`, `warmth`, `flushSession`, `session_checkpoint`.

**Not opened (relevant):** most of `tests/` (only spot-checked), `docs/falsification/findings-safety.md`, `findings-contract.md`, `findings-views.md`, `docs/navigated-recursion-v0.5.1-design.md`, `docs/recursive-explore.md`, `docs/specs/memory-sql-spec.md`, `docs/research/*.md` (cogsci, benchmarks, positioning), `docs/warmth-audit-local.md`, `RETRIEVAL_INTELLIGENCE_SPEC.md`, `PLAN_NMF_LOCAL_DECOMPOSITION.md`, `src/core/graph.ts`, `src/core/importance.ts` (beyond PPR), `src/core/temporal.ts`, `src/core/state.ts`, `src/core/learned.ts`, `src/core/explore-session.ts`, `src/core/explore-audit.ts`, `src/core/update-check.ts`, `src/core/whats-new.ts`, `src/core/crossencoder.ts`, `src/core/rerank.ts` beyond phase B, `src/core/stage-tracker.ts`, `src/core/decide.ts`, `src/core/intent` remaining, `src/cli/graphcmd.ts`, `src/cli/indexcmd.ts` (rebuild path), `src/cli/boot.ts`, `src/cli/bridge.ts` beyond the parts above, `scripts/*`, `bench/*.mjs` except where noted (`lambda-sweep.mjs`, `eval-rrf.mjs`, `factconsolidation*.mjs`, `forget-at-scale.mjs`, `temporal-forgetting.mjs`, `recall-latency.mjs`, `bandit-remeasure.mjs`), `.github/workflows/ci.yml`, `.claude/settings.json`, `adapters/hermes/SKILL.md`, `scaffold/templates/map.md`.

No instructions aimed at the reader were found inside `src/`, `docs/` or `bench/`. Strong marketing language appears in README and docs; I treated it as claims.

---

## 10. Follow-ups

1. **Verify the Claude Code payloads** that the Stop and SessionStart hooks receive (fields, whether Stop fires per response, whether SessionStart fires with a `compact` source). This decides whether Step 7 is "silently empty" or "one note per turn". Check against the Claude Code hooks documentation, not this repo.
2. **Verify OpenCode's `session.compacted` semantics**: does `session.messages` still return pre-compaction messages at that point? If not, the capture may be partial.
3. **Ablate the LongMemEval harness**: BM25-only versus composite+BM25 on the same `rank()` function (`bench/longmemeval-eval.ts:140-175`), to measure the dense contribution. This needs a run and is outside this exploration, per the brief.
4. **Instrument gravity dampening** on one real query and log the fused scores, to confirm whether the 0.3 threshold can ever be reached (`dampening.ts:64`, `fusion.ts:134`).
5. **Check whether `ori archive` has archived notes that retrieval keeps returning** on a real vault, by comparing `ops/access.jsonl` with frontmatter `last_accessed`.
6. **Check the `wins: ties 50` field** in `bench/results/hotpotqa-2026-07-22T01-45-48-672Z.json` against per-question output, and confirm which harness wrote it.
7. **Read `src/core/explore-session.ts`, `src/core/explore-audit.ts` and `docs/navigated-recursion-v0.5.1-design.md`** if the navigated-recursion pattern (host steers traversal, Ori computes options) is of interest for compaction recovery. This is the closest thing in the repo to "agent chooses what to re-read", and I did not read it in detail.
8. **Read `src/core/indexstore.ts` 200-660 and `src/core/graph.ts`** to confirm how forgotten or archived notes are excluded from the link graph and from BM25, which I inferred from `indexstore.ts:510, 624`.
9. **Check `src/core/stage-learner.ts` and `src/core/stage-tracker.ts`** for whether stage decisions can drop BM25 or dense retrieval on some queries. My reading says essential stages always run (`stage-learner.ts:76-140`, `:240-242`).
10. **Outbound:** Mem0 default `add()` behaviour (infer flag) and LongMemEval official metric source (`evaluate_retrieval`) were referenced but not inspected. The MemoryAgentBench FactConsolidation dataset (`ai-hyz/MemoryAgentBench`) is cited by the repo's findings doc (`docs/falsification/findings-factconsolidation.md:6`).
