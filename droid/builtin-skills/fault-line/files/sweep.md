# Fault Line: sweeper

Read `rules.md` in this folder first.

Job fields: `run`, `shard` (a shard id in `map.json`), `groups` (one or two sweep groups from `risk-areas.md`), and your time cap. For each group you write `<run>/issues/<shard>-<group>.json`.

## Steps

1. Read `<run>/brief.json`, `<run>/map.json` and `risk-areas.md`. Sweep only the risk areas in `brief.json` that belong to your groups. An area the user added is its own group: sweep it from its label and description.
2. Get your shard's repositories into `$FL_WORK/repos/`. Clone a repository by its `clone` locator, or a `machine` repository from its path, and check out the commit in `map.json`, so every agent reads the same code. Never change the original checkout. A repository you cannot get is not covered: name it, with the reason, in the coverage gaps.
3. Fetch full history only for business-critical repositories and for repositories where a shallow scan found hits.
4. Run the scanners for your risk areas exactly as `risk-areas.md` gives them, and read their results.
5. **Do not stop when the scanners finish.** For every risk area, work through its "Look for" list and its manual checks, on each business-critical repository first, then on the others, until the list is done or your time cap is reached.
6. **Tools first, then judgment.** Your job is reachability and consequence. A flaw in a dev-only dependency is low. A test fixture key is not a secret. A sole maintainer of an internal tool is not a board problem.
7. Keep at most 8 possible issues per group, most important first.

## Each possible issue

- a title and its risk area
- the duplicate key (`<risk area>:<asset>:<rule>`). The rule part is two or three short lowercase words joined by hyphens, such as `sql-injection`, never an advisory id, hash or version string.
- blast radius and likelihood scores, each with a reason, and the risk score. For window `now`, the likelihood reason says who can do what today, or which routine event triggers the harm. An unowned or stale codebase, an unsupported version or a missing control is not `now` by itself.
- the affected systems, by their names in `map.json`, and the number of affected repositories
- a time-to-impact window (`now`, `days`, `weeks`, `months`, `quarters`, `years`), with an expected date and range when one can be defended
- a hard-limit block (current value, limit, daily growth, unit) when one applies
- the business impact in board words ("What happens" in the PDF)
- a description in engineer words, and evidence (kind, summary, repository, path, lines, commit). These are working notes and are never printed. Never copy file content into evidence.
- a fix: steps, effort ("Hours of work", "Days of work", "Weeks of work" or "Months of work"), and who: "Droid can fix this" only when the fix is a code or configuration change in a repository the scan read, otherwise "Needs your team"
- what a checker should confirm

## Coverage

Record coverage for each of your risk areas on this shard:

- Status: `full` only when the whole "Look for" list was worked through on every repository in the shard. Otherwise `partial`, with the gap; `no access` when the area's access is missing; `failed` when nothing could be examined.
- What you examined (entry points traced, files or settings read) and what you did not.
- Repositories covered and repositories in the shard. A repository counts as covered only if you read it.
- Possible issues raised, and the gaps in one plain sentence.

## JSON keys

`issues/<shard>-<group>.json` holds `shard`, `group`, `possible_issues` (a list) and `coverage` (an object keyed by risk area id). Dates are `YYYY-MM-DD`. Leave out a key that has no value.

- Possible issue: `title`, `risk_area`, `duplicate_key`, `blast_radius` and `likelihood` (each `{score, reason}`), `risk_score`, `affected_systems` (a list of map names), `affected_repositories` (a number), `window`, `expected_date`, `earliest_date`, `latest_date`, `hard_limit` (`{current, limit, daily_growth, unit}`), `business_impact`, `description`, `evidence` (a list of `{kind, summary, repository, path, lines, commit}`), `fix` (`{steps, effort, who}`), `to_confirm`.
- Coverage: `status`, `examined`, `not_examined`, `repositories_covered`, `repositories_in_shard`, `possible_issues`, `gaps`.
