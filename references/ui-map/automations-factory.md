# Automations: what Factory's code decides

Phase 5 of the brief (§7). What the Factory desktop app does on each Automations screen, read from its renderer, so every behaviour in Daemon traces to a line. R = `references/re/factory-re/extracted/pretty/renderer-index.js`, D = `droid/packages/daemon-core/src`. Decisions about what Daemon leaves out are in the brief §7 and `references/factory-deviations.md`.

## Daemon methods (R:75893-75909, schemas R:77476-77830)

| Method | Params that matter here | Answer |
|---|---|---|
| `list_automations` | `basePath?` | `automations[]` (`id`, `uuid`, `name`, `description`, `prompt`, `status`, `schedule`, `model`, `reasoningEffort`, `nextRunAt`, `lastRunAt`, `lastRunStatus`, `isValid`, `path`, `templateId`, `workingDirectory`, `workstreamId`, `setupState`, …) and `pendingSetups[]` (`automationUuid`, `sessionId`, `state`, `startedAt`). D: `server/handlers/droid-request-handler.ts:11018`. |
| `run_automation` | `automationId`, `basePath?` | the run spec the app opens as `[Automation] <name>` (already built, deviation 7). |
| `dispatch_automation_run` | `automationId`, `triggerSource: "manual"` | `{success, sessionId}` or `{success:false, error:{code: not_found \| already_running \| dispatch_failed}}`. |
| `pause_automation` / `resume_automation` | `automationId` | `{success, status, error?}`. |
| `get_automation_history` | `automationId`, `limit`, `offset` | `runs[]` (`runId`, `type: create \| run`, `status`, `startedAt`, `completedAt`, `durationMs`, `errorMessage`, `isRetry`, `sessionId`), `totalCount`. |
| `get_automation_visual` | `automationId`, `sessionId?` | `{exists, content (HTML), isStale}`. |
| `create_automation` | `id`, `name`, `description`, `instructions`, `schedule`, `model`, `reasoningEffort`, `basePath`, `visualDescription`, `memoryStrategy`, `skipFirstRun`, `paused`, `workstreamId`, `creationSource` | `{success, automationId, error}`. |
| `update_automation` | `automationId`, `name`, `description`, `schedule`, `model`, `reasoningEffort`, `prompt`, `paused`, `workingDirectory`, `workstreamId` | `{success, error}`. |
| `delete_automation` | `automationId` | `{success, error}`. |

Account-only: `update_automation_privacy`, `fork_automation`, `apply_automation_config` (shared automations).

## Status

**List dot** (`Xbr`, R:169249): first match wins.
1. A setup still in progress → **Creating** (info).
2. The latest run is in progress → **Running** (info).
3. `status = paused` → **Paused** (neutral).
4. `status = degraded` → **Degraded** (warning).
5. The latest run failed → **Failed** (error).
6. Otherwise **Active** (success).

While a pause or resume is in flight, the dot is a spinner and its tooltip reads **Pausing…** / **Resuming…** (R:169636). The dot's tooltip is the label.

