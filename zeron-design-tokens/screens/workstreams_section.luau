--!strict
-- Daemon: the sidebar's Workstreams section, the plugin's side (hook W1,
-- findings 5.32 B, B28b), as the Factory desktop app's (`ksn` R:503820,
-- title `sectionTitles.yourMissions` `Wmo` R:503821; its render
-- R:637441-637453). Zeron's sidebar draws it (ui/ds/sidebar.luau `made`,
-- ui/screens/shell/droid_workstreams.luau); the plugin fills
-- `sidebar.droid_workstreams` with its words and its rows:
--
-- - Every lead the proxy lists with a chat here, as Factory's
--   `missionV2Sessions` (R:1058135-1058146): the leads whole, newest first,
--   with no "Show N more" (Factory draws one for Recent only, R:637370).
-- - Each with its symbol's glyph (`missionSymbol` R:636866, the listing's
--   `symbol`) and its team's state (droid.rs `team`, Factory's `sGe`).
-- - None until the list is known: the section shows only then (`Lo`
--   R:639349-639351).
--
-- The section's "+" ("New Workstream", `qc` R:637037-637043) and its empty
-- state's row (R:637342-637351) ask through `sidebar.droid_new_workstream`;
-- the dialog is mounted here, by the title bar's actions, which every route
-- builds, so it opens over any page. Mounted there too, the workstreams are
-- kept up to date for as long as the window shows.
--
--   require("./workstreams_section")(zeron, droid, new_workstream)

return function(zeron: any, droid: any, new_workstream: any)
	local filled = ui.shared("sidebar.droid_workstreams", nil :: any)
	local asked = ui.shared("sidebar.droid_new_workstream", nil :: any)
	zeron.place {
		at = "#titlebar-actions",
		after = function(): Node
			local rows = droid.workstreams()
			ui.effect(function()
				local now = rows()
				if now == nil then
					filled:set(nil)
					return
				end
				local out: { any } = {}
				for _, w in now :: { any } do
					if type(w.chat) == "string" then
						table.insert(out, {
							chat = w.chat,
							symbol = if type(w.symbol) == "string" then new_workstream.glyph(w.symbol) else nil,
							team = w.team,
						})
					end
				end
				filled:set({ title = zeron.s("workstreams.title"), add = zeron.s("new_workstream.title"), rows = out })
			end)
			-- (An ask made before this was built isn't one for it.)
			local before = asked:peek()
			local seen = if type(before) == "table" then before.n else nil
			ui.effect(function()
				local a = asked:get()
				if type(a) ~= "table" or a.n == seen then
					return
				end
				seen = a.n
				new_workstream.open(nil)
			end)
			-- (Out of the actions' row: the dialog is a modal over the window.)
			return ui.div { id = "droid-workstreams-section", absolute = true, w = 0, h = 0, new_workstream.Dialog() }
		end,
	}
end
