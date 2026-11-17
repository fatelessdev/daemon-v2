--!strict
-- A workstream's Automations tab (Factory's `automationsPane*`,
-- R:562799-567000; GPUI crates/ui/src/automations/pane.rs), a plugin tab
-- in the lead's chat panel (`zeron.tab`, "panel.tabs"). It lists the
-- automations aimed at the workstream's lead or agents (`targetSessionId`,
-- Factory's `iiu`: the workstream row's `sessions`), with a search and a
-- status filter (Active, Paused: either, both or neither checked, `Zac`
-- R:562869-563126); a row opens the pane's detail: "Back to
-- automations", "Scheduled trigger" with Open in Automations, the name,
-- then Overview (Schedule; Run now, Pause / Resume, Edit, Delete; Edit's
-- Name, Description and Schedule) or Dashboard (the last 14 days: runs,
-- success rate, failed runs, average duration, runs per day).
--
-- An automation aimed at a listener agent (its row's `listener`, with a
-- badge in `droid.listeners`; Factory's lookup by `targetSessionId`,
-- R:883881-883885) opens its Overview with the Listener card (`Ncc`,
-- R:566276; first, R:883650) and its Dashboard with the listener's data
-- flow above the stats (`Occ`, R:883700-883716; auto_flow.luau). The card's
-- "Open skills" opens the listener's folder in the workstream's Shared
-- files tab (`R.openFolder(folderPath)` and `onShowFiles`, R:883897-883901;
-- files_link.luau); the flow's Agents and PRs wait for their tabs
-- (deviation 126).

local Text = require("@ds/text")
local Button = require("@ds/button")
local Icon = require("@ds/icon")
local IconButton = require("@ds/icon_button").IconButton
local SearchField = require("@ds/search_field")
local ContextMenu = require("@ds/context_menu")
local EmptyState = require("@ds/empty_state")
local Tabs = require("@ds/tabs")
local TextField = require("@ds/text_field")
local Stat = require("@ds/stat")
local Chart = require("@ds/chart")
local Badge = require("@ds/badge")
local settings = require("@ds/settings")
local Surface = require("@ds/surface")
local status = require("@ds/status")

