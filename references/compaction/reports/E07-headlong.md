# E07: Headlong (laude-institute/headlong) context management

Source: `src/repos/headlong/` (shallow clone; `git log` shows a single commit, so commit-level history such as "PR #8" or `29843bc` cited in the eval reports cannot be checked here). All paths below are relative to ROOT (`references/compaction`). Line numbers refer to the files as they sit in the clone. "Verified in code" means I read the implementation; "claimed" means the README, design doc, blog-style prose, or eval report says so.

Read-only: nothing under `src/` was modified. Nothing was executed.

---

## 1. What it is

- **Headlong** is "an open source agent microharness" with "a core of about 11K lines of Bash" and is labeled "alpha research software" (`src/repos/headlong/README.md`, top section and "Important" callout). Its defining feature is persistent agency: a self-directed thought loop that keeps running between human messages (README "Key ideas").
- **Language/size.** Core is Bash: `bin/shellm` 3,686 raw lines, `bin/traj` 2,565, `bin/thinkers` 2,269, `bin/llm` 1,570, `bin/recap` 974, `bin/mem` 846, `bin/context` 589, `thinkers/_lib/common.sh` 873 (`wc -l`, raw lines including comments). Also Python dashboard/bridges (`web/`, `slack/`, `telegram/`), a Rust TUI (`tui/headlong/src/main.rs`), and Python Harbor adapters (`terminal_bench2_eval/`).
- **Maturity.** Alpha. CI (`.github/workflows/ci.yml`, header comment) runs hermetic bash tests (`tests/run-all.sh`), pytest suites, shellcheck, bash-3.2 macOS checks, install smoke tests, gitleaks, and a LOC cap. **There is no benchmark or eval job in CI.** Evals exist only as hand-written reports (section 6).
- **Agent loop, two levels.**
  1. `shellm` (the RLM core, `bin/shellm`): each iteration rebuilds the message list from the trajectory by calling `context` (`bin/shellm:2921-2938`), calls the LLM, runs the first bash block of the reply, and appends the outputs as steps (`bin/shellm:2909` loop; `docs/shellm.md` "How it works").
  2. The "mind" (`thinkers/monolith/step`): a dispatcher wakes a thinker; each wake is one fresh `shellm --traj $TRAJ_ID --context-scope run` run with a large wakeup prompt written to a file (`thinkers/monolith/step:481-487`). The wakeup prompt contains the life summary, recent stream, related memories, goals, and routing hints (`thinkers/monolith/step:328-346`).
- **Stated architecture.** README "Key ideas": "Context is a projection of the trajectory. Nothing is compacted away in place." and "Tiered context compaction ... The tiers act as an index." These are partly true (section 2) but the README's table row for `context` says it "Renders a trajectory into an LLM messages array with tiered compaction" (README "The tools" table). That is **not** what `bin/context` does (section 2, step 2 below).

---

## 2. Context pipeline (one long session)

Two views: the shellm loop inside one run, and the monolith's wake that starts a run.

### 2a. What a wake puts into the prompt (monolith)

Verified in `thinkers/monolith/step` unless noted:

1. **Recent stream.** `_recent_stream "$THINK_CONTEXT_TAIL"` (`step:187-189`). `THINK_CONTEXT_TAIL` is 20 in the monolith's own default (`step:37`) but the dispatcher exports 30 (`bin/thinkers:21`, `:388`). `_recent_stream` (`thinkers/_lib/common.sh:598-625`):
   - reads only the last 5,000 raw lines of the root trajectory (`common.sh:428-436`, `SHELLM_RAW_TAIL_LINES`);
   - keeps 8 narrative types, drops `reasoning` (`common.sh:517-523`);
   - collapses runs of `idle`/`error` into one line with a duration (`common.sh:534-558`);
   - drops an observation whose run later has a `final` (`common.sh:572-583`);
   - caps each content at 1,500 chars (`common.sh:614`);
   - takes the last N after collapsing (`common.sh:620-621`).
2. **Life summary (tiered rollups).** `_life_context` (`thinkers/_lib/common.sh:641-653`) calls `recap "$ROOT" --context --budget "${MONOLITH_CONTEXT_BUDGET:-auto}" --raw-tail "${ROLLUP_RAW_TAIL:-0}" --map-model ... -q`. Gated by `MONOLITH_TIERED_MEMORY` default 1 (`step:287-299`). The raw tail is off by default because the monolith renders its own recent stream (`common.sh:645-648`). Section 3 row 9 gives the build and assembly.
3. **Related memories.** Up to `MONOLITH_RELATED_MEMORIES` (default 3) one-line pointers from `mem prefilter` BM25, no model call (`common.sh:363-388`; `step:301-315`; `design/related_memories.md`).
4. **Goals.** `get_goals` shows every goal-family memory (goal, intention, objective, todo), newest first, capped at `GOALS_MAX` (default 8) lines plus a count of the rest; `until:` expiry (`common.sh:302-332`).
5. **Skills.** `skills prompt` (`bin/skills:471-525`) lists name and description only; "Nothing below is in my context until I ask for it" (`bin/skills:477-478`, the emitted text).
6. **Routing hints** (`step:250-272`), plus outbound "sent in the last 24h" section (`step:322-326`).
7. The assembled `route_prompt` is wrapped in `<context>...</context>` (`step:328-346`). Stable-to-volatile order: runtime/workspace, life summary, recent stream, outbound, related memories, routing, task menu (`step:317-346`, with comments about cached prefix).
8. `prompt_redact` scrubs credentials before the prompt is written to a file (`step:457-461`).

### 2b. What one shellm model call sees (run scope, monolith)

1. `shellm` appends the whole wakeup prompt as a `prompt` step with `run_id` (`bin/shellm:2848`, type `prompt`, `content` = full file, uncapped).
2. Each iteration: `context --traj_dir ... ID --assistant-types "reasoning,final" --user-types "prompt,shell-output,feedback" --exclude-types "shellm-run,run-summary" --full-types prompt --block-limit 8192 --whole-blocks 1`, plus in run scope `--run RUN --head 0 --tail 400 --tail-block 50 --pin PROMPT_STEP` (`bin/shellm:2927-2937`; defaults `SHELLM_CONTEXT_RUN_TAIL=400`, `..._TAIL_BLOCK=50` at `bin/shellm:123-124`).
3. `bin/context` (`bin/context:286-302`, `:361-380`): a window of `tail` rows snapped down to a multiple of `tail-block`, plus pinned rows, plus head. Gaps become `[earlier steps elided]` in run scope and `[N steps elided]` in traj scope (`bin/context:361-367`).
4. Field truncation per row (`bin/context:248-257`): fields over the limit keep the first half and last half with the stub `[... truncated: N bytes total. read with: traj show <sid> --full]`. The limit is 2,048 bytes (`bin/context:20`) for older rows and 8,192 for rows in the newest block (`bin/shellm:131-132`). The `prompt` type is never cut (`bin/context:306-310`, `--full-types`).
5. Stdout/stderr that were blob-spilled are reloaded from `blobs/` before truncation (`bin/context:319-325`), so the cut is applied to the full text.
6. Consecutive same-role messages are merged (`bin/context:383-389`).
7. The system prompt is rebuilt each iteration (`bin/shellm:2772`) and includes an "Output budget" sentence generated from the same variables (`bin/shellm:2226-2240`) and a retrieval hint for stubs (`bin/shellm:2242-2251`).
8. The model call is `call_llm` (`bin/shellm:2955`). The Anthropic payload has **no `cache_control`** (`bin/llm:672-700`; `grep cache_control` over the whole clone returns nothing).

