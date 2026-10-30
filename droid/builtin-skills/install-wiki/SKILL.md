---
name: install-wiki
description: |
  Install a CI action that automatically refreshes the Factory Wiki on each push to the default branch and opens a rolling pull request with the generated droid-wiki/ pages.
  Use when the user wants to set up automated wiki generation, install wiki CI, or configure wiki refresh.
user-invocable: true
---

# Install Wiki CI Action

You are setting up a CI action that will automatically refresh the Factory Wiki whenever code is pushed to the repository's default branch. Each run also commits the generated `droid-wiki/` directory to the rolling branch `factory/droid-wiki` and opens one pull request from it (or updates the open one), so the next run can start from the previous wiki and update only the pages whose code changed, and reviewers get a copy of the wiki in the repository.

Follow these steps exactly. Do NOT skip any step. Do NOT proceed to the next step if the current one fails.

## Step 1: Locate the Git Repository

{{LOCATE_REPOSITORY}}

If none is found, ask the user for the repository path. If the run is non-interactive and you cannot ask, stop and tell the user: "This command must be run from within a git repository or a folder that contains one."

If you stop, do not continue to Step 2. Run every later step from the repository root.

## Step 2: Detect CI Framework

Check which CI framework the repository uses:

1. Check if `.github/workflows/` directory exists (GitHub Actions)
2. Check if `.gitlab-ci.yml` file exists (GitLab CI)

If NEITHER is found, tell the user:

> "Could not detect a supported CI framework. Currently supported: GitHub Actions, GitLab CI. Please set up your CI framework first, then run this command again."

Then stop. Do not continue.

## Step 3: Check for Existing Wiki CI Action

Search for any existing wiki refresh CI configuration:

- **GitHub Actions**: Search all files in `.github/workflows/` for content matching both `droid` and `wiki` (e.g., `droid exec` with `/wiki` or `wiki-upload`).
- **GitLab CI**: Search `.gitlab-ci.yml` for content matching both `droid` and `wiki`.

If an existing wiki CI action is found, check it for the three settings the Step 5 template includes:

1. **One refresh at a time.**
   - **GitHub Actions**: a top-level `concurrency:` whose `group` is the same for every refresh run. A fixed string (for example `droid-wiki-refresh`) qualifies. A `group` that contains a per-run or per-branch expression such as `${{ github.sha }}`, `${{ github.run_id }}`, `${{ github.run_number }}`, `${{ github.run_attempt }}`, `${{ github.ref }}`, or `${{ github.head_ref }}` does not: each push (or each branch) lands in its own group and full generations still overlap.
   - **GitLab CI**: a `resource_group:` on the wiki job.
2. **Full git history.**
   - **GitHub Actions**: the `actions/checkout` step sets `fetch-depth: 0`.
   - **GitLab CI**: `GIT_DEPTH` set to `0` in the wiki job's `variables:` or in the file's global `variables:`.
3. **Wiki pull request.**
   - **GitHub Actions**: a step before the `droid exec` step that restores `droid-wiki/` from the `factory/droid-wiki` branch, and a `peter-evans/create-pull-request` step with `branch: factory/droid-wiki` (or `branch: ${{ env.WIKI_BRANCH }}` with `WIKI_BRANCH: factory/droid-wiki` in the workflow's or a job's `env:`) in a separate job that `needs:` the job running `droid exec`. A pull request step in the same job as `droid exec` counts as missing: that job runs an agent, and it must not hold write permissions.
   - **GitLab CI**: a `script:` line that restores `droid-wiki/` from `factory/droid-wiki` before `droid exec`, and a second job that `needs:` the wiki job and pushes to that branch. A push in the same job as `droid exec` counts as missing for the same reason.

- If all three are present, tell the user:

  > "A wiki refresh CI action already exists in this repository: [filename]. No changes needed."

