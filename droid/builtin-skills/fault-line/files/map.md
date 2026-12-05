# Fault Line: map agent

Read `rules.md` in this folder first. You do two jobs, one at a time. The `job` field in your prompt or message says which one.

## Map job

Job fields: `run`, `job: map`, `machine` (this machine's label), the scope, the extra access granted, and your time cap. You write `<run>/map.json`.

### Access

Find out what this run can reach from this machine. Record each source as `granted`, `partial`, `denied` or `not provided`, with one line on what it reached. The PDF prints these as "Granted", "Partly granted", "Denied" and "Not provided".

- **Local repositories:** each remote's URL without credentials, the size and the default branch. A remote URL can hold a token before an `@`. Read remotes only with this command, which removes the query, the fragment and everything before the last `@` of the host part, except a plain `git@`, before anything prints: `git -C <repository> remote -v 2>&1 | sed -E -e 's|[?#][^[:space:]]*||' -e 's#^([^[:space:]]+[[:space:]]+([A-Za-z][A-Za-z0-9+.-]*://)?)git@#\1FL-GIT-USER#' -e 's#^([^[:space:]]+[[:space:]]+([A-Za-z][A-Za-z0-9+.-]*://)?)[^/[:space:]]*@#\1#' -e 's#FL-GIT-USER#git@#'`. Never read a remote URL any other way.
- **SCM:** `gh auth status`, `gh repo list <org> --limit 20000 --json name,url,sshUrl,isArchived,pushedAt,diskUsage,primaryLanguage`, `glab`, or connected SCM apps. If a listing returns as many repositories as its limit, or stops early on an error or rate limit, the inventory is incomplete: add a limitation that says how many repositories were listed and that others were not scanned.
- **Infrastructure as code:** Terraform, OpenTofu, Pulumi, CloudFormation, Helm, Kubernetes manifests. **CI:** `.github/workflows`, `.gitlab-ci.yml`, Jenkinsfiles, CircleCI.
- **Connectors in your tool catalog:** cloud, observability, ticketing, incident management, secrets managers. Use them read-only.

Compare what was granted with each chosen risk area's **Needs** in `risk-areas.md`. An area missing some of its access runs on what is there and records `partial`. An area with none of it records `no access`. Write limitations that say how each missing source limits the conclusions, for example "Resilience findings are based on Terraform, not live AWS state."

### Map

- List every repository: URL, name, languages, whether it is business-critical, whether it can be scanned (with the reason if not), commit and branch.
- Record where each repository can be read: `url` when it has a remote you could clone, otherwise `machine` (your machine label) and its absolute path; sweepers and checkers clone it from that path. When there is a `machine` repository, add a limitation: uncommitted changes in repositories read from a path are not scanned. Never run `git status`, `git diff` or another command that reads the working files of an original checkout: its own Git config can make them run commands. Clone repositories shallowly into `$FL_WORK/repos/` to read them.
- Write repository URLs as `https://host/owner/name`, with no user name, token, query or fragment. A repository with no remote is `local/<directory name>`. Beside `url`, record `clone`, the URL you cloned from: the remote as the command above prints it, which keeps `git@`, `ssh://` and the port, or the listing's `url`, or its `sshUrl` when cloning over HTTPS fails. Sweepers and checkers clone by it.
- Mark the **business-critical** repositories: the revenue path, regulated data and sign-in.
- Group repositories into **systems** a reader would recognize, not one per repository. For each system note: a plain name of at most 6 words, its role (entry point, service, shared platform, data store, outside service, or build and release), its business area, the regulated data it holds, whether code shows a failover (otherwise "unknown"; never guess "none"), and what you could not see about that system. A gap that covers the whole run, such as no cloud access or no live system seen, is a limitation, not a system note. A system is business-critical when any of its repositories is, and not fully visible when its could-not-see note is not empty.
- Note the **connections**: which system needs which. Mark each `seen` (a client and a call site, an IaC value, a pipeline step, a Dockerfile `FROM`) or `inferred` (an import, a name, documentation). Note connections that carry regulated data.
- Use 4 to 12 **business areas** in plain business words, revenue path first.
- Read only files you cloned and connectors you were granted: IaC, Kubernetes, Helm and docker-compose files, client code, pipelines, Dockerfiles, manifests, service catalogs, CODEOWNERS.
- **Shards:** group repositories by system, so a sweeper sees a service with its infrastructure. Use about 25 repositories or 2 GB per shard. Business-critical systems get their own shards. Give each shard an id (`s1`, `s2`, …) and its machine when any of its repositories can be read only on one machine.

`map.json` holds: access sources, limitations, coverage notes per risk area, repositories, systems, connections, business areas and shards. When it would pass 200 KB, move the repositories list to `map-2.json` first, then the systems list to the next part.

## Merge job

Job fields: `run`, `job: merge`, `checkers` (how many checkers run at once), `not started` (sweep jobs the budget stopped, if any) and your time cap. Read `map.json` and every `<run>/issues/*.json`. You write `<run>/possible-issues.json`, `<run>/possible-issues/<n>.json`, `<run>/check-lists/<n>.json`, and `map.json` again when systems change.

1. Every system a possible issue names must be a system on the map. Rename the reference, or add the missing system to the map.
2. Merge possible issues with the same duplicate key. Keep the higher scores and every location. Keep the JSON keys from `sweep.md`, and add `id`.
   - Then merge possible issues whose evidence points at the same file and lines, or at the same setting on the same system. Judge by the evidence locations, not the titles. Keep the one with the higher risk score, add the other's evidence, put the other's risk area in `also_under`, and list both duplicate keys in `merged_from`. Two different weaknesses in one file stay apart.
3. Recompute each risk score with the command in `rules.md`. Sort by risk score, then urgency, then title, and number them `P-001`, `P-002`, and so on.
   - Publish the full entries in rank order in numbered parts, `<run>/possible-issues/1.json`, `2.json` and so on, each under 200 KB.
   - `possible-issues.json` holds the counts, the coverage, the check lists with the ids on each, and every possible issue in rank order in short form: id, title, risk area, duplicate key, scores, risk score, affected systems, window, dates and its part number.
4. Merge coverage per risk area across shards into `possible-issues.json`: `full` only when every shard is `full`; add up repositories covered and in scope and possible issues raised; write the gaps in one plain sentence. An area no sweep ran is `not scanned`, with the reason. A shard and group pair in `not started` is `not scanned` on that shard, with the reason "budget". An area left out in the brief is `skipped`.
5. Make the check lists. N is the number of critical and high possible issues. A list holds at most 8 of them, so the number of lists is k = ceil(N / 8), and at least 1. Deal the critical and high issues by rank in groups of c lists, where c is `checkers` (the last group holds the lists that are left). Each group takes the next 8 ranks per list, dealt in turn: list 1 gets ranks 1, c+1, 2c+1, …; list 2 gets ranks 2, c+2, …; the last group takes the ranks left. So the first c lists, which run first, hold the highest ranks.
6. Then deal, in the same way and after them: about one in five medium possible issues, and the map connections to re-check (every connection behind a critical or high issue, and about 1 in 10 other `seen` connections).
7. Each list entry holds only: id, title, risk area, affected systems, scores and window, any expected dates and hard-limit block, evidence pointers, and what to confirm. Leave out the finder's description and business impact.
8. Report: `merge done: possible-issues.json, <k> check lists, <N> critical or high, <M> medium, <C> connections`.