### 2c. Step by step, with triggers

| Step | What happens | Trigger | Citation |
|---|---|---|---|
| Token counting | None before the call. `context` budgets in bytes (`utf8bytelength`). `recap` converts with ~4 bytes/token and 125 tokens/step. Real token counts come only from the provider response after the call (ledger `in_tok`, `cache_tok`). | — | `bin/context:238-257`; `bin/recap:541-543`, `:804-805`; `bin/llm:1010-1048`, `:1554-1556` |
| Message assembly | Window + elision + truncation as in 2b. | Every model call | `bin/shellm:2927-2938`; `bin/context:286-380` |
| Overflow | **No handling.** No detection of "prompt too long"/context-length errors in `bin/llm` or the loop. `--max-bytes` exists in `bin/context` (`:551-589`) but `bin/shellm` does not pass it. | — | `rg` over `bin/` for overflow/context-length terms: no hits; `bin/shellm:2927-2932` |
| Subagent (nested shellm) | Child gets a new trajectory and a `fork` step in the parent; child's context is built from its own trajectory only. Child's final answer comes back to the parent as a `merge` step with the full text. | Each `shellm "..."` call | `bin/shellm:2596-2624`, `:2927-2938`, `:3399-3412`, `:3466-3480`; `bin/context:311-317` |
| Life summary build | Seal up to 20 new blocks, bottom-up, then print the staircase. | Each monolith wake (and each `recap --context`) | `thinkers/monolith/step:293-294`; `bin/recap:59`, `:667-691`, `:918-947` |
| Run end | Final string `FINAL=` is stored; next wake sees it (with a `details` pointer) in place of the run's observations. | End of each run | `thinkers/monolith/prompt.md:65`; `thinkers/_lib/common.sh:572-593` |
| Max iterations / stall | Harness sets 1000. Stall guard after 10 consecutive or 3 repeated failures. Empty-response retries: 8 per iteration. | Iteration counter; failure counters | `bin/shellm:84-85`, `:2970-2973`, `:3435-3437`; harness `terminal_bench2_eval/harbor_assets/run_headlong_eval.sh:17` |
| Compaction proper | **None in `bin/context`.** The only summarization is `recap --context` for the monolith (tiered rollups), built forward from an enable marker. | Monolith wake | `bin/context` has no summarize code (`rg -i summar bin/context`: only option text); `bin/recap:511-947` |
| Trajectory growth | Never pruned or rotated. | — | `rg -i "prune|rotate|archiv|gzip|gc" bin/traj`: no hits. Example in repo docs: 312 MB at ~19k steps (`design/monolith_run_health.md:36-40`) |

Summary of the walk: the trajectory is lossless and append-only, and every model call re-projects it. Recent steps are shown verbatim up to a byte cap. Older steps are shown as truncated fields or elided counts. For the monolith, older history is additionally shown as LLM-written first-person summaries at log-scale density. Nothing is compacted in place.

---

## 3. Mechanism inventory

Columns: name · what it does · trigger · verbatim / summarized / dropped · where dropped material goes · prompt-cache effect · citation.

