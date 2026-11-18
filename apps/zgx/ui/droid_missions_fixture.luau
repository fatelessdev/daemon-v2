-- Daemon's Droid plugin's Missions page (plugins-builtin/droid) in its
-- page's place, as the page area draws one, with the design system set up
-- as the app sets it up: for the page's tests (src/plugins/droid/page_tests_b24.rs).
-- The host plays the proxy's `plugin.droid.droid`.

local ds = require("@ds")
ds.setup()

return ui.column {
	id = "root",
	w_full = true,
	h_full = true,
	theme = "zeron-dark",
	bg = "$zeron.window",
	ui.column {
		w_full = true,
		h_full = true,
		provide = { page = { id = "missions", title = "Mission Control" } },
		ui.column { id = "slot", class = "plugin-page plugin-droid", w_full = true, h_full = true, ui.text { "placeholder" } },
	},
}
