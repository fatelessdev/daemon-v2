--!strict
-- Droid, through Daemon ("droid"): what the app's proxy
-- (apps/zgx/src/plugins/droid.rs) hears of this device's Droid, for this
-- plugin alone. Kept here rather than in zeron.luau, so upstream's SDK stays
-- as it ships. The proxy decides; a page draws what it's given, in the words
-- it's given (Factory's, as the GPUI app shows them).
--
--   droid.workstreams()   in a build function: keeps the workstreams up to
--                         date while the node shows (Droid's daemon pushes
--                         its working states; the app reads them again every
--                         30 seconds and as the window comes to the front)
--                         and returns a function reading them: `{ { id,
--                         chat?, title?, agents, team, symbol?, sessions,
--                         ledger } }` (`ledger`: on the Ledger, its
--                         Migration tab offered), most
--                         recently active first (`team` "waiting" |
--                         "working" | "idle", its agents' part of Factory's
--                         `sGe`; `symbol` Factory's name; no `title`:
--                         untitled; `sessions` the lead's and every agent's
--                         Droid session, the lead's first: what its
--                         Automations tab filters by), or nil until first read
--
--   droid.session(chat)   in a build function: keeps chat `chat`'s Droid
--                         session watched while the node shows (one watch a
--                         chat, however many nodes read it; tried again
--                         every 2 s while it fails) and returns a function
--                         reading what it says: nil for a chat that isn't
--                         Droid's, has no session yet or hasn't been heard,
--                         else `{ status?, events?, continues? }`, `status`
--                         Droid's status line (Factory's active-session
--                         status): `{ key ("compacting" | "compressing" |
--                         "retrying"), attempt? (the retry's), spins }`,
--                         worded from `locales/` (`status_line.<key>`;
--                         "compressing": a typed `/compress` or `/handoff`
--                         at work); `events` what the chat's typed commands
--                         came to, the last few, each `{ id (rising across
--                         chats), kind }`: "compressed" `{ removed }`,
--                         "failed" `{ name ("compress" | "handoff" |
--                         "create-skill"), error }`, "handoff" `{ chat }`
--                         (the new chat, to open), "create_skill" `{ text }`
--                         (its dialog, to open); `continues` `{ chat, title
--                         }`, the chat a handoff's chat continues, until its
--                         session works (session_commands.luau); `rewind`
--                         `{ idle }` where Rewind is offered, `idle` whether
--                         Droid is idle (rewind.luau); `missionAgent` true
--                         on a mission's agent (no "Copy as Markdown");
--                         `threads` a MessageUser lead's threads, each `{
--                         rootId, root?, entries }`, an entry `{ id,
--                         fromUser, text, createdAt (ms), automation?, kind
--                         ("reply" | "question" | "request"), waiting? }`
--                         (threads.luau)
--
--   droid.droid_chats()   the chats `session(chat)` reads with something
--                         heard (Droid chats with a session), in a build
--                         function: as they change
--   droid.copy_chats()    those of them offered "Copy as Markdown": not a
--                         mission's agent (session_commands.luau)
--
--   droid.search(query)   Droid's search over its sessions' content
--                         (`SearchDroidSessions`): a promise of rows `{
--                         session, title?, time?, count, snippets = { {
--                         text, at } }, chat? }` (at most two snippets;
--                         `chat` the chat here holding it), shaped by
--                         apps/zgx/src/plugins/droid/session_search.rs
--   droid.search_open(session, title?)  a promise of `{ chat }`: the chat
--                         holding the session, made and bound when none
--                         does (session_search.luau)
--
--   droid.session_act(chat, action)  one of the engine's session actions
--                         on chat `chat`'s session (`action` a
--                         `DroidSessionAction`: "rewindPoints",
--                         "contextBreakdown", "fork", "skills",
--                         "pauseLoop", "resumeLoop", "stopLoop"): a promise
--                         of what the engine answered
--   droid.context_breakdown(chat)  a promise of the chat's context
--                         breakdown, shaped (apps/zgx/src/plugins/droid/
--                         context_breakdown.rs): `{ model, summary = { used,
--                         budget, percent }, bar = { { key, share } },
--                         free_share?, legend = { { name, key, tokens,
--                         percent } }, free = { tokens, percent }, tabs = {
--                         { id ("skills" | "mcp_servers" | "custom_agents"),
--                         more, groups = { { group? ("user" | "project" |
--                         "automation"), rows = { { name, tokens, tools?,
--                         index } } } } } } }`, numbers already worded
--   droid.create_skill(chat, description)  `/create-skill`'s Start: the
--                         chat's session forked, a chat made on the fork and
--                         skill creation started there; a promise of `{
--                         chat }`, the new chat, or the failure's message
--   droid.fork(chat, title)  Fork Session: the chat's session forked with
--                         `title` and an independent chat made on the fork;
--                         a promise of `{ chat }`, the new chat, or the
--                         failure's message
--   droid.rewind(chat, message)  Rewind's modal confirmed (`LZd`): the
--                         chat's session rewound to just before `message`
--                         (Droid's id) into a fork, a chat made on it, the
--                         pin moved there, the old chat archived; a promise
--                         of `{ chat }`, the new chat (rewind.luau).
--                         Daemon: on an Antigravity chat, the engine cuts
--                         Antigravity's conversation in place instead
--                         (crates/engine/src/antigravity_rewind.rs)
--   droid.rewind_offer(chat)  in a build function: what chat `chat` is
--                         offered of Rewind, `{ idle }`, or nil: a Droid
--                         chat's `session(chat).rewind`, else an Antigravity
--                         chat's (`rewinds`, session_watch.rs)
--
--   droid.progress(workstream)  in a build function: `workstream` a
--                         Ledger workstream's row `id` (its lead's session),
--                         or a function giving it (followed as it changes;
--                         nil: none). Keeps
--                         its progress report read while the node shows (the
--                         Migration tab: every 15 s from its shared folder,
--                         and published again every 30 s for the clock) and
--                         returns a function reading it: nil until listed,
--                         else `{ state ("ready" | "unavailable" | "loading" |
--                         "unreadable" | "missing"), key (what to draw again
--                         on), working, documents = { { kind ("promise" |
--                         "plan"), path, name, extension } }, file? (the
--                         report's chip, unreadable), report? }`; the report
--                         as apps/zgx/src/plugins/droid/progress_bridge.rs
--                         says. Words: `locales/` (`progress.*`).
--
--   droid.files(workstream)  in a build function: `workstream` as for
--                         `progress`. Keeps its Shared files tab drawn
--                         (its shared folder listed every 15 s, none
--                         otherwise) and returns a function reading it: nil
--                         until published, else the tab as apps/zgx/src/
--                         plugins/droid/files_bridge.rs says (`state`,
--                         `truncated`, `can_add`, `explorer`, `open`)
--   droid.file(op, workstream, fields?)  what the tab asks (`files_<op>`):
--                         a promise of nil, the change published
--   droid.file_languages(extensions)  the highlighter's extensions, once
--
--   droid.roster(workstream)  in a build function: `workstream` as for
--                         `progress`. Keeps its roster read while the node
--                         shows and returns a function reading it: nil until
--                         published, else `{ state ("loading" | "failed" |
--                         "ready"), chat (the lead's), rows, waiting, card,
--                         line }` (docs/zgx/reference/zgx-droid-roster.md,
--                         "What's published")
--   droid.roster_open(workstream, session)  an agent's row pressed: a
--                         promise of { chat }, its child chat under the lead's
--   droid.attention_clear(asked)  a lead card's doc request cleared: `{
--                         workstream, path }` every one for that file, `{
--                         workstream, session, request }` one (agent_requests.rs)
--
--   droid.turn_word(chat, line?)  says `line` (`{ text?, spinner, live? }`,
--                         or nil: nothing now) in the chat's turn's working
--                         word's place, for as long as this plugin shows the
--                         chat (status_line.luau; deviation 43); `live`: the
--                         turn is live (Droid works or waits), with or
--                         without words
--
--   droid.workstream.open(id)  a row pressed: a promise of { chat }, the
--                         chat to open: the one that holds its lead, else a
--                         new chat resumed on the lead (the proxy decides
--                         which, from what it listed). Failed: the bare
--                         reason (say it as `workstreams.resume_failed`)
--
--   droid.automations()   in a build function: keeps this device's
--                         automations up to date while the node shows (read
--                         again every 30 seconds, as the window comes to the
--                         front, and after any automation action, by any
--                         plugin) and returns a function reading them, nil
--                         until first read, then `{ rows = { Row }, failed =
--                         string? }`. `failed`: the last read failed (`rows`
--                         is empty then; the GPUI page says "Couldn't load
--                         automations on This machine."). Rows run as
--                         Factory's list orders them: setups Droid hasn't
--                         scaffolded first, then by name. A Row:
--     id, name, description?
--     status         "creating" | "running" | "paused" | "degraded" |
--                    "failed" | "active": the list's dot;  tone "info" |
--                    "neutral" | "warning" | "error" | "success" (the dot's
--                    colour)
--     spinner        the dot spins (a pause or resume on its way, a run, a
--                    setup);  tooltip  the dot's ("Pausing…", "Resuming…",
--                    else the status label)
--     chip, chip_label, chip_tooltip?   the detail page's chip: "active" |
--                    "paused" | "active_degraded" | "creating"
--     pane_status_label  the workstream tab's status label ("Active" | "Paused")
--     paused, trigger ("scheduled"), trigger_label ("Scheduled"), runs_on
--                    ("This machine")
--     schedule?      the cron;  schedule_label  the Overview's SCHEDULE
--                    ("Weekdays at 6am UTC", "<cron> (UTC)" with
--                    schedule_raw true: draw it mono, or "Not configured")
--     last_run_label "Nov 3, 2026 · 04:06Z" or "Never", from the listing
--                    alone (the Overview's is history(id)'s)
--     model?, reasoning_effort?, prompt?, working_directory?, last_run_at?
--     run_now_unavailable?   why Run now is off (its tooltip)
--     actions_unavailable?   why every action but Delete is off (a setup)
--     pending?       { session?, waiting_for_input, failed }: a setup under
--                    way (its row opens its session; waiting_for_input:
--                    Factory's Attention dialog first)
--
--   droid.automation      what one automation is asked; each a promise:
--     .history(id)        { last_run_label, success_rate_label ("92%", "—"),
--                         last_run?, runs = { Run },
--                         recent = { Run } (the Dashboard's ten), total,
--                         stats = { days = { { date, succeeded, failed } }
--                         (14 UTC days), runs, runs_label ("RUNS (14D)"),
--                         failed, success_rate?, success_rate_label,
--                         average_duration_label,
--                         sample_label } }. A Run: { id, kind?, status,
--                         outcome ("success" | "failure" | "in_progress" |
--                         "cancelled" | "pending"), outcome_label ("Success",
--                         "Failed", …), event_label ("Run success", …), tone,
--                         started_label ("2026-11-03 04:06", "…
--                         (create)"), duration_label ("42s",
--                         "—"), session?, error? }
--     .events(id, page?)  a page of the Events (ten a page, from 0): { runs
--                         = { Run }, total, page, summary ("1-10 of 18"),
--                         page_label ("Page 1"), has_next }
--     .visual(id, session?)  the run's page as Droid gives it: { exists,
--                         content? (HTML, for a `web` view), isStale }
--     .pause(id), .resume(id), .delete(id)   nil once done (ask Delete's
--                         confirmation first; nothing but Delete while a
--                         setup runs)
--     .edit(id, update)   Save: `update` the whole form, { name, schedule
--                         (plain words or cron; sent as cron), prompt,
--                         description?, model?, reasoning_effort?,
--                         working_directory? }; nil once saved, else
--                         "Failed to save automation: …"
--     .run_now(id)        { chat }: the `[Automation] <name>` chat its run
--                         went to, to open ("Failed to run automation: …")
--     .setup(fields)      Create with session: { chat }, the setup chat
--                         ("Failed to create automation: …"); `fields` the
--                         wizard's: { name, description?, schedule, prompt,
--                         model?, reasoning_effort?, working_directory?,
--                         visualization?, memory?, template? }
--     .review(id, focus?) Review & Improve's Start session: { chat }
--                         ("Failed to start the session: …")
--     .open_session(session, title?)  a run's (or a setup's) Droid session
--                         opened: { chat }, the chat that holds it, else a
--                         new Droid chat bound to it ("Couldn't open the
--                         Droid session: …")
--     .refresh()          the list read again now, for every page
--   droid.reviews()       in a build function: keeps the reviews the chats
--                         shown wait on published while the node shows and
--                         returns a function reading them: `{ [chat] = {
--                         request, kind ("spec" | "mission"),
--                         plan, title?, savings?, handoff, levels,
--                         default_level, tool?, submitting } }`, the levels
--                         Droid's wire names ("off" … "high")
--                         (apps/zgx/src/plugins/droid/spec.rs)
--   droid.review          a review answered or its spec kept; promises:
--     .answer(chat, request, choice, comments)  `choice` { outcome } (Droid's;
--                         "cancel" sends it back) or { level?, new_chat? }
--                         (approve); `comments` { { anchor, body } }, sent
--                         with an approval only. { ok }, { chat } (a new
--                         chat: go to it), or "Failed to continue the spec in
--                         a new chat"
--     .retry(chat, plan, comments)  the comments sent as a message of their
--                         own (a sent-back review's): { ok } or {
--                         feedback_failed }
--     .save(kind, plan, name?)  the save dialog: { path } or nil
--     .file(where, how)   a saved spec (`where` { path? , ref? }, a card's
--                         `saved_file` or `output_ref`): `how` "open"
--                         (its default app), "reveal" (its folder) or
--                         "path" ({ path })
--     .input(chat, tool)  what an answered call asked, read from the chat's
--                         host's run journal: { kind, plan, title?,
--                         state? } (`state`, what its result reads), or nil
--                         when it isn't kept (row 140)
--     .picture(chat, path)  a picture the plan names, read through Droid's
--                         daemon and kept as a file: { src }, or { error }
--                         when Droid couldn't read it; a failure is a
--                         connection's (row 143)
--   droid.missions()      in a build function: keeps this device's
--                         missions (Droid 1.0) read while the node shows
--                         (again as the window comes to the front) and
--                         returns a function reading them: nil until the
--                         page is told, then `{ state ("loading" |
--                         "failed" | "ready"), error?, rows }`, a row `{
--                         id (the orchestrator's session), chat?, title,
--                         repository, state, tone ("active" | "done" |
--                         "paused" | "waiting"), filter ("running" |
--                         "paused" | "completed"), done?, total?,
--                         progress ("3/5", "—"), created? }`, newest first
--                         (apps/zgx/src/plugins/droid/missions_page.rs)
--   droid.mission.open(id)  a row pressed: a promise of { chat }, the chat
--                         holding the mission, else a new one in Mission
--                         mode resumed on it. Failed: the bare reason
--   droid.mission.settings(chat, patch)  the mission's models and skip
--                         switches (`patch` { worker_model?, worker_effort?,
--                         validator_model?, validator_effort?,
--                         skip_scrutiny?, skip_user_testing? }): { ok }
--   droid.mission.pause(chat), .resume(chat)  { ok }
--   droid.mission.worker(chat, worker)  a worker or validator (its session)
--                         opened: a promise of { chat }, its chat under the
--                         orchestrator's, made when it has none
--   droid.mission_worker(chat)  in a build function: a function reading a
--                         worker chat's session, nil for another chat
--   droid.mission_of(chat)  in a build function: a function reading the
--                         orchestrator chat of a mission chat (itself, or a
--                         worker chat's parent), nil for another chat
--   droid.mission_watch(chat)  in a build function (`chat` an orchestrator
--                         chat, or a function giving it): keeps its mission
--                         watched while the node shows; returns a function
--                         reading `{ state ("loading" | "none" | "ready"),
--                         header, models, features, feature, log, sessions,
--                         workers }` (apps/zgx/src/plugins/droid/
--                         mission.rs `published`)
--
--   droid.folder(title?)  a promise of the folder chosen in the window's
--                         folder dialog (its path), or nil ("files" too)
--   and the rules a form asks as it types, answered now (no promise; `{
--   error }` if this plugin may not):
--     .schedule(text)     { cron?, valid (empty or reads), preview? ("Runs
--                         every Monday at 9:00 AM PST (5:00 PM UTC)"),
--                         error?, placeholder }
--     .check_edit(update, initial?)  { errors = { name?, schedule?,
--                         description? }, preview?, ready (Save would send),
--                         changed (a field differs from `initial`'s, the
--                         same fields: Save stays off, "No changes have been
--                         made", until one does) }
--     .filter(opts)       which rows a list shows, from the list as last read
--                         (read it in a build that reads droid.automations()
--                         to follow it): `opts` { query?, trigger? ("all" |
--                         "scheduled"), statuses? ({ "active" | "paused" }),
--                         sessions? (only those aimed at one), sort?
--                         ("none" | "asc" | "desc": by name, before the
--                         paging), page_size?, page? (from 0) } → { ids
--                         (the page's, in order),
--                         matched, total (before the search and filters),
--                         page, page_count, summary ("15 of 18"), applied
--                         (filters set) }
--     .check_setup(fields)  { errors = { name?, schedule?, where?,
--                         instructions?, additional? } }: each wizard
--                         step's, none when it's complete
--     .templates(query?)  { use_cases = { Template }, from_scratch = {
--                         Template } }, as the search leaves them; a
--                         Template: { id, name, description, wizard_title,
--                         schedule?, schedule_label?, prompt,
--                         memory_strategy? }
--     .welcome()          { cards = { { title, eyebrow, runs = { { text,
--                         term } } } } }: `term` runs emphasised
--     .draft(name, description)  Create with Droid: { draft? (the new
--                         chat's composer text; none without a
--                         description), suggestions }
--
-- Daemon extensions in zeron.luau (used only by this plugin):
--   zeron.open { session, beside = lead, add? }  a Droid lead's agent split
--                         beside it (`screens/shell/agent_split`)
--   zeron.need("panel").open_tab { kind, title, icon?, data?, replace? }
--                         `replace`: the tab there by `data.key` is swapped
--                         for this one when its data differs
--   zeron.palette_search(find)  command palette (⌘K) search (two letters or
--                         more): `find(query)` gives rows, or a promise of
--                         them, each `{ id, label, run, section?, hint?,
--                         chat?, time?, mark?, snippets? }`: `chat` a chat it
--                         stands for (drawn as the palette draws it), else
--                         `time` when it last moved and `mark` its agent's;
--                         `hint` a word at its end; `snippets` lines under it,
--                         `{ text, at? }` (`at` the bytes to mark); `run` what
--                         choosing it does. Nil: none.
--   zeron.panel_shown()   active panel `{ key, open, tab }` (`key` "chat:<id>",
--                         `tab` `{ kind, plugin?, plugin_kind? }`), reactive;
--                         nil with none

return function(id: string): any
	local prefix = `plugin.{id}`
	local heard = ui.shared(`{prefix}.droid`, {} :: any)
	local M = {}

	-- How many nodes show `what`; the host told (`action`) only as that
	-- goes from none to some and back.
	local function shown(action: string): () -> ()
		local showing = 0
		local told = false
		local asking = false
		local function tell()
			asking = false
			if (showing > 0) ~= told then
				told = showing > 0
				ui.invoke(`{prefix}.{action}`, told)
			end
		end
		local function soon()
			if not asking then
				asking = true
				ui.after(0, tell)
			end
		end
		return function()
			showing += 1
			soon()
			pcall(ui.on_cleanup, function()
				showing -= 1
				soon()
			end)
		end
	end

	local workstreams = shown("droid_watch")
	function M.workstreams(): () -> any
		workstreams()
		return function(): any
			return (heard:get() or {}).workstreams
		end
	end

	-- How many nodes show each chat; the host told (`droid_watch_session`)
	-- only as a chat goes from none to some and back, as `shown` does.
	local per_chat: { [string]: number } = {}
	local told_chat: { [string]: boolean } = {}
	local asking_chat: { [string]: boolean } = {}
	local function tell_chat(chat: string)
		asking_chat[chat] = nil
		local now = (per_chat[chat] or 0) > 0
		if now ~= (told_chat[chat] == true) then
			told_chat[chat] = if now then true else nil
			ui.invoke(`{prefix}.droid_watch_session`, { chat = chat, on = now })
		end
		if not now then
			per_chat[chat] = nil
		end
	end
	local function soon_chat(chat: string)
		if not asking_chat[chat] then
			asking_chat[chat] = true
			ui.after(0, function()
				tell_chat(chat)
			end)
		end
	end
	function M.session(chat: string): () -> any
		per_chat[chat] = (per_chat[chat] or 0) + 1
		soon_chat(chat)
		pcall(ui.on_cleanup, function()
			per_chat[chat] = (per_chat[chat] or 1) - 1
			soon_chat(chat)
		end)
		return function(): any
			return ((heard:get() or {}).sessions or {})[chat]
		end
	end

	-- What a node shows of a workstream (its Migration tab, its files),
	-- or of a mission (`field` "chat"):
	-- how many nodes show each, the host told (`action`, `{ workstream, on
	-- }`, or `{ [field], on }`) only as one goes from none to some and back,
	-- as `session(chat)` is. Gives the function that holds `workstream` (a row's `id`, or a
	-- function giving it, followed as it changes) for as long as the node
	-- shows, and returns the workstream it reads now.
	local function per_team(action: string, field: string?): (workstream: string | () -> string?) -> () -> string?
		local key = field or "workstream"
		local count: { [string]: number } = {}
		local told: { [string]: boolean } = {}
		local asking: { [string]: boolean } = {}
		local function tell(team: string)
			asking[team] = nil
			local now = (count[team] or 0) > 0
			if now ~= (told[team] == true) then
				told[team] = if now then true else nil
				ui.invoke(`{prefix}.{action}`, { [key] = team, on = now })
			end
			if not now then
				count[team] = nil
			end
		end
		-- (Told once the frame is done; the ask stays until a timer tells it.)
		local function soon(team: string)
			ui.after(0, function()
				if asking[team] then
					tell(team)
				end
			end)
		end
		local function shown(team: string?, by: number)
			if team == nil or team == "" then
				return
			end
			count[team] = (count[team] or 0) + by
			asking[team] = true
			soon(team)
		end
		return function(workstream: string | () -> string?): () -> string?
			local current: string? = nil
			if type(workstream) == "function" then
				ui.effect(function()
					local now = (workstream :: () -> string?)()
					if now ~= current then
						shown(current, -1)
						current = now
						shown(current, 1)
					end
					-- (A timer made here goes with this effect's next run, and
					-- every publish runs it again: at a relaunch they come in a
					-- burst, so each run asks again until one tells the host;
					-- R41 bug C.)
					for team in asking do
						soon(team)
					end
				end)
			else
				current = workstream :: string
				shown(current, 1)
			end
			pcall(ui.on_cleanup, function()
				shown(current, -1)
				current = nil
			end)
			return function(): string?
				return if type(workstream) == "function" then (workstream :: () -> string?)() else workstream :: string
			end
		end
	end

	local reporting = per_team("droid_watch_progress")
	function M.progress(workstream: string | () -> string?): () -> any
		local team = reporting(workstream)
		return function(): any
			return ((heard:get() or {}).progress or {})[team() or ""]
		end
	end

	local filing = per_team("droid_watch_files")
	function M.files(workstream: string | () -> string?): () -> any
		local team = filing(workstream)
		return function(): any
			return ((heard:get() or {}).files or {})[team() or ""]
		end
	end

	-- A workstream's tasks, read while a node shows them (tasks.rs): `{
	-- state, layout, query, ui, groups, none, count, statuses, agents,
	-- unreadable, truncated }`.
	local tasking = per_team("droid_watch_tasks")
	function M.tasks(workstream: string | () -> string?): () -> any
		local team = tasking(workstream)
		return function(): any
			return ((heard:get() or {}).tasks or {})[team() or ""]
		end
	end

	-- A workstream's roster, kept while a node shows it (B17a: the listing
	-- read every 15 s, the lead's `WatchMission` held, apps/zgx/src/plugins/
	-- droid/roster_bridge.rs).
	local rostering = per_team("droid_watch_roster")
	function M.roster(workstream: string | () -> string?): () -> any
		local team = rostering(workstream)
		return function(): any
			return ((heard:get() or {}).roster or {})[team() or ""]
		end
	end

	function M.turn_word(chat: string, line: { text: string?, spinner: boolean?, live: boolean? }?)
		ui.invoke(`{prefix}.droid_turn_word`, {
			chat = chat,
			text = if line and line.text then line.text else ui.null,
			spinner = line ~= nil and line.spinner == true,
			live = if line and line.live == true then true else nil,
		})
	end

	local automations = shown("droid_watch_automations")
	function M.automations(): () -> any
		automations()
		return function(): any
			return (heard:get() or {}).automations
		end
	end

	local function ask(op: string, fields: { [string]: any }?): any
		local asked: { [string]: any } = fields or {}
		asked.op = op
		return ui.call(`{prefix}.droid_call`, asked)
	end

	-- A Tasks tab's view changed: `{ layout?, query?, statuses?, agents?,
	-- open?, sort?, descending? }` (tasks.rs `Shown::set`); used by
	-- tasks_tab.luau for layout, search, Filter (statuses/agents),
	-- Display (sort/descending) and open groups.
	function M.tasks_view(workstream: string, view: { [string]: any }): any
		local asked = table.clone(view)
		asked.workstream = workstream
		return ask("tasks_view", asked)
	end
	local function rule(op: string, fields: { [string]: any }?): any
		local asked: { [string]: any } = fields or {}
		asked.op = op
		return ui.call_sync(`{prefix}.droid_rule`, asked)
	end

	local A = {}
	function A.history(automation: string): any
		return ask("automation_history", { id = automation })
	end
	function A.events(automation: string, page: number?): any
		return ask("automation_events", { id = automation, page = page or 0 })
	end
	function A.visual(automation: string, session: string?): any
		return ask("automation_visual", { id = automation, session = session or ui.null })
	end
	function A.pause(automation: string): any
		return ask("automation_pause", { id = automation })
	end
	function A.resume(automation: string): any
		return ask("automation_resume", { id = automation })
	end
	function A.delete(automation: string): any
		return ask("automation_delete", { id = automation })
	end
	function A.edit(automation: string, update: { [string]: any }): any
		return ask("automation_edit", { id = automation, update = update })
	end
	function A.run_now(automation: string): any
		return ask("automation_run", { id = automation })
	end
	function A.setup(fields: { [string]: any }): any
		return ask("automation_setup", { setup = fields })
	end
	function A.review(automation: string, focus: string?): any
		return ask("automation_review", { id = automation, focus = focus or ui.null })
	end
	function A.schedule(text: string): any
		return rule("schedule", { text = text })
	end
	function A.check_edit(update: { [string]: any }, initial: { [string]: any }?): any
		return rule("automation_check_edit", { update = update, initial = initial or ui.null })
	end
	function A.filter(opts: { [string]: any }): any
		return rule("automation_filter", table.clone(opts))
	end
	function A.open_session(session: string, title: string?): any
		return ask("automation_open_session", { session = session, title = title or ui.null })
	end
	function A.refresh(): any
		return ask("automations_refresh")
	end
	function A.check_setup(fields: { [string]: any }): any
		return rule("automation_check_setup", { setup = fields })
	end
	function A.templates(query: string?): any
		return rule("automation_templates", { query = query or "" })
	end
	function A.welcome(): any
		return rule("automation_welcome")
	end
	function A.draft(name: string?, description: string?): any
		return rule("automation_draft", { name = name or "", description = description or "" })
	end
	M.automation = A

	local reviewing = shown("droid_watch_reviews")
	function M.reviews(): () -> any
		reviewing()
		return function(): any
			return (heard:get() or {}).reviews or {}
		end
	end

	M.review = {
		answer = function(chat: string, request: string, choice: { [string]: any }, comments: { any }?): any
			local asked: { [string]: any } = table.clone(choice)
			asked.chat, asked.request, asked.comments = chat, request, comments or {}
			return ask("review_answer", asked)
		end,
		retry = function(chat: string, plan: string, comments: { any }): any
			return ask("review_retry", { chat = chat, plan = plan, comments = comments })
		end,
		save = function(kind: string, plan: string, name: string?): any
			return ask("review_save", { kind = kind, plan = plan, name = name or ui.null })
		end,
		file = function(where: { path: string?, ref: string? }, how: string): any
			return ask("review_file", { path = where.path or ui.null, ref = where.ref or ui.null, how = how })
		end,
		input = function(chat: string, tool: string): any
			return ask("review_input", { chat = chat, tool = tool })
		end,
		picture = function(chat: string, path: string): any
			return ask("review_picture", { chat = chat, path = path })
		end,
	}

	-- The Missions page (missions_page.rs, missions_page_bridge.rs).
	local listing_missions = shown("droid_watch_missions")
	function M.missions(): () -> any
		listing_missions()
		return function(): any
			return (heard:get() or {}).missions
		end
	end
	M.mission = {
		open = function(id: string): any
			return ask("mission_open", { id = id })
		end,
		settings = function(chat: string, patch: { [string]: any }): any
			return ask("mission_settings", { chat = chat, patch = patch })
		end,
		pause = function(chat: string): any
			return ask("mission_pause", { chat = chat })
		end,
		resume = function(chat: string): any
			return ask("mission_resume", { chat = chat })
		end,
		worker = function(chat: string, worker: string): any
			return ask("mission_worker_open", { chat = chat, worker = worker })
		end,
		-- Entering Mission mode in `cwd`: `{ gate? }` (`gate`: `{ state, level?,
		-- warning }`), the warning acknowledged first with `acknowledge`.
		entry = function(cwd: string, acknowledge: boolean?): any
			return ask("mission_entry", { cwd = cwd, acknowledge = acknowledge == true })
		end,
	}

	-- A mission (mission.rs, mission_watch.rs, mission_bridge.rs): its
	-- orchestrator chat's `WatchMission` held while a node shows it.
	local watching_mission = per_team("droid_watch_mission", "chat")
	function M.mission_watch(chat: string | () -> string?): () -> any
		local of = watching_mission(chat)
		return function(): any
			return ((heard:get() or {}).mission or {})[of() or ""]
		end
	end
	-- The orchestrator chat of a mission chat (itself, or a worker's
	-- parent), nil for any other chat; the window's chats followed while
	-- the node shows (the workstreams' follow holds them).
	function M.mission_of(chat: string | () -> string?): () -> string?
		workstreams()
		return function(): string?
			local c = if type(chat) == "function" then (chat :: () -> string?)() else chat :: string
			return ((heard:get() or {}).mission_chats or {})[c or ""]
		end
	end
	-- A worker chat's session (nil for any other chat).
	function M.mission_worker(chat: string): () -> string?
		workstreams()
		return function(): string?
			return ((heard:get() or {}).mission_workers or {})[chat]
		end
	end

	M.workstream = {
		open = function(workstream: string): any
			return ask("workstream_open", { id = workstream })
		end,
	}

	-- Daemon: New Workstream (apps/zgx/src/plugins/droid/new_workstream.rs):
	-- this device's projects and the one to start on, a folder checked
	-- ({ error?, git }), Start ({ chat }, the launch running on) and Discard
	-- (what was typed); and the launches, `{ [chat] = { step, failed? } }`.
	M.new_workstream = {
		folders = function(chat: string?): any
			return ask("ws_folders", { chat = chat or ui.null })
		end,
		check = function(path: string): any
			return ask("ws_check_folder", { path = path })
		end,
		-- The branch field (B27, branch_choice.rs): a git folder's branches
		-- and setup profiles, and the rules' answer for a choice (its
		-- trigger, note, list, and the verdict on a mode asked for).
		branches = function(path: string, origin: boolean?): any
			return ask("ws_branches", { path = path, origin = origin == true })
		end,
		branch_rule = function(asked: { [string]: any }): any
			return ask("ws_branch_rule", asked)
		end,
		-- A branch picked or created outside a worktree, checked out now
		-- (branch_switch.rs): { path, branch, create?, fromOrigin?,
		-- resolution?, confirmed? }.
		checkout = function(asked: { [string]: any }): any
			return ask("ws_checkout", asked)
		end,
		start = function(form: { [string]: any }): any
			return ask("ws_start", form)
		end,
		-- Daemon (Hackbot HQ): the host the workstream's Droid daemon runs
		-- on, `{ platform, gateway }`.
		host = function(): any
			return ask("ws_host", {})
		end,
		discard = function(chat: string): any
			return ask("ws_discard", { chat = chat })
		end,
	}
	-- Daemon: Workstream settings (workstream_settings.rs): the window's
	-- workstreams with their fields, a rename, a field picked ("" Inherit).
	M.workstream_settings = {
		list = function(): any
			return ask("ws_settings", {})
		end,
		rename = function(chat: string, title: string): any
			return ask("ws_rename", { chat = chat, title = title })
		end,
		pick = function(chat: string, field: string, value: string): any
			return ask("ws_pick", { chat = chat, field = field, value = value })
		end,
	}
	-- Daemon: Settings › Session Defaults (session_defaults.rs): the rows
	-- from Droid's defaults; a row saved by Droid's request field ("" for a
	-- row's null choice), answered with the rows again.
	M.session_defaults = {
		get = function(): any
			return ask("sd_get", {})
		end,
		set = function(key: string, value: any): any
			return ask("sd_set", { key = key, value = value })
		end,
		-- A model's compaction override set to `limit` (as typed) or
		-- removed (nil).
		override = function(model: string, limit: string?): any
			return ask("sd_override", { model = model, limit = limit })
		end,
	}
	-- Daemon: "Set defaults for {mode} Mode" (mode_defaults.rs), kept by the
	-- proxy: opened on a mode ("normal", "spec", "mission"), a row picked,
	-- Confirm (`{panel}` with its error, or `{done, apply?}`), Cancel. Each
	-- answers `{panel = view}` while it's open.
	M.mode_defaults = {
		open = function(mode: string): any
			return ask("md_open", { mode = mode })
		end,
		pick = function(key: string, value: string): any
			return ask("md_pick", { key = key, value = value })
		end,
		confirm = function(chat: string?): any
			return ask("md_confirm", { chat = chat })
		end,
		close = function(): any
			return ask("md_close", {})
		end,
	}
	-- Settings › Daemon › Worktrees (worktrees.rs; B27d, B27e): the folder
	-- and the limit, a project's setup profiles, the editor's rule, Droid's
	-- managed worktrees and a worktree's deletion.
	M.worktrees = {
		settings = function(): any
			return ask("wt_settings", {})
		end,
		limit = function(value: any): any
			return ask("wt_limit", { value = value })
		end,
		profiles = function(path: string): any
			return ask("wt_profiles", { path = path })
		end,
		rule = function(draft: { [string]: any }): any
			return ask("wt_profile_rule", draft)
		end,
		save = function(path: string, draft: { [string]: any }): any
			local asked = table.clone(draft)
			asked.path = path
			return ask("wt_profile_save", asked)
		end,
		delete = function(path: string, id: string): any
			return ask("wt_profile_delete", { path = path, id = id })
		end,
		copy = function(profile: { [string]: any }): any
			return ask("wt_profile_copy", profile)
		end,
		-- Managed worktrees and their deletion (B27e).
		managed = function(): any
			return ask("wt_managed", {})
		end,
		inspect = function(path: string): any
			return ask("wt_inspect", { path = path })
		end,
		cleanup = function(path: string, delete_local: boolean, delete_remote: boolean, force: boolean): any
			return ask("wt_delete", { path = path, ["local"] = delete_local, remote = delete_remote, force = force })
		end,
		-- A Droid chat's archive, guarded (B27f): `{ held }` or `{ archived }`.
		archive_check = function(chat: string): any
			return ask("wt_archive_check", { chat = chat })
		end,
	}
	-- Daemon: Settings › Custom Models (custom_models.rs): Droid's custom
	-- models as rows; one removed by its index and model, as the list
	-- (`revision`) had it, answered with the list again.
	M.custom_models = {
		list = function(): any
			return ask("cm_list", {})
		end,
		remove = function(index: number, model: string, revision: string): any
			return ask("cm_remove", { index = index, model = model, revision = revision })
		end,
		test = function(index: number, model: string, revision: string): any
			return ask("cm_test", { index = index, model = model, revision = revision })
		end,
		-- The editor (custom_model_editor.rs), kept by the proxy: opened on a
		-- row's index or a new model, a change, Save (`{list}` once saved,
		-- else `{editor}` with what to show), Cancel. Each answers
		-- `{editor = view}` while it is open.
		open = function(index: number?): any
			return ask("cm_open", { index = index })
		end,
		edit = function(change: any): any
			return ask("cm_edit", { change = change })
		end,
		save = function(): any
			return ask("cm_save", {})
		end,
		close = function(): any
			return ask("cm_close", {})
		end,
		-- Daemon (deviation 223, claude_plan.rs): the Claude plan's models
		-- added to Droid's, or taken out; each answers with the list again.
		claude_connect = function(): any
			return ask("cm_claude_connect", {})
		end,
		claude_disconnect = function(): any
			return ask("cm_claude_disconnect", {})
		end,
	}
	function M.launches(): any
		workstreams()
		return (heard:get() or {}).launches
	end
	-- Daemon (Hackbot HQ): the chats of Hackbot HQ teams, `{ [chat] = {
	-- role ("lead" | "agent"), cwd?, branch? } }` (droid.rs `hackbot_chats`),
	-- published while a node holds `M.workstreams()`.
	function M.hackbot(chat: string): any
		return ((heard:get() or {}).hackbot_chats or {})[chat]
	end

	function M.folder(title: string?): any
		return ask("folder", { title = title or "" })
	end

	-- A workstream's Shared files tab asked (apps/zgx/src/plugins/droid/
	-- files.rs `OPS`): `op` without its `files_` ("set", "toggle", "folder",
	-- "parent", "open", "open_path", "open_folder", "back", "reload"), the
	-- workstream a row's `id`; a promise of nil, what it changed published.
	function M.file(op: string, workstream: string, fields: { [string]: any }?): any
		local asked: { [string]: any } = if fields then table.clone(fields) else {}
		asked.workstream = workstream
		return ask(`files_{op}`, asked)
	end
	-- A roster's agent opened (`$ru`'s click): a promise of { chat }, its
	-- child chat under the lead's (made the first time), its unread mark
	-- cleared; "not listed" for a "New agent" row.
	function M.roster_open(workstream: string, session: string): any
		return ask("roster_open", { workstream = workstream, session = session })
	end

	-- A lead card's doc request cleared (agent_requests.rs): `{ workstream,
	-- path }` every pending one for that file (Open file), `{ workstream,
	-- session, request }` one (Dismiss).
	function M.attention_clear(asked: { [string]: any }): any
		return ask("attention_clear", asked)
	end

	-- The highlighter's extensions, sent once (5.25 Q7: what is Code).
	function M.file_languages(extensions: { string }): any
		return ask("files_languages", { extensions = extensions })
	end

	function M.droid_chats(): { string }
		local out: { string } = {}
		for chat in (heard:get() or {}).sessions or {} do
			table.insert(out, chat)
		end
		table.sort(out)
		return out
	end

	function M.copy_chats(): { string }
		local out: { string } = {}
		for chat, now in (heard:get() or {}).sessions or {} do
			if not (type(now) == "table" and now.missionAgent == true) then
				table.insert(out, chat)
			end
		end
		table.sort(out)
		return out
	end

	function M.session_act(chat: string, action: { [string]: any }): any
		return ask("session_act", { chat = chat, action = action })
	end

	function M.search(query: string): any
		return ask("search_sessions", { query = query })
	end
	function M.search_open(session: string, title: string?): any
		return ask("search_open", { session = session, title = title or ui.null })
	end

	function M.context_breakdown(chat: string): any
		return ask("context_breakdown", { chat = chat })
	end

	function M.create_skill(chat: string, description: string): any
		return ask("create_skill", { chat = chat, description = description })
	end

	function M.fork(chat: string, title: string): any
		return ask("fork", { chat = chat, title = title })
	end

	function M.rewind_offer(chat: string): any
		local heard_now = heard:get() or {}
		local now = (heard_now.sessions or {})[chat]
		if type(now) == "table" and type(now.rewind) == "table" then
			return now.rewind
		end
		return (heard_now.rewinds or {})[chat]
	end

	function M.rewind(chat: string, message: string): any
		return ask("rewind", { chat = chat, message = message })
	end

	return M
end
