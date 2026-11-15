--!strict
-- One automation (Factory's `automationScheduleDetailPage`; GPUI
-- crates/ui/src/automations/detail.rs): "Automations › <name>" with Edit,
-- the title with its chip and `···`; then Overview or Dashboard, or the
-- edit form in their place (auto_edit.luau).
--
-- Overview: Triggers (Schedule, Runs on), Configuration (Model, Last run,
-- Success rate (7d)), Prompt, then Events: ten a page, the Runs filter
-- (`eventsFilterMenu`: a scheduled automation has Runs alone), a row opening
-- its run's page on the Dashboard (`XY.Visual`), its session a link.
-- Dashboard: the run's page (auto_visual.luau), Factory's Fullscreen in the
-- tabs' trail (R:749175-749222: off, saying why, until there's a page; a
-- dialog titled with the automation's name), "Back to dashboard" while a
-- run's page shows, then Recent runs.

local Text = require("@ds/text")
local Button = require("@ds/button")
local Icon = require("@ds/icon")
local IconButton = require("@ds/icon_button").IconButton
local Badge = require("@ds/badge")
local Tabs = require("@ds/tabs")
local DataTable = require("@ds/data_table")
local Dropdown = require("@ds/dropdown")
local Dialog = require("@ds/dialog").Dialog
local status = require("@ds/status")
local settings = require("@ds/settings")

