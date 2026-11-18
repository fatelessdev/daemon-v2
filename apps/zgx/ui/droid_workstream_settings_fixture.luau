-- Daemon's Droid plugin's Workstream settings (plugins-builtin/droid/
-- workstream_settings.luau) drawn as Settings draws a built-in plugin's
-- page: Settings' page area as screens/shell/settings.luau:466-471 wraps a
-- page (`items = "center"`), around the columns screens/settings/
-- plugin_pages.luau:19-26 gives a plugin's page (hook S1). No chat is open,
-- as when Settings is opened at launch. For the plugin's tests
-- (src/plugins/droid/page_tests_b22.rs).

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
		items = "center",
		ui.column {
			w_full = true,
			provide = { page = { id = "workstream_settings", title = "Workstream settings" } },
			ui.column { id = "slot", class = "plugin-page plugin-droid", w_full = true, ui.text { "placeholder" } },
		},
	},
}
