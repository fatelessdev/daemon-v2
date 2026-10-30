---
name: eval-hillclimb
description: Improve a skill, prompt, agent setting, guideline, or validation hook through controlled experiments measured with eval runs (sometimes called hill-climbing a benchmark), including long autonomous improvement loops (an "RSI loop", "slow-cook", or "keep optimizing"). Use when asked to iterate on a change until it measurably improves results. Not for reading one run or explaining failures without changing anything; use eval-runs.
---

# Eval hill-climb

Run a bounded loop: baseline, diagnose, one change, measure, keep or discard.
This skill owns the loop, not a second harness or launch path. Start and read
eval runs as `eval-runs` describes. When no dataset measures the target yet,
build one with `dataset-create` first. When the target has its own runner and
scorer, use them.

## 1. Bound the work

State the objective, minimum meaningful improvement, safety and precision
floors, latency and cost limits, time budget, concurrency, and maximum full
runs. Never read "keep iterating" as unbounded spend. Paid eval runs, edits to
the target, and publishing each need authorization for that scope.

Keep each candidate's runs and outputs separate. Creating worktrees requires
explicit instruction; an optimization request alone does not authorize one.
Preserve user work, and do not fold cleanup or unrelated hardening into an
experiment.

## 2. Establish a valid baseline

1. Reuse the existing dataset and its verifiers. Confirm the expected results
   are derivable from what the agent can see; stop if success cannot be
   observed.
2. Check absolute validity gates, including secret leakage and held-out
   isolation, with the dataset under test checked as `dataset-create`
   describes; stop on a confirmed leak or hackable grader.
   A baseline with the same leak does not make a candidate valid.
3. Freeze the dataset version, task set, verifiers, the target's source and
   revision, agent version, model, reasoning effort, and relevant settings.
   Check that the skill or prompt under test was actually exposed and used, not
   just listed. Stop on a mismatch.
4. Prove the mechanism on one task, then a targeted slice, before a full run.
5. Read transcripts and raw rewards as well as summaries. Keep strict passes,
   reward, unscored trials, infrastructure errors, and repeats apart.

Record the hypothesis before each candidate run and its outcome after, with the
`experiment-ledger` skill when it is available and the user asked to track
experiments there. Otherwise keep one small record
of what the eval runs do not already hold: objective and stop rule, baseline
and candidate run IDs, the one declared difference, predicted wins and
regressions, results with denominators and cost, validity, and the keep or
discard decision. Do not overwrite a completed record; append a correction.

## 3. Diagnose and change one thing

Find the first failing step using representative failures and a matched
success. Separate missing context, unused context, lost handoffs, verifier
problems, and infrastructure from model behavior. Treat self-reflection and
generated labels as hypotheses, not ground truth, and keep evidence locators and
uncertainty.

Before editing, state the change, the failures it should fix, and the
regressions it might cause. Fix the existing implementation rather than adding
a workaround. Teach methods, not dataset answers, and check unrelated tasks.
Test changes separately before combining them.

For a failure that spans several steps, follow the evidence through discovery,
interpretation, handoff, filtering, and output. When a later step drops an
earlier finding, require a reason. For an ambiguous model decision, resume or
fork the session at the last valid state to ask what would have changed the
action, within the authorized model budget; check the answer against the
transcript and a matched success, since it is a hypothesis, not proof.

## 4. Measure from narrow to broad

Run a one-task mechanism proof, then a targeted slice, then a full comparable
eval run, then a check on held-out tasks before promotion. When only a scorer
or threshold changes, reuse cached predictions, bound to their source revision
and configuration. Keep task IDs and expected results matched; do not subtract
scores from unrelated datasets.

Use paired comparisons or repeats suited to how noisy the tasks are. Show
denominators and uncertainty; a small positive delta is not proof of
improvement or equivalence. A timed-out command is not a speedup, and a pass on
retry is not first-attempt reliability.

After each paid run, record the result, regressions, cost, validity, and next
gate before scheduling more. Keep invalid results out of comparisons but
preserve their artifacts. Do not retry unchanged deterministic failures.

## 5. Promote or stop

Promote only when the mechanism executed, the improvement exceeds expected
variance, every validity, safety, and resource guardrail passes, and held-out
results support the claim. Never overwrite the baseline. Once held-out results
inform tuning, those tasks are development data and a new held-out set is
needed.

Before promoting, check that the apparent ceiling is not an easy slice, a
broken verifier, an unavailable skill, a stale agent version, a leaked answer,
or missing telemetry, and that added output or prompt size did not hurt
precision. Ablate prompt sections and workflow steps when gains flatten, and
keep only complexity with demonstrated value.

Stop on the budget or time limit, the agreed patience window, unobservable
success criteria, an invalid verifier or provenance, a missing product
capability, or harness repair larger than the change itself. Stop if gains on
the target do not improve the user-facing result.

Return baseline and candidate run IDs, the exact delta, measured scope and
metrics, invalid results, accepted and rejected ideas, evidence, remaining
risks, and the stop reason. No qualifying candidate is an honest outcome.

## Long autonomous loops

For a long, mostly unattended loop (an "RSI loop", "slow-cook", or "keep
optimizing"), also:

- Ask the owner for a budget before the first paid run, with the expected cost
  per run counting every session the workflow spawns, and again before any
  run that would exceed what is left. "Keep going" is never more budget. At
  the budget, stop paid runs, record spend, and continue with free work.
- Use the cheapest measurement that answers the question: rescore or replay
  saved outputs first, then a screening slice of about a dozen tasks with
  several variants against one shared control, then the validation split for
  finalists and a second domain, and the held-out set once per candidate you
  intend to ship.
- Before tuning, find where results are lost and how much identical runs
  vary; resampling fixes variance-bound misses, new information fixes
  capability-bound ones. Rank a varied idea list by headroom and cost.
- Ship product changes behind a flag that defaults off, only after the second
  domain and the held-out run agree. Prepare PRs with results and run IDs;
  push or change live configuration only when the owner asks.
- Lead the report with the headline gain in actual numbers, then cost and
  time against the baseline, then guard metrics.
- While the owner is away, keep working without blocking on them. Stop paid
  work at the budget, on a platform outage, or when two batches find nothing
  above noise and no new lever remains.

## Parallel work

Delegate only independent, substantial questions, and only when the user asks
or project instructions require it. One coordinator owns edits, paid runs, and
acceptance, and one writer owns each artifact. Give each worker its inputs, the
exact question, expected evidence, budget, and stop condition. Record worker
task IDs and output locations, inspect their evidence rather than liveness, and
cancel only the IDs you recorded.
