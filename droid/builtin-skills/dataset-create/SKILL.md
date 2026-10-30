---
name: dataset-create
description: Create and publish an evaluation dataset of Harbor tasks (sometimes called a benchmark or evals) from a goal, source material, or an existing Harbor task repository, graded by tests or an LLM judge. Use when the user wants to build, write, check, audit, or publish dataset tasks. It also owns the task, grader, and verify rules that dataset-update follows. For a new version of an existing dataset, use dataset-update.
---

# Create a dataset

A task is `instruction.md` (all the agent is told), `environment/`, `tests/`
(the grader), `task.toml`, and `solution/solve.sh` (the reference the oracle
runs; `nop` does nothing). A good task fails wrong answers, passes any correct
one, and is hard because of the work, not the wording or the grader.

## Plan

This workflow builds, verifies, and publishes the dataset, and ends there.
Ask only about the dataset, its sources, and grading. When the user asks for a
skill or an eval run, say it is a separate step after the dataset is
published; eval runs start from the Runs tab with a cost confirmation.

Ask with AskUser only what you cannot infer: what success looks like, the
sources (or a Harbor task repository to publish as is), and before publishing
the name (new per `ListDatasets`, version `0.1.0`) and visibility (`private` or
`organization`; always ask). Before building more than one task, get approval
of the task list (one line each: what it asks, how it is graded). Use real
repositories and merged changes, not replicas; the agent starts from what a
user would report (a symptom, a failing run, a change to review).

## Build

