# E16 - Harness² (Google Research, arXiv 2610.14224): how it manages context

Scope: paths are relative to ROOT (`C:\Users\dashi\Documents\daemon-v2\references\compaction`). Code lives in `src/repos/harness2/` (shallow clone, Python), paper in `src/paper/2610.14224.md` (line numbers below refer to that file). Nothing under `src/` was modified.

Short answer: **Harness² has no compaction, summarization, or truncation of the executor's own context.** The executor (OpenCode or Codex) runs as a black box with its own context management, which this clone does not contain. What Harness² does do with context is almost entirely on the *meta* side: how the improver models (editor, composer, selector, experience reflector) receive execution traces, which are clipped mechanically by a renderer, and what persists across tasks in a per-domain library. It is closer to "evidence-as-files plus a persistent library of whole harness trees" than to any compaction design.

Direct answers to the six questions (details in the sections noted):
- **Q1 executor context:** Not managed by Harness². Only always-on prose size (chars), output-token ceiling, optional but unwired `context_window`, and step caps are set. Nothing in `third_party/patches/opencode-compat.diff` touches compaction or context. See §2A, §3.
- **Q2 meta-level traces:** Full evidence is written as files; the only mechanical cuts are per-observation clipping (50,000 chars), tool-input clipping (400 chars in OpenCode), a whole-trajectory tail cut (2,000,000 chars WorkBuddy, 8,000,000 JobBench, none LAB), per-file deliverable caps (LAB 60,000, JobBench 200,000 in one view only), and WorkBuddy-code deliverables shown as names only. The only LLM condensation is the Experience Reflector and the `<notes>`/`<why>` blocks. See §2B, §3, §4.
- **Q3 library:** Append-only, one entry per task per mode, no dedupe, no size bound, no pruning except stream replay. Whole domain library is copied into every proposer session; the agent picks by reading `INDEX.md`. Paper line 1853 ("retained rather than summarised as prose") is true for the harness tree but not for `EXPERIENCE.md`. The paper's line 2762 "compact" idea is future work, not code. `LongTermMEMORY.md` is always-on (code-verified); skills are on-demand, but their name+description index is always-on in the WorkBuddy path. See §5.
- **Q4 subagents:** Delegated to OpenCode's `task` tool; Harness² only validates frontmatter. Returned size is not bounded by Harness². Disabled on LAB. See §3 row 16.
- **Q5 editable compaction:** Not really. An editor can add a plugin hook (`tool.execute.after`, OpenCode) that rewrites tool output, or a Codex command hook on `PreCompact`/`PostCompact` (schema permits these; no shipped example). OpenCode's own compaction is explicitly not injectable (`third_party/jb_runner/harness_baseline_oc/harness.yaml:18`). The only adopted edit I found in the paper's examples that directly shapes context is the Figure 19 watchdog plugin (single run, 72.0 to 100.0). See §7 and §8.
- **Q6 evaluation:** Contrastive probing has no ground truth; the method never imports the judge (verified). Ablations cover library (Table 3), components (Table 6), and library-budget transfer (Figure 7). None ablates context budget, truncation, or always-on size. Most numbers have no per-condition variance. See §6.

---

## 1. What it is

- Harness² (Google Cloud AI Research, Xu et al.; `src/paper/2610.14224.md:1-6`) is a Python framework (`src/repos/harness2/harness2/`, about 110 files; the nine `core/` modules that carry the method total 5,102 lines, counted; plus `third_party/` runner overlays). Maturity: research release, pinned upstream commits (`src/repos/harness2/dependencies/PINNED.md`), tests are workflow-mechanics only (`tests/test_workflow.py`, 229 lines, uses deterministic demo editors).
- Method: harness = 8 editable file components (system prompt, guardrails, memory, skills, tool guidance, scripts, subagents, plugin), `paper:198-200`, with the file-by-file table at `paper:1859-1900` (Table 5). Per task, a contrastive Propose-Probe-Compose step (`paper:238-302`), parallel or sequential recursion (`paper:303-340`), then a harnessing-level update of a per-domain library (`paper:385-411`).
- Executors: OpenCode (pinned upstream checkout fetched by setup, not in this clone; runner overlays in `third_party/wb_runner/` and `third_party/lab_runner/`) and Codex (CLI 0.144.6 under `dependencies/`, not in this clone). The meta-level improver ("editor", "composer", "selector", "reflector") is itself an agentic session run through OpenCode or the `claude` CLI (`harness2/core/proposer.py:210-311`).
- Loop shape: `harness2/core/schedule.py` runs one domain's tasks in stream order (`schedule.py:676-733`); each task: K base rollouts (`recursion.py`), 2K candidate stages (INV and DOM), K composers (parallel, `recursion.py:343-449`) or K chained rounds (sequential, `recursion.py:452-566`), a blind selector (`selection.py:268-357`), then a reflector writes one library entry (`selection.py:402-451`, `schedule.py:555-563`).
- Context is therefore a two-level problem here: the executor's context (outside this repo) and the meta-models' evidence context (inside this repo, as files).

---

## 2. Context pipeline

### 2A. Executor session (one long rollout)

Harness² controls only what is written before the session starts, plus caps; per-turn context assembly is OpenCode/Codex.

Step A1, always-on text is composed once per rollout.
- OpenCode with Jinja (WorkBuddy, `home_dir_jinja`): `compose_prompt` concatenates `systemprompt.md`, `guardrails.md`, `LongTermMEMORY.md`, `tool_descriptions/tool_guidance.md` (in that order, from `OPENCODE_SURFACE.always_on`), then an index of skills (`# AVAILABLE SKILLS`, name plus description), an index of subagents, a helper-script list, and finally the task placeholder `{{ instruction }}` (`src/repos/harness2/harness2/substrate/opencode.py:44-49, 140-170`).
- OpenCode with AGENTS.md (JobBench, `workspace_agents_md`): `compose_agent_body` concatenates system prompt, "# Operating Guardrails", tool guidance, "# Long-Term Memory", and a scripts list (`harness2/benchmarks/jobbench.py:422-446`), written to `AGENTS.md` (`jobbench.py:459-470`), copied into the workspace (`harness2/benchmarks/jb_opencode_runner.py:145-146`).
- LAB: the solver prompt is the assignment verbatim plus workspace paths (`third_party/lab_runner/opencode/run_opencode.py:45-52`, `build_prompt`), with the agent's `steps` set in `opencode.json` by `write_config` (`run_opencode.py:122-126`).

Step A2, always-on size is validated, in characters, at edit time (not at run time).
- Cap 24,000 chars for OpenCode (`substrate/opencode.py:50`, reason string at `:51`: "every token here competes with the agent's own output budget"), 8,000 chars for Codex `AGENTS.md` (`substrate/codex.py:42`, comment at `:43-45` claims silent truncation at 32,768 bytes; that comment is not verified here).
- Enforced in `core/tree.py:344-356`. A failing proposal is retried once with the error text (`recursion.py:176-229`).
- Trigger lines for skills are auto-appended to `guardrails.md` if they fit under the cap (`core/tree.py:192-213`, called from `recursion.py:116`).

Step A3, the task starts and OpenCode/Codex run their own loop. Harness² does not see or edit the per-turn message list. The only in-loop hook it can install is an OpenCode plugin (`plugin/*.ts` copied to `.opencode/plugin` or `.config/opencode/plugin`: `jobbench.py:490-500`, `oc_harness_agent.py` `_PLUGIN_SUBDIR`) and, for Codex, command hooks from `.codex/hooks.json` (`substrate/codex.py:58-66`, validator `core/tree.py:216-251`).

Step A4, tool output enters context inside OpenCode/Codex, not Harness². Harness² later re-renders the recorded stream for the meta-level (§2B). The executor-side tool-output limit, if any, is OpenCode's and is not in this clone (follow-up F1).

