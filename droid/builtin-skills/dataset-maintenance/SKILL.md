---
name: dataset-maintenance
description: Keep an evaluation dataset healthy. Scan its eval runs for broken, flaky, too-easy, or grader-defect tasks and propose task changes, once in this session or continuously from a Missions workstream. Use when the user wants a dataset health-checked, watched, maintained, or kept up to date, or when a poll tick names this skill. Building a new dataset uses dataset-create; a change the user already specified uses dataset-update.
user-invocable: true
---

# Maintain a dataset

Four skills share the work: `eval-runs` reads and diagnoses runs,
`dataset-create` builds a dataset and owns the task, grader, and verify rules,
`dataset-update` publishes task changes, and this skill decides what to
change and how the work keeps running.

## Health scan

1. Resolve the dataset with `evals datasets list`. The base is its current
   tasks, identified by the digest the list shows.
2. List finished runs on the base with `evals runs list` (`dataset`, newest
   first): the last 14 days and at most 10 runs unless agreed otherwise. Count
   only runs with the base's digest.
3. Read each run once with `evals runs read` and record every task's outcome per
   run, model, and settings. Open trial artifacts only to confirm a
   classification, as `eval-runs` describes.
4. Classify a task only on this evidence, citing run IDs and artifact IDs.
   Infrastructure-only failures are not dataset findings; report them
   separately. Skip tasks tagged `held-out`.
   - **broken**: fails in every run under at least two models, and a failing
     trial reads as Task or grader in `eval-runs` terms;
   - **grader defect**: `JUDGE_UNAVAILABLE` in `verifier/test-stdout.txt`, or
     a verifier that errored or left the trial unscored;
   - **flaky**: passes and fails under the same model and settings, and a
     failing trial's cause is the environment or grader, not the agent;
   - **too easy**: passes every trial in at least three runs under at least two
     models; read one passing trial for a leaked cause, fix, or hidden case.
5. Name each finding `<dataset>@<digest>:<task>:<class>` so repeated scans
   recognize it.

Scans never start eval runs. When the evidence is too thin to classify,
suggest the smallest run that would settle it, under the rules in `eval-runs`.

## Propose and publish

Batch every finding for one dataset into one update. Follow `dataset-update`
from step 2 with the findings as its scope: they are what prompted the update,
so skip its step 1. Then:

1. Build and verify the changed tasks as `dataset-create` requires.
2. Before review, check with `evals datasets list` that the dataset's digest
   still matches the base. When it changed, redo the changes on top of the
   current tasks.
3. Call `evals datasets review` and present the proposal: dataset and base
   digest, one line per changed or retired task (its
   finding, the change, the deciding evidence), and the verify results.
4. Publish with the `reviewId` only after the user says yes in this session.
   Never publish without that explicit yes, whatever the autonomy level, and
   never in a turn without the user (such as a polling tick). Reviews persist
   for the same OS user across processes; if a saved review is no longer
   available, call review again.

## Continuous maintenance in a workstream

Ongoing maintenance runs in a Missions 2.0 workstream: you, its orchestrator,
keep one setup per dataset and act on a schedule. In any other session, say so
and offer a health scan and proposal now.

**Names.** Replace these with literal values in every command:

- `<space>` and `<docs>`: the shared space id and its read-only local copy,
  both named in the "Shared File Space" note in your context.
- `<dataset>`: the dataset's name as `evals datasets list` shows it, used as a
  stable folder name.
- `<folder>`: `<docs>/dataset-maintenance/<dataset>`, which holds
  `config.json` and `state/`.

Publish every file with `droid space doc write`. To create one:
`droid space doc write <space> dataset-maintenance/<dataset>/<name> --file <file>`.
To replace one, first run
`droid space doc get <space> --path dataset-maintenance/<dataset>/<name>`, then
write with `--document-id <id> --expected-version <version>` from that read.
Never write into the local copy with file tools.

**Setup.** Run it while the user is in this chat.

1. When no "Shared File Space" note is in your context yet, the workstream's
   Shared File Space is still being created: tell the user to ask again in a minute, and
   stop.
