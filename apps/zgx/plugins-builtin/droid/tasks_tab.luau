--!strict
-- A workstream's Tasks tab: the Factory desktop app's (1.28.0) workstream
-- tasks (`J4h` R28:397851, its right-pane tab "tasks", launcher row "Tasks"
-- / "What the workstream is working on" with `fe.ClipboardList`,
-- R28:389778), a plugin tab in the lead's chat panel.
--
-- What it shows is decided in Rust (apps/zgx/src/plugins/droid/tasks.rs,
-- published as `tasks[workstream]`): the tasks read from the shared folder,
-- grouped, searched, filtered and sorted as Factory's `jeo`, laid out as the
-- List's groups (`Y$l`) or the Board's columns (`J$l`). The tab draws it and
-- sends what the person changes (`droid.tasks_view`): the layout, the search
-- (`Neo`: ID, title and notes), Filter (status and agent), Display (sort by
-- and direction), and a group folded or opened.
--
-- - A row: its status mark (`CMn`), its id (`Leo`), its title, the line
--   under it (`Beo`), its status in words on hover (`H$l`). Pressed, it
--   opens to its notes and links ("Expand"/"Collapse"): an agent opens its
--   chat beside the lead, a file the Shared files tab at it, a page the
--   browser.
-- - The Board: a column per group with its count, an empty column's
--   words (`_eo`).
-- - Empty: "Loading tasks", "No tasks yet" with its words, "No tasks match
--   “{query}”" (search) or "No tasks match these filters".
--
-- Not yet here (deviation 255): filter chips row, F / Shift+F shortcuts,
-- the task view pane and the experiments block.
--
--   local Tasks = require("./tasks_tab")(zeron, droid, Agents)
--   Tasks.KIND, Tasks.offered(workstream), Tasks.tab(panel, chat), Tasks.View { chat }

local Text = require("@ds/text")
local Icon = require("@ds/icon")
local ListRow = require("@ds/list_row").ListRow
local EmptyState = require("@ds/empty_state")
local SearchField = require("@ds/search_field")
local Segmented = require("@ds/segmented")
local menu_button = require("./menu_button")

-- `CMn`'s marks in Zeron's set.
local MARK: { [string]: string } = {
	waiting_on_you = "status-input",
	in_review = "eye",
	in_progress = "status-working",
	todo = "clock-circle",
	other = "info-circle",
	done = "status-done",
	canceled = "close-circle",
}

