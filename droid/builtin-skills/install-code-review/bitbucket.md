# Install Code Review: Bitbucket

Follow this file after Step 0 of `SKILL.md` identifies **Bitbucket Cloud** (`bitbucket.org`) or **Bitbucket Data Center** (self-hosted, including Bitbucket Server). The Rules in `SKILL.md` apply here too. Both variants share these steps; where they differ, a step gives a **Cloud** and a **Data Center** version. Use only the version for the variant Step 0 determined.

What gets installed: a CI job that runs on every pull request and calls `bitbucket/droid-review.sh` from the public [droid-action](https://github.com/Factory-AI/droid-action) repository. The job does a two-pass review, posts inline comments and a sticky tracking comment, optionally runs a security review, and skips draft pull requests. `@droid` mention responses are not available on Bitbucket.

- **Cloud** runs the job on Bitbucket Pipelines.
- **Data Center** has no built-in CI. The job runs on **Jenkins** (Bitbucket Branch Source plugin) or **Bamboo** (plan branches for pull requests). Any other CI can run the same script with the environment variables in "Other CI (Data Center)".

## Contents

- [Conventions](#conventions) and [Paged lists](#paged-lists)
- [Step 1: Set up the setup token](#step-1-bitbucket-set-up-the-setup-token)
- [Step 2: Verify prerequisites](#step-2-bitbucket-verify-prerequisites)
- [Step 3: Determine scope](#step-3-bitbucket-determine-scope)
- [Step 4: Choose repositories and CI](#step-4-bitbucket-choose-repositories-and-ci)
- [Step 5: Check permissions](#step-5-bitbucket-check-permissions)
- [Step 6: Review options](#step-6-bitbucket-review-options)
- [Step 7: Credentials for the review job](#step-7-bitbucket-credentials-for-the-review-job)
- [Step 8: Choose distribution strategy](#step-8-bitbucket-choose-distribution-strategy)
- [Step 9: Execute](#step-9-bitbucket-execute), including [Jenkins setup](#jenkins-setup) and [Bamboo setup](#bamboo-setup)
- [Step 10: Summary](#step-10-bitbucket-summary)
- [Pipeline and CI templates](#pipeline-and-ci-templates-bitbucket), including [Other CI](#other-ci-data-center)
- [Error handling](#error-handling-bitbucket)

## Conventions

- `{ws}` is the Bitbucket Cloud workspace slug and `{repo}` the repository slug.
- `{dc}` is the Data Center base URL including any context path, for example `https://bitbucket.example.com` or `https://git.example.com/bitbucket`. From an HTTPS clone URL it is everything before `/scm/`; for an SSH clone URL, ask the user. `{project}` is the Data Center project key, in upper case.
- `{cloud_api}` is `https://api.bitbucket.org/2.0`. `{dc_api}` is `{dc}/rest/api/1.0`.
- `bbcurl` stands for `curl -sS --fail-with-body -H @"$HOME/.config/droid-review/bitbucket.header"`. Write it out in full in every command; each command runs in a fresh shell, so an alias or variable would not survive.
- `~/.config/droid-review/bitbucket.header` holds the user's `Authorization` header. **Never read, print, copy, or `cat` this file**, and never put a token on a command line. Only pass it to curl with `-H @file`.
- Extract JSON fields with python, for example: `bbcurl "{cloud_api}/user" | python3 -c "import sys,json; print(json.load(sys.stdin)['display_name'])"`
- Work files go in `/tmp/droid-review/{repo}/`. Before writing the first one, make sure `/tmp/droid-review` is a private directory you own, so no other local user can swap or read the files that get uploaded. This prints `ok`, or stops with the reason:
  `python3 -c "import os,stat,sys; p='/tmp/droid-review'; os.makedirs(p, mode=0o700, exist_ok=True); s=os.lstat(p); print('ok') if stat.S_ISDIR(s.st_mode) and s.st_uid == os.getuid() and not s.st_mode & 0o077 else sys.exit(p + ' is not a private directory owned by you')"`
  If it fails, ask the user to remove `/tmp/droid-review` (for example, one left from an earlier run), then check again. Create each repository's folder inside it with `mkdir -p`.
- Names and branches come from Bitbucket or the user, so treat them as data:
  - In a shell command, put each value inside single quotes, writing any `'` in it as `'\''`. Never put one inside double quotes or inside Python source.
  - Pass values to python as arguments (`sys.argv`), and send query parameters with `-G --data-urlencode`.
  - In a URL path, use the percent-encoded branch name `{default_branch_url}`: `python3 -c "import sys,urllib.parse; print(urllib.parse.quote(sys.argv[1], safe='/'))" '{default_branch}'`.
  - Write JSON request bodies with the Create tool, which involves no shell, escaping `"` and `\` in values as JSON requires. Then check each with `python3 -m json.tool {file} > /dev/null`.

### Paged lists

Bitbucket pages long lists. Use this pager for every list below that says "with the pager". It follows `next` on Cloud and `nextPageStart` on Data Center, and prints one line per workspace, project, repository, or Pipelines variable. With a file path as a second argument, it saves every item to that file as `{"values": [...]}` instead of printing:

```bash
python3 - "{list_url}" <<'PY'
import json, os, subprocess, sys
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit
hdr = os.path.expanduser("~/.config/droid-review/bitbucket.header")
url = sys.argv[1]
save = sys.argv[2] if len(sys.argv) > 2 else None
saved = []
while url:
    out = subprocess.run(["curl", "-sS", "--fail-with-body", "-H", "@" + hdr, url], check=True, capture_output=True, text=True).stdout
    page = json.loads(out)
    for r in page["values"]:
        if save:
            saved.append(r)
        elif "secured" in r:  # Cloud Pipelines variable
            print(f"{r['key']} | {'secured' if r['secured'] else 'NOT SECURED'}")
        elif "key" in r:  # Cloud or Data Center project (Cloud projects also have "workspace")
            print(f"{r['key']} | {r['name']}")
        elif "slug" not in r:  # Cloud workspace membership
            print(f"{r['workspace']['slug']} | {'admin' if r.get('administrator') else 'member'}")
        elif "workspace" in r:  # Cloud repository
            print(f"{r['slug']} | project:{r['project']['key']} | default:{(r.get('mainbranch') or {}).get('name')} | fork:{'parent' in r}")
        else:  # Data Center repository
            print(f"{r['slug']} | archived:{r.get('archived', False)} | fork:{'origin' in r}")
    if "isLastPage" in page:  # Data Center
        if page["isLastPage"]:
            url = None
        else:
            parts = urlsplit(url)
            query = dict(parse_qsl(parts.query))
            query["start"] = str(page["nextPageStart"])
            url = urlunsplit(parts._replace(query=urlencode(query)))
    else:  # Cloud
        url = page.get("next")
if save:
    json.dump({"values": saved}, open(save, "w"))
PY
```

## Step 1 (Bitbucket): Set Up the Setup Token

This token is for the setup only: it lets this session read repositories, commit files, and open pull requests as the user. The review job gets its own, narrower token in Step 7. The user creates the token and writes the header file in their own terminal, so the token never passes through this session.

**Cloud:** tell the user:

> "Create an Atlassian API token with scopes at https://id.atlassian.com/manage-profile/security/api-tokens (choose **Create API token with scopes**, then **Bitbucket**). Select `read:user:bitbucket`, `read:workspace:bitbucket`, `read:project:bitbucket`, `read:repository:bitbucket`, `write:repository:bitbucket`, `admin:repository:bitbucket`, `read:pullrequest:bitbucket`, `write:pullrequest:bitbucket`, `read:pipeline:bitbucket`, `write:pipeline:bitbucket`, and `admin:pipeline:bitbucket`. Give it a short expiry. Then run this in your own terminal. It asks for your Atlassian account email and the token, and does not echo the token:"

```bash
bash -c 'umask 077; mkdir -p ~/.config/droid-review; read -rp "Atlassian account email: " E; read -rsp "API token: " T; echo; printf "Authorization: Basic %s\n" "$(printf "%s:%s" "$E" "$T" | base64 | tr -d "\n")" > ~/.config/droid-review/bitbucket.header'
```

**Data Center:** tell the user:

> "Create a personal HTTP access token in Bitbucket (your profile picture > Manage account > HTTP access tokens) with **Project admin** permission for a project-wide setup, or **Repository admin** for a single repository. Give it a short expiry. Then run this in your own terminal. It asks for the token and does not echo it:"

```bash
bash -c 'umask 077; mkdir -p ~/.config/droid-review; read -rsp "HTTP access token: " T; echo; printf "Authorization: Bearer %s\n" "$T" > ~/.config/droid-review/bitbucket.header'
```

Wait for the user to confirm, then continue to Step 2.

## Step 2 (Bitbucket): Verify Prerequisites

Run these checks in parallel. If any fail, stop and show the fix.

| Check            | Command                                                                                                                                         | On failure                                                                                                    |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| curl 7.76+       | `curl --version` (first line)                                                                                                                   | `--fail-with-body` needs curl 7.76 or later. Tell user to upgrade curl                                        |
| python3          | `python3 --version`                                                                                                                             | Tell user to install Python 3                                                                                 |
| Header file mode | `python3 -c "import os; print(oct(os.stat(os.path.expanduser('~/.config/droid-review/bitbucket.header')).st_mode & 0o777))"` must print `0o600` | Missing file: repeat Step 1. Other mode: tell user to run `chmod 600 ~/.config/droid-review/bitbucket.header` |
| API access       | Cloud: `bbcurl "{cloud_api}/user" \| python3 -c "import sys,json; print(json.load(sys.stdin)['display_name'])"`                                 | `401`: wrong email or token, repeat Step 1. `403`: a scope is missing, repeat Step 1                          |
| API access       | Data Center: `bbcurl -o /dev/null -D - "{dc_api}/application-properties" \| grep -i '^x-ausername:'` must print the user name                   | No `X-AUSERNAME` header means the server did not accept the token. Repeat Step 1                              |
| Server version   | Data Center only: `bbcurl "{dc_api}/application-properties" \| python3 -c "import sys,json; print(json.load(sys.stdin)['version'])"`            | The server is unreachable from this machine. Tell the user to check VPN or proxy settings                     |

Only proceed when ALL pass.

## Step 3 (Bitbucket): Determine Scope

Use AskUser, header `Scope`: "What scope do you want to set up Droid for?" Context: the repository found in Step 0, or that there is none. Options: **Single repository**; **Multiple repositories (workspace-wide)** on Cloud, or **Multiple repositories (project-wide)** on Data Center.

- If **Single repository**: from the repository located in Step 0, run `git remote get-url origin 2>/dev/null` and parse it. Cloud: `https://bitbucket.org/{ws}/{repo}.git` or `git@bitbucket.org:{ws}/{repo}.git`. Data Center: `https://{host}/scm/{project}/{repo}.git` or `ssh://git@{host}:7999/{project}/{repo}.git`. Confirm with the user, then get the default branch:
  - Cloud: `bbcurl "{cloud_api}/repositories/{ws}/{repo}" | python3 -c "import sys,json; print((json.load(sys.stdin).get('mainbranch') or {}).get('name'))"`
  - Data Center: `bbcurl "{dc_api}/projects/{project}/repos/{repo}/default-branch" | python3 -c "import sys,json; print(json.load(sys.stdin)['displayId'])"`

  `None` (Cloud) or `404` (Data Center) means the repository is empty: stop and tell the user to push a first commit. On Data Center, go to Step 4b. On Cloud, run the existing-review check at the end of 4c for this repository, then go to Step 5.

- If **Multiple repositories**: go to Step 4.

## Step 4 (Bitbucket): Choose Repositories and CI

### 4a. Identify the workspace or project (multi-repository only)

**Cloud:** list workspaces and whether the user administers them, with the pager: `{list_url}` = `https://api.bitbucket.org/2.0/user/workspaces?pagelen=100`.

Use AskUser to ask which workspace, with the slugs as options. Workspace variables need a workspace admin. If the chosen workspace is not `admin`, tell the user they can continue, but a workspace admin must add the workspace variables in Step 7, or they must use repository variables.

Bitbucket Cloud groups repositories into projects. Use AskUser to ask whether to limit the setup to one project. If yes, list the projects with the pager, `{list_url}` = `https://api.bitbucket.org/2.0/workspaces/{ws}/projects?pagelen=100`, and ask which one.

**Data Center:** list the projects the user administers, with the pager: `{list_url}` = `{dc}/rest/api/1.0/projects?permission=PROJECT_ADMIN&limit=100`.

Use AskUser to ask which project. If the list is empty, the user is not a project admin anywhere: tell them a project admin must run the project-wide setup, or they can use the single-repository flow.

### 4b. Choose the CI system (Data Center only)

Use AskUser, header `CI-system`: "Which CI system builds pull requests for these repositories?" Context: Data Center has no built-in CI, so the review runs on the CI system that builds pull requests. Options: **Jenkins** (Bitbucket Branch Source plugin); **Bamboo** (plan branches for pull requests); **Another CI system**.

- **Jenkins**: the setup commits a `Jenkinsfile` to each repository. A Jenkins admin must also configure Jenkins ("Jenkins setup" below).
- **Bamboo**: the setup commits `bamboo-specs/bamboo.yml` to each repository. A Bamboo admin must also configure Bamboo ("Bamboo setup" below).
- **Another CI system**: this setup cannot write that CI's configuration. Show the user "Other CI (Data Center)" below, skip to Step 7 to set up credentials, then go to Step 10 and report that no files were committed.

For a single repository, run the existing-review check at the end of 4c for this repository, then go to Step 5.

### 4c. Select target repositories (multi-repository only)

List repositories with the pager (Conventions).

- Cloud `{list_url}`: `https://api.bitbucket.org/2.0/repositories/{ws}?pagelen=100`. If the user picked a project in 4a, append `&q=project.key%3D%22{project_key}%22`.
- Data Center `{list_url}`: `{dc}/rest/api/1.0/projects/{project}/repos?limit=100`.

Use AskUser, header `Repos`: "Which repositories should Droid be enabled on?" Context: how many repositories the list has. Options: **All repositories**; **Filter by pattern**; **Let me select manually**.

Do not ask about archived Data Center repositories. They are read-only, so skip them and list them as skipped in the summary. If the selection includes forks, use AskUser, header `Forks`: "Include the Y forked repositories in Droid review?" Context: forks are usually copies of other projects. Options: **Yes, include forks**; **No, exclude forks**.

Get each selected repository's default branch:

- Cloud: the `default:` column above.
- Data Center: `bbcurl "{dc_api}/projects/{project}/repos/{repo}/default-branch" | python3 -c "import sys,json; print(json.load(sys.stdin)['displayId'])"`

A repository with no default branch (`None` in the Cloud list, or `404` from the Data Center call) is empty and cannot take the file. Skip it and list it as skipped (empty) in the summary, so the rest of the rollout continues.

Then check which repositories already have the review. For each one, get the default branch head and fetch the CI file at it (Step 9, "Get the default branch head" and "Check whether a file exists"): `bitbucket-pipelines.yml` on Cloud, `Jenkinsfile` for Jenkins, `bamboo-specs/bamboo.yml` for Bamboo. A repository already has the review if the file contains `droid-review.sh`, or, on Cloud, an `import:` line ending in `:droid-review`. If any do, use AskUser, header `Existing`: "X repositories already have the Droid review configured. What do you want to do?" Context: which repositories. Options: **Skip repositories that already have it**; **Update their configuration**.

## Step 5 (Bitbucket): Check Permissions

Probe an endpoint that only repository admins can read. `200` means the user is a repository admin; `403` means they are not.

- Cloud: `bbcurl -o /dev/null -w '%{http_code}\n' "{cloud_api}/repositories/{ws}/{repo}/permissions-config/users?pagelen=1"`
- Data Center: `bbcurl -o /dev/null -w '%{http_code}\n' "{dc_api}/projects/{project}/repos/{repo}/permissions/users?limit=1"`

Which repositories to probe:

- Single repository: that repository.
- Multiple repositories on Cloud: every selected repository, in parallel. Workspace membership does not make the user an admin of each repository.
- Multiple repositories on Data Center: none. 4a lists only projects the user administers, and a project admin administers every repository in the project.

`--fail-with-body` makes curl exit non-zero on `403`; read the printed status code, not the exit code. If any is not `200`, tell the user which repositories:

> "You are not an admin of {repositories}. You can still proceed, but a repository admin will need to add the CI credentials, enable Pipelines (Cloud), and merge the pull request in those repositories."

Use AskUser, header `Permissions`: "Continue without admin permissions?" Context: the message above. Options: **Yes, continue anyway**; **No, cancel**.

## Step 6 (Bitbucket): Review Options

Use AskUser with these questions, in one call. Each context says what the setting does:

1. Header `Auto-review`: "Enable automatic code review on pull requests?" Options: **Yes**; **No**.
2. Header `Security`: "Enable automatic security review on pull requests?" Options: **Yes**; **No**.
3. Header `Review-depth`: "Review depth for automatic reviews?" Options: **deep** (thorough); **shallow** (fast, cost-effective).

Automatic code review must be enabled, because it is what this setup installs. If the user answers No, tell them: "Automatic code review is what this setup installs on Bitbucket. Choose Yes to continue, or cancel."

## Step 7 (Bitbucket): Credentials for the Review Job

The review job needs two secrets:

| Name                    | Purpose                                                                               |
| ----------------------- | ------------------------------------------------------------------------------------- |
| `FACTORY_API_KEY`       | Authenticates the Droid CLI against Factory                                           |
| `DROID_BITBUCKET_TOKEN` | Lets the job read the pull request and post comments. Sent as `Authorization: Bearer` |

`DROID_BITBUCKET_TOKEN` must be an access token, not the user's API token. These credentials outlive the setup, so they must belong to the repository, project, workspace, or a dedicated service account, never to a person; a person's credential stops working when they leave.

- Cloud: a **repository**, **project**, or **workspace access token** with the `pullrequest:write` and `repository` scopes; comments are posted by a bot user named after the token. If enforcement is chosen in Step 8, the token also needs `repository:write`, because the job then posts a build status.
- Data Center: a **repository** or **project HTTP access token** (Repository settings or Project settings > HTTP access tokens) with **Repository read** permission (**Project read** for one token across a project); use **Repository write** if the instance restricts commenting. A personal HTTP access token also works, but only one created for a dedicated service account.

Creating Cloud access tokens needs repository, project, or workspace admin. A Cloud user who cannot create them can instead set `DROID_BITBUCKET_USERNAME` and `DROID_BITBUCKET_API_TOKEN` (HTTP Basic) for a dedicated service account (an Atlassian account used only for automation): its email and an API token with `read:pullrequest:bitbucket`, `write:pullrequest:bitbucket`, and `read:repository:bitbucket` (write scopes do not imply read scopes), plus the optional `read:user:bitbucket`, which lets the job look up its own account (`GET /2.0/user`) and edit its tracking comment in place. With enforcement, also add `write:repository:bitbucket`. Do not offer Bitbucket app passwords: Atlassian has retired them. Comments then appear under that account's name. If both are set, `DROID_BITBUCKET_TOKEN` wins. On Data Center, every user can create a personal HTTP access token, so this setup always uses `DROID_BITBUCKET_TOKEN` there.

<!-- two intentionally separate blockquotes; comment disambiguates them (MD028) -->

> **Security trade-off. Surface this to the user before proceeding:**
>
> Pull request pipelines take their configuration from the pull request's source branch. Anyone who can push a branch to the repository can change the pipeline file in their pull request so that it prints or sends `FACTORY_API_KEY` and the Bitbucket credential elsewhere. Masking only hides the values in logs. A stolen token keeps its permissions until it expires or is revoked.
>
> Mitigations to recommend (in decreasing order of preference):
>
> 1. **Use the narrowest token.** The default SHOULD be a repository access token, which can only be abused against that one repository. Use a project or workspace access token only when the rollout needs one token across repositories, such as the shared pipeline (Option C) with workspace variables.
> 2. **Use an access token, not a personal API token.** An access token is tied to a bot user, not to a person, and has only the scopes it needs.
> 3. **Grant only the listed permissions.** `pullrequest:write` and `repository` (read) on Cloud; Repository read on Data Center. Add write only for build statuses.
> 4. **Set a short expiry** and rotate the token on a schedule.
> 5. **Pull requests from forks** (Cloud) do not receive secured variables, so the review fails on them with `Missing Bitbucket credentials.` This protects the secrets; tell the user to expect it rather than work around it. On Jenkins and Bamboo, keep building pull requests from forks off unless the contributors are trusted.
>
> Ask the user who can push branches to these repositories before choosing a workspace- or project-wide token. If they don't know, recommend **repository access tokens** per repository.

### Cloud: Pipelines variables

Use AskUser, header `Credential`: "Which credential should the review job use to post comments?" Context: an access token works, but each run reposts the tracking comment and deletes the earlier one, so every run sends a new notification; for one comment updated in place, recommend the service account's API token with `read:user:bitbucket`. Options: **An access token in DROID_BITBUCKET_TOKEN (recommended)**; **A service account's email and API token**.

`{job_secrets}` is `DROID_BITBUCKET_TOKEN` for the first answer, and `DROID_BITBUCKET_USERNAME` and `DROID_BITBUCKET_API_TOKEN` for the second. Below, "the secrets" means `FACTORY_API_KEY` and `{job_secrets}`; check, add, and secure each of them.

Use AskUser, header `Variables`: "Where should FACTORY_API_KEY and the Bitbucket credential be stored?" Context: workspace variables apply to every repository in the workspace. Options: **Workspace variables** (all repositories inherit them); **Repository variables** (set on each repository).

Shared pipelines (Step 8, Option C) run with the consuming repository's variables plus workspace variables, so workspace variables are the usual choice for a workspace-wide rollout.

Check which variables exist (run in parallel; `{variables_url}` is the URL for the chosen level):

- Workspace: `{variables_url}` = `https://api.bitbucket.org/2.0/workspaces/{ws}/pipelines-config/variables` (note the hyphen)
- Repository: `{variables_url}` = `https://api.bitbucket.org/2.0/repositories/{ws}/{repo}/pipelines_config/variables/` (note the underscore and the trailing slash)
- Command: list them with the pager (Conventions), `{list_url}` = `{variables_url}?pagelen=100`. It prints each variable as `{key} | secured` or `{key} | NOT SECURED`, from every page.

If a secret exists but is `NOT SECURED`, tell the user to delete it and add it again as secured. For each missing secret, tell the user to add it in Bitbucket (Workspace settings or Repository settings > Pipelines > Repository variables, with **Secured** checked), or to run this in their own terminal. It reads the value without echoing it and creates a secured variable; replace `{name}` and `{variables_url}`:

```bash
bash -c 'read -rsp "Value for {name}: " V; echo; V="$V" python3 -c "import json,os; print(json.dumps({\"key\": \"{name}\", \"value\": os.environ[\"V\"], \"secured\": True}))" | curl -sS --fail-with-body -o /dev/null -w "%{http_code}\n" -H @"$HOME/.config/droid-review/bitbucket.header" -H "Content-Type: application/json" --data @- "{variables_url}"'
```

`201` means it was created. `409` means the key already exists. Wait for the user to confirm, then re-check.

With workspace variables, also check every selected repository's own variables (the repository `{variables_url}`), in parallel. A repository variable overrides a workspace variable with the same name, so a stale value from an earlier setup would still be used. If any repository has a variable named like one of the secrets, use AskUser, header `Overrides`: "{N} repositories have their own variables with the same names as the workspace secrets, and those override the workspace values. What do you want to do?" Context: those repositories and variable names. Options: **Keep the repository variables**; **I will delete them, then re-check**.

For the second answer, tell the user to delete them in Repository settings > Pipelines > Repository variables, wait for them to confirm, and re-check.

Inputs from Step 6 do not go here; they are written into the pipeline file.

### Data Center: Jenkins credentials

Tell the user to have a Jenkins admin add two **Secret text** credentials, with exactly these IDs, in a scope the review job can read (the organization folder, or global):

- `factory-api-key`: the Factory API key from https://app.factory.ai/settings/api-keys
- `bitbucket-droid-token`: the HTTP access token for the review job

The `Jenkinsfile` maps them to `FACTORY_API_KEY` and `DROID_BITBUCKET_TOKEN`. Wait for the user to confirm.

### Data Center: Bamboo variables

Tell the user to have a Bamboo admin add two **secret** variables at global or project level, with exactly these names. Plan level works only for a plan Bamboo already has: a new review plan exists only after Bamboo imports the Specs committed in Step 9, so plan-level variables for it are added after that, and the first run before then fails with `FACTORY_API_KEY is not set`.

- `FACTORY_API_KEY_SECRET`: the Factory API key
- `DROID_BITBUCKET_TOKEN_SECRET`: the HTTP access token for the review job

Bamboo masks variables whose names contain `secret`, and exposes them to scripts as `bamboo_FACTORY_API_KEY_SECRET` and `bamboo_DROID_BITBUCKET_TOKEN_SECRET`. Wait for the user to confirm.

## Step 8 (Bitbucket): Choose Distribution Strategy

For a single repository, skip the strategy question and use the single-repository steps in Step 9. For multiple repositories:

**Cloud:** sharing a pipeline configuration across repositories is a Bitbucket Cloud **Premium** feature; on Free and Standard plans, the import files cannot run the review. Use AskUser first, header `Plan`: "Is the {ws} workspace on the Bitbucket Cloud Premium plan?" Context: why the plan matters. Options: **Yes, Premium**; **No, Free or Standard**; **Not sure**.

Then use AskUser, header `Strategy`: "How should Droid be added to these repositories?" Options: **Shared pipeline (recommended)** (Premium only: one central definition; each repository imports it); **Open PRs** (opens a pull request in each repository); **Direct commit** (commits to each repository's default branch). Offer the shared pipeline only for **Yes, Premium**; otherwise offer only Open PRs and Direct commit, and the context says that the shared pipeline needs Premium (for **Not sure**, the plan is shown in Workspace settings > Plan details). The context gives these trade-offs:

- **Shared pipeline (recommended on Premium):** the review step lives once in a central repository in the workspace. Each repository gets a three-line `bitbucket-pipelines.yml` that imports it, and a change to the central file reaches every repository on its next pull request build.
- **Open PRs or Direct commit:** the full review step goes into each repository's `bitbucket-pipelines.yml`. Later changes need another run.

With the shared pipeline, also use AskUser, header `Import`: "How should the import file be added to each repository?" Options: **Open PRs**; **Direct commit**.

**Data Center** (Jenkins or Bamboo): use AskUser, header `Strategy`: "How should the CI file be added to these repositories?" Context: what each option does. Options: **Open PRs** (opens a pull request in each repository); **Direct commit** (commits to each repository's default branch).

Then, for single and multiple repositories alike, use AskUser, header `Enforcement`: "Require a successful Droid review before a pull request can merge?" Options: **No, reviews are advisory**; **Yes, require a successful review run**. The context explains: enforcement makes a pull request wait for a successful review run before it can merge. It proves the review ran; it does not block on the review's findings. A Factory outage or a missing secret then blocks merges until fixed. On Cloud, enforcement requires the **Premium** plan with "Prevent a merge with unresolved merge checks" turned on. On Free and Standard plans, merge checks are only shown, and a pull request can still merge.

On Cloud, the context also says that the Cloud merge check counts successful builds and cannot require the Droid build by name (see "Merge check (Cloud, enforcement only)"). On Data Center, the required build names the `droid-review` key, so only the review's own result counts.

If yes, set `BUILD_STATUS=true` and `REVIEW_DRAFTS=true` in the review job's inputs ("Pipeline and CI Templates (Bitbucket)"). The job then posts a build status with the key `droid-review`. `REVIEW_DRAFTS=true` is required with enforcement: a skipped draft posts a successful status, and a draft marked ready without a new push would keep it, so the pull request could merge without a review.

## Step 9 (Bitbucket): Execute

### Plan (multiple repositories)

Before the confirmation, write the plan to `/tmp/droid-review/plan.json` with the Create tool. It is a JSON list with one entry per selected repository, with these fields: `repo`, `default_branch`, `file` (the CI file path), `action` (`add`, `merge`, `update`, or `skip`, from 4c), `delivery` (`pr` or `commit`), and `status` (`pending`). It holds names and choices only, never a secret. Then validate it:

```bash
python3 - /tmp/droid-review/plan.json <<'PY'
import json, re, sys
text = open(sys.argv[1]).read()
plan = json.loads(text)
fields = ["repo", "default_branch", "file", "action", "delivery", "status"]
problems = [f"{e.get('repo')}: missing {k}" for e in plan for k in fields if not e.get(k)]
problems += [f"{e.get('repo')}: unknown action" for e in plan if e.get("action") not in ("add", "merge", "update", "skip")]
problems += [f"{e.get('repo')}: unknown delivery" for e in plan if e.get("delivery") not in ("pr", "commit")]
repos = [e.get("repo") for e in plan]
problems += [f"{r}: listed twice" for r in sorted({r for r in repos if repos.count(r) > 1})]
if re.search(r"fk-[A-Za-z0-9_-]{20,}|BBDC-|ATATT|ATCTT", text):
    problems.append("the plan contains what looks like a key or token")
print("\n".join(problems) or "ok")
PY
```

Fix the plan until it prints `ok`, and describe it in the confirmation. While executing, set each entry's `status` to `done`, `pr-opened`, `skipped`, or `failed: {reason}`. Build the Step 10 summary and any retry from the plan.

### Confirm

Before executing, tell the user exactly what will be created or modified, in how many repositories, with which strategy, and whether enforcement is on. Then use AskUser, header `Confirm`: "Ready to proceed with these changes?" Options: **Yes, go ahead**; **No, cancel**.

### Write files without shell expansion

CI files contain `$` references. Write each file to `/tmp/droid-review/{repo}/` with the Create tool, or with a quoted heredoc (`<<'EOF'`), never in a double-quoted string. Before uploading, check it:

- `grep -F 'droid-review.sh' /tmp/droid-review/{repo}/{file}` must match (for a Cloud import file, `grep -F ':droid-review'` instead).
- `grep -qE 'fk-[A-Za-z0-9_-]{20,}|BBDC-|ATATT|ATCTT' /tmp/droid-review/{repo}/{file} && echo 'TOKEN FOUND' || echo 'no tokens'` must print `no tokens`. `TOKEN FOUND` means a key or token was pasted into the file: rebuild it, and never print the matching line.

Upload each file as a multipart field with `-F "<field>=@<local file>"`, and pass every text field with `--form-string` in single quotes, so a value that starts with `@` or `<` is never read as a file and the shell never expands it.

### Get the default branch head

Read files and commit against one captured commit, `{parent_sha}`, so a concurrent change to the branch makes the commit fail instead of being overwritten:

- Cloud: `bbcurl "{cloud_api}/repositories/{ws}/{repo}/refs/branches/{default_branch_url}" | python3 -c "import sys,json; print(json.load(sys.stdin)['target']['hash'])"`
- Data Center: `bbcurl -G "{dc_api}/projects/{project}/repos/{repo}/commits" --data-urlencode 'until=refs/heads/{default_branch}' --data-urlencode 'limit=1' | python3 -c "import sys,json; print(json.load(sys.stdin)['values'][0]['id'])"`

The same commands with `add-factory-droid-review` in place of the default branch give that branch's head.

### Check whether a file exists

`{commit}` is a commit SHA: `{parent_sha}`, unless a step names another.

- Cloud: `bbcurl -o /tmp/droid-review/{repo}/existing -w '%{http_code}\n' "{cloud_api}/repositories/{ws}/{repo}/src/{commit}/{repo_path}"`
- Data Center: `bbcurl -o /tmp/droid-review/{repo}/existing -w '%{http_code}\n' "{dc_api}/projects/{project}/repos/{repo}/raw/{repo_path}?at={commit}"`

`200` means the file exists and its content is in `existing`; `404` means it does not. On `404` curl also exits non-zero; read the printed status code, not the exit code.

### Commit a file

**Cloud** (`POST /2.0/repositories/{ws}/{repo}/src`). The form field name is the path in the repository. The same call creates or replaces a file. A `branch` that does not exist yet is created from `parents`:

```bash
curl -sS --fail-with-body -H @"$HOME/.config/droid-review/bitbucket.header" -X POST \
  "https://api.bitbucket.org/2.0/repositories/{ws}/{repo}/src" \
  -F "{repo_path}=@/tmp/droid-review/{repo}/{file}" \
  --form-string 'message=ci: add Factory Droid code review' \
  --form-string 'branch={branch}' \
  --form-string 'parents={parent_sha}'
```

`{parent_sha}` is the commit the file was read at ("Get the default branch head"). `201` means the commit was created.

**Data Center** (`PUT {dc_api}/projects/{project}/repos/{repo}/browse/{repo_path}`):

```bash
curl -sS --fail-with-body -H @"$HOME/.config/droid-review/bitbucket.header" -X PUT \
  "{dc}/rest/api/1.0/projects/{project}/repos/{repo}/browse/{repo_path}" \
  -F "content=@/tmp/droid-review/{repo}/{file}" \
  --form-string 'message=ci: add Factory Droid code review' \
  --form-string 'branch={branch}' \
  --form-string 'sourceBranch={default_branch}' \
  --form-string 'sourceCommitId={source_commit}'
```

- To commit on a new branch, pass the new name as `branch` and the default branch as `sourceBranch`. To commit straight to the default branch, pass it as `branch` and leave out `sourceBranch`.
- When the file already exists, `sourceCommitId` is required. Use `{parent_sha}`, the commit the file was read at ("Get the default branch head"). Leave it out when the file is new.
- To commit a second file to the new branch, pass the new branch as `branch`, leave out `sourceBranch`, and use the new branch's latest commit as `sourceCommitId` only if that file already exists.

### Open a pull request

Write the body to `/tmp/droid-review/{repo}/pr.json` with the Create tool, and check that it is valid JSON (Conventions). The description must say what was added, list the secrets from Step 7 that a repository admin must add, and link to https://app.factory.ai/settings/api-keys and https://docs.factory.ai.

**Cloud:**

- Body: `{"title": "Enable Factory Droid automated code review", "description": "{pr_body}", "source": {"branch": {"name": "add-factory-droid-review"}}, "destination": {"branch": {"name": "{default_branch}"}}, "close_source_branch": true}`
- Command: `bbcurl -X POST -H 'Content-Type: application/json' --data @/tmp/droid-review/{repo}/pr.json "{cloud_api}/repositories/{ws}/{repo}/pullrequests" | python3 -c "import sys,json; print(json.load(sys.stdin)['links']['html']['href'])"`

**Data Center:**

- Body: `{"title": "Enable Factory Droid automated code review", "description": "{pr_body}", "fromRef": {"id": "refs/heads/add-factory-droid-review", "repository": {"slug": "{repo}", "project": {"key": "{project}"}}}, "toRef": {"id": "refs/heads/{default_branch}", "repository": {"slug": "{repo}", "project": {"key": "{project}"}}}}`
- Command: `bbcurl -X POST -H 'Content-Type: application/json' --data @/tmp/droid-review/{repo}/pr.json "{dc_api}/projects/{project}/repos/{repo}/pull-requests" | python3 -c "import sys,json; print(json.load(sys.stdin)['links']['self'][0]['href'])"`

### Idempotency check (before every repository)

1. Apply the skip or update choice from 4c first. A repository the user chose to skip gets no further changes, including to an open setup pull request.
2. With **Direct commit**, skip the rest of this check and commit to the default branch as usual. If an earlier setup pull request is still open, list it in the summary so the user can close it.
3. Check for the branch:
   - Cloud: `bbcurl -o /dev/null -w '%{http_code}\n' "{cloud_api}/repositories/{ws}/{repo}/refs/branches/add-factory-droid-review"` (`200` means it exists)
   - Data Center: `bbcurl "{dc_api}/projects/{project}/repos/{repo}/branches?filterText=add-factory-droid-review" | python3 -c "import sys,json; print(any(b['displayId']=='add-factory-droid-review' for b in json.load(sys.stdin)['values']))"`
4. If it exists, look for an open pull request from it. Each command prints the pull request URL and its target branch, or `NONE`:
   - Cloud: `bbcurl -G "{cloud_api}/repositories/{ws}/{repo}/pullrequests" --data-urlencode 'q=source.branch.name="add-factory-droid-review" AND source.repository.full_name="{ws}/{repo}" AND state="OPEN"' | python3 -c "import sys,json; v=json.load(sys.stdin)['values']; print(v[0]['links']['html']['href'], '|', v[0]['destination']['branch']['name']) if v else print('NONE')"`
   - Data Center: `bbcurl "{dc_api}/projects/{project}/repos/{repo}/pull-requests?direction=OUTGOING&at=refs/heads/add-factory-droid-review&state=OPEN" | python3 -c "import sys,json; v=json.load(sys.stdin)['values']; print(v[0]['links']['self'][0]['href'], '|', v[0]['toRef']['displayId']) if v else print('NONE')"`
5. If the open pull request targets `{default_branch}`, reuse it, so the settings chosen now and any step that failed last time still apply:
   1. Refresh the branch as in steps 1 to 3 of the `1` case below, building the CI file from the branch copy (commit only if the branch copy differs).
   2. Print `⊘ {repo}: pull request already exists: {url}`.
   3. Skip opening a pull request, but run every remaining step for the repository: enable Pipelines and the merge check on Cloud, or the required build on Data Center, each following "When to add enforcement".

   If it targets another branch, the default branch changed after it was opened, and merging it would not install the review where enforcement expects it. Do not reuse it: print `✗ {repo}: an earlier setup pull request targets {target}; close it and rerun`, and continue with the next repository.

6. If there is only a branch, check whether it has commits the default branch lacks. Each command prints `0` or `1`:
   - Cloud: `bbcurl -G "{cloud_api}/repositories/{ws}/{repo}/commits/add-factory-droid-review" --data-urlencode 'exclude={default_branch}' --data-urlencode 'pagelen=1' | python3 -c "import sys,json; print(len(json.load(sys.stdin)['values'][:1]))"`
   - Data Center: `bbcurl -G "{dc_api}/projects/{project}/repos/{repo}/commits" --data-urlencode 'since=refs/heads/{default_branch}' --data-urlencode 'until=refs/heads/add-factory-droid-review' --data-urlencode 'limit=1' | python3 -c "import sys,json; print(len(json.load(sys.stdin)['values'][:1]))"`

   **`0`:** the branch is left over from an earlier setup whose pull request was merged or declined, and holds nothing the default branch lacks. Delete it, then continue as if there were no branch:
   - Cloud: `bbcurl -X DELETE "{cloud_api}/repositories/{ws}/{repo}/refs/branches/add-factory-droid-review"`
   - Data Center: `bbcurl -X DELETE -H 'Content-Type: application/json' --data '{"name": "refs/heads/add-factory-droid-review", "dryRun": false}' "{dc}/rest/branch-utils/1.0/projects/{project}/repos/{repo}/branches"`

   **`1`:** an earlier run stopped after its commit. Resume on that branch, so the pull request gets the settings chosen now:
   1. Get the branch head ("Get the default branch head", with `add-factory-droid-review`), and fetch the branch's copy with "Check whether a file exists", using that head as `{commit}` and `branch-copy` in place of `existing`.
   2. Build the CI file from the branch copy, not from the default branch, so changes a reviewer made on the branch stay: apply step 3 of "Build the CI file" to it (replace only the installed review and its settings), or step 4 if the review is no longer in it. Only if the branch has no copy, build it from the default branch as usual.
   3. If `cmp -s /tmp/droid-review/{repo}/branch-copy /tmp/droid-review/{repo}/{file}` succeeds, skip the commit. Otherwise commit to the branch: on Cloud with `branch=add-factory-droid-review` and `parents` set to the branch head; on Data Center with `branch=add-factory-droid-review`, no `sourceBranch`, and `sourceCommitId` set to the branch head if the branch has the file.
   4. Open the pull request.

### Build the CI file for a repository

Ask every question for the repository before its first commit, including "Shared-update" below and "Old-enforcement" in "Advisory updates", and apply the answers to the file contents; never commit and then change the file to match a later answer.

1. Get the default branch head (`{parent_sha}`), then check whether the CI file exists at that commit. Build from that content, and commit with the same `{parent_sha}`. If the built file is identical to that content (`cmp -s`), skip the commit and continue with the repository's remaining steps: the file is already in place, and Data Center also answers `409` to a commit that changes nothing. If the commit is rejected because the branch moved (Cloud `400`, Data Center `409`), start again from this step; never commit content read at an older commit.
2. If it does not, use the full template from "Pipeline and CI Templates (Bitbucket)".
3. If it already contains the review and the user chose to update it (4c), replace the installed review instead of adding a second one, and leave everything else as it is:
   - **Cloud `bitbucket-pipelines.yml`:** in each `pull-requests` pattern, replace the step whose script runs `droid-review.sh` (normally named `Droid code review`, but match the invocation, not the name) with the template's step.
   - **Cloud `import:` ending in `:droid-review`:** leave this repository's file as it is. Its settings live in the central repository the import names (`{central_repo}:{central_branch}:droid-review`). Use AskUser once for all such repositories, header `Shared`: "Apply the chosen settings to the shared definition in {central_repo}? This changes the review for every repository that imports it, including repositories outside this rollout." Context: {N} repositories import it, so this changes the review for every repository that imports it. Options: **Yes, update the shared definition**; **No, leave it as it is**.

     Other repositories can import the same definition, so never turn off its status reporting: if it has `BUILD_STATUS=true`, keep `BUILD_STATUS=true` and `REVIEW_DRAFTS=true` in it even when the user chose no enforcement, and only relax this rollout's own restrictions ("Advisory updates"). Tell the user this in the confirmation.

     For yes, update the central repository as in Option C step 3, but on the branch the import names (`{central_branch}`), not the central repository's default branch: get that branch's head, merge into its `bitbucket-pipelines.yml`, and commit with `branch` set to `{central_branch}` and `parents` set to that head. Group the repositories by the `{central_repo}:{central_branch}` they import and update each pair once. For no, report these repositories as unchanged, because the import cannot apply the new settings, and skip their remaining steps (including the merge check): the shared definition keeps its old settings, so it may not post the build status the check would count.

   - **`Jenkinsfile`:** in a file from the template, replace the `stage('Droid code review')` block with the template's stage. In a stage merged into an existing file (step 4), replace only the stage's `steps { }` with the template's, and keep its own `agent` and `post` blocks, adding them as in step 4 if they are missing: with `agent none` at pipeline level, the stage has no node or workspace without them. Also set `AUTOMATIC_REVIEW`, `REVIEW_DEPTH`, `AUTOMATIC_SECURITY_REVIEW`, `BUILD_STATUS`, and `REVIEW_DRAFTS` to the chosen values where the installed review sets them, adding any that are missing: the pipeline-level `environment { }` block for a file from the template, or the stage's own `environment { }` for a stage merged into an existing file. Otherwise the old values stay, and enforcement could require a build status the job never posts.
   - **`bamboo-specs/bamboo.yml`:** replace the YAML document whose script runs `droid-review.sh` with the template, keeping that plan's `project-key`, `key`, and `name`.
   - If enforcement is off, also run "Advisory updates" (below) for the repository, because an earlier run may have left enforcement that the job no longer satisfies.
4. If it exists without the review, read it and merge; never overwrite it:
   - **Cloud `bitbucket-pipelines.yml`:** add the review step under `pipelines.pull-requests`. Append it to the step list of every existing pattern, and add a `"**"` pattern if there is none. If a pattern has a step or stage with `trigger: manual`, insert the review before the first such step or stage instead: entries after a manual step or stage wait for someone to run it, so the review would never run by itself. Bitbucket only runs pull request pipelines from `pull-requests:`, so a step anywhere else never runs the review. If a pattern holds an `import:` instead of a step list, do not change it: skip the repository and report it.
   - **`Jenkinsfile`:** if it is a declarative pipeline (`pipeline {`), add the "Droid code review" stage from the template as the last entry of its `stages { }` block, with the stage-level `agent` and `environment` from the template so it does not depend on the existing agent. Keep the existing pipeline-level `post` block unchanged, and put the template's `archiveArtifacts` line in an `always` section of the review stage's own `post` block, so it runs on the stage's agent and workspace (a pipeline with `agent none` has neither at pipeline level). If it is a scripted pipeline, skip the repository and report that the stage must be added by hand. Use Open PRs for existing `Jenkinsfile`s even if the user chose direct commit, and say so in the confirmation.
   - **`bamboo-specs/bamboo.yml`:** Bamboo YAML Specs allow several plans in one file. Append a `---` line and the review plan from the template as a new document.

### When to add enforcement

Add enforcement (the Cloud merge check or the Data Center required build) only when the review on the default branch already posts the `droid-review` status. Until then, pull requests run the old configuration, or none, and nothing posts the status the check waits for, so they could never merge. With Direct commit, the commit has just put the new file there; with Open PRs, it is there only after the setup pull request merges.

1. Get the default branch head again, and fetch the CI file with "Check whether a file exists", using that head as `{commit}` and `default-copy` in place of `existing`. For a repository that imports the shared pipeline, fetch the central repository's `bitbucket-pipelines.yml` on `{central_branch}` instead.
2. Check it. This prints `True` when the review posts the status:

   ```bash
   python3 - /tmp/droid-review/{repo}/default-copy '{file}' '{source}' <<'PY'
   import re, sys
   text, name, source = open(sys.argv[1]).read(), sys.argv[2], sys.argv[3]
   indent = lambda line: len(line) - len(line.lstrip(" "))
   def block(lines, i):
       # Line i and the lines nested under it.
       base, body = indent(lines[i]), [lines[i]]
       for rest in lines[i + 1:]:
           # A sequence may start at the key's own indent; its items stay in the block.
           if rest.strip() and not rest.lstrip().startswith("#") and indent(rest) <= base and not (indent(rest) == base and rest.lstrip().startswith("-") and not lines[i].lstrip().startswith("-")):
               break
           body.append(rest)
       return body
   def child(lines, key):
       # The lines under `key:`, a direct child of this level, or None.
       content = [l for l in lines if l.strip() and not l.lstrip().startswith("#")]
       if not content:
           return None
       base = indent(content[0])
       for i, line in enumerate(lines):
           # YAML allows a quoted key, an anchor or tag, and an inline comment after it.
           if indent(line) == base and re.fullmatch(r"([\"']?)" + re.escape(key) + r"\1:(\s+[&!]\S+)*\s*(#.*)?", line.strip()):
               return block(lines, i)[1:]
       return None
   jenkins = name.endswith("Jenkinsfile")
   if not jenkins:
       lines = text.splitlines()
       definition = None if source != "central" else child(child(child(lines, "definitions") or [], "pipelines") or [], "droid-review")
       if definition is not None:
           # Add the anchored blocks the definition refers to, such as `- step: *review`.
           def overrides_script(body, j):
               # A `<<: *x` merge whose mapping sets its own `script` does not use x's script.
               k, siblings = indent(body[j]), []
               for step in (-1, 1):
                   n = j + step
                   while 0 <= n < len(body) and (not body[n].strip() or indent(body[n]) >= k):
                       if body[n].strip() and indent(body[n]) == k:
                           siblings.append(body[n])
                       n += step
               return any(re.match(r"\s*script:", s) for s in siblings)
           def references(lines):
               body = [re.sub(r"\s+#.*$", "", l) for l in lines if not l.lstrip().startswith("#")]
               return {m.group(1) for j, l in enumerate(body) for m in re.finditer(r"\*([\w.-]+)", l) if not (re.match(r"\s*<<:", l) and overrides_script(body, j))}
           seen = set()
           while True:
               names = references(definition) - seen
               if not names:
                   break
               seen |= names
               for i, line in enumerate(lines):
                   anchor = re.search(r"&([\w.-]+)", line)
                   if anchor and anchor.group(1) in names:
                       definition = definition + block(lines, i)
           text = "\n".join(definition)
       text = "\n".join(c for c in re.split(r"^\s*(?:-\s+step:|---)", text, flags=re.M) if "droid-review.sh" in c)
   v = re.findall(r"^\s*(?:-\s+)?(?:export\s+)?BUILD_STATUS\s*[=:]\s*['\"]?(\w+)", text, re.M)
   print(bool(v) and (v[-1] == "true" if jenkins else all(x == "true" for x in v)))
   PY
   ```

   `{source}` is `central` when checking the central repository's file for a repository that imports the shared pipeline, and `repo` otherwise. Commented-out lines do not count. In a `Jenkinsfile`, the review stage's own `environment` comes after the pipeline-level one and overrides it, so the last setting counts. In other files, only the steps (or Bamboo plan documents) that run `droid-review.sh` count, and with `central` only those under `definitions.pipelines.droid-review`, the definition the repositories import, so other pipelines in the file, including other review definitions, do not change the result; every counted review step must post.

3. `True`: add the enforcement. `False`, or no file: skip it, list the repository as "enforcement pending" in the summary, and tell the user to rerun this setup after the setup pull request merges (and, for Bamboo, after Bamboo has created the plan from it). The rerun finds the file and adds the enforcement. If the file is there but the check still prints `False`, tell the user the setup could not confirm `BUILD_STATUS=true` in it (an unusual YAML layout can hide it), and offer to add the enforcement once they have checked the file themselves.
4. Before adding it on Cloud or Jenkins, which run the pipeline file from the pull request's source branch, tell the user that open pull requests whose branch was created before the review reached the default branch do not run the review, so they cannot merge until their author merges the default branch into the branch and pushes. Use AskUser once for all such repositories: add the enforcement now, or skip it and list them as "enforcement pending" (rerun this setup to add it later).

### Cloud single repository

1. Run the idempotency check.
2. Build `bitbucket-pipelines.yml`.
3. Commit it to a new branch `add-factory-droid-review`, with `parents` set to `{parent_sha}`.
4. Enable Pipelines (below), so the pull request's own build runs the review.
5. Open the pull request and print its URL.
6. If enforcement is on, add the merge check (below), following "When to add enforcement".

### Cloud Option A: Direct commit

For each selected repository:

1. Build `bitbucket-pipelines.yml`.
2. Commit it to the default branch, with `branch` set to the default branch and `parents` set to `{parent_sha}`.
3. Enable Pipelines (below).
4. If enforcement is on, add the merge check (below), following "When to add enforcement".
5. Print `✓ {repo}: committed bitbucket-pipelines.yml`.

On error, print `✗ {repo}: {error message}` and continue with the next repository.

### Cloud Option B: Open PRs

For each selected repository, run the Cloud single-repository steps, then print `✓ {repo}: PR opened: {url}`. On error, print `✗ {repo}: {error message}` and continue.

### Cloud Option C: Shared pipeline

1. Use AskUser, header `Repo-name`: "Name for the central repository that holds the shared Droid pipeline?" Options: **droid-pipelines (Recommended)**; **Another name** (type it).
2. Check whether it exists: `bbcurl -o /dev/null -w '%{http_code}\n' "{cloud_api}/repositories/{ws}/{central_repo}"`. If it does not (`404`), create it as a private repository. Bitbucket Cloud requires a project; use the project from 4a, or ask the user for one:
   `bbcurl -X POST -H 'Content-Type: application/json' --data '{"scm": "git", "is_private": true, "project": {"key": "{project_key}"}, "description": "Shared Factory Droid review pipeline"}' "{cloud_api}/repositories/{ws}/{central_repo}"`
3. Build the central `bitbucket-pipelines.yml` from "Shared pipeline: central repository". The central file holds no secrets.
   - New repository: commit it with `branch` set to `main` and no `parents`, because the repository has no branch yet.
   - Existing repository with no commits: `bbcurl "{cloud_api}/repositories/{ws}/{central_repo}" | python3 -c "import sys,json; print((json.load(sys.stdin).get('mainbranch') or {}).get('name') or 'EMPTY')"` prints its default branch, or `EMPTY` when it has no branch yet. For `EMPTY`, commit as for a new repository.
   - Existing repository with a default branch: get its default branch head and check for its `bitbucket-pipelines.yml` at that commit. If it has one, merge instead of replacing it, because other repositories may import its other pipelines: set `export: true`, add or replace only `definitions.pipelines.droid-review` with the template's, and keep everything else. Repositories outside this rollout may import the existing definition, so if it has `BUILD_STATUS=true`, keep `BUILD_STATUS=true` and `REVIEW_DRAFTS=true` in the new one even when the user chose no enforcement, as for "Shared-update", and tell the user. If the file cannot be parsed as YAML, do not change it; ask the user for another central repository name. Commit to its default branch with `parents` set to that head.
4. For each selected repository, build the import file from "Shared pipeline: each repository", with `{central_branch}` set to the central repository's default branch:
   - If the repository has no `bitbucket-pipelines.yml`, use the import file as is.
   - If it has one with no `pull-requests` patterns, add `pull-requests:` with the `"**": import:` entry under `pipelines`.
   - If it already has any `pull-requests` pattern, do not add the import. A pull request runs only the most specific matching pattern, so a `"**"` import would not run for branches such as `feature/*` that match another pattern, and an import on an existing `"**"` pattern would replace its steps. Fall back to merging the full review step into every pattern for that repository (as in Option A or B), and report the fallback.
5. Deliver the file as chosen for the import file: commit it to the default branch, or commit it to `add-factory-droid-review` and open a pull request.
6. Enable Pipelines (below).
7. If enforcement is on, add the merge check (below), following "When to add enforcement".

### Enable Pipelines (Cloud)

1. Check: `bbcurl "{cloud_api}/repositories/{ws}/{repo}/pipelines_config" | python3 -c "import sys,json; print(json.load(sys.stdin).get('enabled'))"`. A `404` means Pipelines was never configured.
2. If not `True`: `bbcurl -X PUT -H 'Content-Type: application/json' --data '{"enabled": true}' "{cloud_api}/repositories/{ws}/{repo}/pipelines_config"`. Enabling Pipelines needs repository admin. On `403` (a user who continued without admin in Step 5), do not stop: mark "Pipelines pending" for the repository, continue with its remaining steps (including opening the pull request), and list it in the summary for a repository admin to turn on in Repository settings > Pipelines > Settings.
3. Private repositories consume the workspace's build minutes. If the workspace is on the Free plan, warn the user that each review uses build minutes from a small monthly quota.

### Merge check (Cloud, enforcement only)

Bitbucket Cloud has no workspace-level API for branch restrictions, so add one per repository. Branch restrictions need repository admin: on `403`, mark "enforcement pending" for the repository, continue with its remaining steps, and list it in the summary for a repository admin.

1. Look for one. Save the repository's passing-build restrictions from every page with the pager: `{list_url}` = `{cloud_api}/repositories/{ws}/{repo}/branch-restrictions?kind=require_passing_builds_to_merge&pagelen=100`, with `/tmp/droid-review/{repo}/restrictions.json` as a second argument after `"{list_url}"`. Then `python3 -c "import sys,json; v=[r for r in json.load(open(sys.argv[1]))['values'] if r.get('kind')=='require_passing_builds_to_merge' and r.get('pattern')==sys.argv[2]]; print(v[0]['id'], v[0].get('value') or 0) if v else print('NONE')" /tmp/droid-review/{repo}/restrictions.json '{default_branch}'` prints the restriction ID and its minimum, or `NONE`.
2. Write the body to `/tmp/droid-review/{repo}/restriction.json` with the Create tool: `{"kind": "require_passing_builds_to_merge", "pattern": "{default_branch}", "value": {min_builds}}`.
3. If step 1 printed an ID with a minimum below `{min_builds}`, raise it, or other builds alone can still satisfy it: `bbcurl -X PUT -H 'Content-Type: application/json' --data @/tmp/droid-review/{repo}/restriction.json "{cloud_api}/repositories/{ws}/{repo}/branch-restrictions/{restriction_id}"`. Leave a higher minimum as it is.
4. If it printed `NONE`, create it: `bbcurl -X POST -H 'Content-Type: application/json' --data @/tmp/droid-review/{repo}/restriction.json "{cloud_api}/repositories/{ws}/{repo}/branch-restrictions"`

This check is not tied to the Droid review. It requires at least `{min_builds}` successful builds on the pull request's last commit, with no failed and no in-progress builds; Bitbucket Cloud cannot require a specific build key. A failed or running review blocks the merge, but if other builds pass before the review's status appears, they can satisfy the count. To make the review count, set `{min_builds}` to the number of builds that report on each pull request, including the Droid review: ask the user once how many other builds report on pull requests in these repositories (CI pipelines, external CI), and add 1. Tell the user about this limit in the confirmation. Blocking requires Bitbucket Cloud Premium: tell the user to turn on **Prevent a merge with unresolved merge checks** for the branch in Repository settings > Branch restrictions. On Free and Standard plans the check is only shown.

### Data Center (Jenkins or Bamboo)

For each repository, single or multiple:

1. Run the idempotency check.
2. Build the CI file (`Jenkinsfile` at the repository root, or `bamboo-specs/bamboo.yml`).
3. **Open PRs** (and every single-repository setup): commit it to a new branch `add-factory-droid-review` with `sourceBranch` set to the default branch, then open the pull request. **Direct commit**: commit it to the default branch.
4. If enforcement is on, add the required build (below), following "When to add enforcement". Bamboo also creates a plan, and its pull request plan branches, only from the Specs on the default branch.
5. Print `✓ {repo}: PR opened: {url}` or `✓ {repo}: committed {file}`. On error, print `✗ {repo}: {error message}` and continue with the next repository.

Then give the user the Jenkins or Bamboo setup steps below for their CI admin. The review does not run until the CI system builds pull requests.

### Required build (Data Center, enforcement only)

The review job posts a build status with the key `droid-review` when `BUILD_STATUS=true`. Require that key, because the CI system's own build keys are hard to predict.

- **Project-wide:** this applies to every repository in the project, and pull requests in a repository without the review job could never merge. Offer it only when the rollout covers every repository in the project that can take pull requests: none deselected, filtered out, skipped as already configured, excluded as forks, or failed. Otherwise use per-repository conditions. If it applies, tell the user to add it in Project settings > Required builds: build key `droid-review`, branch = the default branch (or "Any branch"). With Bamboo and Open PRs, tell them to add it only after every setup pull request has merged (step 4 of "Data Center").
- **Per repository**, through the API (Bitbucket Data Center 7.14 or later):
  1. Save the repository's conditions, from every page, with the pager: `{list_url}` = `{dc}/rest/required-builds/latest/projects/{project}/repos/{repo}/conditions?limit=100`, with `/tmp/droid-review/{repo}/conditions.json` as a second argument after `"{list_url}"`. Then check them. This prints `EXISTS`, `EXEMPT {condition_id} {exempt_branches}`, or `NONE`:

     ```bash
     python3 - /tmp/droid-review/{repo}/conditions.json '{default_branch}' <<'PY'
     import json, sys
     ref = "refs/heads/" + sys.argv[2]
     found = "NONE"
     for c in json.load(open(sys.argv[1]))["values"]:
         m = c.get("refMatcher") or {}
         if "droid-review" not in c.get("buildParentKeys", []):
             continue
         if m.get("id") != ref and (m.get("type") or {}).get("id") != "ANY_REF":
             continue
         exempt = c.get("exemptRefMatcher")
         if not exempt:
             found = "EXISTS"
             break
         found = f"EXEMPT {c['id']} {exempt.get('displayId') or exempt.get('id')}"
     print(found)
     PY
     ```

     Only a condition for the default branch, or for any branch, counts; one for another branch leaves the default branch unprotected.
     - `EXISTS`: skip the rest.
     - `EXEMPT`: a Droid condition exists, but pull requests from `{exempt_branches}` do not need the review. Use AskUser once for all such repositories, listing them: keep the exemptions (report these repositories as enforced except for those branches, and skip the rest), or add a condition without exemptions (continue; the existing condition stays).
     - `NONE`: continue.

  2. Write the body to `/tmp/droid-review/{repo}/required-build.json` with the Create tool: `{"buildParentKeys": ["droid-review"], "refMatcher": {"id": "refs/heads/{default_branch}", "type": {"id": "BRANCH"}}}`.
  3. Create it: `bbcurl -X POST -H 'Content-Type: application/json' --data @/tmp/droid-review/{repo}/required-build.json "{dc}/rest/required-builds/latest/projects/{project}/repos/{repo}/condition"` (singular: `/conditions` is the list).

### Advisory updates

When an installed review is updated with enforcement off, the job stops posting the `droid-review` build status. Enforcement left by an earlier run would then block merges. First check whether the installed file, read in step 1 of "Build the CI file" before the update, posts the status: apply the check in step 2 of "When to add enforcement" to `/tmp/droid-review/{repo}/existing`. For a repository that imports the shared pipeline, its own file has no `BUILD_STATUS`, so check the central repository's `bitbucket-pipelines.yml` on `{central_branch}` instead, read before "Shared-update" changes it, with `{source}` set to `central`. Then look for enforcement below either way: `False` can also mean the check could not read an unusual YAML layout, so never skip the lookup on `False`.

- Data Center: save the repository's conditions from every page, as in step 1 of "Required build" (the pager with `/tmp/droid-review/{repo}/conditions.json` as its second argument), then plan their change. Only conditions for exactly the default branch are changed; a condition for another branch, a pattern, or any branch also protects branches this setup does not manage, so it is listed as `OTHER` and left as it is. A condition can require several build keys, so only `droid-review` is removed: a condition with other keys gets an update body that keeps them and its branch settings, and only a condition with no other keys is deleted. This prints `UPDATE {condition_id}`, `DELETE {condition_id}`, or `OTHER {condition_id} {branches}` per Droid condition, or `NONE`:

  ```bash
  python3 - /tmp/droid-review/{repo} '{default_branch}' <<'PY'
  import json, os, sys
  work, branch = sys.argv[1:3]
  d = json.load(open(os.path.join(work, "conditions.json")))
  actions = []
  for c in d["values"] if isinstance(d, dict) else d:
      keys = c.get("buildParentKeys", [])
      if "droid-review" not in keys:
          continue
      m = c.get("refMatcher") or {}
      if (m.get("type") or {}).get("id") != "BRANCH" or m.get("id") != "refs/heads/" + branch:
          actions.append(f"OTHER {c['id']} {m.get('displayId') or m.get('id')}")
          continue
      rest = [k for k in keys if k != "droid-review"]
      if not rest:
          actions.append(f"DELETE {c['id']}")
          continue
      body = {k: v for k, v in c.items() if k not in ("id", "buildParentKeys")}
      body["buildParentKeys"] = rest
      json.dump(body, open(os.path.join(work, f"condition-{c['id']}.json"), "w"))
      actions.append(f"UPDATE {c['id']}")
  print("\n".join(actions) or "NONE")
  PY
  ```

  A project-wide required build set in Project settings does not appear here; ask the user whether they added one.

- Cloud: run step 1 of "Merge check (Cloud, enforcement only)". The restriction counts successful builds, so a minimum that counted the review can no longer be met.

If either finds something and the check printed `True`, use AskUser, header `Enforcement`: "{repo} still requires a Droid review build to merge, but the review will no longer report one. What do you want to do?" Context: what the lookup found. Options: **Remove the requirement**; **Keep enforcement on**.

If either finds something and the check printed `False`, use AskUser, header `Enforcement`: "{repo} has a merge requirement that may count the Droid review build. What do you want to do?" Context: what the lookup found, and that this setup could not confirm that the old configuration posted the status, so the requirement may already be unmet or may count other builds. Options: **Remove the requirement**; **Keep enforcement on**; **Leave it as it is**.

For **Leave it as it is**, change nothing and list the repository in the summary.

For `OTHER` conditions, name their branches in the question: the job stops posting the status there too, so pull requests into those branches cannot merge while the condition stays. This setup does not change them; with **Remove the requirement**, tell the user to review them in Repository settings > Required builds.

- **Remove the requirement:** on Data Center, apply the printed `UPDATE` and `DELETE` lines. For `DELETE`, run `bbcurl -X DELETE "{dc}/rest/required-builds/latest/projects/{project}/repos/{repo}/condition/{condition_id}"`. For `UPDATE`, run `bbcurl -X PUT -H 'Content-Type: application/json' --data @/tmp/droid-review/{repo}/condition-{condition_id}.json "{dc}/rest/required-builds/latest/projects/{project}/repos/{repo}/condition/{condition_id}"`. On Cloud, ask whether other builds should still be required; if yes, lower the minimum by one with the PUT in "Merge check", otherwise delete the restriction with `bbcurl -X DELETE "{cloud_api}/repositories/{ws}/{repo}/branch-restrictions/{restriction_id}"`. For a project-wide required build, tell the user to remove it in Project settings > Required builds.
- **Keep enforcement on:** set `BUILD_STATUS=true` and `REVIEW_DRAFTS=true` in the file before committing it.

### Jenkins setup

Tell the user to have a Jenkins admin:

1. Install the **Bitbucket Branch Source** plugin, and the **Docker Pipeline** plugin (`docker-workflow`), which the template's `agent { docker { ... } }` block needs. Without Docker Pipeline, Jenkins rejects the file with `Invalid agent type "docker" specified`; use the variant without Docker described under the Jenkinsfile template instead.
2. Add the Bitbucket Data Center server under Manage Jenkins > System > Bitbucket endpoints, with "Manage hooks" on, so opening or updating a pull request starts a build.
3. Create a **Bitbucket Team/Project** organization folder for project `{project}` (it scans every repository in the project), or a **Multibranch Pipeline** job for a single repository. Pull requests are built as `PR-<id>` branches.
4. Add the two credentials from Step 7.
5. Make sure agents can run Docker (the template uses the `oven/bun:1.2.11` image), or have `bash`, `git`, `curl` 7.71+ (the job installs `droid` with `--retry-all-errors`), and `bun` 1.2.x on the PATH.
6. Allow the outbound HTTPS in "Network access (all CI systems)", including `deb.debian.org` (the template installs `git` and `curl` into the image), and the `bun` download hosts for agents without Docker that lack `bun`.

Jenkins reads the `Jenkinsfile` from each repository. To keep the review stage in one place instead, the Jenkins admin can use a Jenkins shared library or the Remote Jenkinsfile Provider plugin; this setup does not configure either.

### Bamboo setup

Tell the user to have a Bamboo admin:

1. Link each repository as a Bitbucket Server/Data Center repository and enable **Repository-stored Specs** for it, so Bamboo reads `bamboo-specs/bamboo.yml`.
2. Make sure the Bamboo project in the file exists, and that the plan key is free.
3. Keep plan branches set to "When pull request is created" (the template does this with `branches: create: for-pull-request`).
4. Add the two secret variables from Step 7.
5. Agents need `bash`, `git`, `curl` 7.71+, and `bun` 1.2.x (or `unzip`, so the job can install `bun`), and the outbound HTTPS in "Network access (all CI systems)".

## Step 10 (Bitbucket): Summary

Display a results table:

| Category   | Count | Details                                                     |
| ---------- | ----- | ----------------------------------------------------------- |
| Configured | X     | repositories with files committed or pull requests opened   |
| PRs opened | Y     | links to the first 5 pull requests                          |
| Skipped    | Z     | already configured (user chose to skip), archived, or empty |
| Failed     | W     | repository names and error reasons                          |

If any repositories failed, use AskUser, header `Retry`: "{W} repositories failed. Retry with a different strategy?" Context: which repositories failed, and why. Options: **Retry failed repositories with direct commit**; **Retry failed repositories with PRs**; **Skip, I'll handle them manually**.

Remind the user of anything still missing: the secrets from Step 7 (if they were not confirmed), the Jenkins or Bamboo setup steps, Pipelines or enforcement still pending (a repository admin must finish them, or rerun this setup after the setup pull request merges), and **Prevent a merge with unresolved merge checks** on Cloud Premium. Without both secrets, the job fails with `Missing FACTORY_API_KEY` or `Missing Bitbucket credentials.`

Tell the user how to confirm it works: open or update a pull request. The CI build shows a "Droid code review" step, and the pull request gets a comment that starts `Droid is reviewing this pull request...`, followed by inline comments and a final status.

Finally, tell the user they can delete the setup token file with `rm ~/.config/droid-review/bitbucket.header`, and revoke the setup token if they created it only for this setup.

## Pipeline and CI Templates (Bitbucket)

Every template clones droid-action at `DROID_ACTION_REF` (a branch or tag, not a SHA, because the clone uses `--branch`) and runs `bitbucket/droid-review.sh`. The default is `main`; pin a release tag to make runs reproducible. To clone from a private mirror when `github.com` is blocked, set `DROID_ACTION_REPO` and use it in place of the GitHub URL.

Set every input from Step 6 and Step 8 explicitly, including default values. Repository, workspace, plan, or agent variables with the same names reach the job too, and would otherwise win over a choice the file leaves out:

| Input                       | Value                                                   |
| --------------------------- | ------------------------------------------------------- |
| `AUTOMATIC_REVIEW`          | `true` (Step 6 always turns on automatic review)        |
| `AUTOMATIC_SECURITY_REVIEW` | `true` if security review is enabled, otherwise `false` |
| `REVIEW_DEPTH`              | `deep` or `shallow`                                     |
| `BUILD_STATUS`              | `true` if enforcement is enabled, otherwise `false`     |
| `REVIEW_DRAFTS`             | `true` if enforcement is enabled, otherwise `false`     |

In Bitbucket Pipelines and Bamboo scripts, add each as `export NAME=value` immediately before the `bash` line. In the `Jenkinsfile`, set the values in the `environment { }` block. Never add `FACTORY_API_KEY` or `DROID_BITBUCKET_TOKEN` to these files; they come from Step 7.

### Network access (all CI systems)

The review job needs outbound HTTPS to:

- `github.com`, to clone droid-action (or the mirror's host, with `DROID_ACTION_REPO`).
- `registry.npmjs.org`, for `bun install` of droid-action's dependencies.
- `app.factory.ai`, `downloads.factory.ai`, and `api.factory.ai`, for the Droid CLI installer, the CLI binary, and the Factory API.
- The Bitbucket API host: `api.bitbucket.org` on Cloud, or the server URL `{dc}` on Data Center.
- When `bun` is not preinstalled (Jenkins without Docker, Bamboo, or another CI): `bun.sh`, `github.com`, and `release-assets.githubusercontent.com`, for the `bun` download.
- With the `oven/bun` image (the Pipelines templates and the Docker `Jenkinsfile`): `deb.debian.org`, where the job installs `git` and `curl`.
- When `ORG_GUIDELINES_SOURCE` is a URL or git repository: that host.

### bitbucket-pipelines.yml (Cloud, single repository, Options A and B)

<!-- prettier-ignore -->
```yaml
# Droid code review for Bitbucket Cloud pull requests.
#
# Copy this file to the root of your repository as `bitbucket-pipelines.yml`
# (or merge the step into your existing `pull-requests:` section), then add
# these secured repository or workspace variables:
#
#   FACTORY_API_KEY        Factory API key
#   DROID_BITBUCKET_TOKEN  Repository/project/workspace access token with
#                          `pullrequest:write` and `repository` scopes
#
# Optional variables: AUTOMATIC_SECURITY_REVIEW, REVIEW_DEPTH, REVIEW_DRAFTS,
# INCLUDE_SUGGESTIONS, BUILD_STATUS, DROID_ACTION_REF. See
# https://github.com/Factory-AI/droid-action/blob/main/docs/bitbucket-setup.md
pipelines:
  pull-requests:
    "**":
      - step:
          name: Droid code review
          image: oven/bun:1.2.11
          max-time: 60
          script:
            - apt-get update -qq && apt-get install -y -qq --no-install-recommends git ca-certificates curl
            - git clone --depth 1 --branch "${DROID_ACTION_REF:-main}" https://github.com/Factory-AI/droid-action.git /tmp/droid-action
            - bash /tmp/droid-action/bitbucket/droid-review.sh
          artifacts:
            - .droid-debug/**
```

### Shared pipeline: central repository (Cloud, Option C)

Commit this as `bitbucket-pipelines.yml` in the central repository:

<!-- prettier-ignore -->
```yaml
# Central Droid code review pipeline for a whole Bitbucket Cloud workspace.
#
# Requires the Bitbucket Cloud Premium plan: sharing Pipelines
# configurations (`export` / `import`) is a Premium-only feature. On other
# plans, commit bitbucket-pipelines.yml to each repository instead.
#
# Put this file in a dedicated repository in the workspace (for example
# `droid-pipelines`) as its `bitbucket-pipelines.yml`. Each consuming
# repository then needs only:
#
#   pipelines:
#     pull-requests:
#       "**":
#         import: droid-pipelines:main:droid-review
#
# Imported pipelines run with the consuming repository's variables plus the
# workspace variables, so define FACTORY_API_KEY and DROID_BITBUCKET_TOKEN
# (a workspace access token) once as secured workspace variables.
export: true

definitions:
  pipelines:
    droid-review:
      - step:
          name: Droid code review
          image: oven/bun:1.2.11
          max-time: 60
          script:
            - apt-get update -qq && apt-get install -y -qq --no-install-recommends git ca-certificates curl
            - git clone --depth 1 --branch "${DROID_ACTION_REF:-main}" https://github.com/Factory-AI/droid-action.git /tmp/droid-action
            - bash /tmp/droid-action/bitbucket/droid-review.sh
          artifacts:
            - .droid-debug/**
```

### Shared pipeline: each repository (Cloud, Option C)

The import format is `{central_repo}:{central_branch}:droid-review`. The central repository must be in the same workspace:

```yaml
pipelines:
  pull-requests:
    '**':
      import: droid-pipelines:main:droid-review
```

### Jenkinsfile (Data Center)

<!-- prettier-ignore -->
```groovy
// Droid code review for Bitbucket Data Center pull requests on Jenkins.
//
// Requires the Bitbucket Branch Source plugin with a Multibranch Pipeline
// (or a "Bitbucket Team/Project" organization folder) pointing at your
// Bitbucket Data Center server and "Discover pull requests" enabled. The
// plugin builds each PR as `PR-<id>` and sets CHANGE_URL, which the review
// parses for the server URL, project key, repository slug and PR id.
//
// Credentials (Jenkins "Secret text"):
//   factory-api-key        Factory API key
//   bitbucket-droid-token  Bitbucket HTTP access token (Repository read)
//
// The oven/bun image has no git or curl, so the container runs as root to
// apt-get them; the container is thrown away after the stage. Running as
// root leaves root-owned files in the bind-mounted workspace, so the script
// hands them back to the workspace owner on exit. With your own image that
// already has bash, git, curl and bun, drop `args '-u root'`, the apt-get
// line, and the chown trap.
pipeline {
  agent {
    docker {
      image 'oven/bun:1.2.11'
      args '-u root'
    }
  }
  options {
    timeout(time: 60, unit: 'MINUTES')
  }
  environment {
    DROID_ACTION_REF = 'main'
    REVIEW_DEPTH = 'deep'
    AUTOMATIC_SECURITY_REVIEW = 'false'
    // Set to 'true' and require the `droid-review` build in Bitbucket to
    // enforce the review through a Required builds merge check.
    BUILD_STATUS = 'false'
  }
  stages {
    stage('Droid code review') {
      when { changeRequest() }
      steps {
        withCredentials([
          string(credentialsId: 'factory-api-key', variable: 'FACTORY_API_KEY'),
          string(credentialsId: 'bitbucket-droid-token', variable: 'DROID_BITBUCKET_TOKEN'),
        ]) {
          // WORKSPACE@tmp is Jenkins' per-workspace scratch directory: outside
          // the checkout under review, and never shared by concurrent builds.
          sh '''
            OWNER="$(stat -c %u:%g "$WORKSPACE")"
            trap 'chown -R "$OWNER" "$WORKSPACE" "$WORKSPACE@tmp" 2>/dev/null || true' EXIT
            apt-get update -qq && apt-get install -y -qq --no-install-recommends git ca-certificates curl
            DROID_ACTION_DIR="$WORKSPACE@tmp/droid-action"
            rm -rf "$DROID_ACTION_DIR"
            git clone --depth 1 --branch "$DROID_ACTION_REF" https://github.com/Factory-AI/droid-action.git "$DROID_ACTION_DIR"
            bash "$DROID_ACTION_DIR/bitbucket/droid-review.sh"
          '''
        }
      }
    }
  }
  post {
    always {
      archiveArtifacts artifacts: '.droid-debug/**', allowEmptyArchive: true
    }
  }
}
```

Set `REVIEW_DEPTH`, `AUTOMATIC_SECURITY_REVIEW`, and `BUILD_STATUS` from Step 6 and Step 8, and add `REVIEW_DRAFTS` to the `environment { }` block (`'true'` with enforcement, otherwise `'false'`), as in the inputs table above. The Bitbucket Branch Source plugin sets `CHANGE_URL`, from which the job finds the pull request. The job uses Jenkins' `CHANGE_ID` only when `CHANGE_URL` is a Bitbucket pull request URL, and ignores it with a warning for GitHub or GitLab change requests. If the job is not built by that plugin (for example, Atlassian's Bitbucket Server Integration plugin or a generic webhook), also set `BITBUCKET_SERVER_URL`, `BITBUCKET_PROJECT_KEY`, `BITBUCKET_REPO_SLUG`, and `BITBUCKET_PR_ID` (or `DROID_PR_URL`) in `environment`.

The template clones droid-action into `$WORKSPACE@tmp`, Jenkins' scratch directory for the build, so concurrent builds on a shared agent do not collide. Keep that path; do not use a fixed `/tmp` path. The container runs as root only to install `git` and `curl`, and the `chown` trap hands the files it leaves in the workspace back to the workspace owner. For agents without Docker, or an image that already has `bash`, `git`, `curl`, and `bun` 1.2.x: replace the `agent { docker ... }` block with your agent label, and remove the `apt-get` line and the `OWNER` and `trap` lines.

### bamboo-specs/bamboo.yml (Data Center)

<!-- prettier-ignore -->
```yaml
# Droid code review for Bitbucket Data Center pull requests on Bamboo.
#
# Save as `bamboo-specs/bamboo.yml` in a repository linked to Bamboo with
# Repository-stored Specs enabled. The linked repository must be the
# Bitbucket Data Center repository to review; plan branches are created for
# pull requests, and Bamboo exposes the PR id as `bamboo_repository_pr_key`.
#
# Define FACTORY_API_KEY_SECRET and DROID_BITBUCKET_TOKEN_SECRET as secret
# plan or global variables; Bamboo masks variables whose names contain
# "secret". The agent needs bash, git, curl, and bun 1.2.x (or unzip so the
# script can install bun).
---
version: 2
plan:
  project-key: DROID
  key: REVIEW
  name: Droid code review
variables:
  BITBUCKET_SERVER_URL: https://bitbucket.example.com
  BITBUCKET_PROJECT_KEY: PROJ
  BITBUCKET_REPO_SLUG: my-repo
  DROID_ACTION_REF: main
branches:
  create: for-pull-request
  delete:
    after-deleted-days: 1
stages:
  - Review:
      jobs:
        - Droid review
Droid review:
  tasks:
    - script:
        interpreter: SHELL
        scripts:
          - |
            if [ -z "${bamboo_repository_pr_key:-}" ]; then echo "Not a pull request build; skipping Droid review."; exit 0; fi
            export BITBUCKET_VARIANT=datacenter
            export BITBUCKET_SERVER_URL="$bamboo_BITBUCKET_SERVER_URL"
            export BITBUCKET_PROJECT_KEY="$bamboo_BITBUCKET_PROJECT_KEY"
            export BITBUCKET_REPO_SLUG="$bamboo_BITBUCKET_REPO_SLUG"
            export FACTORY_API_KEY="$bamboo_FACTORY_API_KEY_SECRET"
            export DROID_BITBUCKET_TOKEN="$bamboo_DROID_BITBUCKET_TOKEN_SECRET"
            DROID_TMP="$(mktemp -d)"
            trap 'rm -rf "$DROID_TMP"' EXIT
            git clone --depth 1 --branch "$bamboo_DROID_ACTION_REF" https://github.com/Factory-AI/droid-action.git "$DROID_TMP/droid-action"
            bash "$DROID_TMP/droid-action/bitbucket/droid-review.sh"
  artifacts:
    - name: droid-debug
      pattern: ".droid-debug/**"
      shared: false
      # Bamboo YAML artifacts are required by default; non-PR builds exit
      # before .droid-debug exists and would otherwise fail.
      required: false
```

Substitute per repository: `BITBUCKET_SERVER_URL` = `{dc}`, `BITBUCKET_PROJECT_KEY` = `{project}`, `BITBUCKET_REPO_SLUG` = `{repo}`. Ask the user for the Bamboo `project-key` once. Plan keys and names must be unique within the Bamboo project: derive a key per repository from the slug (upper case, letters and digits only, starting with a letter), set `name` to `Droid code review ({repo})`, for a single repository too, and show the mapping in the confirmation. Bamboo rejects a second plan with the same name in a project. If the Bamboo admin reports a key is taken, ask the user for an unused one. When updating an installed review plan, keep the `project-key` and `key` it already has, whatever the rules above would derive: Bamboo treats a changed key as a new plan, which loses the old plan's history and its plan-level secret variables.

### Other CI (Data Center)

Any CI that builds pull requests can run the review. Give the user these requirements, and do not commit anything:

- The agent needs `bash`, `git`, `curl` 7.71+, and `bun` 1.2.x (or `unzip`, so the job can install `bun`), and the outbound HTTPS in "Network access (all CI systems)".
- Secrets: `FACTORY_API_KEY` and `DROID_BITBUCKET_TOKEN` as masked environment variables.
- Pull request context: `BITBUCKET_SERVER_URL` (`{dc}`), `BITBUCKET_PROJECT_KEY`, `BITBUCKET_REPO_SLUG`, and `BITBUCKET_PR_ID`, or `DROID_PR_URL` set to the pull request URL. `DROID_BUILD_URL` adds a link to the CI run in the tracking comment.
- Inputs: the same `AUTOMATIC_REVIEW`, `AUTOMATIC_SECURITY_REVIEW`, `REVIEW_DEPTH`, `BUILD_STATUS`, and `REVIEW_DRAFTS` variables as above.
- Run on pull request builds, cloning into a directory of the build's own so concurrent builds on a shared agent do not collide:

  ```bash
  DROID_TMP="$(mktemp -d)"
  trap 'rm -rf "$DROID_TMP"' EXIT
  git clone --depth 1 --branch "${DROID_ACTION_REF:-main}" https://github.com/Factory-AI/droid-action.git "$DROID_TMP/droid-action"
  bash "$DROID_TMP/droid-action/bitbucket/droid-review.sh"
  ```

## Error Handling (Bitbucket)

Setup errors:

| Error                                       | Cause                                          | Fix                                                          |
| ------------------------------------------- | ---------------------------------------------- | ------------------------------------------------------------ |
| `curl: option --fail-with-body: is unknown` | curl older than 7.76                           | Tell user to upgrade curl                                    |
| `401` on any call                           | Wrong email, or expired or revoked setup token | Repeat Step 1                                                |
| `403` naming required scopes (Cloud)        | The setup token lacks a scope                  | Create a new token with the scopes in Step 1                 |
| `403` on variables, settings, restrictions  | Not a workspace, project, or repository admin  | Ask an admin to run that step, or use repository-level setup |
| `409` on a Cloud variable                   | The variable already exists                    | Leave it, or have the user update it in Bitbucket            |
| `409` or `400` on a Data Center file commit | `sourceCommitId` missing or stale              | Read the latest commit again and retry                       |
| `400` on a Cloud commit with `parents`      | The branch moved after `parents` was read      | Read the branch head again and retry                         |
| Branch already exists                       | A previous run did not finish                  | Reuse its open pull request, or delete the branch and rerun  |
| Commit rejected by branch permissions       | The default branch is protected                | Use Open PRs instead of direct commit                        |
| `404` on required-builds API                | Data Center older than 7.14                    | Use the "Minimum successful builds" merge check in the UI    |

Errors from the review job:

| Error                                                                   | Cause                                                                                     | Fix                                                                                                       |
| ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `Missing Bitbucket credentials.`                                        | `DROID_BITBUCKET_TOKEN` not set, or withheld (Cloud pull requests from forks)             | Add the secret (Step 7). For fork pull requests, this is expected                                         |
| `DROID_BITBUCKET_TOKEN was passed through as the literal string "$..."` | The CI passed an unexpanded `$VAR` reference                                              | Fix the variable mapping in the CI file or CI settings                                                    |
| `Missing FACTORY_API_KEY`                                               | The Factory key is not set or not visible to the job                                      | Add the secret (Step 7)                                                                                   |
| `Could not determine the Bitbucket variant`                             | No Pipelines variables and no Data Center pull request context                            | Set `BITBUCKET_VARIANT` and the variables in "Other CI (Data Center)"                                     |
| `Missing Bitbucket Data Center context: ...`                            | Server URL, project key, or repository slug unknown                                       | Set them in the CI file (Bamboo variables, or Jenkins `environment`)                                      |
| `Bitbucket API 401`                                                     | Expired token, or wrong scheme: an API token sent as Bearer, or an access token as Basic  | Use an access token in `DROID_BITBUCKET_TOKEN`, or the email and API token in the USERNAME/API_TOKEN pair |
| `Bitbucket API 403`                                                     | Token lacks `pullrequest:write` (Cloud) or repository read (Data Center), or IP allowlist | Re-issue the token with the Step 7 permissions                                                            |
| `Bitbucket API 404`                                                     | Wrong workspace, project, repository, or pull request, or the token cannot see it         | Check the names; a repository access token only works for its own repository                              |
| `bitbucket-post-review: all N approved comments failed to post`         | Posting failed systemically (scope revoked, API unreachable)                              | Check the token and network egress from the CI agent                                                      |
| `Not a pull request build; skipping Droid review.`                      | The step is not under `pull-requests:`, or the Jenkins build is not a pull request build  | Move the step under `pull-requests:` or build pull requests in Jenkins                                    |