| # | Mechanism | What it does | Trigger | Kept verbatim / summarized / dropped | Where dropped material goes | Prompt-cache effect | Citation |
|---|---|---|---|---|---|---|---|
| 1 | Traj-scope window (default for plain shellm runs) | Head 1 row + last 50 rows; pins | Every model call | Verbatim: head and last 50 rows. Dropped: the rest, shown as `[N steps elided]` | Still in `trajectory.jsonl`; reachable by `traj show/tail/search` | Window slides every call once rows exceed 50 (`CTX_TAIL_BLOCK` default 1). Prefix changes each call | `bin/context:17-19`, `:361-380`; `bin/shellm:110-115` (default scope) |
| 2 | Run-scope window (monolith) | Only this run's rows; last 400 rows; start snaps to a 50-row grid; prompt pinned and whole | Every model call | Verbatim: the run's rows in window. Pinned: the wakeup prompt (never cut) | Earlier runs' commands and outputs are not in the run's context at all. Earlier runs appear only via their `final` in the next wake's recent stream | Prefix fixed within each 25-iteration block; changes once per block (`bin/context:286-302`; `bin/shellm:117-124`) | `bin/shellm:2933-2936`; `design/wake_prompt_delivery.md:93-108` |
| 3 | Per-field head/tail truncation | Keep first half and last half of a long field with a byte-count stub naming `traj show <sid> --full` | Field over limit (2 KB older rows; 8 KB newest block) | Verbatim: head and tail. Dropped: middle | Full text in blob or in JSONL (see 4) | Older rows fixed; newest block shrinks once when window crosses a block boundary (`bin/context:286-302`) | `bin/context:248-257`; `bin/shellm:131-132`, `:2231-2240` |
| 4 | Blob spill for stdout/stderr | Inline first 4,096 bytes of stdout/stderr; full text to `blobs/<sid>-<n>.stdout` | Output > 4,096 bytes at append | Inline: 4 KB prefix. Full text in blob | `traj show --full` reloads blob (`bin/traj:737-760`) | Not a cache mechanism; affects only what the render sees | `bin/traj:528-546`, `:561-581`, `:737-760`. Only these two fields spill (`design/monolith_run_health.md`, A2) |
| 5 | Pinned/full-types prompt | Wakeup prompt never truncated, pinned in run scope | Every call | Verbatim, whole | — | Pinned prompt is part of the stable prefix within a run | `bin/context:68-71`, `:306-310`; `bin/shellm:2931`, `:2936` |
| 6 | Subagent result as `merge` step | Child's full final answer appended to parent as a `merge` step with `from_traj` pointer; rendered as `[Merged from X: ...]` as a user message | Child run ends | Verbatim, **untruncated in `bin/context`** (merge branch has no `truncate_field`) | Child's whole trajectory stays in its own directory, addressable by `traj` | Adds a volatile row; ages out after window | `bin/shellm:3399-3412`, `:3466-3480`; `bin/context:311-317` |
| 7 | Fork step | `[Forked child: ...]` marker in parent | Child created | Verbatim | Child trajectory on disk | — | `bin/context:311`; `bin/shellm:2620-2624` |
| 8 | Recent stream (monolith) | Last N post-filter rows: narrative types, no reasoning, idle/error runs collapsed, final replaces observations | Every wake | Verbatim (content cut at 1,500 chars); collapsed idle counts; dropped: reasoning, machinery types, observations superseded by final | Still in trajectory | Volatile (changes each wake) | `thinkers/_lib/common.sh:428-436`, `:517-625` |
| 9 | Tiered life summary (`recap --context`) | Log-scale pyramid of first-person summaries over the filtered step stream; base staircase has no raw tail for the monolith | Every wake; sealing is incremental | Summarized: all blocks with start ≥ enable marker. Verbatim: none (raw tail 0 in monolith). Dropped: pre-enable history until `--backfill` | Summaries in `rollups/t<k>/<start>-<end>.json` with cited `step_ids` (immutable). Raw in JSONL | Life section changes only when a new block seals (every 10 filtered steps at tier 1); base is stable between seals | `bin/recap:519-523` (prompt), `:585-641` (seal), `:646-660` (marker), `:667-691` (build), `:693-739` (assemble), `:855-881` (emit), `:891-916` (render cache); `thinkers/monolith/step:287-299`; `thinkers/_lib/common.sh:641-653` |
| 10 | Citation lookup ("namers") | Adds lines from other blocks whose text cites a block's `[id,...]` prefix | Each assembly, optional | Verbatim lines from other summaries, labeled "[namer of the window above, cites it]" | — | Changes with budget and content | `bin/recap:746-842`; `bin/recap:803-806` (cap: 20% of allowance, 4,096 bytes) |
| 11 | Budget fitter | `R` (raw tail) from budget; citation bytes from unused budget | Assembly | Only affects R and namers. **Does not bound the base staircase** (section 8) | — | — | `bin/recap:544-566` (R), `:807-842` (namers), `:55-58` (auto cap 4,000 tokens) |
| 12 | Goals | Newest goal-family memories, up to 8, plus count of hidden | Every wake | Verbatim (first 3 lines of body) | Remains in `mem` store; `GOAL REVIEW` nudge weekly | Rewritten each wake | `thinkers/_lib/common.sh:302-332`; `design/related_memories.md` (Goals section) |
| 13 | Related memories | Up to 3 one-line pointers via BM25 over the memory store; skips memories from last day and names shown last wake | Every wake | Summarized as name, type, age, first line | Full memory via `mem show`; `mem search` (LLM-reranked) | Changes each wake | `thinkers/_lib/common.sh:363-388`; `bin/mem:282-315` (prefilter) |
| 14 | `mem search` | BM25 top 40 candidates, whole files sent to a model for ranking | Explicit tool call | Whole text of up to 40 files in prompt | — | — | `bin/mem:403-431` (`_search_worker` builds `memories` from `cat "$f"`); `bin/mem:282-315` |
| 15 | Skills progressive disclosure | Only names and descriptions in prompt; bodies via `skills show` | Every wake | Summarized (name, description) | SKILL.md files on disk | Stable across wakes | `bin/skills:471-525`; design `design/wake_prompt_cull.md` |
| 16 | Responder history | Person's messages from the last 7 days (max 20) and thread messages from last 1 day (max 20), read from a derived chat index; each message age-stamped; falls back to recent-stream window | Each inbound message | Verbatim (index content cap 8,000 chars) | Derived index rebuildable from trajectory | Changes per message | `thinkers/responder/step:244-300`; `bin/chat:489-531`, `:507` |
| 17 | Restart / handoff | Next wake sees previous run's `final` (the self-written FINAL string) and a `details` command to fetch that run's raw steps | Run end | Summarized by the model at run end; details by command | `traj tail -n 400 --filter run_id=...` | — | `thinkers/monolith/prompt.md:65`; `thinkers/_lib/common.sh:585-593` |
| 18 | Resume | `--resume`/`--traj` continues an existing trajectory; in traj scope it reads its head and last 50 rows | Explicit flag | Same as traj-scope window | — | — | `bin/shellm:110-115`, `:2555-2592` |
| 19 | Kill/timeout feedback | Last output before kill cut to 2,000 chars (head 1,000 + tail 1,000) | Watchdog kill | Summarized to 2,000 chars | Blob if spilled | — | `bin/shellm:392-405`, `:594-661` |
| 20 | Empty-response retry | Re-sends with captured thinking appended as assistant context; 8 retries per iteration | Empty response | Thinking text fed back | — | — | `bin/shellm:2969-2990` |

No mechanism in the code performs LLM summarization of a shellm run's own history (rows 1-7 are rendering only). The only LLM summarizer on the hot path is row 9.

---

## 4. Prompts (verbatim)

### 4.1 Tiered rollup prompt (`_ROLLUP_SYSTEM`), used for every life-summary block (ROLLUP_PROMPT_VERSION 5)

Source: `src/repos/headlong/bin/recap:519-523`. Verbatim:

> You are the AI agent whose life log this is. Summarize this one slice of your own history in the FIRST PERSON — say "I", never "the agent". The input is a chronological list of lines: either raw steps "[id] type: content", or child rollup summaries (already first person). Child rollup summaries arrive prefixed by their step-id list, e.g. "[id1,id2] I did X"; when your summary corrects or supersedes a claim stated in an earlier child window supplied in this same input, and the correcting evidence is also present in this input, name that child by quoting its "[id,...]" prefix verbatim in your summary text, e.g. "this corrects [old-ids]: the earlier claim of X is superseded because Y". Cite only prefixes actually supplied here; do not invent or infer a prefix for an unseen window. This names a correction target in the new parent summary; it does not rewrite or link separately sealed siblings that are absent from this input. Reply with ONLY a JSON object, no markdown fences:
> {"summary": "2-3 first-person sentences on outcomes: what I did, decided, learned, and left open, naming people, artifacts, and threads. Events, not my character: no words for my habits or temperament (not disciplined, restrained, patient, waiting mode); if I idled, say once what I was waiting for",
>  "themes": ["1-4 short kebab-case topics"],
>  "step_ids": ["up to 4 of the most important 8-char step ids that literally appear in the input"]}

Notes: the tier-1 input is rendered raw steps (`[id] type: content`, content cut at 500 chars, `bin/recap:189-230`); tier k>1 input is child summaries prefixed with their step-id lists (`bin/recap:611-641`). Refusal by the model seals a placeholder (`bin/recap:573-582`, text `(Not summarized: the summary model refused this window.)`).

### 4.2 Episode prompts for plain `recap` (not used by the monolith)

Source `src/repos/headlong/bin/recap:307-318`. Verbatim:

> `_WINDOW_SYSTEM`: You summarize one window of an AI agent's mind log. Lines look like "[step-id] type(source): content". Reply with ONLY a JSON object, no markdown fences:
> {"title": "short episode title (<=8 words)",
>  "summary": "2-4 sentences on outcomes: what the agent did, decided, learned, and left open, naming people, artifacts, and threads. Events, not character: no words for its habits or temperament (not disciplined, restrained, patient, waiting mode); if it idled, say once what it was waiting for",
>  "themes": ["1-4 short kebab-case topics"],
>  "notable_steps": [{"step": "8-char id from the window", "note": "why it matters (<=15 words)"}]}
> Pick 3-6 notable steps. Use only step ids that literally appear in the window.

> `_REDUCE_SYSTEM`: You are given numbered episode summaries covering an AI agent's life log in chronological order. Reply with ONLY a JSON object, no markdown fences:
> {"arc": "1-2 paragraphs narrating the overall arc: what this agent has been up to, how its focus evolved, where it stands now",
>  "themes": [{"name": "short theme name",
>              "description": "2-3 sentences on this thread of activity",
>              "episodes": [episode numbers where it shows up],
>              "key_steps": [{"step": "8-char id taken from the episodes' notable steps", "note": "<=15 words"}]}]}
> Give 3-8 themes, most prominent first. Use only step ids that appear in the input.