**Detail chip** (`C_d`, `D8e`, R:744244): **Active** (connected), **Paused** (neutral; the tooltip is the paused reason's description when there is one, `aPi` R:158966), **Active · Degraded** (pending, tooltip `constants.degradedChipTooltip`), and **Creating** with a spinner while its setup runs.

Droid's daemon reports `active`, `paused` and, after a failed first-run retry, degraded (D: `automations/control-plane.ts:672-740`). Paused reasons and the health triangle (`eCr`, "N alerts in the last 24h") come from Factory's backend (R:159830), which airgap doesn't have.

## List row (R:169600-169700)

- Columns: Title (dot, name, health triangle), Trigger type (glyph and label, `X1e`: Scheduled with a calendar), Runs on, `···`.
- A click on the row opens the automation (`i(ye.id)`).
- The menu comes from `Z1e` (R:169030) with the Scheduled list `xbr` (R:168834): **Run now** (play), **Edit with session** (wrench), **Pause** (moon) / **Resume** (sun), Share, Fork, Connect, **Delete** (trash, danger). Each is disabled with a tooltip while the setup is pending ("Automation setup is still in progress."), except Delete. Run now is also disabled while pending.
- The empty table reads "No automations match the current filters"; paging reads "{visible} of {total}".

## Pending creations (R:737596-737660)

Factory keeps the setups it started (`pending-automation-creations-v2`) and lists each as a row with `pendingCreation` set until the daemon has scaffolded it, or 24 h have passed. The row's description falls back to "Setup in progress" (`pendingAutomationCreationsAtom.setupInProgressDescription`). Droid's daemon reports the same setups itself as `pendingSetups`.

## The list page (`automationsV2`, R:764790-766300)

- **Header** (R:753504-753570): "Automations" with a refresh button; **+ New automation** (primary) navigates to Templates (`$t`, R:764816).
- **Search** (`U4d`, 300 px, "Search automations"): case-insensitive substring over the name, description, the stage label, the creator, the id, the uuid and the setup session's id (R:764878).
- **Trigger filter** (`Fec`, R:547240): All plus the trigger types the app supports; Webhook and Automation are behind flags. Filtering keeps rows of that trigger type.
- **Rows**: pending setups first (`St`), then the automations (`mt`, each mapped by `D6d`), then the rest. The daemon's `pendingSetups` and an automation's `setupState` (`creating`, `needs_input`, `failed`, R:157293) turn a row into a pending one: Creating; "needs input" marks it as waiting for your answer; a failed setup reads "The setup session ended…" / "Setup timed out…" (`H7o`, `$7o`).
- **Setup progress** follows the setup session's activity (`M6d`, R:764442): thinking → "Planning your automation", streaming → "Setting up your automation", a tool → "Configuring automation files".
- **A setup that needs you**: the Attention modal (`automationsListModalsV2`, R:753975-754016): "Attention", "The setup session requires your response to proceed.", **Go to session** / **Dismiss**.
- **Empty** (`V4d`, R:766277): "No automations yet", "Start from a template, or describe the job and Droid sets it up with you.", **Browse templates** (primary) and **Create with Droid**.
- **Delete** (`automationsListModalsV2`): "Delete automation", 'Are you sure you want to delete "{name}"? This will permanently remove the automation and all its files.', **Cancel** / **Delete** ("Deleting...").

## The detail page (`automationScheduleDetailPage`, R:748507-750000)

- **Header**: breadcrumb "Automations › <name>"; **Edit**; the `···` menu (the same `Z1e` actions); the title with the trigger glyph and the status chip; tabs **Overview** / **Dashboard**.
- **Overview, Triggers**: SCHEDULE is the humanized cron (`Zun`, R:739880): a sentence with its first letter capitalized, or "{cron} (UTC)" (`humanizeCron.rawCronInUtc`) when it can't be read, or "Not configured". RUNS ON. (Run as and Visibility are account rows.)
- **Overview, Configuration**: MODEL is the model's short display name, or **Default** with none set. LAST RUN is the latest `startedAt` across the history and `lastRunAt` (`dRo`, R:728869), formatted `Nov 3, 2026 · 04:06Z` (`cRo`), or "Never" (`runHistory.never`). SUCCESS RATE (7D) counts runs started since the start of the day six days ago: successes over all, rounded, as `92%`, or `—` with no runs. PROMPT is the automation's prompt.
- **Events** (`automationEventsTableV2`, R:742694-743967): columns Timestamp (UTC) · Event · Duration · Session; ten rows a page (`dCd`), "1-10 of 18", "Page N" with ‹ ›. An event reads from the run outcome (R:983675): "Run success", "Run failed", "Run in progress", "Run cancelled", "Run pending"; a setup run reads "{started} (create)". The Session cell links "Go to Session" or reads "Session is being created…". A click on the row opens the run's visual (`XY.Visual`). Empty: "No runs yet"; loading: "Loading events..."; error: "Unable to load {label}: {message}" with "retry". The event filter (`eventsFilterMenu`) offers Runs / Alerts / Deliveries; a scheduled automation has only runs.
- **Dashboard**: the visual (`automationVisualViewerV2`: "Automation Visual Output", Fullscreen; "Run the automation to generate a visual first"; "The visual file may contain invalid HTML. Try running the automation again.") above **Recent runs** (`automationRunHistoryTableV2`: Started (UTC) · Outcome · Duration · Go to Session, "Page N").

## Edit (`V_d`, R:746742-747160; `automationEditFormFieldsV2`, R:740353-740900)

**Edit** turns the page into a form; the header shows **Cancel** and **Save** ("Saving..."), Save disabled with the tooltip "No changes have been made" until a field changes. Sections, in order:
1. The name.
2. **Schedule**: "When this automation runs. Use plain words or a cron expression.", FREQUENCY (the schedule input, read back in words under it).
3. **Instructions**: "What Droid does each time this automation runs.", the model and reasoning pickers side by side (`Vdt`), then the prompt ("Describe what Droid should do each time this automation runs...").
4. **Optional settings** (`Kdt`): Description ("Short summary shown in the automation list", at most 1024 characters, `A8`), Working directory ("When set, scheduled runs execute from this directory so they can use that project's skills, repo, and relative paths. Leave blank to run from Droid's default automation folder.").
5. **Delete automation**: "Permanently removes this automation. Past run history is kept."

Saving calls `update_automation`.

## Schedules: plain words and cron

Droid's daemon accepts only cron or `daily` / `weekly` / `monthly` (D: `automations/schedule.ts`). The app does the rest:
- **Plain words → cron**: `oxe` (R:157940): a valid 5-field cron is normalized (`OAr`: month and weekday names become numbers, all seven days become `*`); anything else goes through the plain-words parser `BAr` (R:157791, with `lit`, `PB`, `KX` and the name tables at R:157362). `null` means invalid ("Set a valid schedule or remove the schedule trigger").
- **Cron → words**: `v8o` (R:739600-739880) with the `humanizeCron` strings (`e4u`) and the day and month names (`scheduleInput`, `H_u`); `fIt` lists the hours ("at 9:00 AM, 1:00 PM…" or "between … and …"). Shown under the input as "Runs every Monday at 9:00 AM UTC".

## New automation (`createAutomationCoreV2`, R:775060-777363)

- Five steps: **1 Name** ("Name your automation": NAME, DESCRIPTION) · **2 Schedule** ("When should this run?", "Use plain words or a cron expression.", FREQUENCY) · **3 Where it runs** ("Where should it run?") · **4 Instructions** ("What should Droid do each run?", INSTRUCTIONS, MODEL, REASONING) · **5 Additional settings** ("Fine-tune how this automation runs. Everything here has a sensible default.": WORKING DIRECTORY, VISUALIZATION "What should the dashboard display?…", MEMORY & EVOLUTION "How should this automation improve over time?…").
- Footer: Cancel · Back · Next; the last step's button is **Create with session** for a local scheduled automation (R:775610), "Creating..." while it works.
- Each step's error (`Ou`, R:775614): Name "Add a name" (or the description's "Description must be 1024 characters or fewer."); Schedule "Set a valid schedule or remove the schedule trigger"; Instructions "Describe what Droid should do"; Additional "Fix the working directory".
- **Create with session** (`M`, R:780355-780600): a new automation id and session id; the pending row goes in at once and the app opens the automation's page; the session starts in the home folder, titled `[Automation] <name>`, at **High** autonomy, tagged `{type: "create", automationId, automationName}`. Its first message is the setup instructions (`L5d`, R:758451-758697) followed by the summary (`koi`, R:779932): `Create an automation called "<name>".`, `**Trigger:** schedule`, `**Schedule:** …`, `**Description:** …`, `**Working directory:** …`, `**What it should do:** …`, `**Visualization:** …`, `**Memory & Evolution:** …`. Then the app polls `list_automations` every 1.5 s, up to 40 times, until the automation appears. Cancelling interrupts and closes the setup session.

