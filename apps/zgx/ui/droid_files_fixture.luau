-- Daemon's Droid plugin's Shared files tab (plugins-builtin/droid
-- files_tab.luau) in a lead's chat ("c-lead") panel, with the design system
-- set up as the app sets it up: for the tab's tests
-- (src/plugins/droid/page_tests_b16b.rs). The host plays the proxy's
-- `plugin.droid.droid`; the test sets `droid_files_fixture.shown` (false:
-- the tab closed) and `droid_files_fixture.w` (the panel's width).

local ds = require("@ds")
ds.setup()

local shown = ui.state("droid_files_fixture.shown", true)
local width = ui.state("droid_files_fixture.w", 520)

return ui.column {
	id = "root",
	w_full = true,
	h_full = true,
	theme = "zeron-dark",
	bg = "$zeron.window",
	-- (The chat's panel, as screens/panel provides it to its tabs.)
	provide = { session = "c-lead", panel = "fixture-panel" },
	ui.presence(function(): string
		return if shown:get() then "tab" else "closed"
	end, function(m: string): Node
		if m ~= "tab" then
			return ui.column { id = "closed" }
		end
		return ui.column {
			w = function(): number
				return width:get()
			end,
			h_full = true,
			provide = { tab = { kind = "droid-files", title = "Shared files", data = { chat = "c-lead" } } },
			ui.column { id = "slot", class = "plugin-tab plugin-droid", w_full = true, h_full = true, ui.text { "placeholder" } },
		}
	end, { w_full = true, h_full = true }),
}
