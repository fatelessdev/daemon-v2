--!strict
-- A Droid chat's context breakdown, as the Factory desktop app's modal
-- `pkl` (R:479612-479728, words `chat.contextWindowModal` I:12345-12366),
-- opened by a click on Zeron's context ring (the user, Q8; the ring's hover
-- card stays). Asked afresh each time it opens, as Factory's `vv` asks
-- `getContextBreakdown` (R:875740-875758); the proxy shapes it
-- (apps/zgx/src/plugins/droid/context_breakdown.rs), so this draws rows it
-- is handed:
--
--   "CONTEXT USAGE"; "Loading context breakdown..." with its spinner while
--   nothing has come; "Failed to load context breakdown." in the danger's
--   ink; else the model and "{used}/{budget} tokens ({percent}) ·
--   compaction at {budget}", the bar (`V6l`: 14 high, a segment per
--   category, at least 4 wide, then free space), the legend (a 10 square,
--   the name, "{tokens} tokens ({percent})", "Free Space" last), and the
--   tabs Skills, MCP servers, Custom agents (`ukl`), each list `FOLD` rows
--   across its groups, then "Show {n} more" / "Show less" (`Q6l`).
--
-- No credits line (deviation 33). The eight colours are Zeron's tokens in
-- Factory's places (`SHn` R:478871; deviation 153).
--
--   local Breakdown = require("./context_breakdown")(zeron, droid)
--   Breakdown { chat = id, open = state }

local Text = require("@ds/text")
local Dialog = require("@ds/dialog").Dialog
local Tabs = require("@ds/tabs")
local Button = require("@ds/button")
local status = require("@ds/status")

