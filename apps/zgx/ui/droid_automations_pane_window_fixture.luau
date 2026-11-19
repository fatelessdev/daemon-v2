-- Daemon's Droid plugin's Automations tab (plugins-builtin/droid
-- auto_pane.luau) where a real window draws it: a chat's side panel at the
-- window's right, 480 points wide below the title bar and the panel's tab
-- strip, as R27's in-app check measured it (a 1240 x 820 window, the panel
-- from x 760, its content from y 88). For the pane's tests that measure
-- where something lands in the window (src/plugins/droid/page_tests_b19b.rs);
-- droid_automations_pane_fixture.luau draws the tab alone.

local ds = require("@ds")
ds.setup()

return ui.column {
	id = "root",
	w_full = true,
	h_full = true,
	theme = "zeron-dark",
	bg = "$zeron.window",
	ui.row {
		w_full = true,
		h_full = true,
		ui.div { id = "chat", w = 760, h_full = true, shrink = 0 },
		ui.column {
			id = "panel",
			w = 480,
			h_full = true,
			shrink = 0,
			ui.div { h = 88, shrink = 0 },
			ui.column {
				w_full = true,
				grow = 1,
				min_h = 0,
				provide = { tab = { kind = "droid-automations", title = "Automations", data = { chat = "c-lead" } } },
				ui.column { id = "slot", class = "plugin-tab plugin-droid", w_full = true, h_full = true, ui.text { "placeholder" } },
			},
		},
	},
}
