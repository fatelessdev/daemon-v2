# Install Code Review: Azure DevOps

Follow this file after Step 0 of `SKILL.md` identifies **Azure DevOps Services** (`dev.azure.com` or `*.visualstudio.com`) or **Azure DevOps Server** (self-hosted, 2020 or newer). The Rules in `SKILL.md` apply here too. Both variants share these steps; where they differ, a step says so.

What gets installed in each repository: a pipeline file `azure-pipelines/droid-review.yml`, a pipeline that runs it, and a **Build validation** branch policy on the default branch. The pipeline clones the public [droid-action](https://github.com/Factory-AI/droid-action) repository and runs `azure-devops/run-review.sh`, which does a two-pass review, posts comment threads and a sticky tracking thread on the pull request, and optionally runs a security review. Draft pull requests are skipped. `@droid` mention responses are not available on Azure DevOps.

Only Azure Repos Git repositories are supported. Pipelines need Linux or macOS agents; Windows agents are not supported.

**Why the policy matters:** Azure Repos ignores the YAML `pr:` trigger. The Build validation policy is what starts the review on each pull request, so every setup creates one, including a single-repository setup. Azure DevOps has no central enforcement option for this review; each repository gets its own pipeline and policy.

## Contents

- [Conventions](#conventions) and [Paged lists](#paged-lists)
- [Step 1: Set up the setup token](#step-1-azure-devops-set-up-the-setup-token)
- [Step 2: Verify prerequisites](#step-2-azure-devops-verify-prerequisites)
- [Step 3: Determine scope](#step-3-azure-devops-determine-scope)
- [Step 4: Select projects and repositories](#step-4-azure-devops-select-projects-and-repositories)
- [Step 5: Check permissions](#step-5-azure-devops-check-permissions)
- [Step 6: Review options](#step-6-azure-devops-review-options), including the [agent pool](#6a-agent-pool)
- [Step 7: Credentials for the review job](#step-7-azure-devops-credentials-for-the-review-job)
- [Step 8: Choose distribution strategy and policy](#step-8-azure-devops-choose-distribution-strategy-and-policy)
- [Step 9: Execute](#step-9-azure-devops-execute)
- [Step 10: Summary](#step-10-azure-devops-summary)
- [Pipeline template](#pipeline-template-azure-devops)
- [Error handling](#error-handling-azure-devops)

## Conventions

- `{collection}` is the organization or collection URL, ending in `/`. Services: `https://dev.azure.com/{org}/` (also for `*.visualstudio.com` organizations). Server: `https://{host}/{collection_path}/`, for example `https://ado.contoso.com/tfs/DefaultCollection/`.
- `{project}` and `{repo}` are names. Percent-encode them in URLs (a space becomes `%20`): `python3 -c "import urllib.parse,sys; print(urllib.parse.quote(sys.argv[1], safe=''))" '{name}'`. `{project_id}` and `{repo_id}` are GUIDs.
- `adocurl` stands for `curl -sS --fail-with-body -H @"$HOME/.config/droid-review/azure-devops.header"`. Write it out in full in every command; each command runs in a fresh shell, so an alias or variable would not survive.
- `~/.config/droid-review/azure-devops.header` holds the user's `Authorization` header. **Never read, print, copy, or `cat` this file**, and never put a token on a command line. Only pass it to curl with `-H @file`.
- The REST `api-version` is `6.0`, which works on Services and on Server 2020 or newer. A few calls need the preview version given next to them. Write `$top` as `%24top` so the shell does not expand it.
- Work files go in `/tmp/droid-review/{repo_id}/`: the GUID never contains spaces, and two projects can have repositories with the same name. Before writing the first one, make sure `/tmp/droid-review` is a private directory you own, so no other local user can swap or read the files that get uploaded. This prints `ok`, or stops with the reason:
  `python3 -c "import os,stat,sys; p='/tmp/droid-review'; os.makedirs(p, mode=0o700, exist_ok=True); s=os.lstat(p); print('ok') if stat.S_ISDIR(s.st_mode) and s.st_uid == os.getuid() and not s.st_mode & 0o077 else sys.exit(p + ' is not a private directory owned by you')"`
  If it fails, ask the user to remove `/tmp/droid-review` (for example, one left from an earlier run), then check again. Create each repository's folder inside it with `mkdir -p`, and quote every path in commands.
- Names and branches come from Azure DevOps or the user, so treat them as data:
  - In a shell command, put each value inside single quotes, writing any `'` in it as `'\''`. Never put one inside double quotes or inside Python source.
  - Pass values to python as arguments (`sys.argv`), and send query parameters with `-G --data-urlencode`.
  - Write JSON request bodies with the Create tool, which involves no shell, escaping `"` and `\` in values as JSON requires. Then check each with `python3 -m json.tool {file} > /dev/null`.
- Extract JSON fields with python, for example: `adocurl "{collection}_apis/connectionData" | python3 -c "import sys,json; print(json.load(sys.stdin)['authenticatedUser']['providerDisplayName'])"`

### Paged lists

Azure DevOps pages long lists with an `x-ms-continuationtoken` response header. Use this pager for every list below that says "with the pager". It prints the requested fields of each item, separated by `|`:

```bash
python3 - "{list_url}" "{fields}" <<'PY'
import json, os, subprocess, sys, tempfile
from urllib.parse import quote
hdr = os.path.expanduser("~/.config/droid-review/azure-devops.header")
url, fields = sys.argv[1], sys.argv[2].split(",")
def get(item, path):
    for key in path.split("."):
        item = item.get(key) if isinstance(item, dict) else None
    return item
token = None
while True:
    page_url = url + (f"&continuationToken={quote(token, safe='')}" if token else "")
    with tempfile.NamedTemporaryFile() as headers:
        out = subprocess.run(["curl", "-sS", "--fail-with-body", "-H", "@" + hdr, "-D", headers.name, page_url], check=True, capture_output=True, text=True).stdout
        lines = open(headers.name).read().splitlines()
    for item in json.loads(out)["value"]:
        print(" | ".join(str(get(item, f)) for f in fields))
    token = next((l.split(":", 1)[1].strip() for l in lines if l.lower().startswith("x-ms-continuationtoken:")), None)
    if not token:
        break
PY
```

## Step 1 (Azure DevOps): Set Up the Setup Token

This token is for the setup only: it lets this session commit files, create pipelines and policies, and grant permissions as the user. The review job does not use it. The user creates the token and writes the header file in their own terminal, so the token never passes through this session.

Tell the user:

> "Create a personal access token (User settings > Personal access tokens > New Token) for the organization or collection, with a short expiry and these scopes: **Code** (Read, write, & manage), **Build** (Read & execute), **Project and Team** (Read), **Variable Groups** (Read, create, & manage), **Pipeline Resources** (Use & manage), **Agent Pools** (Read), **Identity** (Read), and **Security** (Manage). If your Azure DevOps Server does not offer one of these scopes, use Full access and a very short expiry. Then run this in your own terminal. It asks for the token and does not echo it:"

```bash
bash -c 'umask 077; mkdir -p ~/.config/droid-review; read -rsp "Azure DevOps personal access token: " T; echo; printf "Authorization: Basic %s\n" "$(printf ":%s" "$T" | base64 | tr -d "\n")" > ~/.config/droid-review/azure-devops.header'
```

On Azure DevOps Services, a user signed in to the Azure CLI can use a Microsoft Entra token instead of a personal access token. It expires after about an hour:

```bash
bash -c 'umask 077; mkdir -p ~/.config/droid-review; printf "Authorization: Bearer %s\n" "$(az account get-access-token --resource 499b84ac-1321-427f-aa17-267ca6975798 --query accessToken -o tsv)" > ~/.config/droid-review/azure-devops.header'
```

Wait for the user to confirm, then continue to Step 2.

## Step 2 (Azure DevOps): Verify Prerequisites

The checks need `{collection}`. Derive it from `git remote get-url origin 2>/dev/null`, run from the repository located in Step 0, with the URL forms in Step 3, and confirm it with the user. If there is no Azure DevOps remote (for example, Step 0 asked for the platform), ask the user for the organization or collection URL, such as `https://dev.azure.com/{org}/` or `https://ado.contoso.com/tfs/DefaultCollection/`.

Run these checks in parallel. If any fail, stop and show the fix.

| Check            | Command                                                                                                                                               | On failure                                                                                                       |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| curl 7.76+       | `curl --version` (first line)                                                                                                                         | `--fail-with-body` needs curl 7.76 or later. Tell user to upgrade curl                                           |
| python3          | `python3 --version`                                                                                                                                   | Tell user to install Python 3                                                                                    |
| Header file mode | `python3 -c "import os; print(oct(os.stat(os.path.expanduser('~/.config/droid-review/azure-devops.header')).st_mode & 0o777))"` must print `0o600`    | Missing file: repeat Step 1. Other mode: tell user to run `chmod 600 ~/.config/droid-review/azure-devops.header` |
| API access       | `adocurl "{collection}_apis/connectionData" \| python3 -c "import sys,json; print(json.load(sys.stdin)['authenticatedUser']['providerDisplayName'])"` | `401` or an HTML sign-in page: the token is wrong or expired, repeat Step 1. `404`: the collection URL is wrong  |
| API version      | `adocurl -o /dev/null -w '%{http_code}\n' "{collection}_apis/projects?api-version=6.0&%24top=1"` must print `200`                                     | `400` means the server is older than Azure DevOps Server 2020, which this setup does not support                 |

Only proceed when ALL pass.

## Step 3 (Azure DevOps): Determine Scope

Use AskUser:

```text
1. [question] What scope do you want to set up Droid for?
[topic] Scope
[option] Single repository
[option] Multiple repositories in one project
[option] Multiple projects (organization-wide or collection-wide)
```

- If **Single repository**: from the repository located in Step 0, run `git remote get-url origin 2>/dev/null` and parse it:
  - `https://{org}@dev.azure.com/{org}/{project}/_git/{repo}` or `https://dev.azure.com/{org}/{project}/_git/{repo}`
  - `git@ssh.dev.azure.com:v3/{org}/{project}/{repo}`
  - `https://{org}.visualstudio.com/{project}/_git/{repo}` (sometimes with `DefaultCollection/` before the project). Use `https://dev.azure.com/{org}/` as `{collection}`.
  - Server: `https://{host}/{collection_path}/{project}/_git/{repo}`. The collection path can have more than one segment (`tfs/DefaultCollection`), so confirm `{collection}` with the user.
  - No Azure DevOps remote: ask the user for the project and repository names.

  Names in the URL are percent-encoded; decode them for display. Confirm with the user, then look up the IDs and default branch: `adocurl "{collection}{project}/_apis/git/repositories/{repo}?api-version=6.0" | python3 -c "import sys,json; r=json.load(sys.stdin); print(r['id'], r['project']['id'], r.get('defaultBranch'))"`. If the default branch is `None`, the repository is empty: tell the user to push a first commit to it, and stop before creating anything. Then run the existing-file check from the end of 4b for this repository, and ask its question if the file exists, so 9c knows whether to `edit` or `add` it. Go to Step 5.

- Otherwise go to Step 4.

## Step 4 (Azure DevOps): Select Projects and Repositories

### 4a. Identify the projects

List projects with the pager: `{list_url}` = `{collection}_apis/projects?api-version=6.0&%24top=200`, `{fields}` = `name,id`.

- **Multiple repositories in one project:** use AskUser to ask which project, with the names as options.
- **Multiple projects:** use AskUser to ask whether to include all projects, filter by pattern, or select manually.

### 4b. Select repositories

For each project, list repositories (this list is not paged):
`adocurl "{collection}{project}/_apis/git/repositories?api-version=6.0" | python3 -c "import sys,json; [print(r['name'], '|', r['id'], '|', r.get('defaultBranch'), '| disabled:', r.get('isDisabled', False), '| fork:', r.get('isFork', False)) for r in json.load(sys.stdin)['value']]"`

Use AskUser:

```text
1. [question] Which repositories should Droid be enabled on?
[topic] Repo-selection
[option] All repositories
[option] Filter by pattern
[option] Let me select manually
```

Do not ask about disabled repositories or empty ones (`defaultBranch` is `None`): they cannot take commits, so skip them and list them as skipped in the summary. If the selection includes forks, use AskUser:

```text
1. [question] Found Y forked repositories. Include them in Droid review?
[topic] Forks
[option] Yes, include forks
[option] No, exclude forks
```

Then check which repositories already have the review file:
`adocurl -o /dev/null -w '%{http_code}\n' -G "{collection}{project}/_apis/git/repositories/{repo_id}/items" --data-urlencode 'path=/azure-pipelines/droid-review.yml' --data-urlencode 'versionDescriptor.version={default_branch_name}' --data-urlencode 'versionDescriptor.versionType=branch' --data-urlencode 'api-version=6.0'`

`200` means it exists; `404` means it does not (curl also exits non-zero; read the status code). `{default_branch_name}` is `defaultBranch` without `refs/heads/`. Branch names can contain characters such as `#` or `&`, so pass them in query strings with `--data-urlencode`, as here; keep the raw ref in JSON bodies. If any exist, use AskUser:

```text
1. [question] X repositories already have azure-pipelines/droid-review.yml. What do you want to do?
[topic] Existing-config
[option] Skip repositories that already have it
[option] Update the file, pipeline, and policy
```

## Step 5 (Azure DevOps): Check Permissions

Ask Azure DevOps whether the user holds the permissions the setup needs. Repository permissions can be set or denied per repository, so a project-level answer does not cover every repository: check each selected repository, with `{acl_token}` = `repoV2/{project_id}/{repo_id}`:

`adocurl "{collection}_apis/permissions/2e9eb7ed-3c0a-47d4-87c1-0ffdd275fd87/{bit}?tokens={acl_token}&api-version=6.0" | python3 -c "import sys,json; print(json.load(sys.stdin)['value'][0])"`

Run these in parallel. Each prints `True` or `False`:

| `{bit}` | Permission         | Needed to                                        |
| ------- | ------------------ | ------------------------------------------------ |
| `4`     | Contribute         | commit the pipeline file                         |
| `2048`  | Edit policies      | create the Build validation policy               |
| `8192`  | Manage permissions | let the build service post pull request comments |

Also check that the user can create pipelines: `adocurl "{collection}_apis/permissions/33344d9c-fc72-4d6f-aba5-fa317101a7e9/{build_bit}?tokens={project_id}&api-version=6.0" | python3 -c "import sys,json; print(json.load(sys.stdin)['value'][0])"`. On Services, `{build_bit}` is `32768` (Create build pipeline). Azure DevOps Server versions without that permission use `2048` (Edit build pipeline) for creating pipelines too; if `32768` returns `400` on Server, check `2048` instead.

If any print `False`, tell the user which ones are missing, and where:

> "You are missing {permissions} in {project} ({repositories}). You can still proceed, but a Project Administrator will need to finish the steps that fail (they are listed in the summary)."

Use AskUser:

```text
1. [question] Continue without these permissions?
[topic] Permissions
[option] Yes, continue anyway
[option] No, cancel
```

## Step 6 (Azure DevOps): Review Options

Use AskUser:

```text
1. [question] Enable automatic code review on pull requests?
[topic] Auto-review
[option] Yes
[option] No

2. [question] Enable automatic security review on pull requests?
[topic] Security-review
[option] Yes
[option] No

3. [question] Review depth for automatic reviews?
[topic] Review-depth
[option] deep (thorough)
[option] shallow (fast, cost-effective)

```

Automatic code review must be enabled, because it is what this setup installs. If the user answers No, tell them: "Automatic code review is what this setup installs on Azure DevOps. Choose Yes to continue, or cancel."

### 6a. Agent pool

On **Azure DevOps Server**, Microsoft-hosted agents do not exist, so always use a self-hosted pool: skip the question below and ask for the pool name. On **Azure DevOps Services**, use AskUser:

```text
1. [question] Which agents should run the review? Microsoft-hosted agents need hosted parallel jobs in your organization.
[topic] Agent-pool
[option] Microsoft-hosted (ubuntu-latest)
[option] A self-hosted agent pool
```

For a self-hosted pool, ask for its name (`{agent_pool}`), then check it. Run these in parallel:

- The project can use it (repeat per project): `adocurl -G "{collection}{project}/_apis/distributedtask/queues" --data-urlencode 'queueName={agent_pool}' --data-urlencode 'api-version=6.0-preview.1' | python3 -c "import sys,json; print(len(json.load(sys.stdin)['value']))"` must print `1`. `0` means the pool is not added to the project: tell the user to add it in Project settings > Agent pools, and wait.
- Its agents' operating systems: `adocurl -G "{collection}_apis/distributedtask/pools" --data-urlencode 'poolName={agent_pool}' --data-urlencode 'api-version=6.0' | python3 -c "import sys,json; print(json.load(sys.stdin)['value'][0]['id'])"`, then `adocurl "{collection}_apis/distributedtask/pools/{pool_id}/agents?includeCapabilities=true&api-version=6.0" | python3 -c "import sys,json; [print(a['name'], '|', a['status'], '|', a.get('systemCapabilities',{}).get('Agent.OS')) for a in json.load(sys.stdin)['value']]"`.

If no agent is `online` with `Agent.OS` `Linux` or `Darwin`, stop and tell the user: the review needs at least one online Linux or macOS agent, and Windows agents are not supported. If the pool mixes Windows and other agents, warn that a run landing on a Windows agent fails, and suggest a pool without Windows agents (or demands that exclude them).

Then tell the user what the self-hosted agents need. This setup cannot check it from here:

- Linux or macOS, x64 or arm64, with about 1 GB free and write access to `$HOME`.
- On the PATH: `bash`, `git` 2.x, `curl` 7.71+ (the job installs `droid` with `--retry-all-errors`), `sha256sum` or `shasum`, `grep`, `env`, and `tee`; `unzip` too if `bun` is not installed. If `bun` 1.2.11 is not on the PATH, the job installs it to `~/.bun`. If `droid` is not on the PATH, the job installs it to `~/.local/bin`; preinstall both on locked-down agents. Node.js is not needed.
- HTTPS (443) egress to the collection URL, `github.com` (to clone droid-action), `registry.npmjs.org`, `app.factory.ai`, `downloads.factory.ai`, and `api.factory.ai`, plus `bun.sh`, `github.com/oven-sh/bun`, and `release-assets.githubusercontent.com` (where GitHub release downloads redirect) when `bun` is not preinstalled. The job does not contact model providers directly.

### 6b. Where to clone droid-action from

On Azure DevOps Server, and on self-hosted agents that cannot reach `github.com`, use AskUser:

```text
1. [question] Can the agents clone https://github.com/Factory-AI/droid-action.git?
[topic] Droid-action-source
[option] Yes, use GitHub
[option] No, use an internal mirror
```

For a mirror, ask for its clone URL (`{droid_action_repo}`). The mirror must keep droid-action's branches and tags, because the job clones `DROID_ACTION_REF` by name, and the agents must be able to clone it without credentials or with credentials already configured on the agent. Tell the user that `registry.npmjs.org`, `app.factory.ai`, `downloads.factory.ai`, and `api.factory.ai` are still needed.

## Step 7 (Azure DevOps): Credentials for the Review Job

Before the Step 9 confirmation, only run the read-only checks in this step (the 7a lookup, and 7b steps 1 and 2) and note what is missing. Make the changes (creating or fixing the variable group, and the 7b step 3 grant) in Step 9, after skipped repositories are removed, and only for projects that still have a repository to set up.

The review job needs:

| Name                          | Where                        | Purpose                                                               |
| ----------------------------- | ---------------------------- | --------------------------------------------------------------------- |
| `FACTORY_API_KEY`             | variable group, secret       | Authenticates the Droid CLI against Factory                           |
| `System.AccessToken`          | built in, mapped in the YAML | Posts pull request threads as the project's build service identity    |
| `AZURE_DEVOPS_PAT` (optional) | variable group, secret       | Posts threads as a named service account instead of the build service |

The build service identity needs **Contribute to pull requests** on the repositories. `AZURE_DEVOPS_PAT` is only for organizations that cannot grant that, or that want comments under a named account. It needs the **Code (Read & write)** scope. When it is set, it takes precedence over `System.AccessToken`.

<!-- two intentionally separate blockquotes; comment disambiguates them (MD028) -->

> **Security trade-off. Surface this to the user before proceeding:**
>
> A Build validation run uses the pipeline file from the pull request's merge commit. Anyone who can push a branch and open a pull request can change `azure-pipelines/droid-review.yml` in that pull request so the job prints or sends `FACTORY_API_KEY`, `System.AccessToken`, or `AZURE_DEVOPS_PAT` elsewhere. Secret masking only hides the values in logs.
>
> Mitigations to recommend (in decreasing order of preference):
>
> 1. **Use `System.AccessToken`.** The default SHOULD be `System.AccessToken`, which is issued per job and expires when the job ends, while a stolen PAT stays valid until it expires or is revoked. Use a PAT only when the build service cannot be granted Contribute to pull requests, or when comments must come from a named account.
> 2. **Keep "Limit job authorization scope to current project for non-release pipelines" on** (Project settings > Pipelines > Settings), so the job token only reaches this project. Also keep "Protect access to repositories in YAML pipelines" on.
> 3. **Grant the build service only Contribute to pull requests**, on only the selected repositories when not all repositories in the project are in scope.
> 4. **If a PAT is needed,** create it for a dedicated service account, with only Code (Read & write), and a short expiry.
> 5. **Authorize the variable group for the Droid pipelines only**, not for all pipelines in the project.
> 6. **Builds of forks:** keep "Make secrets available to builds of forks" off. The review skips pull requests from forks before posting anything, so the secrets never need to reach them.
>
> Ask the user who can open pull requests in these repositories before proceeding. If they don't know, recommend `System.AccessToken` with the narrowest grant.

### 7a. Variable group

The pipeline file reads `FACTORY_API_KEY` from a variable group named `droid-review` in each project. For each project, check for it:

`adocurl "{collection}{project}/_apis/distributedtask/variablegroups?groupName=droid-review&api-version=6.0-preview.2" | python3 -c "import sys,json; v=json.load(sys.stdin)['value']; print(' | '.join([str(v[0]['id'])] + sorted(k + (' (secret)' if x.get('isSecret') else ' (NOT SECRET)') for k, x in v[0]['variables'].items())) if v else 'NOT_FOUND')"`

- If it exists with `FACTORY_API_KEY (secret)`, and `AZURE_DEVOPS_PAT` is absent or `(secret)`: note the group ID and continue.
- If `FACTORY_API_KEY` is missing or `NOT SECRET`, or `AZURE_DEVOPS_PAT` is `NOT SECRET`: tell the user to fix it in Pipelines > Library > `droid-review` (add `FACTORY_API_KEY` if missing, then click the lock icon on each so it is secret), and wait. A `NOT SECRET` PAT is readable by anyone who can view the group, and the job uses it ahead of `System.AccessToken`; if it is not needed, delete it. Do not update the group through the API: the update replaces every variable, and secret values cannot be read back.
- If `NOT_FOUND`: tell the user to create it in Pipelines > Library > + Variable group (name `droid-review`, add `FACTORY_API_KEY`, click the lock icon), or to run this in their own terminal. It reads the key without echoing it and creates a separate group in each listed project, because Azure DevOps rejects a create request that shares one group across projects. First write the projects to `/tmp/droid-review/projects.json` with the Create tool, as `[{"id": "{project_id}", "name": "{project_name}"}]` with one entry per project, and fill in `{collection}`:

```bash
bash -c 'read -rsp "FACTORY_API_KEY: " V; echo; V="$V" python3 -c "
import json, os
for p in json.load(open(\"/tmp/droid-review/projects.json\")):
    print(json.dumps({\"name\": \"droid-review\", \"type\": \"Vsts\", \"variables\": {\"FACTORY_API_KEY\": {\"value\": os.environ[\"V\"], \"isSecret\": True}}, \"variableGroupProjectReferences\": [{\"name\": \"droid-review\", \"projectReference\": {\"id\": p[\"id\"], \"name\": p[\"name\"]}}]}))
" | while IFS= read -r body; do printf "%s" "$body" | curl -sS --fail-with-body -o /dev/null -w "%{http_code}\n" -H @"$HOME/.config/droid-review/azure-devops.header" -H "Content-Type: application/json" --data @- "{collection}_apis/distributedtask/variablegroups?api-version=6.0-preview.2"; done'
```

It prints one status per project; `200` means that project's group was created. If the user wants `AZURE_DEVOPS_PAT` too, tell them to add it to the group in the UI as a secret. Wait for the user to confirm, then re-check and note each project's group ID.

### 7b. Let the build service comment on pull requests

1. Find which identity runs the jobs. They run as `{project} Build Service ({org_or_collection})` if any of these is true, and as `Project Collection Build Service ({org_or_collection})` otherwise. `{org_or_collection}` is the organization name on Services and the collection name on Server. Run the checks in parallel:
   - The project limits job authorization scope: `adocurl "{collection}{project}/_apis/build/generalsettings?api-version=6.0-preview.1" | python3 -c "import sys,json; print(json.load(sys.stdin).get('enforceJobAuthScope'))"` prints `True`.
   - The organization or collection limits it, which forces the project scope on every project: `adocurl "{collection}_apis/build/generalsettings?api-version=6.0-preview.1" | python3 -c "import sys,json; print(json.load(sys.stdin).get('enforceJobAuthScope'))"` prints `True`. If this call fails, use AskUser to ask whether "Limit job authorization scope to current project for non-release pipelines" is on in Organization settings (Collection settings on Server) > Pipelines > Settings.
   - The project is public, which also forces the project scope: `adocurl "{collection}_apis/projects/{project_id}?api-version=6.0" | python3 -c "import sys,json; print(json.load(sys.stdin).get('visibility'))"` prints `public`.
2. Look up its descriptor. Services: `{identities_url}` = `https://vssps.dev.azure.com/{org}/_apis/identities`. Server: `{identities_url}` = `{collection}_apis/identities`.
   `adocurl -G "{identities_url}" --data-urlencode 'searchFilter=General' --data-urlencode 'filterValue={identity_name}' --data-urlencode 'api-version=6.0' | python3 -c "import sys,json; n=sys.argv[1]; v=[i for i in json.load(sys.stdin)['value'] if i.get('providerDisplayName') == n and i.get('descriptor', '').startswith('Microsoft.TeamFoundation.ServiceIdentity;')]; print(v[0]['descriptor'] if len(v) == 1 else 'AMBIGUOUS' if v else 'NOT_FOUND')" '{identity_name}'`
   The search also matches users by display name, so only a service identity with exactly that name counts. On `AMBIGUOUS`, grant nothing: tell the user to grant the permission by hand (step 4 has the UI path) and list the project as pending.
   `NOT_FOUND` for `{project} Build Service` usually means a new project where no pipeline has run yet: Azure DevOps creates that identity on the first run. Do not stop. Mark the grant as pending for the project, and finish it in 9g after the pipeline exists.
3. Grant **Contribute to pull requests** (bit `16384`). The token is `repoV2/{project_id}` when every repository in the project is selected and none is skipped (Step 9), otherwise `repoV2/{project_id}/{repo_id}` for each selected repository. `merge: true` keeps existing permissions, so rerunning it is safe. Write the body with the Create tool to `/tmp/droid-review/ace.json`:
   - Body: `{"token": "{acl_token}", "merge": true, "accessControlEntries": [{"descriptor": "{descriptor}", "allow": 16384, "deny": 0}]}`
   - Command: `adocurl -X POST -H 'Content-Type: application/json' --data @/tmp/droid-review/ace.json "{collection}_apis/accesscontrolentries/2e9eb7ed-3c0a-47d4-87c1-0ffdd275fd87?api-version=6.0"`
4. On `403`, tell the user a Project Administrator must grant it in Project settings > Repositories > Security > {identity} > Contribute to pull requests = Allow.

## Step 8 (Azure DevOps): Choose Distribution Strategy and Policy

For multiple repositories, explain the options in one short message, then use AskUser. For a single repository, skip this question and use Open PRs.

```text
1. [question] How should the pipeline file be added to these repositories?
[topic] Strategy
[option] Open PRs (opens a pull request in each repository)
[option] Direct commit (commits to each repository's default branch)
```

Then, for every scope, explain the policy choice and use AskUser:

- **Optional (recommended):** the review runs on every pull request and posts its comments, but a failed run never blocks a merge, so a Factory outage or a missing key never stops work.
- **Required:** a pull request cannot merge until the review run succeeds. It proves the review ran; it does not block on the review's findings. Pull requests from forks are never reviewed, because Azure Pipelines withholds secrets from fork builds, so with Required the run fails on them (`FORK_PULL_REQUESTS: fail`) and they cannot be completed while the policy is Required. Tell the user, so they can decide how fork pull requests get merged (for example, by an administrator bypassing the policy). This is the closest Azure DevOps equivalent to a required workflow. To stop repository contributors from removing it, keep "Edit policies" limited to administrators.

```text
1. [question] Should the Droid review policy be required for merging?
[topic] Policy
[option] Optional (recommended: reviews never block merges)
[option] Required (pull requests need a successful review run to merge)
```

## Step 9 (Azure DevOps): Execute

### Plan (multiple repositories)

Before the confirmation, write the plan to `/tmp/droid-review/plan.json` with the Create tool. It is a JSON list with one entry per selected repository, with these fields: `project`, `repo`, `repo_id`, `default_branch`, `action` (`add`, `update`, or `skip`, from 4b), `delivery` (`pr` or `commit`), `policy` (`optional` or `required`), and `status` (`pending`). It holds names and choices only, never a secret. Then validate it:

```bash
python3 - /tmp/droid-review/plan.json <<'PY'
import json, re, sys
text = open(sys.argv[1]).read()
plan = json.loads(text)
fields = ["project", "repo", "repo_id", "default_branch", "action", "delivery", "policy", "status"]
problems = [f"{e.get('repo')}: missing {k}" for e in plan for k in fields if not e.get(k)]
problems += [f"{e.get('repo')}: unknown action" for e in plan if e.get("action") not in ("add", "update", "skip")]
problems += [f"{e.get('repo')}: unknown delivery" for e in plan if e.get("delivery") not in ("pr", "commit")]
problems += [f"{e.get('repo')}: unknown policy" for e in plan if e.get("policy") not in ("optional", "required")]
ids = [e.get("repo_id") for e in plan]
problems += [f"{i}: listed twice" for i in sorted({i for i in ids if ids.count(i) > 1})]
if re.search(r"fk-[A-Za-z0-9_-]{20,}", text):
    problems.append("the plan contains what looks like a key")
print("\n".join(problems) or "ok")
PY
```

Fix the plan until it prints `ok`, and describe it in the confirmation. While executing, set each entry's `status` to `done`, `pr-opened`, `skipped`, or `failed: {step}: {reason}`. Build the Step 10 summary and any retry from the plan.

### Confirm

Before executing, use AskUser to confirm. Describe exactly what will be created or modified, in how many projects and repositories, the strategy, the agent pool, and whether the policy is optional or required:

```text
1. [question] Ready to proceed? Here is what will happen: [description]
[topic] Confirm
[option] Yes, go ahead
[option] No, cancel
```

Then:

1. Apply the skip choice from 4b first: set the `status` of each repository the user chose to skip to `skipped`, and leave those repositories out of everything below.
2. Make the Step 7 changes (variable group and build service grant) for each project that still has a repository to set up, computing the grant from those repositories only. A project whose repositories are all skipped gets no changes.
3. For each remaining repository, do 9a to 9f in order. Print `✓ {project}/{repo}: {what was done}` after each repository; on error, print `✗ {project}/{repo}: {error message}` and continue with the next repository.
4. Finish with 9g for projects with a pending grant.

### 9a. Idempotency check

1. Apply the skip or update choice from 4b first. A repository the user chose to skip gets no further changes, including to an open setup pull request.
2. With **Direct commit**, skip steps 3 to 6 and commit to the default branch as usual. If an earlier setup pull request is still active, list it in the summary so the user can abandon it.
3. Check for the branch: `adocurl "{collection}{project}/_apis/git/repositories/{repo_id}/refs?filter=heads/add-factory-droid-review&api-version=6.0" | python3 -c "import sys,json; print(next((r['objectId'] for r in json.load(sys.stdin)['value'] if r['name']=='refs/heads/add-factory-droid-review'), 'NONE'))"` prints the branch head, or `NONE`.
4. If it exists, look for an active pull request from it. This prints its ID and target ref, or `NONE`: `adocurl "{collection}{project}/_apis/git/repositories/{repo_id}/pullrequests?searchCriteria.sourceRefName=refs/heads/add-factory-droid-review&searchCriteria.status=active&api-version=6.0" | python3 -c "import sys,json; v=json.load(sys.stdin)['value']; print(v[0]['pullRequestId'], '|', v[0]['targetRefName']) if v else print('NONE')"`
5. If the active pull request targets `{default_branch}`, reuse it, so the settings chosen now still apply:
   1. Build the file (9b), and refresh the branch as in the "More than `0`" case below: fetch the branch's copy, and push only if it differs, with the branch head from step 3 as `oldObjectId`.
   2. Print `⊘ {repo}: pull request already exists: {collection}{project}/_git/{repo}/pullrequest/{id}`.
   3. Skip creating a pull request (9c step 4), and continue with 9d, so the pipeline and policy exist with the chosen settings.

   If it targets another branch, the default branch changed after it was opened, and merging it would not put the file where the new policy expects it. Do not reuse it: print `✗ {project}/{repo}: an earlier setup pull request targets {target}; abandon it and rerun`, and continue with the next repository.

6. If there is only a branch, check whether it has commits the default branch lacks:
   `adocurl -G "{collection}{project}/_apis/git/repositories/{repo_id}/stats/branches" --data-urlencode 'name=add-factory-droid-review' --data-urlencode 'baseVersionDescriptor.version={default_branch_name}' --data-urlencode 'baseVersionDescriptor.versionType=branch' --data-urlencode 'api-version=6.0' | python3 -c "import sys,json; print(json.load(sys.stdin)['aheadCount'])"`
   - **`0`:** the branch is left over from an earlier setup whose pull request was merged or abandoned, and holds nothing the default branch lacks. Delete it, then continue as if there were no branch. Write `[{"name": "refs/heads/add-factory-droid-review", "oldObjectId": "{branch_sha}", "newObjectId": "0000000000000000000000000000000000000000"}]` to `/tmp/droid-review/{repo_id}/delete-ref.json` with the Create tool, where `{branch_sha}` is the branch's `objectId` from step 3, and run `adocurl -X POST -H 'Content-Type: application/json' --data @"/tmp/droid-review/{repo_id}/delete-ref.json" "{collection}{project}/_apis/git/repositories/{repo_id}/refs?api-version=6.0" | python3 -c "import sys,json; print(json.load(sys.stdin)['value'][0]['success'])"`.
   - **More than `0`:** an earlier run stopped after its push. Resume on that branch, so the pull request gets the settings chosen now. Build the file (9b), then fetch the branch's copy with `adocurl -H 'Accept: application/json' "{collection}{project}/_apis/git/repositories/{repo_id}/items?path=/azure-pipelines/droid-review.yml&versionDescriptor.version=add-factory-droid-review&versionDescriptor.versionType=branch&includeContent=true&api-version=6.0" | python3 -c "import sys,json; sys.stdout.write(json.load(sys.stdin)['content'])" > "/tmp/droid-review/{repo_id}/branch-copy.yml"`. If `cmp -s "/tmp/droid-review/{repo_id}/branch-copy.yml" "/tmp/droid-review/{repo_id}/droid-review.yml"` succeeds, skip the push and go to 9c step 4. Otherwise push to the branch in 9c with the branch's head as `oldObjectId` and `{change_type}` `edit` (`add` if the fetch returned `404`).

### 9b. Write the pipeline file

Build `azure-pipelines/droid-review.yml` from "Pipeline Template (Azure DevOps)" with the Step 6 choices. Write it to `/tmp/droid-review/{repo_id}/droid-review.yml` with the Create tool or a quoted heredoc (`<<'EOF'`), never a double-quoted string, because it contains `$(...)` references. Then check it:

- `grep -F 'FACTORY_API_KEY: $(FACTORY_API_KEY)' "/tmp/droid-review/{repo_id}/droid-review.yml"` and `grep -F 'SYSTEM_ACCESSTOKEN: $(System.AccessToken)' "/tmp/droid-review/{repo_id}/droid-review.yml"` must both match.
- `grep -qE 'fk-[A-Za-z0-9_-]{20,}' "/tmp/droid-review/{repo_id}/droid-review.yml" && echo 'KEY FOUND' || echo 'no keys'` must print `no keys`. `KEY FOUND` means a key was pasted into the file: rebuild it, and never print the matching line.

### 9c. Commit the file (pushes API)

1. Get the head of the default branch. The `filter` is a prefix match, so pick the exact name:
   `adocurl -G "{collection}{project}/_apis/git/repositories/{repo_id}/refs" --data-urlencode 'filter=heads/{default_branch_name}' --data-urlencode 'api-version=6.0' | python3 -c "import sys,json; ref='refs/heads/'+sys.argv[1]; print(next(r['objectId'] for r in json.load(sys.stdin)['value'] if r['name']==ref))" '{default_branch_name}'`
2. Build the push body with python, so the file content is base64-encoded and the JSON stays valid. `{target_ref}` is `refs/heads/add-factory-droid-review` for Open PRs and the default branch ref for Direct commit. `{change_type}` is `edit` if the file exists on the default branch (from 4b) and `add` otherwise:

   ```bash
   python3 - '{repo_id}' '{target_ref}' '{head_sha}' '{change_type}' <<'PY'
   import base64, json, sys
   repo_id, target_ref, head_sha, change_type = sys.argv[1:5]
   work = "/tmp/droid-review/" + repo_id + "/"
   content = open(work + "droid-review.yml", "rb").read()
   body = {
       "refUpdates": [{"name": target_ref, "oldObjectId": head_sha}],
       "commits": [{
           "comment": "ci: add Factory Droid code review",
           "changes": [{
               "changeType": change_type,
               "item": {"path": "/azure-pipelines/droid-review.yml"},
               "newContent": {"content": base64.b64encode(content).decode(), "contentType": "base64encoded"},
           }],
       }],
   }
   json.dump(body, open(work + "push.json", "w"))
   PY
   ```

   For a new branch, `oldObjectId` is the default branch head the branch starts from. For a direct commit, it is the current head of the default branch, so a concurrent push makes the call fail instead of overwriting it.

3. Push: `adocurl -X POST -H 'Content-Type: application/json' --data @"/tmp/droid-review/{repo_id}/push.json" "{collection}{project}/_apis/git/repositories/{repo_id}/pushes?api-version=6.0" | python3 -c "import sys,json; print(json.load(sys.stdin)['commits'][0]['commitId'])"`
4. **Open PRs only:** write the body to `/tmp/droid-review/{repo_id}/pr.json` with the Create tool, then create the pull request. The description must say what was added and what the policy does, and link to https://app.factory.ai/settings/api-keys and https://docs.factory.ai.
   - Body: `{"sourceRefName": "refs/heads/add-factory-droid-review", "targetRefName": "{default_branch}", "title": "Enable Factory Droid automated code review", "description": "{pr_body}"}`
   - Command: `adocurl -X POST -H 'Content-Type: application/json' --data @"/tmp/droid-review/{repo_id}/pr.json" "{collection}{project}/_apis/git/repositories/{repo_id}/pullrequests?api-version=6.0" | python3 -c "import sys,json; print(json.load(sys.stdin)['pullRequestId'])"`
   - The web URL is `{collection}{project}/_git/{repo}/pullrequest/{id}`.

### 9d. Create the pipeline

1. Look for an existing one with the pager: `{list_url}` = `{collection}{project}/_apis/pipelines?api-version=6.0-preview.1`, `{fields}` = `id,name`. Candidates are the ones named exactly `droid-review-{repo}` or `droid-review-{repo}-{repo_id_8}`, where `{repo_id_8}` is the first 8 characters of `{repo_id}`.
2. Check what each candidate builds before reusing it: `adocurl "{collection}{project}/_apis/pipelines/{pipeline_id}?api-version=6.0-preview.1" | python3 -c "import sys,json; c=json.load(sys.stdin)['configuration']; print(c.get('type'), '/' + (c.get('path') or '').lstrip('/'), (c.get('repository') or {}).get('id'))"`. Reuse it only if this prints `yaml /azure-pipelines/droid-review.yml {repo_id}`; the command adds the leading slash that pipelines created with a repository-relative path lack. Anyone who can create pipelines can create one with this name, so never reuse a candidate that builds another repository or file: 9e would give it the variable group's secrets, and the policy would run code this setup did not install. Leave it unchanged, and tell the user its name and ID so an admin can check who created it.
   Before reusing a candidate that passes, check that it accepts runs: `adocurl "{collection}{project}/_apis/build/definitions/{pipeline_id}?api-version=6.0" | python3 -c "import sys,json; print(json.load(sys.stdin).get('queueStatus'))"`. If it prints `paused` or `disabled`, the policy's runs never start, and a Required policy blocks merges. Ask the user to enable it (Pipelines > {pipeline name} > Settings > Processing of new run requests > Enabled), and until they confirm, list the repository as pending in the summary instead of configured.
3. If no candidate passes, write the body to `/tmp/droid-review/{repo_id}/pipeline.json` with the Create tool and create it. `{pipeline_name}` is `droid-review-{repo}`, or `droid-review-{repo}-{repo_id_8}` when a pipeline that failed the check already has the first name:
   - Body: `{"name": "{pipeline_name}", "folder": "\\droid", "configuration": {"type": "yaml", "path": "/azure-pipelines/droid-review.yml", "repository": {"id": "{repo_id}", "name": "{repo}", "type": "azureReposGit"}}}`
   - Command: `adocurl -X POST -H 'Content-Type: application/json' --data @"/tmp/droid-review/{repo_id}/pipeline.json" "{collection}{project}/_apis/pipelines?api-version=6.0-preview.1" | python3 -c "import sys,json; print(json.load(sys.stdin)['id'])"`
     The pipeline always points at the file on the default branch, even with Open PRs.

### 9e. Authorize the variable group for the pipeline

Without this, the first review run pauses with "This pipeline needs permission to access a resource".

`adocurl -X PATCH -H 'Content-Type: application/json' --data '{"pipelines": [{"id": {pipeline_id}, "authorized": true}]}' "{collection}{project}/_apis/pipelines/pipelinePermissions/variablegroup/{group_id}?api-version=6.1-preview.1"`

If the server returns `404` or `400` (older Server versions lack this endpoint or API version 6.1), tell the user to click **Permit** on the first run, or to authorize the pipeline in Pipelines > Library > `droid-review` > Pipeline permissions.

For a self-hosted pool (6a), authorize the pipeline for the pool too. A pool can be open to the project but limited to individually authorized pipelines, and the first run then waits for permission instead of reviewing. Get the project's queue ID: `adocurl -G "{collection}{project}/_apis/distributedtask/queues" --data-urlencode 'queueName={agent_pool}' --data-urlencode 'api-version=6.0-preview.1' | python3 -c "import sys,json; print(json.load(sys.stdin)['value'][0]['id'])"`, then:

`adocurl -X PATCH -H 'Content-Type: application/json' --data '{"pipelines": [{"id": {pipeline_id}, "authorized": true}]}' "{collection}{project}/_apis/pipelines/pipelinePermissions/queue/{queue_id}?api-version=6.1-preview.1"`

On `404` or `400` (older Server versions), tell the user to click **Permit** on the first run, or to add the pipeline in Project settings > Agent pools > {agent_pool} > Security > Pipeline permissions.

### 9f. Create the Build validation policy

1. Look for an existing one with the pager: `{list_url}` = `{collection}{project}/_apis/policy/configurations?policyType=0609b952-1397-4640-95ec-e00a01b2c241&api-version=6.0`, `{fields}` = `id,settings.buildDefinitionId,isBlocking,settings.scope`. The list covers the whole project, so check the scope too: the Droid policy for this repository is the one whose `buildDefinitionId` is the pipeline ID and whose `scope` has `repositoryId` `{repo_id}`, `refName` `{default_branch}`, and `matchKind` `Exact`. A `Prefix` scope also covers other branches, so it does not count. Leave a Droid policy with any other scope (for example, a former default branch) unchanged, and create a new one.
2. Choose `{is_blocking}`. It is `false` for Optional (Step 8). For Required, it is `true`, except with Open PRs before the default branch has the new file. Until the pull request merges, other pull requests run the default branch's file: with no file, a required policy would block them; with an older file that has `REVIEW_DRAFTS: "false"`, or no `FORK_PULL_REQUESTS: fail`, a draft or a fork pull request would pass the required check without a review. Check the default branch's file:
   `adocurl -H 'Accept: application/json' -G "{collection}{project}/_apis/git/repositories/{repo_id}/items" --data-urlencode 'path=/azure-pipelines/droid-review.yml' --data-urlencode 'versionDescriptor.version={default_branch_name}' --data-urlencode 'versionDescriptor.versionType=branch' --data-urlencode 'includeContent=true' --data-urlencode 'api-version=6.0' | python3 -c "import sys,re,json; c=json.load(sys.stdin)['content']; g=lambda k: [x.strip(chr(34)+chr(39)) for x in re.findall(r'^\s*'+k+r':\s*(\S+)', c, re.M)]; d=g('REVIEW_DRAFTS'); f=g('FORK_PULL_REQUESTS'); print(bool(d) and all(x == 'true' for x in d) and bool(f) and all(x == 'fail' for x in f))"`
   If it prints `False`, or returns `404` (no file), use `false` for now, and tell the user to switch the policy to Required after the pull request merges (Project settings > Repositories > {repo} > Policies > Build validation > Droid code review > Required), or to rerun this setup then, which updates the policy. The Droid pull request itself is reviewed, because its own merge commit has the new file. If the user chose Required and the existing policy is already Required, keep `true`; never downgrade it for the deferral. When the user chose Optional, use `false` even if the existing policy is Required, because the Optional file has `REVIEW_DRAFTS: "false"` and `FORK_PULL_REQUESTS: skip`, and a blocking policy would then pass drafts and fork pull requests without a review.
3. Write the body to `/tmp/droid-review/{repo_id}/policy.json`. For a new policy, use the Create tool with this body:

   ```json
   {
     "isEnabled": true,
     "isBlocking": {is_blocking},
     "type": { "id": "0609b952-1397-4640-95ec-e00a01b2c241" },
     "settings": {
       "buildDefinitionId": {pipeline_id},
       "displayName": "Droid code review",
       "queueOnSourceUpdateOnly": true,
       "manualQueueOnly": false,
       "validDuration": 0,
       "scope": [{ "repositoryId": "{repo_id}", "refName": "{default_branch}", "matchKind": "Exact" }]
     }
   }
   ```

   For an existing policy, the PUT replaces the whole policy, and an administrator may have added scopes (other branches or repositories) or changed its settings. Whether it is enabled and blocking applies to every scope, so this setup changes those flags only on a policy whose sole scope is this repository's default branch. Save the policy with `adocurl -o "/tmp/droid-review/{repo_id}/policy-{policy_id}.json" "{collection}{project}/_apis/policy/configurations/{policy_id}?api-version=6.0"`, then plan the change. A policy with `manualQueueOnly` on never queues the review by itself, so this setup turns it off for this repository's scope, as automatic review requires. For the same reason, it removes path filters (`filenamePatterns`, such as `/src/*`) from this repository's scope, because pull requests that change only other paths would get no review; other scopes keep theirs. Tell the user when a filter is removed. This prints `KEEP` (the flags already match and the policy queues automatically), `UPDATE` (write `policy.json` for the PUT), or `SPLIT` (write `policy.json` with the other scopes and their flags unchanged for the PUT, and `policy-new.json` with this repository's scope and the chosen flags):

   ```bash
   python3 - /tmp/droid-review/{repo_id} '{policy_id}' '{repo_id}' '{default_branch}' '{is_blocking}' <<'PY'
   import json, os, sys
   work, policy_id, repo_id, ref, blocking = sys.argv[1:6]
   policy = json.load(open(os.path.join(work, f"policy-{policy_id}.json")))
   blocking = blocking == "true"
   scopes = policy["settings"].get("scope", [])
   ours = [s for s in scopes if s.get("repositoryId") == repo_id and s.get("refName") == ref and s.get("matchKind", "Exact").lower() == "exact"]
   others = [s for s in scopes if s not in ours]
   def body(scope, enabled, blocking, automatic):
       settings = dict(policy["settings"], scope=scope)
       if automatic:
           settings["manualQueueOnly"] = False
           settings.pop("filenamePatterns", None)
       return {"type": policy["type"], "settings": settings, "isEnabled": enabled, "isBlocking": blocking}
   skips = bool(policy["settings"].get("manualQueueOnly")) or bool(policy["settings"].get("filenamePatterns"))
   if policy.get("isEnabled") and policy.get("isBlocking") == blocking and not skips:
       print("KEEP")
   elif not others:
       json.dump(body(ours, True, blocking, True), open(os.path.join(work, "policy.json"), "w"))
       print("UPDATE")
   else:
       json.dump(body(others, policy.get("isEnabled", True), policy.get("isBlocking", False), False), open(os.path.join(work, "policy.json"), "w"))
       json.dump(body(ours, True, blocking, True), open(os.path.join(work, "policy-new.json"), "w"))
       print("SPLIT")
   PY
   ```

4. Apply it. For a new policy, create it: `adocurl -X POST -H 'Content-Type: application/json' --data @"/tmp/droid-review/{repo_id}/policy.json" "{collection}{project}/_apis/policy/configurations?api-version=6.0" | python3 -c "import sys,json; print(json.load(sys.stdin)['id'])"`. For `UPDATE`, update the existing one: `adocurl -X PUT -H 'Content-Type: application/json' --data @"/tmp/droid-review/{repo_id}/policy.json" "{collection}{project}/_apis/policy/configurations/{policy_id}?api-version=6.0"`. For `SPLIT`, first create this repository's policy with the POST above, using `policy-new.json` in place of `policy.json`, and only when it prints an ID, run the PUT. In this order a failed request never leaves the branch without its existing policy; if the POST fails, report the repository as failed and leave the existing policy unchanged, and if the PUT fails, both policies apply until the user removes this branch from the old one, so tell them. For `KEEP`, change nothing.

### 9g. Finish a pending build service grant

Only for projects where 7b step 2 printed `NOT_FOUND`. Azure DevOps creates `{project} Build Service` on the project's first pipeline run.

1. **Direct commit:** queue one run of a Droid pipeline on the default branch. It is not a pull request build, so the job exits without reviewing anything: `adocurl -X POST -H 'Content-Type: application/json' --data '{}' "{collection}{project}/_apis/pipelines/{pipeline_id}/runs?api-version=6.0-preview.1" | python3 -c "import sys,json; print(json.load(sys.stdin)['id'])"`. Wait until the run finishes, then repeat 7b steps 2 to 4.
2. **Open PRs:** the pipeline file is not on the default branch yet, so a run cannot start from here. The first review run, on the Droid pull request, creates the identity but fails with `TF401027`. Tell the user to grant Contribute to pull requests after that run (7b step 4 has the UI path), or to rerun this setup, then re-queue the check on the pull request.
3. Until the grant is done, list the project as pending in the summary.

## Step 10 (Azure DevOps): Summary

Display a results table:

| Category   | Count | Details                                                              |
| ---------- | ----- | -------------------------------------------------------------------- |
| Configured | X     | repositories with the file, pipeline, and policy in place            |
| PRs opened | Y     | links to the first 5 pull requests                                   |
| Skipped    | Z     | already configured (user chose to skip), disabled, or empty          |
| Failed     | W     | repository names, the step that failed (9c to 9f), and error reasons |

If any repositories failed, use AskUser:

```text
1. [question] {W} repositories failed. Retry with a different strategy?
[topic] Retry
[option] Retry failed repositories with direct commit
[option] Retry failed repositories with PRs
[option] Skip, I'll handle them manually
```

Remind the user of anything still missing: the `droid-review` variable group or its `FACTORY_API_KEY` secret, the **Contribute to pull requests** grant, policies to switch to Required after their pull requests merge, and agent pool setup. Without the key the job fails with `FACTORY_API_KEY is not set`; without the grant it fails with `TF401027`.

Tell the user how to confirm it works: open or update a pull request. The pull request shows a "Droid code review" check, and a thread appears with the review status, followed by comment threads on the changed lines. Azure DevOps does not re-run policies when a draft is published; the review runs on the next push, or when someone queues the check from the pull request.

Finally, tell the user they can delete the setup token file with `rm ~/.config/droid-review/azure-devops.header`, and revoke the setup token if they created it only for this setup.

## Pipeline Template (Azure DevOps)

Commit this as `azure-pipelines/droid-review.yml`. Change only these parts:

- `env:` inputs from Step 6: `AUTOMATIC_SECURITY_REVIEW: "true"` if security review is enabled, and `REVIEW_DEPTH: shallow` if the depth is shallow.
- `pool:` for a self-hosted pool (6a): replace `vmImage: ubuntu-latest` with `name: {agent_pool_yaml}`, where `{agent_pool_yaml}` is the pool name as a quoted YAML string, from `python3 -c "import json,sys; print(json.dumps(sys.argv[1]))" '{agent_pool}'`. Unquoted, a name such as `Linux #1` would be read as `Linux`. Nothing else in the file depends on Microsoft-hosted agents.
- `REVIEW_DRAFTS`: replace `"false"` with `"true"` when the user chose a Required policy (Step 8), including when 9f creates the policy as Optional until the pull request merges. Publishing a draft does not re-run the policy, so a skipped draft run would otherwise let the pull request merge without a review. If someone later switches an Optional policy to Required by hand, they must make the same change.
- `FORK_PULL_REQUESTS`: replace `skip` with `fail` in the same cases as `REVIEW_DRAFTS`. A fork build never gets the secrets, so the review skips it, and with `skip` that run succeeds and satisfies a Required policy without a review. With `fail`, fork pull requests cannot be completed while the policy is Required. The same applies when someone switches the policy to Required by hand.
- `- group: droid-review`, only if the user named the variable group differently.
- `DROID_ACTION_REF`: `main` follows the latest droid-action. Set a release tag to pin it (a branch or tag; not a SHA, because the clone uses `--branch`).
- `DROID_ACTION_REPO`: the mirror's clone URL from 6b, if the user chose one.

Never put `FACTORY_API_KEY` or a token value in this file. The `env:` mappings are required: Azure Pipelines does not pass secrets or `System.AccessToken` to scripts unless they are mapped. If `AZURE_DEVOPS_PAT` is not defined, the job receives the literal `$(AZURE_DEVOPS_PAT)` and treats it as unset, so keep the mapping. `fetchDepth: 0` is required, because the review computes the diff locally.

<!-- prettier-ignore -->
```yaml
# Droid automated code review for Azure Repos pull requests.
#
# Copy this file into your repository (e.g. azure-pipelines/droid-review.yml),
# create a pipeline from it, and add it to the target branch as a Build
# validation branch policy. Azure Repos ignores `pr:` triggers, so the policy
# is what runs it on pull requests. See docs/azure-devops-setup.md.
#
# Self-hosted agents (always on Azure DevOps Server): replace the pool with
#   pool:
#     name: <your agent pool>
# The agent needs Linux or macOS with bash, git, and curl (plus unzip when
# bun is not installed).
trigger: none
pr: none

pool:
  vmImage: ubuntu-latest

variables:
  # Holds the secret FACTORY_API_KEY (and optionally AZURE_DEVOPS_PAT).
  - group: droid-review
  - name: DROID_ACTION_REPO
    value: https://github.com/Factory-AI/droid-action.git
  - name: DROID_ACTION_REF
    value: main

steps:
  - checkout: self
    fetchDepth: 0
    persistCredentials: false
    clean: true

  - bash: |
      set -euo pipefail
      # Created first so the artifact step below always has a directory.
      mkdir -p "$AGENT_TEMPDIRECTORY/droid-debug"
      DROID_ACTION_DIR="$AGENT_TEMPDIRECTORY/droid-action"
      rm -rf "$DROID_ACTION_DIR"
      git clone --quiet --depth 1 --branch "$DROID_ACTION_REF" "$DROID_ACTION_REPO" "$DROID_ACTION_DIR"
      bash "$DROID_ACTION_DIR/azure-devops/run-review.sh"
    displayName: Droid code review
    env:
      FACTORY_API_KEY: $(FACTORY_API_KEY)
      SYSTEM_ACCESSTOKEN: $(System.AccessToken)
      AZURE_DEVOPS_PAT: $(AZURE_DEVOPS_PAT)
      AUTOMATIC_REVIEW: "true"
      AUTOMATIC_SECURITY_REVIEW: "false"
      REVIEW_DEPTH: deep
      INCLUDE_SUGGESTIONS: "true"
      REVIEW_DRAFTS: "false"
      FORK_PULL_REQUESTS: skip

  # Build artifacts work on Services and Server alike; the `publish`
  # shortcut (Pipeline Artifacts) is Services-only.
  - task: PublishBuildArtifacts@1
    displayName: Publish Droid debug artifacts
    condition: always()
    continueOnError: true
    inputs:
      PathtoPublish: $(Agent.TempDirectory)/droid-debug
      ArtifactName: droid-debug-$(System.JobAttempt)
      publishLocation: Container
```

## Error Handling (Azure DevOps)

Setup errors:

| Error                                          | Cause                                                   | Fix                                                                                        |
| ---------------------------------------------- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `curl: option --fail-with-body: is unknown`    | curl older than 7.76                                    | Tell user to upgrade curl                                                                  |
| `401`, or an HTML sign-in page instead of JSON | Setup token wrong, expired, or for another organization | Repeat Step 1                                                                              |
| `403` with `TF401027` on a push                | No Contribute permission on the repository              | Ask a Project Administrator, or use Open PRs from an account that can push                 |
| `400` with `TF401028` or "stale" on a push     | The branch moved after its head was read                | Read the head again (9c step 1) and retry                                                  |
| `409` on a push                                | The branch `add-factory-droid-review` already exists    | Run the idempotency check (9a)                                                             |
| `403` on policy configurations                 | No Edit policies permission                             | Ask a Project Administrator to run 9f                                                      |
| `403` on access control entries                | No Manage permissions permission                        | Ask a Project Administrator to grant Contribute to pull requests (7b step 4)               |
| `404` on `pipelinePermissions`                 | Older Server version without this endpoint              | Authorize the pipeline in Library > `droid-review` > Pipeline permissions, or click Permit |
| `400` "version out of range"                   | Azure DevOps Server older than 2020                     | Not supported                                                                              |

Errors from the review job:

| Error                                                                                 | Cause                                                                                                                                | Fix                                                                                                |
| ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------- |
| `Missing Azure DevOps token` (`MissingAzureDevopsTokenError`)                         | Neither `SYSTEM_ACCESSTOKEN: $(System.AccessToken)` nor a real `AZURE_DEVOPS_PAT` reached the step                                   | Restore the `env:` mapping in the pipeline file                                                    |
| `SYSTEM_ACCESSTOKEN was passed through as the literal string "$(System.AccessToken)"` | Mapping typo, or the macro was not expanded                                                                                          | Copy the `env:` block from the template                                                            |
| `FACTORY_API_KEY is not set`                                                          | Group not linked, variable not mapped in `env:`, or pipeline not authorized for the group. Checked before anything is posted         | Check 7a and 9e                                                                                    |
| `pull request comes from a fork` (exit 0)                                             | Fork pull requests are skipped before anything is posted, because secrets are withheld from fork builds (`FORK_PULL_REQUESTS: skip`) | Nothing to do with an Optional policy; with Required, set `FORK_PULL_REQUESTS: fail`               |
| `Droid review cannot run on fork pull requests` (exit 1)                              | `FORK_PULL_REQUESTS: fail` and the pull request comes from a fork. Nothing is posted                                                 | Expected with a Required policy; the pull request cannot be completed while the policy is Required |
| `FORK_PULL_REQUESTS must be "skip" or "fail"` (exit 1)                                | Typo in the input. Nothing is posted                                                                                                 | Set `FORK_PULL_REQUESTS` to `skip` or `fail`                                                       |
| `This pipeline needs permission to access a resource`                                 | Variable group not authorized for the pipeline                                                                                       | Run 9e, or click Permit                                                                            |
| `TF401027: You need the Git 'PullRequestContribute' permission`                       | Build service lacks Contribute to pull requests, or the wrong build service was granted                                              | Run 7b; check which identity runs the job                                                          |
| `Azure DevOps API 401`                                                                | PAT expired or lacks Code (Read & write), or job authorization scope blocks the repository                                           | Renew the PAT, or remove it to use `System.AccessToken`                                            |
| `Azure DevOps API 404` on `.../pullRequests/{id}`                                     | Job authorization scope limited to another project, or the token cannot see the repository                                           | Check the project's job authorization scope settings                                               |
| `commit <sha> is not available in the checkout; set fetchDepth: 0`                    | Shallow checkout                                                                                                                     | Keep `fetchDepth: 0`, and clear any "Shallow fetch" override in the pipeline settings              |
| `Not an Azure Repos Git repository (provider: GitHub)`                                | The pipeline builds a repository outside Azure Repos                                                                                 | Not supported                                                                                      |
| `Not a pull request build (Build.Reason=...)`                                         | The pipeline was run manually or by a CI trigger                                                                                     | Nothing to do; reviews run from the Build validation policy                                        |
| `No hosted parallelism has been purchased or granted`                                 | The organization has no Microsoft-hosted parallel jobs                                                                               | Request the free grant, buy parallel jobs, or rerun with a self-hosted pool (6a)                   |
| A run fails on a Windows agent                                                        | The pool contains Windows agents                                                                                                     | Use a pool of Linux or macOS agents (6a)                                                           |
| `git clone` of droid-action fails                                                     | The agent cannot reach `github.com` or the mirror, or `DROID_ACTION_REF` does not exist there                                        | Allow egress, or set `DROID_ACTION_REPO` to a mirror with droid-action's branches and tags (6b)    |
| `File /azure-pipelines/droid-review.yml not found`                                    | A pull request whose merge commit predates the pipeline file                                                                         | Merge the Droid pull request first, then re-queue the check                                        |
