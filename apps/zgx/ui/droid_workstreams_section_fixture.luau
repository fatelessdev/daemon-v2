-- Daemon's Workstreams section (hook W1, B28b): Zeron's sidebar as the
-- window draws it (screens/shell/sidebar.luau, over ds/sidebar.luau) beside
-- the title bar's actions (`#titlebar-actions`, where the Droid plugin
-- mounts New Workstream and fills the section). For the plugin's tests
-- (src/plugins/droid/page_tests_b22.rs). The host plays the engine's
-- `sessions` and the proxy's `plugin.droid.droid`.

local ds = require("@ds")
ds.setup()
local sidebar = require("@app/screens/shell/sidebar")
require("@app/screens/shell/activity").on:set(false)

return ui.row {
	id = "root",
	w_full = true,
	h_full = true,
	theme = "zeron-dark",
	bg = "$zeron.window",
	sidebar.Sidebar { collapsed = ui.state("fixture.collapsed", false) },
	ui.row { id = "titlebar-actions", items = "center" },
}
