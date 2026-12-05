---
name: dataset-update
description: Change the tasks of an existing evaluation dataset. Fix, extend, reword, harden, or retire tasks in a dataset that already exists, check out its source, edit only those tasks, and review and publish them as the dataset's new tasks. Use when the user wants to change or fix a dataset or its tasks that already exist; new datasets use dataset-create.
---

# Update a dataset

Edit a dataset's current tasks (the base) and publish the result as its new
tasks, changing only the tasks that should change (possibly none). Publishing
replaces the dataset's task list; a changed task gets a new digest, so its
earlier trials stop counting toward new runs. Every added or changed task
follows `dataset-create`.

1. Confirm what prompted the update and which tasks it concerns; findings
   from `dataset-maintenance` already settle both. A
   request about agents, skills, or runs is not a dataset change. Find the
   base with `evals datasets list`.
2. Diagnose those tasks from the base's eval runs (`eval-runs`) before
   editing; if they already measure what the user wants, say so and stop.
   Added requirements or rewording make tasks longer, not harder; to harden,
   replace or add tasks.
3. Get approval for one line per change (add, fix, reword, retire), at the
   `evals datasets review` step when findings set the scope. Leave
   `held-out` tasks unchanged unless asked; keep the base's visibility.
4. `evals datasets checkout` with `directory` set to `<tmp>/repo`
   (`mktemp -d /tmp/factory-cli-benchmark-XXXXXX`); `main` is the base,
   tagged `published`. Commit on `main` without rewriting history, and
   publish under the same dataset name with a description from
   `git diff --stat published..HEAD` plus one line per changed task.