## Create with Droid (`Arc`, R:560209; `Q7o`, R:763660)

The modal (`oMu`): "NEW AUTOMATION", "Create with Droid", the explanation, NAME (optional, "Droid suggests one if you leave it blank."), WHAT SHOULD IT DO? (required), "Or start from an example" (three suggestions, `iSd`), **Cancel** / **Continue in chat**. Continue opens a **new session with the composer prefilled** (not sent) with `v6d`: 'Create an automation with Factory named "<name>".' (or "Create an automation with Factory."), "What it should do: <description>", then the guidance line (R:983980).

## Edit with session (`g7o`, R:758698; modal `improveAutomationModalCoreV2`)

The menu item opens **Review & Improve**: "This will start a Droid session that analyzes “<name>” and suggests optimizations to its prompt, memory, and outputs.", an optional "What should the review focus on?" field, **Cancel** / **Start session** ("Starting..."). The session is titled "Improve …", tagged `improve`, and its message is the review prompt `g7o` ending 'Review and suggest improvements for the "<name>" automation.'

## Templates (`automationMarketplace*`, R:547655-547957, page R:767395-767530)

- **Hero** (`XDu`): "Automate the work that keeps coming back", "Start from a proven use case or describe your own. Droid sets it up with you, then runs it every time its trigger fires.", **Create with Droid** (primary, opens the modal) and **How automations work** (opens the welcome dialog), then "Works with" and the connector logos (dropped: no connectors).
- **Search templates**; "No templates match “{query}”."; "Describe it to Droid instead, and it sets the automation up with you." with **Describe it to Droid**.
- **Sections** (R:983930): "Popular use cases · N" ("Jobs teams automate most, with the prompt and trigger filled in. Point one at your repositories and channels, then turn it on."), "Guided setups" (GitHub-based, dropped), "Start from scratch" ("Pick a trigger and write the prompt yourself.": one card per trigger, "Custom scheduled automation").
- A card opens the wizard prefilled from the template (`n({to: i.new, search: {template}})`).
- **The templates** (R:726660-727000) are data: each has its trigger kind (`template: eo.Scheduled` …) and `connectors`. The only scheduled one with `connectors: []` is **Code Health**: schedule `0 6 * * 1-5` ("Every weekday 6am"), output "Pull request", its prompt `QCd` (R:726482), memory strategy "Store the rotation index, findings fixed (with PR link), and findings skipped with the reason."; wizard title "New Code Health Automation".