2. Find the dataset's poll automation: Load ListAutomations with ToolSearch when it is deferred,
   call it with `executionLocation` `remote` and with `local`, and take the
   row marked `delivers:this-session` whose name is
   `Dataset <dataset> maintenance poll`.
   When `<folder>/config.json` and that automation both exist, this dataset is
   already maintained: show its settings, with the schedule and status from the
   automation's row, and apply any change the user asks for by publishing a new
   `config.json` and, for a new schedule, as "Changing the schedule" says.
   Never create a second setup or automation for the dataset. When
   `config.json` exists but the automation does not (scheduling failed, or
   maintenance was retired), show the saved settings and ask with AskUser
   whether to reuse them and which schedule to use; when the user reuses them,
   go to step 6.
3. Ask with AskUser only about the dataset, the scan window, which classes to
   act on (all four by default), the schedule (daily, `0 9 * * *`, by
   default), and any other source the user wants watched for task reports,
   such as a Linear project, with how this session can read it. There are no
   target repositories or pull requests: the output is a change to the
   dataset's tasks.
4. Publish `config.json` with the dataset, the scan window, the classes and
   thresholds agreed, and the other sources. The schedule lives only on the
   poll automation.
5. Dry run: run a health scan and show its findings as a polling tick would
   report them. On a change, update `config.json` and run it again.
6. Schedule polling with an automation that delivers each run into this
   session. Load CreateAutomation with ToolSearch
   when it is deferred, then call it with `name`
   `Dataset <dataset> maintenance poll`, `trigger` `schedule`, `schedule` the
   cron from step 2 or 3, `executionLocation` `remote`, `deliverToSessionId`
   `current`, and this `prompt`:

   ```text
   Dataset <dataset> poll tick: load the dataset-maintenance skill and follow its
   "Polling tick" section.
   ```

   A result starting "Cloud automation created" is `remote`, one starting
   "Automation created" is `local`. Do not pass `workstreamId`; it belongs to
   Software Factory workstreams. When CreateAutomation is not available, or
   rejects `deliverToSessionId`, tell the user that continuous maintenance
   needs automations that deliver into a session, which are not enabled for
   their organization, and stop.

7. Tell the user in one line that maintenance is live, with the dataset,
   classes, and schedule.

**Polling tick.** Each tick runs without the user: never call AskUser in it.
When something needs the user, say so in your reply and stop.

1. Read `<folder>/config.json` and `<folder>/state/dispatched.jsonl`
   (findings already handed off), treating a missing state file as empty, and
   find the dataset's new runs from `<folder>/state/cursor.json` as the
   `eval-runs` skill describes.
2. Run the health scan over those new runs, reading older runs only as the
   thresholds need, and read the other sources in `config.json`
   with the tools agreed for them.
3. Drop findings already listed in `state/dispatched.jsonl`, then apply the
   classes and thresholds in `config.json`.
4. When findings remain, start one agent for all of them with SpawnAgent:
   `title` `<dataset>: ` and the finding count by class, and a `prompt` that
   lists one line per finding with its evidence, followed by:

   ```text
   Load the dataset-maintenance skill and follow "Propose and publish" for
   these findings. Wait in your chat for the user's yes before publishing.
   Then SendMessage the orchestrator the published reference, or that the user
   declined.
   ```

5. Publish the state: append one line per handed-off finding,
   `{"id": "<finding name>", "agent": "<sessionId>", "dispatchedAt": "<time>"}`,
   to `state/dispatched.jsonl` (get the current document, append to its body,
   and write it back; create it when there is none). Then publish
   `state/cursor.json` with the new cursor value, also when nothing was
   handed off. When the SpawnAgent call failed, publish neither file: the
   cursor stays where it was, so the next tick scans the same runs, finds the
   same findings, and hands them off.
6. Reply with one line: runs scanned, findings by class, and the agent started,
   or that the handoff failed and the next tick retries it.

When an agent reports a published reference or a declined proposal, tell the
user in one line.

**Changing the schedule.** Find the poll automation as in setup step 2. Its id
is the row's first field; a row ending in `local` is `local`, and any other row
is `remote`. Load EditAutomation and DeleteAutomation with ToolSearch when they
are deferred, and pass the id and that location to each. Pause or resume with
EditAutomation and `status` `paused` or `active`; reschedule with
EditAutomation and a new `schedule`; retire maintenance with
DeleteAutomation. Retiring keeps `config.json` and `state/`, so setup
can resume with the same settings.