return function(zeron: any, droid: any, Agents: any)
	local M = {}
	M.KIND = "droid-tasks"
	local Link = require("./files_link")(zeron, droid)

	-- The workstream led from `chat`.
	local function workstream_of(chat: string): () -> string?
		local teams = droid.workstreams()
		return function(): string?
			for _, w in teams() or {} do
				if w.chat ~= nil and w.chat == chat then
					return w.id
				end
			end
			return nil
		end
	end

	-- Whether the launcher offers Tasks: once the workstream has a task
	-- (`TR = F0.hasTasks || …`, R28:408910).
	function M.offered(workstream: () -> string?): () -> boolean
		local tasks = droid.tasks(workstream)
		return function(): boolean
			local t = tasks()
			return type(t) == "table" and (t.count or 0) > 0
		end
	end

	function M.tab(panel: any, chat: string)
		panel.open_tab {
			kind = M.KIND,
			title = zeron.s("tasks.tab"),
			icon = "clipboard",
			data = { chat = chat, key = `{M.KIND}:{chat}` },
		}
	end

	-- `Leo`: TASK-n as is, else its first 9.
	local function short_id(id: string): string
		if string.match(id, "^TASK%-[1-9]%d*$") then
			return id
		end
		return if #id > 9 then string.sub(id, 1, 8) .. "…" else id
	end

	local function words(said: any): string?
		if type(said) ~= "table" then
			return nil
		end
		if type(said.raw) == "string" then
			return said.raw
		end
		return zeron.s(`tasks.state.{said.key}`)
	end

	-- A value kept here and in the proxy: set here, it is sent; set there,
	-- it is followed. What comes back of what was sent is its echo, not a change.
	local function kept(published: () -> string, send: (string) -> ()): any
		local here = ui.use_state(published())
		local last = here:peek()
		local heard = last
		local pending: { string } = {}
		ui.effect(function()
			local v = published()
			if v == heard then
				return
			end
			heard = v
			local at = table.find(pending, v)
			if at then
				for _ = 1, at do
					table.remove(pending, 1)
				end
				return
			end
			table.clear(pending)
			last = v
			here:set(v)
		end)
		ui.effect(function()
			local v = here:get()
			if v == last then
				return
			end
			last = v
			table.insert(pending, v)
			send(v)
		end)
		return here
	end

	M.View = ui.component(function(props: { chat: string? }): Node
			local chat = props.chat or ""
			local workstream = workstream_of(chat)
			local now = droid.tasks(workstream)
			local panel = zeron.context("panel")
			local function set_view(fields: { [string]: any })
				local ws = workstream()
				if ws then
					droid.tasks_view(ws, fields):after(function() end, function() end)
				end
			end
			local query = ui.use_state("")
			local layout = kept(function(): string
				local t = now()
				return if type(t) == "table" and type(t.layout) == "string" then t.layout else "list"
			end, function(v: string)
				set_view({ layout = v })
			end)
			local open_rows = ui.use_state({} :: { [string]: boolean })
			-- (What the person changes goes to the proxy, which lays it out:
			-- once a change, as each answer publishes again and the
			-- workstreams read here move with it.)
			local sent: { [string]: string } = {}
			local function send(field: string, value: string)
				local ws = workstream()
				if ws and sent[field] ~= `{ws}\0{value}` then
					sent[field] = `{ws}\0{value}`
					droid.tasks_view(ws, { [field] = value }):after(function() end, function() end)
				end
			end
			ui.effect(function()
				send("query", query:get())
			end)

			local function has_in(list: { string }?, value: string): boolean
				if type(list) ~= "table" then
					return false
				end
				for _, item in list do
					if item == value then
						return true
					end
				end
				return false
			end

			local function filter_count(): number
				local t = now()
				if type(t) ~= "table" or type(t.ui) ~= "table" then
					return 0
				end
				return #(t.ui.statuses or {}) + #(t.ui.agents or {})
			end

			local function current_sort(): string
				local t = now()
				if type(t) == "table" and type(t.ui) == "table" and type(t.ui.sort) == "string" then
					return t.ui.sort
				end
				return "updated"
			end

			local function is_descending(): boolean
				local t = now()
				if type(t) == "table" and type(t.ui) == "table" and type(t.ui.descending) == "boolean" then
					return t.ui.descending
				end
				return true
			end

			local function toggle_filter(field: "statuses" | "agents", value: string)
				if field == "statuses" and value == "waiting_on_you" then
					return
				end
				local t = now()
				if not (t and t.ui) then
					return
				end
				local next_list: { string } = {}
				local found = false
				for _, item in t.ui[field] or {} do
					if item == value then
						found = true
					elseif field ~= "statuses" or item ~= "waiting_on_you" then
						table.insert(next_list, item)
					end
				end
				if not found then
					table.insert(next_list, value)
				end
				set_view({ [field] = next_list })
			end

			local function clear_filters()
				set_view({ statuses = {}, agents = {} })
			end

			local function open_link(l: any)
				local ws = workstream()
				if l.kind == "session" and ws then
					Agents.open_agent(ws, l.session, chat, false)
				elseif l.kind == "document" and ws then
					Link.opener(panel).path(ws, l.path)
				elseif type(l.url) == "string" then
					zeron.open_url(l.url)
				end
			end

			local function link_row(l: any): Node
				local label = l.label or l.name or l.path or l.url or l.session or ""
				local icon = if l.kind == "session" then "bot" elseif l.kind == "pull_request" then "pull-request" elseif l.kind == "document" then "document" else "global"
				return ListRow {
					class = "droid-task-link",
					label = tostring(label),
					on_click = function()
						open_link(l)
					end,
					ui.row {
						w_full = true,
						px = "$space.2",
						py = "$space.1",
						gap = "$space.2",
						items = "center",
						Icon { name = icon, size = 14, color = "$text.secondary" },
						Text { tostring(label), style = "body", truncate = true, min_w = 0, shrink = 1 },
					},
				}
			end

			local function task_row(t: any): Node
				local expanded = open_rows:peek()[t.id] == true
				local line = words(t.line)
				local body: { Node } = {}
				if expanded then
					table.insert(body, Text {
						if type(t.notes) == "string" and t.notes ~= "" then t.notes else zeron.s("tasks.view.no_description"),
						style = "body",
						tone = "secondary",
						wrap = true,
					})
					for _, l in t.links or {} do
						table.insert(body, link_row(l))
					end
				end
				return ui.column {
					id = `droid-task-{t.id}`,
					w_full = true,
					gap = "$space.1",
					ListRow {
						class = "droid-task-row",
						label = zeron.s(if expanded then "tasks.row.collapse" else "tasks.row.expand") .. ": " .. t.title,
						on_click = function()
							local rows = table.clone(open_rows:peek())
							rows[t.id] = if rows[t.id] then nil else true
							open_rows:set(rows)
						end,
						ui.row {
							w_full = true,
							px = "$space.2",
							py = "$space.1",
							gap = "$space.2",
							items = "start",
							ui.div {
								pt = 2,
								tooltip = words(t.state),
								Icon { name = MARK[t.group] or "info-circle", size = 14, color = if t.group == "waiting_on_you" then "$zeron.tone.warning.ink" else "$text.secondary" },
							},
							ui.column {
								grow = 1,
								min_w = 0,
								gap = 2,
								ui.row {
									gap = "$space.2",
									items = "center",
									min_w = 0,
									Text { short_id(t.id), style = "caption", tone = "tertiary", shrink = 0 },
									Text { t.title, style = "body", truncate = true, min_w = 0, shrink = 1 },
								},
								if line then Text { line, style = "caption", tone = "secondary", truncate = true } else nil,
							},
						},
					},
					if #body > 0 then ui.column { w_full = true, pl = "$space.6", gap = "$space.1", table.unpack(body) } else nil,
				}
			end

			local function heading(g: any, toggle: (() -> ())?): Node
				local name = zeron.s(`tasks.group.{g.group}`)
				return ui.row {
					id = `droid-tasks-head-{g.group}`,
					role = if toggle then "button" else nil,
					label = name,
					expanded = if toggle then g.open else nil,
					cursor = if toggle then "pointer" else nil,
					items = "center",
					gap = "$space.2",
					px = "$space.2",
					py = "$space.1",
					rounded = "$radius.md",
					hover = if toggle then { bg = "$hover" } else nil,
					on_click = toggle,
					if toggle then Icon { name = if g.open then "alt-arrow-down" else "alt-arrow-right", size = 12, color = "$text.tertiary" } else nil,
					Icon { name = MARK[g.group] or "info-circle", size = 14, color = "$text.secondary" },
					Text { name, style = "label" },
					Text { tostring(#g.tasks), style = "caption", tone = "tertiary" },
				}
			end

			local function fold(g: any)
				local ws, t = workstream(), now()
				if not (ws and t and t.ui) then
					return
				end
				local open: { string } = {}
				for _, o in t.ui.open or {} do
					if o ~= g.group then
						table.insert(open, o)
					end
				end
				if not g.open then
					table.insert(open, g.group)
				end
				droid.tasks_view(ws, { open = open }):after(function() end, function() end)
			end

			local function list(t: any): Node
				local out: { Node } = {}
				for _, g in t.groups or {} do
					local rows: { Node } = { heading(g, function()
						fold(g)
					end) }
					if g.open then
						for _, task in g.tasks do
							table.insert(rows, task_row(task))
						end
					end
					table.insert(out, ui.column { id = `droid-tasks-group-{g.group}`, role = "group", label = zeron.s(`tasks.group.{g.group}`), w_full = true, gap = "$zeron.list.gap", table.unpack(rows) })
				end
				return ui.scroll { id = "droid-tasks-list", w_full = true, grow = 1, ui.column { w_full = true, gap = "$space.3", px = "$space.2", table.unpack(out) } }
			end

			local function board(t: any): Node
				local cols: { Node } = {}
				for _, g in t.groups or {} do
					local cards: { Node } = { heading(g, nil) }
					if #g.tasks == 0 then
						table.insert(cards, EmptyState {
							title = zeron.s(`tasks.empty.{g.group}.title`),
							body = zeron.s(`tasks.empty.{g.group}.description`),
							size = "sm",
						})
					end
					for _, task in g.tasks do
						table.insert(cards, task_row(task))
					end
					table.insert(cols, ui.column { id = `droid-tasks-column-{g.group}`, role = "group", label = zeron.s(`tasks.group.{g.group}`), w = 260, shrink = 0, gap = "$space.1", table.unpack(cards) })
				end
				return ui.scroll_x { id = "droid-tasks-board", w_full = true, grow = 1, ui.row { gap = "$space.3", px = "$space.2", items = "start", table.unpack(cols) } }
			end

			local function key(): string
				local t = now()
				if type(t) ~= "table" then
					return "loading"
				end
				local out = { tostring(t.state), tostring(t.layout), tostring(t.none), tostring(t.count) }
				for _, g in t.groups or {} do
					table.insert(out, `#{g.group}|{tostring(g.open)}`)
					for _, task in g.tasks do
						table.insert(out, `{task.id}|{task.title}|{task.group}|{tostring(open_rows:get()[task.id])}|{tostring(task.updated_at)}|{#(task.links or {})}`)
					end
				end
				return table.concat(out, "\n")
			end

			local function filter_label(): string
				local n = filter_count()
				return if n > 0 then `{zeron.s("tasks.filter.label")} {n}` else zeron.s("tasks.filter.label")
			end
			local function toolbar_disabled(): boolean
				local t = now()
				return type(t) ~= "table" or t.statuses == nil
			end
			local filter_control = menu_button(zeron.s("tasks.filter.label"), function(): { any }?
				local t = now()
				if type(t) ~= "table" or t.statuses == nil then
					return nil
				end
				local out: { any } = { { heading = zeron.s("tasks.filter.status") } }
				for _, s in t.statuses do
					local value = s.value
					table.insert(out, {
						label = zeron.s(`tasks.group.{value}`),
						trail = tostring(s.count or 0),
						keep_open = true,
						checked = function(): boolean
							local cur = now()
							return type(cur) == "table" and type(cur.ui) == "table" and has_in(cur.ui.statuses, value)
						end,
						on_select = function()
							toggle_filter("statuses", value)
						end,
					})
				end
				if type(t.agents) == "table" and #t.agents > 0 then
					table.insert(out, { heading = zeron.s("tasks.filter.agent") })
					for _, a in t.agents do
						local value = a.value
						local agent_label = if value == "_none" then zeron.s("tasks.filter.unassigned") else tostring(a.label or value)
						table.insert(out, {
							label = agent_label,
							trail = tostring(a.count or 0),
							keep_open = true,
							checked = function(): boolean
								local cur = now()
								return type(cur) == "table" and type(cur.ui) == "table" and has_in(cur.ui.agents, value)
							end,
							on_select = function()
								toggle_filter("agents", value)
							end,
						})
					end
				end
				if filter_count() > 0 then
					table.insert(out, { separator = true })
					table.insert(out, {
						label = zeron.s("tasks.filter.clear"),
						on_select = clear_filters,
					})
				end
				return out
			end, {
				id = "droid-tasks-filter",
				tone = "ghost",
				size = "xs",
				label = filter_label,
				tooltip = zeron.s("tasks.filter.label"),
				disabled = toolbar_disabled,
				Icon { name = "tuning", size = 12 },
				Text { filter_label, style = "caption" },
			})

			local display_control = menu_button(zeron.s("tasks.sort.display"), function(): { any }?
				local t = now()
				if type(t) ~= "table" or t.statuses == nil then
					return nil
				end
				return {
					{ heading = zeron.s("tasks.sort.sort_by") },
					{
						label = zeron.s("tasks.sort.updated"),
						keep_open = true,
						checked = function(): boolean
							return current_sort() == "updated"
						end,
						on_select = function()
							set_view({ sort = "updated" })
						end,
					},
					{
						label = zeron.s("tasks.sort.created"),
						keep_open = true,
						checked = function(): boolean
							return current_sort() == "created"
						end,
						on_select = function()
							set_view({ sort = "created" })
						end,
					},
					{ heading = zeron.s("tasks.sort.direction") },
					{
						label = zeron.s("tasks.sort.newest_first"),
						keep_open = true,
						checked = function(): boolean
							return is_descending()
						end,
						on_select = function()
							set_view({ descending = true })
						end,
					},
					{
						label = zeron.s("tasks.sort.oldest_first"),
						keep_open = true,
						checked = function(): boolean
							return not is_descending()
						end,
						on_select = function()
							set_view({ descending = false })
						end,
					},
				}
			end, {
				id = "droid-tasks-display",
				tone = "ghost",
				size = "xs",
				label = zeron.s("tasks.sort.display"),
				tooltip = zeron.s("tasks.sort.display"),
				disabled = toolbar_disabled,
				Text { zeron.s("tasks.sort.display"), style = "caption" },
				Icon { name = "alt-arrow-down", size = 12 },
			})

			return ui.column {
				id = "droid-tasks",
				w_full = true,
				h_full = true,
				gap = "$space.2",
				ui.row {
					w_full = true,
					px = "$space.3",
					pt = "$space.3",
					gap = "$space.2",
					items = "center",
					ui.div {
						id = "droid-tasks-search",
						grow = 1,
						SearchField { value = query, placeholder = zeron.s("tasks.search.placeholder"), name = zeron.s("tasks.search.placeholder"), size = "sm", w_full = true },
					},
					filter_control,
					display_control,
					Segmented {
						id = "droid-tasks-layout",
						label = zeron.s("tasks.layout.label"),
						value = layout,
						options = { { value = "list", label = zeron.s("tasks.layout.list") }, { value = "board", label = zeron.s("tasks.layout.board") } },
					},
				},
				ui.presence(key, function(): Node
					local t = now()
					if type(t) ~= "table" or t.state == "loading" then
						return EmptyState { icon = "clipboard", title = zeron.s("tasks.list.loading"), fill = true }
					elseif t.state == "failed" then
						return EmptyState { icon = "clipboard", title = zeron.s("tasks.list.failed"), fill = true }
					elseif t.state == "unavailable" or (t.count or 0) == 0 then
						return EmptyState { icon = "clipboard", title = zeron.s("tasks.list.empty"), body = zeron.s("tasks.list.empty_description"), fill = true }
					elseif t.none and (t.query or "") ~= "" then
						return EmptyState { icon = "search", title = zeron.s("tasks.search.no_match_title", { query = t.query }), body = zeron.s("tasks.search.no_match_description"), fill = true }
					elseif t.none then
						return EmptyState { icon = "search", title = zeron.s("tasks.list.no_match_title"), body = zeron.s("tasks.list.no_match_description"), fill = true }
					end
					return if t.layout == "board" then board(t) else list(t)
				end, { w_full = true, grow = 1 }),
			}
	end)
	return M
end
