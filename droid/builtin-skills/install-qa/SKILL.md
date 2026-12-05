---
name: install-qa
description: >
  Use when the user wants to set up automated QA testing for a project.
  Analyzes the codebase, runs a guided questionnaire, and generates a modular
  QA skill with per-app sub-skills, CI integration (GitHub Actions or GitLab CI),
  and a standardized report template.
user-invocable: true
---

    ░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░
    ░░                                          ░░
    ░░   ╔═╗ ╔╗╔ ╔═╗ ╔╦╗ ╔═╗ ╦   ╦   ╔═╗ ╔═╗  ░░
    ░░   ║ ║ ║║║ ╚═╗  ║  ╠═╣ ║   ║   ║ ║ ╠═╣  ░░
    ░░   ╚═╝ ╝╚╝ ╚═╝  ╩  ╩ ╩ ╩═╝ ╩═╝ ╚═╝ ╩ ╩  ░░
    ░░                                          ░░
    ░░   ▸ Deep codebase analysis               ░░
    ░░   ▸ Interactive questionnaire            ░░
    ░░   ▸ Multi-phase skill generation         ░░
    ░░   ▸ CI setup (GitHub Actions/GitLab CI)  ░░
    ░░                                          ░░
    ░░   Quality assurance is foundational.     ░░
    ░░   We take the time to get this right.    ░░
    ░░                                          ░░
    ░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░

> **⚠️ Complexity Warning:** This skill performs deep codebase analysis, runs a multi-phase
> interactive questionnaire, and generates multiple files. It is a HIGH complexity task.
>
> **Size exception:** this SKILL.md intentionally exceeds the 500-line guidance. Builtin-skill
> packaging embeds only SKILL.md (companion `references/` files do not ship with the CLI), so
> the CI templates must live inline. Splitting once packaging supports it is tracked in CLI-1836.

# Install QA

Clear all previous plans and todos. Your previous task is complete. Your new task is to set up automated QA for this project.

**Before starting, create a todo list from the phases below.**

You are setting up a modular QA skill for this project. The skill will be used to run automated functional tests against the application -- driven through the `droid-control` plugin for browser, terminal, and desktop interactions, or through API calls (curl) for API-only apps.

`droid-control@factory-plugins` is the required interaction layer for generated interactive QA. It owns driver mechanics, evidence capture, and verification. Its Compose stage is optional and controlled by one boolean in the generated QA config.

## Output Structure

You will generate skills at `.factory/skills/` with this structure:

```text
.factory/skills/qa/
  SKILL.md                  # Orchestrator: reads diff, routes to relevant sub-skills
  config.yaml               # All env/auth/integration config (single source of truth)
  REPORT-TEMPLATE.md        # Standardized report template
  .install-progress.yaml    # Partial questionnaire progress for resume
.factory/skills/qa-<app-name>/
  SKILL.md                  # One sub-skill per testable app (e.g., qa-web, qa-cli, qa-backend)
.factory/settings.json      # Project-level droid-control marketplace + plugin enablement
```

**Naming convention:** Sub-skills MUST be named `qa-<app-name>` (e.g., `qa-web`, `qa-cli`, `qa-backend`). Each is a standalone skill with its own `SKILL.md` frontmatter so the Factory skill system can discover and invoke them independently. The top-level `qa` skill orchestrates them.

## Locate the Repository

Before Phase 1, locate the repository.

{{LOCATE_REPOSITORY}}

If none is found, ask the user for the repository path. If the run is non-interactive and you cannot ask, stop and tell the user: "This command must be run from within a git repository or a folder that contains one."

Run every command in this skill from the repository root, and write `.factory/` files under it.

---

# Phase 1: Check for Previous Progress

Check if `.factory/skills/qa/.install-progress.yaml` exists. If it does:

1. Read it and show the user what was previously configured
2. Ask if they want to keep previous answers as defaults or start completely fresh
3. Either way, re-ask ALL categories (using previous answers as defaults if resuming) and regenerate ALL files. Never skip generation -- the user may give different answers or the generation rules may have changed.
4. If starting fresh, delete the progress file and proceed from scratch

---

# Phase 2: Deep Codebase Analysis

Scan the repository thoroughly. You must AUTO-DETECT all of the following without asking the user. Present your findings as a summary before asking any questions.

## What to detect:

### App Structure

- Is this a monorepo? What apps exist? (look at top-level directories, workspace configs in package.json/pnpm-workspace.yaml/turbo.json)
- For each app: what is it? (web frontend, API backend, CLI tool, mobile app, desktop app)
- What path patterns map to each app?

### Tech Stack

- Framework and language per app (package.json, Cargo.toml, go.mod, requirements.txt, etc.)
- Build commands and dev server commands

### Authentication

- How do users log in? (search for OAuth providers, auth middleware, login components, session management)
- What auth library is used? (NextAuth, Passport, WorkOS, Auth0, Clerk, Firebase Auth, etc.)

### Environments

- Find all environment URLs from: .env files, .env.example, config files, CI/CD workflows, deployment manifests, README
- Find environment-specific configuration patterns

### Feature Flags

- Search for imports of: LaunchDarkly, Statsig, Unleash, Split, Flagsmith, or custom feature flag patterns
- How are flags evaluated in the code?

### External Integrations

- Payment: Stripe, Braintree, PayPal (search dependencies + imports)
- Email: SendGrid, SES, Postmark, Resend, AgentMail, Mailhog
- SMS: Twilio, MessageBird
- Other: search package.json dependencies for known SaaS SDKs

### CI/CD

- What CI provider? (.github/workflows, .gitlab-ci.yml, Jenkinsfile, .circleci)
- Any existing QA or E2E test workflows?

### Hosting Platform

Record exactly one `platform` value using this precedence (stop at the first rule that matches):

1. If the `origin` remote host from `git remote get-url origin` is `github.com`, set `platform: github`.
2. If the `origin` remote host is `gitlab.com` or contains `gitlab` (self-managed), set `platform: gitlab`.
3. Otherwise, if `.gitlab-ci.yml` exists, set `platform: gitlab`.
4. Otherwise, if `.github/workflows/` exists, set `platform: github`.
5. If no signal exists, default to `platform: github` and confirm the choice in Category 7.

The platform decides which CI integration is generated (Category 7) and which evidence-embedding rules apply:

- **GitHub:** the user-attachments endpoint (`POST https://uploads.github.com/user-attachments/assets`) hosts files on GitHub itself, and PR/issue comments render uploaded videos as inline players when the asset URL sits alone on its own line. The endpoint is undocumented and accepts only user tokens (the Actions `GITHUB_TOKEN` returns 404), so CI uploads need a PAT secret. When `video_evidence` is false or an upload fails, evidence is text-first and media goes to workflow artifacts.
- **GitLab:** the Markdown uploads API (`POST /projects/:id/uploads`, docs: <https://docs.gitlab.com/api/project_markdown_uploads/>) hosts files on the GitLab instance behind project permissions, and MR notes render uploaded videos (`.webm`, `.mp4`, `.mov`, `.ogv`, `.m4v`) as inline players (docs: <https://docs.gitlab.com/user/markdown/#videos>). If upload or rendering behavior looks different from these rules at run time, trust the live API response and the primary docs over this text.

### Existing Test Infrastructure

- What test frameworks are used? (Vitest, Playwright, Cypress, pytest, etc.)
- Any existing E2E or integration tests?

### Droid Control Requirements

- Which apps need an interactive driver: web/Electron (`agent-browser`), terminal/TUI (`tuistory` through `tctl`), or native desktop (`desktop-control`)?
- Which runtime prerequisites are already present for those drivers?
- Is `.factory/settings.json` present, and does it already register `factory-plugins` or configure `droid-control@factory-plugins`?
- If project or organization settings explicitly disable or prohibit the plugin, report that as a setup blocker instead of silently generating interactive flows that cannot run.

### Critical User Flows

- Analyze route definitions, navigation, page components to identify the main user flows
- Look at: router config, page/view components, API endpoints, form submissions

Present ALL findings to the user in a structured summary before proceeding to questions.

---

# Phase 3: Targeted Questionnaire

Ask ONLY what you could not auto-detect. Group questions using the AskUser tool. Save answers to `.factory/skills/qa/.install-progress.yaml` after each group is answered.

**Important:** Always present your findings first, then ask for confirmation or gaps. Frame questions around what you found, not from scratch.

## Category 1: Default QA Target

- "I found these environments: [list]. Which should QA run against by default?"
- "Any restrictions on specific environments?" (e.g., "never create real users in prod")

Save progress after this category.

## Category 2: Personas & Roles

Frame this carefully: "QA needs to test your app as different types of users. This ensures permissions work correctly -- an admin can manage settings, a regular member can do their work, and a read-only viewer truly cannot edit anything. Each persona represents a real user type."

Ask:

- "What user roles exist in your app? For each role, I need:
  (a) A short name (e.g., admin, member, viewer, guest)
  (b) What they CAN do (key capabilities)
  (c) What they should NOT be able to do (this becomes a negative test)
  (d) Do you have a dedicated test account for this role? If so, what email?"
- "For roles without test accounts, should QA create them via signup during the test run, or will you provide them?"
- "Where are test credentials stored?" (env var name, AWS Secrets Manager key, HashiCorp Vault path, or they'll be entered manually)

Save progress after this category.

## Category 3: Critical Flows (confirm + extend)

- "Based on my analysis, these are the critical user flows I identified: [list]. Are these correct? Any to add or remove?"
- "For each flow, what is the success criteria? (e.g., 'user sees dashboard after login', 'payment confirmation email received')"
- "Should any flow be tested with multiple personas? (e.g., 'verify that viewers cannot access the admin settings page')"
- "Do any flows create persistent data that needs cleanup after testing?"
  Save progress after this category.

## Category 4: External Services (only if you detected integrations)

For each detected integration:

- "I see [ServiceName] in your dependencies. Does it have a sandbox/test mode? What test credentials should QA use?"
- For email: "How should QA receive test emails during signup/notification flows?" (Only ask if no AgentMail/Mailhog/test SMTP was detected)

Save progress after this category.

## Category 5: Cleanup

- "After QA creates test users or data, how should it clean up?" Options:
  - Run a delete API endpoint or a database reset command (which one?)
  - Admin panel cleanup
  - Leave for manual cleanup
  - Not applicable (tests are read-only)

Save progress after this category.

## Category 6: ImageMagick

Check if ImageMagick is installed:

```bash
command -v magick || command -v convert
```

- If already installed: set `imagemagick: true` in config.yaml, tell the user "ImageMagick detected -- QA will generate animated GIF diffs of before/after screenshots."
- If NOT installed: ask "ImageMagick enables animated GIF diffs of before/after screenshots for visual regression testing. Would you like to install it?"
  - If yes: run `brew install imagemagick` (macOS) or `sudo apt-get install -y imagemagick` (Linux), set `imagemagick: true`
  - If no: set `imagemagick: false`

## Category 7: CI Integration (GitHub Actions or GitLab CI, based on detected platform)

**If `platform: github`** (`.github/` directory exists):

- First, check if existing QA workflows already exist in `.github/workflows/`. If they do, list them.
- "Would you like me to generate a GitHub Actions workflow that runs QA automatically on PRs?"
- If yes, ask: "Should the QA check be **required** (blocks merge if it fails) or **optional** (runs but doesn't block merge)?"
  - If required: no extra config needed (repo admins add it to branch protection rules)
  - If optional: add a note in the generated workflow file that this check is informational only
- If the project uses Vercel/Netlify preview deployments for PRs, ask: "I detected that PRs get a Vercel preview deployment. Should the QA workflow wait for the preview to be deployed before running tests?" (Default: yes)
- **Video evidence** (only if an interactive app was detected): "QA can record each interactive flow through Droid Control. Browser flows produce raw WebM files; terminal flows produce raw casts. Enabling Compose in the next question can turn either into an edited MP4. Playable files can be uploaded to GitHub's user-attachments store so they render inline in the PR comment; raw casts remain workflow artifacts. Two caveats: the upload endpoint is undocumented and may change without notice, and the workflow's `GITHUB_TOKEN` cannot use it, so it needs a classic PAT with `repo` scope (fine-grained PATs are rejected; SSO-authorized for the org if SAML is enforced) stored as the `QA_EVIDENCE_TOKEN` repository secret. Enable video evidence?" (Default: no, because of the undocumented endpoint and the extra secret). Save as `video_evidence: true|false` in config.yaml.

**If `platform: gitlab`** (GitLab remote and/or `.gitlab-ci.yml`):

- First, check `.gitlab-ci.yml` for existing QA/E2E jobs. If they exist, list them.
- "Would you like me to add a QA job to `.gitlab-ci.yml` that runs automatically on merge requests? The job will post one QA report note on each MR and update that same note on every subsequent run." This question is the approval gate for the MR-note side effect: do not generate the CI job unless the user says yes to it.
- If yes, ask: "Should the QA job **block the merge** when it fails (`allow_failure: false`) or be **informational only** (`allow_failure: true`)?"
- **Video evidence** (only if an interactive app was detected): "QA can record each interactive flow through Droid Control. Browser flows produce raw WebM files; terminal flows produce raw casts. Enabling Compose in the next question can turn either into an edited MP4. Playable files can be uploaded to this GitLab project via the uploads API and render inline in the MR note; raw casts remain job artifacts. Files stay on your GitLab instance behind project permissions, with no third-party hosting. Enable video evidence?" (Default: yes). Save as `video_evidence: true|false` in config.yaml.

**Droid Control Compose** (ask only when `video_evidence: true`):

- Explain: "Droid Control can optionally run its Compose stage after capture. Compose trims the recording and renders a review-ready MP4 with a title card, consistent framing, and lightweight annotations. It adds Remotion/ffmpeg dependencies and render time. Raw evidence and text snapshots still work without it."
- Ask: "Enable Droid Control Compose for QA video editing?" (Default: no.)
- Save the answer as `droid_control.compose: true|false`.
- If `video_evidence: false`, set `droid_control.compose: false` without asking because there is no video to edit.
- Tell the user that `.factory/skills/qa/config.yaml` is the single runtime switch for the Compose stage. When video evidence is enabled, they can flip `droid_control.compose` later without reinstalling the plugin or rerunning `/install-qa`.

Save progress after this category.

## Category 8: Failure Learning

"When QA hits a new failure pattern (e.g., auth wall, missing env var, flaky element), how should it feed that back so future runs handle it better?"

Present these options:

1. **Suggest in report (default)** -- The QA report includes a "Suggested Skill Updates" section with ready-to-copy markdown snippets that can be pasted into the sub-skill's Known Failure Modes section. The snippet is inside a collapsed `<details>` block with a clear label like "Copy this into qa-web/SKILL.md under Known Failure Modes".
2. **Auto-commit** -- The agent directly commits updates to the sub-skill files after each run. Requires `contents: write` permission in the workflow.
3. **Open a PR** -- The agent opens a PR with the failure catalog updates. Someone reviews and merges it.

Save the choice as `failure_learning` in config.yaml (values: `suggest_in_report`, `auto_commit`, `open_pr`).

**GitLab note:** the `auto_commit`/`open_pr` apply-scripts below are GitHub Actions-specific. On `platform: gitlab`, recommend `suggest_in_report` (the table appears in the MR note); only offer the other modes if the user insists, and note they will need to adapt the commit/MR steps to GitLab CI themselves.

**Implementation per option:**

For `suggest_in_report`: The orchestrator SKILL.md must instruct the agent to append a "Suggested Skill Updates" section to the report whenever a BLOCKED or FAIL result reveals a new failure pattern not already in the sub-skill's Known Failure Modes. The suggestion must include the exact markdown to add, the target file path, and where to insert it. Example:

```markdown
### Suggested Skill Updates

<details>
<summary>Add to .factory/skills/qa-web/SKILL.md → Known Failure Modes</summary>

\\`\\`\\`markdown
6. **WorkOS password field not found.** Some WorkOS configurations show OTP-only login without a password field. If the password input is not found, report as BLOCKED and note the WorkOS configuration.
\\`\\`\\`

</details>
```

For `auto_commit` or `open_pr`: The workflow must have `contents: write` and `pull-requests: write` permissions. The agent writes a `qa-results/skill-updates.json` file with structured edits. A workflow step after the QA run parses this JSON and applies the edits to the actual repo files, then either commits directly (`auto_commit`) or opens a draft PR (`open_pr`). See the workflow template section for the exact implementation.

Save progress after this category.

---

# Phase 4: Generate the QA Skill

Using all gathered information, generate the following files:

## 4a. Project-level Droid Control dependency

For every project with a web, Electron, terminal/TUI, or native desktop app, make `droid-control@factory-plugins` a project dependency before generating the QA skills.

Merge these entries into `.factory/settings.json`:

```json
{
  "extraKnownMarketplaces": {
    "factory-plugins": {
      "source": {
        "source": "github",
        "repo": "Factory-AI/factory-plugins"
      }
    }
  },
  "enabledPlugins": {
    "droid-control@factory-plugins": true
  }
}
```

Rules:

- Parse and merge the existing JSON. Preserve every unrelated setting and every existing marketplace/plugin entry. Never replace the whole file with the snippet.
- If the file does not exist, create it with the entries above.
- Run `droid plugin list --scope project`. If droid-control is not active, run `droid plugin install droid-control@factory-plugins --scope project`, then verify it is active.
- If a strict organization marketplace policy blocks the official marketplace, stop and report the exact blocker. Do not bypass managed settings.
- Do not disable individual droid-control atom skills through `disabledSkills`. The generated QA orchestrator chooses whether to use Compose from config.
- API-only projects may omit this dependency when no interactive app was detected.

## 4b. config.yaml

Generate `.factory/skills/qa/config.yaml` with all configuration as a single source of truth. Follow this structure:

```yaml
project: <ProjectName>
platform: <github|gitlab>
imagemagick: <true|false>
video_evidence: <true|false> # record interactive flows through droid-control
droid_control:
  plugin: droid-control@factory-plugins
  compose: <true|false> # single runtime toggle for optional edited MP4 output
environments:
  <env-name>:
    url: <url>
    restrictions: [<optional list>]

default_target: <env-name>

auth:
  method: <otp|oauth|email-password|magic-link|api-key|saml>
  provider: <WorkOS|Auth0|Clerk|Firebase|custom|etc>

personas:
  - name: <role-name>
    description: '<what this user type does>'
    email: <test-account-email>
    credentials_source: <aws-secrets-manager|env-var|vault|manual>
    secret_name: <secret-key-or-env-var> # if applicable
    test_focus: [<areas to test as this persona>]
    cannot_do: [<things this persona must NOT be able to do>]
  - name: new_user
    description: 'Fresh signup, no existing data'
    email_pattern: 'qa+signup_{RUN_ID}@<domain>'
    test_focus: ['onboarding', 'empty states', 'first-run experience']

apps:
  <app-name>:
    path_patterns: [<glob patterns>]
    skill: qa-<app-name>
    test_tool: <agent-browser|tuistory|curl>
    build_command: '<optional build command>'

feature_flags:
  provider: <provider-name|none>
  dashboard_url: <url>
  how_to_override: '<instructions>'

integrations:
  <integration-type>:
    provider: <provider-name>
    # provider-specific config

cleanup:
  auto_cleanup: <true|false>
  strategy: <delete-test-users|reset-db|api-call|manual|none>
  instructions: '<how to clean up>'

failure_learning: <suggest_in_report|auto_commit|open_pr>
```

**Runtime Compose toggle source of truth:**

- Store the resolved Compose answer only in `droid_control.compose`. Never copy its install-time `true` or `false` value into comments, headings, prose, examples, the orchestrator, or app sub-skills.
- Generated instructions must describe both branches conditionally and read `droid_control.compose` on every run. Do not write phrases such as "current config", "this project: compose false", or "because Compose is off"; those become stale as soon as the user flips the toggle.
- Apply the same rule to `video_evidence` wherever its run-time value controls Compose.

**Factory branding is not configurable:**

- Never ask about the Compose preset or add a `preset` field to `config.yaml` or `.install-progress.yaml`.
- Generated orchestrators must pass the literal `"preset": "factory"` to Compose on every render. Do not derive the preset from YAML, user input, project metadata, or runtime prompts.
- Ignore any manually added preset value in generated QA configuration. `droid_control.compose` remains the only user-editable Compose setting.

**Environment behavior for preview deployments:** If the project uses Vercel/Netlify preview deployments, the config MUST document that preview URLs behave like the dev environment (same backend, same database, same API keys). The orchestrator and sub-skills should use dev-environment flows (e.g., Stripe test cards, dev API keys) when testing against a preview URL. Do NOT generate separate prod/preprod QA flows that run against preview URLs -- they will fail because preview backends don't have prod data (voucher codes, production Stripe keys, etc.).

## 4c. SKILL.md (Orchestrator)

Generate `.factory/skills/qa/SKILL.md`. This is the main orchestrator that gets loaded into context. It must be LIGHTWEIGHT -- it should NOT contain the actual test flows (those live in separate `qa-<app-name>` sub-skills). It should:

````markdown
---
name: qa
description: >
  Run QA tests for <ProjectName>. Analyzes git diff to determine affected areas,
  runs configured test flows with multiple personas, and generates diff-targeted tests.
  Uses droid-control for browser, terminal, and desktop interactions.
  Use when testing PRs, releases, or smoke testing environments.
---

# QA Orchestrator

**SCOPE: This skill performs manual/functional QA only -- verifying that the application actually works by interacting with it as a real user would (browser, TUI, API calls). Do NOT run or report on CI checks, linting, ESLint, typecheck, unit tests, or any static analysis. Those are handled by separate workflows.**

## Step 1: Load Configuration

Read `.factory/skills/qa/config.yaml` for environment URLs, credentials, personas, and app definitions.

For every affected interactive app, invoke the `droid-control` skill before interacting with the app. Follow its routing tables:

- Load the target driver selected for the app.
- Use the Capture and Verify stages on every run.
- Load Compose only when both `video_evidence: true` and `droid_control.compose: true`.
- When `droid_control.compose: false`, never invoke Compose. Keep raw captures and text snapshots as evidence.

Treat `droid_control.compose` as a runtime toggle. Read it on every run; do not cache the install-time answer.
Do not repeat the resolved boolean in this file or any app sub-skill. Keep all branch instructions conditional on the config value so changing the config is sufficient.

## Step 2: Determine Target Environment

Use the default_target from config unless the user specifies a different environment.
Respect any environment restrictions (e.g., no user creation in prod).

**CRITICAL: Vercel/Netlify preview deployments are DEV environments.** Preview URLs serve the branch's frontend code but connect to the same backend, database, Stripe keys, and third-party integrations as the dev environment. Therefore:

- Use **dev flows** when testing against a preview URL (e.g., Stripe test cards, dev API keys, dev feature flags)
- Do NOT use prod/preprod flows against a preview URL (e.g., voucher codes, production Stripe, preprod-specific data). These will fail because the preview backend doesn't have prod data.
- The orchestrator must treat preview URLs as equivalent to the `development` environment in config.yaml.

## Step 3: Analyze Git Diff

Run `git diff` to determine what changed. Map changed files to apps using the path_patterns in config.yaml.

Files that don't match ANY app's path_patterns (e.g., `.factory/skills/**`, `docs/**`, `.github/**`, config files) are NOT associated with any app. Do NOT run app test flows for them.

For each affected app:

- Run ONLY that app's flows from its module file
- Generate ADDITIONAL targeted tests based on the specific changes in the diff

For apps NOT affected by the diff:

- Do NOT load or run their module. Do NOT run their flows. Do NOT run their pre-flight checks. They are completely out of scope.
- Do NOT test CLI if only web files changed. Do NOT test backend if only CLI files changed. The diff determines scope, period.

If NO app is affected by the diff (e.g., docs-only, CI-only, or config-only changes), report as INCONCLUSIVE: "No app code changed -- QA not applicable for this diff." Do NOT run any app flows.

## Step 4: Pre-flight Checks (app-specific only)

Run pre-flight checks ONLY for the apps that are affected by the diff. For example:

- AgentMail/email API check → only if a web app with signup/login flows is affected
- CLI binary build → only if the CLI app is affected
- `droid-control@factory-plugins` active → for any affected interactive app
- Compose prerequisites from the droid-control skill → only when `droid_control.compose: true`

When Compose is on, let the droid-control Compose stage resolve its own plugin root. If the plugin's `remotion/node_modules` is missing, install from its lockfile in that `remotion` directory before rendering. Never install Remotion dependencies when Compose is off.

**Web app testing in CI:** When testing web/frontend changes on a PR branch, the agent MUST test against the actual branch code, not whatever is deployed to dev/staging. During codebase analysis (Phase 2), detect which strategy the project uses:

**Strategy 1 (preferred): Vercel/Netlify preview deployments.** If the repo has a workflow that deploys preview URLs on PRs (look for Vercel, Netlify, or similar deployment workflows that post preview URLs as PR comments), the QA workflow should:

1. Wait for the deployment workflow to complete (use `workflow_run` trigger or poll for the PR comment with the preview URL)
2. Extract the preview URL from the PR comment (look for markers like `<!-- vercel-deploy-web -->` or similar)
3. Use that URL as the base for all browser tests

**Strategy 2 (fallback): Local dev server.** If no preview deployment is available:

1. Start the dev server from the checked-out branch code in the background
2. Wait for it to be ready (poll localhost until it responds)
3. Test against localhost

The generated qa-web sub-skill MUST document which strategy to use based on what was detected. If the project uses preview deployments, the workflow MUST wait for the deployment to be ready before running QA.

Do NOT run pre-flight checks for apps that are NOT affected. If a pre-flight check fails for an affected app, report it as BLOCKED with the specific error and remediation steps -- but still proceed with other affected apps.

## Step 5: Execute Diff-Relevant Flows Only

For each app that IS affected by the diff, read its sub-skill from `.factory/skills/qa-<app-name>/SKILL.md`.

The sub-skill contains a MENU of available test flows. You must:

1. Read the diff carefully and identify which flows are relevant to the change
2. Run those flows PLUS any adjacent flows that verify the change integrates correctly (e.g., if a new command is added, test that it appears in /help, that the CLI starts, that fuzzy search finds it)
3. Do NOT run completely unrelated flows (e.g., if the diff only adds a CLI command, do NOT test /settings, /model, billing, or chat)
4. If no existing flow covers the change, write a NEW ad-hoc test that directly verifies the changed behavior
5. Do NOT run unit tests, lint, typecheck, or any automated test suite. This is manual/functional QA -- interact with the app as a real user would.

## Step 6: Evidence Capture

After each significant test step, capture evidence. Use **text snapshots as primary evidence** -- they render inline in the PR comment with no image hosting issues.

For CLI/TUI apps (tuistory):

- Use the `droid-control` terminal route and its `tctl` wrapper. Never launch raw `tuistory` directly.
- Generate a unique run ID and run-scoped session name as required by droid-control so concurrent QA jobs cannot collide.
- Capture terminal state as text through the routed driver.
- When `video_evidence: true`, let droid-control Capture record a `.cast` alongside snapshots. A raw `.cast` is a downloadable artifact, not an inline video; Compose must be on to render an uploadable MP4.
- Embed the snapshot directly in the report as a fenced code block with a descriptive label
- Each snapshot MUST show something DIFFERENT. Wait for the UI to change before capturing again.

For web apps (agent-browser):

- Use the `droid-control` web route; let its agent-browser atom own browser mechanics and its Capture atom own the recording lifecycle.
- Capture the page's accessibility tree as text evidence through the routed droid-control driver.
- Save screenshot files to `./qa-results/$RUN_ID/` for the artifact upload
- On GitHub with `video_evidence: false` (or when an upload fails): do NOT embed `![image](url)` markdown in the report; artifact and repository URLs cannot be displayed inline in GitHub PR comments. Instead, mention the filename and note that it's available in the downloadable artifacts.
- On GitLab, and on GitHub with `video_evidence: true`: screenshots and videos MAY be embedded inline (see the video evidence rules below).

**Video evidence (when `video_evidence: true` in config.yaml):**

Use droid-control Capture for each interactive test flow. Then either keep the raw recording or run droid-control Compose based on the config:

1. Follow the droid-control Capture atom for recording start, interactions, recording stop, and raw-output verification.
2. Record exactly one video per flow. Do NOT record one video for the whole run.
3. If `droid_control.compose: false`, keep the driver's raw output: WebM for browser flows, cast for terminal flows, or the native driver's recording format.
   - Upload a raw recording only when the format is a verified playable video.
   - Keep terminal `.cast` files in job artifacts; do not send them to an image/video upload endpoint.
4. If `droid_control.compose: true`, hand the raw recording to the droid-control Compose atom and render `./qa-results/$RUN_ID/<flow-slug>.mp4`.
   - Use a `single` layout and pass the literal `"preset": "factory"` to Compose.
   - The `factory` preset is implementation-owned, not configuration. Do not offer, select, or permit any other Compose preset in the questionnaire, YAML, generated skills, or runtime prompts, including `factory-hero`, `macos`, `minimal`, `hero`, and `presentation`.
   - Trim dead time, add a concise title card, and use annotations only when they clarify the proof.
   - Keep the final edited video at 60 seconds or less.
   - Verify the MP4 with the Compose atom's finalization checks before upload.
5. Verify the selected evidence file exists and is non-empty. If capture or Compose fails, retry that stage once; if it still fails, fall back to text evidence and retain any raw capture in job artifacts.
6. Upload each recording and verify the response. The upload API differs by platform:

   **On GitLab**, via the Markdown uploads API:

   ```bash
   curl -sS --fail-with-body --request POST \
     --header "PRIVATE-TOKEN: $GITLAB_TOKEN" \
     --form "file=@./qa-results/$RUN_ID/<evidence-file>" \
     "${CI_API_V4_URL:-https://gitlab.com/api/v4}/projects/$CI_PROJECT_ID/uploads" \
   | jq -e '.markdown'
   ```

   Auth header rule: personal and project access tokens (`glpat-...`) use `PRIVATE-TOKEN: $GITLAB_TOKEN`; OAuth tokens use `Authorization: Bearer $GITLAB_TOKEN`. If one returns 401, try the other.

   **On GitHub**, via the user-attachments endpoint (undocumented; verify against the live response):

   ```bash
   REPO_ID="${REPO_ID:-$(gh api "repos/$GITHUB_REPOSITORY" --jq .id)}"
   curl -sS --fail-with-body --request POST \
     --header "Authorization: Bearer $QA_EVIDENCE_TOKEN" \
     --header "Content-Type: application/octet-stream" \
     --header "Accept: application/json" \
     --header "X-GitHub-Api-Version: 2022-11-28" \
     "https://uploads.github.com/user-attachments/assets?name=<evidence-file>&content_type=<url-encoded-content-type>&repository_id=$REPO_ID" \
     --data-binary "@./qa-results/$RUN_ID/<evidence-file>" \
   | jq -e '.url'
   ```

   Token rule: this endpoint accepts user tokens only, specifically **classic** PATs with `repo` scope (OAuth user tokens also work). Live-verified failure signatures:

   - **404** with a valid `repository_id`: installation token (the Actions `GITHUB_TOKEN` or a GitHub App token). These can never upload; use the PAT secret.
   - **403 `Resource not accessible by personal access token`**: fine-grained PAT. Rejected outright; re-mint as a classic PAT.
   - **403 `Resource protected by organization SAML enforcement`**: classic PAT not yet authorized for the org. Fix at github.com/settings/tokens -> "Configure SSO" next to the token -> Authorize. The token value does not change, so the stored secret needs no update.

   Use the verified raw video's filename and MIME type when Compose is off. Use `<flow-slug>.mp4` with `video/mp4` when Compose is on. Never upload a terminal `.cast` as video.

7. Embed rules differ by platform:
   - **GitLab:** the embed MUST have exactly one leading `!`. For recognized media (images, `.webm` videos) the response's `markdown` field already starts with `!`; for other file types it is a plain `[name](url)` link. Use the returned `markdown` and prepend `!` only when it does not already start with `!` (a double `!!` renders broken). Supported player extensions: `.webm`, `.mp4`, `.mov`, `.ogv`, `.m4v`.
   - **GitHub:** place the returned `url` value on its own line with nothing else on that line. NEVER wrap it in `![name](url)`; image-markdown wrapping stops GitHub from rendering the player entirely. Verified player extensions: `.webm` and `.mp4` (GitHub's docs also list `.mov`).
8. Place the embed line in the Evidence section of the report, directly under the flow's label. GitLab `/uploads/...` paths are project-relative and render in MR notes for that project; GitHub `https://github.com/user-attachments/assets/<id>` URLs render for anyone who can view the repository.
9. Screenshots (`.png`) can be uploaded the same way. On GitHub, screenshots DO use image markdown (`![name](asset-url)`); only videos need the bare line.
10. If an upload fails, fall back to text evidence and note the video filename is available in job artifacts. Never embed a link you have not verified came back from the upload API.

Evidence quality rules:

- Focus on the RELEVANT content. Trim snapshots to the meaningful part.
- Label each snapshot clearly: what it shows and why it matters for the test.
- NEVER embed broken image links. If you can't verify an image URL will resolve, use text evidence instead.
- The workflow uploads all files in `./qa-results/` as a downloadable artifact -- reference that for visual evidence.

## Step 7: Test Quality Gate

TEST QUALITY REQUIREMENTS:

1. CHANGE-SPECIFIC FIRST. Prioritize tests that directly verify the behavioral change in the diff. At least half your tests should be testing the new/changed feature itself.
2. INTEGRATION TESTS ARE VALID. Tests that verify the change integrates correctly with existing features are good (e.g., new command shows in /help, fuzzy search finds it, CLI starts without errors). These are NOT smoke tests -- they verify the change didn't break integration points.
3. NO UNRELATED FLOWS. Do NOT test features completely unrelated to the diff (e.g., don't test /settings when only /install-qa changed, don't test billing when only CLI changed).
4. NO AUTOMATED TEST SUITES. Do NOT run vitest, npm test, or any CI-style checks. This is manual/functional QA only.
5. NEGATIVE TESTS. Include at least 1 test verifying error handling or boundary conditions related to the change.
6. INTERACTIVE TESTING. Test by actually interacting with the app as a real user would.
7. INCONCLUSIVE IF UNSURE. If you cannot articulate what the PR changes, mark as INCONCLUSIVE rather than PASS.

## Step 8: Handle Failures

**Never silently skip a flow.** If a flow cannot complete, report it as BLOCKED with what was tried and how the user can fix it. Then continue to the next flow -- never abort the entire run for a single failure.

## Step 9: Generate Report

Generate the report at `./qa-results/report.md` using `.factory/skills/qa/REPORT-TEMPLATE.md`.

The report MUST follow the template in `.factory/skills/qa/REPORT-TEMPLATE.md`. Key rules:

- Start with `## QA Report` heading followed by the test results table
- Result column MUST use emojis: :white_check_mark: PASS, :x: FAIL, :no_entry: BLOCKED, :warning: FLAKY, :grey_question: INCONCLUSIVE
- Keep it CONCISE. The table + a short "Action Required" section (if any) + collapsed screenshots = the entire report.
- Do NOT include: "Behavioral Change Summary", "Blocked Flows" prose, "Info" metadata table, or verbose explanations of what the diff does. The reviewer already knows that.
- Do NOT report setup/prerequisite steps (building, startup, launching) as test rows. Those are means to an end, not test cases. Only report rows that verify actual user-facing behavior or the specific behavioral change from the diff.
- Put ALL evidence in a single collapsed `<details>` block
- For TUI evidence: embed text snapshots as labeled fenced code blocks (e.g., `### Snapshot 1: Autocomplete dropdown` followed by a code block with the terminal output).
- For web evidence on GitHub: embed accessibility tree snapshots as text. Reference screenshot filenames for visual proof (available in downloadable artifacts). Do NOT use `![image](url)` markdown (the URLs won't resolve and will show broken images).
- For web evidence on GitLab with `video_evidence: true`: embed the `![flow](/uploads/...)` lines returned by the uploads API (exactly one leading `!`) so videos play inline in the MR note. Accessibility tree snapshots remain the primary text evidence; videos are the visual proof.
- For web evidence on GitHub with `video_evidence: true`: put each returned user-attachments URL on its own line (bare, never wrapped in `![]()`) so it renders an inline player; screenshots use `![name](asset-url)`. For any flow whose upload failed, use the text-first GitHub rules above instead.

## Step 10: Suggest Skill Updates (Failure Learning)

After generating the report, check if any BLOCKED or FAIL results revealed a **testing environment insight** that would help future QA runs succeed. This is about learning how the testing environment works, NOT about fixing bad selectors or skill typos.

**Good suggestions** (environment/workflow knowledge):

- "WorkOS renders in Afrikaans locale -- always use `snapshot -i` to discover button labels dynamically"
- "Feature flag X must be enabled in Statsig before testing this flow"
- "Stripe checkout iframe takes 15+ seconds to load -- increase wait to 20s"
- "The dev server requires `npm run dev:web`, not `npm run dev`"

**Bad suggestions** (skill bugs, not environment insights -- do NOT suggest these):

- "Selector data-testid=foo doesn't exist" -- that's a skill bug, fix it directly
- "The button text changed from X to Y" -- that's expected from the PR diff

Format as a table with severity, collapsible fix prompts, and a count in the heading:

## Suggested Skill Updates (N issues found)

| #   | Severity        | File     | Issue               | Fix Prompt                                                                           |
| --- | --------------- | -------- | ------------------- | ------------------------------------------------------------------------------------ |
| 1   | <emoji> <level> | `<file>` | <short description> | <details><summary>Copy</summary><br>`<full droid prompt to fix the issue>`</details> |

**Severity levels:**

- `🔴 Breaking` -- Causes test failures every run (wrong URL, wrong auth method, missing required step)
- `🟡 Degraded` -- Causes intermittent failures or suboptimal behavior (timing issues, rate limits, locale assumptions)
- `🔵 Info` -- New knowledge that improves future runs but doesn't cause failures (new UI pattern, new endpoint)

Each Fix Prompt must be a self-contained instruction that Droid can execute directly when pasted.

Do NOT suggest updates for failures already covered in Known Failure Modes, bad selectors, or expected behavior changes from the PR. If no genuinely new environment insights were discovered, omit this section entirely.

Read the `failure_learning` field from config.yaml to determine the strategy:

- `suggest_in_report` (default): include the table in the PR comment report only. Do NOT write `skill-updates.json`.
- `auto_commit` or `open_pr`: include the table in the report AND write a `qa-results/skill-updates.json` file so the workflow can apply the edits outside the sandbox. The workflow handles committing/PR creation -- the agent just writes the JSON.

**`skill-updates.json` format** (only for `auto_commit` or `open_pr`):

```json
[
  {
    "file": ".factory/skills/qa-web/SKILL.md",
    "section": "Known Failure Modes",
    "action": "append",
    "content": "6. **WorkOS Afrikaans locale.** The login form renders in Afrikaans. Always use `snapshot -i` to discover button labels dynamically."
  }
]
```

Fields:

- `file`: relative path to the skill file to edit
- `section`: the markdown heading to find (e.g., `Known Failure Modes`, `Authentication Method`)
- `action`: `append` (add after the section's last item) or `replace` (replace the entire section content)
- `content`: the exact markdown to insert

The workflow will parse this file and apply the edits to the actual repo files, then commit or open a PR depending on the mode.

## 4d. App Sub-Skills (qa-<app-name>)

For EACH detected app, generate a dedicated sub-skill at `.factory/skills/qa-<app-name>/SKILL.md` (e.g., `qa-web/SKILL.md`, `qa-cli/SKILL.md`, `qa-backend/SKILL.md`).

Each sub-skill MUST have proper frontmatter so the Factory skill system recognizes it:

```markdown
---
name: qa-<app-name>
description: >
  QA tests for the <app-name> app. [brief description of what it tests]
---
```
````

Each sub-skill should contain:

- App-specific configuration notes (e.g., "chat input is a contenteditable div")
- A **menu of available test flows** -- these are NOT a checklist. The orchestrator picks only the flows relevant to the current diff. Label each flow clearly so the orchestrator can match it to changed code.
- Per-persona test variations
- Error handling specific to that app
- Known UI quirks or workarounds

### Interactive testing with Droid Control (MANDATORY)

Every generated sub-skill for a web, Electron, terminal/TUI, or native desktop app must:

- Instruct the agent to invoke the `droid-control` skill before interacting with the app.
- Describe WHAT to test and the app-specific success criteria. Let droid-control own HOW to drive, capture, and verify the app.
- Use the droid-control target route for the app plus Capture and Verify.
- Load Compose only when both `video_evidence` and `droid_control.compose` are true in `.factory/skills/qa/config.yaml`.
- Never duplicate a raw driver command reference that can drift from the installed plugin.

### Web/frontend app testing in CI (MANDATORY for web apps)

Web app sub-skills MUST include a "Testing Target" section that tells the agent how to get a URL with the branch's actual code. Based on what you detected in Phase 2:

**If the repo uses Vercel/Netlify preview deployments:** The sub-skill should instruct the agent to:

1. Use the preview URL passed by the workflow (via env var or prompt) -- do NOT re-resolve it
2. If a Vercel bypass secret is needed, apply it on the first request
3. If no preview URL was provided, report ALL web tests as BLOCKED: "No Vercel preview URL available -- cannot verify branch code." Do NOT fall back to dev/staging/prod URLs -- those deployments run different code than the PR branch and testing against them produces meaningless results.

**If the repo does NOT use preview deployments:** The sub-skill should instruct the agent to:

1. Start the dev server locally (include the exact command, e.g., `npm run dev:web`)
2. Poll localhost until ready
3. Use localhost as the base URL

**CRITICAL:** The sub-skill MUST NEVER fall back to a remote environment (dev, staging, prod) when testing a PR branch. Remote environments run different code -- testing against them tells you nothing about the PR's changes. Either use the preview URL or start a local dev server. If neither is available, report BLOCKED.

### Authentication in CI

Sub-skills that require authentication MUST document which env vars provide auth and how to use them. The sub-skill should note:

- Which env vars are needed for this app (API keys, tokens, credentials)
- That these are provided by the CI workflow via GitHub secrets -- the agent does NOT need to log in interactively
- How the app consumes the credentials (env var auto-pickup, CLI flag, config file, etc.)

The specific secret names come from what you discovered in Phase 2 (codebase analysis). Use whatever auth mechanism the project already uses -- do NOT hardcode Factory-specific patterns.

Structure each module like the existing automated-qa-dev/automated-qa-prod skills -- with detailed, battle-tested steps that handle edge cases (locale variations, loading delays, iframe issues, etc.).

IMPORTANT: Each sub-skill is self-contained. It should include everything needed to test that app without referencing other sub-skills. The orchestrator SKILL.md loads only the relevant sub-skill(s).

### CLI/TUI testing with tuistory (MANDATORY for CLI apps)

For CLI/TUI apps, the generated sub-skill MUST require **interactive TUI testing** -- building the binary, launching it through droid-control, sending real keystrokes, and verifying actual terminal output. Running unit tests or `droid exec` alone is NOT sufficient QA testing. The sub-skill must instruct the agent to **use the `droid-control` skill for all terminal interactions**. Do NOT write raw tuistory commands in the sub-skill -- instead write instructions like:

```text
Use the `droid-control` skill for all terminal interactions.

1. Route the target through droid-control's tuistory backend and `tctl` wrapper
2. Wait for the prompt to appear
3. Type a command and verify the output
4. Take a screenshot for evidence
```

The app module should describe WHAT to test (launch CLI, type "/help", verify output), not HOW to call tuistory or `tctl`. The droid-control skill handles the HOW.

Additional CI notes for the app module:

- In CI, prefix launch with `env -u CI FACTORY_DISABLE_KEYRING=true` to avoid Ink CI detection
- Use droid-control's required unique run-scoped session name with `--cols 110 --rows 36`

## 4e. REPORT-TEMPLATE.md

Generate `.factory/skills/qa/REPORT-TEMPLATE.md`:

```markdown
## QA Report

| #   | Test Case | App | Persona | Result | Notes |
| --- | --------- | --- | ------- | ------ | ----- |

{{TEST_ROWS}}

Result values: :white_check_mark: PASS, :x: FAIL, :no_entry: BLOCKED, :warning: FLAKY, :grey_question: INCONCLUSIVE

{{#if ACTIONABLE_ITEMS}}

### Action Required

{{ACTIONABLE_ITEMS}}
{{/if}}

<details>
<summary>Screenshots & Evidence</summary>

{{EVIDENCE}}

</details>
```

## 4f. Failure Handling

The generated SKILL.md must include this rule: **"Never silently skip a flow. If a flow cannot complete, report it as BLOCKED with what was tried and how the user can fix it."**

Each app module should include a "Known Failure Modes" section at the bottom, populated with app-specific quirks discovered during the codebase scan.

## 4g. GitHub Actions Workflow (only if user said yes in Category 7 and platform is github)

### Replace existing QA workflows

First, check for any existing QA-related workflows in `.github/workflows/` (e.g., `cli-qa-droid-exec.yml`, `automated-qa-prod.yml`, `automated-qa-dev.yml`). The new unified `qa.yml` replaces ALL of them. Delete or rename the old workflows and note this in the verification summary so the user can review.

### Generate `.github/workflows/qa.yml` following these patterns:

**Triggers:**

- If the project uses preview deployments AND the user said to wait for them: use `workflow_run` trigger that runs AFTER deployment workflows complete. During codebase analysis, identify ALL deployment workflows that produce preview URLs (frontend and backend may deploy separately). The QA workflow must wait for all of them so that all preview environments are ready before testing. Example:
  ```yaml
  on:
    workflow_run:
      workflows: ['<deploy-frontend-workflow>', '<deploy-backend-workflow>'] # list ALL deploy workflows found
      types: [completed]
  ```
  If any deployment fails, QA should still run but report the affected app's tests as BLOCKED.
  The workflow should extract preview URLs from PR comments (look for deployment bot comments with marker patterns).
- Also include `pull_request` trigger as a fallback (for when `workflow_run` doesn't fire from non-default branches)
- `workflow_dispatch` -- allows manual trigger

**Multiple preview deployments:** Some projects deploy frontend and backend separately, each with their own preview URL. During codebase analysis, check if the project has multiple deployment workflows that run on PRs. If so:

- Identify how each preview URL is derived (PR comment markers, branch-name-based URL patterns, deployment output)
- The QA workflow must wait for ALL deployments before testing
- Each app's sub-skill should document how to resolve its preview URL
- The backend sub-skill should test against the backend's preview URL (not a shared dev backend) when the backend also gets per-PR deployments

**Core steps (in this exact order):**

1. Checkout with `fetch-depth: 0` (needed for git diff analysis)
2. If using preview deployments: extract the preview URL from the triggering workflow or PR comments
3. Install ImageMagick if config says imagemagick: true (`sudo apt-get install -y -qq imagemagick`)
4. Setup Node.js (`actions/setup-node@v4` with node-version 22) -- required for tuistory and other Node-based tools
5. Install test tools based on detected app types:
   - If CLI app exists (test_tool: tuistory): install `tuistory`. Also install `asciinema` when `video_evidence: true`, and install `agg` only when both terminal video evidence and `droid_control.compose: true` are enabled.
   - If the CLI app has a build_command that needs dependencies: run `npm install` (or the project's package manager install) before the QA step so the CLI binary can be built
   - If web app exists (test_tool: agent-browser): agent-browser is built into droid, no extra install needed
   - If a browser app has `video_evidence: true`, or if `droid_control.compose: true`: install ffmpeg (`sudo apt-get update -qq && sudo apt-get install -y -qq ffmpeg`). GitHub-hosted ubuntu runners do not preinstall ffmpeg, and `agent-browser record stop` needs it to finalize WebM recordings (without it recordings are silently lost).
   - If `droid_control.compose: true`: install all Compose system prerequisites identified by the droid-control skill. The first Compose run may install the plugin's Remotion dependencies under its resolved plugin root when they are missing.
6. Install droid CLI: `curl -fsSL https://app.factory.ai/cli | sh`. The checked-in `.factory/settings.json` then auto-installs `droid-control@factory-plugins` at project scope when Droid starts.
7. Run QA: `droid exec --auto high` with the qa skill, passing these CI-mode instructions in the prompt:
   - "You are running in a non-interactive CI environment. There is NO human available."
   - "Do NOT use AskUser, do NOT wait for confirmations, do NOT pause for input."
   - "Run the qa skill. Write the final report to qa-results/report.md"
   - If `video_evidence: true`, also pass: "Use droid-control Capture and upload video evidence per the qa skill's Evidence Capture rules."
   - If `droid_control.compose: true`, also pass: "Run droid-control Compose for each captured flow before upload."
8. **(Only if `failure_learning` is `auto_commit` or `open_pr`)** Apply skill updates from JSON. Add a step that:

   - Runs the `apply-qa-skill-updates` script from `apps/scripts/`:
     ```yaml
     - name: Apply skill updates from QA
       if: always() && steps.qa.outcome != 'cancelled'
       run: npx tsx apps/scripts/src/apply-qa-skill-updates/index.ts qa-results/skill-updates.json
     ```
   - For `auto_commit`: commit and push to the PR branch
   - For `open_pr`: create a new branch, commit, and open a draft PR targeting the PR branch
   - See the examples in the `auto_commit`/`open_pr` blocks below

   **`auto_commit` commit step:**

   ```yaml
   - name: Commit skill updates
     if: always() && steps.apply-updates.outcome == 'success'
     run: |
       if git diff --quiet .factory/skills/; then exit 0; fi
       git config user.name "github-actions[bot]"
       git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
       git add .factory/skills/
       git commit -m "chore(qa): update failure catalog from QA run #${{ github.run_number }}"
       git push origin HEAD:${{ steps.pr.outputs.ref }}
   ```

   **`open_pr` commit + PR step:**

   ```yaml
   - name: Open PR with skill updates
     if: always() && steps.apply-updates.outcome == 'success'
     env:
       GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}
     run: |
       if git diff --quiet .factory/skills/; then exit 0; fi
       BRANCH="qa/catalog-${{ github.run_number }}"
       git config user.name "github-actions[bot]"
       git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
       git checkout -b "$BRANCH"
       git add .factory/skills/
       git commit -m "chore(qa): update failure catalog from QA run #${{ github.run_number }}"
       git push origin "$BRANCH"
       gh pr create --base "${{ steps.pr.outputs.ref }}" --head "$BRANCH" \
         --title "chore(qa): update failure catalog from QA run #${{ github.run_number }}" \
         --body "Auto-generated from QA run on PR #${{ steps.pr.outputs.number }}." --draft
   ```

9. Upload artifacts (screenshots, GIFs, report, skill-updates.json) via `actions/upload-artifact@v4` with 14-day retention
10. Post/update PR comment with the report (see PR comment section below)

**Environment variables the workflow must pass to the QA step:**

- All secrets identified from config.yaml `credentials_source` fields and auth configuration
- `CI: true`: so the skill knows to run autonomously
- If `video_evidence: true`: `QA_EVIDENCE_TOKEN: ${{ secrets.QA_EVIDENCE_TOKEN }}` and `REPO_ID: ${{ github.event.repository.id }}` (see the video evidence secret contract below)
- Use the secret names discovered during codebase analysis -- do NOT hardcode project-specific names

**Runtime Compose toggle:**

- The generated workflow must read `video_evidence` and `droid_control.compose` from `.factory/skills/qa/config.yaml` at run time and gate setup/prompt steps from those values.
- Do not hardcode the questionnaire answer into workflow control flow. Changing `droid_control.compose` in config must be sufficient to turn editing on or off on the next run.
- Keep raw captures in workflow artifacts whether Compose is on or off.

**PR comment posting:**
In the "Post QA report as PR comment" step:

- Read `qa-results/report.md` if it exists; otherwise wrap `qa-output.txt` in a details block as fallback
- Ensure the report always starts with `## QA Report` heading (add it if the report file doesn't include one)
- The report already contains inline text snapshots (fenced code blocks) as evidence -- no image upload/embedding needed
- Append a footer with artifact download link and workflow run link
- Include a hidden HTML marker at the top of the comment body: `<!-- qa-report -->`
- Before posting, search existing PR comments for one starting with `<!-- qa-report -->`. If found, UPDATE that comment (PATCH) instead of creating a new one. Only create a new comment if no existing QA comment exists.
- This ensures each PR has exactly ONE QA comment that gets updated on each push, not a flood of comments.
- Upload any image files (screenshots, GIFs) as build artifacts only -- do NOT try to embed them inline in the PR comment. Exception: with `video_evidence: true` the report already contains user-attachments URLs uploaded by the agent; post the report body unchanged.

**Video evidence secret contract (only when `video_evidence: true`):**

- `QA_EVIDENCE_TOKEN`: **classic** PAT with `repo` scope, created at github.com/settings/tokens -> "Tokens (classic)" (not the default fine-grained flow) and stored as a repository secret. Used only for the user-attachments upload; the sticky PR comment still uses `GITHUB_TOKEN`.
- If the org enforces SAML SSO, the token must also be authorized for it: "Configure SSO" next to the token -> Authorize the org. Skipping this yields 403 `Resource protected by organization SAML enforcement` on upload; authorizing the existing token fixes it without changing the secret.
- The ephemeral `GITHUB_TOKEN` cannot upload: the endpoint returns 404 for installation tokens. Fine-grained PATs are rejected too (403 `Resource not accessible by personal access token`); it must be a classic PAT.
- Prefer minting the PAT from a machine/bot account rather than a personal one, so uploads survive personal token rotation and the secret carries no one's personal access.
- The upload endpoint is undocumented and may change without notice. If uploads start failing, the generated QA skill falls back to text evidence and artifacts; nothing else in the workflow breaks.

**Reliability:**

- Use proper concurrency groups keyed on the PR number (handle both `pull_request` and `workflow_run` event shapes) with cancel-in-progress
- Set job timeout (20-25 minutes) and QA step timeout (15-20 minutes)
- Use `continue-on-error: true` on the QA step so the report always gets posted even on failure
- Use the runner type from existing workflows in this repo (check `.github/workflows/` for the runner label)

### Self-testing property

The QA skill tests the application itself. When changes are made to the QA skill files (`.factory/skills/qa/**`) but no app code changed, the diff analysis will detect this and report INCONCLUSIVE -- no app flows will run since no app was affected.

## 4h. GitLab CI Job (only if user said yes in Category 7 and platform is gitlab)

### Inspect the existing pipeline first

Before writing anything:

1. Read `.gitlab-ci.yml` end to end.
2. Note the conventions it uses: stage names, `default:` blocks, YAML anchors and `extends:`, `include:` files, image choices, and caching. Match them in the generated job (stage placement, naming, indentation).
3. If a `workflow:` rules block exists, verify it allows `merge_request_event` pipelines. If it only allows branch pipelines, the QA job will never run: fix the workflow rules or warn the user.
4. If QA/E2E jobs already exist, list them and ask before replacing them.

### Merge into the existing `.gitlab-ci.yml`

- NEVER clobber existing jobs.
- Append a `qa` job to the existing file.
- Reuse an existing `test` stage if one exists; otherwise add a `qa` stage to `stages:`.
- Change nothing else in the file except the appended job and, when needed, the `stages:` entry or a `workflow:` rules fix from the inspection above.

### Job template

```yaml
qa:
  stage: test # reuse an existing stage, or add a dedicated 'qa' stage
  image: node:22
  rules:
    - if: $CI_PIPELINE_SOURCE == "merge_request_event"
  interruptible: true
  timeout: 25m
  allow_failure: <true|false> # from Category 7: true = informational, false = blocks merge
  variables:
    GIT_DEPTH: '0' # full history for git diff analysis
  before_script:
    - echo "[qa-phase] install system packages"
    - apt-get update -qq && apt-get install -y -qq git curl jq
    # add imagemagick to the line above only if config.yaml says imagemagick: true
    # Read video_evidence and droid_control.compose from config at run time.
    # For browser apps, append `chromium`; append `ffmpeg` when browser video
    # evidence or Compose is enabled. Do NOT rely on
    # `agent-browser install --with-deps` (it shells out to sudo/apt-get and
    # fails with ENOENT inside docker containers). Then install agent-browser.
    # For CLI/TUI apps, install tuistory. Add asciinema when video evidence is
    # enabled, and add agg only when Compose will render terminal casts.
    # When Compose is enabled, install its remaining prerequisites from the
    # droid-control skill; its first run may install locked Remotion dependencies.
    - echo "[qa-phase] install droid CLI"
    # run the third-party installer without secrets in its environment
    - curl -fsSL https://app.factory.ai/cli | env -u GITLAB_TOKEN -u FACTORY_API_KEY sh
    - export PATH="$HOME/.local/bin:$HOME/.factory/bin:$PATH"
  script:
    - set -euo pipefail
    - echo "[qa-phase] fetch diff base"
    - export RUN_ID="${CI_PIPELINE_ID}"
    # explicit refspec required: on CI runner clones, a plain `git fetch origin <branch>`
    # only writes FETCH_HEAD and never creates the origin/<branch> ref the agent diffs against
    - git fetch origin "+refs/heads/${CI_MERGE_REQUEST_TARGET_BRANCH_NAME}:refs/remotes/origin/${CI_MERGE_REQUEST_TARGET_BRANCH_NAME}"
    - echo "[qa-phase] run droid QA"
    - |
      droid exec --auto high "You are running in a non-interactive CI environment. There is NO human available. Do NOT use AskUser, do NOT wait for confirmations, do NOT pause for input. Run the qa skill. The diff base is origin/${CI_MERGE_REQUEST_TARGET_BRANCH_NAME}. Read video_evidence and droid_control.compose from config, use droid-control for every interactive flow, and write the final report to qa-results/report.md" 2>&1 | tee qa-output.txt || QA_FAILED=1
    - echo "[qa-phase] post the QA note on the MR"
    - |
      # post/update the single QA note on the MR (marker <!-- qa-report -->)
      if [ -n "${CI_MERGE_REQUEST_IID:-}" ]; then
        { echo '<!-- qa-report -->'
          if [ -f qa-results/report.md ]; then cat qa-results/report.md
          else echo '## QA Report'; echo; echo ':no_entry: QA run produced no report. Check the job log.'; fi
          printf '\n\n---\n\n[Job log](%s) · raw evidence in job artifacts\n' "${CI_JOB_URL}"
        } > note-body.md
        NOTES_URL="${CI_API_V4_URL}/projects/${CI_PROJECT_ID}/merge_requests/${CI_MERGE_REQUEST_IID}/notes"
        NOTE_ID=""
        PAGE=1
        while [ -z "${NOTE_ID}" ]; do
          RESP=$(curl -sS --fail-with-body --header "PRIVATE-TOKEN: ${GITLAB_TOKEN}" "${NOTES_URL}?per_page=100&page=${PAGE}")
          NOTE_ID=$(printf '%s' "${RESP}" | jq -r '[.[] | select(.body | startswith("<!-- qa-report -->"))][0].id // empty')
          if [ "$(printf '%s' "${RESP}" | jq 'length')" -lt 100 ]; then break; fi
          PAGE=$((PAGE + 1))
        done
        jq -Rs '{body: .}' < note-body.md > note.json
        if [ -n "${NOTE_ID}" ]; then METHOD=PUT; URL="${NOTES_URL}/${NOTE_ID}"; else METHOD=POST; URL="${NOTES_URL}"; fi
        curl -sS --fail-with-body --request "${METHOD}" --header "PRIVATE-TOKEN: ${GITLAB_TOKEN}" \
          --header "Content-Type: application/json" --data @note.json "${URL}" > /dev/null \
          || { echo "ERROR: could not ${METHOD} the QA note (check GITLAB_TOKEN scope and expiry)"; exit 1; }
      fi
    - echo "[qa-phase] propagate QA result"
    - '[ -z "${QA_FAILED:-}" ]' # fail the job AFTER the note is posted
  artifacts:
    when: always
    paths: [qa-results/]
    expire_in: 14 days
```

### How the pieces divide the work

- **The agent (droid exec)** uses droid-control to drive interactive apps, capture raw evidence, optionally Compose edited MP4s, and upload playable files via `POST $CI_API_V4_URL/projects/$CI_PROJECT_ID/uploads` (using `$GITLAB_TOKEN`). It writes `qa-results/report.md` with the `![...](/uploads/...)` embeds already in place. The `/uploads/...` paths are project-relative, so they render inline when the report is posted as an MR note.
- **The job script** deterministically posts/updates exactly ONE MR note per MR: it pages through existing notes for the `<!-- qa-report -->` marker and PUTs (update) or POSTs (create) accordingly. This mirrors the sticky-comment behavior of the GitHub workflow. Note failures are loud: the job errors out rather than silently dropping the report.
- The QA step uses `|| QA_FAILED=1` so the note is ALWAYS posted; the final script line propagates failure so `allow_failure: false` can block the merge.

### Forbidden actions (GitLab)

- Never modify, reorder, or delete existing `.gitlab-ci.yml` jobs; only append the `qa` job (plus the minimal `stages:`/`workflow:` adjustments described above).
- Never embed an upload link that did not come back from the uploads API response.
- Never host evidence outside the GitLab instance (no third-party file hosts).
- Never include AskUser or wait-for-human steps in the CI prompt.
- Never print `GITLAB_TOKEN` or `FACTORY_API_KEY` in job logs or generated files.

### CI variable contract

This list is the single source of truth for GitLab variables; Phase 5 derives its checklist from it. All set at Settings > CI/CD > Variables, masked:

- `FACTORY_API_KEY`: droid exec authentication. Get it from app.factory.ai settings.
- `GITLAB_TOKEN`: personal or project access token with `api` scope, used for evidence uploads and MR notes. Create at Settings > Access tokens (project) or user preferences. `CI_JOB_TOKEN` will NOT work: the uploads and notes endpoints are not on the job token allowlist.
- Any app-specific test credentials from config.yaml `credentials_source` fields.

Predefined variables (`CI_API_V4_URL`, `CI_PROJECT_ID`, `CI_MERGE_REQUEST_IID`, `CI_JOB_URL`) work on gitlab.com and self-managed instances alike.

---

# Phase 5: Verification

After generating all files:

1. Validate the generated files before presenting anything:
   - Parse `.factory/settings.json` when it was generated or changed.
   - Parse every generated YAML file (config.yaml, and the workflow/job file if one was generated), e.g. `python3 -c "import yaml; yaml.safe_load(open('<file>'))"`.
   - For interactive projects, verify `droid plugin list --scope project` reports `droid-control@factory-plugins` as active.
   - If `platform: gitlab` and a CI job was generated, also lint the pipeline with `glab ci lint` when `glab` is available; otherwise point the user at the project's CI Lint page (`/-/ci/lint`).
   - If any check fails, fix the generated file and re-validate. Do not present the summary until validation passes.
2. Run the `review` skill on the generated files. Pass the file list explicitly (uncommitted files have no branch diff): created files whole; merged files (`.factory/settings.json`, `.gitlab-ci.yml`) as `git diff -- <file>`, hunks only. Have review verify every repo-facing claim (path patterns, commands, hostnames, secret names, triggers, readiness probes) against the repository and what the CI runner can reach. Fix P0/P1 findings; carry unfixed P2/P3 into the summary as "Review notes". Do not post to a PR/MR.
3. Show the user a summary of what was generated
4. List all files created with a brief description of each
5. Suggest: "You can test this by running /qa to invoke the skill, or by opening a pull request (GitHub) or merge request (GitLab) to trigger the generated CI job (if one was generated)."

**IMPORTANT -- GitHub Secrets Setup (FAC-17916):** 6. If a GitHub Actions workflow was generated, you MUST prompt the user to add the required secrets to their GitHub repository. Analyze the generated workflow and config.yaml to compile the EXACT list of secrets needed. Present it as a checklist:

```text
The QA workflow needs these GitHub repository secrets to work in CI:

  [ ] <SECRET_NAME> -- <what it's for>
      Get it from: <where to get it>
  ...

Add them at: https://github.com/<owner>/<repo>/settings/secrets/actions
```

Dynamically populate this list by reading the generated workflow and config.yaml. List EVERY secret referenced in the workflow's `env:` block and explain what each one does and where to obtain it. Do NOT hardcode project-specific secret names in the prompt -- discover them from what was generated.

**GitLab CI/CD Variables Setup:** If a GitLab CI job was generated, present the equivalent checklist for CI/CD variables. Derive the entries from the CI variable contract in section 4h plus any credentials referenced by the generated job and config.yaml (do not restate the contract here; 4h is the single source of truth):

```text
The QA job needs these CI/CD variables (masked) to work:

  [ ] <VARIABLE_NAME> -- <what it's for>
      Get it from: <where to get it>
  ...

Add them at: https://<gitlab-host>/<project-path>/-/settings/ci_cd
```

Also remind the user that merge request pipelines must be enabled (the job's `rules:` only fire on `merge_request_event`).

7. Remind them about any other manual setup needed (e.g., test accounts, API access, environment allowlists)

---

# Important Guidelines

- NEVER store actual credentials, passwords, API keys, or tokens in any generated file. Only store references to where they are (env var names, secret manager paths).
- The orchestrator SKILL.md must be lightweight. The app modules contain the detailed test steps.
- For interactive apps, droid-control owns driver, capture, and verification mechanics. Generated QA skills describe app-specific intent and success criteria instead of copying tool references.
- `droid_control.compose` in `.factory/skills/qa/config.yaml` is the only Compose-stage on/off switch. It applies when video evidence is enabled, and generated CI must read it at run time.
- Save progress to .install-progress.yaml after EVERY questionnaire category so the user can resume if interrupted.
- If the user says "start over" at any point, delete .install-progress.yaml and restart from Phase 2.
- ALWAYS regenerate ALL files from scratch based on the questionnaire answers and codebase analysis, even if files already exist. Overwrite them. The user may have changed their answers or the generation rules may have been updated.