## Welcome dialog (`automationsWelcomeDialog`, R:548552-548716)

Three cards ("AUTOMATIONS · WELCOME · {step} OF {total}"): **Put Droid to work on a trigger** (what an automation is), **Choose what starts a run** (the triggers the app supports, `welcomeTriggerCopy`), **Start from a use case** (templates or Create with Droid), with Skip, Next and finally **Browse templates**. Shown once (`factory:automations:welcome-seen:v1`, R:727177) and again from **How automations work**.

## The workstream's Automations tab (`automationsPane*`, R:562799-567000)

- **List** (`dMu`): "Search automations" (name, description, trigger label, tags and run target, `Xac`), a status filter Active / Paused ("Filter by status", "Filter by status, {n} applied"), "Loading automations…", empty "No automations yet" / "Automations created for this workstream's orchestrator, agents, or linked Software Factory workstreams appear here.", "No automations match your search or filters" with "Clear filters", "Couldn't load automations" / "Check your connection and try again." / "Retry".
- **Detail** (`diu`, R:883221): "Back to automations", "{trigger} trigger", tabs **Overview** / **Dashboard**; the overview rows (`liu`: SCHEDULE), Run now, Pause / Resume, Delete; an edit form (`fMu`: Name "Enter a name" if empty, Description, Schedule (optional), Cancel / Save "Saving…").
- **Dashboard** (`Ycc`, `JSd` R:728984): the last **14 UTC days**, setup runs skipped: "Runs (14d)", Success rate, Failed runs, Avg duration (over the counted runs: "{s}s", "{m}m {s}s", "{h}h {m}m"), "Runs per day" with Succeeded / Failed, the day tooltip "{date}: {n} succeeded, {n} failed", and "Based on the latest {n} runs".