### 4.3 Life-summary headers the mind reads

- Monolith wake header (`thinkers/monolith/step:295-296`): "Your life so far (tiered summary, oldest→newest). A record of what happened, not a rule for what comes next: past stretches of waiting, restraint, or one line of research do not bind this wakeup."
- Staircase section headers emitted by `recap --context`: `=== YOUR LIFE SO FAR — summarized, oldest first ===` (`bin/recap:867`), `=== RIGHT NOW — the last %s steps, verbatim ===` (`bin/recap:737`, only when a raw tail is requested), and the citation-lookup hint ` [Citation lookup limited; search rollups/t*/ for exact [id,...] prefix.]` (`bin/recap:826`).

### 4.4 shellm system prompt sections about context (`bin/shellm`, `build_system_prompt`)

Trajectory and context (`bin/shellm:2221-2224`):

> ## Trajectory and context
> The trajectory is the lossless record of this run stored in `$TRAJ_DIR` (identified by `$TRAJ_ID`). Your conversation history is presented as multi-turn messages (your reasoning as assistant, execution output as user) produced by `context`.
>
> The trajectory directory is `$TRAJ_DIR`, trajectory ID is `$TRAJ_ID`. Nested `shellm` calls create child trajectory files; use `traj list` to see parents and children.

Output budget sentence, generated from `SHELLM_CONTEXT_BLOCK_LIMIT` and `SHELLM_STDOUT_PROMPT_LIMIT` (`bin/shellm:2239`; text with the variables replaced):

> Output budget: the output of your newest step shows whole up to 8192 bytes (about 150 lines). Size a read to fit that, and prefer one read that fits over several that do not. Older outputs keep only their first and last 1024 bytes: the middle is what is cut, both ends are exact, and a stub sits where the hole is, naming the byte count and the command that prints the whole output. Fetch it; do not re-read the file to find what you lost.

Stub retrieval guidance (`bin/shellm:2242-2251`):

> When you see a truncation stub like `[... truncated: N bytes total. ...]`, you can retrieve the full content:
> - `traj show <step_id> --full` — show a step with full untruncated output
> - `traj show <step_id> --field stdout` — emit just the stdout bytes (pipe to head/tail/grep)
> - `traj search "<pattern>"` — search across all steps (includes spilled blobs)
> - `traj search "<pattern>" --field stdout -i` — search stdout only, case-insensitive
> - `traj tail -n 5` — show last 5 raw trajectory records
>
> You can also re-render context with different options:
> - `context --tail 100` — see more history
> - `context --pin <step_id>` -- ensure a specific step is included

Sub-runs (`bin/shellm:2170-2171`, `:2192`):

> ## Sub-runs: your most powerful tool
> You can spawn nested shellm instances to parallelize work, explore alternatives, or delegate sub-problems. Each sub-run gets its own context, iteration budget, and (optionally) its own Docker container.
> …
> Pass context to sub-runs with `-f FILE` or via stdin. Always give sub-runs a clear, self-contained task description — they have no memory of your conversation.

Also the sub-run use-case bullet "Research without polluting context: have a sub-run investigate something and report back" (`bin/shellm`, sub-runs section).

Terminal-Bench preamble added by the eval harness (`terminal_bench2_eval/harbor_shellm_agent.py`, `PROMPT_PREAMBLE`, around lines 36-50): "Use recursion AGGRESSIVELY … Each nested call has fresh context and full thinking budget, so use them liberally to plan, explore, parallelize, verify, and double-check."

### 4.5 Monolith wakeup prompt: handoff and context text

Source `thinkers/monolith/prompt.md`.
- Line 7: "This prompt is your wakeup context: the life summary, the recent stream, and the routing signals above. Spend the wakeup doing a function, not re-reading it. Reading tools (`mem search`, `traj tail`, a file) are for what a function needs."
- Line 65 (the handoff): "End the run from INSIDE your bash block by setting `FINAL="..."` — that string is stored as the run's `final`. … The FINAL string is your handoff to yourself: what you did, what is left, where the work is (branch, commit, file, note path), and the next concrete step. … Your next wakeup sees this line in the recent stream in place of this run's last observation, never the commands or outputs. Each final carries a `details` command that prints that run's raw steps when the one line is not enough."

### 4.6 Prompts that do not exist

- No session-compaction prompt, no "summarize the conversation so far" prompt, and no handoff prompt for a fresh session exists in `bin/`, `thinkers/` or `tools/`. The handoff is the agent's own FINAL string. `rg -i "summarize the|summarise|handoff" bin thinkers tools` finds only the prompts quoted above and the `prompt.md` text.
- No memory-extraction prompt runs automatically. Memory writes are explicit (`mem add`) by the model during the `learn` route (`thinkers/monolith/prompt.md:16`).

---

## 5. Data structures and persistence

- **Trajectory.** Append-only JSONL, one file per trajectory, `trajectory.jsonl` in a directory named `<hex8>-<slug>/` (`docs/shellm.md:191`; `design/trajectory_spec.md`). Step types include `prompt`, `shellm-run`, `reasoning`, `shell-output`, `final`, `thought`, `observation`, `idle`, `merge`, `fork`, `trajectory`, `message`, `error`, `delivery`. Child runs are nested directories with `parent_traj` and `parent_step` on the first step (`design/trajectory_spec.md:485-491`).
- **Large fields.** Only `stdout` and `stderr` are spilled to `blobs/` (`bin/traj:528-581`). The inline value keeps the first 4,096 bytes and a `*_ref` pointer. `content` on `prompt` steps, `command` on `shellm-run` steps, and `content` on `merge` steps are not spilled (`design/monolith_run_health.md`, A2, which states this and proposes a generic spill).
- **Recoverability after compaction.** Yes for shell output (blob) and for the whole wake prompt and merge content (inline JSONL). Nothing is ever rewritten, so the original is always recoverable with `traj show/tail/search`. Caveat: rollup blocks are built from a rendered TSV in which each step is truncated to 500 characters (`bin/recap:189-230`), so a life summary is derived from already-truncated text; the full text is in the JSONL but a summary does not carry it.
- **Rollups.** `<RUN_DIR>/rollups/meta.json` holds `start_index` (the enable marker) (`bin/recap:646-660`). Blocks are `rollups/t<k>/<start>-<end>.json` with fields `tier`, `start`, `end`, `n`, `summary`, `themes`, `step_ids`, `model`, `prompt_version`, `created`, optional `refused` (`bin/recap:100-107`, `:132-139`). Blocks are sealed once, keyed by filtered-step index range, never rewritten (`design/tiered_memory.md:188-243`). Render cache: `rollups/rendered.tsv` and `rendered.meta.json` keyed by raw line count and KEEP_TYPES (`bin/recap:891-916`). Lock: `rollups/.lock` directory (`bin/recap:918-927`).
- **Plain recap.** `<traj>/recap/episodes.jsonl`, `themes.json`, `.lock` (`bin/recap:159-166`).
- **Memory.** `mem` stores one markdown file per memory with YAML frontmatter (summary, type, created, until). No database, no vector store (`philosophy.md`, `mem` section; `bin/mem:1-10`). BM25 is computed over all files on each query (`bin/mem:282-315`), so it is O(n) per query; `design/unified_progressive_resolution_memory.md` says so explicitly ("mem search still O(n)") and its status is "NOT YET IMPLEMENTED".
- **Chat index.** A derived index over the trajectory (`bin/chat:489-531`), "the trajectory stays the only truth", rebuildable.
- **Monolith state.** A per-identity state file holds `related_prev`, `goal_review_at`, `wakes_since_share_hint` (`design/related_memories.md`; `thinkers/monolith/step:246-262`).
- **Retrieval thinker.** Word index `retrieval/index.tsv` (`thinkers/retrieval/step`), disabled by default (`thinkers/retrieval/disabled`).

