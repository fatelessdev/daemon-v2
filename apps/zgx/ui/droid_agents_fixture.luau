-- Daemon's Droid plugin's Agents tab (plugins-builtin/droid agents_tab.luau)
-- in a lead's chat ("c-lead") panel, with two of the panel's tab chips as
-- screens/panel draws them (the Agents tab's and the Shared files tab's),
-- and the design system set up as the app sets it up: for the tab's tests
-- (src/plugins/droid/page_tests_b17b.rs). The host plays the proxy's
-- `plugin.droid.droid`.

local ds = require("@ds")
ds.setup()

local function chip(id: string, kind: string, title: string): Node
	return ui.row {
		id = id,
		class = "panel-tab",
		provide = { panel = id, plugin_tab = `droid:{kind}` },
		h = 28,
		gap = 4,
		items = "center",
		ui.text { title },
		ui.row { class = "panel-tab-end", w = 20, h = 20 },
	}
end

return ui.column {
	id = "root",
	w_full = true,
	h_full = true,
	theme = "zeron-dark",
	bg = "$zeron.window",
	-- (The chat's panel, as screens/panel provides it to its tabs.)
	provide = { session = "c-lead", panel = "fixture-panel" },
	ui.row { id = "chips", gap = 8, chip("chip-agents", "droid-agents", "Agents"), chip("chip-files", "droid-files", "Shared files") },
	-- (The lead's message box, as screens/chat/composer draws its frame: its
	-- dock inside, the session provided.)
	ui.div { id = "chat-composer", w = 420, provide = { session = "c-lead" }, ui.div { id = "chat-composer-dock", h = 40 } },
	ui.column {
		w = 420,
		grow = 1,
		provide = { tab = { kind = "droid-agents", title = "Agents", data = { chat = "c-lead" } } },
		ui.column { id = "slot", class = "plugin-tab plugin-droid", w_full = true, h_full = true, ui.text { "placeholder" } },
	},
}
