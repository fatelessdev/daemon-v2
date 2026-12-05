---
name: eval-runs
description: Answer any question about an eval run, even a quick lookup - status, score, pass rate, trial outcomes, tokens or credits, a trial's transcript or verifier output - and compare runs, explain why trials failed or a run regressed, start eval runs, and create or choose eval presets (sometimes called running a benchmark). For building or changing datasets, use dataset-create or dataset-update; for a dataset's task health across runs, use dataset-maintenance; for iterating on a skill or prompt across eval runs, use eval-hillclimb.
user-invocable: true
---

# Eval runs

An eval run is a set of trials: `nTrials` agent attempts (1 unless set at
launch) per task of a dataset, each scored by the task's verifier with a
reward. Trials are pooled per configuration and task digest: a run counts
trials that earlier runs with the same configuration produced on the same task
content, and launches only the missing ones. Such a trial carries the
`evalRunId` of the run that produced it. Answer from the
`droid evals` commands only: `evals datasets list`, `evals datasets read`,
`evals runs list`, `evals runs read`, `evals runs create`, `evals runs cancel`,
`evals presets list`, and `evals presets save`. Each is a deferred tool named by its words joined
by `_` (`evals_runs_read`, `tools.evals.runs_read` in Script; load the ones
you need with ToolSearch), with the command's
flags as its fields. An access or API error is not an empty result and does
not authorize another source. Answer with the smallest decisive evidence and
stop when the question is answered.

## Find and read a run

- Reuse a run ID the user or an earlier call gave you. Otherwise call
  `evals runs list` (newest first), narrowed with `dataset`, `model`, `status`, or
  `search`, and follow `pagination.nextCursor` only while the run is still
  unidentified. When several runs match, list them with IDs and start times
  and ask.
- A name such as `factory_bench_core` may be a preset, not a dataset: check
  `evals presets list` before searching runs for it. A preset batch is one run
  per dataset under a shared label, so find it with `runLabelPrefix`.
- When a page exceeds the output limit, lower `limit` and keep the cursor. Ask
  before reading more than three pages; no tool aggregates across many runs.
- One `evals runs read` call is one read of the latest report. Poll only when the
  user asks you to wait, at least 60 seconds apart, until a terminal status or
  the agreed milestone. A new run reads as `dispatched` until its runner
  starts; a 404 means a wrong ID or a run this organization cannot see.
  `running` does not mean any trial passed.
- A trial is reported only when it finishes. For an active run,
  `runningTrials` lists the trials in flight with `elapsedSeconds` and
  `queuedTasks` the queued tasks; a running trial is overdue only past its
  task's `agentTimeoutSeconds` (`evals datasets read` `tasks`). Once a run has
  ended, `queuedTasks` never reported.
- Report numbers exactly as returned: status, dataset and digest, `nTrials`,
  requested model and reasoning; `passed` out of `selectedTasks`, plus failed,
  errored, unscored, running, and queued (or pending when the split is not
  reported); usage totals with their `reportingTrials`.
- `score` sums every reported trial's reward (errored included, unscored
  as 0) and `maxScore` counts reported trials, not `selectedTasks`; both stay
  null until the run finishes and for error or cancelled runs.
  `outcomes.passed` counts trials with reward exactly 1. When they differ,
  name the errored trials with a reward instead of calling either number wrong.
- Before reading a score, check `terminalReason` and
  `usage.factoryCredits.total`. `agent_never_ran` means no trial ran its
  agent. A finished run whose trials used few or no credits measured little,
  such as a model the provider rejected, even when it shows a score.
- Null means unknown, not zero: say "not reported". Errored and unscored
  trials are infrastructure problems, even with a reward. A positive
  fractional reward is not a pass; pass rate and mean reward are different
  metrics, so name the one you report. The run's model is what was requested;
  a trial's session settings artifact shows what actually ran.

## Open trial artifacts