-- The status filter's rows, in Factory's order (`d3t`, R:562797), each
-- with its glyph (Paused the row menu's Pause glyph).
local STATUSES = { "active", "paused" }

-- An automation's listener: its badge, its session, and what opens its
-- skills' folder (nil without one), or nothing.
type Listener = () -> (any, string?, (() -> ())?, (() -> ())?)
local STATUS_ICON: { [string]: any } = { active = "action-play", paused = "moon" }

return function(zeron: any, droid: any, P: any, N: any, D: any, F: any, A: any)
	local Link = require("./files_link")(zeron, droid)
	-- The sessions the workstream led from `chat` holds (nil: not a lead's).
	local function sessions_of(rows: any, chat: string?): { string }?
		for _, w in rows or {} do
			if w.chat ~= nil and w.chat == chat then
				return w.sessions or {}
			end
		end
		return nil
	end
	local Pane = {}
	Pane.sessions_of = sessions_of

	local function edit_form(row: any, done: () -> ()): Node
		local Form = ui.component(function(): Node
			local name = ui.use_state(row.name or "")
			local description = ui.use_state(row.description or "")
			local schedule = ui.use_state(row.schedule or "")
			local saving = ui.use_state(false)
			local initial = {
				name = row.name,
				description = row.description,
				schedule = row.schedule,
				prompt = row.prompt,
				working_directory = row.working_directory,
				model = row.model,
				reasoning_effort = row.reasoning_effort,
			}
			local function update(): any
				return {
					name = name:get(),
					description = description:get(),
					schedule = schedule:get(),
					prompt = row.prompt or "",
					working_directory = row.working_directory,
					model = row.model,
					reasoning_effort = row.reasoning_effort,
				}
			end
			local function check(): any
				return droid.automation.check_edit(update(), initial)
			end
			return ui.column {
				id = "droid-pane-edit-form",
				w_full = true,
				gap = "$space.3",
				TextField {
					id = "droid-pane-edit-name",
					value = name,
					label = zeron.t("automations.pane.name"),
					placeholder = zeron.s("automations.pane.name_placeholder"),
					error = function(): string?
						return (check().errors or {}).name
					end,
					w_full = true,
				},
				TextField {
					id = "droid-pane-edit-description",
					value = description,
					label = zeron.t("automations.pane.description"),
					placeholder = zeron.s("automations.pane.description_placeholder"),
					w_full = true,
				},
				TextField {
					id = "droid-pane-edit-schedule",
					value = schedule,
					label = zeron.t("automations.pane.schedule"),
					placeholder = droid.automation.schedule("").placeholder,
					hint = function(): string?
						return check().preview
					end,
					error = function(): string?
						return (check().errors or {}).schedule
					end,
					w_full = true,
				},
				ui.row {
					w_full = true,
					justify = "end",
					gap = "$space.2",
					Button { tone = "ghost", size = "sm", on_click = done, zeron.t("automations.pane.cancel") },
					Button {
						id = "droid-pane-edit-save",
						tone = "primary",
						size = "sm",
						disabled = function(): boolean
							local c = check()
							return saving:get() or not c.ready or not c.changed
						end,
						on_click = function()
							local c = check()
							if saving:peek() or not c.ready or not c.changed then
								return
							end
							saving:set(true)
							droid.automation.edit(row.id, update()):after(function()
								saving:set(false)
								done()
							end, function(err: any)
								saving:set(false)
								P.fail(err)
							end)
						end,
						ui.text {
							function(): string
								return zeron.s(if saving:get() then "automations.pane.saving" else "automations.pane.save")
							end,
						},
					},
				},
			}
		end)
		return Form {}
	end

	-- What the Listener card and the flow show, as a key ("" with no badge):
	-- `listener` gives the badge and its session, or nothing.
	local function listener_key(listener: Listener): string
		local badge, session = listener()
		if badge == nil then
			return ""
		end
		local parts = { session or "", badge.name or "", badge.description or "", badge.folder or "", badge.title or "" }
		for _, s in badge.sources or {} do
			table.insert(parts, `{s.key}|{s.label}|{s.detail or ""}`)
		end
		return table.concat(parts, "\n")
	end

	-- Shown while `listener` has a badge, drawn again as it changes.
	local function with_listener(listener: Listener, build: (badge: any, session: string, skills: (() -> ())?, agents: (() -> ())?) -> Node): Node
		return ui.show(
			function(): boolean
				return listener_key(listener) ~= ""
			end,
			ui.presence(function(): string
				return listener_key(listener)
			end, function(_key: string): Node
				local badge, session, skills, agents = listener()
				if badge == nil or session == nil then
					return ui.div {}
				end
				return build(badge, session, skills, agents)
			end, { w_full = true })
		)
	end

	-- The Listener card (Factory's `Ncc`, R:566276; GPUI pane.rs): "Listener"
	-- and the listener's name, its description, its data sources (each
	-- source's mark and label, then the config's own label) or "No data
	-- sources configured", "Open listener agent", and "Open skills" while
	-- the listener has a folder (`s`, R:566426-566440). (Factory's buttons
	-- are Secondary; Zeron's ghost buttons here, as the brief asks.)
	local function listener_card(badge: any, session: string, skills: (() -> ())?): Node
		local sources: { Node } = {}
		for _, s in badge.sources or {} do
			local line: { Node } = {
				ui.div { color = "$text.secondary", shrink = 0, F.glyph(s.glyph, 14) },
				Text { s.label, style = "caption", shrink = 0 },
			}
			if s.detail then
				table.insert(line, Text { s.detail, style = "caption", tone = "tertiary", truncate = true, min_w = 0 })
			end
			table.insert(sources, ui.row {
				class = "droid-pane-listener-source",
				w_full = true,
				items = "center",
				gap = "$space.2",
				table.unpack(line),
			})
		end
		if #sources == 0 then
			table.insert(sources, Text { zeron.t("listener.no_data_sources"), style = "caption", tone = "tertiary" })
		end
		local parts: { Node } = {
			ui.row {
				w_full = true,
				items = "center",
				gap = "$space.2",
				Text { zeron.t("listener.title"), style = "label", shrink = 0 },
				Text { badge.name or "", style = "caption", tone = "tertiary", truncate = true, grow = 1, min_w = 0 },
			},
		}
		if badge.description and badge.description ~= "" then
			table.insert(parts, Text { badge.description, style = "body", tone = "secondary", wrap = true })
		end
		table.insert(parts, ui.column {
			w_full = true,
			gap = "$space.1",
			Text { zeron.t("listener.data_sources"), style = "label", tone = "tertiary" },
			table.unpack(sources),
		})
		table.insert(parts, ui.row {
			Button {
				id = "droid-pane-open-listener-agent",
				tone = "ghost",
				size = "sm",
				on_click = function()
					P.go_to_session(session, badge.title or badge.name)
				end,
				Icon { name = "bot", size = 14 },
				zeron.t("listener.open_agent"),
			},
			if skills
				then Button {
					id = "droid-pane-open-skills",
					tone = "ghost",
					size = "sm",
					on_click = skills,
					Icon { name = "folder", size = 14 },
					zeron.t("listener.open_skills"),
				}
				else nil,
		})
		return settings.Group {
			ui.column {
				id = "droid-pane-listener",
				w_full = true,
				px = "$space.3",
				py = "$space.3",
				gap = "$space.3",
				table.unpack(parts),
			},
		}
	end

	local function overview(row: any, editing: any, listener: Listener): Node
		return ui.presence(function(): string
			return if editing:get() then "edit" else "shown"
		end, function(key: string): Node
			if key == "edit" then
				return edit_form(row, function()
					editing:set(false)
				end)
			end
			local why = row.run_now_unavailable
			return ui.column {
				w_full = true,
				gap = "$space.4",
				with_listener(listener, listener_card),
				settings.Group {
					ui.column {
						w_full = true,
						px = "$space.3",
						py = "$space.2",
						gap = "$space.1",
						Text { zeron.t("automations.pane.schedule"), style = "label", tone = "tertiary" },
						Text { row.schedule_label, style = if row.schedule_raw then "mono" else "body", wrap = true },
					},
				},
				ui.row {
					w_full = true,
					gap = "$space.2",
					wrap = true,
					ui.div {
						tooltip = why,
						Button {
							id = "droid-pane-run-now",
							tone = "secondary",
							size = "sm",
							disabled = why ~= nil,
							on_click = function()
								if why == nil then
									N.act.run_now(row)
								end
							end,
							Icon { name = "action-play", size = 14 },
							zeron.t("automations.pane.run_now"),
						},
					},
					Button {
						id = "droid-pane-pause",
						tone = "secondary",
						size = "sm",
						disabled = row.actions_unavailable ~= nil,
						on_click = function()
							N.act.pause_or_resume(row)
						end,
						Icon { name = if row.paused then "sun" else "moon", size = 14 },
						zeron.t(if row.paused then "automations.pane.resume" else "automations.pane.pause"),
					},
					Button {
						id = "droid-pane-edit",
						tone = "secondary",
						size = "sm",
						disabled = row.actions_unavailable ~= nil,
						on_click = function()
							editing:set(true)
						end,
						Icon { name = "pen", size = 14 },
						zeron.t("automations.pane.edit"),
					},
					Button {
						id = "droid-pane-delete",
						tone = "danger",
						size = "sm",
						on_click = function()
							N.ask("delete", row)
						end,
						Icon { name = "trash-bin-minimalistic", size = 14 },
						zeron.t("automations.pane.delete"),
					},
				},
			}
		end, { w_full = true })
	end

	-- The stats, under the listener's data flow while the automation is
	-- aimed at one (a column, gap 16: R:883700-883716).
	local function dashboard(row: any, listener: Listener): Node
		local Dash = ui.component(function(): Node
			local history = ui.use_state(nil :: any)
			droid.automation.history(row.id):after(function(h: any)
				history:set(h)
			end, function(err: any)
				history:set({ error = P.reason(err) })
			end)
			return ui.presence(function(): string
				local h = history:get()
				if h == nil then
					return "loading"
				end
				return if h.error then "error" else "shown"
			end, function(key: string): Node
				local h = history:peek()
				if key == "loading" then
					return ui.row { w_full = true, justify = "center", py = "$space.6", status.Spinner { size = 18 } }
				elseif key == "error" then
					return Text { h.error, style = "body", tone = "danger", wrap = true }
				end
				local s = h.stats or {}
				local days = s.days or {}
				local x: { string } = {}
				local ok: { number } = {}
				local bad: { number } = {}
				for _, d in days do
					table.insert(x, string.sub(tostring(d.date), 6))
					table.insert(ok, d.succeeded or 0)
					table.insert(bad, d.failed or 0)
				end
				local function tile(label: string, value: string): Node
					return Surface {
						kind = "raised",
						grow = 1,
						basis = 0,
						min_w = 0,
						p = "$space.3",
						rounded = "$radius.md",
						Stat { value = value, label = label },
					}
				end
				return ui.column {
					id = "droid-pane-dashboard",
					w_full = true,
					gap = "$space.3",
					ui.row {
						w_full = true,
						gap = "$space.2",
						tile(s.runs_label or "", tostring(s.runs or 0)),
						tile(zeron.s("automations.pane.success_rate"), s.success_rate_label or "—"),
					},
					ui.row {
						w_full = true,
						gap = "$space.2",
						tile(zeron.s("automations.pane.failed_runs"), tostring(s.failed or 0)),
						tile(zeron.s("automations.pane.average"), s.average_duration_label or "—"),
					},
					Surface {
						kind = "raised",
						w_full = true,
						p = "$space.3",
						gap = "$space.2",
						rounded = "$radius.md",
						ui.row {
							w_full = true,
							items = "center",
							gap = "$space.3",
							Text { zeron.t("automations.pane.per_day"), style = "label", grow = 1 },
							ui.row { items = "center", gap = "$space.1", Badge.Dot { tone = "success", size = 6 }, Text { zeron.t("automations.pane.succeeded"), style = "caption", tone = "secondary" } },
							ui.row { items = "center", gap = "$space.1", Badge.Dot { tone = "danger", size = 6 }, Text { zeron.t("automations.pane.failed_label"), style = "caption", tone = "secondary" } },
						},
						Chart {
							label = zeron.s("automations.pane.per_day"),
							height = 140,
							data = function(): any
								return {
									type = "bar",
									stacked = true,
									legend = false,
									x = x,
									series = {
										{ name = zeron.s("automations.pane.succeeded"), color = { token = "$success" }, values = ok },
										{ name = zeron.s("automations.pane.failed_label"), color = { token = "$danger" }, values = bad },
									},
								}
							end,
						},
						Text { s.sample_label or "", style = "caption", tone = "tertiary" },
					},
				}
			end, { w_full = true })
		end)
		return ui.column {
			w_full = true,
			gap = "$space.4",
			with_listener(listener, F.View),
			Dash {},
		}
	end

	local function detail(row: any, back: () -> (), listener: Listener): Node
		local Detail = ui.component(function(): Node
			local tab = ui.use_state("overview")
			local editing = ui.use_state(false)
			return ui.column {
				id = "droid-pane-detail",
				w_full = true,
				gap = "$space.3",
				ui.row {
					Button {
						id = "droid-pane-back",
						tone = "ghost",
						size = "sm",
						on_click = back,
						Icon { name = "alt-arrow-left", size = 14 },
						zeron.t("automations.pane.back"),
					},
				},
				ui.row {
					w_full = true,
					items = "center",
					gap = "$space.2",
					ui.div { color = "$text.tertiary", Icon { name = "calendar", size = 14 } },
					Text { zeron.t("automations.pane.trigger"), style = "caption", tone = "tertiary", grow = 1 },
					IconButton {
						id = "droid-pane-open-in",
						icon = "arrow-up-right",
						label = zeron.s("automations.pane.open_in"),
						size = "sm",
						tone = "quiet",
						on_click = function()
							N.detail(row.id)
							zeron.open({ plugin = "droid", page = "automations" })
						end,
					},
				},
				ui.row {
					w_full = true,
					items = "center",
					gap = "$space.2",
					P.dot(row),
					Text { row.name, style = "heading", wrap = true, grow = 1, min_w = 0 },
				},
				Tabs {
					value = tab,
					look = "underline",
					size = "sm",
					options = {
						{ value = "overview", label = zeron.s("automations.tab.overview") },
						{ value = "dashboard", label = zeron.s("automations.tab.dashboard") },
					},
				},
				ui.presence(function(): string
					return tab:get()
				end, function(which: string): Node
					return if which == "dashboard" then dashboard(row, listener) else overview(row, editing, listener)
				end, { w_full = true }),
			}
		end)
		return Detail {}
	end

	local function row_card(row: any, open: () -> ()): Node
		return Surface {
			class = "droid-pane-row",
			kind = "plain",
			interactive = true,
			w_full = true,
			px = "$space.3",
			py = "$space.2",
			rounded = "$radius.md",
			role = "button",
			label = row.name,
			on_click = open,
			ui.row {
				w_full = true,
				items = "center",
				gap = "$space.3",
				P.dot(row),
				ui.column {
					grow = 1,
					min_w = 0,
					gap = "$zeron.space.hair",
					Text { row.name, style = "body", truncate = true, min_w = 0 },
					Text { `{zeron.s("automations.pane.trigger")} · {row.schedule_label}`, style = "caption", tone = "tertiary", truncate = true, min_w = 0 },
				},
				Text { row.pane_status_label, style = "caption", tone = "tertiary", shrink = 0 },
			},
		}
	end

	-- The tab: `chat`, the lead's chat it's on.
	Pane.View = ui.component(function(props: { chat: string?, panel: any }): Node
		local read = droid.automations()
		local teams = droid.workstreams()
		-- The workstream's listeners (keyed by their sessions), read while
		-- the tab shows: its row is the one led from this chat.
		local function team(): string?
			for _, w in teams() or {} do
				if w.chat ~= nil and w.chat == props.chat then
					return w.id
				end
			end
			return nil
		end
		local listeners = droid.listeners(team)
		-- Automation `id`'s listener: its badge and session, or nothing.
		-- (Its skills' folder opened in the workstream's Shared files tab.)
		local open = Link.opener(props.panel)
		local function listener_of(id: string): Listener
			return function(): (any, string?, (() -> ())?)
				local r = N.row(read(), id)
				local session = r and r.listener
				if type(session) ~= "string" then
					return nil, nil, nil
				end
				local badge = listeners()[session]
				if badge == nil then
					return nil, nil, nil
				end
				local folder = badge.folder
				local workstream = team()
				local skills = if type(folder) == "string" and folder ~= "" and workstream
					then function()
						open.folder(workstream, folder)
					end
					else nil
				-- (The flow's Agents: the Agents tab, this listener's agents
				-- only, `onSelectAgents`, R:883707.)
				local panel = props.panel
				local agents = if panel
					then function()
						A.tab(panel, session)
					end
					else nil
				return badge, session, skills, agents
			end
		end
		local query = ui.use_state("")
		-- The statuses checked, in `STATUSES`' order; none checked, all
		-- shown (Factory's `statusFilters`, empty by default, R:562897).
		local wanted = ui.use_state({} :: { string })
		local chosen = ui.use_state(nil :: string?)
		local function statuses(): { string }?
			local w = wanted:get()
			return if #w == 0 then nil else w
		end
		-- A row pressed: out if it was in, else in, kept in `STATUSES`' order
		-- (R:562923-562931).
		local function toggle(status: string)
			local now = wanted:peek()
			local out: { string } = {}
			for _, s in STATUSES do
				local was = table.find(now, s) ~= nil
				if (s == status) ~= was then
					table.insert(out, s)
				end
			end
			wanted:set(out)
		end
		local function shown(): any
			local sessions = sessions_of(teams(), props.chat)
			return droid.automation.filter {
				query = query:get(),
				statuses = statuses(),
				sessions = sessions or {},
			}
		end
		local function clear()
			query:set("")
			wanted:set({})
		end
		-- The filter's menu: Active and Paused, each ticked while checked, a
		-- press toggling it with the menu left open (Factory's `lh`,
		-- R:563094, its rows `d3t`'s, R:562910-562914, no "All"). Zeron's
		-- ticked rows hung from a trigger's end: ds/panel_home's own menu
		-- (906-1031), its toggle kept open as screens/panel/home's
		-- `lanes_options` keeps its own (942-951).
		local filter_open = ui.use_state(false)
		local open_at: ((x: number, y: number) -> boolean)? = nil
		local trigger_ref = ui.ref()
		local function applied(): number
			return #wanted:get()
		end
		local function filter_label(): string
			local n = applied()
			return if n == 0 then zeron.s("automations.pane.filter") else zeron.s("automations.pane.filter_applied", { n = n })
		end
		local function status_filter(): Node
			return ContextMenu {
				open = filter_open,
				label = zeron.s("automations.pane.filter"),
				shrink = 0,
				hook = function(at: (x: number, y: number) -> boolean)
					open_at = at
				end,
				items = function(): { any }
					local out: { any } = {}
					for _, s in STATUSES do
						table.insert(out, {
							label = zeron.s(`automations.pane.status.{s}`),
							icon = STATUS_ICON[s],
							checked = function(): boolean
								return table.find(wanted:get(), s) ~= nil
							end,
							keep_open = true,
							on_select = function()
								toggle(s)
							end,
						})
					end
					return out
				end,
				-- (The chips' size, Zeron's bar control (ds/button `xs`): the
				-- glyph, and the count of statuses checked while there are
				-- any, as Factory's filter button shows it, `aY` R:124551. It
				-- opens the menu under it, from its end, as ds/panel_home's
				-- "…" opens its own.)
				Button {
					ref = trigger_ref,
					id = "droid-automations-pane-filter",
					tone = "ghost",
					size = "xs",
					label = filter_label,
					-- (A tooltip is a string, never followed: what the
					-- button is; the count shows on it.)
					tooltip = zeron.s("automations.pane.filter"),
					on_click = function()
						local el, at = trigger_ref:peek(), open_at
						if not (el and at) then
							return
						end
						local menu_w = (ui.theme.get("zeron.menu.width") :: number?) or 232
						local x, y, w, h = el.x or 0, el.y or 0, el.width or 0, el.height or 0
						at(x + w - menu_w, y + h + 4)
					end,
					Icon { name = "tuning", size = 12 },
					ui.show(function(): boolean
						return applied() > 0
					end, Badge.Count { n = applied }),
				},
			}
		end
		local function toolbar(): Node
			return ui.row {
			w_full = true,
			items = "center",
			gap = "$space.2",
			SearchField { value = query, placeholder = zeron.s("automations.pane.search"), size = "sm", grow = 1 },
			status_filter(),
			}
		end
		local function empty(title: any, body: any?, action: any?): Node
			return EmptyState { icon = "clock-circle", title = title, body = body, action = action, size = "sm" }
		end
		return ui.column {
			id = "droid-automations-pane",
			w_full = true,
			h_full = true,
			ui.scroll {
				w_full = true,
				h_full = true,
				fade = { 16, 16 },
				fade_overflow = true,
				ui.column {
					w_full = true,
					p = "$space.3",
					gap = "$space.3",
					-- (Outside the list's redraws, so the search keeps its focus.)
					ui.show(function(): boolean
						local list = read()
						if chosen:get() and N.row(list, chosen:get()) then
							return false
						end
						return list ~= nil and #list.rows > 0 and shown().total > 0
					end, toolbar()),
					ui.presence(function(): string
						local id = chosen:get()
						local list = read()
						if id and N.row(list, id) then
							local r = N.row(list, id)
							return `detail:{id}|{r.name}|{r.tone}|{r.spinner}|{r.paused}|{r.schedule_label}|{r.run_now_unavailable or ""}|{r.actions_unavailable or ""}`
						end
						if list == nil then
							return "loading"
						end
						if list.failed and #list.rows == 0 then
							return "failed"
						end
						local s = shown()
						if s.total == 0 then
							return "empty"
						end
						if s.matched == 0 then
							return "none"
						end
						local by: { [string]: any } = {}
						for _, r in list.rows do
							by[r.id] = r
						end
						local key = {}
						for _, id2 in s.ids do
							local r = by[id2]
							table.insert(key, `{r.id}|{r.name}|{r.tone}|{r.spinner}|{r.schedule_label}|{r.pane_status_label}`)
						end
						return "list\n" .. table.concat(key, "\n")
					end, function(key: string): Node
						local list = read()
						if string.sub(key, 1, 7) == "detail:" then
							local id = chosen:peek()
							return detail(N.row(list, id), function()
								chosen:set(nil)
							end, listener_of(id))
						end
						if key == "loading" then
							return empty(zeron.t("automations.pane.loading"))
						elseif key == "failed" then
							return empty(zeron.t("automations.pane.failed"), zeron.t("automations.pane.failed_body"), {
								label = zeron.t("automations.pane.retry"),
								on_click = function()
									droid.automation.refresh():after(function() end, P.fail)
								end,
							})
						elseif key == "empty" then
							return empty(zeron.t("automations.pane.empty"), zeron.t("automations.pane.empty_body"))
						elseif key == "none" then
							return empty(zeron.t("automations.pane.no_match"), nil, { label = zeron.t("automations.pane.clear"), on_click = clear })
						end
						local s = shown()
						local by: { [string]: any } = {}
						for _, r in list.rows do
							by[r.id] = r
						end
						local rows: { Node } = {}
						for _, id in s.ids do
							local r = by[id]
							table.insert(rows, row_card(r, function()
								chosen:set(r.id)
							end))
						end
						return ui.column { w_full = true, gap = "$space.1", table.unpack(rows) }
					end, { w_full = true }),
				},
			},
			D.View(),
		}
	end)

	return Pane
end
