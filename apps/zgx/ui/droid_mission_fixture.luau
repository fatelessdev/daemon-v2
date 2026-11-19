-- Daemon's Droid plugin's Mission tab (plugins-builtin/droid
-- mission_tab.luau) in a mission orchestrator's chat ("c-orch") panel, and
-- the chat's message box with its head hook (where the tab is opened from),
-- with the design system set up as the app sets it up: for the tab's tests
-- (src/plugins/droid/page_tests_b24.rs). The host plays the proxy's
-- `plugin.droid.droid`.

local ds = require("@ds")
ds.setup()

return ui.column {
	id = "root",
	w_full = true,
	h_full = true,
	theme = "zeron-dark",
	bg = "$zeron.window",
	-- (The chat's panel, as screens/panel provides it to its tabs.)
	ui.column {
		w = 420,
		grow = 1,
		provide = { session = "c-orch", panel = "fixture-panel" },
		ui.column {
			w_full = true,
			grow = 1,
			provide = { tab = { kind = "droid-mission", title = "Mission details", data = { chat = "c-orch" } } },
			ui.column { id = "slot", class = "plugin-tab plugin-droid", w_full = true, h_full = true, ui.text { "placeholder" } },
		},
	},
	-- (The chat's message box as screens/chat/composer.luau nests it.)
	ui.column {
		id = "chat-composer-dock",
		w = 420,
		ui.column {
			id = "chat-composer",
			hook = "chat.composer",
			provide = { session = "c-orch" },
			w_full = true,
			ui.div { hook = "chat.composer.head", w_full = true },
			ui.div { id = "fixture-pill", w_full = true, h = 40 },
		},
	},
}
