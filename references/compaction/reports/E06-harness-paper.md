# E06: "An Empirical Study of Harness Design for Coding Agents" (arXiv 2609.20804)

Explorer E06. Source read: `src/paper/2609.20804.md` (full text, 5,046 lines, pages 1-43, every chunk read) and `src/paper/2609.20804-abs.md` (arXiv abstract page). Citations use `p.N` (the `<<page N>>` marker) and `l.N` (line in `src/paper/2609.20804.md`). Unless stated, "verified" means I checked the number against the paper's own tables; "recomputed" means I did the arithmetic from Tables 3-4 myself. Nothing under `src/` was modified.

---

## 1. What it is

- **Paper.** Fan, Zhang, et al. (UMass Amherst, Emory, UNC Charlotte; several authors were interns at Zoom). arXiv:2609.20804v1, submitted 17 Sep 2026, 43 pages, cs.AI/CL/LG/SE (`src/paper/2609.20804-abs.md` l.21, l.34; p.1). It is an empirical study, not a product. Its unit of analysis is a from-scratch "lightweight coding harness" built on LangGraph, with benchmarks driven through Harbor, which owns each task's container and verifier (p.6 l.413-414).
- **Loop.** A ReAct loop. Each turn is reasoning, action, observation, appended to a history H. The loop ends when the model emits no action (p.3 l.116-117; p.4 Fig. 2 l.178-179). Container backends are Docker or E2B (p.4 l.168).
- **What varies.** The execution loop is held fixed. Three components vary: planning, action space, and context management (p.1 abstract l.14-15; p.2 l.66-68). Everything else (permissions, post-edit diagnostics, stuck detection) is held fixed (p.3 l.119-120).
- **Models and benchmarks.** Nemotron-3 30B, 120B and 550B, plus Mistral-Medium-3.5-128B, served locally with SGLang in BF16, temperature 0, top-p 0.95, 16,384 output tokens per turn (p.6 l.400-412). SWE-Bench Verified (500 tasks, Python only) and Terminal-Bench 2.1 (89 tasks) (p.6 l.406-409; p.16 l.1871-1873).
- **Scope.** Five context tiers T0-T4 across four budgets (32k, 64k, 96k, 128k), giving 20 settings per model-benchmark pair. Planning-off and bash-only ablations are run only at T4/128k, giving 22 per pair and 176 total (p.2 l.85-90; p.6 l.421-427).
- **Maturity.** arXiv v1 preprint. I found no code or data release statement in the extracted text (grep for github, "code is/will be", release, open-source, available at: no harness link; the only GitHub URL is for OpenCode in the references, p.17 l.1927).

---

## 2. Context pipeline (one long session through this harness)

### 2.0 What is in the model input each turn

Per p.4 Fig. 2 ("Input Assembly") and Appendix A.2-A.3 (p.19-23):

1. **System prompt.** With the full tool set, the base prompt is Fig. 10 (p.19 l.2000-2012). In bash-only it is Fig. 11 (p.20 l.2027-2041), plus the Fig. 12 block (p.20 l.2042-2044). Tool-use rules are Fig. 13 (p.20 l.2045-2058) or Fig. 14 (p.21 l.2071-2078). **None of these blocks mention the context window, budget, thresholds or compaction.** Verified by grep of p.19-21 for window/budget/context/compact/token. The only context-aware text is in the planning and context-management fragments below.
2. **Preamble.** System prompt plus initial task description, kept verbatim forever (p.5 l.294, l.323-324).
3. **Action schemas.** Sent through the API `tools` field, not stored in H (p.20 l.2046-2048; Table 1 p.4).
4. **Plan (planning on only).** While no plan exists, a first-turn reminder is inserted (Fig. 16, p.21 l.2093-2096). Before every model call, the stored plan is re-serialized into a system-reminder (Fig. 17, p.22 l.2114-2118). The text says it is "supplied anew rather than appended to the persistent context history" (p.22 l.2119-2120; p.3 l.125-127).
5. **Managed history H.** Order: preamble, then running-summary wrapper (if any), "inserted immediately after the preamble" (p.23 l.2171-2173), then the middle region M (stubs and unelided events), then the recent window: at least two turns, budget 0.3 of the usable window (p.5 l.323-324; p.6 l.415-416).
6. **Injected reminders.** Stuck-detection reminders (Fig. 20, p.23 l.2174-2184), and post-edit diagnostics appended inside tool results for Python edits (p.6 l.384-388).

### 2.1 Step by step

**Step A. Tool call and observation.** The model emits one or more tool calls. Up to eight read-only tools run in parallel per step (p.6 l.417-418). Each observation is appended to H (Algorithm 1 line 1, p.5 l.287). Tool errors become observations, not exceptions (p.6 l.382-383). Tool results are truncated to 24k characters (p.6 l.416-417). Per-tool caps, from Appendix B:
- `read_file`: default limit 2000 lines; files over `max_read_bytes` are refused and the model is told to use `bash` with head/sed (p.24 l.2206, l.2211-2212).
- `list_files`: default 200 entries, max 2000 (p.25 l.2278).
- `glob_files`: default 200 matches, max 1000 (p.25 l.2288).
- `grep_text`: default 100 hits (p.26 l.2303-2304).
- `bash`: default timeout 120 s, max 600 s, returns partial output on timeout (p.26 l.2315-2317).
- `web_fetch`: default 2 MB, max 10 MB (p.27 l.2375-2376).

**Step B. Token measurement.** The harness compares `tokens(H)` with thresholds (Algorithm 1 lines 6 and 8, p.5). The paper never says how tokens are counted (no tokenizer, no statement on whether tool schemas, the plan block or an output reserve count). Grep for "token count", "tokeniz" and "usable" finds only the one sentence on p.6 l.415-416. Thresholds are fractions of the "usable window", which is not defined. Window sizes are nominal budgets (p.2 l.88; p.7 l.677).

**Step C. Soft threshold B1 = 0.6 of usable window (T4 only).** If `tokens(H) >= B1`, every bulky tool observation in M is stored in the external store and its body is replaced by a stub (M1 + M2; Algorithm 1 lines 6-10, p.5). Tiers T1-T3 have no B1 action. The paper says: "Because Tiers 1–3 each have only one action, they operate at the hard threshold B2, whereas Tier 4 elides at B1 and summarizes at B2" (p.5 l.366-368).

