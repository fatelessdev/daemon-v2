---
name: eval-runs
description: Answer any question about an eval run, even a quick lookup - status, score, pass rate, trial outcomes, tokens or credits, a trial's transcript or verifier output - and compare runs, explain why trials failed or a run regressed, start eval runs, and create or choose eval presets (sometimes called running a benchmark). For building or versioning datasets, use dataset-create or dataset-update; for iterating on a skill or prompt across eval runs, use eval-hillclimb.
user-invocable: true
---

# Eval runs

An eval run is a set of trials: one agent attempt per task in a dataset
version, each scored by the task's verifier with a reward. Answer from the
evaluation tools only: `ListDatasets`, `ReadDataset`, `ListEvalRuns`,
`ReadEvalRun`, `CreateEvalRun`, `ListEvalPresets`, and `SaveEvalPreset` (load
them with ToolSearch when deferred). An access or API error is not an empty
result and does not authorize another source. Answer with the smallest
decisive evidence and stop when the question is answered.

## Find and read a run

- Reuse a run ID the user or an earlier call gave you. Otherwise call
  `ListEvalRuns` (newest first), narrowed with `dataset`, `model`, `status`, or
  `search`, and follow `pagination.nextCursor` only while the run is still
  unidentified. When several runs match, list them with IDs and start times
  and ask.
- One `ReadEvalRun` call is one read of the latest report. Poll only when the
  user asks you to wait, at least 60 seconds apart, until a terminal status or
  the agreed milestone. A 404 right after submission means the runner has not
  reported yet; `running` does not mean any trial passed.
- A trial is reported only when it finishes, so for a `running` run the
  `selectedTasks` not yet in `reportedTrials` are in flight or queued; each
  can take up to the task's `agentTimeoutSeconds` (`ReadDataset` `tasks`).
- Report numbers exactly as returned: status, dataset, version and digest,
  requested model and reasoning; `passed` out of `selectedTasks`, plus failed,
  errored, unscored, and pending; usage totals with their `reportingTrials`.
- Null means unknown, not zero: say "not reported". Errored and unscored
  trials are infrastructure problems, even with a reward. A positive
  fractional reward is not a pass; pass rate and mean reward are different
  metrics, so name the one you report. The run's model is what was requested;
  a trial's session settings artifact shows what actually ran.

## Open trial artifacts

Pass `trials` (up to 20 names) to `ReadEvalRun` for trial rows and artifact
lists. Take the names from the summary's `passingTrials` and
`nonPassingTrials`, or use task names as `ReadDataset` lists them; never
guess names or probe with wildcards. Then pass `artifactIds` (up to 20, the
same file across trials in one call)
for excerpts of up to 16,000 characters; continue with `offset` set to
`nextOffset` only while needed. A 422 means the file has no preview; report it
as unavailable.

| Path                                             | Contents                            |
| ------------------------------------------------ | ----------------------------------- |
| `result.json`                                    | Rewards, exception details, timings |
| `agent/sessions/**/*.jsonl`                      | Session transcript                  |
| `agent/sessions/**/*.settings.json`              | Model, reasoning, autonomy that ran |
| `agent/factory-droid.txt`, `agent/command-*/`    | Agent process and harness output    |
| `agent/opencode.txt`                             | OpenCode process output             |
| `verifier/test-stdout.txt`, `verifier/ctrf.json` | Grader output, per-test results     |
| `verifier/reward.txt`, `verifier/reward.json`    | Reward written by the grader        |

## Diagnose failures

Pick trials from `nonPassingTrials`, errored ones first; for a whole-run
question sample at most 10 across distinct `failureMode` and `exceptionType`
values, and read a passing trial of the same task as a baseline when one
exists. Read in this order and stop once the cause is clear: `result.json`, the
grader output, the transcript (find the first step that went wrong, not only
the last error), the agent process output, and the settings. When the grader
looks wrong, read the task with `ReadDataset` (`tasks`).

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

`OpenCode exited without reporting an error` in a `NonZeroAgentExitCodeError`
means the cause is unknown; read the trial's `agent/opencode.txt`.

For each trial give 3 to 5 lines: name, class, root cause, a quote of 3 lines
or fewer with its artifact ID, and the most likely fix; for more than 3
trials, end with class counts and shared patterns. Never repeat secrets from
artifacts. The reported score is the outcome; report a disagreeing artifact
rather than rescoring.

## Compare runs

Compare only runs with the same dataset digest and task set, agent version,
model, reasoning effort, skills, and settings, except the one difference being
measured; report mismatches instead of a delta. Show pass counts and
denominators, not only percentages. With fewer than 30 tasks or one repeat, a
difference of 1 to 2 tasks is noise, and a pass on retry is not first-attempt
reliability. Report quality, cost, and time separately. For a regression, pair
each newly failing task with its baseline trial and report the first divergent
step. To compare skill versions, run no skill, the current skill, and the
revision on the same configuration; tasks tagged `held-out` confirm a change
and are not for tuning.

## Start a run

Every run is paid. Submit only a run the user asked for, with the agreed
configuration.

1. Take the dataset reference unchanged from `ListDatasets` or `ReadDataset`,
   and check with `ReadDataset` that the version holds the intended content.
   If a newer version exists than the one requested, say so.
2. Resolve model, reasoning effort, agent version, tasks, task concurrency,
   and skills; ask only about choices that change scope, cost, or
   comparability. Pin the agent version when the run will be compared.
3. For a new dataset, model, or skill, propose a smoke run of a few tasks
   first and report its failures before launching more.
4. Keep the returned eval run ID and report the run as submitted, not running
   or passed, unless the user asked you to wait.

## Presets

A preset is a saved run configuration shared with the whole organization: a
dataset version, optional task names, task concurrency, skills, extra Droid
CLI flags, and notes. It never fixes the model or reasoning effort.

1. Call `ListEvalPresets` first and update a preset that already serves the
   purpose rather than saving a near-duplicate; pass `presetId` to read one
   preset's task names and notes. Follow the organization's naming pattern,
   such as `tb4_smoke`.
2. Pin the dataset reference from `ListDatasets` and confirm it with
   `ReadDataset`.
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
   `SaveEvalPreset` with `presetId` replaces every field, so resend each field
   you keep. Report the preset ID and the task names as saved.

Start a preset's run by passing its dataset, task names as `tasks`, task
concurrency, skills, and `droidCliFlags` to `CreateEvalRun`.

## Hand off

Reading or diagnosing a run does not authorize a new run, a dataset change, or
edits to skills or prompts; suggest the smallest run that would settle an open
question instead. Report the eval run ID, dataset reference, configuration,
counts with denominators, decisive evidence and artifact IDs, uncertainty, and
the next step.
