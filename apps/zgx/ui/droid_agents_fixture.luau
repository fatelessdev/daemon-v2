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

-- File links clicked in the lead's chat (B16e: screens/chat/droid_links,
-- as session.luau and lane_tab.luau hand them over): into the lead's shared
-- folder as Droid writes them on Windows, into another space's, and one
-- climbing out with "..".
local DroidLinks = require("@app/screens/chat/droid_links")
local SPACE = "0B5D2C1A-3E4F-4A6B-8C7D-9E0F1A2B3C4D"
for id, target in {
	link_in = `C:\\Users\\me\\.factory\\spaces\\{SPACE}\\docs\\notes\\plan.md`,
	link_other = "/home/me/.factory/spaces/11111111-2222-4333-8444-555555555555/docs/notes/plan.md",
	link_up = `file:///Users/me/.factory/spaces/{string.lower(SPACE)}/docs/../secret.md`,
} do
	ui.command {
		id = id,
		title = id,
		run = function()
			ui.shared("fixture.link_claimed", nil :: any):set(DroidLinks.claim(target, "c-lead"))
		end,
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
	-- (The lead's transcript, where a plugin places what follows its chat.)
	ui.div { hook = "chat.transcript", w = 10, h = 10 },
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
