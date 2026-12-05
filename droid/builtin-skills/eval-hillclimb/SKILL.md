---
name: eval-hillclimb
description: Improve a skill, prompt, agent setting, guideline, or validation hook through controlled experiments measured with eval runs (sometimes called hill-climbing a benchmark), including long autonomous improvement loops (an "RSI loop", "slow-cook", or "keep optimizing") and continuous ones run from a Missions workstream. Use when asked to iterate on a change until it measurably improves results, or when a poll tick names this skill. Not for reading one run or explaining failures without changing anything; use eval-runs.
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
3. Freeze the dataset's tasks (its digest), task set, verifiers, the target's
   source and revision, agent version, model, reasoning effort, `nTrials`, and
   relevant settings.
   Check that the skill or prompt under test was actually exposed and used, not
   just listed. Stop on a mismatch.
4. Prove the mechanism on one task, then a targeted slice, before a full run.
5. Read transcripts and raw rewards as well as summaries. Keep strict passes,
   reward, unscored trials, infrastructure errors, and repeats apart.

Record the hypothesis before each candidate run and its outcome after. Keep one
small record of what the eval runs do not already hold: objective and stop rule, baseline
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

## Continuous loops in a workstream

A loop that runs across days runs in a Missions 2.0 workstream: you, its
orchestrator, keep one setup per target and test one candidate per tick,
following "Long autonomous loops". In any other session, say so and run a
bounded loop now.

**Names.** Replace these with literal values in every command:

- `<space>` and `<docs>`: the shared space id and its read-only local copy,
  both named in the "Shared File Space" note in your context.
- `<target>`: a short, stable, lowercase name for the target, such as the
  skill or setting name, used as a folder name.
- `<folder>`: `<docs>/eval-hillclimb/<target>`, which holds `config.json`,
  `experiments/`, and `state/`.

Publish every file with `droid space doc write`. To create one:
`droid space doc write <space> eval-hillclimb/<target>/<name> --file <file>`.
To replace one, first run
`droid space doc get <space> --path eval-hillclimb/<target>/<name>`, then write
with `--document-id <id> --expected-version <version>` from that read. Never
write into the local copy with file tools.

**Setup.** Run it while the user is in this chat.

1. When no "Shared File Space" note is in your context yet, the workstream's
   Shared File Space is still being created: tell the user to ask again in a minute, and
   stop.
2. Find the target's poll automation: Load ListAutomations with ToolSearch when it is deferred,
   call it with `executionLocation` `remote` and with `local`, and take the
   row marked `delivers:this-session` whose name is
   `Target <target> hill-climb poll`.
   When `<folder>/config.json` and that automation both exist, this target
   already has a loop: show its settings, with the schedule and status from the
   automation's row, and apply any change the user asks for by publishing a new
   `config.json` and, for a new schedule, as "Changing the schedule" says.
   Never create a second setup or automation for the target. When
   `config.json` exists but the automation does not (scheduling failed, or the
   loop was retired), show the saved settings and ask with AskUser whether to
   reuse them and which schedule to use; when the user reuses them, go to step 6.
3. Ask with AskUser for the bounds in section 1, the target and its
   repository, the dataset that measures it, the budget per candidate and in
   total, and the schedule (nightly, `0 2 * * *`, by default). Those answers
   authorize paid runs within the budget.
4. Publish them, except the schedule, to `config.json`, and publish it again
   with every correction the user gives later. The schedule lives only on the
   poll automation.
5. Dry run: show the baseline from existing runs and the first candidate a
   tick would test.
6. Schedule polling with an automation that delivers each run into this
   session. Load CreateAutomation with ToolSearch
   when it is deferred, then call it with `name`
   `Target <target> hill-climb poll`, `trigger` `schedule`, `schedule` the
   cron from step 2 or 3, `executionLocation` `remote`, `deliverToSessionId`
   `current`, and this `prompt`:

   ```text
   Target <target> poll tick: load the eval-hillclimb skill and follow its
   "Polling tick" section.
   ```

   A result starting "Cloud automation created" is `remote`, one starting
   "Automation created" is `local`. Do not pass `workstreamId`; it belongs to
   Software Factory workstreams. When CreateAutomation is not available, or
   rejects `deliverToSessionId`, tell the user that continuous loops need
   automations that deliver into a session, which are not enabled for their
   organization, and stop.