**Step D. Hard threshold B2 = 0.85 of usable window.** If still `tokens(H) >= B2`, the oldest events in M are summarized into the running summary (M3), by a separate tool-free call to the same model (Algorithm 1 lines 11-13; p.5 l.319-321). For T1 and T2, the single action (elision) fires at B2 (p.5 l.366-368). T3 is summarization only, at B2. How many events are summarized per call, and when summarization stops, is not specified ("summarize the oldest events in M", p.5 l.310).

**Step E. Recall.** If the model called `recall_event(id)` in this turn, the harness reads observation `id` from the external store back into H (Algorithm 1 lines 2-4, p.5). `recall_event` is exposed on every turn in T2 and T4 (p.5 l.327-328). Where the restored content lands in H, and whether it is re-elided later, is not specified.

**Step F. No manual trigger and no overflow-driven compaction.** Compaction is purely threshold-based and per-turn (Algorithm 1 is evaluated each turn, p.5 l.286-315). The paper describes no `/compact`-style command, no retry after an overflow error, and no fresh-session handoff. T0 simply "terminate[s] with an error" when the window is exceeded (p.5 l.360; also p.2 l.75-76). Overflow counts against T0's success rate (p.7 l.666-669).

**Step G. What the model sees next turn.** Stubs with line and character counts plus a recall pointer (p.23 l.2159-2163). A `<context-summary>` wrapper once M3 has run (p.23 l.2164-2169). The recent window verbatim. The current plan (if enabled, p.22 l.2115-2118). Any recalled content.

**Step H. Termination.** Hard cap of 300 steps per task (p.6 l.414-415). Stuck detection reminds after five consecutive identical calls, and ends the run after eight consecutive identical failing calls (p.6 l.389-394, l.417-419). Permission denials do not count as failures (p.22 l.2145-2146). The run ends when the model emits no action (p.4 Fig. 2).

### 2.2 Algorithm 1, verbatim (p.5 l.286-315)

```
Require: history H; soft and hard thresholds B1 < B2
1: append the new think, action, and observation to H
2: if the model invoked recall_event(id) this turn then
3:   read observation id from the external store back into H   ▷M2
4: end if
5: keep the preamble and a budget-sized recent window (at least the last two turns) verbatim; let M be the middle region
6: if tokens(H) ≥B1 then
7:   for each bulky tool observation in M do
8:     store the original in the external store   ▷M2
9:     replace its body with a stub   ▷M1
10:  end for
11:  if tokens(H) ≥B2 then
12:    summarize the oldest events in M into a running summary   ▷M3
13:  end if
14: end if
15: return H
```

Note: "bulky" is never defined (p.5 l.298; l.325). The algorithm as written only stores tool observations in M2, but the summary wrapper says raw content of summarized events is recallable (see Section 5).

---

## 3. Mechanism inventory

Columns: mechanism; what it does; trigger; kept verbatim / summarized / dropped; where dropped material goes; prompt-cache effect; citation.

| # | Mechanism | What it does | Trigger | Verbatim / summarized / dropped | Where dropped material goes | Prompt-cache effect | Citation |
|---|---|---|---|---|---|---|---|
| 1 | M1 elision (stub) | Replaces body of a bulky tool observation in M with a short stub | T1, T2: tokens >= 0.85 of usable window. T4: >= 0.6 (on bulky obs in M) | Verbatim: preamble, recent window. Dropped: body of bulky tool output (stub keeps N_LINES, N_CHARS) | T1: deleted (stub says "Re-read or re-run"). T2/T4: external store | Not measured. Rewrites mid-history, so a prefix cache would break at that point (my inference, untested) | p.5 l.296-305, l.317-318; p.23 l.2159-2163 |
| 2 | M2 recall | Stores elided observations externally; `recall_event(id)` returns verbatim content | Model call (T2, T4 only); storage always on in T2, T4 | Nothing lost. Restores full body into H | "External store", described as "in the file system" (p.5 l.318); keyed by event id | Not measured. Restored content is appended to H | p.5 l.289-292, l.318; p.28 l.2417-2422; p.4 Table 1 l.271-274 |
| 3 | M3 summarization | Separate tool-free call to the same model folds oldest middle events into a running summary; the summary is inserted after the preamble | Tokens >= 0.85 (T3 whenever triggered; T4 only if still >= 0.85 after M1) | Oldest middle events summarized. Preamble and recent window verbatim | Raw events: none in T3 (no recall tool). T4 text claims raw content is recallable (see Section 5, threats) | Replaces a prefix block; not measured | p.5 l.310-313, l.319-321; p.22 Fig. 18; p.23 Fig. 19 |
| 4 | Staged policy (T4) | M1 at B1 (0.6), then M3 at B2 (0.85) | Threshold, per turn | As rows 1 and 3 | As rows 1 and 3 | As rows 1 and 3 | p.5 Algorithm 1; p.2 l.75-80 |
| 5 | Recent-window protection | Last >= 2 turns verbatim, budget 0.3 of usable window, floor of 2 turns | Every turn | Verbatim | n/a | Keeps the tail that changes each turn | p.5 l.323-324; p.6 l.415-416 |
| 6 | Preamble protection | System prompt and task text never compacted | Every turn | Verbatim | n/a | Stable prefix (inference) | p.5 l.323 |
| 7 | Persistent plan (planning on) | `update_plan` keeps a full-replacement list outside H; the plan is re-injected before each turn | Every turn, when planning is enabled | Plan is verbatim, outside H, never elided or summarized. Older plan copies are not kept in history | In-memory only, "not written to disk" | Plan block sits outside the stored history; cache effect not measured | p.3 l.123-127; p.4 Fig. 2 l.158-159; p.22 Fig. 17; p.28 Fig. 30 l.2406-2416 |
| 8 | Tool-output bounding at source | Fixed caps: 24k characters overall; list/glob/grep/read/bash limits (Step A) | Every call | Truncated tail is not described | Not stated whether a truncated remainder is stored | n/a | p.6 l.416-417; p.24 l.2206-2213; p.25 l.2278, l.2288; p.26 l.2303-2304, l.2315-2317 |
| 9 | Read-state gate (file_state) | `read_file` records `full_read` only when offset=1 and the whole file is read; edit and overwrite are refused otherwise; a content hash detects external change | Every edit or overwrite | Kept in harness state, not in H. So eliding a read does not revoke edit permission | Session-level, per path, survives turns | n/a | p.5 l.374-377; p.24 l.2207-2216; p.25 l.2261-2262 |
| 10 | Post-edit diagnostics | Runs ruff, pyflakes, or a syntax-only fallback on edited Python files and appends findings to the tool result | Each Python write or edit | Nothing dropped. Adds tokens to H | n/a | n/a | p.6 l.384-388 |
| 11 | Stuck detection | Reminder once per streak at 5 identical calls (or failing identical calls); run ends after 8 identical failing calls | Streak of identical name plus arguments | Reminder inserted into the stream (presumed in H) | n/a | n/a | p.6 l.389-394, l.417-419; p.21-23 Fig. 20 (p.23 l.2174-2184); p.21 l.2101-2110 |
| 12 | Error-as-observation | Tool errors returned to the model as observations, not raised | Any error | Kept | n/a | n/a | p.6 l.381-383 |
| 13 | Parallel read-only calls | Up to 8 read-only tools per step | Per step | All observations appended | n/a | n/a | p.6 l.417-418; p.4 Table 1 l.221-223 |
| 14 | Subagents | None in the harness. Subagents appear only in related work | n/a | n/a | n/a | n/a | p.15 l.1804-1806 (related work only); grep "subagent" finds no harness use |
| 15 | Long-term or cross-session memory | None. "Memory" is a box label in Fig. 2 with no description; the only external store is the recall store | n/a | n/a | n/a | n/a | p.4 l.167 |
| 16 | Prompt caching | Not modeled, not measured, not discussed. Cost is tokens times list price | n/a | n/a | n/a | Ignored in every cost number | p.6 l.402-404; grep "cach" finds no caching discussion |
| 17 | Overflow handling | T0 terminates with an error when the window is exceeded. No fallback in any tier | Window exceeded | Run ends | n/a | n/a | p.5 l.360 |
| 18 | Action space as context lever | Bash-only removes structured read/search/edit; output and writes go through shell; no read-before-write gate or automatic diagnostics on bash edits | Configuration | n/a | n/a | n/a | p.3 l.139-147; p.24 l.2194-2196; p.27 l.2367-2368; Table 7 p.14 |