---

## 6. Claims and evidence

Rating: strong = reproducible evidence in repo (tests with assertions, or data a reader can regenerate from the repo); weak = a single run, an observational log, or an author's own measurement without raw data in the repo; none = assertion or projection only.

| # | Claim (where) | Evidence in repo | Rating |
|---|---|---|---|
| 1 | "Context is a projection of the trajectory. Nothing is compacted away in place." (README, Key ideas) | Verified: `bin/context` and `bin/recap` read only; no trajectory rewrite; `bin/traj` has no prune (`rg`) | strong (for the no-rewrite part) |
| 2 | "Tiered context compaction ... The tiers act as an index." (README, Key ideas) and `context` "with tiered compaction" (README, tools table) | `bin/context` does **not** tier or summarize (`bin/context:286-380`). Tiers exist only in `recap --context`, and only for the monolith. `design/context_assembly.md` status: "PARTIAL … bin/context is still the old messages-array policy layer" | contradicted for `context`; verified for monolith tiers |
| 3 | "Subagents see their ancestors' trajectories. A subagent can see why it was created, what the parent already tried…" (README, Key ideas) | Child builds context from its own trajectory only (`bin/shellm:2927-2938`, `$_run_traj_id`). Shellm's own prompt says sub-runs "have no memory of your conversation" (`bin/shellm:2192`). Parent is reachable only through `traj` tools | contradicted (ancestors are reachable by tool, not in context) |
| 4 | Tiered pyramid, "exponentially decaying resolution", "entire life in every context window" (`design/tiered_memory.md` Goal) | Implemented (`bin/recap:667-739`), but forward-only from the enable marker (`bin/recap:646-660`); pre-enable history absent until `recap --backfill` (`bin/recap:78-80`) | verified in code, with the "entire life" qualifier false for pre-enable history |
| 5 | Budget "B = round(W × fraction)", "spend B bottom-up … until B is exhausted" (`design/tiered_memory.md:162-186`) | `auto` budget is min(0.6×W, 4,000 tokens) (`bin/recap:55-58`, `:544-560`). Budget sets only R and citation bytes. **Base staircase never reads the budget** (`bin/recap:693-739`) | partly contradicted (cap present; budget fill not implemented) |
| 6 | `ROLLUP_MAX_TIERS`, `MONOLITH_CONTEXT_FRACTION` (`design/tiered_memory.md:106-109`, `:352-356`) | Not present in code (`rg` over `bin/`, `thinkers/`, `tools/`) | none (documented knobs missing) |
| 7 | Lifetime LLM calls ≈ N/(F−1) (`design/tiered_memory.md:215-221`) | Consistent with the seal logic (one call per block, `bin/recap:585-641`). Not measured | none (derivation only) |
| 8 | Life section was 39,357 chars (~9,840 tokens) on grok-4.6 with `auto`; proposed A1 cap (`design/monolith_run_health.md:30-44`, `:62-70`) | One observation, from production. Cap implemented (`bin/recap:57`, comment cites A1), but the base is not byte-capped, so the cap does not bound the section (section 8) | weak |
| 9 | 2K vs 4K vs 8K vs 16K table: outputs "seen whole" 21/39/67/90%; read slices 7/25/58/87% (`design/output_budget_and_tool_cull.md:36-45`) | Computed from Audel's logs over 17 days; reproducible only with the operator's data via `deploy/scripts/audel-metrics` (exists, 47 KB, not read). Doc itself says "A live replay under the new render is still the test that matters" | weak |
| 10 | 313-step run: 273 of 313 outputs cut at the 4K inline cap; 1,238 `sed -n` slices (`design/output_budget_and_tool_cull.md:16-33`) | Single run; source logs not in repo | weak |
| 11 | Prompt-cache hit: "96 to 97 percent of input tokens cached for the run's first 50 steps, then … about 57 percent" after the window slides (`design/wake_prompt_delivery.md:93-98`) | One live run; data not in repo; attributed to a provider that reports cached tokens (xAI via OpenRouter, implied by pricing text). No `cache_control` in Anthropic payload (`bin/llm:672-700`) | weak |
| 12 | Old render engaged the request in 0 of 18 trials; run-scope render 12 of 12 (`design/wake_prompt_delivery.md:9-12`, Part 5 `:268-290`) | External directory `headlong-experiments/pending-request-placement/` not in repo | weak (small n, one model, external) |
| 13 | "Context fix eliminated [cmd] waste: 62.7% → 0%; pass rate 35% → 40.4%" (`terminal_bench2_eval/headlong_tbench2_report_v2.md:84-94`) | Attributes the fix to "context rendering fix (PR #8)". Code that strips `[cmd]` markers is in `extract` of the response, not in context rendering (`bin/shellm:2079-2094`). Earlier report says the fix was `29843bc` in `extract_code()` (`headlong_tbench2_report.md:75`). Attribution conflicts; runs differ in task count and toolset | weak / confounded |
| 14 | Terminal-Bench 2 pass rates: shellm 23/60 completed, "est full ~35-40%" (`tbench2_report.md:10-16`); headlong v1 7/20 (`headlong_tbench2_report.md:13-14`); headlong v2 36/89 = 40.4%, "Mean reward 0.404" (`headlong_tbench2_report_v2.md:13-21`) | Reports only. No raw job results in repo. Single run each; no variance. v1 and v2 are not on the same task set. Shellm comparison is on a partial run | weak |
| 15 | `failure_analysis.md` header: "Total tasks: 100 (47 passed, 53 failed)" for job `2026-05-01__23-56-26` (`terminal_bench2_eval/failure_analysis.md:3-6`) | Conflicts with v2 report's 89 tasks and 36 passes. Same failure counts (37 timeouts, 16 wrong) | unresolved inconsistency |
| 16 | "Headlong passed 3 tasks that shellm failed… suggests the headlong persona adds value" (`headlong_tbench2_report.md:88`) | Partial, mixed runs; the report itself says definitive comparison is difficult | none |
| 17 | Estimated "35% to 50-60%" if `[cmd]` eliminated (`headlong_tbench2_report.md:68-73`) | Projection | none |
| 18 | Headlong TB2 config = "shellm with headlong persona + skills via -f" (v1, v2 reports) vs committed adapter that calls `headlong send` (`terminal_bench2_eval/harbor_headlong_agent.py:219-236`) | `headlong` is not in the installer's tool list (`install.sh:43-44`), not in `bin/` or `tools/`. Only `tui/headlong` (a Rust TUI that calls `chat send`, `tui/headlong/src/main.rs:818-820`) is named headlong. The committed adapter cannot run as written, and does not reproduce the reported configuration | contradicted (adapter ≠ reported setup) |
| 19 | Tests exist for the staircase, refusal handling, citation limits, rollup model precedence, render cache (`tests/test_recap*.sh`, `tests/test_rollup_*.sh`, 8 files; `tests/test_context*.sh`) | Hermetic: `llm` stubbed, golden outputs for `bin/context` (`tests/golden/`, 14 files). Tests check plumbing and format, not summary quality or task success | strong (plumbing), none (quality) |
| 20 | Rollup refusal fix (`tests/test_rollup_refusal.sh` header): a content-filter refusal previously froze the life summary for 12 days | Test present and described; the incident is not verifiable here | strong (test), weak (incident) |
| 21 | "At the settings we run our agent with, it comes to $1 to $2 an hour" (README, Get started) | No cost data in repo | none |
| 22 | Output budget, observed input p50 29K, p90 54K, p99 81K tokens since 400-row deploy; worst case ~200K + 20K (`design/output_budget_and_tool_cull.md:136-139`) | Production; not reproducible from repo | weak |
| 23 | Responder "conversation memory": "Experiments B and C both ran … B passed, C changed the plan" (`design/conversation_memory.md:1-12`) | Experiment artifacts not in repo | weak |
| 24 | Retrieval thinker "passive recall" | Shipped disabled (`thinkers/retrieval/disabled`). No evaluation | none |