7. Tell the user in one line that the loop is live, with the target, dataset,
   budget, and schedule.

**Polling tick.** Each tick runs without the user: never call AskUser in it.
When something needs the user, say so in your reply and stop.

1. Read `<folder>/config.json`, every record under `<folder>/experiments/`,
   and `<folder>/state/dispatched.jsonl` (candidates already handed off),
   treating a missing state file as empty. Find the dataset's new runs from
   `<folder>/state/cursor.json` as the `eval-runs` skill describes. Never
   start eval runs yourself.
2. When recorded spend has reached the total budget or a stop rule above
   holds, start nothing and say why in your reply. When a candidate in
   `state/dispatched.jsonl` has no record yet, look up its `agent` with
   ListAgents. While that agent is still working, start nothing and say so.
   When it is no longer working (idle, finished, failed or archived), find the
   eval runs it started, from the run IDs in its transcript (read it with
   ViewSession, paging back with `cursor`). While any of them is still queued or
   running, start nothing and say so: it keeps spending. Once all of them have
   ended, publish `experiments/<candidate id>.md` for it, marked interrupted:
   no promotion, the agent's state, and the final spend of those runs. Add
   that spend to the recorded spend and check the total budget again, as the
   first sentence of this step says, before going on to step 3.
3. Otherwise pick the most promising candidate no record has tried, with the
   id `<target>/<newest run ID>`. When a record or a `state/dispatched.jsonl`
   entry already uses that id, as after an interrupted candidate that started
   no run, add the lowest free suffix: `<target>/<newest run ID>-2`, then
   `-3`. Start one agent for it with
   SpawnAgent: `title` the hypothesis, and a `prompt` that gives the candidate
   id, the baseline run ID, the one change, the failures it should fix, the
   regressions it might cause, and its budget, followed by:

   ```text
   Load the eval-hillclimb skill and test this candidate within its budget:
   make the one change on a new branch of the target repository, then measure
   and decide as its sections 2 to 5 describe. Write the record to
   eval-hillclimb/<target>/experiments/<candidate id>.md in the workstream's
   shared space and never rewrite an earlier record. When the candidate is
   promoted, open a pull request with the baseline and candidate run IDs and
   the delta; never merge it or change live configuration. Then SendMessage
   the orchestrator the outcome.
   ```

4. When SpawnAgent succeeded, append
   `{"id": "<candidate id>", "agent": "<sessionId>", "dispatchedAt": "<time>"}`
   to `state/dispatched.jsonl` (get the current document, append to its body,
   and write it back; create it when there is none). Then publish
   `state/cursor.json` with the new cursor value, also when no candidate was
   started. When the SpawnAgent call failed, publish neither file, so the next
   tick reads the same runs and picks the candidate again.
5. Reply with one line: spend so far against the budget, and the candidate
   started or why none was.

When an agent reports its outcome, tell the user in one line, with the pull
request when one was opened.

**Changing the schedule.** Find the poll automation as in setup step 2. Its id
is the row's first field; a row ending in `local` is `local`, and any other row
is `remote`. Load EditAutomation and DeleteAutomation with ToolSearch when they
are deferred, and pass the id and that location to each. Pause or resume with
EditAutomation and `status` `paused` or `active`; reschedule with
EditAutomation and a new `schedule`; retire the loop with DeleteAutomation. Retiring keeps `config.json`, `experiments/` and `state/`,
so setup can resume with the same settings.

## Parallel work

Delegate only independent, substantial questions, and only when the user asks
or project instructions require it. One coordinator owns edits, paid runs, and
acceptance, and one writer owns each artifact. Give each worker its inputs, the
exact question, expected evidence, budget, and stop condition. Record worker
task IDs and output locations, inspect their evidence rather than liveness, and
cancel only the IDs you recorded.
