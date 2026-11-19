-- Daemon's Droid plugin's Automations tab (plugins-builtin/droid
-- auto_pane.luau) in its tab's place, as a chat's panel draws one (a lead's
-- chat, "c-lead"), with the design system set up as the app sets it up: for
-- the pane's tests (src/plugins/droid/page_tests.rs). The host plays the
-- proxy's `plugin.droid.droid`.

local ds = require("@ds")
ds.setup()

return ui.column {
	id = "root",
	w_full = true,
	h_full = true,
	theme = "zeron-dark",
	bg = "$zeron.window",
	-- (The chat's panel, as screens/panel provides it to its tabs: what
	-- "Open skills" opens the Shared files tab in.)
	provide = { session = "c-lead", panel = "fixture-panel" },
	ui.column {
		w_full = true,
		h_full = true,
		provide = { tab = { kind = "droid-automations", title = "Automations", data = { chat = "c-lead" } } },
		ui.column { id = "slot", class = "plugin-tab plugin-droid", w_full = true, h_full = true, ui.text { "placeholder" } },
	},
}
