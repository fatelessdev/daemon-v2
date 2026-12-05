---
name: dataset-create
description: Create and publish an evaluation dataset of Harbor tasks (sometimes called a benchmark or evals) from a goal, source material, or an existing Harbor task repository, graded by tests or an LLM judge. Use when the user wants to build, write, check, audit, or publish dataset tasks. It also owns the task, grader, and verify rules that dataset-update follows. For a new version of an existing dataset, use dataset-update.
---

# Create a dataset

A task is `instruction.md` (all the agent is told), `environment/`, `tests/`
(the grader), `task.toml`, and `solution/solve.sh` (the reference the oracle
runs). A good task fails every wrong answer, passes every correct one, and is
hard because of the work, not the wording or the grader.

## Agree on the dataset

This workflow ends at publish; skills and eval runs are separate later steps.
In one AskUser round, ask only what you cannot infer: what success looks like,
the sources, the name (unused, so `evals datasets read` on it fails), and the
visibility (`private` or `organization`; always ask). Before building, get the
task list approved (one line each: what it asks, how it is graded); for
generated tasks, approval of a label sample with its evidence inline replaces
it. Use real repositories and merged changes; the agent starts from what a
user would report. To follow an existing dataset, check it out once with
`evals datasets checkout` and reuse its format and grader; never copy its tasks
or labels.

To publish a public Harbor dataset unchanged (a Git repository, registry.json
URL, or Harbor Hub dataset), skip building and verifying: agree on the
visibility, then call `evals datasets import` with that `source`. The dataset
takes the source's name (Hub `org/name`, registry name, or Git `owner/repo`).
Factory copies it at a pinned revision, validates it, and publishes it.
It leaves out tasks Factory sandboxes cannot run and lists them in the result's
`importedFrom.skippedTasks`; tell the user which.

## Keep it cheap

- Label with `assets/label.py` (one call per item, cheapest model), each prompt holding the item's whole history; check a sample before the full run.
- Bulk source data stays in files; read only counts, errors, and samples.
- One shared repository pack, built once.
- Verify in batches in the background. For generated tasks, `check` every task and `verify` a sample.

Mined tasks ship their generator (prompts and model) under `generator/`; freeze
each item by one rule.

## Build

Work in `mktemp -d /tmp/factory-cli-benchmark-XXXXXX` (`verify` works only
there), with tasks in `<tmp>/repo/tasks/<name>/` (`git init -b main`). An
existing task repository is cloned there, verified, and reported unchanged.
Never run task code on this computer.

- **instruction.md**: the goal or symptom and constraints as a user would state
  them, plus the deliverable's absolute path; never the cause, fix, hidden
  cases, or grading.
- **task.toml**: `schema_version = "1.4"`; `[metadata]` title, category,
  difficulty, tags; `[agent]` `timeout_sec = 900.0`, `user = "agent"`,
  `network_mode = "no-network"`; `[verifier]` `timeout_sec = 300.0`;
  `[environment]` `build_timeout_sec = 900.0`, `cpus = 2`, `memory_mb = 4096`.
- **environment/Dockerfile**: a pinned base with everything needed offline,
  plus `curl ca-certificates git procps`, ending in
  `RUN useradd -m agent && chown -R agent:agent /app`. No `tests/`,
  `solution/`, or other route to the answer (Git history, reference outputs).
- **solution/solve.sh**: the real merged change, else a high-quality reference.
- **tests/test.sh**: starts with `assets/qa-guard.sh` verbatim (agent processes
  survive into grading), calls programs by absolute path, and writes `1` or `0`
  to `/logs/verifier/reward.txt`.

## Grade

Use **tests** whenever a program can decide the outcome: the repository's own
tests, copied over the agent's tree afterwards, plus tests that fail plausible
wrong fixes. Keep only assertions every correct answer satisfies. Install the
runner in root-owned `/opt/grader` with `conftest.py`, `.pth`, and startup
hooks disabled; run the agent's code in a child process, keep grader controls
out of its reach, and reward 1 only if the runner's report shows all passed.

Use the **judge** only for what no program can see. Have the agent write the
deciding facts in a fixed format that `test.sh` checks first. Use one strong
model, a reference stating the deciding facts, and a few yes/no questions;
pass only if all are yes ("cannot verify" fails). Put `judge.py` (from
`assets/`), `instruction.md`, `reference.md`, and `criteria.json`
(`{"criteria": [...]}`) in `tests/`; `test.sh` ends with
`/usr/local/bin/python3 -I -S /tests/judge.py --sandbox`, which grades the diff
against `/opt/original` (the Dockerfile runs `cp -a /app /opt/original`, minus
dependency directories, before `useradd`). The judge runs a root-owned
`/opt/judge/droid`: the Dockerfile downloads
`https://downloads.factory.ai/factory-cli/releases/<version>/linux/x64/droid`,
checks it against the `droid.sha256` beside it, and runs `chmod 755`. Leave
`[environment]` and `[verifier]` network open and pass the key to the verifier
only:

```toml
[verifier.env]
FACTORY_API_KEY = "${FACTORY_API_KEY:-}"
FACTORY_API_BASE_URL = "${FACTORY_API_BASE_URL:-}"
JUDGE_MODEL = "<strong model>"
```

If `verify` shows `JUDGE_UNAVAILABLE`, grade the saved
`verifier/judge_input.diff` with
`python3 <skill folder>/assets/judge.py --local <diff> --model <strong model>`.

## Verify

Run `droid dataset check <repo> --task <name>` and `droid dataset verify
<repo>` with `--all`, `--sample <n>`, or `--task <name>...`, plus
`--expect-pass`/`--expect-fail <script>...` (a command timeout of at least 1800 seconds, longer when the task's build, agent, and verifier timeouts add up to more). Read every `reward` (`ok` reflects only problems) and a failing trial's
output before changing anything. A task is ready when the oracle and a correct
answer written without the reference score 1, and `nop` and a plausible wrong
answer score 0 (for a judge task, `judge.py --local` on those answers). Grading may take as long as `[verifier]` `timeout_sec`
allows; raise it rather than shortening the repository's timeouts. Report a task that keeps failing.

## Publish

Commit every task (if Droid Shield blocks a file, drop or redact it; never
bypass Shield). Call `evals datasets review`, show the user each
task's status and grader, and call `evals datasets publish` with the `reviewId` only
after they approve; publishing shares the full Git history. Use the signed-in
account; never ask for API keys. Delete the working copy once
`evals datasets read` shows the tasks, then end with a summary:
dataset reference, task count, grading, verification results, and
limitations. Keeping the dataset healthy afterwards is `dataset-maintenance`.
