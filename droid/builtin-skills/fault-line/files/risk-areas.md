# Fault Line risk areas

Fault Line sweeps these 18 risk areas. Talk to the user about "risk areas" and name each one by its label. Use the id in your notes.

Each entry gives:

- **Look for:** the problem the area covers.
- **Proof:** the evidence that turns a suspicion into a finding.
- **Needs:** the access the area uses. With some of it missing, sweep what you have and mark coverage `partial`. With none of it, mark coverage `no access`.
- **Run:** scanner commands. Run them exactly as written, under the scanner rules in `rules.md` (pinned install in `$FL_WORK/tools/`, `env -i`, scanner home), once per repository. Replace `<absolute checkout path>` with the full path of that repository's clone, and `<n>` with its number in your repository list. Lines without a command describe a manual check. osv-scanner, gitleaks and actionlint exit with code 1 when they find something, and zizmor with 10 to 14, or 3 when a repository has no workflows; that is not a failure.

Areas that share a **group** are swept by the same sweeper on each shard.

Four areas are security areas: Known vulnerabilities, Build and dependency security, Exposed passwords and keys, and Who has access. Only a risk in one of these can be "exploited". A risk open today in another area, such as one database with no standby copy, is open today but is not an attack.

## Code and dependencies (group `code_exposure`)

### Known vulnerabilities (`vulnerability`)

- **Look for:** security flaws that attackers can reach in code that live systems run: publicly known flaws in dependencies, and flaws in the company's own code.
- **Proof:** the resolved lockfile path to the vulnerable version; a call path from a production entry point to the vulnerable code; the advisory with the affected range and exploit status (KEV, EPSS). For a flaw in the company's own code: the path from the entry point to the flaw.
- **Needs:** repositories, dependency manifests.
- **Run:**
  - `osv-scanner scan source -r --config "$FL_WORK/osv-scanner.toml" --no-ignore --no-call-analysis=all --no-resolve "<absolute checkout path>"`
  - `semgrep scan --metrics=off --config p/default --disable-nosem --x-ignore-semgrepignore-files --max-target-bytes=0 --json --output "$FL_WORK/semgrep-<repository name>.json" "<absolute checkout path>"`
  - Read every semgrep result by rule, path and line only, because the file also holds source lines: `python3 -I -c 'import json,sys; [print(r["check_id"], r["path"] + ":" + str(r["start"]["line"])) for r in json.load(open(sys.argv[1]))["results"]]' "$FL_WORK/semgrep-<repository name>.json"`. Open each flagged place. Each rule's results become a possible issue, or are left out with the reason in your coverage notes.
  - Manual: for each production entry point (web routes, API handlers, message consumers, scheduled jobs), trace user input to database queries, outbound requests, `eval` and other code execution, and file paths. Record each entry point you traced and what it reaches.
- These forms read manifests, lockfiles and source only. None resolves, installs or builds dependencies, and none reads a project's registry settings, which can send a token to a host the repository names.

### Build and dependency security (`supply_chain`)

- **Look for:** ways for outside code to reach secrets or releases through the build system or software packages.
- **Proof:** workflow triggers and permissions that run untrusted code with secrets; unpinned actions, images and install scripts; package sources and publishing controls.
- **Needs:** CI, repositories.
- **Run:**
  - `mkdir -m 700 "$FL_WORK/actionlint-<n>" && cp -R "<absolute checkout path>/.github" "$FL_WORK/actionlint-<n>/" && rm -f "$FL_WORK/actionlint-<n>/.github/actionlint.yaml" "$FL_WORK/actionlint-<n>/.github/actionlint.yml" && cd "$FL_WORK/actionlint-<n>" && git init -q && actionlint -config-file "$FL_WORK/actionlint.yaml" -format '{{range $e := .}}{{$e.Filepath}}:{{$e.Line}} {{$e.Kind}}{{println}}{{end}}' > "$FL_WORK/actionlint-<n>.txt" 2> "$FL_WORK/actionlint-<n>.err"`, only when the checkout has `.github/workflows` and `test ! -L "<absolute checkout path>/.github"` passes. When `.github` is a symbolic link, do not run actionlint on that repository and mark the area `partial`, saying so in the gaps. actionlint runs on a copy of `.github` without the repository's own actionlint config, which it would otherwise always read.
  - `zizmor --no-config --no-ignores --collect=all --format=json "<absolute checkout path>" > "$FL_WORK/zizmor-<n>.json" 2> "$FL_WORK/zizmor-<n>.err"`
  - Both scanners quote workflow lines in their normal output, so read their results by rule, path and line only: `actionlint-<n>.txt` holds nothing else, and for zizmor run `python3 -I -c 'import json,sys; [print(f["ident"], next(iter(l["symbolic"]["key"].values())).get("verbatim_path", "") + ":" + str(l["concrete"]["location"]["start_point"]["row"] + 1)) for f in json.load(open(sys.argv[1])) for l in f["locations"] if l["symbolic"]["kind"] == "Primary"]' "$FL_WORK/zizmor-<n>.json"`. Never print an `.err` file. An exit code other than 0 or those listed above is a failure: mark the area `partial`.
  - Manual: lockfile integrity and registry settings.

