---
name: install-code-review
description: >
  Install and configure Factory Droid for automated code review on GitHub, GitLab,
  Bitbucket (Cloud and Data Center), or Azure DevOps (Services and Server).
  Supports single-repo setup or org/group/workspace/project-wide rollout across hundreds of repos.
  Use when a user wants to set up Droid review on their repositories.
user-invocable: true
---

# Install Code Review

You are setting up Factory Droid for automated code review.

## Rules (follow these exactly, no exceptions)

1. **NEVER skip a step.** Execute steps in order. If a step fails, stop and tell the user how to fix it.
2. **NEVER assume.** Every decision point requires user input via AskUser. Do not pick defaults, do not skip questions.
3. **NEVER commit or print secrets.** Pipeline files reference secrets by name only: `${{ secrets.FACTORY_API_KEY }}` (GitHub), `$FACTORY_API_KEY` (GitLab and Bitbucket Pipelines), or `$(FACTORY_API_KEY)` (Azure Pipelines). Never put actual keys or tokens in files, command lines, or messages, and never print a file or variable that holds one.
4. **NEVER escape `${{ ... }}`** in workflow YAML. Write expressions literally (`${{ secrets.FACTORY_API_KEY }}`); never `\${{ ... }}`. To avoid shell expansion, use the base64 heredoc in Step 8 — do not add backslashes.
5. **Run all prerequisite checks in parallel** where possible (Step 1).
6. **Use the exact commands** listed below. Do not improvise alternative commands.
7. **Use AskUser** for every question. Do not ask questions in plain text. Each ask below gives the header, the question, what the context must tell the user, and the options; write each option's description from the meaning given, or from its label when that says enough. When the options are names from a command's output, show the complete list in a message before the call, offer at most four as options, and keep the context short (within the 500-character limit) noting that the user can type any other listed name. A question cannot offer a single option, so when the output holds one name, ask whether to use it, with the options **Yes, use it** and **No, a different one**; the user types any other name as their own answer, and if they pick No without one, ask again and say in the question that they need to type the name. Some surfaces that answer AskUser show the question and its options but not the context, so anything the user must read to choose (what will change, a warning, a trade-off, a missing permission) is written as text before the call; the context may repeat it but never holds it alone. Do not start a step that depends on an answer until the answer arrives.
8. **Confirm before executing** any action that creates, modifies, or deletes resources.
9. **Track progress** for multi-repo operations. Show which repo is being processed.

## Step 0: Detect Platform

First, locate the repository.

{{LOCATE_REPOSITORY}}

If none is found, continue without a local repository. Org-wide and group-wide setup works entirely through the platform APIs, so a local clone is not required. Skip the remote checks below and ask for the platform as described for a missing remote. If the user later picks a single repository, ask for it (for example `owner/repo`) instead of reading a remote.

When a repository was located, run every git command in this skill, including the ones below, from its root.

Check the git remote to detect the platform:

```bash
git remote get-url origin 2>/dev/null
```

Match on the remote's host, never on text elsewhere in the URL (a repository named `github.com-tools` on Azure DevOps is not GitHub). This prints the host in lower case, for HTTPS, `ssh://`, and `git@host:path` remotes, or `NONE`:

```bash
git remote get-url origin 2>/dev/null | python3 -c "import sys,re; u=sys.stdin.read().strip(); m=re.match(r'^[a-z][a-z0-9+.-]*://(?:[^@/]*@)?([^/:]+)', u) or re.match(r'^(?:[^@/]+@)?([^:/]+):', u); print(m.group(1).lower() if m else 'NONE')"
```

- If the host is `github.com` → **GitHub**. Proceed to Step 1 (GitHub).
- If the host is `gitlab.com` or a known GitLab instance → **GitLab**. Proceed to Step 1 (GitLab).
- If the host is `bitbucket.org` → **Bitbucket Cloud**.
- If the host is `dev.azure.com`, `ssh.dev.azure.com`, `vs-ssh.visualstudio.com`, or ends in `.visualstudio.com` → **Azure DevOps Services**.
- Any other host is self-hosted. These URL shapes are hints, not proof, so confirm them with the second AskUser question below:
  - A path that starts with `/scm/` (`https://{host}/scm/{project}/{repo}.git`), or SSH on port 7999 (`ssh://git@{host}:7999/{project}/{repo}.git`), suggests **Bitbucket Data Center**.
  - A path that contains `/_git/` (`https://{host}/{collection}/{project}/_git/{repo}`) suggests **Azure DevOps Server**.
- If there is no remote, or the host is self-hosted, use AskUser. Put the detected hint first in the option list, and ask the second question only when the answer to the first is Bitbucket or Azure DevOps and the hosting variant is not already known from a `bitbucket.org` or Azure DevOps Services host. Each context says what the remote showed, or that there is none:
  1. Header `Platform`: "Which platform are you using?" Options: **GitHub**; **GitLab**; **Bitbucket**; **Azure DevOps**.
  2. Header `Hosting`: "Is it the cloud service or a self-hosted server?" Options: **Cloud** (bitbucket.org or dev.azure.com); **Self-hosted** (Bitbucket Data Center or Azure DevOps Server).

Once the platform is determined, follow ONLY the steps for that platform. Do not mix steps from different platforms.

- **GitHub** → "GitHub Flow" below.
- **GitLab** → "GitLab Flow" below.
- **Bitbucket Cloud or Bitbucket Data Center** → read `bitbucket.md` in this skill's folder in full, then follow it. It covers both variants.
- **Azure DevOps Services or Azure DevOps Server** → read `azure-devops.md` in this skill's folder in full, then follow it. It covers both variants.

The Rules above apply to every platform.

---

## GitHub Flow

### Step 1 (GitHub): Verify Prerequisites

Run ALL FOUR of these commands in parallel. If any fail, stop and show the fix.

| Check         | Command                                                                           | On failure                                                    |
| ------------- | --------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| gh installed  | `gh --version`                                                                    | Tell user to install: `brew install gh` (macOS)               |
| Authenticated | `gh auth status`                                                                  | Tell user to run: `gh auth login`                             |
| Scopes        | `gh auth status 2>&1` — look for `repo`, `read:org`, `workflow` in "Token scopes" | Tell user to run: `gh auth refresh -s repo,read:org,workflow` |
| API access    | `gh api user --jq .login`                                                         | Tell user to run: `gh auth refresh`                           |

Only proceed when ALL four pass.

### Step 2 (GitHub): Determine Scope

Use AskUser, header `Scope`: "What scope do you want to set up Droid for?" Context: the repository found in Step 0, or that there is none. Options: **Single repository**; **Multiple repositories (org-wide)**.

- If **Single repository**: from the repository located in Step 0, run `git remote get-url origin 2>/dev/null` to detect `owner/repo`. If found, confirm with user. If not found, use AskUser to ask for `owner/repo`. Then go to Step 4.
- If **Multiple repositories**: go to Step 3.

### Step 3 (GitHub): Org-Wide Setup

#### 3a. Identify the org