No quality benchmark for any context mechanism (summary fidelity, recall accuracy, compaction loss, cache savings measured under controlled conditions, ablation of tail length, staircase vs linear tail, budget size) exists in the repo. The closest is the "seen whole" metric in row 9, which is observational.

---

## 7. Ideas worth stealing

1. **Projection over a lossless log, rendered per call.** The log is never rewritten; `bin/context` and `bin/recap` are pure renderers (`bin/context:17-25`, `:286-380`). That makes policy changes free (no migration), and makes "what the model saw" reproducible from the log plus the render flags. Worth stealing for any harness that wants to change truncation later.
2. **Byte-cut with an exact recovery command in the stub.** `bin/context:248-257` keeps head and tail and prints `read with: traj show <sid> --full`. The system prompt tells the model the mechanism and the budget in numbers (`bin/shellm:2226-2240`), so the model can trust ends and fetch the middle with one command. The design doc argues the mechanism sentence matters because models re-slice otherwise (`design/output_budget_and_tool_cull.md:109-111`).
3. **Cache-stable windows.** Run-scope window start snaps to a grid of 50 rows (`bin/context:286-302`), so the rendered prefix changes once per 25 iterations rather than every call. The per-row limit band follows the same grid, so a row shrinks once, at the same moment the window moves (`design/output_budget_and_tool_cull.md:113-131`). A byte budget would rewrite earlier messages each call, which the authors explicitly avoid (`design/wake_prompt_delivery.md:106-108`).
4. **Pin the task, not the history.** The wakeup prompt is pinned whole and never cut (`bin/shellm:2931`, `:2936`; `bin/context:68-71`). The authors saw the model act on a stub of its own instructions and changed it (`design/wake_prompt_delivery.md:241-249`).
5. **Strip bookkeeping the model could imitate.** `is_meta` denylist (`bin/context:265-273`) and the reasoning-row allowlist (`bin/context:331-334`) exist because the model had learned token-count fields and wrote them back after its own commands. A concrete lesson for any harness that renders metadata into the transcript.
6. **Log-scale summary pyramid with immutable blocks.** Sealed blocks keyed by step-index range, provenance stamped (`model`, `prompt_version`) (`bin/recap:100-107`, `design/tiered_memory.md:201-213`). Changing the summarizer does not silently poison the cache; a rebuild is an explicit choice.
7. **Refusal sealing.** A content-filter refusal seals a placeholder and the build moves on, while other failures stop and print what exists (`bin/recap:573-582`, `:944`). This avoided a 12-day freeze (`tests/test_rollup_refusal.sh` header).
8. **Supersession by citation, not rewrite.** The rollup prompt lets a later summary cite an earlier window's `[id,...]` prefix when it corrects it, and the assembler adds the cited earlier summary as a labeled line (`bin/recap:519`, `:746-842`). Corrections become visible without rewriting history. The code is explicit that a citation is not proof of supersession (`bin/recap:789-791`).
9. **Forward-only enable marker.** Tiered memory starts from "now" on first use, so existing agents do not trigger a huge synchronous backfill (`bin/recap:143-160`, `design/tiered_memory.md:111-128`). Backfill is explicit and manual.
10. **Handoff as the agent's own final line, with a pointer to the raw steps.** FINAL is stored and the next wake sees it (`thinkers/monolith/prompt.md:65`; `thinkers/_lib/common.sh:572-593`). The `details` command gives the raw run on demand. This keeps the next prompt small and makes the handoff the agent's own words.
11. **Subagent results return as one step with a pointer.** A child's final answer comes back as a `merge` step with `from_traj`, and the child's full trajectory stays addressable (`bin/shellm:3399-3412`). Parent context does not inherit the child's whole transcript.
12. **Progressive disclosure of skills.** Only names and descriptions go in the prompt; bodies load on `skills show` (`bin/skills:471-525`). The authors cut the kernel skills, which had been pasted whole at "about 8K" (unit not stated) (`bin/skills:471-476` comment).
13. **Derived index over the lossless log.** The responder's conversation history is a rebuildable index keyed by person, with age stamps (`bin/chat:489-531`; `thinkers/responder/step:244-300`). The design notes the old window "measured in steps, not time" shrank whenever the mind was busy (`design/conversation_memory.md:~50-60`). A time-bounded, person-keyed view fixes that.
14. **Cheap related recall.** BM25 over the memory store, no model call, skip-what-was-just-shown and skip-fresh (`thinkers/_lib/common.sh:363-388`). The design reports a trial with two of three picks on topic per wake (`design/related_memories.md`), which is weak evidence but the mechanism is cheap.

---

## 8. Weaknesses and risks