return function(zeron: any, droid: any, P: any, N: any, V: any, E: any)
	local function muted(text: any): Node
		return Text { text, style = "body", tone = "tertiary", wrap = true }
	end

	local function outcome(run: any, event: boolean): Node
		return Badge.Badge {
			if event then run.event_label else run.outcome_label,
			tone = P.tone(run.tone) :: any,
			size = "sm",
			dot = true,
		}
	end

	-- A run's session, opened: its link (a run with none yet is still
	-- making it, `missingSession`).
	local function session_link(run: any, name: string): Node
		if type(run.session) ~= "string" then
			return ui.div {
				tooltip = zeron.s("automations.events.creating"),
				color = "$text.disabled",
				Icon { name = "arrow-up-right", size = 14 },
			}
		end
		return IconButton {
			icon = "arrow-up-right",
			label = zeron.s("automations.events.go"),
			size = "sm",
			tone = "quiet",
			on_click = function()
				P.go_to_session(run.session, nil)
			end,
		}
	end

	-- ------------------------------------------------------------------
	-- Overview
	-- ------------------------------------------------------------------

	local Events = ui.component(function(props: { automation: string, name: string, on_run: (run: any) -> () }): Node
		local page = ui.use_state(0)
		local answer = ui.use_state(nil :: any)
		local filter = ui.use_state("runs" :: string?)
		local function load()
			answer:set("loading")
			droid.automation.events(props.automation, page:peek()):after(function(a: any)
				answer:set(a)
			end, function(err: any)
				answer:set({ error = P.reason(err) })
			end)
		end
		ui.effect(function()
			page:get()
			ui.after(0, load)
		end)
		local function pager(a: any): Node
			local at = a.page or 0
			return ui.row {
				items = "center",
				gap = "$space.2",
				Text { a.summary, style = "caption", tone = "tertiary", tabular = true },
				Text { a.page_label, style = "caption", tone = "secondary" },
				IconButton {
					icon = "alt-arrow-left",
					label = zeron.s("automations.previous_page"),
					size = "sm",
					tone = "quiet",
					disabled = at <= 0,
					on_click = function()
						if at > 0 then
							page:set(at - 1)
						end
					end,
				},
				IconButton {
					icon = "alt-arrow-right",
					label = zeron.s("automations.next_page"),
					size = "sm",
					tone = "quiet",
					disabled = not a.has_next,
					on_click = function()
						if a.has_next then
							page:set(at + 1)
						end
					end,
				},
			}
		end
		local function runs_filter(): Node
			return Dropdown {
			value = filter :: any,
			tone = "chip",
			search = false,
			width = 180,
			label = zeron.s("automations.events.filter"),
			-- (With its glyph, as Zeron's own chips list their choices: one
			-- without gets a letter tile in the accent.)
			items = { { value = "runs", label = zeron.s("automations.events.filter"), icon = "action-play" } },
			placement = { side = "bottom", align = "start", offset = 4 },
			}
		end
		return ui.column {
			id = "droid-automation-events",
			w_full = true,
			gap = "$space.3",
			ui.presence(function(): string
				local a = answer:get()
				if a == nil or a == "loading" then
					return "loading"
				elseif a.error then
					return "error"
				elseif #(a.runs or {}) == 0 and (a.page or 0) == 0 then
					return "empty"
				end
				local key = { `{a.page}|{a.summary}|{a.has_next}` }
				for _, r in a.runs do
					table.insert(key, `{r.id}|{r.outcome}|{r.duration_label}|{r.session or ""}`)
				end
				return table.concat(key, "\n")
			end, function(key: string): Node
				local a = answer:peek()
				local trail: Node? = if type(a) == "table" and a.runs and key ~= "empty" then pager(a) else nil
				local body: Node
				if key == "loading" then
					body = muted(zeron.t("automations.events.loading"))
				elseif key == "error" then
					body = ui.row {
						gap = "$space.1",
						items = "center",
						muted(zeron.t("automations.events.failed", { error = a.error })),
						Button { tone = "ghost", size = "xs", on_click = load, zeron.t("automations.events.retry") },
					}
				elseif key == "empty" then
					body = muted(zeron.t("automations.events.empty"))
				else
					local runs = a.runs
					body = DataTable {
						label = zeron.s("automations.events.title"),
						columns = {
							{ label = zeron.s("automations.events.timestamp"), w = 170 },
							{ label = zeron.s("automations.events.event") },
							{ label = zeron.s("automations.events.duration"), w = 96 },
							{ label = zeron.s("automations.events.session"), w = 72, align = "end" },
						},
						rows = #runs,
						cell = function(r: number, c: number): Node
							local run = runs[r]
							if c == 1 then
								return Text { run.started_label, style = "body", tone = "secondary", tabular = true, truncate = true, min_w = 0 }
							elseif c == 2 then
								return outcome(run, true)
							elseif c == 3 then
								return Text { run.duration_label, style = "body", tone = "secondary", tabular = true }
							end
							return session_link(run, props.name)
						end,
						on_row = function(r: number)
							props.on_run(runs[r])
						end,
						row_label = function(r: number): string
							return `{runs[r].started_label} {runs[r].event_label}`
						end,
					}
				end
				return ui.column {
					w_full = true,
					gap = "$space.3",
					P.heading(zeron.t("automations.events.title"), ui.row { items = "center", gap = "$space.3", runs_filter(), trail }),
					body,
				}
			end, { w_full = true }),
		}
	end)

	local Overview = ui.component(function(props: { row: () -> any, history: any, on_run: (run: any) -> () }): Node
		local row = props.row()
		return ui.column {
			id = "droid-automation-overview",
			w_full = true,
			gap = "$space.5",
			ui.column {
				w_full = true,
				gap = "$space.2",
				P.heading(zeron.t("automations.overview.triggers")),
				ui.presence(function(): string
					local r = props.row()
					return `{r.schedule_label}|{r.schedule_raw}|{r.runs_on}`
				end, function(): Node
					local r = props.row()
					return P.cells {
						P.cell(zeron.s("automations.overview.schedule"), r.schedule_label, r.schedule_raw),
						P.cell(zeron.s("automations.overview.runs_on"), r.runs_on),
					}
				end, { w_full = true }),
			},
			ui.column {
				w_full = true,
				gap = "$space.2",
				P.heading(zeron.t("automations.overview.configuration")),
				ui.presence(function(): string
					local r = props.row()
					local h = props.history:get()
					local models = P.models():get()
					return `{r.model or ""}|{if models then #models else -1}|{if type(h) == "table" then h.last_run_label else r.last_run_label}|{if type(h) == "table" then h.success_rate_label else "—"}`
				end, function(): Node
					local r = props.row()
					local h = props.history:peek()
					local known = type(h) == "table" and h.last_run_label ~= nil
					return P.cells {
						P.cell(zeron.s("automations.overview.model"), P.model_label(r.model)),
						P.cell(zeron.s("automations.overview.last_run"), if known then h.last_run_label else r.last_run_label),
						P.cell(zeron.s("automations.overview.success_rate"), if known then h.success_rate_label else "—"),
					}
				end, { w_full = true }),
			},
			ui.presence(function(): string
				return props.row().prompt or ""
			end, function(prompt: string): Node
				return P.block(zeron.s("automations.overview.prompt"), Text { prompt, style = "body", wrap = true, selectable = true })
			end, { w_full = true }),
			Events { automation = row.id, name = row.name, on_run = props.on_run },
		}
	end)

	-- ------------------------------------------------------------------
	-- Dashboard
	-- ------------------------------------------------------------------

	local function recent_runs(history: any, name: string): Node
		return ui.presence(function(): string
			local h = history:get()
			if h == nil or h == "loading" then
				return "loading"
			elseif type(h) == "table" and h.error then
				return "error"
			end
			local key = {}
			for _, r in h.recent or {} do
				table.insert(key, `{r.id}|{r.outcome}|{r.duration_label}|{r.session or ""}`)
			end
			return if #key == 0 then "empty" else table.concat(key, "\n")
		end, function(key: string): Node
			local h = history:peek()
			local body: Node
			if key == "loading" then
				body = ui.row { status.Spinner { size = 14 } }
			elseif key == "error" then
				body = muted(h.error)
			elseif key == "empty" then
				body = muted(zeron.t("automations.events.empty"))
			else
				local runs = h.recent
				body = DataTable {
					label = zeron.s("automations.dashboard.recent"),
					columns = {
						{ label = zeron.s("automations.dashboard.started"), w = 170 },
						{ label = zeron.s("automations.dashboard.outcome") },
						{ label = zeron.s("automations.events.duration"), w = 96 },
						{ label = "", w = 132, align = "end" },
					},
					rows = #runs,
					hover = false,
					cell = function(r: number, c: number): Node
						local run = runs[r]
						if c == 1 then
							return Text { run.started_label, style = "body", tone = "secondary", tabular = true, truncate = true, min_w = 0 }
						elseif c == 2 then
							return outcome(run, false)
						elseif c == 3 then
							return Text { run.duration_label, style = "body", tone = "secondary", tabular = true }
						end
						if type(run.session) ~= "string" then
							return ui.div {}
						end
						return Button {
							tone = "ghost",
							size = "xs",
							on_click = function()
								P.go_to_session(run.session, nil)
							end,
							zeron.t("automations.events.go"),
						}
					end,
				}
			end
			return ui.column {
				w_full = true,
				gap = "$space.2",
				P.heading(zeron.t("automations.dashboard.recent")),
				body,
			}
		end, { w_full = true })
	end

	local Dashboard = ui.component(function(props: { row: any, visual: any, run: any, history: any }): Node
		return ui.column {
			id = "droid-automation-dashboard",
			w_full = true,
			gap = "$space.5",
			ui.show(function(): boolean
				return props.run:get() ~= nil
			end, ui.row {
				Button {
					id = "droid-automation-back-to-dashboard",
					tone = "secondary",
					size = "sm",
					on_click = function()
						props.run:set(nil)
					end,
					Icon { name = "alt-arrow-left", size = 14 },
					zeron.t("automations.dashboard.back"),
				},
			}),
			settings.Group {
				ui.column {
					w_full = true,
					ui.row {
						w_full = true,
						px = "$space.4",
						py = "$space.2",
						Text { zeron.t("automations.dashboard.output"), style = "label", tone = "tertiary" },
					},
					ui.div { w_full = true, h = 1, bg = "$border.subtle" },
					ui.column {
						w_full = true,
						-- (Factory's page height, `Vii`: clamp(420px, 65vh, 960px).)
						h = ui.raw(560, "Factory's visual height, within clamp(420px, 65vh, 960px)"),
						V.View { answer = props.visual, h = ui.raw(560, "the visual's card") },
					},
				},
			},
			recent_runs(props.history, props.row.name),
		}
	end)

	-- ------------------------------------------------------------------
	-- The page
	-- ------------------------------------------------------------------

	local function gone(loading: boolean): Node
		return ui.column {
			w_full = true,
			gap = "$space.5",
			P.crumbs {
				{ label = zeron.t("automations.crumb"), on_click = N.list },
				{ label = zeron.t("automations.crumb_automation") },
			},
			muted(zeron.t(if loading then "automations.loading_one" else "automations.gone")),
		}
	end

	local Shown = ui.component(function(props: { automation: string, read: () -> any, tab: string? }): Node
		local id = props.automation
		local function row(): any
			return N.row(props.read(), id)
		end
		local tab = ui.use_state(props.tab or "overview")
		local editing = ui.use_state(false)
		local history = ui.use_state(nil :: any)
		local visual = ui.use_state(nil :: any)
		-- (A run's page asked for from Events; nil: the latest.)
		local run = ui.use_state(nil :: any)
		local full = ui.use_state(false)
		local form = E.new(row())
		P.models()

		-- The runs, read again as a run lands (its `last_run_at`).
		local seen_run: string? = "unread"
		ui.effect(function()
			local r = row()
			local at = if r then (r.last_run_at or "") else nil
			if at ~= nil and at ~= seen_run then
				seen_run = at
				ui.after(0, function()
					droid.automation.history(id):after(function(h: any)
						history:set(h)
					end, function(err: any)
						history:set({ error = P.reason(err) })
					end)
				end)
			end
		end)
		-- The page, for the latest run or the one asked for.
		local seen_visual: string? = nil
		ui.effect(function()
			local on = tab:get() == "dashboard"
			local which = run:get()
			local r = row()
			local key = `{if which then which.session or which.id else "latest"}|{if r then r.last_run_at or "" else ""}`
			if on and key ~= seen_visual then
				seen_visual = key
				ui.after(0, function()
					V.load(id, if which then which.session else nil, visual)
				end)
			end
		end)

		local function on_run(r: any)
			run:set(r)
			tab:set("dashboard")
		end

		local function actions(): Node
			return ui.presence(function(): string
				return if editing:get() then "editing" else "shown"
			end, function(key: string): Node
				if key == "editing" then
					return ui.div {}
				end
				return Button {
					id = "droid-automation-edit",
					tone = "ghost",
					size = "sm",
					disabled = row() ~= nil and row().pending ~= nil,
					on_click = function()
						local r = row()
						if r and r.pending == nil then
							E.fill(form, r)
							editing:set(true)
						end
					end,
					zeron.t("automations.edit"),
				}
			end)
		end

		local function title(): Node
			return ui.presence(function(): string
				local r = row()
				return `{r.name}|{r.chip}|{r.chip_label}|{r.chip_tooltip or ""}|{editing:get()}|{r.paused}|{r.actions_unavailable or ""}`
			end, function(): Node
				local r = row()
				return ui.row {
					w_full = true,
					items = "center",
					gap = "$space.3",
					Text { r.name, style = "title", heading = 1, truncate = true, min_w = 0 },
					ui.row {
						w = 26,
						h = 26,
						shrink = 0,
						items = "center",
						justify = "center",
						rounded = "$radius.sm",
						bg = "$hover",
						color = "$text.secondary",
						tooltip = r.trigger_label,
						Icon { name = "calendar", size = 14 },
					},
					P.chip(r),
					ui.div { grow = 1 },
					if editing:peek() then nil else P.RowMenu { row = r, act = N.act, size = "md" },
				}
			end, { w_full = true })
		end

		-- Factory's Maximize2 (749175-749222): "Fullscreen", or, with no
		-- visual yet, off and "Run the automation to generate a visual
		-- first" (a tooltip is a plain string, so the button is drawn again
		-- as that changes).
		local function fullscreen(): Node
			return ui.presence(function(): string
				return if V.has(visual:get()) then "on" else "off"
			end, function(on: string): Node
				return ui.div {
					tooltip = zeron.s(if on == "on" then "automations.dashboard.fullscreen" else "automations.dashboard.fullscreen_off"),
					IconButton {
						id = "droid-automation-fullscreen",
						icon = "expand-arrows",
						label = zeron.s("automations.dashboard.fullscreen"),
						tooltip = false,
						tone = "quiet",
						size = "sm",
						disabled = on ~= "on",
						on_click = function()
							if V.has(visual:peek()) then
								full:set(true)
							end
						end,
					},
				}
			end)
		end

		local function body(): Node
			return ui.presence(function(): string
				return if editing:get() then "edit" else "tabs"
			end, function(key: string): Node
				if key == "edit" then
					return E.Form {
						form = form,
						on_delete = function()
							N.ask("delete", row())
						end,
					}
				end
				return ui.column {
					w_full = true,
					gap = "$space.5",
					Tabs {
						value = tab,
						look = "underline",
						label = row().name,
						options = {
							{ value = "overview", label = zeron.s("automations.tab.overview") },
							{ value = "dashboard", label = zeron.s("automations.tab.dashboard") },
						},
						trail = ui.show(function(): boolean
							return tab:get() == "dashboard"
						end, fullscreen()),
					},
					ui.presence(function(): string
						return tab:get()
					end, function(which: string): Node
						if which == "dashboard" then
							return Dashboard { row = row(), visual = visual, run = run, history = history }
						end
						return Overview { row = row, history = history, on_run = on_run }
					end, { w_full = true }),
				}
			end, { w_full = true })
		end

		-- (Edit's Cancel · Save, in the crumbs row while the form shows: the
		-- one form for both, filled as editing starts.)
		local function crumbs_row(): Node
			return ui.presence(function(): string
				return `{row().name}|{editing:get()}`
			end, function(): Node
				local trail: Node
				if editing:peek() then
					trail = E.Actions {
						form = form,
						on_cancel = function()
							editing:set(false)
						end,
						on_saved = function()
							editing:set(false)
						end,
					}
				else
					trail = actions()
				end
				return P.crumbs({
					{ label = zeron.t("automations.crumb"), on_click = N.list },
					{ label = row().name },
				}, trail)
			end, { w_full = true })
		end

		return ui.column {
			id = "droid-automation-detail",
			w_full = true,
			gap = "$space.5",
			crumbs_row(),
			title(),
			body(),
			Dialog {
				open = full,
				title = row().name,
				size = "lg",
				cancel = false,
				ui.column {
					w_full = true,
					h = ui.raw(640, "Factory's Fullscreen: the visual 75vh"),
					V.View { answer = visual, h = ui.raw(640, "the visual, full") },
				},
			},
		}
	end)

	-- The page: the automation, or what stands in for it.
	return function(id: string, read: () -> any, tab: string?): Node
		return ui.presence(function(): string
			local list = read()
			if list == nil then
				return "loading"
			end
			return if N.row(list, id) then "shown" else "gone"
		end, function(key: string): Node
			if key == "shown" then
				return Shown { automation = id, read = read, tab = tab }
			end
			return gone(key == "loading")
		end, { w_full = true })
	end
end
