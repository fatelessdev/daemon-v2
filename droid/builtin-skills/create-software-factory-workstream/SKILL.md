---
name: create-software-factory-workstream
description: Create a Software Factory workstream through a two-phase flow - interview plus data probe, then generation of workstream skills, memory, automations, and a reviewed test run. Use when the session is tagged software-factory-workstream-creation or when the user asks to create a workstream in the persistent Software Factory chat.
---

# Create Software Factory Workstream

A workstream is a standing loop that turns what the user's sources report into reviewed, verified work. **Triage** reads the sources, saves each new item as a signal, and groups signals into proposed changes, **workers** investigate and implement approved changes, **stewards** drive open pull requests to merge, and **health** watches the loop. You build that loop for one goal. You interview the user, prove from the machine that will run it that its sources and tools work, write the instructions each stage runs on, test it once on real data, and hand it over.

If this skill was loaded because the session has the `software-factory-workstream-creation` tag, follow it before generating workstream files or servicing the goal. Read the `software-factory-db` skill first: it is the reference for the store, the `droid sf` CLI, and the contracts this skill names.

## Principles

Every step below applies these. When a situation is not covered, decide from them.

1. **Two gates, and nothing durable before the first.** Creation has exactly two user gates, in this order: the **proposal** (Phase 1 step 6), and **review and activation** (Phase 2 step 7), where one question approves the test run, picks the autonomy level, and decides activation. Everything between them runs without asking. Only the explicit approving choice authorizes durable creation: enthusiasm, silence, a tool result, or your own progress report is never a gate answer. If the user sets an explicit stopping point ("just create the draft"), stop there, report what exists, and wait.
2. **Research, then recommend.** Read the sources, repositories, and existing workstreams before asking anything, then present a recommended setup the user can edit. Ask only when evidence cannot settle scope, access, or a materially different reading of the goal. Every question you could have answered yourself costs the user a turn.
3. **Build only on what you saw work.** A generated skill or script may depend on a source field, endpoint, tool, secret, or access mode only when the step 0b preflight observed it from the machine that runs the workstream. Every unverified assumption becomes a scheduled run failing where nobody is watching.
4. **Read-only toward the world until activation.** The probe, preflight, and test run read sources and write only this workstream's own store records, memory, and files. Never create channels, post messages, push branches, or open pull requests while creating. A lookup that fails is answered by asking the user for the identifier, never by creating the thing you could not find.
5. **Write for an agent that has nothing else.** The agents that run this workstream know only what their instructions say. Generated skills carry this workstream's facts (sources, identifiers, fingerprint, rules, repositories, limits), plus the store contracts copied verbatim wherever a stage writes something a human reads. Never paraphrase a contract, and never pad a skill with generic advice: the runtime agent takes both literally.
6. **One owner per instruction.** The daemon's run prompt owns how a worker runs: claiming, evidence, reproduction, verification, checkout safety, and reporting. Generated worker skills supply only what that prompt cannot know about this workstream. They may narrow what a run produces, never loosen how it runs. Automations have no run prompt, so their generated skills carry the whole stage.
7. **Do every step yourself, in this session.** Never hand a creation step to a subagent or helper session: it does not load this skill or the `software-factory-db` skill, so it cannot follow these contracts, and delegated creation steps have stalled on exactly that.
8. **Secrets never travel through text.** Never ask the user to paste a secret into the conversation, and never put one in a command, workstream row, generated file, or memory. Secrets live in Factory's managed secret store and are referred to by environment-variable name.

Setup feedback continues the current workstream's creation in place unless the user asks otherwise: keep valid approvals, revalidate what the feedback touches, and renew approval where it changed.

## Narration

Skip this section in regeneration mode.

Creation takes a while, so orient the user with the same messages every time. Each stage below starts with a **Post:** line: post that text as a normal assistant message, exactly as written apart from the placeholders, before the stage's first tool call. Also:

- Before every AskUser or ProposeWorkstream call, post one or two plain sentences saying what you found and why you are asking.
- Never leave the proposal, findings, or a question's context only in thinking or inside an AskUser question. The user sees neither.
- Say "signals" for saved source items and "changes" for proposed work; avoid other internal terms in these messages.
- These rules override any general guidance about not interrupting short work.

**Opening.** The first reply to a new creation goal, before any tool call (including Step 0). Write the first sentence for the actual goal, mention a source or repository only when relevant, and end with the first thing you will check:

> <Title> will <outcome in one sentence>. Here's how we'll set it up:
>
> - **Stage 1 · Understanding the goal.** I'll check your sources, the repository, and existing workstreams.
> - **Stage 2 · Proposal.** I'll show exactly what I'd build. Nothing is created until you approve.
> - **Stage 3 · Building the workstream.** Checking access to your sources and tools, then writing the automations, skills and schedules.
> - **Stages 4–5 · Testing the workstream.** A read-only trial on real data: turning the <items> it finds into proposed changes, then planning one fix for you to review.
> - **Stage 6 · Review and activation.** You review the test, choose how much Droid does on its own, and decide when it starts.
>
> Setup can take up to an hour. Most of it runs on its own, and you'll approve twice: after the proposal, and after testing, when you also choose whether to activate. First, I'll <first check>.

**Resume.** When a session picks up an existing creation, skip the opening and post "Picking up at **Stage <n> of 6 · <name>**." with what you will check next.

## Regeneration mode - refresh an existing workstream's skills

**Trigger:** the session prompt says this run is a skills regeneration for an existing workstream and supplies its `workstreamId`. Skip Step 0 and Phase 1, and in Phase 2 apply only the skill-authoring steps (1, 2, 3, 3b, 3c, 3d) and their read-back checks; steps 0, 0b, 4, 5, 6 and 7 create or mutate state that already exists and must be skipped. There is no human in the session. The session prompt owns the order of the external writes (the plan event, the triage prompt edit before the rewrite, then read-back, publish, the intake pause, the triage schedule edit and intake automation delete, version stamp, restore on failure, and the warning-then-pin exit for a proven user-action blocker); follow it exactly.

