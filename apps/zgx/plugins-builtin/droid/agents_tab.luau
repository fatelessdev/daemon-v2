--!strict
-- A workstream's Agents tab (Factory's roster panel `zru` R:896781, its
-- rows `$ru` R:896554, the list `Tcu` R:902168), a plugin tab in the lead's
-- chat panel (`zeron.tab`, "panel.tabs"), opened from the panel's empty page
-- (letter G), from the Automations tab's flow (its Agents stage, with the
-- listener's filter on: `Occ`'s `onSelectAgents`, R:883707) and from the
-- waiting badge's tab chip.
--
-- The proxy (droid.luau `roster`, apps/zgx/src/plugins/droid/roster.rs)
-- gives the rows grouped and sorted as Factory's `yYd` (Waiting on you,
-- Working, Idle, Archived), each with its worded line; the tab applies
-- what is the person's (Factory's `zru`): the listener filter, the search
-- (name or session id, trimmed, case-blind, R:896833), the Idle group's
-- "Last activity" window (`fCe` R:507290) and the folds (Archived folded
-- until opened, `Hru` R:896780).
--
-- Kept (5.22 Q5): the folds and the Idle window per lead in `zeron.store`,
-- the last 50 leads (Factory's `mission-right-panes-v1`, R:719400-719490).
-- For the tab's life: the search; the listener filter for the lead's
-- chat's (Factory's `El` R:904292, reset when the page's session changes).
--
-- The look (decisions.md, session 27; 5.22 Q10): Zeron's sidebar pieces,
-- `ds/session_row` Header, Fold and Frame, each row one line: the name,
-- the agent's activity after it, its pull request, its automation's mark,
-- and Zeron's corner (its state's glyph, else the time since it changed).
--
--   local Agents = require("./agents_tab")(zeron, droid, nav)
--   Agents.KIND, Agents.tab(panel, filter?)    the tab opened (or brought
--                                              forward), `filter` a listener
--                                              session to show only its agents
--   Agents.View { chat, panel }                the tab's body
--   Agents.Badge()                             the waiting count on its chip

local Text = require("@ds/text")
local Icon = require("@ds/icon")
local Badge = require("@ds/badge")
local SearchField = require("@ds/search_field")
local ContextMenu = require("@ds/context_menu")
local EmptyState = require("@ds/empty_state")
local SessionRow = require("@ds/session_row")
local HoverCard = require("@ds/hover_card")
local Menu = require("@ds/menu")
local status = require("@ds/status")

-- The groups in Factory's order (`Gxd` R:738278), as the proxy keys them.
local GROUPS = { "waiting_on_you", "working", "idle", "archived" }
-- The Idle window's choices (`fCe` R:507290), their hours; "all" none.
local WINDOWS: { { key: string, hours: number? } } = {
	{ key = "all" },
	{ key = "1h", hours = 1 },
	{ key = "4h", hours = 4 },
	{ key = "8h", hours = 8 },
	{ key = "1d", hours = 24 },
	{ key = "2d", hours = 48 },
	{ key = "7d", hours = 168 },
}
-- How many leads' folds and windows are kept (`Vyd` R:719476).
local KEEP = 50
-- The store's key.
local KEPT = "agents_panes"

