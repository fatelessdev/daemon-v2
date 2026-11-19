-- Daemon's Droid plugin's Worktrees (plugins-builtin/droid/
-- worktrees_page.luau) drawn as Settings draws a built-in plugin's
-- page: Settings' page area as screens/shell/settings.luau:466-471 wraps a
-- page (`items = "center"`), around the columns screens/settings/
-- plugin_pages.luau:19-26 gives a plugin's page (hook S1). No chat is open,
-- as when Settings is opened at launch. The title bar's actions
-- (`#titlebar-actions`, built on every route, Settings too) hold the
-- worktree delete dialog (archive_guard.luau). For the plugin's tests
-- (src/plugins/droid/page_tests_b22.rs).

local ds = require("@ds")
ds.setup()

return ui.column {
	id = "root",
	w_full = true,
	h_full = true,
	theme = "zeron-dark",
	bg = "$zeron.window",
	ui.row { id = "titlebar-actions", items = "center" },
	ui.column {
		w_full = true,
		items = "center",
		ui.column {
			w_full = true,
			provide = { page = { id = "worktrees", title = "Worktrees" } },
			ui.column { id = "slot", class = "plugin-page plugin-droid", w_full = true, ui.text { "placeholder" } },
		},
	},
}