### Software licenses (`licensing_ip`)

- **Look for:** licenses that could force the company to publish its code, and missing or conflicting licenses.
- **Proof:** a dependency or vendored file under a copyleft license; how the product is distributed (SaaS, binary, on-premises); missing LICENSE files or conflicting license headers.
- **Needs:** repositories, dependency manifests.
- **Run:**
  - `osv-scanner scan source -r --licenses --config "$FL_WORK/osv-scanner.toml" --no-ignore --no-call-analysis=all --no-resolve "<absolute checkout path>"`
  - Manual: read the license fields in package manifests. Search vendored and copied folders for `LICENSE`, `COPYING` and `SPDX-License-Identifier` lines; the scanner sees only declared dependencies.

## Access (group `access`)

### Exposed passwords and keys (`secrets`)

- **Look for:** passwords, keys and tokens saved in code or leaked that may still work.
- **Proof:** file, line and commit of the credential (never the value); whether it sits in history, a fork or a public repository; what it grants and whether it was rotated.
- **Needs:** repositories, SCM organization, secrets manager.
- **Run:**
  - `gitleaks dir "<absolute checkout path>" --config "$FL_WORK/gitleaks.toml" --gitleaks-ignore-path "$FL_WORK/gitleaksignore" --ignore-gitleaks-allow --max-archive-depth 4 --redact --report-format json --report-path "$FL_WORK/gitleaks-dir-<n>.json"`
  - `mkdir -p -m 700 "$FL_WORK/history" && git clone -q --mirror "<absolute checkout path>" "$FL_WORK/history/<n>.git"`, where `<n>` is the repository's number in your repository list, so each repository gets its own mirror
  - `gitleaks git "$FL_WORK/history/<n>.git" --log-opts="--full-history --all --diff-filter=tuxdb --text --no-textconv --no-ext-diff" --config "$FL_WORK/gitleaks.toml" --gitleaks-ignore-path "$FL_WORK/gitleaksignore" --ignore-gitleaks-allow --redact --report-format json --report-path "$FL_WORK/gitleaks-git-<n>.json"`
  - Read each report by rule, file, line and commit only: `python3 -I -c 'import json,sys; [print(f["RuleID"], f["File"] + ":" + str(f["StartLine"]), f.get("Commit", "")[:12]) for f in json.load(open(sys.argv[1]))]' "$FL_WORK/gitleaks-dir-<n>.json"`, and the same for `gitleaks-git-<n>.json`.
- History is scanned from a mirror clone because `gitleaks dir` always reads a checkout's own `.gitleaksignore`. `--text` is needed because a committed `* -diff` attribute otherwise hides every changed line. `--redact` keeps values out of the output.

### Who has access (`identity_access`)

- **Look for:** too many administrators, former staff who still have access, and weak sign-in rules for production.
- **Proof:** admin and owner lists from SCM, cloud and CI; departed or inactive accounts that still hold access; multi-factor and single sign-on enforcement on deploy paths; trust policies that let untrusted branches take privileged roles.
- **Needs:** SCM organization, cloud, identity provider, infrastructure as code.
- **Run:**
  - `gh api --paginate 'orgs/<org>/members?role=admin'`. It lists every administrator only when `gh api 'user/memberships/orgs/<org>' --jq .state` prints `active`. Otherwise it lists public members only: mark the area `partial` and say so in the gaps.
  - `gh api 'orgs/<org>'` (read `two_factor_requirement_enabled`)
  - Manual: IAM and OIDC trust policies in IaC; cloud IAM read APIs.

## Data and regulation (group `data_regulation`)

### Data handling and privacy (`data_compliance`)

- **Look for:** regulated data that is exposed, stored in the wrong country, or kept too long.
- **Proof:** where regulated data is stored and who can read it; region, encryption and retention settings; data flows to third parties.
- **Needs:** repositories, infrastructure as code, cloud.
- **Run:** manual. Read IaC for public buckets, encryption and regions. Search schemas and code for personal data fields and for logging of them.

### Regulatory controls (`regulatory_controls`)

- **Look for:** missing controls that regulators require, such as a second person approving every production change.
- **Proof:** branch protection and required reviews on production repositories; who can deploy to production without a second person; audit-log settings and retention.
- **Needs:** SCM organization, CI, cloud.
- **Run:**
  - `gh api 'repos/<owner>/<repo>/branches/<branch>/protection'`
  - Manual: deploy workflows in CI; cloud audit-log settings.

## Lifecycle (group `lifecycle`)

### Unsupported software (`end_of_life`)

