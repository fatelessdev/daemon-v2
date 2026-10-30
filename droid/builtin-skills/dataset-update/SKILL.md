---
name: dataset-update
description: Publish a new version of an existing evaluation dataset. Fix, extend, reword, harden, or retire tasks in a dataset that already exists, check out its published source, edit only those tasks, and review and publish the next version. Use when the user wants to change, fix, or version a dataset or its tasks that already exist; new datasets use dataset-create.
---

# Update a dataset

Turn a published version (the base) into its next version, changing only the
tasks that should change (possibly none). Follow `dataset-create` for every
added or changed task.

1. In one AskUser round, confirm what prompted the update and which tasks it
   concerns. A request about agents, skills, or runs is not a dataset change;
   say so and stop. Find the base with `ListDatasets` unless named; public
   datasets cannot be updated.
2. Diagnose only those tasks from the base's eval runs (`eval-runs`). For a
   too-easy task, read a passing trial: was the cause, fix, or a hidden case
   handed over, did the grader accept a wrong result, or was the real problem
   solved? If the tasks already measure what the user wants, say so and stop.
   To harden, replace or add tasks as `dataset-create` describes; stated
   requirements and added checks make tasks longer, not harder. A task that
   failed only through a defect may be easy once fixed; report it. A judge task
   whose `verifier/test-stdout.txt` shows `JUDGE_UNAVAILABLE` in eval runs has a
   grader defect: bring its `judge.py` and judge setup up to date with
   `dataset-create`.
3. Get approval for one line per change (add, fix, reword, retire) and the
   version: patch for fixes that keep what counts as correct and how hard it
   is, minor for added tasks, major for retiring tasks, changing success, or
   making tasks harder (minor instead of major below `1.0.0`).
   Leave `held-out` tasks unchanged unless asked; keep the base's visibility.
4. `ReadDataset` with `checkout` set to `<tmp>/repo`
   (`mktemp -d /tmp/factory-cli-benchmark-XXXXXX`); `main` is the base, tagged
   `published`. Commit on `main` without rewriting history, following the
   repository's conventions. Publish with a description from
   `git diff --stat published..HEAD` plus one line per changed task.
