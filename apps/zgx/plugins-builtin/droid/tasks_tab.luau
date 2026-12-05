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
-- (`Neo`: ID, title and notes), a group folded or opened.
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
-- Not yet here (deviation 255): the Filter menu, Sort and direction, the
-- task view pane and the experiments block.
--
--   local Tasks = require("./tasks_tab")(zeron, droid, Agents)
--   Tasks.KIND, Tasks.offered(workstream), Tasks.tab(panel, chat), Tasks.View { chat }

local Text = require("@ds/text")
local Icon = require("@ds/icon")
local ListRow = require("@ds/list_row").ListRow
local EmptyState = require("@ds/empty_state")
local SearchField = require("@ds/search_field")
local Segmented = require("@ds/segmented")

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

	M.View = ui.component(function(props: { chat: string? }): Node
			local chat = props.chat or ""
			local workstream = workstream_of(chat)
			local now = droid.tasks(workstream)
			local panel = zeron.context("panel")
			local query = ui.use_state("")
			local layout = ui.use_state("list")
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
			ui.effect(function()
				send("layout", layout:get())
			end)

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
					elseif t.state == "unavailable" or t.state == "failed" or (t.count or 0) == 0 then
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