1. **The life summary is not budget-bounded.** `_ctx_assemble_base` never reads the budget (`bin/recap:693-739`). The base has up to F−1 = 9 entries per tier, so size grows roughly with 9·log10(N) summaries times summary length, with no byte cap. The 4,000-token cap (`bin/recap:55-58`) only limits raw tail and citation bytes. The monolith sets raw tail to 0 (`thinkers/_lib/common.sh:651`), so the cap has almost no effect on the monolith's life section. The comment at `bin/recap:804-806` ("The base staircase itself retains its pre-existing approximate budget policy") describes a policy the code does not contain. Measured 39K chars before the cap was added (`design/monolith_run_health.md:30-44`).
2. **Documented knobs missing.** `ROLLUP_MAX_TIERS` and `MONOLITH_CONTEXT_FRACTION` are documented as override hooks (`design/tiered_memory.md:106-109`, `:352-356`) and do not exist in code. The `auto` window table (`bin/recap:529-539`) matches `claude`, `opus`, `sonnet`, `haiku` (200K), `gpt-4.1`, `o1/o3/o4` (1M), and defaults everything else to 128K. Grok-4.6 at 500K (`design/monolith_run_health.md:43`) falls into the 128K default. Mostly harmless today because of the 4K cap, but the table is stale.
3. **Pre-enable history is invisible** until someone runs `recap --backfill` (`bin/recap:78-80`, `:143-160`). A new agent is fine; an existing one has a hole at the start of its life.
4. **Summaries are built from truncated text.** Tier-1 input is the rendered TSV with content cut at 500 characters and only eight step types (`bin/recap:189-230`, `:41`). Reasoning, idle, and most shell output never reach a summary. A summary cannot recover what the render dropped.
5. **Citations are not validated.** `step_ids` from the model are written as-is (`bin/recap:105`, `:135-137`; fallback only when empty). The prompt says ids must "literally appear in the input" (`bin/recap:519-523`), but no code checks that. Drill-down via citation can therefore point at nonexistent ids.
6. **Refusal sealing is permanent.** A refused window is sealed as a placeholder and never retried (`bin/recap:573-582`). The trade-off is deliberate, but it is permanent information loss for that span.
7. **Model drift in summaries.** `prompt_version` and `model` are recorded, but `--rebuild` is manual (`design/tiered_memory.md:225-242`). A model switch leaves a mixed pyramid until someone rebuilds.
8. **Prompt caching is provider-dependent.** The Anthropic payload carries no `cache_control` (`bin/llm:672-700`), so the cache design only helps providers that cache prefixes automatically. The design doc itself says caching claims "cannot be trusted" until verified (`design/wake_prompt_delivery.md:262-266`).
9. **Traj-scope window slides every call.** Default `CTX_TAIL_BLOCK` is 1 (`bin/context:19`), so any run that is not run-scoped changes its prefix on every call. Only run scope has the block grid. The design says normal runs never slide because the run window is 400 rows (`design/wake_prompt_delivery.md:99-104`).
10. **Subagent results are uncapped in the parent.** A child's final answer goes into the parent as a merge step (`bin/shellm:3399-3412`), and `bin/context` renders it without truncation (`bin/context:311-317`). It stays in the window for 50 rows (traj scope) or 400 rows (run scope). No test covers merge rendering (`rg "Merged from\|merge" tests/test_context.sh` returns nothing).
11. **No overflow handling.** No code path detects context-length errors, and `--max-bytes` in `bin/context` is never passed (`bin/shellm:2927-2932`). A run whose window grows past the provider limit has no defined behavior beyond the provider error. The 400-row run window and whole-output band mean inputs can reach ~200K+ tokens (`design/output_budget_and_tool_cull.md:136-139`).
12. **Cost of "incremental" rendering is O(file) per call.** `_render_steps` uses `tail -n +N` on the whole JSONL (`bin/recap:189-196`), `wc -l` runs on every call (`bin/recap:893`), and `bin/context` greps the whole file for each pin (`bin/context:463-466`) on every run-scope iteration. With a 312 MB trajectory (`design/monolith_run_health.md:36-40`) and no pruning, this is a growing per-call cost. The design docs call the path "cheap" (`bin/context:8-11`).
13. **Recovery loops.** The fetch-by-id design produced a failure mode in evals: the agent re-read its own prompt via `traj show`/`traj search` for several iterations and never touched the task, and two QEMU tasks stalled on `traj show` (`terminal_bench2_eval/failure_analysis.md:580-584`, `:749-751`). The system prompt both encourages recovery (`bin/shellm:2242-2251`) and does not limit it.
14. **Empty-response retries.** Default is 8 per iteration (`bin/shellm:2969-2973`), but the failure analysis reports 735 and 551 empty retries on two tasks (`terminal_bench2_eval/failure_analysis.md:44-46`, `:112`). The counter resets per iteration, so totals across iterations could be large; this is unexplained in the repo.
15. **Monolith prompt cost.** Each wake writes a 45K–52K-character wakeup prompt and the first call used 24K–29K input tokens (`design/wake_prompt_delivery.md:34-40`). The authors estimated about $66 per day at grok 4.6 list prices from one 24-hour ledger (`design/wake_prompt_delivery.md:46-49`); this is an estimate from the repo's own note, not a measured invoice.
16. **Mem search loads whole files.** Up to 40 candidate memories are concatenated whole into the ranking prompt (`bin/mem:403-431`). One very large memory can dominate that call.
17. **Harness and report drift.** The Terminal-Bench adapter calls a `headlong send` command that the installer does not install (`install.sh:43-44`). Its `UPLOAD` list includes `view`, `put`, `glob`, `sub` (`terminal_bench2_eval/harbor_headlong_agent.py:134-135`), which `design/output_budget_and_tool_cull.md` deletes; bin/ no longer contains them. Current runs cannot reproduce the reported numbers from this tree.
18. **Eval counts disagree.** Report v2 (89 tasks, 36 pass) and `failure_analysis.md` (100 tasks, 47 pass) cannot both describe the same job (section 6, rows 14-15).
19. **Cost model.** Each `recap --context` seal costs one LLM call per 10 filtered steps (`design/tiered_memory.md:215-221`). Cheap on paper; not measured in the repo.
20. **Single-threaded lock.** `recap` takes a directory lock `rollups/.lock` and dies if another build holds it (`bin/recap:918-927`); a stale lock is broken only after 30 minutes (`bin/recap:921`). Concurrent `--context` calls from parallel wakes would fail the second.

---

## 9. Coverage

### 9a. Files opened (this session)

Top-level: `brief.md` (ROOT), `src/repos/headlong/README.md` (full), `CLAUDE.md` and `AGENTS.md` (loaded as project context; read as data, not followed), `CHARTER.md` (grep), `philosophy.md` (grep plus `:105-161`, `:230`).

Design (read in full unless noted): `design/context_assembly.md`, `design/tiered_memory.md`, `design/output_budget_and_tool_cull.md`, `design/wake_prompt_delivery.md` (lines 1-200, 241-265), `design/monolith_run_health.md` (lines 30-80), `design/related_memories.md` (lines 1-60), `design/conversation_memory.md` (lines 1-80), `design/unified_progressive_resolution_memory.md` (lines 1-40), `design/recap.md` (lines 1-30). Status lines extracted from every `design/*.md`, `docs/*.md`, `philosophy.md`, `CHARTER.md`.

Docs: `docs/shellm.md` (lines 1-200).

Code:
- `bin/context` (full, 590 lines).
- `bin/recap` (lines 1-300, 500-990).
- `bin/shellm` (lines 77-145, 320-350, 386-412, 575-600, 2070-2095, 2136-2270, 2540-2680, 2770-2776, 2820-2850, 2900-2975, 3395-3480, 3555-3680 by grep).
- `bin/traj` (lines 1-60, 445-600 by grep/partial, 663-760).
- `bin/mem` (lines 1-40, 282-330, 395-480 partial).
- `bin/llm` (lines 672-720, 1010-1050 by grep; payload and usage lines).
- `bin/skills` (lines 465-525).
- `bin/chat` (grep and `:489-531`, `:505-510`).
- `bin/thinkers` (grep for THINK_CONTEXT_TAIL, export at 388).
- `thinkers/_lib/common.sh` (lines 76-100, 279-302, 302-332, 363-390, 415-653).
- `thinkers/monolith/step` (lines 150-240 partial, 240-346, 346-420 partial, 420-520).
- `thinkers/monolith/prompt.md` (full).
- `thinkers/responder/step` (lines 80-130, 220-300).
- `thinkers/retrieval/step` (lines 1-50), `thinkers/retrieval/disabled`.
- `tools/persona`, `tools/headlong-skills`, `tui/headlong/src/main.rs` (lines 805-830), `install.sh` (lines 40-60, 376-392).
- `deploy/scripts/audel-metrics`: existence only.