List the user's orgs: `gh api user/orgs --jq '.[].login'`

Use AskUser to ask which org. Include the orgs from the command output as options.

Verify it exists: `gh api /orgs/{org} --jq '.login'`

Then check that the user can manage the org's secrets and rulesets. Run both in parallel, and only continue when both pass:

| Check             | Command                                                             | On failure                                                                    |
| ----------------- | ------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| Org owner         | `gh api /user/memberships/orgs/{org} --jq .role` must print `admin` | Tell the user an org owner must run the org-wide setup, and stop              |
| `admin:org` scope | `gh auth status 2>&1`: look for `admin:org` in "Token scopes"       | Tell user to run: `gh auth refresh -h github.com -s admin:org`, then re-check |

#### 3b. Check GitHub App installation

Run: `gh api /orgs/{org}/installations --jq '.installations[] | select(.app_slug == "factory-droid") | .id'`

- If output is empty (no ID returned): tell the user exactly this:
  > "The Factory Droid GitHub App is not installed for this org. Please install it at: https://app.factory.ai/settings/integrations/github/start — grant access to 'All repositories' or select the specific repos you want. Let me know when done."
  > Then wait. When user confirms, re-run the command. If still empty, repeat the message.
- If an ID is returned: proceed.

#### 3c. Check FACTORY_API_KEY org secret

Run: `gh secret list --org {org} 2>/dev/null | grep FACTORY_API_KEY`

- If no match: tell the user exactly this:
  > "FACTORY_API_KEY is not set as an org secret. To set it up:"
  > "1. Generate a key at https://app.factory.ai/settings/api-keys"
  > "2. Run: `gh secret set FACTORY_API_KEY --org {org} --visibility all`"
  > Then wait for user to confirm. Re-check. If it fails with a permissions error about `admin:org` scope, tell them to run `gh auth refresh -h github.com -s admin:org` first.
- If match found: proceed.

#### 3d. Select target repos

Run: `gh repo list {org} --limit 1000 --json name,isArchived,isFork --jq '.[] | "\(.name) | archived:\(.isArchived) | fork:\(.isFork)"'`

Use AskUser, header `Repos`: "Which repos should Droid be enabled on?" Context: how many repos the org has. Options: **All repos**; **Filter by pattern**; **Let me select manually**.

Do not ask about archived repos. They are read-only, so Direct commit and Open PRs skip them and list them as skipped in the summary. Required workflows keeps them in the selection: no one can open a PR on an archived repo, and if one is unarchived later, it is reviewed automatically.

If "All repos" or "Filter by pattern" matched any forks, use AskUser, header `Forks`: "Include the Y forked repos in Droid review?" Context: forks are usually copies of other projects. Options: **Yes, include forks**; **No, exclude forks**.

Then check which repos already have Droid workflows. For each selected repo run:
`gh api /repos/{org}/{repo}/contents/.github/workflows/ --jq '.[].name' 2>/dev/null`

Count repos that already have `droid.yml` or `droid-review.yml`. If any exist, use AskUser, header `Existing`: "X repos already have Droid workflow files. What do you want to do?" Context: which repos. Options: **Skip repos that already have workflows**; **Overwrite existing workflow files**.

### Step 4 (GitHub): Check Permissions (single-repo only)

Run: `gh api /repos/{owner}/{repo} --jq '.permissions.admin'`

If result is `false`, use AskUser, header `Permissions`: "Continue without admin permissions?" Context: "You don't have admin permissions on this repository. You can still proceed, but you may need a repository admin to approve the GitHub App installation, add the FACTORY_API_KEY secret, and merge the workflow PR." Options: **Yes, continue anyway**; **No, cancel**.

### Step 5 (GitHub): GitHub App Installation (single-repo only)

Run: `gh api /repos/{owner}/{repo}/installation --jq '.id' 2>/dev/null`

If empty or error: tell the user:

> "The Factory Droid GitHub App is not installed for this repository. Please visit https://app.factory.ai/settings/integrations/github/start to install it. Let me know when done."

Open the browser: `open https://app.factory.ai/settings/integrations/github/start 2>/dev/null`

Wait for user to confirm. Re-run the check. Repeat if still not installed.

### Step 6 (GitHub): Workflow Selection

Use AskUser with exactly these questions, in one call. Each context says what the setting does:

1. Header `Tag replies`: "Enable @droid tag responses?" Context: Droid then responds to @droid mentions in issues and PR comments. Options: **Yes**; **No**.
2. Header `Auto-review`: "Enable automatic code review on new PRs?" Options: **Yes**; **No**.
3. Header `Security`: "Enable automatic security review on new PRs?" Options: **Yes (recommended)**; **No**.
4. Header `Review-depth`: "Review depth for automatic reviews?" Options: **deep** (thorough); **shallow** (fast, cost-effective).

At least one of tag responses or auto review must be enabled. If user disabled both, tell them: "At least one workflow must be enabled. Please enable tag responses or automatic review."

### Step 7 (GitHub): Choose Distribution Strategy (multi-repo only)

First, check the org plan: `gh api /orgs/{org} --jq '.plan.name'`

Then use AskUser, header `Strategy`: "How should Droid be added to these repos?" If plan is `free`, offer only Options A and B, without a recommendation. If plan is `team` or `enterprise`, offer all three, and the context gives these trade-offs:

- **Required workflows (recommended):** set up once in a central repo, and one file change updates every repo. If the user chose "All repos", new repos are covered automatically. Every PR into a default branch must pass the Droid review before it can merge. `@droid` mentions still need `droid.yml` in each repo.
- **Open PRs or Direct commit:** adds workflow files to each repo. Reviews do not block merges. New repos and later workflow changes need another run.