Step A5, token counting. Harness² does not count tokens anywhere on the context path. Budgets are characters (`always_on_max`, `obs_trunc`, `max_chars`). Token numbers appear only in reporting: LAB sums `step-finish` token fields (`third_party/lab_runner/opencode/session.py:45-48`), WorkBuddy OpenCode and Codex runners copy usage into metadata (`third_party/wb_runner/agents/oc_agent.py:265-267`, `codex_agent.py:210-212`), and Codex trajectories print per-turn `tokens in/cached/out/reasoning` (`harness2/substrate/codex.py:436-441`).

Step A6, what triggers compaction. Nothing in Harness² triggers it. Two knobs exist but are not wired by any shipped config:
- `context_window` is passed to OpenCode as the provider model's `limit.context`, with the code comment "OpenCode reads the compaction threshold off the model's declared context limit" (`third_party/wb_runner/agents/oc_agent.py:71-72, 183-185`). The `codex` runner writes `model_context_window` (`third_party/wb_runner/agents/codex_agent.py:56-57, 112-113`). `grep` over the repo finds no YAML or Python that sets `context_window` (`third_party/wb_runner/configs/harnesses/*/_defaults.yaml` and `versions/*.yaml` have no such key).
- `context_compact_pct` is read into `self._compact_pct` in `oc_agent.py:73-74` and never used (dead). `codex_agent.py:58` discards it.
- The JobBench baseline manifest says it outright: `c2 context_policy: NOT injectable — OpenCode owns context assembly/compaction.` (`third_party/jb_runner/harness_baseline_oc/harness.yaml:18`).

Step A7, overflow and provider errors. No context-overflow handling exists (no matches for "context length", "overflow", "prompt is too" in harness2 or third_party). A rollout whose capture stream ends on a provider error object and delivered nothing is recorded as a judge failure (`None`), not as a zero (`harness2/benchmarks/workbuddy.py:966-992`). LAB continues the same OpenCode session with a nudge up to `--max-continue` times (default 2) when `DONE` was not returned and tool calls happened (`run_opencode.py:288-300`, flag at `:367`, nudge text at `:38-41`).

Step A8, end of rollout limits:
- OpenCode output-token ceiling `OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX = 64000` (`substrate/opencode.py:91, 283-284`; LAB comment at `run_opencode.py:34-35` says the thinking budget used to truncate turns).
- Step cap: LAB `--max-turns` default 200 is written as the agent's `steps` in `opencode.json` (`run_opencode.py:365, 122-126`). JobBench: `AGENT_STEPS` env, optional (`jb_opencode_runner.py:92, 178-181`). WorkBuddy: `OPENCODE_MAX_TURNS: null` with the comment that OpenCode "cannot enforce it" (`third_party/wb_runner/configs/harnesses/opencode/_defaults.yaml:15-19`). The paper's "capped at 200 model turns" (`paper:1839-1841`) therefore holds for LAB only.
- Wall clock: 3,600 s default (`harness2/benchmarks/lab.py:530`, `jb_opencode_runner.py` `TIMEOUT_PER_TASK`).

### 2B. Meta-level improver session (one stage)

This is where Harness² actually handles long traces. Walk one parallel stage (`recursion.py:343-449`) or one sequential round (`recursion.py:452-566`).

Step B1, evidence tree is written to disk, untruncated except as listed in §3 (`harness2/core/context.py:105-188`, called from `recursion.py:155-164` via `_run_stage`):
- `context/task.md` = `adapter.task_prompt(task_id)` (`context.py:131`). LAB caps it at 12,000 chars (`harness2/benchmarks/lab.py:559, 578`).
- `context/source/` = copied task files minus leak globs (`context.py:191-216`).
- `context/rollouts/<label>.md` = `adapter.trajectory(run_dir, obs_trunc=trunc)` for every base rollout (`context.py:145-150, 219-230`).
- `context/deliverables/<label>/` = per-file text from `deliverable_files`, or names only for WorkBuddy-code (`context.py:232-287`, `workbuddy.py:666`).
- `context/harness/` = the tree being edited (`context.py:153-156`).
- `context/pool/<label>/` (sequential and aggregator stages only) = each pool candidate's harness, `harness.diff` against the current tree, `rollout.md`, `produced.md` (`context.py:290-334`).
- `context/library/` = the whole domain library directory, copied wholesale (`context.py:160-165`).
- `context/decisions/<label>.md` = prior stages' `<notes>` text (`context.py:133-136`).
- Then `assert_no_leak_paths` and `assert_no_grader_verdicts` tripwires (`context.py:167-169, 399-518`).

Step B2, the prompt is a pointer, not the evidence (`context.py:521-546`, quoted in §4). `mission()` lists only what exists (`ContextTree.layout`, `context.py:59-102`).

Step B3, `Proposer.call` copies the whole tree into a temp dir per attempt (`proposer.py:157-160`), writes `MISSION.md`, and runs OpenCode (or `claude -p`) with `opencode.json` `agent.build.steps = 120` (`proposer.py:253-291`, `spec.py:43`) and a 3,600 s timeout (`spec.py:44`). For the `claude` CLI channel the system text is passed as an argument, and moved into stdin only if it exceeds `SYSTEM_ARG_MAX = 120_000` chars (`proposer.py:39, 224-232`). For the OpenCode channel the system text is prepended to `MISSION.md` (`proposer.py:253-256`). The mission is always a file pointer.

Step B4, the meta-model edits `context/harness/` in place. The result is harvested back (`proposer.py:178-181, 313-325`), parsed (`recursion.py:211-224`), validated (`recursion.py:226-229`, `core/tree.py:336-390`, `adapter.validate_tree`), and a rejection is fed back once as text (`recursion.py:182-185`). The `<notes>` block is the only prose kept (`recursion.py:230-239`; if absent, the entire reply text becomes the notes, untruncated).

Step B5, fallback. Two failed attempts make the stage inherit the current tree (`recursion.py:242-251`, `fell_back`).

Step B6, selection (`selection.py:268-357`). Final candidates' deliverables are rendered whole per candidate with a header saying "COMPLETE -- nothing trimmed" (`selection.py:212-218`); the selector reads `context/candidates/<id>.md` and writes `<why>` capped to 2,000 chars (`selection.py:341-342`).

Step B7, reflection (`selection.py:402-451`). The reflector gets the full evidence tree again (`selection.py:418-430`), the adopted harness and base harness, and the stage notes. Its output is parsed line by line into `cue`, `lesson`, `evidence`, `confidence` (`selection.py:487-503`). Only the `<edits>` block is kept verbatim (`selection.py:487-489, 502-503`).

Step B8, library write (`schedule.py:555-563`, `library.py:106-152`): one entry per task if `has_experience` (cue, lesson, evidence all non-empty, `library.py:43-47`). `INDEX.md` is regenerated from disk (`library.py:154-181`).

What a long improvement session looks like: as K and the number of rounds grow, the composer's evidence grows linearly (sequential mode: all earlier rounds' candidates and rollouts stay in `pool/`, `recursion.py:476-477, 530-533, 561`; all stage notes accumulate in `decisions`, `recursion.py:507-509, 554`). Nothing measures or bounds the total. `ContextTree` has no size field (`context.py:43-58`). The meta-agent's own window is the only limit; it is told to read everything: "inspect each at least once before deciding" (`context.py:539-545`).

---

## 3. Mechanism inventory

Columns: name · what it does · trigger · kept verbatim / summarized / dropped · where dropped material goes · prompt-cache effect · citation. "Cache" = prompt-cache effect; none of the rows is designed for it unless noted.