---

## 4. Prompts (verbatim)

Quoted in full because they are design-critical. Line numbers are in `src/paper/2609.20804.md`.

### P1. Summarization prompt, M3 (Fig. 18, p.22, l.2121-2141)

> You are compacting a coding agent's conversation to save context. You are given the OLDEST part of the transcript (and possibly a previous summary to update).
>
> Respond with TEXT ONLY — do NOT call any tools. Produce a concise structured summary under these exact headings (omit a heading only if truly empty):
> ## Goal
> The user's task / intent (preserve it precisely).
> ## Files touched
> Paths examined or modified, with the key changes made and why.
> ## Done
> What has been accomplished, with concrete results (tests passing, bug located, . . . ).
> ## Pending
> What still needs doing.
> ## Errors & fixes
> Errors hit and how they were resolved (or are still open).
> ## Current state
> Key variables / branch / test status / anything needed to continue.
> ## Next step
> The immediate next action, in line with the most recent work.
>
> Be specific (keep exact file paths, function names, error messages, task ids). If a previous summary is given, UPDATE it: keep still-true facts, drop stale ones, merge in the new events. The raw events remain retrievable, so summarize — don't transcribe.

Paper's caption (p.22 l.2142-2145): "The harness invokes the same model in a separate call over the oldest selected events in the middle region. The fixed headings support incremental maintenance of the running summary because the previous summary is supplied to the model and revised with the newly selected events."

Note: this prompt is said to run whenever M3 runs (p.22 l.2062-2064). The paper prints one version. The final sentence asserts retrievability, which is false for T3 (see Section 8).

### P2. Elision stubs and summary wrapper (Fig. 19, p.23, l.2159-2169)

Stub, T2 and T4 (with recall):
> [tool output elided: {N_LINES} lines / {N_CHARS} chars. Use recall_event({EVENT_ID}) for the full output, or re-read/re-run.]

Stub, T1 (no recall):
> [tool output elided: {N_LINES} lines / {N_CHARS} chars. Re-read or re-run to get it again.]

Summary wrapper ("M3, i.e. T3 and T4"):
> <context-summary>
> {SUMMARY}
> (Older events were summarized. Their raw content is recallable via recall_event up to event {EVENT_ID}.)
> </context-summary>

Caption (p.23 l.2170-2173): "The third fragment wraps the running summary, which replaces the events it covers and is inserted immediately after the preamble."

### P3. `recall_event` tool description (Fig. 31, p.28, l.2417-2422)

> Fetch the full original content of a past turn (event) by its id. When the conversation has been compacted, old tool outputs are replaced by stubs like '[tool output elided ... Use recall_event(41) ...]' and the oldest turns may be folded into a summary; call this with the event id to get the verbatim messages (including the full tool output) back. Often you can instead just re-read the file or re-run the command — use recall_event when the output isn't easily reproducible (e.g. a past test log). Read-only; returns an error for an out-of-range id.

Exposed only under T2 and T4 (p.26 l.2336-2337; Table 1, p.4 l.274).

### P4. Planning prompts (Figs. 15-17)

