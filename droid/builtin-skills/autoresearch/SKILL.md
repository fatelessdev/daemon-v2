---
name: autoresearch
description: Use when the human wants a measured metric improved by trying changes in a workstream ("make the build faster, try a few ideas"), starts a run with /autoresearch, asks to start the next run or to continue one, or when your opening prompt says you measure a baseline or run an experiment in an autoresearch run. Also fits a tuning sweep.
---

# Autoresearch

An autoresearch run is one workstream task that improves a measured metric by
trying changes against a baseline. The orchestrator owns the run from the
first question to the last report: it settles how the run works, gets the
baseline, proposes and runs experiments, reports each result, opens pull
requests for results that clear their bar, and keeps going until a stop
condition holds. It starts the baseline and each experiment in a fresh agent
with SpawnAgent; agents measure, change code and report back with
SendMessage.

## The loop

Each step says what must be true before the next one starts.

1. **Start.** In 1 AskUser call, the human has chosen the mode, `autonomous`
   (the orchestrator proposes and runs experiments itself) or `approval` (the
   human accepts each proposed experiment); whether, in autonomous mode, a
   result that clears its bar gets a pull request without asking; and
   whether to stop or keep going with a next round or run once the goal is
   reached or the ideas run out. The run's task is `in_progress`, and its
   notes record each answer and `Continue: load the autoresearch skill.`
2. **Baseline.** The human has agreed on the goal, each metric (its
   direction, its goal or limit, and which one ranks results, the ranking
   metric), how to measure it (the command, which number it prints and how
   many samples, at least 3), how to analyze results, and whether the
   baseline is measured on the unchanged code or imported from results they
   already have. Ask only what the playbook and the request leave open. The
   playbook holds what was agreed, and `E-00` holds each metric's `value` and
   `noise`, with the samples, their source and the commit every experiment
   starts from in `notes`. The orchestrator writes `E-00` with status
   `baseline` and no values before starting the baseline agent, which fills
   them in.
3. **Analyze and propose.** The ideas file lists ideas from analyzing the
   baseline as "Analysis" says, each with its evidence and expected effect.
   Each proposal states the change, its testing method (which tests or items
   and how many samples) and its bar, the result that would earn a pull
   request: by default, the ranking metric better than the baseline by more
   than its noise, no goal metric worse, and every limit held. Every
   experiment is measured the way `E-00` was, because a result compares only
   with `E-00`, the run's only baseline. When the measurement must change,
   such as a fix to a broken setup, start a new run with a fresh `E-00`. In
   approval mode, ask with AskUser, 1 question per proposal; the human
   approves, edits or declines each, and a declined idea is marked
   `declined`. In autonomous mode, choose the proposals with the best
   expected effect for their cost. Each chosen proposal is a `queued` file
   with its testing method and bar in `notes`.
4. **Run.** The orchestrator sets an experiment `running` and starts its
   agent, 1 per checkout at a time, because agents that share a checkout
   change each other's code. The agent makes only the change, on a branch
   `autoresearch/<task-id>/<id>` from the baseline's commit, measures as
   `notes` says, writes each metric's `value` and `delta`, analyzes its
   result as "Analysis" says and reports its findings in at most 4
   sentences. When it cannot measure for a reason outside its change, such
   as a broken command or a failing service, it fixes what it can and
   retries once; when the same blocker returns, the orchestrator asks the
   human, because more retries add no evidence. The orchestrator then
   compares the result with its bar, sets `kept` or `discarded`, adds the
   reason in 1 sentence and the findings to `notes`, ranks the kept
   experiments, 1 for the best on the ranking metric, and updates the ideas
   file.
5. **Report.** The human has seen each result in chat: 1 or 2 lines with the
   change, the ranking metric against the baseline and kept or discarded, or
   a chart when there is more than 1 point to compare, such as several
   experiments or metrics.
6. **Pull request.** Each kept result has a pull request opened from its
   branch, or the human has declined one, and `{ "pr_url": "<url>" }` is in
   the links of its file and of the task. A pull request is seen outside the
   workstream, so ask with AskUser before opening one, unless the run is
   autonomous and the human agreed at the start that kept results open one
   on their own.
7. **Continue or stop.** After each result, check the stop conditions: the
   goal is reached; no open idea is worth trying, because each one's expected
   effect is within the ranking metric's noise or not worth its cost; or the
   human stops the run. Small gains add up across rounds, so an idea is still
   worth trying when it alone can't reach the goal. While none holds, go back
   to step 3 for the next round. When the goal is reached or the ideas run
   out and the human said to keep going, start the next round; or close this
   run as below and start the next run: a new task on the updated default
   branch, with the same playbook and a fresh baseline. Otherwise stop. To
   close a run, say which condition holds and the best result against the
   baseline, in chat and in the task's notes; discard every experiment still
   `queued` or `running`; and set the task to `done`, or `canceled` when the
   human stopped it before any result was kept.