Options: **Required workflows (recommended)** (set up once for all repos; PRs must pass the review to merge); **Open PRs** (opens a PR in each repo to add the workflow files); **Direct commit** (commits the workflow files to each repo's default branch).

If plan is `free` and user asks about required workflows, tell them:

> "Required workflows need GitHub Team or Enterprise Cloud. Your org is on the free plan."

### Step 8 (GitHub): Execute

Before executing, tell the user exactly what will be created or modified, in how many repos, with which strategy. Then use AskUser, header `Confirm`: "Ready to proceed with these changes?" Options: **Yes, go ahead**; **No, cancel**.

**CRITICAL: encode workflow content with this pattern only.** `echo|base64`, `printf|base64`, and embedding YAML in double-quoted shell strings can corrupt `${{ ... }}`. Use a single-quoted Python heredoc with a raw string:

```bash
B64=$(python3 << 'PYEOF'
import base64
content = r"""<workflow YAML; keep ${{ ... }} literal, no backslashes>"""
print(base64.b64encode(content.encode()).decode())
PYEOF
)
```

Verify before committing (portable): `echo "$B64" | (base64 -d 2>/dev/null || base64 -D) | grep -F 'secrets.FACTORY_API_KEY'` and ensure the decoded output contains **no** `\${{` / `\$\{\{`. Pass to `gh api` as `-f content="$B64"`.

#### Option A: Direct commit

For each selected repo:

1. Check if workflow files already exist (respect skip/overwrite choice from Step 3d).
2. Get default branch: `gh api /repos/{org}/{repo} --jq '.default_branch'`
3. Encode each workflow file with the Step 8 heredoc, then:
   `gh api /repos/{org}/{repo}/contents/.github/workflows/{filename} -X PUT -f message="feat: Add {filename} workflow" -f content="$B64"`
   If overwriting, fetch the SHA first (`--jq '.sha'`) and add `-f sha={existing_sha}`.
4. Print: `✓ {repo}: committed {filenames}`
5. On error, print: `✗ {repo}: {error message}` and continue to next repo.

#### Option B: Open PRs

For each selected repo:

1. Check if a branch `add-factory-workflows-*` already exists (idempotency): `gh api /repos/{org}/{repo}/git/refs --jq '.[].ref' 2>/dev/null | grep add-factory-workflows`
   If found, skip and print: `⊘ {repo}: PR branch already exists, skipping`
2. Get default branch: `gh api /repos/{org}/{repo} --jq '.default_branch'`
3. Get latest SHA: `gh api /repos/{org}/{repo}/git/refs/heads/{default_branch} --jq '.object.sha'`
4. Create branch: `gh api /repos/{org}/{repo}/git/refs -f ref=refs/heads/add-factory-workflows-{timestamp} -f sha={sha}`
5. Encode each workflow file with the Step 8 heredoc, then:
   `gh api /repos/{org}/{repo}/contents/.github/workflows/{filename} -X PUT -f message="feat: Add {filename} workflow" -f content="$B64" -f branch=add-factory-workflows-{timestamp}`
6. Create PR: `gh pr create --repo {org}/{repo} --head add-factory-workflows-{timestamp} --base {default_branch} --title "Enable Factory Droid automated code review" --body "{pr_body}"`
   PR body must include: what workflows were added, link to https://app.factory.ai/settings/api-keys, link to https://docs.factory.ai
7. Print: `✓ {repo}: PR opened — {pr_url}`
8. On error, print: `✗ {repo}: {error message}` and continue to next repo.

#### Option C: Required workflows

Include these consequences in the confirmation from "Step 8 (GitHub): Execute": every PR into a default branch must wait for the Droid review to pass, and a failed review blocks the merge. On public repos, PRs from forks get no secrets, so the review cannot run and those PRs cannot merge. A ruleset only runs pull request workflows, so if @droid tag responses are enabled, `droid.yml` still has to be added to each repo with Option A or B. Setup ends by opening and then closing a test PR in one repo to confirm a review posts.

1. Run: `gh api /orgs/{org} --jq '.plan.name'` — if `free`, stop and tell user this requires Team/Enterprise.
2. Use AskUser, header `Repo-name`: "Name for the central workflows repo?" Options: **droid-workflows (Recommended)**; **Another name** (type it).
3. Check if repo exists: `gh api /repos/{org}/{repo_name} --jq '.name' 2>/dev/null`
4. Pick the central repo's visibility. A workflow repo can only serve repos at its own visibility or narrower: private serves private repos, internal serves internal and private repos, and public serves every repo. The workflow file holds no secrets.
   - Find public and internal repos in the selection: `gh repo list {org} --limit 1000 --visibility public --json name --jq '.[].name'`, then the same with `--visibility internal`.
   - If any selected repo is public, make the central repo public. Otherwise, if any is internal, make it internal. Otherwise make it private.
   - If not found, create it: `gh api /orgs/{org}/repos -f name={repo_name} -f visibility={visibility} -f description="Required Droid workflows" -f auto_init=true`
   - If it already exists with a narrower visibility than needed, ask the user for another name.
5. If the central repo is not public, let the org's repos use its workflows: `gh api -X PUT /repos/{org}/{repo_name}/actions/permissions/access -f access_level=organization`
6. Make sure the Factory Droid GitHub App can read the central repo. Factory reads it to confirm the workflow a ruleset runs is the one the org approved, and every review fails without that access.
   Run: `gh api /orgs/{org}/installations --jq '.installations[] | select(.app_slug == "factory-droid") | "\(.id) \(.repository_selection)"'`
   If the selection is `selected`, tell the user: "Add {repo_name} to the Factory Droid app's repositories at https://github.com/organizations/{org}/settings/installations/{installation_id}. Let me know when done." Then wait.
7. Get the central repo's default branch: `gh api /repos/{org}/{repo_name} --jq '.default_branch'`
8. Build `droid-review-required.yml` from the Required Workflow Template below, encode it with the heredoc from "Step 8 (GitHub): Execute", and commit it to the central repo's default branch:
   `gh api /repos/{org}/{repo_name}/contents/.github/workflows/droid-review-required.yml -X PUT -f message="feat: Add droid-review-required.yml workflow" -f content="$B64"`
9. Get repo ID: `gh api /repos/{org}/{repo_name} --jq '.id'`
10. Get the commit SHA that contains the workflow: `gh api /repos/{org}/{repo_name}/git/refs/heads/{default_branch} --jq '.object.sha'`
11. Use AskUser, header `Exclusions`: "Exclude any repos from the required workflow?" If any selected repo is public, the context says that PRs from forks cannot pass this check there, and recommends excluding public repos that take outside contributions. Options: **No exclusions**; **Exclude specific repos**.
    If excluding, ask for repo names/patterns.
12. Create the org ruleset:
    ```text
    gh api /orgs/{org}/rulesets -X POST --input - <<EOF
    {
      "name": "Require Droid Review",
      "target": "branch",
      "enforcement": "active",
      "conditions": {
        "ref_name": {
          "include": ["~DEFAULT_BRANCH"],
          "exclude": []
        },
        "repository_name": {
          "include": [{included_repos}],
          "exclude": [{excluded_repos}]
        }
      },
      "rules": [
        {
          "type": "workflows",
          "parameters": {
            "workflows": [
              {
                "repository_id": {repo_id},
                "path": ".github/workflows/droid-review-required.yml",
                "ref": "refs/heads/{default_branch}",
                "sha": "{commit_sha}"
              }
            ]
          }
        }
      ]
    }
    EOF
    ```
    Set `{included_repos}` to `"~ALL"` only if the user chose "All repos" in 3d; otherwise list the selected repo names, so the ruleset never requires the workflow on a repo outside the selection. Put the repos excluded in 3d and in step 11 in `{excluded_repos}`.
    Keep `enforcement` set to `active`. Factory only accepts the workflow while an active ruleset requires it.
13. If the API returns 403, tell user: "Org rulesets require admin permissions. Ask an org admin to run this, or use Option A or B instead."
14. On success, print: `✓ Ruleset "Require Droid Review" created. Applies to all repos` (or `all repos except {excluded}`, or `{n} selected repos`).
15. Confirm a review actually posts. A green check alone proves nothing, so check for the review itself. Pick one non-archived target repo, then:
    1. Create branch `droid-review-check-{timestamp}` from its default branch, commit a one-line `.droid-review-check.md` to it, and open a PR titled "Check Droid code review (safe to close)".
    2. Poll every 30 seconds, for up to 15 minutes, until the run of `droid-review-required.yml` finishes. Filter by its path, because a repo's own `droid-review.yml` run has the same name: `gh api "/repos/{org}/{repo}/actions/runs?branch=droid-review-check-{timestamp}" --jq '.workflow_runs[] | select(.path | contains("droid-review-required.yml")) | "\(.id) \(.status) \(.conclusion)"'`
    3. It passed if that run succeeded and `factory-droid[bot]` commented on or reviewed the PR: check `gh api /repos/{org}/{repo}/issues/{pr}/comments --jq '.[].user.login'` and `gh api /repos/{org}/{repo}/pulls/{pr}/reviews --jq '.[].user.login'`.
    4. Whatever the result, close the PR and delete the branch: `gh pr close {pr} --repo {org}/{repo} --delete-branch`
    5. If it failed, read `gh run view {run_id} --repo {org}/{repo} --log-failed` and tell the user the cause. `ruleset_workflow_not_verified` means Factory could not read the central repo (see the step above that checks the Factory Droid app can read it). If no run started within 5 minutes, the ruleset does not cover that repo.
    6. Print `✓ Test review posted on {org}/{repo}` or `✗ Test review did not post: {cause}`.
16. Tell user: "Manage exclusions later at: https://github.com/organizations/{org}/settings/rules"

#### Single repo:

1. Get default branch: `gh api /repos/{owner}/{repo} --jq '.default_branch'`
2. Get latest SHA: `gh api /repos/{owner}/{repo}/git/refs/heads/{default_branch} --jq '.object.sha'`
3. Create branch: `gh api /repos/{owner}/{repo}/git/refs -f ref=refs/heads/add-factory-workflows-{timestamp} -f sha={sha}`
   Use `date +%s` for the timestamp.
4. Encode each workflow file with the Step 8 heredoc, then:
   `gh api /repos/{owner}/{repo}/contents/.github/workflows/{filename} -X PUT -f message="feat: Add {filename} workflow" -f content="$B64" -f branch=add-factory-workflows-{timestamp}`
   Verify (portable): `gh api /repos/{owner}/{repo}/contents/.github/workflows/{filename} --jq '.content' | (base64 -d 2>/dev/null || base64 -D) | tee /tmp/_droid_chk | grep -F 'secrets.FACTORY_API_KEY'` then `! grep -F '\${{' /tmp/_droid_chk` — both must succeed.
5. Create PR:
   `gh pr create --repo {owner}/{repo} --head add-factory-workflows-{timestamp} --base {default_branch} --title "feat: Add Factory GitHub workflows" --body "{pr_body}"`
6. Print the PR URL.

### Step 9 (GitHub): Summary

Display a results table:

| Category   | Count | Details                                              |
| ---------- | ----- | ---------------------------------------------------- |
| Configured | X     | repos with workflows committed or PRs opened         |
| PRs opened | Y     | links to first 5 PRs                                 |
| Skipped    | Z     | already configured (user chose to skip), or archived |
| Failed     | W     | repo names + error reasons                           |

If any repos failed, use AskUser, header `Retry`: "{W} repos failed. Retry with a different strategy?" Context: which repos failed, and why. Options: **Retry failed repos with direct commit**; **Retry failed repos with PRs**; **Skip, I'll handle them manually**.

If FACTORY_API_KEY was not verified (single-repo flow skips the org secret check), remind:

> "**Important: Add your FACTORY_API_KEY**"
> "1. Generate a key at https://app.factory.ai/settings/api-keys"
> "2. Go to repo Settings > Secrets and variables > Actions > New repository secret"
> "3. Name: `FACTORY_API_KEY`, Value: your generated key"

### Required Workflow Template

Used by Option C. Commit this to the central repo.

#### droid-review-required.yml

GitHub ignores `types` for ruleset workflows and always runs them on `opened`, `synchronize`, and `reopened`, never on `ready_for_review`. The job therefore reviews every push, drafts included; skipping drafts would leave a PR that is opened as a draft and later marked ready without a review. A new push cancels the review of the previous commit, which is safe because the required check only counts the PR's latest commit. Repos that use a merge queue need the `merge_group` trigger, or queued PRs wait forever for this check; the job skips there because every push was already reviewed.

```yaml
name: Droid Auto Review

on:
  pull_request:
  merge_group:

concurrency:
  group: ${{ github.workflow }}-${{ github.event.pull_request.number || github.ref }}
  cancel-in-progress: true

jobs:
  droid-review:
    if: github.event_name == 'pull_request'
    runs-on: ubuntu-latest
    timeout-minutes: 60
    permissions:
      contents: write
      pull-requests: write
      issues: write
      id-token: write
      actions: read
    steps:
      - name: Checkout repository
        uses: actions/checkout@v5
        with:
          fetch-depth: 1
      - name: Run Droid Auto Review
        uses: Factory-AI/droid-action@main
        with:
          factory_api_key: ${{ secrets.FACTORY_API_KEY }}
          automatic_review: true
          automatic_security_review: true
          allowed_bots: factory-droid
```

Apply the security and depth choices from "Step 6 (GitHub): Workflow Selection" under `with:`, exactly as for `droid-review.yml`. If security review is disabled, replace `automatic_security_review: true` with `automatic_security_review: false`; do not omit the input.

### Standalone Workflow File Templates

Used by Options A, B, and single-repo flow.

#### droid.yml

Generate when @droid tag responses are enabled:

```yaml
name: Droid Tag

on:
  issue_comment:
    types: [created]
  pull_request_review_comment:
    types: [created]
  issues:
    types: [opened, assigned]
  pull_request_review:
    types: [submitted]
  pull_request:
    types: [opened, edited]

jobs:
  droid:
    if: |
      (github.event_name == 'issue_comment' && contains(github.event.comment.body, '@droid')) ||
      (github.event_name == 'pull_request_review_comment' && contains(github.event.comment.body, '@droid')) ||
      (github.event_name == 'pull_request_review' && contains(github.event.review.body, '@droid')) ||
      (github.event_name == 'issues' && (contains(github.event.issue.body, '@droid') || contains(github.event.issue.title, '@droid'))) ||
      (github.event_name == 'pull_request' && (contains(github.event.pull_request.body, '@droid') || contains(github.event.pull_request.title, '@droid')))
    runs-on: ubuntu-latest
    timeout-minutes: 60
    permissions:
      contents: read
      pull-requests: write
      issues: write
      id-token: write
      actions: read
    steps:
      - name: Checkout repository
        uses: actions/checkout@v5
        with:
          fetch-depth: 1
      - name: Run Droid Exec
        uses: Factory-AI/droid-action@main
        with:
          factory_api_key: ${{ secrets.FACTORY_API_KEY }}
```

#### droid-review.yml

Generate when automatic code review is enabled. Start with this base:

```yaml
name: Droid Auto Review

on:
  pull_request:
    types: [opened, ready_for_review, reopened]

concurrency:
  group: ${{ github.workflow }}-${{ github.event.pull_request.number || github.ref }}
  cancel-in-progress: true

jobs:
  droid-review:
    if: github.event.pull_request.draft == false
    runs-on: ubuntu-latest
    timeout-minutes: 60
    permissions:
      contents: write
      pull-requests: write
      issues: write
      id-token: write
      actions: read
    steps:
      - name: Checkout repository
        uses: actions/checkout@v5
        with:
          fetch-depth: 1
      - name: Run Droid Auto Review
        uses: Factory-AI/droid-action@main
        with:
          factory_api_key: ${{ secrets.FACTORY_API_KEY }}
          automatic_review: true
          automatic_security_review: true
          allowed_bots: factory-droid
```

Keep `timeout-minutes: 60` in every template so a hung review fails after an hour instead of running until GitHub's 6-hour job limit.

Then apply the user choices from Step 6 under `with:`:

- If security review is enabled (recommended): keep `automatic_security_review: true`
- If security review is disabled: replace it with `automatic_security_review: false`. Do not omit the input or add a duplicate key.
- If review depth is shallow: add `review_depth: shallow`
- If review depth is deep: do NOT add `review_depth` (deep is the default)

### Error Handling (GitHub)

| Error                                | Cause                           | Fix                                                     |
| ------------------------------------ | ------------------------------- | ------------------------------------------------------- |
| `HTTP 404` on installations endpoint | User is not an org admin        | Tell user to ask an org admin, or use single-repo flow  |
| `HTTP 403` on secret set             | Missing `admin:org` scope       | Tell user: `gh auth refresh -h github.com -s admin:org` |
| `HTTP 403` on rulesets               | Free plan or not org admin      | Tell user to upgrade plan or ask org admin              |
| `HTTP 422` on file create            | File already exists without SHA | Get the existing SHA and retry with `-f sha={sha}`      |
| Branch protection blocks push        | Repo has branch protection      | Suggest opening PRs instead of direct commit            |

---

## GitLab Flow

### Step 1 (GitLab): Verify Prerequisites

Run these checks in parallel. If any fail, stop and show the fix.

| Check          | Command                                               | On failure                                                                                 |
| -------------- | ----------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| glab installed | `glab --version`                                      | Tell user to install: `brew install glab` (macOS) or see https://gitlab.com/gitlab-org/cli |
| Authenticated  | `glab auth status`                                    | Tell user to run: `glab auth login`                                                        |
| API access     | `glab api user` and parse username from JSON response | Tell user to run: `glab auth login` and check their connection                             |

**IMPORTANT**: `glab api` does NOT support `--jq`. To extract fields from API responses, always pipe through python:
`glab api <endpoint> | python3 -c "import sys,json; d=json.load(sys.stdin); print(d['field'])"`

Only proceed when ALL pass.

### Step 2 (GitLab): Determine Scope

Use AskUser, header `Scope`: "What scope do you want to set up Droid for?" Context: the project found in Step 0, or that there is none. Options: **Single project**; **Multiple projects (group-wide)**.

- If **Single project**: from the repository located in Step 0, run `git remote get-url origin 2>/dev/null` to detect the project path. Parse the GitLab project path (e.g., `group/project`). Confirm with user. Then go to Step 4 (GitLab).
- If **Multiple projects**: go to Step 3 (GitLab).

### Step 3 (GitLab): Group-Wide Setup

#### 3a. Identify the group

List the user's groups:
`glab api groups -X GET -f min_access_level=30 | python3 -c "import sys,json; [print(g['full_path']) for g in json.load(sys.stdin)]"`

Use AskUser to ask which group. Include the groups from the command output as options.

To URL-encode group paths for the API (e.g., `my-group/sub-group` → `my-group%2Fsub-group`), use:
`python3 -c "import urllib.parse; print(urllib.parse.quote('{group_path}', safe=''))"`

Verify it exists:
`glab api groups/{group_url_encoded} | python3 -c "import sys,json; print(json.load(sys.stdin)['full_path'])"`

#### 3b. Check FACTORY_API_KEY and GITLAB_TOKEN CI/CD variables

The droid-review CI/CD Component needs TWO masked CI/CD variables:

| Variable          | Purpose                                                                                                |
| ----------------- | ------------------------------------------------------------------------------------------------------ |
| `FACTORY_API_KEY` | Authenticates the Droid CLI against Factory's inference endpoint                                       |
| `GITLAB_TOKEN`    | Lets the review job post inline MR comments + update the sticky tracking note via the GitLab REST API. |

Both must be set as **masked, non-protected** CI/CD variables at a level that all target projects inherit from. (Non-protected is required so the variable is available to merge-request pipelines, which by default run on non-protected branches.)

> Note: `CI_JOB_TOKEN` is intentionally not used — it lacks the permissions to create MR notes/discussions. The template requires a real Project, Group, or Personal Access Token with the `api` scope.

<!-- two intentionally separate blockquotes; comment disambiguates them (MD028) -->

> **Security trade-off — please surface this to the user before proceeding:**
>
> A masked, non-protected `GITLAB_TOKEN` with `api` scope is available to **every merge-request pipeline**, including MRs opened from forks or by less-trusted contributors. Pipelines can read the variable from the environment and exfiltrate it; an attacker who obtains the token gets the token's full API privileges until it's rotated.
>
> Mitigations to recommend (in decreasing order of preference):
>
> 1. **Use the narrowest scope that works.** Prefer a Project Access Token over a Group Access Token over a Personal Access Token. A token scoped to a single project can only be abused against that one project; a group token can be abused against every project in the group.
> 2. **Use a dedicated bot account or fine-grained token** rather than a long-lived Personal Access Token tied to a real user.
> 3. **Use the minimum role.** `Developer` is enough for the review job (posting notes + reading MR data). Do not grant `Maintainer`/`Owner` if not required.
> 4. **Set a short expiration** on the token (GitLab supports up to 1 year; rotate sooner if the contributor model is open).
> 5. **For projects that accept fork-MRs from untrusted contributors**, consider:
>    - Disabling pipelines for MRs from forks (Settings > CI/CD > General pipelines > "Run pipelines for fork merge requests"), and/or
>    - Running the Droid review only on protected branches via a `rules:` override and marking the variable Protected instead of non-protected (this also disables review on MR pipelines, so it's a trade-off — the user has to pick).
>
> Ask the user about their contributor model before settling on group-wide non-protected. If they don't know, default to **per-project Project Access Tokens** and surface the trade-off explicitly in Step 8.

GitLab CI/CD variables can be set at multiple levels in the hierarchy (top-level group, subgroup, or project). Use AskUser, header `Variables`: "Where should the FACTORY_API_KEY and GITLAB_TOKEN CI/CD variables be set?" Context: setting them at a higher level means all descendant projects inherit them automatically. Options: **Top-level group** (all projects in the group inherit them); **A specific subgroup** (only projects in that subgroup inherit them); **Per-project** (I'll set them on each project individually).

Then check whether each variable already exists at the chosen level. Run BOTH checks (in parallel where possible):

For group/subgroup:

- `glab api groups/{chosen_group_url_encoded}/variables/FACTORY_API_KEY | python3 -c "import sys,json; d=json.load(sys.stdin); print(d.get('key','NOT_FOUND'))"`
- `glab api groups/{chosen_group_url_encoded}/variables/GITLAB_TOKEN | python3 -c "import sys,json; d=json.load(sys.stdin); print(d.get('key','NOT_FOUND'))"`

For project:

- `glab api projects/{project_url_encoded}/variables/FACTORY_API_KEY | python3 -c "import sys,json; d=json.load(sys.stdin); print(d.get('key','NOT_FOUND'))"`
- `glab api projects/{project_url_encoded}/variables/GITLAB_TOKEN | python3 -c "import sys,json; d=json.load(sys.stdin); print(d.get('key','NOT_FOUND'))"`

For each missing variable, tell the user how to set it:

**If `FACTORY_API_KEY` is `NOT_FOUND`:**

> "FACTORY_API_KEY is not set as a CI/CD variable at {chosen_level}. To set it up:"
> "1. Generate a key at https://app.factory.ai/settings/api-keys"
> "2. Go to {chosen_level} Settings > CI/CD > Variables"
> "3. Add variable: Key=`FACTORY_API_KEY`, Value=your key, check 'Mask variable', uncheck 'Protect variable'"
> Or run: `glab api {groups_or_projects}/{url_encoded}/variables -X POST -f key=FACTORY_API_KEY -f value=YOUR_KEY -f masked=true -f protected=false`
> Wait for user to confirm. Re-check.

**If `GITLAB_TOKEN` is `NOT_FOUND`:**

> "GITLAB_TOKEN is not set as a CI/CD variable at {chosen_level}. The review job uses this token to post MR comments and update the tracking note."
> ""
> "Pick the most appropriate token type for {chosen_level}:"
> " - **Group Access Token** (recommended for group-wide setup): {group_url}/-/settings/access_tokens — create a token named e.g. `droid-bot` with role `Developer` (or higher) and `api` scope."
> " - **Project Access Token** (per-project setup): {project_url}/-/settings/access_tokens — same role and scope."
> " - **Personal Access Token** (fallback, tied to a user): https://gitlab.com/-/user_settings/personal_access_tokens — `api` scope."
> ""
> "Then go to {chosen_level} Settings > CI/CD > Variables and add: Key=`GITLAB_TOKEN`, Value=the token, check 'Mask variable', uncheck 'Protect variable'."
> Or once you have the token value, run: `glab api {groups_or_projects}/{url_encoded}/variables -X POST -f key=GITLAB_TOKEN -f value=YOUR_TOKEN -f masked=true -f protected=false`
> Wait for user to confirm. Re-check.

- If both are found: proceed.

#### 3c. Select target projects

Run:
`glab api groups/{group_url_encoded}/projects -X GET -f include_subgroups=true -f per_page=100 | python3 -c "import sys,json; [print(f\"{p['path_with_namespace']} | archived:{p['archived']}\") for p in json.load(sys.stdin)]"`

Use AskUser, header `Projects`: "Which projects should Droid be enabled on?" Context: how many projects the group has. Options: **All projects**; **Filter by pattern**; **Let me select manually**.

Count archived projects. If any, use AskUser to confirm exclusion.

Then check which projects already have a `.gitlab-ci.yml` with droid jobs. For each selected project, URL-encode the project path and run:
`glab api "projects/{project_url_encoded}/repository/files/.gitlab-ci.yml/raw?ref={default_branch}" 2>&1`

If the response contains "droid", the project already has droid config. Count these and if any, use AskUser, header `Existing`: "X projects already have Droid CI configuration. What do you want to do?" Context: which projects. Options: **Skip projects that already have Droid config**; **Overwrite existing configuration**.

### Step 4 (GitLab): Check Permissions (single-project only)

Run: `glab api projects/{project_url_encoded} | python3 -c "import sys,json; d=json.load(sys.stdin); p=d.get('permissions',{}); a=p.get('project_access') or p.get('group_access') or {}; print(a.get('access_level',0))"`

If the access level is less than 40 (Maintainer), tell the user:

> "You need at least Maintainer access to add CI/CD configuration. You can still proceed, but someone with Maintainer access will need to merge the MR."

Use AskUser to confirm continuing.

### Step 5 (GitLab): Pipeline Configuration Selection

Use AskUser with these questions, in one call. Each context says what the setting does:

1. Header `Auto-review`: "Enable automatic code review on merge requests?" Options: **Yes**; **No**.
2. Header `Security`: "Enable automatic security review on merge requests?" Options: **Yes (recommended)**; **No**.
3. Header `Review-depth`: "Review depth for automatic reviews?" Options: **deep** (thorough); **shallow** (fast, cost-effective).

At least auto review must be enabled.

### Step 6 (GitLab): Choose Distribution Strategy (group-wide only)

First, check if the group has Ultimate tier by testing the security policies API:
`glab api "groups/{group_url_encoded}/security/policies" 2>&1`

- If 404: group is on Free/Premium tier. Only show Options A and B.
- If 200 or other response: Ultimate tier. Show all three options.

Use AskUser, header `Strategy`: "How should the CI configuration be added to these projects?" Context: what each option does. Options: **Direct commit** (fastest, commits to each project's default branch); **Open merge requests** (safest, opens an MR in each project for review); on Ultimate only, also **Pipeline Execution Policy** (zero per-project files, enforced centrally).

If Free/Premium and user asks about Pipeline Execution Policies, tell them:

> "Pipeline Execution Policies require GitLab Ultimate. Your group is on a lower tier. You can start a free trial at https://about.gitlab.com/free-trial/ or use Options A/B instead."

### Step 7 (GitLab): Execute

Before executing, use AskUser to confirm what will happen.

**CRITICAL: Content encoding for `glab api`**

The `.gitlab-ci.yml` content contains `$` characters (CI variables like `$FACTORY_API_KEY`, `$CI_PIPELINE_SOURCE`). To avoid shell expansion, ALWAYS use python to base64-encode the content:

```bash
B64=$(python3 << 'PYEOF'
import base64
content = """<yaml content here>"""
print(base64.b64encode(content.encode()).decode())
PYEOF
)
```

Then pass to the API with `-f encoding=base64 -f "content=$B64"`.

**CRITICAL: POST vs PUT for file creation**

Before committing a file, always check if it already exists on the target branch:
`glab api "projects/{encoded}/repository/files/.gitlab-ci.yml?ref={branch}" 2>&1`

- If it returns file metadata (HTTP 200): use `-X PUT` to update
- If it returns 404: use `-X POST` to create

This applies to BOTH the MR branch AND the default branch. A project may have an existing `.gitlab-ci.yml` that gets copied to the new branch.

#### GitLab Single project:

1. Get default branch:
   `glab api projects/{project_url_encoded} | python3 -c "import sys,json; print(json.load(sys.stdin)['default_branch'])"`
2. Check if `.gitlab-ci.yml` already exists on default branch:
   `glab api "projects/{project_url_encoded}/repository/files/.gitlab-ci.yml?ref={default_branch}" 2>&1`
   - If exists: read the raw content from default branch and append droid jobs
   - If not: use the full GitLab CI template below
3. Create a new branch: `glab api projects/{project_url_encoded}/repository/branches -X POST -f branch=add-factory-droid-review -f ref={default_branch}`
4. Base64-encode the content using python (see encoding note above).
5. Commit the file — use PUT since the branch was created from default which may already have the file:
   `glab api "projects/{project_url_encoded}/repository/files/.gitlab-ci.yml" -X PUT -f branch=add-factory-droid-review -f "content=$B64" -f encoding=base64 -f "commit_message=ci: add Factory Droid review pipeline"`
   If PUT returns 404 (file doesn't exist on branch), retry with POST.
6. Create MR using the API:
   `glab api "projects/{project_url_encoded}/merge_requests" -X POST -f source_branch=add-factory-droid-review -f target_branch={default_branch} -f "title=Enable Factory Droid automated code review" -f "description={mr_body}"`
   Parse the `web_url` from the response.
7. Print the MR URL.

#### GitLab Multi-project (MRs):

Loop through selected projects. For each:

1. Check if branch `add-factory-droid-review` already exists (idempotency):
   `glab api "projects/{encoded}/repository/branches/add-factory-droid-review" 2>&1`
   If found, check for an existing MR: `glab api "projects/{encoded}/merge_requests?source_branch=add-factory-droid-review&state=opened" | python3 -c "import sys,json; mrs=json.load(sys.stdin); print(mrs[0]['web_url'] if mrs else 'NONE')"`
   Print: `⊘ {project}: MR already exists: {mr_url}` (or `branch already exists, skipping` if no open MR)
2. Follow the single-project steps above.
3. Track success/failure per project.

#### GitLab Multi-project (direct commit):

Loop through selected projects. For each:

1. Check if `.gitlab-ci.yml` already exists on default branch.
2. If exists: read content, check if it already has droid config (grep for "droid"). If it does and user chose skip, skip this project.
3. If exists without droid config: append droid jobs to existing content.
4. Base64-encode and commit to default branch using the Repository Files API (PUT if exists, POST if not).
5. Track success/failure per project.

#### GitLab Option C: Pipeline Execution Policy (Ultimate only)

This creates a centralized policy that injects droid review jobs into ALL project pipelines without modifying any project's `.gitlab-ci.yml`. This is the GitLab equivalent of GitHub Required Workflows.

1. **Verify Ultimate tier**: Run `glab api "groups/{group_url_encoded}/security/policies" 2>&1`. If it returns 404, stop and tell user this requires Ultimate.

2. **Check for existing security policy project**: Run:
   `glab api graphql -f query='{ group(fullPath: "{group_path}") { securityPolicyProject { id name fullPath } } }' | python3 -c "import sys,json; d=json.load(sys.stdin); p=d['data']['group']['securityPolicyProject']; print(p['fullPath'] if p else 'NONE')"`

3. **Create or identify the security policy project**:

   - If no security policy project exists, use AskUser, header `Policy`: "Name for the security policy project that will hold the Droid review policy?" Options: **droid-security-policies (Recommended)**; **Another name** (type it).
   - Create the project: `glab api "groups/{group_url_encoded}/projects" -X POST -f "name={name}" -f visibility=private -f "description=Security policy project for Factory Droid review enforcement" -f auto_init=true`
   - Get the new project ID from the response.
   - Link it as the security policy project via GraphQL: `glab api graphql -f query='mutation { securityPolicyProjectAssign(input: { fullPath: "{group_path}" securityPolicyProjectId: "gid://gitlab/Project/{project_id}" }) { errors } }'`

4. **Create the policy CI/CD configuration file** in the security policy project.
   Create a file called `droid-review-policy.yml` that includes the public Droid Component, pinning the injected job into the `.pipeline-policy-pre` stage that policy-injected jobs run in:

   ```yaml
   include:
     - project: 'factory-components/droid-action'
       ref: main
       file: '/templates/droid-review.yml'
       inputs:
         droid_action_ref: main
         stage: '.pipeline-policy-pre'
         automatic_security_review: '{automatic_security_review}' # "true" or "false"
         review_depth: '{review_depth}' # "deep" or "shallow"

   droid-review:
     timeout: 60m
   ```

   Notes:

   - The injected job inherits `FACTORY_API_KEY` and `GITLAB_TOKEN` from the consuming project's CI/CD variables (set in Step 3b), not from the security policy project. Make sure those variables exist at the top-level group or per-project level so every project in scope inherits them.
   - Pin `ref:` and `droid_action_ref:` to a release tag once the Component is published on the GitLab Catalog; using `main` keeps you on the latest.

   Base64-encode and commit `droid-review-policy.yml` to the security policy project using the Repository Files API (same pattern as other options).

5. **Enable the Pipeline Execution Policies setting** on the security policy project:
   Tell the user:

   > "Go to the security policy project Settings > General > Visibility, project features, permissions and enable **Pipeline execution policies**. This grants pipeline users read access to the policy config. Let me know when done."
   > Wait for confirmation.

6. **Create the pipeline execution policy**:
   Create a file `.gitlab/security-policies/policy.yml` in the security policy project:

   ```yaml
   ---
   pipeline_execution_policy:
     - name: Factory Droid Code Review
       description: Enforces automated code review on all merge requests
       enabled: true
       pipeline_config_strategy: inject_policy
       content:
         include:
           - project: { security_policy_project_path }
             file: droid-review-policy.yml
       policy_scope:
         compliance_frameworks: []
   ```

   IMPORTANT schema rules for `policy.yml`:

   - The `---` YAML document separator is required at the top.
   - List items under `pipeline_execution_policy:` must use 2-space indent (not nested under a `-` with extra indent).
   - `content` MUST contain an `include` key with an array. Do NOT use `content.project`/`content.file`/`content.ref` directly.
   - Do NOT include `skip_ci` or `variables_override` fields -- they are optional and cause schema validation errors if formatted incorrectly.
   - `policy_scope.compliance_frameworks: []` means "apply to all projects in the group".

   Base64-encode and commit the policy file.

7. **Verify**: Tell the user:

   > "Pipeline Execution Policy created. Droid review jobs will now be injected into all merge request pipelines across the group. No per-project `.gitlab-ci.yml` changes needed."
   > "Manage the policy at: {security_policy_project_url}/-/security/policies"

8. If any API call returns 403, tell the user:
   > "You need Owner access to the group to create security policies. Ask a group Owner to run this, or use Option A or B instead."

### Step 8 (GitLab): Summary

Display results table (same format as GitHub Step 9).

Remind about both required CI/CD variables (only if Step 3b detected one or both were missing):

> "**Important: the review pipeline needs two masked CI/CD variables**"
>
> "**1. `FACTORY_API_KEY`** — Authenticates the Droid CLI."
> " - Generate at https://app.factory.ai/settings/api-keys"
> " - Add at the appropriate level's Settings > CI/CD > Variables (top-level group for all projects, subgroup for a subset, or per-project)"
> " - Key=`FACTORY_API_KEY`, Value=your key, check 'Mask variable', uncheck 'Protect variable'"
>
> "**2. `GITLAB_TOKEN`** — Lets the job post MR comments and update the sticky tracking note."
> " - Create a **Group Access Token** at {group_url}/-/settings/access_tokens (recommended for group-wide setup), a **Project Access Token** at {project_url}/-/settings/access_tokens, or a **Personal Access Token** at https://gitlab.com/-/user_settings/personal_access_tokens."
> " - Role: `Developer` or higher. Scope: `api`."
> " - Add at the same level as FACTORY_API_KEY: Key=`GITLAB_TOKEN`, Value=the token, check 'Mask variable', uncheck 'Protect variable'."
>
> "Without both variables, the pipeline will fail with `Missing FACTORY_API_KEY` or `GitLab API 401: Unauthorized` from the prepare step."

### GitLab CI Templates

The Droid review pipeline is published as a reusable GitLab CI/CD Component at `factory-components/droid-action` on gitlab.com (a mirror of the public droid-action repo). Consuming projects just `include:` the template — they don't need to script `droid exec`, install the CLI, or maintain the review pipeline themselves.

The template provides the full two-pass review (candidate generation + validator), inline MR comments, a sticky tracking note with telemetry, and an optional parallel security-reviewer subagent — all configured via inputs.

#### Full .gitlab-ci.yml (for new files)

Generate this when creating a new `.gitlab-ci.yml`:

```yaml
include:
  - project: 'factory-components/droid-action'
    ref: main
    file: '/templates/droid-review.yml'
    inputs:
      droid_action_ref: main
      automatic_security_review: '{automatic_security_review}' # "true" or "false"
      review_depth: '{review_depth}' # "deep" or "shallow"

droid-review:
  timeout: 60m
```

Substitute `{automatic_security_review}` with `"true"` (recommended; the template default) or `"false"` based on the Step 5 answers, and `{review_depth}` with `"deep"` or `"shallow"`.

Notes:

- The Component pins `factory-components/droid-action` at the `main` branch. Pin to a tag (e.g. `v0.1.0`) or commit SHA in production to make the pipeline reproducible. Both `ref:` on the include AND the `droid_action_ref:` input should match.
- The job defaults to `stage: test`. This works for projects without a custom `stages:` list (GitLab's implicit default ordering includes `test`). For projects with a custom `stages:` list that omits `test`, see the stages-check guidance in the append snippet below.
- The `droid-review:` entry sets `timeout: 60m` on the Component's job, so a hung review fails after an hour instead of running until the project's job timeout. Keep it in every snippet.
- `FACTORY_API_KEY` and `GITLAB_TOKEN` CI/CD variables are inherited automatically (the template references them by name from the job environment). Do NOT add an explicit `variables:` override block for these — explicit re-interpolation can break inheritance on some projects.

#### Append snippet (for existing .gitlab-ci.yml)

When appending to an existing file:

1. Read the existing file content.
2. Check whether it already has an `include:` block. If yes, append the new entry under the existing `include:`. If no, add a top-level `include:` block.
3. **Check the existing `stages:` list (if present).** The Component's job defaults to `stage: test`, so the job needs `test` to be a valid stage:
   - If there is no top-level `stages:` key → no change required (GitLab uses an implicit default that includes `test`).
   - If `stages:` exists AND already contains `test` → no change required.
   - If `stages:` exists but does NOT contain `test`, pick ONE of:
     - **Option A (recommended):** append `- test` to the existing `stages:` list. This is the smallest possible change and keeps the Droid job isolated from the project's existing stages.
     - **Option B:** leave `stages:` alone and add a `stage: "<existing-stage>"` input to the Component include (e.g. `stage: "build"` if the project has `- build` in its `stages:`). Use this if the user explicitly wants the Droid job grouped with an existing stage in the pipeline UI.
   - Ask the user which option they prefer before modifying the file, defaulting to Option A.
4. Append:

   ```yaml
   include:
     - project: 'factory-components/droid-action'
       ref: main
       file: '/templates/droid-review.yml'
       inputs:
         droid_action_ref: main
         automatic_security_review: '{automatic_security_review}'
         review_depth: '{review_depth}'
         # Add `stage: "<existing-stage>"` here if you picked Option B above.

   droid-review:
     timeout: 60m
   ```

Do NOT overwrite the existing file content — read it first, then merge.

### Error Handling (GitLab)

| Error                                 | Cause                                                          | Fix                                                                                                                         |
| ------------------------------------- | -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `glab: command not found`             | glab CLI not installed                                         | Tell user: `brew install glab` or visit https://gitlab.com/gitlab-org/cli                                                   |
| `401 Unauthorized`                    | Not authenticated                                              | Tell user: `glab auth login`                                                                                                |
| `403 Forbidden` on project files      | Insufficient permissions                                       | User needs at least Maintainer access                                                                                       |
| `403 Forbidden` on security policies  | Not group Owner                                                | User needs Owner access for Pipeline Execution Policies                                                                     |
| `404` on group variables              | Variable doesn't exist                                         | Guide user to create it in group CI/CD settings                                                                             |
| `404` on security policies API        | Not on Ultimate tier                                           | Tell user: Pipeline Execution Policies require GitLab Ultimate                                                              |
| `400` on file create                  | File already exists                                            | Use PUT instead of POST to update                                                                                           |
| Branch already exists                 | Previous run didn't complete                                   | Delete the branch or skip the project                                                                                       |
| `chosen stage X missing from stages:` | Custom `stage:` input doesn't appear in project `stages:` list | Either remove the `stage:` input (defaults to `test`) or add the chosen stage to the project's `stages:` list               |
| `Missing FACTORY_API_KEY`             | CI/CD variable not set or not inherited                        | Verify FACTORY_API_KEY is masked + non-protected at a level the project inherits from (Step 3b)                             |
| `GitLab API 401: Unauthorized`        | GITLAB_TOKEN missing, expired, or insufficient scope           | Re-issue a Project/Group/Personal Access Token with `api` scope and re-set the CI/CD variable (Step 3b)                     |
| `include: project: ... 401` or `404`  | factory-components/droid-action not accessible from runner     | Confirm the consuming project's CI/CD environment can reach gitlab.com (no egress block) and that the include `ref:` exists |

---

### Language

Respond in the same language the user is writing in. If the user writes in Japanese, respond in Japanese. If they write in Korean, respond in Korean. This applies to all messages, AskUser questions, error guidance, and summaries. The only things that must stay in English are: git commit messages, branch names, PR titles/bodies (these are technical artifacts), and the workflow YAML content itself.