- If any is missing, tell the user what each missing setting causes, and offer to add only the missing settings from Step 5 to the existing file:
  - Without one refresh at a time, overlapping pushes start parallel full wiki generations. If the file already has a `concurrency:` block with a varying `group`, offer to replace its `group` with the fixed one from Step 5 instead of adding a second block.
  - Without full history, the checkout is shallow, so every `/wiki` run has to fetch the history before it can update only the changed pages, and it regenerates the whole wiki when that fetch fails. If the checkout step already has a `with:` block or a different `fetch-depth`, set `fetch-depth: 0` there instead of adding a second block.
  - Without the wiki pull request, nothing in the repository keeps the previous wiki between runs. A CI runner starts empty, so when the organization has wiki cloud sync disabled every run regenerates the whole wiki, and the pages are never reviewed in the repository. For GitHub Actions, add from Step 5: the workflow-level `WIKI_BRANCH` variable, the restore step before `droid exec` and the upload step after it in the existing job, and the whole `wiki-publish` job with `needs:` set to the existing job's key. The existing job stays read-only: `/wiki` runs an agent over the repository and over the restored pages, so do not add `contents: write` or `pull-requests: write` to it or to the top-level `permissions:` block; the `wiki-publish` job carries its own `permissions:` block. If the top-level `permissions:` block already grants write access, tell the user that the agent runs with those permissions and leave the block alone unless they ask you to narrow it. If a pull request step already sits in the same job as `droid exec`, move it and its warning step into the `wiki-publish` job as Step 5 lays them out. If the `push` trigger's `branches` list has a pattern that can match `factory/droid-wiki` (such as `**` or `factory/**`), add `'!factory/droid-wiki'` to that list, because a push to the rolling branch made with `FACTORY_WIKI_PR_TOKEN` starts workflows and the refresh would run again on its own branch. For GitLab CI, run Step 4 first, then add the `WIKI_BRANCH` variable, the restore `script:` line and the `artifacts:` block to the existing job, and append the `droid-wiki-publish` job with `needs:` pointing at the existing job's name and `DEFAULT_BRANCH` replaced by the detected default branch, exactly as Step 5 describes. Leave the existing `droid exec` step unchanged, and give the same `FACTORY_WIKI_PR_TOKEN` reminder as Step 5.

  If they accept, make only those edits, then continue to Step 6. If they decline, stop.

Either way, do not create a second workflow. Skip Step 5, and Step 4 unless the GitLab retrofit above needs the default branch.

## Step 4: Detect Default Branch

From the repository located in Step 1, run `git symbolic-ref refs/remotes/origin/HEAD 2>/dev/null` to get the default branch. Extract just the branch name (e.g., `main` from `refs/remotes/origin/main`).

If this fails, fall back to checking if `main` or `master` branch exists with `git rev-parse --verify origin/main 2>/dev/null` or `git rev-parse --verify origin/master 2>/dev/null`.

If none found, default to `main`.

## Step 5: Create the CI Configuration

### For GitHub Actions

Create the file `.github/workflows/droid-wiki-refresh.yml` with this exact content (replacing `DEFAULT_BRANCH` with the detected default branch):