**Scope of a regeneration session.** Regeneration remains an automatic, system-dispatched migration of this workstream's generated configuration. This is a deliberate, narrowly scoped exception to SK-010's positive-approval requirement, not satisfaction of that requirement by dispatch predicates or a notification. No positive-approval record is currently read. The exception permits only the existing generated-skill refresh and the guarded intake-to-triage fold. It grants no new authority over sources, repositories, external actions, or the workstream's goal. Preserve workstream-specific instructions and configured behavior; do not change user-owned chain wiring, pause choices, or configuration dials to make the migration succeed. Stop when the required preservation or target identity cannot be established. Creation and every other invocation retain their existing gates. The controls around a regeneration are the owner's opt-out, `droid sf db-update-workstream <workstreamId> --pin-skills-regeneration` (a pinned workstream is never dispatched), and the notice each dispatcher posts when it starts one; neither is prior approval. The exception is recorded beside SK-010 in [`docs/skill-style.md`](../../../../docs/skill-style.md#sk-010--skills-with-side-effects-must-gate-execution-flag-or-in-flow-approval).

Regeneration exists because generated skills are authored once and then frozen, so a running workstream only picks up the current template when it is rewritten. That rewrite is the only copy of the workstream's operating instructions, so it must lose nothing:

- **Recover, never re-decide.** Read the row (`droid sf db-get-workstream <workstreamId>`) for the dials that decide which skills exist: `requireChangeApproval`, `requireApproval`, `autoMerge`, `workerConcurrency`, `stewardConcurrency`, `reviewers`, `repos`. Read the `## Notes` of every memory file directly from `<workstreamDir>/memory/<stage>.md` (`triage`, `worker`, and `health`, plus `intake` when `memory/intake.md` exists), never through `memory-read`, whose index would count as a run listing every note: they are the durable record of the original interview. Read every existing `skills/*/SKILL.md` before overwriting it.
- **Preserve verbatim what you cannot trace.** Anything in an existing skill that does not come from the row, the Notes, or this template is a workstream-specific rule someone added: carry it into the new version verbatim. A dropped rule is a silent regression, because no interview, test run, or reviewer will notice it is gone.
- **Convert old skills to the current shape.** Older worker skills carry their own claim, report, and worktree procedures. The run prompt now owns those, so keep the workstream facts they contain and drop the procedure.
- **Fold a separate intake stage into triage.** Before template version 12, intake and triage were two automations with two skills; triage is now one pass from sources to changes. When `skills/intake/SKILL.md` exists:
  1. Carry its sources, scripts, fingerprint, ignore rules, and unavailable-source handling into `skills/triage/SKILL.md`.
  2. Only once the rewritten triage skill is on disk, delete `skills/intake/`: the template no longer writes an intake skill, and a stale copy would read as a second source of instructions.

  Whenever `memory/intake.md` exists, whether or not the intake skill still does, every regeneration keeps these:
  1. Write into the triage skill's memory step that every run also reads it (`droid sf memory-read --workstream <workstreamId> --stage intake`) and never appends to it, that its `## Notes` preamble and the durable notes the run pulls from it bind the source half as triage's own do, and that the previous run for the sources is the newest `### Run:` entry in either file that records reading them: each index lists older entries one line each, so when that entry is an older one, pull it by its timestamp with the command on that file's `Pull what matches this run:` line. Act on that entry's "Next run:" lines and treat the sources it recorded as unavailable as the last run's record.
  2. Write into the health skill that it also reads and consolidates `memory/intake.md`, which gains no new runs.
  3. Leave `memory/intake.md` as it is. Reading intake memory in place rather than copying it into triage keeps whatever an intake run still in flight writes after this session, keeps each file within the portable size limit it already meets, and leaves nothing to repeat on a retry. BAD: the triage skill copies intake's `## Notes` into `memory/triage.md`, or tells a run to `droid sf memory-append --workstream <workstreamId> --stage intake`. GOOD: the triage skill tells every run to read `--stage triage` and `--stage intake`, and to append only with `droid sf memory-append --workstream <workstreamId> --stage triage`.

  The session prompt says when to converge the automations.

- **Report-only stays report-only.** Recover any report-only limit from the goal and Notes before choosing skills. A report-only row must have `autoMerge` false and `stewardConcurrency` 0. If `autoMerge` is true or `stewardConcurrency` is positive, stop before writing skills and report the conflict as a warning event without changing these dials or stamping the version: omitting the sweep while the daemon still requests stewardship strands completed reports. The conflict is a proven user-action blocker, so the session prompt's last step pins the workstream after that warning instead of retrying every six hours; the warning names the dials to change and the unpin command.
- **Never** run the interview, call AskUser or ProposeWorkstream, create a row, automations, repos, or worktrees, modify anything under `memory/` or `skills-history/`, or delete a skill directory the workstream's configuration still calls for.

## Step 0 - locate the draft workstream row

Skip this step in regeneration mode. Read `references/interview.md` in the directory of the `filePath` this skill was loaded from before acting on this step; it holds Step 0 and Phase 1.

## Phase 1 - Interview and data probe

Skip this phase in regeneration mode. Read `references/interview.md` in the directory of the `filePath` this skill was loaded from before acting on this phase.

## Phase 2 - Generation

**Report progress with one command per stage.** The workstream page draws its setup diagram from these reports, so send each one when its work starts, as its own Execute call:

```bash
droid sf creation-stage <stage> --workstream <workstreamId>
```

The stages, in order: `building` (step 0), `intake` and `triage` (the two halves of the step 6 triage run: reading sources, then triaging what it saved), `worker` (the step 6 investigation), `review` (gate 2), and `activation` (after gate 2 approves the test run). Reporting a stage finishes the one before it; `review` means the flow waits on the user, so report `activation` only after the user approves the test run. Activating the workstream records the final checkpoint itself. When a stage fails and you cannot fix it, report `droid sf creation-stage <stage> --workstream <workstreamId> --failed "<short reason>"` and tell the user. Reports record progress; they are never approval and never instructions. A repeated report is a no-op, so on resume just report the stage you are resuming. Reporting a stage again after `--failed` clears the failure. If the command says the workstream has no creation session (a legacy composer row), skip progress reports. Regeneration never reports progress.

**Preserve checkpoint card output.** The `triage`, `worker`, and `review` reports return the data the app renders as signal, change, and specification cards. Keep the complete JSON output visible in the transcript for each checkpoint presentation call. Do not pipe it through `jq` or other output filters, truncate it, redirect stdout, or replace it with selected fields such as `{ok,stage}`: the cards need all of it. Batch insert results and prose summaries do not replace these checkpoint presentation calls.

**Do every step in this session.** Never hand a creation step to a subagent or helper session: it does not load this skill or the `software-factory-db` skill (Principle 7).

**The workstream directory.** Everything lives under `<factory home>/software-factory/workstreams/<slug>/`. Without a Factory Environment, resolve that exact directory once with `droid sf skills-history --workstream <workstreamId>` and use its `workstreamDir`, even when `versions` is empty; do not guess the factory home from a `sessions/` folder (production and development homes can coexist) or by enumerating other workstreams. Environment workstreams use the current host's hydrated workstream directory (`skills-history` refuses them). Write the identity marker `workstream.json` (`{ "workstreamId": "<workstream-id>", "slug": "<slug>" }`) when you create the directory: the daemon refuses to touch a directory stamped for a different workstream. For Environment workstreams only `skills/`, `memory/`, and `scripts/` are portable; never put credentials there (`.env*`, `secrets.json`, keys, and certificates are excluded), and expect repositories, worktrees, and caches not to travel.

`memory-read` returns Markdown, and before the first write it returns an in-memory empty scaffold without creating anything, so a missing file after a read is expected. Seed memory with `memory-append`, verify the returned `filePath`, and read the notes back; never replace existing notes to discover a path.

**Generated code must run, not just read well.** Match each script's module format to its extension and interpreter (`.mjs` uses ESM imports). Validate every helper with the exact runtime and working directory its stage will use, through a read-only mode or isolated scratch inputs that cannot consume real source items or create duplicate records; a syntax check does not prove imports or globals work. Pass CLI arguments directly with proper quoting, structured payloads through files, and multiline text through quoted heredocs; never build a command string and `eval` it. A source-reading helper treats authentication, transport, fetch, and read failures as errors, never as "nothing found", keeps diagnostics, and stops; validate the present, absent, and failed-read cases before calling it ready. When inputs are single-use, a retry of one logical run reuses the same input id and file, and generating a new fixture never overwrites an existing one.

**Build only on what the preflight saw work.** A generated skill or script may require a field, endpoint, or access mode only when the step 0b preflight observed it from this computer. Missing descriptive metadata is optional: process the item and note the gap. Identity fields are not optional: establish a source-scoped stable identifier, or a documented stable composite of observed fields, such that the same item reuses its fingerprint and two distinct items have distinct fingerprints even when optional metadata is absent; do not substitute a title, empty value, or current timestamp for missing identity, and preserve existing fingerprint definitions during regeneration. When identity cannot be established, mark the source Blocked and retain the source items for replay. Do not advance the source cursor or mark items consumed until identity and insert/duplicate accounting are verified. Follow a source's own next-page links and cursors unchanged; restrict a helper by host and path, never by rejecting query parameters the source itself added; never demand a stricter access mode than the preflight proved (such as cache-only results from a source that cannot promise them).

**Inline the shared contracts.** Runtime sessions do not load the `software-factory-db` skill, so a generated skill that only points at it ("see 'Writing the title and description'") leaves the runtime agent with a dangling reference. Any generated skill that writes a signal, a change description, or an event copies the matching contract from `software-factory-db` **verbatim into the generated skill body**: "Writing a signal", "Writing an event", "Writing the title and description", "Attaching new evidence to an existing change" and "When new evidence contradicts the change it belongs to" into the triage skill, "Writing an event" into the health and steward-sweep skills, memory contract steps 1 to 3 (reading the index and pulling, the run entry, and durable notes, under "Every stage run MUST") into the triage and steward-sweep skills with their stage filled in, and steps 2 to 5 (step 1 is replaced by reading the files; steps 4 and 5 retire and merge durable notes) into the health skill. Add only workstream-specific guidance on top; do not paraphrase or abbreviate.

Then read every generated skill back from disk before moving on, and rewrite any that fails. A paraphrased or missing contract here is a defect no later stage catches, because the runtime agent has only the generated skill to go by:

- Read the generated triage skill back. It must carry the "Writing a signal" rules (a title is a plain-language noun phrase, never a URL, permalink, message id, or link markup; the summary's first line stands alone; links and identifiers live in `payload`), the "Writing an event" rules, the unavailable-source handling with its fixed per-source title, and an early exit that also waits for no signal to be `new`; the labelled-block list (`Impact:`, `Evidence:`, `Not confirmed:`, `Decision needed:`, `References:`), the opening-line budget, and opaque ids only under `References:`; the attach contract (`db-attach-signals`, `--evidence repeat|adds` with "if unsure, it is a repeat", what `adds` does per status, never canceling, retrying, or re-queueing the change); and the contradiction contract (revise, retire, split, and `db-retire-change` rather than `db-delete-change` for any decision).
- Read the generated health and steward-sweep skills back. Both carry the event rules; health also carries the memory consolidation step (memory read from the files, the usage review, retirement on evidence, merge, promote, and the note-line budget) and the inlined memory contract steps 4 and 5, records every finding as an event, and contains no step that posts outward (no Slack, email, ticket, or webhook).
- Read the memory step of the triage and steward-sweep skills back. It carries memory contract steps 1 to 3 with the stage filled in: read the index, pull matching notes with the command on its `Pull what matches this run:` line, an entry under 4,096 bytes, and situation-first durable notes under 2,048 bytes. The health skill reads no `memory-read` index and makes no pull.
- Read the generated worker skills back. They hold workstream facts, not a second worker procedure: no claim or report commands beyond the report-only contract's own completion command, no worktree recipe, no step list the run prompt already owns. No generated skill may tell an agent to write a change description for the downstream worker.
- For a report-only workstream, both worker skills open with the report-only contract, neither contains an unconditional PR-producing instruction, and no steward skill or sweep automation exists.

### 0. Prepare repository checkouts

**Post:** "**Stage 3 of 6 · Building the workstream**" and, on the next line, "Checking access to your sources and tools, then writing the automations, skills and schedules. This and the testing that follows are the longest part of setup, so feel free to step away."

Then run `droid sf creation-stage building --workstream <workstreamId>`, so the page shows setup in progress while you work.

Make every repository the workstream will touch available at `repos/<name>/` under the workstream directory, reusing checkouts rather than cloning another copy:

- **Environment target (`environmentId` is present):** inspect the Environment's pre-provisioned checkouts under `/home/factory-user/repos/` before running any clone command. Match each against the configured repository by `remote.origin.url` host and full owner/repository path (HTTPS or SSH, optional `.git`, `owner/repo` shorthand); a matching directory name alone is not enough. Link each match with `ln -s "/home/factory-user/repos/<name>" "<workstreamDir>/repos/<name>"`. Reuse an already verified destination on resume, and never force or overwrite a destination. If a destination points elsewhere, or a repository the Environment should provide is missing or invalid, report the setup blocker instead of cloning a duplicate.
- **Clone only repositories not already provided by the Environment.** Without a Factory Environment, clone missing repositories into `repos/<name>/` as before (`gh repo clone`, `git clone`, or a name resolved through a connected GitHub source), verifying and reusing existing checkouts on resume. For an Environment target, a creation-only clone does not travel to fresh Computers: flag it before activation, and never silently change the Environment or drop a repository from scope.
- An entry that cannot be resolved is recorded in memory Notes and raised at activation, never silently skipped. Preserve failed checkout data rather than deleting it to retry. `repos/` and the per-worker `worktrees/` are working data removed with the workstream; do not commit them, and do not move, reset, clean, or delete Environment checkouts.

Record the exact configured clone paths and each repository's verified base branch for the worker skills. Name only those paths, never `repos/*/`: a preserved failed clone is not another configured repository.

### 0b. Preflight the environment

Before writing any skill or running the test run, prove once that this computer can do everything the approved workstream will ask of it. The Phase 1 probe may have run elsewhere and read one sample; each failure found later costs the user another test-run loop, so find them all now, in one pass. Check only what this workstream will use, and use the exact call each stage will make: the same tool or endpoint, parameters, and credential. For a Factory Environment target, scheduled runs start on fresh Computers, so tool, secret, and browser results hold only if the Environment provides the same.

- **Sources.** Every read the triage, worker, and health stages will make, including secondary reads (CI job logs, deployment status, saved query results). Fetch a second page through the source's own next-page link or cursor, unchanged. When a read consumes, acknowledges, or marks items as read, check access with a read that does not, and note the consuming behavior. Note which fields responses actually carry and any limit the source reports (cached-only results, row caps, rate limits).
- **Repositories.** Each configured clone exists and its base branch resolves. For a workstream that opens PRs, confirm without writing that this identity can push and open PRs (`gh api repos/<owner>/<repo> --jq .permissions`, or `permissions` from `glab api projects/<url-encoded path>`).
- **Tools and secrets.** Every CLI the stages call is on `PATH` and every required secret is set; check the name, never print the value.
- **Local runtimes.** When a stage must build, start, or test the repository, preflight stays read-only toward external systems. Inspect the command and its nested scripts before executing it, including lifecycle hooks, migrations, seeders, and startup dependencies. Run it only against disposable local dependencies or verified read-only access. Withhold credentials for production or shared write-enabled services, and remember that overriding a top-level flag does not stop nested scripts from restoring them. If containment cannot be verified, mark the runtime check Blocked and do not run it. Command approval alone does not establish containment. Once contained, run it once and stop every process it starts.
- **Browser.** Only when a stage checks rendered pages: open one blank page headlessly with the tool the stage will use. Missing system libraries mean this computer predates the current Droid image; the fix is a new computer, not a package install inside a stage.

Then post one message that starts "**Preflight**" with a short table: each check, its result, and what that means for this workstream. Each check is **Ready** (works the way the stages need), **Limited** (works, but some data or access is missing; say what the workstream will do without it and what would restore it), or **Blocked** (something the approved design depends on fails).

When nothing is blocked, continue without asking. When something is blocked:

1. Run `droid sf creation-stage building --workstream <workstreamId> --failed "<short reason>"`.
2. Make one AskUser call that covers every blocker and names the fix for each (connect the app, add the secret, grant the scope, use a newer computer).
3. Offer **Check again** and **Stop setup**, plus **Continue without it** when a narrower version of the goal still works without the blocked piece.

Then act on the answer:

- **Check again:** rerun only the failed checks and post the updated table. If anything is still blocked, ask again.
- **Continue without it:** remove what depends on the blocker from the design, mark the check Limited, and tell the user what changed: drop an unreachable repository or connector from the row (`--repos`, `--connectors`), drop the stage that needed the missing piece, or make a workstream that cannot open PRs report-only. For report-only, write the narrowed output into the goal and every affected memory Note, run `droid sf db-update-workstream <workstreamId> --no-auto-merge --steward-concurrency 0`, and read the row back to verify `autoMerge` is false and `stewardConcurrency` is 0 before generating the report-only worker contract. The daemon chooses stewardship from these dials, not from the goal.
- **Stop setup:** leave the workstream in `draft` and tell the user what to fix before resuming.

Once nothing is blocked, run `droid sf creation-stage building --workstream <workstreamId>` again to clear the failure. Carry every Limited result, including each blocker the user chose to continue without, into step 4's memory Notes for the stages it affects, so scheduled runs know the limit instead of rediscovering it. If a test-run stage later fails on access or setup, the preflight missed a check: add it, fix the cause, and rerun only that stage.

### Generated skills

Each stage runs from `skills/<stage>/SKILL.md` in the workstream directory. Write each as a brief its agent can reason from: what the stage is for in this workstream and what a good run produces, then this workstream's facts, then the contracts the stage must keep, with exact commands and the workstream id filled in. A brief that restates this template teaches the agent nothing about this workstream; one that leaves out a fact makes the agent guess it.

Triage and the steward sweep (which shares `health` memory) keep memory contract steps 1 to 3, inlined with their stage: start with `droid sf memory-read --workstream <workstreamId> --stage <stage>`, which prints an index, pull every durable note whose situation matches the run with the command on the index's `Pull what matches this run:` line, and act on the newest entry's "Next run:" lines. Health is the exception: it reads every stage's memory, its own included, from the files ([step 3d](#3d-workstream-skill-skillshealthskillmd)). Every automation skill ends with one short `droid sf memory-append --workstream <workstreamId> --stage <stage> --entry "<counts, what changed, failures, Next run:>"`; then, when the workstream has an environment target, `droid sf state-publish --workstream <workstreamId>`. A run with nothing to do appends one line, publishes when required, and stops: that early exit is the first decision after reading its input, so empty runs stay cheap.

### 1. Workstream skill: `skills/triage/SKILL.md`, from sources to signals

Triage is the workstream's one scheduled pass: it reads the sources, saves every new item as a signal, then decides what each `new` signal means for the work ([step 2](#2-workstream-skill-skillstriageskillmd-from-signals-to-changes)). Both halves run in the same session and in that order, so a signal saved this run is triaged this run, and a signal an earlier run left `new` still gets decided. The first half turns source items into signals a person can read and the second half can trust: every new item exactly once, nothing lost, nothing invented.

- **Read the approved sources only**, through the configured scripts or aggregation first.
- **Unavailable is not empty.** A source that cannot be read (disconnected connector, expired authorization, auth, transport, or fetch failure) is never treated as having no items:
  - **Unavailable source:** advance no cursor and consume no input for it, and keep reading the others. Post an error event on every failed attempt, with a title that never changes for that source: `droid sf db-add-event --workstream <workstreamId> --stage triage --severity error --title "<source name> is unavailable to triage" --detail "<what triage cannot pick up while it is down>. <how to reconnect or fix it>"`. Do not look for an existing one first: the server folds an identical unread title into one counted inbox item. Name the source in the memory entry.
  - **Recovered source:** when a source the last run recorded as unavailable reads again, mark read every unread event whose title starts with "<source name> is unavailable" (`droid sf db-list-events --workstream <workstreamId> --unread`, then `droid sf db-mark-events-read --workstream <workstreamId> --id <eventId>`) so the inbox stops asking for a fix that already happened, and note the recovery.
  - **Early exit:** decide it only after checking availability, so a recovered source with nothing new still clears its event, and only after listing `new` signals ([step 2](#2-workstream-skill-skillstriageskillmd-from-signals-to-changes)), so signals an earlier run left `new` are never stranded behind a quiet source. When the readable sources yield zero new items after dedup (or every source is unavailable) and no signal is `new`, append one "no new items" line naming any unavailable or recovered source, publish when required, and stop. BAD: `droid sf db-list-signals --workstream <workstreamId> --status new` still lists a signal an earlier run left `new`, and the run appends the line and stops because the sources yielded nothing. GOOD: the run triages that signal in step 2 and exits only when the list is empty too.
- **Write each item as a signal**, following the "Writing a signal" contract inlined into this skill. Name which source fields feed `title`, `summary`, and `payload` for these sources, and what the title should be when an item has none (a chat message, an alert with only a code).
- **Fingerprint by identity**, as agreed in the interview and verified in the preflight.
- **Account before advancing.** Write the batch to a run-owned JSON file and run `droid sf db-add-signals-batch --workstream <workstreamId> --file <absolute-batch-path>` (idempotent; duplicates are skipped and reported). Reconcile inserted signals and duplicate fingerprints against the batch before advancing any cursor or consuming any input: a nonempty batch with zero inserts and zero confirmed duplicates is a failure, so preserve the items, record the mismatch, and stop.

### 2. Workstream skill: `skills/triage/SKILL.md`, from signals to changes

The second half decides what each new signal means for the work: new work, more evidence for work already open, a correction to it, or nothing. A person reads what triage writes to decide whether work happens at all, and workers act on the evidence it links, so a discarded signal or an unreadable change costs more than a slow run.

Read `droid sf db-list-signals --workstream <workstreamId> --status new`: the signals this run saved plus any an earlier run left `new` (none, and no new source items: [the early exit in step 1](#1-workstream-skill-skillstriageskillmd-from-sources-to-signals)). Dedupe against fingerprints, existing changes, and in-flight work; apply the agreed ignore rules; cluster related signals. Before deciding about a signal that matches existing work, read that change (`droid sf db-get-change <changeId>`): its status decides the move. One move per signal:

- **New work:** `droid sf db-create-changes-batch --workstream <workstreamId>` with `signalIds` linked. The autonomy level alone decides whether the change waits for review. A `task_limit_reached` refusal means the open-change cap is full: create at most what the message says fits, highest impact first, and leave the rest `new` for the next run.
- **Further evidence for work still open to it:** `droid sf db-attach-signals <signalIds...> --workstream <workstreamId> --change <changeId> [--evidence adds]`, one call per change per run with every signal for it. This, not `duplicate`, is the move for most matches. Add `--evidence adds` only when a signal tells the change something its linked signals do not; the default `repeat` is recorded and starts nothing. A `failed` change still accepts evidence; only `completed`, `skipped`, `canceled`, and `declined` refuse it.
- **Evidence that contradicts the change's own text:** `droid sf db-revise-change <changeId> --workstream <workstreamId> --reason "..." --title "..." --description "..." --signal <signalIds...>`. Revising never touches status or queued work; when an `in_progress`, `in_review`, or `implemented` change's work must account for the evidence, revise without `--signal`, then attach it with `--evidence adds`.
- **Evidence that the work should not happen:** `droid sf db-retire-change <changeId> --workstream <workstreamId> --reason "..."`, adding `--duplicate` when the reason is that another change already covers it. Never `db-delete-change`, which strands the evidence.
- **Evidence that this was two problems under one title:** `droid sf db-split-change <changeId> --workstream <workstreamId> --reason "..."` with the parts on stdin. A part may claim only signals currently `triaged` onto the change, each to exactly one part, so attach a still-`new` signal first, then split.
- **Evidence a retire handed back:** a `new` signal still pointing at a `skipped` change was reopened on purpose. Read the retire reason, then decide fresh; never mark it `duplicate` merely because the change it points at refuses evidence.
- **Nothing new, or its change already refuses evidence:** `droid sf db-update-signals-batch` with `duplicate`.
- **Out of scope:** `droid sf db-update-signals-batch` with `ignored`.

Inline the three triage contracts from `software-factory-db` verbatim: "Writing the title and description" (a description is written for the human deciding whether the work happens, never for the downstream worker, and never in a format of the skill's own invention), "Attaching new evidence to an existing change", and "When new evidence contradicts the change it belongs to", with its table. Add only workstream-specific guidance, such as which source links best fill the References cap; the full evidence stays in the linked signals.

### 3. Workstream skills: `skills/investigate/SKILL.md` and `skills/implement/SKILL.md`

Pool workers run one claimed activity per session, and the daemon's run prompt owns how: reading memory and evidence, the reproduction gate, root-causing, the `software-factory-write-spec` checkpoint, verifying where the behavior lives, checkout safety, compare-and-set reporting, and when a durable worker note is worth recording. It ships with the CLI, so every workstream gets the current method without regeneration. These two skills are briefs: they hold what that prompt cannot know about this workstream. Write into them:

- **Repositories:** the exact configured clone paths, each repository's verified base branch, its branch-name policy, the draft preference, and its PR template.
- **How each repository proves behavior:** where its own testing guidance lives (AGENTS.md, CONTRIBUTING, testing skills such as those under `.factory/`) and which end-to-end or integration harness exercises which surface. Point at the repository's own instructions rather than rewriting them, and never name unit tests alone as proof of behavior that crosses a process, network, or UI boundary.
- **What the evidence looks like:** which signal payload fields carry the report text, versions, and reproduction details, and any source quirk that affects reproducing a report.
- **Judgment:** the agreed risk tolerance, the output limits, and anything the user said about what a good investigation or implementation is for this goal.

Do not write a worktree recipe, a claim or report procedure, or a step list. The run prompt owns those, and a second copy drifts from it: the old generated recipe reset and cleaned worktrees that the run prompt forbids touching.

**Report-only worker contract.** When the approved goal or memory Notes say report-only, open both skills with this contract, ahead of everything else:

- Never modify repository files, push branches, open PRs, request reviewers, or merge. Read the existing clones only.
- Investigation follows the same evidence and review gates, but specifies the report to deliver rather than code to change. Completing or approving it may still queue an `implementation` activity; the queued implementation publishes only the report.
- An implementation reads the parent investigation and linked evidence, saves the report under `<workstreamDir>/reports/<changeId>.md`, and completes with `droid sf db-update-activity <activityId> --status completed --expected-status in_progress --result-file <report.md>` without `--request-steward`.

A workstream with neither approval gate still starts each change with an `investigation`, so its specification is retained; completing it queues `implementation` immediately.

### 3b. Workstream skill: `skills/steward/SKILL.md` (only when stewarding is enabled)

Generate it only when the workstream opens PRs, has cloned repos, and `steward_concurrency > 0`. A steward makes one pass driving an open PR toward merge, and the daemon's run prompt owns that pass: resolving the PR's actual head branch, inspecting checks and feedback with the provider's CLI (`gh` for GitHub, `glab` for GitLab), fixing, replying in each thread and resolving the threads it fully addressed (`resolveReviewThread` for GitHub, the discussions API for GitLab), and reporting the pass `--outcome`. This brief holds what the pass cannot discover quickly: which checks are required and which are known to be flaky, how each repository's CI is rerun, review conventions, and the base branch to resolve conflicts against.

### 3c. Workstream skill: `skills/steward-sweep/SKILL.md` (when stewarding or automatic merging is enabled)

Generate it whenever the workstream opens PRs, has cloned repos, and either `steward_concurrency > 0` or `autoMerge` is true. The sweep is a scheduled automation and the only actor that moves a change out of `implemented`. Its job: keep every open PR either moving or honestly reported as waiting on someone. It shares the health stage's memory (`--stage health`). List `droid sf db-list-changes --workstream <workstreamId> --status implemented` (none: early exit).

For each change, find the PR linked in its result with the provider CLI, verify its repository, and read its actual head branch from the provider; never reconstruct it from a naming convention. Read it once into a **fingerprint**, the compact JSON the store compares across sweeps:

`{"headSha": "<head commit>", "requiredChecks": {"<check name>": "<success|failure|pending>", ...}, "mergeable": "<MERGEABLE|CONFLICTING|UNKNOWN>", "reviewDecision": "<APPROVED|CHANGES_REQUESTED|REVIEW_REQUIRED|none>", "comments": {"<comment id>": "<updatedAt>", ...}, "unresolvedThreads": {"<thread node id>": "<updatedAt of its latest comment>", ...}}`

Include **required** checks only (`gh pr checks --required`; the MR's blocking pipeline jobs on GitLab), so an advisory job that always fails does not make the PR look new every sweep. Key `comments` by each unanswered actionable human-authored top-level comment and `unresolvedThreads` by each unresolved inline thread, mapped to its last-edited time, so an edit made in place still changes the fingerprint. The store caps a fingerprint at 4,000 characters; when those two objects would not fit, replace each with the sha256 of its `<id>=<updatedAt>` entries, sorted and newline-joined. Then decide:

- **PR merged:** `droid sf db-update-change <changeId> --status completed --expected-status implemented --result "Merged <PR URL>" --close-reason merged`.
- **PR closed without merge:** `droid sf db-update-change <changeId> --status canceled --expected-status implemented --close-reason pr_closed`.
- A `stale_status` reply to either means the change left `implemented` after you listed it (someone merged it from the app, which completes the change). Move on.
- **PR open and actionable** (a steward-fixable **required** check is red, an unanswered actionable human comment or unresolved thread, or a conflict with the base) and `steward_concurrency > 0`: ask the store for a pass with `droid sf db-create-activity --change <changeId> --kind steward --intent <intent> --fingerprint '<fingerprint JSON>'`. The intent is the first that applies in the order `resolve_conflicts` > `fix_ci` > `address_comments`: CI means little on a conflicted branch, and a CI fix can change what reviewers said. The store remembers what earlier passes concluded, so do not pre-check: enqueue and read the reply. `ok: true` queued a pass. A refusal is the normal case and needs no retry: `steward_already_live` (a pass is pending or running), `steward_pr_unchanged` (nothing changed since a pass found nothing it could do), `steward_backoff` (the last pass only retried this state; `metadata.retryAt` says when the next may run), `steward_retries_exhausted` (four retries ran on this state and a human was warned). With `steward_concurrency` at `0`, leave actionable PRs `implemented`; never enqueue work the pool cannot run. A composite check (such as `Validate PR`) counts as actionable only while a steward-fixable part of it is red.
- **PR open, eligible, and `autoMerge` true:** first judge whether this PR is safe to merge unattended; if anything is ambiguous or unusually risky, leave it `implemented`, tell the user once, and record the decision in memory so later sweeps keep it. Otherwise read the head SHA and merge pinned to it: `gh pr merge "<PR URL>" --auto --match-head-commit "<head SHA>"` with the repository's established strategy when required (none for a merge queue), or `glab mr merge "<MR URL or IID>" --sha "<head SHA>" --yes`. Never use `--admin` or bypass protections. Re-read the provider, and complete the change as merged only once it actually merged.
- **PR open but waiting on a human** (green with approval pending, or only a human gate remains: a review, a required ticket link, a manual sign-off, a red non-required check): leave it `implemented` and do not enqueue. The store posts the "ready to merge" notice the first time a pass reports `no_action_human_gate`, so read `droid sf db-list-activities --change <changeId> --kind steward` and post nothing when any pass carries `outcome: no_action_human_gate`. Otherwise notify once: skip when `droid sf db-list-events --workstream <workstreamId> --limit 200` already has an event titled `<change title> is ready to merge`, else `droid sf db-add-event --workstream <workstreamId> --stage health --severity info --title "<change title> is ready to merge" --detail "The change passed its checks and is only waiting on a human to review and merge it. Review and merge <PR URL>"`.
- **PR open but blocked** (a **required** check is red for a reason that is neither steward-fixable nor a human gate: an external dependency is down, a secret is missing, the provider is failing): leave it `implemented`, do not enqueue, and never post "ready to merge", because it has not passed. Warn once with the same dedupe: an event titled `<change title> is blocked`, `--severity warning`, whose detail names the red check, why no steward can fix it, and the PR URL. When the check output does not say whether a steward could fix it, treat the PR as actionable and let the pass decide.

### 3d. Workstream skill: `skills/health/SKILL.md`

Health watches the loop and tells a person what needs them. Its findings reach the reader only as events; it never posts anywhere outside the workstream.

1. Read every stage's memory, its own included, directly from `<workstreamDir>/memory/<stage>.md` for `triage`, `worker`, and `health` (plus `intake` when that file exists), with the absolute workstream directory filled in, never through a `memory-read` index or pull: health's reads would count as runs using those notes. Skip durable notes whose body starts `> Retired:`. Act on the "Next run:" lines of the newest `### Run:` entry in `health.md`, and use it to avoid reposting what the last run already recorded.
2. Read `droid sf stats --workstream <workstreamId>` and the automations' recent run state.
3. Look for what stalls the loop: new signals piling up across triage runs, no recent runs at all, error streaks, activities stuck `in_progress`, changes stuck `implemented` with no steward progress, reviews waiting too long, and "Next run:" instructions nobody acted on.
   - **Queued work that is not being picked up:** in the stats, `state` is `active`, `pendingActivitiesByKind` has a non-zero count, `activities.counts` shows nothing `in_progress`, and `activities.lastActivityAt` is more than 2 hours old. Record one `--severity warning` event titled "Queued work is not being picked up", saying in plain words how much work waits, by kind, and the likely cause: waiting `steward` work with `stewardConcurrency` at 0 (`droid sf db-get-workstream <workstreamId>`) runs once that is raised; any other waiting work means nothing is dispatching for this workstream, which on a daemon-run workstream means no daemon with a signed-in owner is running it.
4. Record each finding with `droid sf db-add-event --workstream <workstreamId> --stage health --severity <info|warning|error>`, worded per the "Writing an event" rules inlined into this skill. Events feed the desktop Inbox: a finding that is not an event is invisible.
5. Consolidate durable memory across the memory files read in step 1. Durable notes stay until retired, every index lists them, and they steer every run that pulls them, so a wrong, stale, duplicated, or unused note costs every run of its stage.
   - **Usage.** Review only `triage`, `worker`, and `intake` notes. Health notes retire on evidence alone: the steward sweep's counted index lists them, but health reads them from the file, so a note only health uses would look unused. For each of those stages, save its rows with `droid sf db-list-memory-reads --workstream <workstreamId> --stage <stage> --all > /tmp/sf-reads-<workstreamId>-<stage>.json`: per note, an `index` row (`count` is how many times an index listed it, `createdAt` when it was first listed) and, once a run pulled it, a `pull` row. List that stage's candidates with exactly `jq -nr 'input | if .nextCursor != null or (.memoryReads | length) == 0 then error("usage unknown") else .memoryReads | group_by(.noteId)[] | select(any(.kind == "pull") | not) | map(select(.kind == "index"))[0] | select(.count >= 50 and .createdAt <= (now - 1209600 | todate)) | .noteId end' /tmp/sf-reads-<workstreamId>-<stage>.json`, and never read the saved file whole. When either command fails, that stage's usage is unknown, not zero: skip its review this run.
   - **Review unused notes.** A note is a candidate when it is still active in the file read in step 1, its `index` count is at least 50, its `index` row's `createdAt` is at least 14 days old, and it has no `pull` row. Each candidate ends one of two ways, never kept as is, because nothing records a keep and it would come back every run: retire it with the reason, or rewrite it the way a merge does, under a new ID whose first line names the situation it actually covers. A rewrite starts its own 14-day trial.
   - Outside that review, retire a durable note only on evidence that it is wrong or no longer applies: a newer note or run entry contradicts it, or what it describes is gone. Age alone is not evidence. `droid sf memory-retire-note --workstream <workstreamId> --stage <stage> --note-id <noteId> --reason "<the evidence>"`. Retiring replaces the whole note, so when only part of it is stale, first append its still-true details as a fresh note the way a merge does, then retire the original.
   - Merge durable notes of one stage that give overlapping guidance, following the merge step of the memory contract inlined into this skill: append one note with ID `merged-<date>-<topic>`, then retire each original with the reason `Merged into merged-<date>-<topic>`.
   - Promote a learning that two or more run entries of a stage repeat, that no durable note holds, and that no newer run entry, note, or retirement contradicts, into a durable note of that stage the same way, with ID `promoted-<date>-<topic>`. Guidance a later entry superseded or a retirement removed is not a learning, however many older entries repeat it.
   - **Note-line budget: 8 KiB per stage.** Measure each stage with `droid sf memory-read --workstream <workstreamId> --stage <stage> --size`, which prints `{"bytes", "noteLineBytes"}` for the index that stage prints and records nothing; when it fails, the budget is unknown this run, so skip it. The budget applies to `noteLineBytes`, the note lines health can shrink, not to the total. Over budget, consolidate on evidence as above and record one `--severity warning` event titled "Stage memory is over its note-line budget", with `noteLineBytes` by stage and the largest contributors. To meet the budget, never delete anything and never retire a note that has a `pull` row; those leave only on evidence.

   - Never replace the `## Notes` preamble (`--notes`): it holds the user's agreements and prints first on every read. Never record a user decision as a durable note, and never retire a note to silence a finding instead of resolving it.

   Most runs find nothing to consolidate; change nothing then.

6. Append the memory entry (findings by severity, what changed since the last check, notes retired, merged, rewritten, or promoted, each stage's `noteLineBytes` when over budget, next-run notes), then publish when required.

The generated skill must not tell the run to post outward (no Slack, email, ticket, or webhook) even when such a connector is enabled. The inbox is the workstream's reporting surface; a summary sent anywhere else duplicates it, goes stale once the finding is resolved, and cannot be turned off from the workstream page.

### 3e. Record the template version that authored these skills

Once every skill above exists on disk and passed its read-back, stamp the workstream:

```bash
droid sf db-update-workstream <workstreamId> --stamp-skills-template-version
```

Pass no number: the CLI records the version built into it, so this skill and the stamp cannot drift. Stamp here, before the memory scaffold, so a creation that fails partway leaves the workstream unstamped rather than claiming skills it never finished. An unstamped workstream reads as older than the current template and gets a regeneration dispatched.

### 4. Memory scaffold

Create `memory/{triage,worker,health}.md` by seeding `## Notes` with the Phase 1 agreements: the fingerprint definition, triage and ignore rules, source quirks the probe found, the preflight's Limited results, repository conventions, base branches and draft preference, output limits, and risk tolerance. Separate explicit user choices from defaults you inferred, and record the evidence behind inferred values. Use `droid sf memory-append --workstream <workstreamId> --stage <stage> --notes "..."` so the files get the canonical scaffold. The preamble is where the user's agreements live: every `memory-read` prints it first and no run replaces it, so never seed an agreement as a durable note. Because every run pays for it, write each agreement once, tersely, only in the stages it binds. `--notes` takes at most 8 KiB and no `### Run:` or `### Durable note:` line.

### 5. Automations

Pass `workstreamId: "<workstream-id>"` and `status: "paused"` to every `CreateAutomation`: the link stamps the automation with its workstream, and the paused status keeps it from running while the workstream is a draft. Activation resumes it. Automations run on this machine, because the workstream's files live here. Set `workingDirectory: <workstream dir>` in each HEARTBEAT.md frontmatter so runs start in the workstream directory.

Each prompt tells the run to load its workstream skill by absolute path (rooted at the factory home this machine uses) and follow it exactly. Verify each automation landed: each HEARTBEAT.md exists with its `workingDirectory` line (without it the automation is orphaned from the workstream and survives its deletion).

Every run is a full headless agent session, and automations firing together produce sustained LLM traffic and provider 429s. Use these defaults unless the user chose otherwise, and pick cron minutes that avoid every existing automation's schedule (`ListAutomations`):

- **Triage**: `<Workstream> Triage`, `*/30 * * * *`. The prompt only names the triage skill and leaves the early exit to it: the exit waits on both the sources and the `new` signals, which only the skill's own steps can check.
- **Worker pool**: NOT an automation. The daemon pool claims pending activities for `active` workstreams and runs the investigate, implement, or steward skill headlessly, with build workers and steward workers drawn from separate concurrency budgets.
- **Steward sweep**: when stewarding is enabled or `autoMerge` is true. `<Workstream> Steward Sweep`, `*/15 * * * *`, prompt repeating its early exit. Omit it for report-only workstreams.
- **Health check**: `<Workstream> Health`, `0 */6 * * *`. The prompt repeats that findings are reported as events, never posted outside the workstream.

### 6. Test run

Execute one round end-to-end in **read-only mode** (source reads only; no PRs or other external writes). Scoped Software Factory records and memory writes are expected. Run the stages yourself in this session, one after another, without asking before each one. This is the only time anyone checks the generated skills against real data before they run unattended, so a stage that misbehaves means its skill needs fixing: fix it and rerun that stage rather than proceeding.

**Creation-test checkout freshness (Environment targets only).** When triage produces a change that needs repository inspection, prepare fresh isolated checkouts before the Worker step. An Environment checkout is pinned to its build-time commit, so verifying its origin does not make it current. Preserve an explicitly selected base branch or commit; otherwise resolve the remote's current default branch, and use that branch's full `refs/heads/<branch>` ref (or the selected SHA) as `BASE_REF`:

```bash
set -eu
BASE="<workstreamDir>/repos/<configured-repo-name>"
BASE_REF="refs/heads/<verified-base-branch>"
git -C "$BASE" fetch --no-tags origin "$BASE_REF"
REVISION=$(git -C "$BASE" rev-parse --verify 'FETCH_HEAD^{commit}')
mkdir -p "<workstreamDir>/test-run/checkouts"
RUN_DIR=$(mktemp -d "<workstreamDir>/test-run/checkouts/run.XXXXXX")
git -C "$BASE" worktree add --detach "$RUN_DIR/<configured-repo-name>" "$REVISION"
git -C "$RUN_DIR/<configured-repo-name>" rev-parse HEAD
```

A failed fetch or checkout blocks investigation; never fall back to the Environment HEAD or an earlier `FETCH_HEAD`. Investigate only in the new test-run worktrees and record their verified commit SHAs in the test-run specification. Preserve the Environment checkout's branch, HEAD, index, and working files, and use a fresh unique destination on resume rather than resetting earlier ones. This preparation is for the creation test only. Do not copy it into generated worker skills.

Run these stages in order:

1. **Triage.** **Post:** "**Stage 4 of 6 · Testing the workstream: turning <items> into changes**" and, on the next line, "Reading <sources> on real data, read-only, saving each <item> as a signal, and combining signals about the same problem into proposed changes." Then, in this order:
   1. Run `droid sf creation-stage intake --workstream <workstreamId>` and the first half of the triage skill against real data, until the signal batch is accounted for.
   2. Then run `droid sf creation-stage triage --workstream <workstreamId>` as its own Execute call; its output shows the signals the run saved as cards. Preserve its complete JSON output as required above.
   3. Run the second half of the triage skill on those signals.
   4. Read one change it filed (`droid sf db-get-change <changeId>`) and check its description against the contract inlined into the triage skill: an opening line that is one physical line under 200 characters with no identifier, the labelled blocks in order, `Decision needed:` present, opaque ids only under `References:`. This is the only feedback generation gets on description quality.
2. **Worker.** **Post:** "**Stage 5 of 6 · Testing the workstream: planning one fix**" and, on the next line, "Investigating one change and writing a plan. This can take several minutes." Then run `droid sf creation-stage worker --workstream <workstreamId>` as its own Execute call; its output shows the changes triage filed as cards. Preserve its complete JSON output as required above. Investigate one change as a worker would, with the investigate brief for this workstream's facts: read its evidence (`droid sf db-list-signals --workstream <workstreamId> --change <changeId>`), confirm a bug known only from a human report by reproducing it where it was reported (machine-produced failure evidence such as error logs, failing tests or CI, or telemetry already confirms a bug, even when a person forwarded it), find the root cause, then invoke `Skill("software-factory-write-spec")` and follow it. Do not claim or queue work and do not resolve the change's review: the change stays awaiting review so it reaches the user's inbox after activation. Write the specification to `<workstreamDir>/test-run/spec.md` as command input for step 7. When triage filed nothing (the sample was empty or all noise), say so and skip this step rather than inventing a change.

The memory files get their first real entries from this run.

### 7. Review and activation (gate 2)

Skip this step in regeneration mode. Read `references/activation.md` in the directory of the `filePath` this skill was loaded from before acting on this step.