| # | Mechanism | What it does | Trigger | Verbatim / summarized / dropped | Where the dropped part goes | Cache effect | Citation |
|---|---|---|---|---|---|---|---|
| 1 | Always-on size cap | Validates total always-on prose at edit time | Each proposed tree | Verbatim; over-cap proposals rejected | Not stored; proposal rejected | Stable prefix only | `substrate/opencode.py:50-51`; `core/tree.py:344-356`; `substrate/codex.py:42-45` (8,000 chars) |
| 2 | Always-on composition order | Concatenates memory, guardrails, tool guidance into one prompt or AGENTS.md; skill and subagent indexes after | Each rollout install | Verbatim | n/a | Stable order, no cache markers | `substrate/opencode.py:140-170`; `benchmarks/jobbench.py:422-446` |
| 3 | Skill index in always-on prose (WorkBuddy path) | Lists every skill by name and description | Each rollout | Description text verbatim (first 600 chars of SKILL.md frontmatter scanned) | Skill body stays on disk, loaded on demand | Index is always-on | `substrate/opencode.py:127-129, 151-155`; `core/tree.py:203, 271` |
| 4 | Auto trigger lines | Appends a "when X, load skill Y" line to guardrails if it fits | Each accepted tree | Verbatim line added | n/a | Adds always-on tokens | `core/tree.py:192-213` |
| 5 | Executor-side tool-output limit | Not in this repo. Depends on OpenCode/Codex | Every tool call | Unknown | Unknown | Unknown | Not in clone (F1) |
| 6 | Per-observation clip, meta view | Clips each tool output, assistant text, and reasoning block to `obs_trunc` chars, head kept, marker appended | Rendering a trajectory for a meta-model | Head kept; tail dropped with marker "…(+N chars — render truncation)" | Original stream file in run dir (`opencode_session.jsonl` / `oc-output.txt` / `codex_session.jsonl`) is kept on disk, not shown to meta-model | None | `substrate/opencode.py:323-331, 370, 386-388`; `substrate/codex.py:231-240, 306-322`; `core/spec.py:148, 163-167`; `config.py:156` (JB 50,000); `benchmarks/workbuddy.py:665`; `benchmarks/lab.py:494` |
| 7 | Tool-input clip, meta view | Clips JSON of each tool call's input (bash commands, file-write contents) to 400 chars (OpenCode) or 2,000 (Codex) | Same | Head kept | Same raw stream | None | `substrate/opencode.py:301, 340, 384`; `substrate/codex.py:201, 386` |
| 8 | Error clip | Error message in `[ERROR]` lines clipped to 300 chars | Same | Head kept | Raw stream | None | `substrate/opencode.py:356-364` |
| 9 | Whole-trajectory tail cut | Cuts the rendered trajectory at `max_chars` and appends the same marker | Rendering | Tail dropped | Raw stream | None | `substrate/opencode.py:392-394`; `benchmarks/workbuddy.py:56, 872` (2,000,000 chars); `benchmarks/jobbench.py:880` (8,000,000); `benchmarks/lab.py:766` (10**9, effectively none) |
| 10 | Deliverable per-file cap, LAB | Extracted deliverable text capped per file | Deliverable extraction | Head kept, marker | Original file on disk (`raw/` not copied for LAB) | None | `config.py:136` (`LAB_DELIV_CAP = 60000`); `benchmarks/lab.py:339, 357-358, 768-790` |
| 11 | Deliverable per-file cap, JobBench | Flat rendering truncated at 200,000 chars per file; per-file dict is not | `deliverable_text` (selector view, flat) vs `deliverable_files` (proposer per-file) | Flat: head kept, marker; per-file: full | Original file on disk | None | `benchmarks/jobbench.py:525, 929-939` |
| 12 | Names-only deliverables | WorkBuddy-code proposers see file names, not contents | Config `proposer_deliverables="names"` | Contents withheld deliberately (anti-leak, not budget) | Not shown | None | `benchmarks/workbuddy.py:666`; `core/context.py:144, 233-238, 351-375` |
| 13 | LAB task prompt cap | Task instructions truncated for proposer and selector (solver gets full text) | `task_prompt()` call | Head kept | Not shown to meta-model | None | `benchmarks/lab.py:559, 578` vs solver `third_party/lab_runner/opencode/run_opencode.py:45-52` |
| 14 | Pool history (sequential) | Every earlier round's candidate diffs, rollouts, deliverables kept in context for each new round | Sequential mode | Verbatim, uncapped | Stays on disk in `pool/` | None | `core/recursion.py:476-477, 530-533, 561-562`; `core/context.py:290-334` |
| 15 | Stage notes as decisions | Each stage's `<notes>` (or full reply if no tag) passed verbatim to later stages | Every compose/aggregate/sequential stage | Verbatim, uncapped (only `Stage.to_dict` error is cut to 400 chars, and that is a log) | `decisions/<label>.md` | None | `core/recursion.py:230-239, 425, 507-509, 554`; `core/context.py:133-136` |
| 16 | Subagents (OpenCode `task` tool) | Each subagent runs in its own OpenCode context; parent sees its final answer only | Model invokes `task` | Subagent output not bounded by Harness² | Subagent transcript in OpenCode session | Separate context, so no parent cache effect | `core/tree.py:301-314` (frontmatter only); `benchmarks/workbuddy.py:664`, `benchmarks/jobbench.py:519` (on for oc), `benchmarks/lab.py:491` (off); `benchmarks/jobbench.py:449-455` (`mode: subagent` injected) |
| 17 | Skills on demand | SKILL.md loaded when invoked via skill tool | Model invokes skill | Verbatim body | Disk | Body not in prefix until invoked | `substrate/opencode.py:52-61`; `core/tree.py:267-298` |
| 18 | Scripts | Run via bash; stdout becomes a tool observation (then clipped per row 6) | Model runs them | n/a | n/a | n/a | `substrate/opencode.py:162-168`; `benchmarks/jobbench.py:439-445` |
| 19 | Plugin, `tool.execute.after` | In-loop middleware that can append to or rewrite a tool's output | Every tool call | Can transform output; the paper's example appends a watchdog warning after 25 calls with no artifact | Plugin file on disk | Changes tool-result bytes in prefix | `plugin` README `third_party/jb_runner/harness_baseline_oc/plugin/README.md:8-24`; paper Figure 19 (`paper:2743-2748`); prompt text `core/prompts.py:142-144` |
| 20 | Codex lifecycle hooks | Command hooks on PreToolUse/PostToolUse, PreCompact, PostCompact, etc. | Event | n/a | n/a | n/a | `substrate/codex.py:53-66, 74`; `core/tree.py:216-251` (shape check only; no shipped PreCompact hook) |
| 21 | LAB continuation nudge | Same session reprompted with NUDGE up to 2 times | No `DONE` and tool calls seen | Session keeps prior context; nudge text added | Session transcript | Same session, cache-friendly by construction | `third_party/lab_runner/opencode/run_opencode.py:38-41, 288-300, 367` |
| 22 | Output-token ceiling | Caps executor output tokens at 64,000 | Every executor call | n/a | n/a | n/a | `substrate/opencode.py:91, 283-284`; `install.py:179-181` (solver 64,000, judge 16,384) |
| 23 | Step cap | LAB 200 steps; JobBench optional; WorkBuddy none | Session | Session stops | Transcript | n/a | `run_opencode.py:365, 122-126`; `jb_opencode_runner.py:92, 178-181`; `_defaults.yaml:15-19` |
| 24 | `context_window` override | Sets provider limit (OpenCode) or `model_context_window` (Codex) | Only if passed in harness config | n/a (unused) | n/a | Would change compaction threshold per code comment | `third_party/wb_runner/agents/oc_agent.py:183-185`; `codex_agent.py:112-113` |
| 25 | `context_compact_pct` | Parsed and dropped | n/a | n/a (dead) | n/a | n/a | `oc_agent.py:73-74`; `codex_agent.py:58` |
| 26 | WorkBuddy proxy: cache_control drop and thought-signature reinjection | Strips client `cache_control` on the a2o route; re-attaches Gemini thought signatures to outgoing assistant messages (store capped at 4,096 entries) | Request path, a2o and passthrough | Message content changed on the wire | In-memory `OrderedDict` | Directly changes prompt-cache breakpoints on the a2o route (comment at `third_party/patches/workbuddy-bench-runtime.diff:458-460`) | `third_party/patches/workbuddy-bench-runtime.diff:234-300, 458-461` |
| 27 | Meta-level reply cache | Content-addressed cache of improver replies keyed by mission, system and full evidence tree | Each proposer call | Reply stored verbatim | `audit_dir` (`*.response.md`, `*.mission.md`, `*.meta.json`) | None (cache of outputs, not prompts) | `core/proposer.py:143-147, 327-338, 362-388, 507-534` |
| 28 | Per-stage fallback | Stage inherits the base tree after two invalid attempts | Repeated invalid output | Base retained | Recorded as `fell_back` | n/a | `core/recursion.py:242-251`, `:41-56` |
| 29 | Blind selection | Candidates renamed A..Z (seeded shuffle); selector cannot see harness or score | Each mode | Deliverables verbatim, untrimmed (except JobBench 200k and LAB 60k per file) | `selection/<mode><k>/candidates/<id>.md` | None | `core/selection.py:71-76, 183-219, 268-357`; `core/prompts.py:66-76` |
| 30 | Library entry | One entry per adopted task: full harness tree and `EXPERIENCE.md` | `has_experience` true | Harness verbatim; experience is LLM prose, `why` cut to 2,000 chars, experience fields one line each | Persistent, `library/<mode>/<domain>/harnesses/<task>/` | None | `core/library.py:106-152`; `core/selection.py:342, 487-503` |
| 31 | Library index | `INDEX.md` lists every entry (cue, components, always-on char count) | Each add or forget | Verbatim census | `INDEX.md` | None | `core/library.py:154-203` |
| 32 | Library copy to proposers | Whole domain library directory copied into each proposer session | Every stage | Verbatim, uncapped | Disk | None | `core/context.py:160-165`; `core/library.py:79-81` |
| 33 | Library per-stream replay guard | Keeps only entries from earlier tasks in the stream; later entries removed | Each task in a domain | Removal (not compaction) | Deleted | None | `core/library.py:90-104`; `core/schedule.py:698-701` |
| 34 | Experience reflector | LLM condenses the improvement record into `<edits>` and `<experience>` | After selection | Condensed; `<edits>` verbatim | `edits.md`, `EXPERIENCE.md` | None | `core/selection.py:402-505`; `core/prompts.py:1105-1163` |
| 35 | Selector `why` | LLM rationale capped at 6 lines (prompt) and 2,000 chars (code) | After selection | Cut to 2,000 chars | `selection.json` | None | `core/prompts.py:1095-1100`; `core/selection.py:341-342` |
| 36 | Tripwires | Refuse context trees containing grader verdict markers or answer-key paths | Build time and harness save | Blocks write | n/a | None | `core/context.py:399-518`; `core/spec.py` leak globs (e.g. `benchmarks/jobbench.py:518`) |
| 37 | Prompt-field guard | Refuses benchmark-prompt fields containing "benchmark", "evaluation", "grader", "rubric", "score" | Construction | n/a | n/a | None | `core/spec.py:111-126` |
| 38 | Persistent memory (LongTermMEMORY.md) | Always-on durable domain facts (empty in JobBench baseline) | Every call | Verbatim | Edited by the meta-model | Always-on | `substrate/opencode.py:44-49`; `third_party/jb_runner/harness_baseline_oc/LongTermMEMORY.md` |