"Continue" resumes a run from the task's notes, its experiment files and the
ideas file, at the first step whose result is missing. A `running`
experiment may still have an agent, so check before starting another.

## Analysis

Analysis turns results into ideas, so an idea is only as good as its evidence.
This holds for any metric: a pass rate, a latency, a build time.

- **Baseline.** The orchestrator starts 1 analysis-only agent per part of the
  results the playbook names, such as task categories, benchmark stages or
  build steps. They run in parallel, because they change no code. Each
  reports where its part loses the metric, and the orchestrator merges the
  reports into the ideas file.
- **What a finding needs.** Where the metric is lost, broken down by the
  parts that explain it, and the evidence an idea cites: recorded values,
  per-item results or log lines. Separate signal from noise: a loss that
  varies between samples, or comes from a flaky item or a broken setup, calls
  for more samples or a fix to the setup, not an experiment. Rank ideas by
  expected effect for their cost; an idea with no evidence ranks last,
  because nothing shows what it would move.
- **An experiment's result.** Check per item against the baseline whether
  the change caused the movement, or whether it is noise or a side effect,
  such as items that now fail, time out or skip work. Say why the metric
  moved and what new idea the result suggests, so the next round starts from
  it.

## Files

Write files in the workstream's shared folder with the commands its notice
describes. Only the orchestrator writes the task, every experiment's `status`
and `rank`, and the ideas file, so they stay consistent while agents work;
agents fill in values, deltas and `notes`.

- `autoresearch/playbook.md`: how to measure and how to analyze, as agreed in
  step 2, in 2 sections, "How to measure" and "How to analyze". It outlives
  runs, so it changes only with the human's agreement.
- `runs/<task-id>/ideas.md`: 1 line per idea, with its evidence and its status
  (`open`, `kept: <id>`, `discarded: <id>` or `declined`), so no idea runs
  twice.
- `experiments/<task-id>/<id>.json`: 1 per experiment, the baseline
  included, in the format below. Link each to the task as soon as it exists,
  with UpdateTask
  `addLinks: [{ "experiment": { "path": "experiments/<task-id>/<id>.json" } }]`,
  because the Tasks tab shows only the experiments a task links.

## Experiment files

The id is the file name: `E-` and a number, `E-00` for the baseline, then
`E-01`, `E-02`, unique within the task. A next run is a new task, so it
starts again at `E-00`.

```json
{
  "id": "E-03",
  "title": "Cache the dependency install",
  "status": "kept",
  "hypothesis": "Most of the build is reinstalling unchanged dependencies.",
  "change": "Restore node_modules from a cache keyed on the lockfile.",
  "metrics": {
    "build_s": {
      "label": "Build time",
      "unit": "s",
      "direction": "min",
      "baseline": 412,
      "value": 281,
      "delta": -31.8,
      "noise": 6,
      "goal": 240,
      "decimals": 0,
      "key": true
    },
    "pass_rate": {
      "label": "Tests passing",
      "unit": "percent",
      "direction": "max",
      "baseline": 100,
      "value": 100,
      "delta": 0,
      "limit": 100,
      "key": true
    }
  },
  "cost_usd": 0.42,
  "rank": 1,
  "notes": "Method: full build, 3 samples, against E-00. Bar: build_s below 406 s with pass_rate 100. Kept: build_s fell 31.8%, beyond its 6 s noise, as install fell from 140 s to 9 s on a warm cache.",
  "links": [{ "document": { "path": "logs/TASK-1/E-03.md" } }],
  "created_at": "2026-05-04T10:12:00Z"
}
```

- `status` is `queued`, `running`, `kept`, `discarded` or `baseline` (only
  `E-00`).
- Record only measured values, because the Tasks tab and every decision treat
  each `value` as measured. When a metric cannot be measured, leave its
  `value` out and say why in `notes`.
- Every metric carries its whole definition, and `baseline` and `noise`
  copied from the baseline file, so each file reads on its own. Use the same
  metric keys in every file of the run.
- A metric has `goal` or `limit`, not both: a goal is the value the run aims
  for, and a limit is a bound every kept result holds (at most for `min`, at
  least for `max`).
- `delta` is the percent change from the baseline, or the change in
  percentage points for a `percent` metric. Leave it out when the baseline
  is 0 and the unit is not `percent`.
- `unit` `usd` and `percent` show as money and percent; any other unit shows
  after the value.
- `key: true` marks the Tasks tab's columns: the ranking metric, each
  limit and at most 1 more.
- Only kept experiments have a `rank`. `cost_usd` is what this experiment
  alone cost; leave it out when unknown.
- Put long output, such as logs or per-item results, in its own file, such as
  `logs/<task-id>/<id>.md`, linked from `links`.
- Before writing a file, check that the JSON parses and that `id` matches the
  file name, because the Tasks tab skips a file that fails either check.