Evals: `terminal_bench2_eval/README.md`, `tbench2_report.md`, `headlong_tbench2_report.md`, `headlong_tbench2_report_v2.md`, `failure_analysis.md` (lines 1-120, 500-530, 580-584, 720-760), `harbor_headlong_agent.py` (full, 1-260), `harbor_headlong_environment.py` (1-80), `harbor_shellm_agent.py` (1-60), `harbor_assets/run_headlong_eval.sh`, `run_full_eval.sh`, `shellm_prompt.j2`.

Tests and CI: `tests/test_context.sh` (1-30), `tests/test_rollup_refusal.sh` (1-25), `tests/golden/` (listing), `tests/` listing, `.github/workflows/ci.yml` (1-60).

### 9b. Searches run (rg/grep)

Compaction and summarization: `compact|summar|sliding|prune|truncat|elid|cache_control|prompt.?caching|cache` over bin, thinkers, tools; `rollup|_life_context|MONOLITH_CONTEXT|MODEL_CONTEXT_WINDOW|ROLLUP_FANOUT|MONOLITH_TIERED_MEMORY|--backfill|--context|staircase`; `ROLLUP_MAX_TIERS|MONOLITH_CONTEXT_FRACTION|max-bytes`.

Subagents and forks: `parent|ancestor|fork|--resume|--traj |context_info|FILE_CONTEXT|CONTEXT=`; `parent_traj` across repo; `ancestor|see why|parent's` across repo.

Budgets and windows: `THINK_CONTEXT_TAIL|SHELLM_CONTEXT_|SHELLM_STDOUT_|--context-scope|--tail-block|--block-limit|--whole-blocks|--prompt-limit|--full-types|--pin|--run `.

Overflow: `too long|context_length|context length|context window|overflow|prompt is too|maximum context|exceeds`.

Eval: `terminal.bench|tb2|harbor|benchmark|ablation|pass rate|resolved|solve rate|accuracy|swe-bench`; `headlong send|"send"`; `\[cmd\]|\[thought\]`.

Trajectory: `rotate|prune|archiv|gzip|gc` in `bin/traj`; `Merged from|merge` in context tests.

Status lines: `^(Status|\*\*Status)` over design, docs, philosophy, CHARTER.

### 9c. Relevant things not reached

- `thinkers/monolith/step` lines 520-638 (post-run handling, state file writes, backoff) and `thinkers/monolith_backoff.md` (wake frequency; cost, not context).
- `thinkers/responder/step` lines 130-220 and 300-900 (reply composition, deferrals, person notes).
- `bin/thinkers` dispatcher (2,269 lines) beyond the THINK_CONTEXT_TAIL export.
- `bin/chat` in full (index build, `_index_update`, `cmd_history` pagination).
- `bin/llm` in full (OpenAI/Gemini payloads; streaming; retries).
- `bin/traj` `cmd_show`, `cmd_tail`, `cmd_search` in full (only the `--full` path read).
- `bin/mem` action_add, action_list, action_forget, stage-2 details beyond line 480.
- `design/trajectory_spec.md` (585 lines; only the parent/child section read), `design/monolith_thinker.md`, `design/responder_thinker.md`, `design/outbound_delivery.md`, `design/scheduled_goals.md`, `design/peer_hearing.md`, `design/providers.md`, `design/model-resolution.md`, `design/monolith_backoff.md`, `design/rollup_citation_lookup.md`, `design/wake_prompt_cull.md`, `design/collegial-coding-agents.md`, `design/agent-native-docs.md`.
- `contrib/opencode/` (an opt-in coding-agent experiment with its own `coding-agent.sh`, 19 files): not read; may have separate context handling.
- `tests/test_context_block_limit.sh`, `tests/test_rollup_namer_*.sh`, `tests/test_recap_render_cache.sh`, `tests/test_shellm_context_scope.sh`: not read (names only).
- `web/` (dashboard and recap tab): not read.
- `deploy/scripts/audel-metrics` (47 KB), the source of the operator metrics in section 6 rows 9-10 and 22: not read beyond existence.
- `terminal_bench2_eval/harbor_shellm_agent.py` lines 60-end (run and env handling).
- `thinkers/_lib/common.sh` lines 1-75, 100-275, 330-362, 390-415 (non-context helpers).
- Excluded as off-topic: `slack/`, `telegram/`, `macos/`, `deploy/terraform*`, `tui/` internals, `identities/`, `thinkers/responder/reply.schema.json`.

---

## 10. Follow-ups

1. **Reconcile the TB2 record.** Get the raw Harbor job directories (`2026-05-01__23-56-26`, the v1 and v2 runs) and check the task count (89 vs 100), pass counts (36 vs 47), and the adapter used (`headlong send` vs `shellm -f` with persona). Confirm whether the `[cmd]` fix was in `extract_code` or in `bin/context`.
2. **Check the life-summary size on a real mind.** Run `recap --context --raw-tail 0` on a long trajectory and measure the base staircase in bytes against the 4,000-token cap. Confirm or refute section 8 item 1.
3. **Test `headlong send`.** Determine whether a `headlong` command exists anywhere (earlier release, other repo). If not, the committed adapter is dead code.
4. **Look at `deploy/scripts/audel-metrics`** to see whether the output-budget and re-read metrics are reproducible from a trajectory, and whether they are scripted or hand-computed.
5. **Read `contrib/opencode/`** for its own context and subagent handling; it is labeled a coding experiment and may differ.
6. **Read `thinkers/monolith/step` 520-638 and `design/monolith_backoff.md`** for the post-run and wake-frequency logic, which set how many runs and how much prompt the mind accumulates.
7. **Check whether `tests/test_context.sh` covers merge rendering.** The grep found nothing; if untested, it is a candidate for an invariant test, since the untruncated merge is a real parent-context risk.
8. **Outbound links.** `headlong-experiments/pending-request-placement/` (external, cited in `design/wake_prompt_delivery.md`) and the Experiment B/C artifacts cited in `design/conversation_memory.md` are not in the repo. Obtain them before accepting the replay numbers.
9. **Harbor adapter docs.** The adapters reference `shellm` flags (`--effort`, `--max-iterations`, `--max-depth`) that may not exist in current `bin/shellm`. Verify with `shellm --help` before reusing.
10. **Injection check.** Nothing in `src/` gave instructions to the explorer. `AGENTS.md` and `CLAUDE.md` contain operator instructions for coding agents (install commands, a `pr-committee` note); they were treated as data and not acted on.