---

## 4. Prompts

All quotations are verbatim from the code (`src/repos/harness2/harness2/core/prompts.py`, `context.py`, `selection.py`, `recursion.py`) unless marked "excerpt". The paper's Appendix H (`paper:2773-3220`) prints the same prompts for the benchmark-independent parts.

### 4.1 Experience Reflector (the only summarization prompt on the meta side), full

Source: `core/prompts.py:1105-1163`, function `experience(bp)`. Benchmark-specific `_work` and `_lens` blocks are omitted (they are inserted between the intro and the first section). `ANSWER_FREE` and `EVIDENCE_BOUNDARY` are shared text (`prompts.py:38-63`; the paper's Prompt 1 carries the same text at `paper:2864-2873`).

> You are reading the complete record of one improvement round: a base harness, the edits proposed against it, the executions those edited harnesses produced, and which output was finally submitted. Write two things for a library that future work in this area reads before it makes its own edits.
>
> # THE ADOPTED CANDIDATE IS NOT THE ONLY EVIDENCE
>
> Selection compared DELIVERABLES with the harnesses hidden, so the choice says which output read best -- not which edit worked. Treat every candidate as evidence. An edit that appeared only in a rejected candidate may still be the one that changed behavior for the better, and an edit inside the adopted candidate may have contributed nothing to why it was adopted. Read the trajectories, not the verdict.
>
> # WHAT EACH EDIT DID
>
> Diff every candidate harness against `context/base_harness/`. For each component any candidate changed, write one row: the component, what the edit actually changed, the observed difference in execution it produced, and a verdict.
>
> Verdicts are `helped`, `hurt`, `no observed effect` and `confounded`. Use `confounded` -- and prefer it -- whenever a candidate changed several components at once and no execution isolates one of them, or when a single rollout is all that stands behind the difference. A confounded row is a useful record; an invented attribution poisons the library for every later task. Cite the run and the point in the trajectory where behavior diverges. If two candidates changed the same component in different ways, say which forms were tried and what each produced.
>
> # THE ONE LESSON THAT TRANSFERS
>
> Now write at most one durable entry, and only if the edit rows support it.
>
> The `cue` describes the SHAPE OF SITUATION the lesson applies to, so it can fire on a different matter. Not this task's facts -- the pattern. The `lesson` is the operation to perform on a harness, stated so it can be applied and checked, and it must name the component it concerns.
>
> Too generic is useless ('be thorough'); too specific never fires again ('the fee rose to 250 on Jan 1'). Aim between: 'when an instrument performs several sequential acts and one of them terminates the actor's own authority, order them so the terminating act comes last'.
>
> The `evidence` field cites the edit rows the lesson rests on. A lesson resting only on `confounded` rows is a guess: narrow it to what the record does show, or decline. Adoption alone never establishes that an edit helped or will transfer. If the record shows no concrete, reusable execution contrast, write the single line NO_ENTRY in place of the <experience> block -- the edit rows are still worth writing.
>
> # OUTPUT FORMAT
>
> <edits>
> component: <name as it appears in the harness tree>
> candidates: <the labels that carried this edit>
> change: <what the edit did>
> observed: <the execution difference, and where you saw it>
> verdict: <helped|hurt|no observed effect|confounded>
> (repeat these five lines for each changed component)
> </edits>
>
> <experience>
> cue: <the shape of situation this applies to>
> lesson: <the transferable operation, naming the component>
> evidence: <the edit rows this rests on, and the execution contrast>
> confidence: <high|medium|low, and why>
> </experience>

Mission wrapper around it (`core/selection.py:454-476`, excerpt, the `WHAT HAPPENED` block that carries the selector's `why` into the reflector):

> # WHAT HAPPENED
>
> Harness {sel.chosen_label} was adopted. The selection reasoning was: [selector's <why> text, up to 2,000 chars] context/adoption.json maps any anonymous IDs in that reasoning to rollout labels. Compare context/harness/ with context/base_harness/ and the candidates in context/pool/. Read the decisions and execution contrasts before writing.

Parser (`core/selection.py:487-503`). Only single-line `key: value` fields are kept, and only for keys `cue`, `lesson`, `evidence`, `confidence`. Continuation lines are dropped. An entry is accepted only if `cue`, `lesson` and `evidence` are all non-empty.

### 4.2 Stage notes, the compression that feeds later composers (verbatim)

Parallel aggregator (`core/prompts.py:953-959`), and the same format appears in the sequential composer through `aggregate(k=1)`:

> # NOTES FORMAT
>
> In your single `<notes>` block, one line per decision, in this exact shape:
>
>     kept|revised|dropped -> <which edit> -> <the trajectory moment or base-set pattern that decided it, with counts where sets are involved, e.g. 'failed in (𝑘−1)/𝑘base rollouts'>
>
> A decision without evidence attached is a decision the next reader cannot audit.

Editor reply instruction (`core/prompts.py:190-194`, shared text for OpenCode surface, identical in paper Prompt 1):

> Then reply with ONE `<notes>` block and nothing else: for each change, the moment in a trajectory that motivated it. The notes are read by a person, not applied by a machine.

These notes are the only prose record of the editor's reasoning carried to later composers (`decisions`, `core/context.py:133-136`). If the tag is missing, the whole reply is used (`core/recursion.py:239`).

### 4.3 Selector output format (verbatim, the 6-line cap)

`core/prompts.py:1095-1101`, function `select()`:

> # OUTPUT FORMAT
>
> First the reasoning, then the choice as the very last thing:
>
> <why>
> At most 6 lines. Name the criterion that decided it, and the closest runner-up with the specific thing that cost it the pick. If you rejected a candidate on CONFORMANCE, say which field, column or section.
> </why>
>
> ```choice
> <the id of the single candidate to submit>
> ```

The code cuts `why` at 2,000 characters (`core/selection.py:342`), so the prompt's "6 lines" is not enforced by code.

### 4.4 Evidence pointer (the mission text the meta-model actually receives, verbatim)

`core/context.py:521-546`:

> Every trajectory EVENT is present: the trajectory was not clipped to fit this mission. An individual observation may contain an explicit renderer-truncation marker; that marker is ours, not behavior by the solver. Do not diagnose it as a solver failure.
>
> Read `task.md` and the current harness first. Inventory every available rollout or candidate and inspect each at least once before deciding. For a candidate, compare what changed from its editing baseline, what behavior changed in its rollout, what improved, and what regressed or remained unresolved. Then deep-read the evidence relevant to any edit. Cite the specific trajectory moment behind every change; one you cannot trace to a moment is speculation.

Note the first paragraph is only partly true: events are present, but observations and tool inputs are clipped (rows 6 to 8 in §3).

### 4.5 Candidate-file header in selection (verbatim, the "untrimmed" claim)

`core/selection.py:212-216`:

> <!-- candidate {anon}: {len(text):,} chars, {lines:,} lines. COMPLETE -- nothing trimmed. Navigate with grep/offsets; evaluating a candidate means opening the part that determines whether it works.

Contradicted for JobBench (flat view clipped at 200,000 chars per file, `benchmarks/jobbench.py:929-931`, used by `deliverable_text`) and LAB (60,000 per file, `config.py:136`).

### 4.6 Withheld-contents note (verbatim, anti-leak, not budget)

`core/context.py:351-361`, shown when `proposer_deliverables="names"` (WorkBuddy-code):

> CONTENTS ARE WITHHELD ON THIS PATH, DELIBERATELY. You are shown WHICH files the rollout produced and not what is inside them. This is not an oversight and not a size budget: on this benchmark the extracted-deliverable tree lives inside the same trial directory as the grader's own output, so serving file bodies here once served the grader's pass rate and failed-check names along with them. Reason about the work from the TRAJECTORY -- what was attempted, what was observed, what the run did with what it saw -- and from the file set itself, which is evidence in its own right: the task names the artifacts it expects, so a missing or misnamed file is a finding. Do not ask for the contents and do not infer that an unlisted file is empty.

### 4.7 Tiered-prompt text for JobBench (verbatim, conflicts with code)

`core/prompts.py:727-730`, `_tts_aggregate` (used when `prompt_pack == "tts"`, which JobBench sets at `benchmarks/jobbench.py:146`):

> context/rollouts/<label>.md   FULL trajectories, untruncated

But JobBench's `obs_trunc` is 50,000 chars per observation (`config.py:156`, `benchmarks/jobbench.py:520`), and the full rendered trajectory is capped at 8,000,000 chars (`benchmarks/jobbench.py:880`). The prompt's "untruncated" is therefore false at the observation level.

### 4.8 Plugin shape the editor is told to use for context (verbatim excerpt)

`core/prompts.py:140-144`, inside the surface block of the OpenCode prompts (the same shape is listed in paper Appendix H, `paper:2917-2919`):

> The recurring shapes: trimming noisy or oversized tool output so it stops crowding context; appending a targeted hint after an error signature that keeps recurring; capping or steering a tool that runs away; and verifying a write immediately after it happens.

### 4.9 The cost-of-always-on paragraph (verbatim, prompt claim, no measurement)

`core/prompts.py:129-132`, same text as paper `paper:2906-2909`:

> ALWAYS-ON PROSE IS THE EXPENSIVE OPTION. Every word of it is in context on every run, competing with the agent's own output budget -- and the most costly failure on this work is a run that reasons until the budget is gone and produces nothing. Adding prose makes that MORE likely, not less. An on-demand component costs nothing until the moment it is invoked.

### 4.10 Sequential composer evidence paragraph (excerpt, verbatim)

`core/prompts.py:975-978`:

> The rollouts under the unmodified harness (the shared evidence, which does not change between rounds), this round's INV and DOM candidates with their rollouts, and every earlier round's candidates, checkpoints and trajectories. The previous checkpoint's own rollout is this round's on-policy evidence: it shows what the harness you are editing actually does.

This is the explicit statement that history accumulates uncompressed across rounds.

### 4.11 Paper prompts (Appendix H) that were not in the code excerpts

Paper Prompt 1 and 2 (`paper:2789-2963`) contain the editor's "HOW TO DECIDE WHAT TO CHANGE" block (`paper:2851-2863`), which includes "Every edit must trace to a moment in a trajectory ... costs context for nothing" (same text as `core/prompts.py:860-863`). No prompt in the paper or code asks any model to summarize a trajectory for the executor.


---

## 5. Data structures and persistence

Executor side (outside Harness²):
- The executor's own transcript and any compaction state live inside OpenCode or Codex. This clone does not contain them (follow-up F1).
- Raw event streams are kept per rollout and are the only faithful record: LAB `opencode_session.jsonl` (read via `harness2/benchmarks/lab.py:760-766`), WorkBuddy `agent/oc-output.txt` or `codex-output.jsonl` (`harness2/benchmarks/workbuddy.py:863-865`), JobBench `files[0]` in the trajectory directory (`harness2/benchmarks/jobbench.py:869-880`).
- Harness² never gives the executor access to these files. No in-session retrieval of old material exists.
- Recoverable after "compaction": not applicable, since none happens. The raw stream is complete. The rendered view (`context/rollouts/<label>.md`) is lossy (§3 rows 6-9).

Meta side (all on disk; nothing is compacted):
- Per stage, `context/<label>/` holds `task.md`, `source/`, `rollouts/`, `deliverables/`, `harness/`, `pool/`, `library/`, `decisions/` (`harness2/core/context.py:131-188`). The tree is rebuilt for every stage (`context.py:126-127`, `shutil.rmtree(dest)`), so each stage gets a fresh snapshot.
- Deliverables: per-file `.txt` plus `raw/` binaries for WorkBuddy-office, and `images/` up to 8 (`context.py:248-287`, `workbuddy.py:886-891`, `lab.py:810-820`).
- Candidate harness diffs: `pool/<label>/harness.diff`, a unified diff against the current tree (`context.py:308-318`).
- Selection: `selection/<mode><k>/selection.json` (`selection.py:255-265`) and anonymized, untrimmed `candidates/<id>.md` (`selection.py:183-219`).
- Reflection: full evidence tree plus a `base_harness/` copy and `adoption.json` (`selection.py:416-445`), then `edits.md` (`selection.py:487-489`).
- Every meta call's `mission`, `system`, `response` and `meta.json` in `audit_dir` (`harness2/core/proposer.py:327-388`). Replies are reused by content hash (`proposer.py:143-147, 507-534`).
- Schedule summary merged under a file lock (`harness2/core/schedule.py:289-326`).
- Budget ledger counts R = 4k rollouts and P = 3k stages (`harness2/core/ledger.py:1-36`). Accounting only.

Library (persistent across tasks; `harness2/core/library.py`):
- Root `runs/<bench>/library/k<k>-<variant>/<mode>/<domain>/` (`library.py:15-24, 215-222`; `harness2/cli/_common.py:76-88`). Modes `agg` and `seq` keep separate libraries (`schedule.py:686-689`; `_resolve_libraries` at `schedule.py:332-346` refuses a shared one).
- Per entry: `harnesses/<task>/harness/<rel>` is the full adopted tree, written with `stubs=False` (`library.py:124-128`). `harnesses/<task>/EXPERIENCE.md` holds a header, `adopted`, a `components` census, `## Why this was chosen` (the selector's `why`, up to 2,000 chars), `## What each edit did` (the `<edits>` block verbatim), and `## Transferable lesson` (cue, lesson, evidence, confidence, one line each) (`library.py:130-150`).
- `INDEX.md` has a header sentence plus one section per entry: harness path, census, why path, cue (`library.py:154-181`).
- Retrieval is not implemented as a function. The proposer gets the whole directory (`context.py:160-165`) and is told "browse INDEX.md first, then open what looks relevant" (`context.py:97-101`).
- Recoverability: harness trees are verbatim. They are removed only by stream replay (`retain`, `library.py:101-104`; `schedule.py:700-701`) or an explicit `forget`. Experience text is LLM prose. The reflector's input (the full improvement record) is not stored in the library, only its output (`selection.py:446-451`). The record stays in `reflection/<mode><k>/` for that run.
- Restore after interruption: `_restore_libraries` replays a saved selection into the library (`schedule.py:201-236`).

## 6. Claims and evidence (rated strong / weak / none)

Rating scale used here. **Strong**: code verifies the mechanism, or the paper reports replicated numbers (three shuffled streams, SDs) with the same judge across methods. **Weak**: a single run, a retrospective re-run, a figure without variance, or one benchmark or executor. **None**: no measurement in the paper or code.

| # | Claim | Where stated | Evidence in source | Rating |
|---|---|---|---|---|
| 1 | One step gives up to +11.5 (WorkBuddy, GLM-5 OpenCode), +4.5 (JobBench), +11.8 pp (LAB Partial) | `paper:6-22`; Tables 1-2 (`paper:~440-745`) | Three streams, means and SDs for base rows, same benchmark verifier and LLM judges across methods (`paper:423-424`, `paper:1792-1796`). Deltas carry no SD. Historical runs may differ (`dependencies/PINNED.md`, last paragraph) | Strong (within setup) |
| 2 | Harness² exceeds baselines on WB Avg and JB Score in all four configs | `paper:691-692` | Several gaps sit inside one SD, e.g. Gemini/OpenCode/Code: Harness² 76.5 (1.3) vs Meta-Harness 75.5 (1.7) (Table 1) | Weak |
| 3 | Gains grow with task-level budget k (Figure 5) | `paper:883-890` | Two WB domains, one curve each, no SD in the figure text | Weak |
| 4 | Library helps: removing it costs 3.1 (WB) and 1.8 (JB) | Table 3; text `paper:989-992` | One run per ablation at k=1; no SD reported | Weak |
| 5 | A library built at k=5 gives +0.9 / +4.4 / +5.1 on Code / Web / Office. Direct editing without library drops Code 73.4 to 63.2 and Web 69.9 to 65.0 | Figure 7 left, `paper:995-1064` | Single library per arm; figure values read from text extraction; the authors call the test retrospective (`paper:1072`) | Weak |
| 6 | Library transfers across benchmarks (JB to WB: +0.6 / +0.5 / +2.9) | Figure 7 right, `paper:1065-1071` | One direction, one run | Weak |
| 7 | Excluding a task's own library entry still gives +1.9 (WB) and +1.7 (JB) | Figure 11, `paper:2093-2108` | The paper itself says "Repeated execution may also contribute" (`paper:2093-2108`) | Weak |
| 8 | Components matter: removing skills costs 5.3 on average, scripts 3.7, prompts 1.5 | Table 6, `paper:1981-1985` | Ablation of the already-improved harness; one executor; WB only; no SD | Weak |
| 9 | Pareto frontier in compute vs gain (Figure 6) | `paper:938-975` | Few points; includes improvement cost; no variance | Weak |
| 10 | Tool-error rate falls on all three benchmarks (WB 0.8 to 0.5 %, JB 14.4 to 9.1 %, LAB 2.0 to 1.6 %) | Table 7, `paper:2138-2168` | One executor, one config; the error definition is not in the clone | Weak |
| 11 | Same model as executor and editor works, five models (Figure 8) | `paper:1074-1080` | Single run per cell (not stated otherwise) | Weak |
| 12 | Harness transfers to other executors (GLM-5 +17.3 on Code; Gemini 3.7 Flash +0.3) | Figure 12, `paper:2117-2137` | Single harness, large variance across executors | Weak |
| 13 | Refined harness beats production harnesses (Claude Code, Codex, CodeBuddy) | Figure 13, `paper:2169-2177` | One config, one executor | Weak |
| 14 | Watchdog plugin + subagent + memory lift a JobBench task 72.0 to 100.0 (Figure 19) | `paper:2743-2748` | One task, one run, eight components edited at once | Weak |
| 15 | "Executable components are retained rather than summarised as prose" | `paper:1853` | Harness trees copied verbatim (`library.py:124-128`). `EXPERIENCE.md` is LLM prose (`selection.py:487-505`). True for components only | Strong for components; the blanket wording overstates |
| 16 | Only 2-10 % of modified files keep at least half their lines from a library entry; provenance in 22 % (LAB, WB-office) and 47 % (JobBench) | Figure 10, `paper:2066-2069` | The containment measure has no code in the clone (no match for "containment") | None (not reproducible here) |
| 17 | Skills "cost nothing until invoked" | Table 5, `paper:1880-1893`; `paper:2884` | WorkBuddy path puts every skill name and description in the always-on prompt (`substrate/opencode.py:151-155`); descriptions scanned from the first 600 chars (`core/tree.py:203, 271`). No token measurement | None (partly contradicted) |
| 18 | Always-on prose competes with the output budget and is "the expensive option" | `core/prompts.py:129-132`; `paper:2906-2909` | Prompt text only; no measurement in code or paper | None |
| 19 | The improvement harness can be kept compact by consolidating its library | `paper:2759-2763` (future work) | No consolidation, dedupe or merge in `library.py` | None (future work) |
| 20 | "Every trajectory EVENT is present ... not clipped" | `core/context.py:534-537` | Events are present, but observation text, tool inputs and errors are clipped (`substrate/opencode.py:340, 361-388`), and the whole trajectory is tail-cut (`:392-394`) | Weak (partly true) |
| 21 | Candidate deliverables are "COMPLETE -- nothing trimmed" for selection | `core/selection.py:212-216` | JobBench flat view clipped at 200,000 chars per file (`benchmarks/jobbench.py:929-931`); LAB at 60,000 (`config.py:136`, `benchmarks/lab.py:357-358`) | Contradicted for two of three benchmarks |
| 22 | JobBench rollouts are "FULL trajectories, untruncated" | `core/prompts.py:729` (tts pack, used by JobBench at `benchmarks/jobbench.py:146`) | Observations clipped at 50,000 chars (`config.py:156`, `benchmarks/jobbench.py:520`) | Contradicted at observation level |
| 23 | The method is blind to scores; the judge is measurement only | `core/judge.py:15-17`; `core/prompts.py:1-20` | Verified: `judge` is imported only by `cli/judge.py` and `core/report.py`, not by recursion, selection, proposer, context or library | Strong |
| 24 | Contrastive probing gives behavioral contrasts that reliably guide edits without ground truth | Abstract; `paper:289-298` | Probe reliability is not measured. Figure 14 lists nine regressions, including selection preferring a weaker candidate (`paper:2172-2180`) and edits built on shared wrong premises | Weak |
| 25 | Recursion cost is R = 4k rollouts and P = 3k stages | `paper:2749-2752`; `harness2/core/ledger.py:1-36` | Accounting implemented and asserted (`ledger.py`, `recursion.py:448, 565`) | Strong (accounting); cost curves weak (row 9) |
| 26 | Each rollout is capped at 200 model turns and 3,600 s | `paper:1839-1841` | 200 is the LAB default (`third_party/lab_runner/opencode/run_opencode.py:365`). WorkBuddy has no turn cap (`third_party/wb_runner/configs/harnesses/opencode/_defaults.yaml:15-19`) | Partly contradicted (LAB only) |
| 27 | Retrieval is by construction (same domain only) | `library.py:21-23` | Mechanism verified (`library.py:65-67`, one directory per domain). No retrieval-quality measurement | Strong (mechanism); none (effect) |
| 28 | Baseline details: Harness Scaling sees "every trajectory so far"; ReasoningBank injects up to three items; Meta-Harness distils "a lessons file" | App. C, `paper:1794-1821` | Baseline reference implementations are not in this clone | None (unverifiable here) |
| 29 | Judge and selector models (Opus 4.8 editor, Sonnet 4.6 LAB judge) | `paper:436-438`, `paper:1789`, `paper:1796` | Repo default improver is the solver model (`harness2/config.py:101`), overridable by env | Unverifiable from code; repo default differs from the paper |

## 7. Ideas worth stealing

Ordered by how directly each transfers to a compaction design for a coding agent.

1. **Evidence as files plus a pointer prompt, with navigation instructions in the artifact header.** The meta-model is given `grep/offsets` as the way in (`core/selection.py:212-216`), and the mission says to inspect each item (`core/context.py:539-545`). For compaction this is retrieval by navigation over a full on-disk transcript, not summary. It avoids lossy summaries but assumes the reader can navigate.
2. **Lazy derived views with explicit, self-describing markers.** The raw stream stays on disk. The rendered view carries `…(+N chars — render truncation)` (`substrate/opencode.py:323-331`), and the mission tells the reader not to blame the agent for the marker (`core/context.py:534-537`). This is good hygiene for any compaction marker.
3. **Full past states plus a cheap index.** The library stores whole harness trees, not summaries, and an index that shows each entry's always-on char count (`core/library.py:184-203`). A compaction analogue stores full past segments and indexes them by cheap metadata (size, cue, timestamp).
4. **Write gates for memory.** An entry is written only if `cue`, `lesson` and `evidence` are all present (`core/library.py:43-47`). The reflector must write `NO_ENTRY` when there is no contrast (`core/prompts.py:1146-1148`), and must use `confounded` when attribution is unclear (`core/prompts.py:1126-1130`). These are concrete guards against persisting unsupported summaries.
5. **A cost taxonomy for context placement.** The editor's table ties each component to when it enters context: always on, on invoke, separate context (subagent), or in loop (plugin) (`core/prompts.py:99-107`; paper Table 5). A compaction policy can be described with the same table: what is always resident, what is retrieved, what is isolated, what is shaped in-loop.
6. **Subagent size rule.** "It is a bad trade when the output is as big as the input" (`core/prompts.py:117-120`). A usable heuristic for delegating reads to a fresh context.
7. **In-loop plugin for output shaping.** The paper's own list of recurring plugin shapes includes "trimming noisy or oversized tool output so it stops crowding context" (`core/prompts.py:140-144`). A compaction policy could be an editable middleware file rather than prose. The only shipped example is a watchdog (`paper:2743-2748`), so the evidence is thin (§6 row 14).
8. **Validation before use, with fallback.** Each proposed edit is validated before any rollout, and a failed stage inherits the base tree (`core/recursion.py:176-251`). The same pattern would apply to a compaction policy: validate its output and fall back to the unmodified window on failure.
9. **Structured decision log.** Each stage writes `kept|revised|dropped -> edit -> moment` lines (`core/prompts.py:953-959`). This is a usable handoff schema for a compaction summary: every dropped item names what replaced it and where the evidence is.
10. **Content-addressed reply cache with the full evidence hashed in** (`core/proposer.py:507-534`). Gives resumable, idempotent sweeps. For compaction, summaries can be cached by a hash of the segment and the policy version.

## 8. Weaknesses and risks

1. **Clipping removes what drives harness edits.** Tool inputs are cut at 400 chars in OpenCode traces (`substrate/opencode.py:301, 340, 384`), so file contents and bash commands the executor wrote are invisible past 400 chars. For WorkBuddy-code the editor sees names only (`benchmarks/workbuddy.py:666`; `core/context.py:351-361`). The editor may then edit against symptoms it cannot see.
2. **Head-only clipping of observations** (`substrate/opencode.py:323-331`) keeps the start of a long tool output and drops the tail. Test summaries, exit codes and final errors usually sit at the tail. The marker says truncation happened, not what was lost. Nothing in the code checks whether the dropped tail mattered.
3. **Tail cut of the whole trajectory** at 2,000,000 chars (WorkBuddy, `benchmarks/workbuddy.py:56`) and 8,000,000 chars (JobBench, `benchmarks/jobbench.py:880`). The end of a very long run, where deliverables are usually written, is what gets cut. The marker is the only signal.
4. **Meta-context growth is unbounded.** Sequential mode accumulates every earlier round's candidates, rollouts and notes (`core/recursion.py:476-477, 530-533, 561-562`; `core/prompts.py:977-978`). `ContextTree` records counts but no size (`core/context.py:43-58`). The mission still requires reading each candidate (`core/context.py:539-545`).
5. **Retry cannot shrink the evidence.** A failed proposer call is retried with the same mission and the same evidence tree (`core/proposer.py:150-164`; `core/recursion.py:182-199`). A meta-context overflow would recur deterministically, and the stage then falls back to the base tree (`core/recursion.py:242-251`). No code detects it as a context problem.
6. **Library growth has no bound.** `INDEX.md` lists every entry (`core/library.py:154-181`), and the whole directory is copied into every stage (`core/context.py:160-165`). The paper lists consolidation and pruning as future work (`paper:2759-2763`).
7. **Contradictory guidance on memory.** The shared generalize block says to write workspace facts into components: "WRITE THE FACT ITSELF into the relevant component" (`core/prompts.py:302-303`). The domain block says "Never store this matter's facts as durable memory: they are wrong anchors for the next task" (`core/prompts.py:392-393`). Both reach the domain candidate, since `propose()` includes the generalize block and the domain template (`core/prompts.py:824-891`). The editor must choose, and the library inherits the choice.
8. **Stale experience.** The agent retrieves entries by browsing an index (`core/context.py:97-101`). The only re-check is a prompt instruction to "RE-VERIFY its workspace facts" (`core/prompts.py:320-327`). Nothing checks that an entry still applies. Entries with a `confounded` basis are allowed if the reflector writes them (`core/prompts.py:1126-1130`).
9. **Experience parsing drops continuation lines.** `_distil` keeps only single-line `key: value` fields (`core/selection.py:494-499`). A multi-line `lesson` or `evidence` is silently cut to its first line. The `why` text is cut at 2,000 chars (`core/selection.py:342`).
10. **Dead or misleading knobs.** `context_compact_pct` is read and discarded (`third_party/wb_runner/agents/oc_agent.py:73-74`; `codex_agent.py:58`). `context_window` is wired to a compaction threshold (per a code comment, `oc_agent.py:183-185`), but no shipped config sets it. Anyone reading the knobs would assume Harness² tunes compaction. It does not.
11. **Cache effects are unmeasured.** There is no prompt-cache design. The always-on order is stable (`substrate/opencode.py:146-170`), but per-stage evidence and the library change every stage. On the WorkBuddy a2o route the proxy strips client `cache_control` (`third_party/patches/workbuddy-bench-runtime.diff:458-460`), which can change cache breakpoints. Not measured.
12. **Cost and latency are not budgeted per stage.** Two stages run concurrently (`harness2/config.py:176-178`: `PHASE_WIDTH = 2`, `PROPOSER_CONCURRENCY = 2`). Each re-copies the full evidence tree and library (`proposer.py:157-160`).
13. **Documentation claims the code contradicts:** "untruncated" (`core/prompts.py:729`), "nothing trimmed" (`core/selection.py:214`), and "Every trajectory EVENT is present" (`core/context.py:534-537`). Each is half true.
14. **Reproducibility.** The pin file says historical paper runs "may have used different tasks, model deployments, and additional local tooling" (`dependencies/PINNED.md`, last paragraph). The repo's default improver is the solver model (`harness2/config.py:101`), not the Opus 4.8 editor the paper names (`paper:436-438`).
15. **Selection quality.** The selector sees deliverable text only and can prefer weaker candidates (`paper:2172-2180`). This is not a context bug, but any memory built from such selections inherits the error.

## 9. Coverage

Files opened (paths relative to ROOT):

| File | Coverage |
|---|---|
| `brief.md` | full |
| `src/paper/2610.14224.md` | read in sections: `1-300`, `300-470`, `470-700`, `700-900`, `900-1135`, `1135-1300`, `1400-1545`, `1545-1945`, `1945-2110`, `2110-2345`, `2345-2780`, `2780-3220` (Appendix H in full). Reference list `1285-1400` skimmed |
| `src/paper/2610.14224-abs.md` | read (arXiv landing page; same abstract, no new content) |
| `src/repos/harness2/harness2/core/context.py` | full (546) |
| `.../core/proposer.py` | full (534) |
| `.../core/recursion.py` | full (578) |
| `.../core/library.py` | full (222) |
| `.../core/selection.py` | full (505) |
| `.../core/tree.py` | full (427) |
| `.../core/spec.py` | full (277) |
| `.../core/prompts.py` | `1-200`, `295-410`, `440-450`, `720-735`, `824-1163`. `200-295`, `410-720`, `735-824` (codex surface, tts pack) by grep only |
| `.../core/schedule.py` | `200-260`, `480-575`, `676-740` |
| `.../core/ledger.py` | docstring and budget functions |
| `.../core/runmark.py` | header only |
| `.../core/judge.py` | header and import check |
| `.../substrate/opencode.py` | full (395) |
| `.../substrate/codex.py` | `36-80`, `140-200`; clip and render functions by grep |
| `.../substrate/base.py` | grep only |
| `.../benchmarks/workbuddy.py` | `50-60`, `655-670`, `705-720`, `860-992` |
| `.../benchmarks/lab.py` | `290-360`, `485-500`, `555-580`, `585-690`, `755-830` |
| `.../benchmarks/jobbench.py` | `140-150`, `422-500`, `515-560`, `656-672`, `869-950` |
| `.../benchmarks/jb_opencode_runner.py` | `84-100`, `130-160` |
| `.../benchmarks/wb_render.py` | grep, plus `366-378` |
| `.../config.py` | grep, plus `96-102`, `150-160`, `174-182` |
| `.../install.py` | `160-190` |
| `.../demo.py` | `105-120` |
| `.../tests/test_workflow.py` | `106-170` |
| `README.md`, `docs/EXPERIMENTS.md`, `dependencies/PINNED.md` | relevant sections |
| `third_party/patches/opencode-compat.diff` | full (40 lines); no compaction or context setting |
| `third_party/patches/workbuddy-bench-runtime.diff` | grep for message, history, cache, trim; `225-300`, `440-470` |
| `third_party/patches/harvey-labs-judge-vertex-anthropic.diff` | `105-135` (judge max_tokens message) |
| `third_party/patches/job-bench-eval-judge.diff` | not opened (name only) |
| `third_party/jb_runner/harness_baseline_oc/` | all files: `harness.yaml`, `systemprompt.md`, `guardrails.md`, `LongTermMEMORY.md`, `plugin/README.md`, `scripts/README.md`, `sub_agents/README.md`, `tool_descriptions/tool_guidance.md` |
| `third_party/jb_runner/codex_base_harness/AGENTS.md` | head |
| `third_party/lab_runner/opencode/run_opencode.py` | `25-60`, `120-135`, `270-310`, `360-370` |
| `third_party/lab_runner/opencode/session.py` | full (127) |
| `third_party/lab_runner/opencode/render.py`, `render_tree.py` | grep only |
| `third_party/wb_runner/agents/oc_agent.py` | `40-200` |
| `third_party/wb_runner/agents/codex_agent.py` | `50-125` |
| `third_party/wb_runner/agents/oc_harness_agent.py` | `1-30` |
| `third_party/wb_runner/configs/harnesses/{oc-harness,opencode}/_defaults.yaml`, `opencode/versions/1.14.18.yaml` | full |

Searches (ripgrep, over `harness2/`, `third_party/`, `tests/`, `scripts/`, `docs/`, `README.md`):
- `compact`, `compaction`, `context_window`, `context_compact_pct`, `PreCompact`, `PostCompact`: only the places cited in §2A, §3 rows 20 and 24-25, §8 row 10.
- `trunc`, `obs_trunc`, `max_chars`, `args_trunc`, `[:N]` slices, `limit`, `budget`, `tokens`: all clipping sites in §3.
- `summar`: no trajectory-summarization function. Only the Experience Reflector and the `summary.json` schedule record.
- `library`, `retain`, `forget`, `context_dir`: §5.
- `allow_subagents`, `subagent`, `sub_agents`: §3 row 16.
- `judge` imports: §6 row 23.
- `cache`, `cache_control`, `thought_signature`: §3 row 26 (proxy patch).
- `containment`: no matches. The Figure 10 measure is not implemented in the clone.
- `context length`, `overflow`, `prompt is too`: no matches.

Not reached, but relevant:
- `substrate/codex.py` `80-140`, `200-480` (Codex config and full renderer); `benchmarks/lab.py` `600-755` (LAB build and launch); `benchmarks/workbuddy.py` `100-650`, `990-1028` (task discovery, score); `core/schedule.py` `1-200`, `260-480`, `575-676`, `740-850`; `core/judge.py` body; `core/report.py`; `cli/*`.
- `third_party/patches/job-bench-eval-judge.diff`.
- `third_party/lab_runner/adapt_runs_cx/run_codex_lab.py` (Codex LAB runner; grep showed token accounting only).
- `src/paper/2610.14224.pdf` (figure values here come from text extraction; Figures 5-8 and 19 need the PDF to confirm numbers).

## 10. Follow-ups

- **F1 (critical unknown for Q1).** What OpenCode v1.14.18 (commit `23fb5e05...`, `dependencies/PINNED.md`) does when a session nears its context limit: auto-compaction trigger, summary style, tool-output truncation. Not in this clone. Without it, the executor-side compaction story is unknown. Check the pinned OpenCode checkout for compaction and context-limit handling.
- **F2.** Codex CLI 0.144.6 compaction behavior, and how the `PreCompact` and `PostCompact` hook events are dispatched, since Harness² exposes them to editors (`substrate/codex.py:64-65`). Not in clone.
- **F3.** Confirm the Figure 10 containment measure and the Figure 5, 6, 7, 8 and 19 numbers against `src/paper/2610.14224.pdf`. Text extraction of figure labels is ambiguous.
- **F4.** Reference implementations of the three baselines (Meta-Harness, ReasoningBank, Harness Scaling) are not in this clone. Their context claims (App. C, `paper:1794-1821`) are unverified here.
- **F5.** `_strip_cache_control` is cited in the WorkBuddy patch comment (`third_party/patches/workbuddy-bench-runtime.diff:458-460`) but defined upstream, not in the patch. Confirm its behavior in the pinned WorkBuddy checkout, and whether OpenCode traffic (OpenAI-protocol passthrough) ever reaches that a2o path.
- **F6.** Measure meta-context size in sequential mode at k=5 on the largest JobBench and LAB tasks. The code has no size check (§8 row 4), and the paper reports no token figures for improver sessions (only executor compute, Figure 6).
- **F7.** The LAB matter above one million tokens (`paper:1786`): how did the solver's context handle it? The paper reports no compaction or overflow outcome for that case. If run directories are available, check LAB rollouts for `[ERROR]` lines or early stops.
- **F8.** The Figure 19 bundle (watchdog plugin, subagent, memory) is the closest adopted context-shaping edit. A single-factor re-run would separate the watchdog's effect from the others. The paper does not report one.
- **F9.** The Harness² tests do not cover truncation or library size. A targeted test on `render_events` (`substrate/opencode.py:334-395`) with a large tool output and a small `max_chars` would document the head-only behavior.
- **F10.** Check whether the skill index in the WorkBuddy always-on prompt (`substrate/opencode.py:151-155`) was intended. It contradicts the paper's "costs nothing until invoked" framing (`paper:2884`).