Pass `trials` (up to 20 names) to `evals runs read` for trial rows and artifact
lists. Take the names from the summary's `passingTrials` and
`nonPassingTrials` (20 each; `taskOutcomes` returns every trial's outcome), or use task names as `evals datasets read` lists them;
never guess names or probe with wildcards. Then pass `artifactIds` (up to 20,
the same file across trials in one call)
for excerpts of up to 16,000 characters; continue with `offset` set to
`nextOffset` only while needed. A 422 means the file has no preview; report it
as unavailable.

| Path                                             | Contents                            |
| ------------------------------------------------ | ----------------------------------- |
| `result.json`                                    | Rewards, exception details, timings |
| `agent/sessions/**/*.jsonl`                      | Session transcript                  |
| `agent/sessions/**/*.settings.json`              | Model, reasoning, autonomy that ran |
| `agent/factory-droid.txt`, `agent/command-*/`    | Agent process and harness output    |
| `verifier/test-stdout.txt`, `verifier/ctrf.json` | Grader output, per-test results     |
| `verifier/reward.txt`, `verifier/reward.json`    | Reward written by the grader        |

## Diagnose failures

Pick trials from `nonPassingTrials`, errored ones first; for a whole-run
question sample at most 10 across distinct `failureMode` and `exceptionType`
values, and read a passing trial of the same task as a baseline when one
exists. Read in this order and stop once the cause is clear: `result.json`, the
grader output, the transcript (find the first step that went wrong, not only
the last error), the agent process output, and the settings. When the grader
looks wrong, read the task with `evals datasets read` (`tasks`).

Assign each trial one class and cite the evidence:

- **Agent**: misread the task, skipped verification, stopped early, or produced
  output the grader correctly rejected. A timeout is Agent only when the
  transcript shows the agent spending the time.
- **Task or grader**: the instruction contradicts the tests, the tests check
  something never asked for, or the environment lacks what the task needs. A
  task that fails every trial across models is usually this; fix it with
  `dataset-update`.
- **Infrastructure**: an exception or timeout before the agent could act,
  sandbox, network, or credential failures.
- **Unknown**: the deciding artifacts are missing or unread.

For an `error` run, first read `verifiers-runner.log` from `runArtifacts`;
the cause is usually near the end, so pass an `offset` just under
`previewLength` after the first excerpt. Empty `runArtifacts` means the runner
never started or was lost and reclaimed; report the reason as not reported.

For each trial give 3 to 5 lines: name, class, root cause, a quote of 3 lines
or fewer with its artifact ID, and the most likely fix; for more than 3
trials, end with class counts and shared patterns. Never repeat secrets from
artifacts. The reported score is the outcome; report a disagreeing artifact
rather than rescoring.

## Compare runs

Compare only runs with the same dataset and task set, agent version,
model, reasoning effort, skills, and settings, except the one difference being
measured; report mismatches instead of a delta. A task whose content changed
between the runs (different digest) is not comparable; leave it out and say
so. Show pass counts and
denominators, not only percentages. With fewer than 30 tasks or one repeat, a
difference of 1 to 2 tasks is noise, and a pass on retry is not first-attempt
reliability. Report quality, cost, and time separately. For per-task
differences, read each run with `taskOutcomes` and join on task name. For a regression, pair
each newly failing task with its baseline trial and report the first divergent
step. To compare skill versions, run no skill, the current skill, and the
revision on the same configuration; tasks tagged `held-out` confirm a change
and are not for tuning.

## Start a run

Every run is paid. Submit only a run the user asked for, with the agreed
configuration.

1. Take the dataset name unchanged from `evals datasets list`, and check with
   `evals datasets read` that its current tasks hold the intended content; a
   run uses the tasks the dataset has when it starts.
2. Resolve model, reasoning effort, agent version, tasks, task concurrency,
   `nTrials`, and skills; ask only about choices that change scope, cost, or
   comparability. Pin the agent version when the run will be compared.
   `evals runs create` takes `datasets`, one entry per dataset with its
   optional `taskNames`, and starts one run per entry; several entries share
   a run label and split the task concurrency. `nTrials` (1 to 20) is how many
   trials each task reports; trials an earlier run with the same configuration
   produced on the same task content count, so only the missing ones run and
   are paid for. Resubmitting a configuration reuses its trials; raise
   `nTrials` to sample more.
3. For a new dataset, model, or skill, propose a smoke run of a few tasks
   first and report its failures before launching more.
4. Keep the returned eval run IDs and report the runs as submitted, not
   running or passed, unless the user asked you to wait. Report each
   `failures` entry with its error. One whose error says the outcome is
   unknown may have started a run: check `evals runs list` with
   `runLabelPrefix` before resubmitting.

## Presets

A preset is a saved run configuration shared with the whole organization: one
or more datasets, each with optional task names, plus skills and notes. It
never fixes the model, reasoning effort, task concurrency, `nTrials`, or
Droid CLI flags.

A one-off subset needs no preset: pass its task names as the dataset's
`taskNames` to `evals runs create` directly. Save a preset only for a selection the organization
will run again. These tools cannot delete a preset, so a temporary one stays
shared until someone deletes it in the web app's preset library; tell the user
when one exists.

1. Call `evals presets list` first and update a preset that already serves the
   purpose rather than saving a near-duplicate; pass `presetId` to read one
   preset's task names and notes. Follow the organization's naming pattern,
   such as `tb4_smoke`.
2. Take the dataset name from `evals datasets list` and confirm its tasks with
   `evals datasets read`.
3. Choose tasks: **smoke**, about 4 to 6 short tasks that pass reliably across
   models, spread across categories, excluding GPU, GUI, browser, or
   multi-container tasks; **stress**, one or two of the longest and heaviest
   tasks, where errors are the signal; **full**, omit `taskNames`.
4. Estimate credits and wall time as ranges from a comparable finished run:
   credits per agent-hour from its `factoryCredits` and `agentDurationMs`,
   times the preset's agent-hours (each task capped at its timeout); wall time
   is roughly the longest capped trial or the agent-hours divided by
   concurrency, whichever is larger. Say which proxy you used when there is no
   history, and do not convert credits to dollars without a stated rate.
5. Show the exact payload with the estimates and get confirmation.
   `evals presets save` with `presetId` replaces every field, so resend each field
   you keep. Report the preset ID and task names as saved.

Start a preset's runs by passing to `evals runs create` the `datasets` from
`evals presets list` with `presetId` unchanged, the preset's `id` as
`presetId`, and its skills. Each dataset starts its own run, and the runs of one launch share a run
label; list them with `evals runs list` and `runLabelPrefix`, and sum their
cost from each listed run's `factoryCredits`.

Pass a `runLabel` that names the batch, preset, and model, such as
`fb-2026-11-12/factory_bench_core/gpt-6.1-sol`. Scheduled and release runs
use `<prefix> - <harness> - <preset>`, and the daily label repeats every
night, so separate those rounds by `startedAt`.

Report a batch per preset and in total: sum `score` and `maxScore` from
`evals runs list` over finished runs, and list error, cancelled, or active runs
separately. A run with lineage `rerun` stays a separate run: nothing merges
its trials or score into the run it replaces, so report it beside the original
instead of adding both.

## Watch a dataset from a polling loop

A workstream polling loop, such as continuous dataset-maintenance or
eval-hillclimb, watches a dataset's finished runs with a cursor file it owns,
`state/cursor.json` in its shared-space folder (`{ "<dataset>": "<run ID>" }`).
On a polling tick, call `evals runs list` with the dataset, status `finished`,
and `sortBy` `finishedAt`, and take the runs listed before the run ID stored
for the dataset in that file; with no stored entry, take the runs the loop's
scan window covers. Those runs are the tick's new runs. Keep the first run ID
listed as the dataset's new cursor value, and leave publishing it to the loop:
it publishes the cursor only once the tick's work succeeded, so a failed tick
reads the same runs again. Watching never starts a run, and a failed call ends
the tick without publishing anything.

## Hand off

Reading or diagnosing a run does not authorize a new run, a dataset change, or
edits to skills or prompts; suggest the smallest run that would settle an open
question instead. Report the eval run ID, dataset reference, configuration,
counts with denominators, decisive evidence and artifact IDs, uncertainty, and
the next step.
