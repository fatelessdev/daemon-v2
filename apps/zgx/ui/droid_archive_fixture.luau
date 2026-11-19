-- Daemon's archive guard (hook A1, B27f): Zeron's sidebar's archive (the
-- way every archive goes, screens/shell/sidebar.luau `M.archive`) beside
-- the title bar's actions (`#titlebar-actions`, where the Droid plugin
-- mounts the worktree delete dialog), with a button per chat to archive
-- it. For the plugin's tests (src/plugins/droid/page_tests_b22.rs).

local ds = require("@ds")
ds.setup()
local sidebar = require("@app/screens/shell/sidebar")

return ui.column {
	id = "root",
	w_full = true,
	h_full = true,
	theme = "zeron-dark",
	bg = "$zeron.window",
	ui.row { id = "titlebar-actions", items = "center" },
	ds.Button { "Archive Fix login", id = "archive-fix", on_click = function()
		sidebar.archive("c-fix")
	end },
	ds.Button { "Archive Notes", id = "archive-plain", on_click = function()
		sidebar.archive("c-plain")
	end },
}