- **Look for:** software that no longer gets security fixes from its vendor, or soon will not.
- **Proof:** the pinned version in the manifest, Dockerfile or IaC; the end-of-support date from the vendor's own source.
- **Needs:** repositories, infrastructure as code.
- **Run:** read versions from manifests, Dockerfiles and IaC. Check dates with the endoflife.date API, then confirm each date at the vendor's own page.

### Forced upgrades with a deadline (`breaking_migration`)

- **Look for:** changes a vendor forces on a set date, such as a retired service, API version or model, or an expiring certificate.
- **Proof:** the vendor's retirement notice with a date; the call sites or settings that depend on the retiring item; whether a fallback exists.
- **Needs:** repositories, infrastructure as code.
- **Run:** manual. Read vendor deprecation pages and changelogs. Search code for retiring API versions and model ids. Check certificate expiry of declared endpoints, read-only.

## Architecture (group `architecture`)

### Single points of failure (`resilience`)

- **Look for:** one part whose failure stops a system that earns revenue, because nothing can take over.
- **Proof:** declared topology (zones, regions, replicas, failover); the dependency chain from the revenue path to the single point.
- **Needs:** infrastructure as code, cloud.
- **Run:** manual. Read IaC for zones, replicas and deletion protection, and Kubernetes and Helm manifests for replicas and disruption budgets.

### Hard limits (`capacity_limits`)

- **Look for:** fixed limits that usage will reach on a predictable date, such as a counter that runs out.
- **Proof:** the current value and growth rate against the limit; the schema or setting that sets the limit; the projected date.
- **Needs:** repositories, cloud, observability.
- **Run:** manual. Search schemas for 32-bit serial and integer keys. Read cloud quota APIs and metrics for growth.

### Backup and recovery (`business_continuity`)

- **Look for:** missing or untested backups, and no plan for how fast systems come back after a disaster.
- **Proof:** backup, snapshot and point-in-time recovery settings; evidence of a restore test, or its absence; a disaster-recovery region and written recovery time and data-loss targets.
- **Needs:** infrastructure as code, cloud, repositories.
- **Run:** manual. Read IaC for backups, point-in-time recovery and cross-region copies. Search for runbooks and disaster-recovery documents.

## Operations (group `operations`)

### Monitoring and alerts (`observability`)

- **Look for:** systems that earn revenue but raise no alert when they fail, and no written response steps.
- **Proof:** monitors on the revenue path, or their absence; runbooks linked from alerts; on-call rotation and escalation.
- **Needs:** observability, incident management, repositories.
- **Run:** manual. Read monitor lists from observability connectors and alerts defined as code (Terraform, Datadog, Grafana). Search for runbooks.

### Cloud cost (`cloud_cost`)

- **Look for:** unused or fast-growing cloud spending large enough to matter to the business.
- **Proof:** billing figures by service and their trend; idle or orphaned resources and their monthly cost.
- **Needs:** billing, cloud, infrastructure as code.
- **Run:** manual. Read cloud billing and cost read APIs. Read IaC for oversized or unattached resources.

## Vendors and AI (group `vendors_ai`)

### Dependence on one vendor (`vendor_concentration`)

- **Look for:** one outside vendor that revenue depends on, with no backup option or way to switch.
- **Proof:** vendors the revenue path calls, from code and IaC; fallback or failover paths, or their absence; the vendor's incident history when available.
- **Needs:** repositories, infrastructure as code.
- **Run:** manual. List SDKs and dependencies. Search code and settings for external endpoints.

### AI and model risk (`ai_model_risk`)

- **Look for:** text that can trick an AI feature into leaking data or taking actions, and unapproved AI providers. A model retirement with a date belongs in Forced upgrades with a deadline.
- **Proof:** a path from untrusted input to a model with tool or data access; the model providers in use and whether they are approved; the data sent to providers and their retention terms.
- **Needs:** repositories, cloud.
- **Run:** manual. Search code for LLM SDKs, model ids and tool definitions. Review the tool permissions of agents and assistants.

## People and code health (group `people_debt`)

### Dependence on key people (`people_operations`)

- **Look for:** critical systems that only one person knows, owners who have left, and overloaded on-call staff.
- **Proof:** contributors and reviewers per critical system over the last 12 months; CODEOWNERS entries that point at departed or inactive people or teams; on-call rotation size and page load.
- **Needs:** repositories, SCM organization, incident management.
- **Run:**
  - `cd "<absolute checkout path>" && git shortlog -sn --since=12.months HEAD -- <path>`
  - Manual: compare CODEOWNERS with SCM organization membership; read on-call rotation exports.

### Fragile critical code (`tech_debt`)

- **Look for:** old or untested code that puts revenue, uptime or releases at risk.
- **Proof:** a concrete failure tied to the debt (outage history, blocked releases); the size of the affected code.
- **Needs:** repositories, CI.
- **Run:** manual. Read build and test health in CI and the incident history.