```yaml
name: Droid Wiki Refresh

on:
  push:
    branches: [DEFAULT_BRANCH]

# The job that runs /wiki is read-only: the agent reads the whole repository
# and the pages restored from the unmerged rolling branch, so it must not be
# able to push or to open pull requests. The wiki-publish job below carries
# the write permissions.
permissions:
  contents: read

# One refresh at a time for the whole repository: the wiki is per repo, so
# the group must not vary by branch or run. Pushes during a run queue only
# the newest commit instead of starting parallel full generations.
concurrency:
  group: droid-wiki-refresh
  cancel-in-progress: false

env:
  # Rolling branch that carries the generated wiki from one run to the
  # next. A fixed name, so the next run can find it.
  WIKI_BRANCH: factory/droid-wiki

jobs:
  wiki-refresh:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          # Full history: /wiki diffs against the commit the previous wiki
          # was generated from to update only the affected pages.
          fetch-depth: 0

      - name: Restore the previous wiki from the rolling branch
        # Copies only droid-wiki/ into the working tree, without switching
        # branches, so /wiki finds its previous wiki on disk. On the first
        # run the branch does not exist yet and /wiki generates the whole wiki.
        run: |
          if git fetch origin "$WIKI_BRANCH" 2>/dev/null && git checkout FETCH_HEAD -- droid-wiki; then
            echo "Restored droid-wiki/ from $WIKI_BRANCH; the wiki refresh updates only the pages whose code changed."
          else
            echo "No previous wiki on $WIKI_BRANCH; this run generates the whole wiki."
          fi

      - name: Install Factory Droid
        run: curl -fsSL https://app.factory.ai/cli | sh

      - name: Generate wiki
        run: droid exec --auto high "/wiki"
        env:
          FACTORY_API_KEY: ${{ secrets.FACTORY_API_KEY }}

      - name: Hand the wiki to the publish job
        # Branch runs only: a pull_request run checks out a merge commit that
        # the pull request action cannot work from, and its wiki would
        # describe unmerged code. The hosted wiki still refreshes on such runs.
        if: github.event_name != 'pull_request' && github.event_name != 'pull_request_target'
        uses: actions/upload-artifact@v4
        with:
          name: droid-wiki
          # The pages and their metadata only: the video overview and the
          # screenshots stay out of git. The hidden .wiki-meta.json is what
          # makes the next refresh incremental.
          path: |
            droid-wiki
            !droid-wiki/video/**
            !droid-wiki/images/**
          include-hidden-files: true
          if-no-files-found: error
          retention-days: 1

  wiki-publish:
    needs: wiki-refresh
    if: github.event_name != 'pull_request' && github.event_name != 'pull_request_target'
    runs-on: ubuntu-latest
    # The built-in GITHUB_TOKEN is read-only by default. This job pushes the
    # rolling branch and opens the pull request with it when no
    # FACTORY_WIKI_PR_TOKEN secret is set.
    permissions:
      contents: write
      pull-requests: write
    steps:
      - uses: actions/checkout@v4

      - name: Pick up the generated wiki
        uses: actions/download-artifact@v4
        with:
          name: droid-wiki
          path: droid-wiki

      - name: Open or update the wiki pull request
        id: wiki-pr
        # The wiki is already generated (and uploaded when wiki cloud sync is
        # on) by this point, so a rejected push or pull request must not fail
        # the run; the next step turns it into a run annotation instead.
        continue-on-error: true
        uses: peter-evans/create-pull-request@5f6978faf089d4d20b00c7766989d076bb2fc7f1 # v8.1.1
        with:
          # FACTORY_WIKI_PR_TOKEN: contents: write and pull-requests: write
          # on this repository, nothing else. Pull requests opened with the
          # GITHUB_TOKEN fallback do not trigger other workflows, so required
          # checks will not run on the wiki pull request.
          token: ${{ secrets.FACTORY_WIKI_PR_TOKEN || github.token }}
          branch: ${{ env.WIKI_BRANCH }}
          # One pull request against one base, whichever branch the run was
          # for; the action rebases the wiki commit onto it.
          base: ${{ github.event.repository.default_branch }}
          # Git pathspecs; `:!` excludes the same two folders as the upload.
          add-paths: |
            droid-wiki/**
            :!droid-wiki/video/**
            :!droid-wiki/images/**
          commit-message: 'docs: refresh wiki'
          title: 'docs: refresh wiki'
          body: 'Generated by Droid Wiki Refresh. Review and merge to update droid-wiki/ on the default branch; the next refresh updates this pull request in place.'
          labels: droid-wiki

      - name: Report when the wiki could not be pushed
        if: steps.wiki-pr.outcome == 'failure'
        run: |
          echo "::warning::Could not push droid-wiki/ to $WIKI_BRANCH or open the pull request. The wiki was still generated (and uploaded when wiki cloud sync is on), but the next run has no previous wiki in the repository to start from. Check the branch rules on $WIKI_BRANCH and the contents/pull-requests permissions of the token."
```

### For GitLab CI

Before appending the jobs, read `.gitlab-ci.yml` and check the `stages:` list. Pick an existing stage that fits (e.g., `deploy`, `after_script`, or the last stage listed). If no `stages:` key exists, omit the `stage:` fields entirely so GitLab uses the default `test` stage.

Append the following two jobs to the existing `.gitlab-ci.yml` file (replacing `DEFAULT_BRANCH` with the detected default branch, and `DETECTED_STAGE` with the stage you found above). The first job generates the wiki and must never receive the push token; the second one publishes it:

```yaml
droid-wiki-refresh:
  stage: DETECTED_STAGE
  # One refresh at a time instead of parallel full generations.
  resource_group: droid-wiki-refresh
  before_script:
    - curl -fsSL https://app.factory.ai/cli | sh
  script:
    # Restore the previous wiki from the rolling branch so /wiki updates only
    # the pages whose code changed. On the first run the branch does not
    # exist yet and /wiki generates the whole wiki.
    - |
      if git fetch origin "+refs/heads/$WIKI_BRANCH:refs/remotes/origin/$WIKI_BRANCH" 2>/dev/null && git checkout "origin/$WIKI_BRANCH" -- droid-wiki; then
        echo "Restored droid-wiki/ from $WIKI_BRANCH; the wiki refresh updates only the pages whose code changed."
      else
        echo "No previous wiki on $WIKI_BRANCH; this run generates the whole wiki."
      fi
    - droid exec --auto high "/wiki"
  # Hands the pages to the publish job. The video overview and the
  # screenshots stay out of git.
  artifacts:
    paths:
      - droid-wiki/
    exclude:
      - droid-wiki/video/**/*
      - droid-wiki/images/**/*
    expire_in: 1 day
  rules:
    - if: $CI_COMMIT_BRANCH == "DEFAULT_BRANCH"
  variables:
    # Full history instead of a shallow clone, for incremental wiki updates.
    GIT_DEPTH: '0'
    FACTORY_API_KEY: $FACTORY_API_KEY
    # Rolling branch that carries the generated wiki from one run to the next.
    WIKI_BRANCH: factory/droid-wiki

droid-wiki-publish:
  stage: DETECTED_STAGE
  needs: [droid-wiki-refresh]
  resource_group: droid-wiki-refresh
  # FACTORY_WIKI_PR_TOKEN is scoped to this environment, so only this job
  # receives it and the agent that generates the wiki never does.
  environment:
    name: wiki-publish
    action: prepare
  script:
    # Push droid-wiki/ to the rolling branch and open the merge request (the
    # push options are ignored when one is already open). The wiki is already
    # generated by this point, so a failed push only prints a message.
    - |
      if [ -z "$FACTORY_WIKI_PR_TOKEN" ]; then
        echo "FACTORY_WIKI_PR_TOKEN is not set, so the wiki merge request is skipped and the next run has no previous wiki in the repository to start from."
        exit 0
      fi
      if [ ! -d droid-wiki ]; then
        echo "droid-wiki/ was not generated; nothing to push."
        exit 0
      fi
      git fetch origin "+refs/heads/$WIKI_BRANCH:refs/remotes/origin/$WIKI_BRANCH" 2>/dev/null || true
      git add -A -- droid-wiki ':!droid-wiki/video' ':!droid-wiki/images'
      base="HEAD"
      git rev-parse -q --verify "refs/remotes/origin/$WIKI_BRANCH" >/dev/null && base="origin/$WIKI_BRANCH"
      if git diff --cached --quiet "$base" -- droid-wiki; then
        echo "droid-wiki/ is unchanged; nothing to push."
        exit 0
      fi
      git -c user.name="Factory Droid" -c user.email="droid@factory.ai" commit -q -m "docs: refresh wiki"
      git push --force \
        -o merge_request.create \
        -o merge_request.target="DEFAULT_BRANCH" \
        -o merge_request.title="docs: refresh wiki" \
        -o merge_request.label="droid-wiki" \
        -o merge_request.description="Generated by Droid Wiki Refresh. Review and merge to update droid-wiki/ on DEFAULT_BRANCH; the next refresh updates this merge request in place." \
        "https://oauth2:${FACTORY_WIKI_PR_TOKEN}@${CI_SERVER_HOST}/${CI_PROJECT_PATH}.git" "HEAD:refs/heads/$WIKI_BRANCH" \
        || echo "Could not push droid-wiki/ to $WIKI_BRANCH or open the merge request. The wiki was still generated, but the next run has no previous wiki in the repository to start from. Check the protected-branch rules for $WIKI_BRANCH and the token's write_repository scope."
  rules:
    - if: $CI_COMMIT_BRANCH == "DEFAULT_BRANCH"
  variables:
    WIKI_BRANCH: factory/droid-wiki
```

After creating/modifying the file, show the user what was created and remind them:

> "Make sure to add your `FACTORY_API_KEY` as a secret in your CI settings."

Then explain the second secret:

- **GitHub Actions**: "Also add `FACTORY_WIKI_PR_TOKEN`: a fine-grained personal access token with `contents: write` and `pull-requests: write` on this repository. Only the `wiki-publish` job reads it; the job that generates the wiki never sees it. It pushes the `factory/droid-wiki` branch and opens the wiki pull request so that your required checks run on it. Without it the workflow falls back to the built-in `GITHUB_TOKEN`, which can push the branch and open the pull request only if the repository allows GitHub Actions to create pull requests, and pull requests opened with it never trigger other workflows; close and reopen the pull request to run its checks."
- **GitLab CI**: "Also add `FACTORY_WIKI_PR_TOKEN` as a masked CI/CD variable with the environment scope `wiki-publish`, holding a project access token with the `write_repository` scope (Developer role or higher). Only the `droid-wiki-publish` job declares that environment, so the agent that generates the wiki never receives the token. It pushes the `factory/droid-wiki` branch and opens the wiki merge request. Without it the publish job skips the branch and the merge request, so every run regenerates the whole wiki when wiki cloud sync is off."

## Step 6: Offer to Create a PR

Ask the user if they would like to create a pull request for this change. If they say yes:

1. Create a new branch named `factory/install-wiki-ci`
2. Stage the new/modified CI file
3. Commit with message `ci: add Droid Wiki refresh action`
4. Push the branch
5. Create a PR with title `ci: add Droid Wiki refresh action` and a description explaining the change, including that each refresh run opens or updates the `factory/droid-wiki` pull request with the generated pages