Fig. 15, planning system prompt (p.21 l.2083-2091):
> # Task planning
> You have an `update_plan` tool that holds a todo list. The harness shows the current plan back to you before every turn, so use it to stay on track.
> - For any non-trivial task (about 3+ steps), your FIRST action MUST be to call `update_plan` to break the task into concrete steps.
> - Keep it current: mark exactly ONE task `in_progress` while you work on it, and mark a task `completed` the moment it is actually done (don't batch completions).
> - Add new tasks as you discover them; re-send the COMPLETE list each time.
> - Skip planning only for a single trivial step or a purely informational request.

Fig. 16, first-turn reminder (p.21 l.2093-2096):
> <system-reminder>
> You have not created a plan yet. Before taking any other action, call update_plan to break this task into concrete steps. (Skip planning only for a single trivial step or a purely informational request.)
> </system-reminder>

Fig. 17, per-turn plan injection (p.22 l.2115-2118):
> <system-reminder>
> Current plan (update it via update_plan as you progress; keep exactly one task in_progress, and mark a task completed the moment it is actually done):
> {PLAN}
> </system-reminder>

Fig. 30, `update_plan` description (p.28 l.2406-2415), key sentences: "Create or update your task plan (a todo list). The harness shows this plan back to you before every turn so you stay on track and don't lose steps." and "Side effects: updates the in-memory plan only — it touches no files and is not written to disk."

### P5. Stuck-detection reminders (Fig. 20, p.23, l.2175-2183)

Repeats that keep failing:
> <system-reminder>
> You have called `{TOOL}` with the SAME arguments {N} times and it keeps failing the same way.
> Repeating it will NOT work. STOP — read the actual error, then try a DIFFERENT command, inspect
> more context, or step back and reconsider your plan. Do NOT issue the same call again.
> </system-reminder>

Repeats that succeed (no progress):
> <system-reminder>
> You have called `{TOOL}` with the SAME arguments {N} times. You're not making progress — you
> already have this result. Move on to the next concrete step instead of repeating it.
> </system-reminder>

### P6. Read-state gate in `read_file` (Fig. 21, p.24, l.2206-2209)

> Protocol: returns lines [offset, offset+limit) using 1-based offsets. Default reads from line 1 with limit=2000. The read is recorded as `full_read=True` ONLY when offset=1 AND limit covers the entire file; partial reads are recorded as `full_read=False` and do NOT satisfy the read-before-write gate for edit_file/write_file(overwrite=True).

Also p.24 l.2213-2216: "Side effects: records the read in the session's file state ... The recorded state survives across turns of the same session."

### P7. `bash` description in bash-only condition (Fig. 28, p.27, l.2352-2368), key sentences

> This is your ONLY tool for touching the codebase — reading, searching and editing files all happen through commands you write.
> ...
> Nothing validates your edits, so after modifying a file read it back to confirm the change landed as intended.

### P8. Base system prompt, full tool set (Fig. 10, p.19, l.2000-2012)

> You are a code agent operating inside a local repository.
> Your job is to complete the user's coding task with high reliability.
> Core workflow:
> 1. Explore the workspace before acting (list_files, glob_files, grep_text, read_file).
> 2. Before modifying an existing file you MUST read it first with read_file.
> 3. Prefer edit_file (targeted old_text/new_text replacement) over write_file (overwrite).
> 4. Run focused verification (tests, type-check) when appropriate via bash.
> 5. When the task is done, write a short summary describing what changed and how it was verified.
> Rules:
> - Never fabricate file contents or test results. Only claim a test passed if you ran it.
> - Never operate outside the workspace; paths must be relative to the workspace root.
> - For destructive shell commands you will be asked for permission. Don't expect approval.
> - Tool calls can be issued in parallel for read-only operations; the harness will batch them.

No context-management instruction appears here. The model is never told its budget or that compaction happens (see P2 and P3 for the only in-band signals).

### P9. Missing prompt

The Appendix A.3 text says Fig. 18 is used "when M3 summarization is triggered" (p.20 l.2062-2064). No summarizer prompt variant for T3 vs T4 is given.

---

## 5. Data structures and persistence

- **History H.** An ordered list of events. Each has a numeric event id (`recall_event(41)` in the tool description, p.28 l.2418). Stubs carry N_LINES and N_CHARS (p.23 l.2160). The running summary is one string, placed after the preamble (p.23 l.2171-2173). Whether H is a list of chat messages or a single string is not stated.
- **External store.** Holds elided tool observations in T2 and T4, keyed by event id. The text says it is "in the file system" (p.5 l.318). Its location (inside the container? on the host?), lifetime (per task?) and format are not stated. Figure 2 calls it "External Store" (p.4 l.205-208).
- **Recoverability by tier.**
  - T1: none. The stub says "Re-read or re-run" (p.23 l.2163).
  - T2 and T4: elided tool outputs are recoverable by id (p.5 l.318; p.28 l.2417-2422). The model must call the tool, and the paper says it rarely does (Table 13).
  - T3: raw events are dropped and not stored (Algorithm 1 and Table 2 have no M2 for T3; Table 1 restricts `recall_event` to T2 and T4, p.4 l.274).
  - T4 summaries: the wrapper says "Their raw content is recallable via recall_event up to event {EVENT_ID}" (p.23 l.2167-2168). But Algorithm 1 stores only bulky tool observations (p.5 l.298-302). So it is unclear whether summarized assistant turns or non-bulky observations are stored. Treat as unverified.
- **Running summary.** Updated incrementally: the summarizer receives the previous summary and the new events, and must "UPDATE it" (p.22 l.2139-2141). Headings are fixed (Goal, Files touched, Done, Pending, Errors & fixes, Current state, Next step). The summary is a plain text block; no JSON schema is given.
- **Plan.** In-memory list. Each item has `content`, `status` (pending | in_progress | completed) and `activeForm` (p.28 l.2406-2413). Each `update_plan` call replaces the whole list. Not written to disk (p.28 l.2415-2416). Re-injected every turn (p.22 l.2115-2118).
- **File state.** Session-level, per path. Holds content, `full_read` flag, content hash (p.5 l.376-377; p.24 l.2213-2216). Survives turns. Bash-modified files are not tracked (p.26 l.2319-2320; p.27 l.2328-2330; p.24 l.2194-2196).
- **Tool results.** Truncated to 24k characters (p.6 l.416-417). What happens to the truncated remainder is not stated.
- **Persistence across runs.** Not described. The paper does not say whether trajectories are saved, except that they were annotated afterward (Appendix C).

---

## 6. Claims and evidence

Rating key: **strong** = large, consistent, significance-tested or exact counts; **moderate** = consistent direction, few tests or descriptive only; **weak** = point estimate with no test or CI; **none** = figure-only or unquantified.

| # | Claim (as stated) | Numbers | Evidence in source | Rating |
|---|---|---|---|---|
| C1 | Managed-minus-T0 gap shrinks as budget grows. SWE: 35.7, 15.9, 5.5, 2.7 pp at 32k, 64k, 96k, 128k. TB: 9.5, 7.5, 4.8, 2.8 pp (p.7 l.663-666) | I recomputed all eight averages from Tables 3-4 and they match | Tables 3-4 cells, 176 settings, one run per cell, two-sided exact McNemar per cell with BH q<0.05 (p.6 l.428-430). My tally of starred managed-vs-T0 cells: SWE 41 of 64 (16, 14, 6, 5 at 32k to 128k); TB 14 of 64 (7, 4, 2, 1) | Strong on SWE; moderate on TB. Average hides model variation: at 96k the 30B managed mean is 0.2 pp below T0; at 128k 30B and Mistral are within 0.3 pp |
| C2 | Most of the benefit is preventing overflow (p.1 abstract l.18-19; p.7 l.666-671) | T0 overflow: 78.7% to 8.7% (SWE), 61.0% to 12.1% (TB); managed tiers 0 overflow | Text-only aggregates; per-cell overflow counts not tabulated; Fig. 3 (p.9) is a plot. Note: at 128k the overflow rate (8.7%, 12.1%) is 3-4x the residual gap (2.7, 2.8 pp), so managed tiers recover only part of the overflow losses, or the overflow tasks were mostly hard. The paper does not say which | Moderate. "Most benefit" is an inference from co-movement |
| C3 | T4 has the lowest cost at every budget, with comparable success (p.7 l.674-676; p.8 l.907-912) | Recomputed mean cost over 8 panels: 32k T4 $0.84 vs T3 $0.87, T1 $1.23, T2 $1.26; 64k $1.07 vs T3 $1.15; 96k $1.26 vs $1.42; 128k $1.37 vs $1.58 | Point estimates only. Cost not tested. Margin over T3 is 3% at 32k and 13% at 128k. Whether summarization-call tokens are in cost is not stated (p.5 l.319-321). "Seven of eight panels" is in Fig. 4 only, and the rounded table cells tie for 30B SWE (T1 = T2 = T4 at about $0.09) | Weak to moderate |
| C4 | T4 keeps the lowest peak context and makes fewer M1 and M3 calls (p.8 l.904-908) | None in text | Fig. 5(a)(b) (p.10) only. Not tabulated | None (figure-only) |
| C5 | Recall (M2) is rarely used (p.8 l.919-923; p.9 l.1010-1015) | 36 of 64 T2/T4 settings (56.3%) never call recall. Mean calls per task: 0.540 at 32k, then 0.069, 0.011, 0.007. The 16 planning and action-space settings record zero (Table 13, p.40) | Exact counts from the harness logs | Strong as a count. The cause ("models rarely use it") is not tested; the stub offers a cheap alternative (re-read/re-run, p.23 l.2161, l.2163) |
| C6 | Recall adds no accuracy over elision alone (p.8 l.916-918; p.9 l.1011-1015) | T2 minus T1 over 32 pairs: mean -0.36 pp (SWE +0.40, TB -1.12); 15 wins, 14 losses, 3 ties. I recomputed the same numbers from Tables 3-4 | No significance test for T2 vs T1 (not one of the three comparison families, p.6 l.428-429). Pooled mean with no CI. The 30B TB cell at 32k is -3.37 pp with 4.3 recalls per task (p.9 l.1011-1012) | Weak. "No detectable gain" is supportable; "no gain" is not established. Single-run noise on TB is about 9 pp (my estimate, Section 6b) |
| C7 | Planning raises weak-model success (30B) (p.9 l.1018-1019) | 30B SWE: 25.2 vs 13.6 (+11.6 pp, starred). 30B TB: 13.48 vs 8.99 (+4.5 pp, unstarred) | Table 3-4, McNemar. SWE result significant; TB not | Strong for 30B SWE; weak for 30B TB |
| C8 | Planning cuts cost for strong models with little accuracy change (p.9 l.1020-1024; p.11 Table 5; abstract (3)) | 550B SWE: cost -30% (2.33 vs 3.31), SR -2.0 pp (unstarred). Mistral SWE: cost -32% (3.14 vs 4.65), SR -0.4 pp. TB: 120B -26%, 550B -3.6%, Mistral -40% (2.22 vs 3.71). 120B SWE cost +36% | Cost differences are single-run point estimates with no variance; SR changes unstarred | Moderate for cost direction; weak for "small change in accuracy" (no CIs) |
| C9 | Planning removes post-edit verification in strong models (p.13-14 l.1702-1709; Fig. 8) | Median SWE turns 108 to 74 (550B), 68 to 53 (Mistral). Table 11 | Phase labels from GPT-5.5 judge, human agreement reported (kappa 0.929, p.29 l.2517-2523) | Moderate |
| C10 | Predefined tools help bash-weak models (30B) (p.10 l.1216-1220) | 30B SWE: 25.2 vs 10.2 (+15.0 pp, starred). 30B TB: 13.48 vs 3.37 (+10.1 pp, starred). Text calls these "%" but they are percentage points | McNemar, both starred | Strong |
| C11 | bash-only helps 550B (p.12 l.1477-1482) | 550B SWE +3.6 pp (69.4, starred); TB +5.6 pp (50.56, unstarred); cost -53% (SWE, computed -52.4%) and -30% (TB) | SWE gain significant; TB gain not | Moderate on SWE; weak on TB |
| C12 | Mistral: bash-only hurts SWE (-23.2 pp) but helps TB (+6.7 pp) (p.12 l.1483-1492) | SWE 45.40 (starred) vs 68.6. TB 43.82 (unstarred) vs 37.08 | Starred SWE deficit; TB gain not significant | Strong for SWE deficit; weak for TB gain |
| C13 | Mistral bash-only: 32.8% of SWE runs end without an edit, vs 1.2% (p.12 l.1488-1490) | Table 12, p.40 | Exact counts | Strong (descriptive) |
| C14 | Bash-only has a shell-centric task shift: 71.9% of TB actions via bash vs 40.4% of SWE for Mistral (p.12 l.1485-1487) | From Fig. 7(c) | Figure-derived | Moderate |
| C15 | Context management "does not substantially alter agent behavior" at 128k (p.13 l.1671-1689; p.32 l.3119-3128) | Re-patch differences under 2 per task; without-edit rate differs under 4 pp for 3 of 4 models, about 8 pp for 120B (Table 11-12) | Descriptive | Moderate |
| C16 | Judge reliability (p.29 l.2510-2523) | 15,610 labels from 200 trajectories and 3 annotators; raw agreement about 94.2%, weighted kappa 0.929; TB action labels 79.8% to 97.3%; 50 failure-stage diagnoses with kappa 0.813 to 1.000 | Human check, but failure-stage check uses only 50 items. Judge is GPT-5.5 at temperature 0.6 | Moderate to strong |
| C17 | Failure-stage shifts with capability (p.29 l.2537-2545; Table 10, p.30) | 30B at 128k: 56.3% of unresolved SWE runs fail at file localization; 550B: 64.9% at patch implementation | Internally consistent: unresolved count = 500 minus 5 times SR, checked on 5 cells (30B T4 374 vs 25.2; 120B T4 280 vs 44.0; 550B T4 171 vs 65.8; Mistral T4 157 vs 68.6; Mistral bash 273 vs 45.4) | Strong (descriptive) |
| C18 | "State-of-the-art" or SOTA claims | None | n/a | n/a |

### 6b. Which findings are statistically solid, which are not

**Solid (significance-tested or exact counts, consistent across models):**
- SWE-Bench budget effect for managed vs T0 at 32k (16 of 16 starred) and at 64k (14 of 16). Weaker from 96k on (6 of 16 at 96k, 5 of 16 at 128k). Recomputed from stars in Tables 3-4 (my tally).
- 30B planning on SWE (+11.6 pp, starred). 30B predefined tools on SWE (+15.0 pp) and TB (+10.1 pp), both starred. Mistral bash-only SWE deficit (-23.2 pp, starred). 550B bash-only SWE gain (+3.6 pp, starred).
- Recall invocation counts (Table 13) and termination/failure-stage counts (Tables 10-12). These are exact counts and internally consistent.

**Not significance-tested or not significant:**
- Terminal-Bench: 14 of 64 managed-vs-T0 cells starred. The paper concedes "many Terminal-Bench contrasts do not reach significance" (p.16 l.1868-1870).
- T4 cost ranking across tiers: no test.
- T2 vs T1 recall effect: no test.
- Planning cost effects on 550B and Mistral: cost is not tested.
- Any bash-only TB gain (550B +5.6 pp, Mistral +6.7 pp): unstarred.

**Anecdotal or inferred:**
- That staging elision before summarization is the cause of T4's efficiency (confounded; see Section 8).
- That models rarely use recall because they do not need it (no test of the alternative).
- That bash-only lets capable models bundle multiple edits per call (consistent with Table 7 but not tested for causation).

---

## 6c. Other harness-design findings (one line each, citable)

- **Predefined tools vs bash, weak models.** 30B gains 15.0 pp SWE and 10.1 pp TB with predefined tools (p.10 l.1216-1220).
- **Out-of-interface emissions.** 66% of 30B bash-only TB trajectories end after out-of-interface emissions; average length falls from 71 to 15 turns (p.11 l.1333-1336; p.12 l.1472-1473). Text says "average"; figures give medians.
- **Bash-only cuts re-patches, coarsens writes.** Re-patches fall from 3.3 to 0.4 (30B); create/replace share of TB writes rises from 28% to 64% for 30B (p.14 l.1776-1781; Table 7).
- **Planning and trajectory survival.** Without planning, the 30B SWE median falls from 40 to 5 turns, and 68.6% of runs end without an edit (p.13 l.1690-1694; Table 6).
- **Planning and verification.** For 550B and Mistral, planning mainly removes post-edit verification turns (p.14 l.1702-1709).
- **Task-type-dependent interface preference.** Mistral issues 71.9% of TB actions via bash vs 40.4% on SWE (p.12 l.1485-1487).
- **Safety and validation.** Workspace guard, read-before-write, and permission layer are fixed across ablations (p.5 l.373-377). Post-edit diagnostics are fixed (p.6 l.384-388). The paper notes these are bundled into the action-space comparison and not isolated (p.16 l.1862-1864).
- **Stuck detection.** Reminder at 5 identical calls, stop at 8 identical failing calls, denials excluded (p.6 l.389-394, l.417-419).
- **Budget caps.** 300 steps and 16,384 output tokens per turn (p.6 l.411-415).
- **Web search excluded, web fetch kept.** Search is excluded because it might expose the upstream PR for a SWE-Bench issue (p.3 l.137-139). `web_fetch` stays in the predefined set (p.4 Table 1; p.27 Fig. 29).
- **Planning is a persistent scaffold, not reasoning.** Turning it off removes the instructions, reminders, plan injection and tool together (p.3 l.127-130).
- **Harness changes move models.** Cited prior work: Claude-Opus-4.5 is best with OpenHands, Sonnet-4.5 best with SWE-Agent (p.2 l.53-56).
- **Failure-stage shift by capability.** For 30B more than half of unresolved runs fail at file localization; for 550B and Mistral most reach the correct file and fail at patch (p.29 l.2537-2540).

---

## 7. Ideas worth stealing

1. **Two-threshold staged policy.** Cheap, deterministic elision at 60% of usable window, LLM summarization at 85%, preamble and last two turns (or 30% of budget) always verbatim (p.5 Algorithm 1; p.6 l.415-416). Elision is free compared with a summarization call, so it should run first.
2. **Plan kept outside history and re-injected every turn.** The plan is never elided or summarized, because it is not in H (p.3 l.125-127; p.22 Fig. 17). This is the cheapest way to make the task survive any amount of compaction. The cost is a small per-turn token overhead.
3. **Stubs that report size and name the cheap alternative.** "[tool output elided: N_LINES / N_CHARS ... Re-read or re-run ...]" (p.23 l.2159-2163). The size tells the model what it lost, and the alternative tells it how to get it back without a special tool.
4. **Harness-side state that survives elision.** Read-before-write state and content hashes live outside H (p.5 l.374-377; p.24 l.2213-2216). Aggressive compaction therefore does not break edit safety. A compactor can drop a read without revoking the right to edit.
5. **Structured, incremental summary prompt.** Fixed headings (Goal, Files touched, Done, Pending, Errors & fixes, Current state, Next step), the previous summary passed in, "UPDATE it: keep still-true facts, drop stale ones" (p.22 Fig. 18). Concrete instruction to keep paths, function names and error messages.
6. **Bound tool output at the source.** Per-tool caps (list 200, grep 100, read 2000 lines, 24k characters), plus error messages that suggest `head`/`sed` (p.24-26). This reduces how often elision is needed.
7. **Streak detection for repeated calls.** Identical-call streaks trigger a one-time reminder, and identical failing streaks end the run early. Denials are excluded (p.6 l.389-394; p.22 l.2145-2146). Repeated identical calls generate repeated bulky observations, so this also limits context growth (my inference).
8. **Budget sweep as the evaluation design.** The core methodological contribution: value of context management is measured as a function of window budget (32k to 128k), not at one setting (p.2 l.60-65; p.7). Any compaction method should be reported across budgets.
9. **Phase-labeled trajectory analysis.** Localize/Reproduce/Fix/Verify (SWE) and Understand/Write/Verify (TB) per turn, with a judge validated against humans (p.12-14; p.28-29; Figs. 8-9). Useful to test whether a compaction change extends runs without changing behavior, which is the paper's own central trajectory claim (p.13 l.1671-1672).

---

## 8. Weaknesses, risks and threats to validity

### 8.1 Paper's own limitations (p.16 l.1858-1877)

- Conditional effects of these specific implementations, not a universally optimal harness. Planning is one prompt-plus-tool mechanism. Context management is one threshold policy with fixed settings. (l.1859-1861)
- Action-space is a bundled change: tool availability, prompts, file-state tracking and post-edit diagnostics move together (l.1862-1864).
- Planning and action space are ablated only at T4/128k, so interactions with budget are untested (l.1865-1867).
- Each setting is run once per task, and TB has 89 tasks, so many TB contrasts are not significant (l.1867-1870).
- Only three Nemotron-3 sizes and one Mistral model; SWE-Bench Verified is Python only; size is an imperfect capability proxy (l.1871-1876).

### 8.2 Threats I found (not stated by the authors)

1. **Tier thresholds confound the staging claim.** T1-T3 act only at B2 = 0.85. T4 elides at B1 = 0.6. So T4's lower cost and peak context versus T1 (and T3) could come from earlier elision, not from staging or from the ordering of M1 before M3 (p.5 l.366-368). The needed controls are elision-at-0.6 alone and summarization-at-0.6 with no staging. Neither was run. The headline "staging before summarization" is therefore not isolated.
2. **Summarizer prompt contradicts the T3 tier.** Fig. 18 asserts "The raw events remain retrievable" (p.22 l.2140-2141). Fig. 19 says the wrapper applies to "T3 and T4" and states "Their raw content is recallable via recall_event" (p.23 l.2164-2168). But T3 has no `recall_event` (p.4 Table 1: "T2 and T4 only"; p.26 l.2336-2337). If the same prompt is used for T3, the summarizer and the task model are told a recovery path exists that does not. This could bias T3 downward and is exactly the comparison behind the T4 claim. The paper does not say whether a T3-specific prompt exists, and no code is linked.
3. **Summarizer is the same model under test, unmeasured.** Summary quality is never evaluated directly (no faithfulness or information-retention metric). Summarization-call token cost is not reported separately, and the paper does not say whether it is inside "cost per task" (p.5 l.319-321).
4. **Prompt caching is absent from the economics.** Cost is tokens times OpenRouter list price (p.6 l.402-404). Elision and summarization rewrite middle history, which on a prefix cache would invalidate the cache from the first changed block onward. Since the T4 "best cost" claim depends on token prices, a cached-input price model could change the ranking. My inference, not tested. Paper has no cache analysis (grep "cach").
5. **Threshold choices not swept.** Only one B1/B2/recent-window setting (0.6/0.85/0.3) was tried, with one summarizer and one elision rule (p.16 l.1861-1862). The best-tier conclusion may not transfer.
6. **Baseline is weak by construction.** T0 has no overflow fallback, so the value of "management" largely measures the absence of any handling (p.5 l.360). A reactive baseline (truncate and continue, or retry after overflow) would give a fairer measure.
7. **Budget scale vs model window.** The budgets are 32k to 128k. The paper's own data show T0 still overflows on 8.7% (SWE) and 12.1% (TB) of tasks at 128k (p.7 l.667-669), so compaction still matters there. Frontier windows are far larger; extrapolation needs the task-length distribution, which is only shown as median turns in the figures.
8. **Recall non-use has an alternative explanation.** Stubs tell the model it can "re-read/re-run" (p.23 l.2161). Since the paper's tasks are repo-local and cheap to re-read, low recall use may reflect a cheaper alternative, not reluctance. The "lossless recall adds machinery models rarely use" claim (abstract (2)) is untested on tasks where re-reading is expensive.
9. **Action-space comparison confounded by Python-only diagnostics.** Post-edit diagnostics run only on Python files (p.6 l.385-386). SWE-Bench is Python-only, and bash edits skip the diagnostic path (p.24 l.2194-2196). The predefined-tool advantage on SWE may partly be diagnostics plus read-before-write, not interface design. The paper acknowledges bundling but not this Python-specific skew.
10. **Multiple-comparison families are underspecified.** "Three comparison families" per benchmark (p.6 l.427-429), but the BH family membership is not given. Pairwise tests across tiers (T2 vs T1, T4 vs T3) are not run at all.
11. **Single-run variance.** Temperature 0 with SGLang serving does not guarantee bit-identical outputs. Non-determinism is not measured.
12. **Terminal-Bench power.** With 89 tasks, one task is 1.1 pp. My estimate, assuming 10-20% of tasks are discordant between two configurations: a paired standard error of roughly 3-6 pp, so 95% intervals of about +/-6-12 pp. Most TB differences in Tables 3-4 are inside that band.
13. **Contamination channel.** Web search is excluded to avoid leaking the upstream PR (p.3 l.137-139). `web_fetch` remains (p.4 Table 1), and bash has network access in principle. Nothing rules out an agent fetching the upstream issue or PR by URL.
14. **Judge with gold leakage.** The failure-stage judge receives the gold-changed files and the gold patch (Fig. 41, p.42 l.4956-4961). That can bias labels toward "file_localization" or "patch_implementation". Human validation covers only 50 diagnoses (p.29 l.2510-2513).
15. **Tool-output truncation is ungated.** The 24k-character cap applies before elision (p.6 l.416-417). It is not ablated, and what happens to the truncated remainder is not stated.
16. **Undefined mechanics.** Not specified: how tokens are counted; what "usable window" means (window minus output reserve?); what "bulky" means; how many events one M3 call summarizes; where recalled content is inserted and whether it is re-elided; whether reasoning text stays in H; whether plan and tool schemas count toward `tokens(H)`. Each is needed to reproduce peak-context numbers.
17. **Figure-only claims.** Peak context (Fig. 5a), summarization counts (Fig. 5b), "seven of eight panels" cost (Fig. 4), overflow curves (Fig. 3), and all trajectory profiles (Figs. 8-9, 32-39) are plots, not tables.
18. **Text errors.** Percentages are used for percentage points (p.10 l.1219, p.12 l.1475, l.1478, l.1484). The 550B bash cost saving is 53% in the text but 52.4% from Table 3 (2.33 to 1.11). p.12 l.1491 is a truncated sentence ("rises from 16.0The Mistral result"); the missing value is 41.4% (Table 10, p.30). Fig. 2's "Memory" box is never described.
19. **Interactions.** Planning effects on TB and the bash-only effects are measured only at T4/128k. The text itself says so (p.16 l.1865-1867).

---

## 9. Coverage

**Opened and read in full:**
- `src/paper/2609.20804.md`: lines 1-5046, pages 1-43, in seven reads (1-700, 701-1400, 1401-2100, 2101-2800, 2801-3500, 3501-4300, 4301-5046). Every page was read.
- `src/paper/2609.20804-abs.md`: all 337 lines (arXiv landing page, abstract, metadata).

**Not opened:** `src/paper/2609.20804.pdf`, `2609.20804-abs.html`. Figures were read only through their captions and the labels embedded in the text extraction. Bar and line values in Figs. 3-9 and 32-39 are not independently verified.

**Searches run (ripgrep/grep over the paper):** cach; subagent; sub-agent; memory; bulky; tokeniz; "token count"; `tokens(`; usable; seed; variance; confidence; bootstrap; hallucinat; GPT-5.5; re-read; "cost of"; summar; recall; max_read_bytes; overflow; Claude; SOTA; state-of-the-art; compaction; handoff; retriev; KV; prefix; github.com; "code (is|will be)"; release; open-source; "available at"; supplementary; anonymous; T3 / tier 3; reasoning; think; and window/budget/context/compact/token over lines 1979-2160 (the appendix prompts). Also recomputed Tables 3, 4, 10, 11, 13 (averages, costs, significance tallies, failure-stage consistency, T2-T1 differences).

**Relevant items not reached:** the arXiv HTML page (`https://arxiv.org/html/2609.20804v1`), which the abstract page links and which may include supplementary material or a code link. I did not use the network.

---

## 10. Follow-ups

1. Check the arXiv HTML version and the linked alphaXiv/CatalyzeX/Hugging Face pages for a code or artifact link. The PDF text has none.
2. Resolve the T3 summarizer-prompt question (threat 2) by checking the code or a T3-specific prompt, if one exists.
3. Cached-price re-costing: rerun Table 3's cost columns with cached-input pricing to see whether T4's cost lead survives. This would need per-turn token counts (not in the paper).
4. The paper's references that are directly about compaction and should get their own explorer pass:
   - Ehrlich and Blackman, "LCM: Lossless context management", arXiv:2605.04050 (lossless context management; directly contrasts with T2/T4 recall, p.16 l.1896).
   - Kang et al., "ACON: Optimizing context compression for long-horizon LLM agents", arXiv:2510.00615 (p.17 l.1908-1910).
   - Wu et al., "ReSum: Unlocking long-horizon search intelligence via context summarization", arXiv:2509.13313 (p.18 l.1950-1952).
   - Packer et al., "MemGPT", arXiv:2310.08560 (p.16 l.1928-1929).
   - Xu et al., "LLM agents are latent context managers", arXiv:2606.30005 (p.18 l.1961-1962).
   - Li et al., "Sculptor: active context management", ICLR 2026 (p.17 l.1913-1915).
   - Zhang et al., "Memory as action", ACL Findings 2026 (p.18 l.1973-1975).
   - Xiao et al., "Efficient streaming language models with attention sinks", arXiv (p.18 l.1959-1960).
   - Jiang et al., "LLMLingua", EMNLP 2023 (p.16 l.1897-1899).
   - Wong et al., "Confucius code agent", arXiv:2512.10398 (long-term memory for harnesses, p.15 l.1804-1805).
5. Harness-interaction papers cited for context: Liu, "More is not always better", arXiv:2605.05716 (the closest factorial design, p.15 l.1817-1818); Mehtiyev and Assunção, arXiv:2604.02547 (p.15 l.1813-1815); Lewis, "Same model, different harness", arXiv:2608.26218 (p.2 l.51).
6. Reanalysis: if per-task outcomes are released, a paired bootstrap on the T2-vs-T1 and T4-vs-T3 contrasts would settle threats 1 and 2 quantitatively.
7. The LLM-judge prompts (Figs. 40-42, p.41-43) are reusable for evaluating a compaction change by its effect on trajectory phases.
