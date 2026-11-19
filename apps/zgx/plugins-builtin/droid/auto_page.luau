--!strict
-- The Automations page (a plugin page, `zeron.page`) and a workstream's
-- Automations tab, put together from their pieces:
--
--   auto_parts    the small shared pieces (dot, chip, cells, crumbs, menu,
--                 models)
--   auto_nav      where the page stands, the one dialog, the row actions
--   auto_list     the list, its search, filter and pages; the empty state
--   auto_detail   one automation: Overview, Dashboard, Edit
--   auto_visual   the run's page in a web view
--   auto_edit     the edit form
--   auto_gallery  Templates and the wizard
--   auto_dialogs  Delete, Attention, Review & Improve, Create with Droid,
--                 How automations work
--   auto_pane     the workstream tab
--   auto_flow     a listener's data flow, on the tab's Dashboard
--
-- The page is laid out as Zeron's plugin pages are (the GitHub board): a
-- scrolling column centred at 960 at most, its gutters tightening under a
-- pane's width; drawn again as the language changes. On the first visit,
-- How automations work opens (GPUI page.rs `welcome_seen`; Factory's
-- `factory:automations:welcome-seen:v1`, kept with `zeron.store`).

local NARROW = 640

return function(zeron: any, droid: any): any
	local P = require("./auto_parts")(zeron, droid)
	local N = require("./auto_nav")(zeron, droid, P)
	local V = require("./auto_visual")(zeron, droid, P)
	local E = require("./auto_edit")(zeron, droid, P)
	local D = require("./auto_dialogs")(zeron, droid, P, N)
	local list = require("./auto_list")(zeron, droid, P, N)
	local detail = require("./auto_detail")(zeron, droid, P, N, V, E)
	local G = require("./auto_gallery")(zeron, droid, P, N)
	local F = require("./auto_flow")(zeron, droid, P)
	-- (A workstream's Agents tab: the flow's Agents stage opens it.)
	local A = require("./agents_tab")(zeron, droid, N)
	local Pane = require("./auto_pane")(zeron, droid, P, N, D, F, A)

	local Page = ui.component(function(_props: any): Node
		local read = droid.automations()
		local width = ui.use_state(0)
		if not D.welcome_seen:peek() then
			ui.after(0, function()
				if not D.welcome_seen:peek() and N.dialog:peek() == nil then
					N.ask("welcome")
				end
			end)
		end
		local function gutter(): string
			local w = width:get()
			return if w > 0 and w < NARROW then "$space.4" else "$space.6"
		end
		local function screen(): Node
			return ui.presence(function(): string
				local s = N.screen:get()
				if s.name == "detail" then
					return `detail:{s.id}:{s.tab or ""}`
				elseif s.name == "wizard" then
					return `wizard:{s.template and s.template.id or ""}`
				end
				return s.name
			end, function(key: string): Node
				local s = N.screen:peek()
				if s.name == "detail" then
					return detail(s.id, read, s.tab)
				elseif s.name == "templates" then
					return G.Templates {}
				elseif s.name == "wizard" and s.template then
					return G.Wizard { template = s.template }
				end
				return ui.column { w_full = true, gap = "$space.5", table.unpack(list(read)) }
			end, { w_full = true, enter = { opacity = { 0, 1 }, duration = 120 }, exit = { opacity = 0, duration = 60 }, mode = "wait" })
		end
		local function page(): Node
			return ui.column {
				id = "droid-automations",
				class = "droid-automations",
				w_full = true,
				h_full = true,
				selectable = true,
				on_resize = function(size: any)
					local w = math.floor(size.w)
					if w > 0 and w ~= width:peek() then
						width:set(w)
					end
				end,
				ui.scroll {
					w_full = true,
					h_full = true,
					fade = { 16, 16 },
					fade_overflow = true,
					ui.column {
						w_full = true,
						min_h = "100%",
						items = "center",
						px = gutter,
						pt = gutter,
						pb = "$space.6",
						ui.column {
							w_full = true,
							max_w = ui.raw(960, "the plugin pages' column (the GitHub board's)"),
							gap = "$space.5",
							screen(),
						},
					},
				},
				D.View(),
			}
		end
		local locale = ui.shared("zeron.locale", "en")
		return ui.presence(function(): string
			local l = locale:get()
			return if type(l) == "string" then l else "en"
		end, function(): Node
			return page()
		end, { w_full = true, h_full = true })
	end)

	return {
		Page = Page,
		Pane = Pane.View,
		sessions_of = Pane.sessions_of,
		agents = A,
		nav = N,
		-- (The small shared pieces: the Workstreams page opens a chat and
		-- says a failure as these pages do.)
		parts = P,
	}
end