-- Factory's category colours (`SHn`, by `colorKey`) as Zeron's tokens:
-- mica (grey) the system prompt; the blues its tools; jade, topaz and
-- tungsten the rest, each a hue of Zeron's chart series; messages the
-- accent. Free space the track (`EHn`, surface-4).
local INK: { [string]: string } = {
	systemPrompt = "$text.tertiary",
	systemTools = "$zeron.visual.series.sky",
	mcpTools = "$zeron.visual.series.teal",
	userInfo = "$zeron.visual.series.lime",
	agentsMd = "$zeron.visual.series.amber",
	customAgents = "$zeron.visual.series.violet",
	skills = "$zeron.visual.series.rose",
	messages = "$accent",
}
local FREE = "$zeron.switch.track"
-- How many rows a list shows before its fold (`VZ`; the proxy's FOLD).
local FOLD = 5

local function ink(key: any): string
	return INK[tostring(key)] or "$text.tertiary"
end

return function(zeron: any, droid: any)
	local function square(color: string): Node
		return ui.div { w = 10, h = 10, rounded = "$radius.sm", bg = color, shrink = 0 }
	end

	-- A row: its words left, its numbers right (`Q6l`'s rows).
	local function line(left: Node, right: string): Node
		return ui.row {
			w_full = true,
			gap = "$space.2",
			items = "center",
			justify = "between",
			left,
			Text { right, style = "caption", tone = "secondary", shrink = 0 },
		}
	end

	-- The bar (`j6l`/`IHn`): each segment its share, at least 4 wide; the
	-- rest of the track bare.
	local function bar(b: any): Node
		local segments: { Node } = {}
		local sum = 0
		local function segment(share: number, color: string)
			sum += share
			table.insert(segments, ui.div { grow = share, basis = 0, min_w = if share > 0 then 4 else 0, h_full = true, bg = color })
		end
		for _, s in b.bar or {} do
			segment(tonumber(s.share) or 0, ink(s.key))
		end
		if b.free_share then
			segment(tonumber(b.free_share) or 0, FREE)
		end
		if sum < 1 then
			table.insert(segments, ui.div { grow = 1 - sum, basis = 0, h_full = true })
		end
		return ui.row {
			id = "droid-context-bar",
			w_full = true,
			h = 14,
			rounded = "$radius.sm",
			overflow = "hidden",
			bg = "$surface.sunken",
			table.unpack(segments),
		}
	end

	local function legend(b: any): Node
		local rows: { Node } = {}
		for _, c in b.legend or {} do
			table.insert(rows, line(
				ui.row { gap = "$space.2", items = "center", min_w = 0, square(ink(c.key)), Text { tostring(c.name or ""), style = "body", truncate = true, min_w = 0 } },
				zeron.s("context.tokens_with_percent", { tokens = c.tokens, percent = c.percent })
			))
		end
		local free = b.free or {}
		table.insert(rows, line(
			ui.row { gap = "$space.2", items = "center", square(FREE), Text { zeron.t("context.free_space"), style = "body" } },
			zeron.s("context.tokens_with_percent", { tokens = free.tokens or "-", percent = free.percent or "0.0%" })
		))
		return ui.column { w_full = true, gap = "$space.1", table.unpack(rows) }
	end

	-- A tab's list: its groups' rows, `FOLD` of them until it's opened.
	local function list(tab: any, opened: boolean): { Node }
		local out: { Node } = {}
		for _, g in tab.groups or {} do
			local rows: { Node } = {}
			for _, r in g.rows or {} do
				if opened or (tonumber(r.index) or 0) < FOLD then
					local numbers = if r.tools ~= nil
						then zeron.s("context.tools_and_tokens", { tools = r.tools, tokens = r.tokens })
						else zeron.s("context.tokens", { tokens = r.tokens })
					table.insert(rows, line(Text { tostring(r.name or ""), style = "body", truncate = true, min_w = 0 }, numbers))
				end
			end
			if #rows > 0 then
				local items: { Node } = {}
				if g.group then
					table.insert(items, Text { zeron.t(`context.group.{g.group}`), style = "label", tone = "tertiary" })
				end
				for _, r in rows do
					table.insert(items, r)
				end
				table.insert(out, ui.column { w_full = true, gap = "$space.1", table.unpack(items) })
			end
		end
		return out
	end

	local Lists = ui.component(function(props: { tabs: { any } }): Node
		local tabs = props.tabs
		local chosen = ui.use_state(tabs[1].id)
		-- The tabs whose lists are opened past their fold.
		local opened = ui.use_state({} :: { [string]: boolean })
		local options = {}
		for _, t in tabs do
			table.insert(options, { value = t.id, label = zeron.s(`context.tab.{t.id}`) })
		end
		return ui.column {
			w_full = true,
			gap = "$space.3",
			Tabs { value = chosen, look = "underline", label = zeron.s("context.title"), options = options },
			ui.presence(function(): string
				local id = chosen:get()
				return `{id}:{if opened:get()[id] then "open" else "folded"}`
			end, function(_key: string): Node
				local id = chosen:peek()
				local tab = tabs[1]
				for _, t in tabs do
					if t.id == id then
						tab = t
					end
				end
				local open = opened:peek()[tab.id] == true
				local items = list(tab, open)
				local more = tonumber(tab.more) or 0
				if more > 0 then
					-- (Factory's bare text button, `kho`: Zeron's ghost.)
					table.insert(items, ui.div {
						Button {
							zeron.t(if open then "context.show_less" else "context.show_more", { count = more }),
							id = "droid-context-fold",
							tone = "ghost",
							size = "xs",
							on_click = function()
								local now = table.clone(opened:peek())
								now[tab.id] = if open then nil else true
								opened:set(now)
							end,
						},
					})
				end
				return ui.column { w_full = true, gap = "$space.2", table.unpack(items) }
			end, { w_full = true }),
		}
	end)

	local function shown(b: any): Node
		local summary = b.summary or {}
		local parts: { Node } = {
			ui.row {
				w_full = true,
				gap = "$space.2",
				items = "center",
				justify = "between",
				flex_wrap = true,
				Text { tostring(b.model or ""), style = "label" },
				Text {
					zeron.t("context.usage_summary", { used = summary.used, budget = summary.budget, percent = summary.percent }),
					style = "caption",
					tone = "secondary",
				},
			},
			bar(b),
			legend(b),
		}
		if type(b.tabs) == "table" and #b.tabs > 0 then
			table.insert(parts, Lists { tabs = b.tabs })
		end
		return ui.column { id = "droid-context-breakdown", w_full = true, gap = "$space.4", table.unpack(parts) }
	end

	return ui.component(function(props: { chat: string, open: State<boolean> }): Node
		-- nil while asked; then `{ breakdown }` or `{ failed = true }`.
		local got = ui.use_state(nil :: any)
		droid.context_breakdown(props.chat):after(function(b: any)
			got:set({ breakdown = b })
		end, function(err: any)
			print(`droid: the context breakdown wasn't read: {tostring(if type(err) == "table" and err.message then err.message else err)}`)
			got:set({ failed = true })
		end)
		return Dialog {
			id = "droid-context-usage",
			open = props.open,
			size = "md",
			title = function(): string
				return string.upper(zeron.s("context.title"))
			end,
			cancel = false,
			ui.presence(function(): string
				local now = got:get()
				return if now == nil then "loading" elseif now.failed then "failed" else "shown"
			end, function(key: string): Node
				if key == "loading" then
					return ui.row {
						w_full = true,
						py = "$space.6",
						gap = "$space.2",
						items = "center",
						justify = "center",
						status.Spinner { size = 14 },
						Text { zeron.t("context.loading"), style = "body", tone = "secondary" },
					}
				elseif key == "failed" then
					return Text { zeron.t("context.failed"), style = "body", tone = "danger", wrap = true }
				end
				return shown(got:peek().breakdown)
			end, { w_full = true }),
		}
	end)
end