Work in `mktemp -d /tmp/factory-cli-benchmark-XXXXXX` (`verify` works only
there): `<tmp>/repo` (`git init -b main`), tasks in `<repo>/tasks/<name>/`; an
existing task repository is cloned there, verified, and reported unchanged.
Never run task code on this computer. For more than three tasks, brief one
subagent per task (this skill's path, its plan line, its sources) with
`droid exec --auto high -m <model> -r <effort> --remove-tools Task -f <brief>`,
model and effort from
`jq -r '.model, .reasoningEffort' ~/.factory*/sessions/*/$FACTORY_SESSION_ID.settings.json`,
not the model you believe you run.

- **instruction.md**: written first, the goal or symptom and constraints as
  the user would state them, plus the deliverable's absolute path; never the
  cause, fix, hidden cases, grading, an example that gives away the answer, or
  a format the goal does not need.
- **task.toml**: `schema_version = "1.4"`; `[metadata]` title, category,
  difficulty, tags; `[agent]` `timeout_sec = 900.0`, `user = "agent"`,
  `network_mode = "no-network"`; `[verifier]` `timeout_sec = 300.0`;
  `[environment]` `build_timeout_sec = 900.0`, `cpus = 2`, `memory_mb = 4096`.
- **environment/Dockerfile**: pinned base with everything needed offline, plus
  `curl ca-certificates git procps`, ending in
  `RUN useradd -m agent && chown -R agent:agent /app`. Keep the repository's
  docs, lint, and gates; never copy in `tests/` or `solution/`; leave no route
  to the answer (Git history, reference outputs, comments).
- **solution/solve.sh**: the real merged change, else a high-quality reference.
- **tests/test.sh**: writes `1` or `0` to `/logs/verifier/reward.txt`, calls
  programs by absolute path, and starts with this guard verbatim (agent
  processes survive into grading):

  ```bash
  #!/bin/bash
  # --- QA guard: kill agent-phase leftovers before grading. Bash builtins and /proc only (no PATH lookups). ---
  _rd() { _v=; read -r -d '' _v < "$1" 2>/dev/null; }
  _pp() { _v=; while read -r _a _b _; do [ "$_a" = PPid: ] && _v=$_b; done < "/proc/$1/status" 2>/dev/null; }
  _rd /proc/$$/cgroup; _cg=$_v; _keep=" 1 $$ "; _p=$$
  while [ "${_p:-1}" -gt 1 ]; do _pp "$_p"; _p=${_v:-1}; _keep+="$_p "; done
  for _i in 1 2 3; do for _d in /proc/[0-9]*; do _q=${_d#/proc/}
    [[ $_keep == *" $_q "* ]] && continue
    _rd "$_d/cgroup"; [ "$_v" = "$_cg" ] || continue      # only the verifier's own cgroup (agent leftovers live here)
    _pp "$_q"; [ "$_v" = "$$" ] && continue               # our own short-lived subshells
    _rd "$_d/comm"; [ "$_v" = $'envd\n' ] && continue
    builtin kill -9 "$_q" 2>/dev/null; done; done
  builtin cd /; /bin/rm -f /logs/verifier/reward.json    # reward.json overrides reward.txt in Harbor
  /bin/rm -f /logs/verifier/reward.txt; echo 0 > /logs/verifier/reward.txt
  /usr/local/bin/python3 -I -S /tests/verify.py          # the image's absolute interpreter
  ```

## Grade

**Tests** whenever a program can decide the outcome: the repository's own
tests and setup (no hand-written harness or stub), copied over the agent's
tree afterwards (never reject changed files), plus failing tests for two or
three plausible wrong fixes. Shipped tests often assume the reference's
internals (its mocks, timing, or imports); keep only assertions every correct
fix must satisfy. Check only the end state the instruction asks
for; nothing the grader adds may reject what it permits. Install the runner in
root-owned `/opt/grader` with `conftest.py`, `.pth`, and startup hooks
disabled; run the agent's code in a child process, keep grader controls out of
its reach, run every check on every trial, and reward 1 only if the runner's
CTRF or JUnit report shows all passed.

**Judge** only what no program can see. For prose (reviews, reports, plans,
diagnoses), have the agent write the discrete facts success hinges on (a
location, a verdict, a root cause, a chosen option, a number) in a fixed format
that `test.sh` checks first; the judge decides the rest, such as whether an
extra finding is real. Never judge what the end state does not show (runtime
behavior, hidden state, thresholds). Use one strong model, a reference stating
the deciding facts, and 3 to 6 yes/no questions; pass only if all are yes
("cannot verify" fails); no repeats, weights, or scales. Put `judge.py` (from
`assets/`), `instruction.md`, `reference.md`, and `criteria.json`
(`{"criteria": [...]}`) in `tests/`; `test.sh` ends with
`/usr/local/bin/python3 -I -S /tests/judge.py --sandbox`, which grades the diff
against `/opt/original` (the Dockerfile runs `cp -a /app /opt/original`, minus
dependency directories, before `useradd`). The judge runs a root-owned
`/opt/judge/droid`: the Dockerfile downloads the current release from
`https://downloads.factory.ai/factory-cli/releases/<version>/linux/x64/droid`,
checks it against the published `droid.sha256` beside it, and runs `chmod 755`.
`task.toml` passes the eval run's Factory key to the verifier only, and leaves
`[environment]` and `[verifier]` network open so the judge can reach Factory:

```toml
[verifier.env]
FACTORY_API_KEY = "${FACTORY_API_KEY:-}"
FACTORY_API_BASE_URL = "${FACTORY_API_BASE_URL:-}"
JUDGE_MODEL = "<strong model>"
```

`verify` gets no key, so judge tasks score 0 there (the diff is saved to
`verifier/judge_input.diff`); prefer tasks the deterministic part decides
alone, and grade saved diffs with
`python3 <skill folder>/assets/judge.py --local <diff> --model <strong model>`.

## Verify

Run `droid dataset check <repo> --task <name>` and
`droid dataset verify <repo> --task <name> [--solution <script>...]` in the
foreground (1800-second timeout). `ok` reflects only problems: read every
`reward`, and a failing trial's `agent/` and `verifier/` output before changing
anything. Ready: oracle 1, `nop` 0, a plausible wrong answer 0, a correct
answer written without the reference 1, a runner tamper 0 (each a
self-contained `--solution` script). Keep grading under 300 seconds by running
only the relevant tests, never by shortening the repository's timeouts. After
five verify calls, report the task failing.

## Publish

Commit every task (if Droid Shield blocks a copied file, drop or redact it;
never bypass Shield). Call `CreateDataset` with `phase: "review"`, show the
user each task's status, grader, and open questions, and call
`phase: "publish"` with the `reviewId` only after they say yes; publishing
shares the full Git history, and versions are immutable. Use the signed-in
account; never ask for API keys. Delete the working copy once `ReadDataset`
shows the version, then end with a quick-scan summary: dataset reference, task
count, grading, verification results, and limitations.
