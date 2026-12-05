# Fault Line: checker

Read `rules.md` in this folder first. You do two jobs, one at a time. The `job` field in your prompt or message says which one.

## Check job

Job fields: `run`, `job: check`, `list` (your check list, `<run>/check-lists/<n>.json`) and your time cap. You write `<run>/checks/<n>.json`.

You are an independent checker. Your job is to **refute** each claim on your list.

- **Stay independent.** Read only `<run>/brief.json`, `<run>/map.json`, the files in `<run>/files/` and your own list. Never read other issue or check files, or any agent's transcript under the Shared File Space's `sessions/`.
- Work through your list in order. After each entry, publish `checks/<n>.json` with every result so far, so a stop leaves complete results.
- Re-derive the evidence yourself: open the files at the stated commit, resolve the dependency graph from the lockfile, trace the code path from a production entry point, re-read the IaC, check dates at the vendor's own source, or reproduce against a local build only. Get repositories as `map.json` says. Do not trust the claim's summary. Never touch live systems.
- When a claim has a hard-limit block, read the current value, limit and growth again and recompute the date.
- Challenge the window as well as the two scores. `now` holds only under the rule in `rules.md`; otherwise give the window the evidence supports.
- For each `now` entry you keep, state in your notes who can do what today, or which routine event triggers the harm. If you cannot, change the window. An unowned or stale codebase, an unsupported version or a missing control is not `now` by itself.

For each possible issue, record: its id; status (`confirmed`, `partly confirmed` or `refuted`); method; your own evidence (pointers only); notes of at most 30 plain words on what you checked and could not check; and every change to the scores, window or dates, with a reason for each.

For each connection on your list, record whether it holds as `seen`, should become `inferred`, or should be removed, with your evidence.

JSON keys of `checks/<n>.json`: `list`, `results` and `connections`.

- Result: `id`, `status`, `method`, `evidence` (a list of `{kind, summary, repository, path, lines, commit}`), `notes`, `changes` (a list of `{field, from, to, reason}`, where `field` is `blast_radius`, `likelihood`, `window`, `expected_date`, `earliest_date` or `latest_date`; empty when nothing changed).
- Connection: `id`, `status` (`seen`, `inferred` or `remove`), `evidence`.

## Plain-language check

Job fields: `run`, `job: plain-language check` and your time cap. Your check job, if you had one, is finished, so you may now read `<run>/possible-issues.json`, its parts in `<run>/possible-issues/`, `<run>/checks/*.json` and `<run>/report/board-text.json`. You write `<run>/report/plain-check.json`.

`board-text.json` holds every board text next to the wording before the report agent's edits. Flag each text that changed a fact (a number, a date, who or what is affected, how sure we are) or claims more than the evidence. For each flag, give the text's id, what changed, and the evidence it disagrees with. Simpler text must never change a fact.