return function(zeron: any, droid: any, nav: any?)
	local M = {}
	M.KIND = "droid-agents"

	-- The listener filter, by the lead's chat (set by the flow's Agents and
	-- a row's automation mark; cleared by the chip's ×).
	local filters = ui.state("droid.agents.filter", {} :: { [string]: string })

	local function set_filter(chat: string, listener: string?)
		filters:set_key({ chat }, listener)
	end

	-- The tab opened in `panel` (a session's), or brought forward; with
	-- `filter`, only that listener's agents shown.
	function M.tab(panel: any, filter: string?)
		local chat = panel.session
		if filter ~= nil and chat ~= nil then
			set_filter(chat, filter)
		end
		panel.open_tab {
			kind = M.KIND,
			title = zeron.s("agents.tab"),
			icon = "bot",
			data = { chat = chat, key = `{M.KIND}:{chat}` },
		}
	end

	-- An agent of workstream `ws` opened: its child chat under the lead's
	-- chat `lead`, in a split pane beside it and focused; another's swaps
	-- that pane, `add` (a shift-click) adds one (the user's Q1, findings
	-- 5.22; Zeron's screens/shell/agent_split; row 174).
	function M.open_agent(ws: string, session: string, lead: string?, add: boolean?)
		droid.roster_open(ws, session):after(function(answer: any)
			if type(answer) == "table" and type(answer.chat) == "string" then
				zeron.open({ session = answer.chat, beside = lead, add = add == true })
			end
		end, function(err: any)
			local why = if type(err) == "table" and err.message then tostring(err.message) else tostring(err)
			zeron.toast(zeron.s("agents.open_failed", { err = why }))
		end)
	end

	-- The workstream (its lead's session) whose lead is `chat`.
	local function workstream_of(teams: () -> any, chat: () -> string?): () -> string?
		return function(): string?
			local c = chat()
			for _, w in teams() or {} do
				if c ~= nil and w.chat == c then
					return w.id
				end
			end
			return nil
		end
	end
	M.workstream_of = workstream_of

	-- A lead's kept folds and window: `{ order = { lead }, panes = { [lead]
	-- = { folded = { [group] = bool }, window } } }`, the newest last.
	local kept = zeron.store(KEPT, {})
	local function pane_of(lead: string): any
		local all = kept:get() or {}
		return (all.panes or {})[lead] or {}
	end
	local function keep(lead: string, change: (pane: any) -> ())
		local all = table.clone(kept:peek() or {})
		local panes = table.clone(all.panes or {})
		local pane = table.clone(panes[lead] or {})
		change(pane)
		panes[lead] = pane
		local order: { string } = {}
		for _, l in all.order or {} do
			if l ~= lead and panes[l] ~= nil then
				table.insert(order, l)
			end
		end
		table.insert(order, lead)
		while #order > KEEP do
			panes[table.remove(order, 1)] = nil
		end
		all.order, all.panes = order, panes
		kept:set(all)
	end

	-- What a row says, in the plugin's words where the proxy's are fixed.
	local function said_line(line: string?): string
		if line == nil then
			return ""
		elseif line == "Starting" then
			return zeron.s("agents.line.starting")
		elseif line == "Working" then
			return zeron.s("agents.line.working")
		elseif line == "Needs your approval" then
			return zeron.s("agents.line.needs_approval")
		end
		local n = string.match(line, "^Has (%d+) questions? for you$")
		if n then
			return zeron.s("agents.line.questions", { count = tonumber(n) })
		end
		return line
	end
	local function said_name(row: any): string
		if row.pending and row.name == "New agent" then
			return zeron.s("agents.new_agent")
		end
		local id = string.match(row.name or "", "^Agent (%w+)$")
		if id and #id == 8 then
			return zeron.s("agents.fallback_name", { id = id })
		end
		return row.name or ""
	end

	-- A row as Zeron's corner reads it: waiting, its input; at work, its
	-- ring; unread, done unseen ("Unread messages"); else its time.
	local function corner_kind(row: any): string?
		if row.status == "waiting_on_you" then
			return "input"
		elseif row.status == "working" then
			return "working"
		elseif row.unread then
			return "done"
		end
		return nil
	end

	-- The rows the tab shows of `group`: the filter's and the search's
	-- (before grouping, R:896833), then the Idle window (Idle alone).
	local function shown(rows: { any }, group: string, query: string, listener: string?, hours: number?): { any }
		local q = string.lower((string.gsub(query, "^%s*(.-)%s*$", "%1")))
		local out: { any } = {}
		for _, r in rows do
			if r.status ~= group then
				continue
			end
			if listener ~= nil and r.listener ~= listener then
				continue
			end
			if q ~= "" and not (string.find(string.lower(said_name(r)), q, 1, true) or string.find(string.lower(r.session or ""), q, 1, true)) then
				continue
			end
			if group == "idle" and hours ~= nil and status.since((r.since or 0) / 1000) > hours * 3600 then
				continue
			end
			table.insert(out, r)
		end
		return out
	end

	-- An automation opened on the Automations page (`onOpenAutomation`,
	-- `Fru`'s `onOpen`): its detail screen, the page shown.
	local function open_automation(id: string)
		if nav then
			nav.detail(id)
		end
		zeron.open({ plugin = "droid", page = "automations" })
	end
	M.open_automation = open_automation

	-- The automation's card (`o1o` R:507821) as the mark's hover card: its
	-- name and Active or Paused (`Ld`, Connected or Neutral: Active with no
	-- automation behind it); its description, at most three lines; for the
	-- listener itself its schedule and next run (`pFl`), else the item it
	-- was started for (`gFl`: the source's label and the item's title, a web
	-- link opening it); then, under a rule, "Open automation" (when one is
	-- aimed at the listener) and the filter.
	local function Card(m: any, on_filter: () -> ()): Node
		local automation = m.automation
		local paused = type(automation) == "table" and automation.paused == true
		local parts: { any } = {
			ui.row {
				w_full = true,
				gap = "$space.2",
				items = "center",
				ui.text { m.name or "", literal = true, grow = 1, min_w = 0, truncate = true, text_size = "$font.size.sm", weight = "$font.weight.medium", color = "$text.primary" },
				Badge.Badge { zeron.s(if paused then "agents.card.paused" else "agents.card.active"), tone = if paused then "neutral" else "success", dot = true },
			},
		}
		if type(m.description) == "string" and m.description ~= "" then
			table.insert(parts, ui.text { m.description, literal = true, w_full = true, wrap = true, lines = 3, text_size = "$font.size.xs", color = "$text.secondary" })
		end
		if m.is_listener then
			local line: string? = nil
			if type(automation) == "table" then
				local schedule, next_run = automation.schedule, automation.next_run
				if type(schedule) == "string" and type(next_run) == "string" then
					line = zeron.s("agents.card.schedule_with_next_run", { schedule = schedule, next = next_run })
				elseif type(next_run) == "string" then
					line = zeron.s("agents.card.next_run", { next = next_run })
				elseif type(schedule) == "string" then
					line = schedule
				end
			end
			if line then
				table.insert(parts, ui.row {
					class = "droid-agent-automation-schedule",
					w_full = true,
					gap = "$space.1",
					items = "center",
					ui.div { shrink = 0, color = "$text.tertiary", Icon { name = "clock-circle", size = 12 } },
					ui.text { line, literal = true, grow = 1, min_w = 0, truncate = true, text_size = "$font.size.xs", color = "$text.tertiary" },
				})
			end
		elseif type(m.signal) == "table" then
			local signal = m.signal
			local words = {
				ui.div { shrink = 0, color = "$text.tertiary", Icon { name = signal.glyph or "bell", size = 12 } },
				ui.text { signal.label or signal.source or "", literal = true, shrink = 0, text_size = "$font.size.xs", color = "$text.tertiary" },
				ui.text { signal.title or "", literal = true, grow = 1, min_w = 0, truncate = true, text_size = "$font.size.xs", color = "$text.primary" },
			}
			if type(signal.url) == "string" then
				-- (A web link: the row opens it, `Lru`.)
				table.insert(words, ui.div { shrink = 0, color = "$text.tertiary", Icon { name = "arrow-up-right", size = 12 } })
				table.insert(parts, ui.row {
					class = "droid-agent-automation-signal",
					role = "button",
					label = zeron.s("agents.card.open_item_in", { item = signal.title or "", source = signal.source or "" }),
					w_full = true,
					gap = "$space.2",
					items = "center",
					cursor = "pointer",
					on_click = function()
						zeron.open_url(signal.url)
					end,
					table.unpack(words),
				})
			else
				table.insert(parts, ui.row {
					class = "droid-agent-automation-signal",
					w_full = true,
					gap = "$space.2",
					items = "center",
					table.unpack(words),
				})
			end
		end
		local actions: { any } = {}
		if type(automation) == "table" and type(automation.id) == "string" then
			table.insert(actions, Menu.Row {
				class = "droid-agent-automation-open",
				icon = "refresh",
				label = zeron.s("agents.card.open_automation"),
				on_click = function()
					open_automation(automation.id)
				end,
			})
		end
		table.insert(actions, Menu.Row {
			class = "droid-agent-automation-filter",
			icon = "tuning",
			label = zeron.s("agents.filter_agents"),
			on_click = on_filter,
		})
		return HoverCard.Card {
			class = "droid-agent-automation-card",
			w = 280,
			p = 0,
			gap = 0,
			ui.column { w_full = true, px = "$space.3", py = "$space.2", gap = "$space.2", table.unpack(parts) },
			Menu.Rule {},
			Menu.Group { table.unpack(actions) },
		}
	end

	-- What a mark's card shows, as one key: drawn again when it changes.
	local function mark_key(listener: string, m: any): string
		if type(m) ~= "table" then
			return listener
		end
		local a = if type(m.automation) == "table" then m.automation else {}
		local g = if type(m.signal) == "table" then m.signal else {}
		return table.concat({
			listener, m.name or "", m.description or "", tostring(m.is_listener),
			a.id or "", tostring(a.paused), a.schedule or "", a.next_run or "",
			g.label or "", g.title or "", g.url or "", g.glyph or "",
		}, "\n")
	end

	-- A row (`$ru`): one line, Zeron's session row's pieces.
	local function AgentRow(props: { row: () -> any, selected: () -> boolean, on_open: () -> (), on_filter: (string) -> (), listener_name: (string) -> string }): Node
		local row = props.row
		local hovered = ui.use_state(false)
		local function cur(): any
			local r = row()
			return { id = r.session, title = said_name(r), status = corner_kind(r), time = math.floor((r.since or 0) / 1000) }
		end
		local function strong(): boolean
			local r = row()
			return r.status == "waiting_on_you" or r.status == "working" or r.unread == true or props.selected()
		end
		local activity = ui.text {
			function(): string
				return said_line(row().line)
			end,
			class = "droid-agent-line",
			grow = 1,
			min_w = 0,
			truncate = true,
			text_size = "$font.size.xs",
			color = "$text.secondary",
		}
		return SessionRow.Frame {
			class = "droid-agent-row",
			name = function(): string
				return said_name(row())
			end,
			hovered = hovered,
			selected = props.selected,
			on_click = function()
				if not row().pending then
					props.on_open()
				end
			end,
			leads = function(): boolean
				return false
			end,
			words = SessionRow.line(
				ui.row {
					grow = 1,
					min_w = 0,
					gap = "$space.2",
					items = "center",
					-- (The name, at most 60% of the row, `l1o`.)
					ui.div { shrink = 1, min_w = 0, max_w = "60%", SessionRow.label(function(): string
						return said_name(row())
					end, strong) },
					activity,
				},
				ui.presence(function(): string
					local pr = row().pr
					return if pr then `{pr.url}\0{pr.label}` else ""
				end, function(key: string): Node
					local pr = row().pr
					if key == "" or not pr then
						return ui.div {}
					end
					local number = tonumber(string.match(pr.label or "", "(%d+)")) or 0
					return ui.div {
						class = "droid-agent-pr",
						role = "button",
						label = zeron.s("agents.open_pr", { label = pr.label }),
						tooltip = zeron.s("agents.open_pr", { label = pr.label }),
						cursor = "pointer",
						on_click = function()
							zeron.open_url(pr.url)
						end,
						SessionRow.pr_badge({ number = number }),
					}
				end, { shrink = 0 }),
				ui.presence(function(): string
					local r = row()
					return if r.listener then mark_key(r.listener, r.mark) else ""
				end, function(key: string): Node
					local r = row()
					local listener = r.listener
					if key == "" or not listener then
						return ui.div {}
					end
					-- The automation's mark (`s1o` R:507988): the listener's
					-- own row the Repeat glyph, an agent it started its
					-- source's (`Msn`); its card shows as the pointer rests
					-- on it (`jH` R:453953: at once, the pointer free to move
					-- in). A click opens the automation when one is aimed at
					-- the listener, as Factory's; else (zgx's card can't be
					-- pinned open) it sets the filter (row 170).
					local m = if type(r.mark) == "table" then r.mark else { name = props.listener_name(listener) }
					local automation = if type(m.automation) == "table" and type(m.automation.id) == "string" then m.automation else nil
					local name = m.name or props.listener_name(listener)
					local glyph = if m.is_listener then "refresh" elseif type(m.signal) == "table" then m.signal.glyph or "bell" else "bell"
					local function filter()
						props.on_filter(listener)
					end
					return ui.div {
						class = "droid-agent-automation",
						role = "button",
						label = if automation
							then zeron.s("agents.card.open_automation_named", { name = name })
							else zeron.s("agents.automation_named", { name = name }),
						tooltip = Card(m, filter),
						tooltip_interactive = true,
						tooltip_delay = 0,
						tooltip_placement = { side = "bottom", align = "end", offset = 4 },
						cursor = "pointer",
						color = "$text.tertiary",
						on_click = function()
							if automation then
								open_automation(automation.id)
							else
								filter()
							end
						end,
						Icon { name = glyph, size = 12 },
					}
				end, { shrink = 0 }),
				SessionRow.Corner { cur = cur, hovered = hovered }
			),
		}
	end

	-- The tab: `chat`, the lead's chat it's on; `panel`, as its builder read it.
	M.View = ui.component(function(props: { chat: string?, panel: any }): Node
		local teams = droid.workstreams()
		local function chat(): string?
			return props.chat
		end
		local workstream = workstream_of(teams, chat)
		local roster = droid.roster(workstream)
		local listeners = droid.listeners(workstream)
		-- The automations read while the tab shows, for its marks' cards:
		-- Factory's roster runs their query itself (`acu` R:901627), not
		-- only once the Automations page has opened (R33).
		droid.automations()
		local query = ui.use_state("")
		local selected = ui.use_state("")

		local function rows(): { any }
			local r = roster()
			return if r and r.state == "ready" then r.rows or {} else {}
		end
		local function filter(): string?
			local c = props.chat
			return if c then filters:get()[c] else nil
		end
		local function listener_name(session: string): string
			local l = listeners()[session]
			return if l and l.name and l.name ~= "" then l.name else zeron.s("agents.untitled_automation")
		end
		local function hours(): number?
			local ws = workstream()
			local w = if ws then pane_of(ws).window else nil
			for _, choice in WINDOWS do
				if choice.key == w then
					return choice.hours
				end
			end
			return nil
		end
		local function window_key(): string
			local ws = workstream()
			local w = if ws then pane_of(ws).window else nil
			return if type(w) == "string" then w else "all"
		end
		local function folded(group: string): boolean
			local ws = workstream()
			local f = if ws then pane_of(ws).folded else nil
			if type(f) == "table" and f[group] ~= nil then
				return f[group] == true
			end
			return group == "archived"
		end
		local function group_rows(group: string): { any }
			return shown(rows(), group, query:get(), filter(), hours())
		end
		-- The open groups' agents in order, "New agent" rows left out (`Vru`).
		local function order(): { string }
			local out: { string } = {}
			for _, g in GROUPS do
				if not folded(g) then
					for _, r in group_rows(g) do
						if not r.pending then
							table.insert(out, r.session)
						end
					end
				end
			end
			return out
		end

		-- (Keys swap the agent pane, as a click.)
		local function open(session: string, add: boolean?)
			local ws = workstream()
			if not ws then
				return
			end
			selected:set(session)
			M.open_agent(ws, session, props.chat, add)
		end

		-- Up, Down, Home and End move through the open groups' rows, each
		-- opened as it's reached (`zru`'s `onKeyDown`, R:896866-896900); a
		-- one-character key gives the message box the keys (`xu` R:904707).
		local function on_key(e: any): boolean?
			if e.editing or e.alt or e.ctrl or e.meta or e.cmd then
				return nil
			end
			local k = e.key
			if k == "ArrowUp" or k == "ArrowDown" or k == "Home" or k == "End" then
				local o = order()
				if #o == 0 then
					return nil
				end
				local at = table.find(o, selected:peek())
				local next: number
				if k == "Home" then
					next = 1
				elseif k == "End" then
					next = #o
				elseif k == "ArrowDown" then
					next = if at then math.min(at + 1, #o) else 1
				else
					next = if at then math.max(at - 1, 1) else #o
				end
				open(o[next])
				return true
			end
			if type(k) == "string" and utf8.len(k) == 1 and k ~= " " then
				zeron.focus_composer()
				return true
			end
			return nil
		end

		local function Group(group: string): Node
			local function these(): { any }
				return group_rows(group)
			end
			local function open_now(): boolean
				return not folded(group)
			end
			local function toggle()
				local ws = workstream()
				if not ws then
					return
				end
				local now = folded(group)
				keep(ws, function(pane: any)
					local f = table.clone(if type(pane.folded) == "table" then pane.folded else {})
					f[group] = not now
					pane.folded = f
				end)
			end
			-- The Idle head's "Last activity" menu (`Dsn`'s trail): the seven
			-- windows, the chosen one ticked.
			local trail: Node? = nil
			if group == "idle" then
				local items: { any } = {}
				for _, choice in WINDOWS do
					table.insert(items, {
						label = zeron.s(`agents.windows.{choice.key}`),
						checked = function(): boolean
							return window_key() == choice.key
						end,
						on_select = function()
							local ws = workstream()
							if ws then
								keep(ws, function(pane: any)
									pane.window = choice.key
								end)
							end
						end,
					})
				end
				-- (Opened under it, from its end, as the Automations tab's
				-- filter opens its own.)
				local open_at: ((x: number, y: number) -> boolean)? = nil
				local ref = ui.ref()
				trail = ContextMenu {
					label = zeron.s("agents.last_activity", { window = zeron.s(`agents.windows.{window_key()}`) }),
					shrink = 0,
					hook = function(at: (x: number, y: number) -> boolean)
						open_at = at
					end,
					items = function(): any
						return items
					end,
					ui.row {
						id = "droid-agents-window",
						ref = ref,
						role = "button",
						label = function(): string
							return zeron.s("agents.last_activity", { window = zeron.s(`agents.windows.{window_key()}`) })
						end,
						on_click = function()
							local el, at = ref:peek(), open_at
							if not (el and at) then
								return
							end
							local menu_w = (ui.theme.get("zeron.menu.width") :: number?) or 232
							at((el.x or 0) + (el.width or 0) - menu_w, (el.y or 0) + (el.height or 0) + 4)
						end,
						gap = "$space.1",
						items = "center",
						cursor = "pointer",
						color = "$text.tertiary",
						Icon { name = "clock-circle", size = 12 },
						Text {
							function(): string
								return zeron.s(`agents.windows.{window_key()}`)
							end,
							style = "caption",
							tone = "tertiary",
						},
					},
				}
			end
			return ui.show(function(): boolean
				return #these() > 0
			end, ui.column {
				id = `droid-agents-group-{group}`,
				w_full = true,
				SessionRow.Header {
					id = `droid-agents-head-{group}`,
					icon = "bot",
					leads = function(): boolean
						return false
					end,
					name = function(): string
						return zeron.s(`agents.group.{group}`)
					end,
					count = function(): number
						return #these()
					end,
					open = open_now,
					on_toggle = toggle,
					trail = trail,
				},
				SessionRow.Fold {
					open = open_now,
					h = function(): number
						return #these() * SessionRow.SLOT
					end,
					body = ui.presence(function(): string
						local keys: { string } = {}
						for _, r in these() do
							table.insert(keys, r.session)
						end
						return table.concat(keys, "\n")
					end, function(key: string): Node
						local list: { Node } = {}
						for _, session in string.split(key, "\n") do
							if session == "" then
								continue
							end
							local function row(): any
								for _, r in these() do
									if r.session == session then
										return r
									end
								end
								return { session = session, name = "", status = group }
							end
							table.insert(list, AgentRow {
								row = row,
								selected = function(): boolean
									return selected:get() == session
								end,
								on_open = function()
									local held = (ui :: any).modifiers
									open(session, held ~= nil and held.shift:peek() == true)
								end,
								on_filter = function(listener: string)
									if props.chat then
										set_filter(props.chat, listener)
									end
								end,
								listener_name = listener_name,
							})
						end
						return ui.column { w_full = true, table.unpack(list) }
					end, { w_full = true }),
				},
			})
		end

		-- The empty states (R:896960-896985).
		local function state(): string
			local r = roster()
			if r == nil or r.state == "loading" then
				return "loading"
			elseif r.state == "failed" then
				return "failed"
			end
			for _, g in GROUPS do
				if #group_rows(g) > 0 then
					return "rows"
				end
			end
			if query:get() ~= "" or filter() ~= nil then
				return "no_match"
			end
			return "empty"
		end

		local groups: { Node } = {}
		for _, g in GROUPS do
			table.insert(groups, Group(g))
		end

		return ui.column {
			id = "droid-agents",
			w_full = true,
			h_full = true,
			gap = "$space.2",
			-- The header: the search and, while a listener filter is on, its
			-- chip (`d1o` R:509017).
			ui.column {
				w_full = true,
				px = "$space.3",
				pt = "$space.3",
				gap = "$space.2",
				ui.div {
					id = "droid-agents-search",
					w_full = true,
					SearchField {
						value = query,
						placeholder = zeron.s("agents.search"),
						name = zeron.s("agents.search"),
						size = "sm",
						w_full = true,
					},
				},
				ui.presence(function(): string
					return filter() or ""
				end, function(listener: string): Node
					if listener == "" then
						return ui.div {}
					end
					local name = listener_name(listener)
					return ui.row {
						id = "droid-agents-filter-chip",
						gap = "$space.1",
						items = "center",
						Badge.Badge { name, icon = "clock-circle", tone = "neutral", size = "sm" },
						ui.div {
							id = "droid-agents-filter-clear",
							role = "button",
							label = zeron.s("agents.clear_filter", { name = name }),
							tooltip = zeron.s("agents.clear_filter", { name = name }),
							cursor = "pointer",
							color = "$text.tertiary",
							on_click = function()
								if props.chat then
									set_filter(props.chat, nil)
								end
							end,
							Icon { name = "close", size = 12 },
						},
					}
				end, { w_full = true }),
			},
			ui.presence(state, function(s: string): Node
				if s == "loading" then
					return EmptyState { icon = "bot", title = zeron.t("agents.loading") }
				elseif s == "failed" then
					return EmptyState { icon = "bot", title = zeron.t("agents.could_not_load") }
				elseif s == "no_match" then
					return EmptyState { icon = "search", title = zeron.t("agents.no_matching") }
				elseif s == "empty" then
					return EmptyState { icon = "bot", title = zeron.t("agents.empty_title"), body = zeron.t("agents.empty_description") }
				end
				return ui.scroll {
					id = "droid-agents-list",
					w_full = true,
					grow = 1,
					px = "$space.2",
					focusable = true,
					label = zeron.s("agents.tab"),
					on_key = on_key,
					ui.column { w_full = true, gap = "$zeron.list.gap", table.unpack(groups) },
				}
			end, { w_full = true, grow = 1 }),
		}
	end)

	-- The waiting count on the tab's chip (`ehn`'s badge, R:785178-785187:
	-- absent at zero, "99+" past 99), read where the chip is placed.
	function M.Badge(chat: string?): Node
		if chat == nil then
			return ui.div {}
		end
		local teams = droid.workstreams()
		local roster = droid.roster(workstream_of(teams, function(): string?
			return chat
		end))
		local function count(): number
			local r = roster()
			return if r and type(r.waiting) == "number" then r.waiting else 0
		end
		return ui.show(function(): boolean
			return count() > 0
		end, ui.div {
			class = "droid-agents-waiting",
			shrink = 0,
			role = "img",
			label = function(): string
				return zeron.s("agents.waiting_badge", { count = count() })
			end,
			Badge.Count { n = count, tone = "warning" },
		})
	end

	return M
end
