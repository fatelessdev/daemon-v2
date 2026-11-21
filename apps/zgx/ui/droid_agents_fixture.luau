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
		gap = "$space.1",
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
	-- (No session here: as in the window, only the chat page, the panel and
	-- the message box each provide it to what is inside them.)
	-- (The lead's transcript, where a plugin places what follows its chat.)
	ui.column { provide = { session = "c-lead", panel = "fixture-panel" }, ui.div { hook = "chat.transcript", w = 10, h = 10 } },
	-- (The chat's panel, as screens/panel provides it to its tabs.)
	ui.column {
		w = 420,
		grow = 1,
		provide = { session = "c-lead", panel = "fixture-panel" },
		ui.row { id = "chips", gap = "$space.2", chip("chip-agents", "droid-agents", "Agents"), chip("chip-files", "droid-files", "Shared files") },
		ui.column {
			w_full = true,
			grow = 1,
			provide = { tab = { kind = "droid-agents", title = "Agents", data = { chat = "c-lead" } } },
			ui.column { id = "slot", class = "plugin-tab plugin-droid", w_full = true, h_full = true, ui.text { "placeholder" } },
		},
	},
	-- (The lead's message box as screens/chat/composer.luau nests it: the
	-- dock outside, its session-providing `#chat-composer` inside it, the
	-- design system's composer in that with the head hook as its `head`,
	-- and something running, so its trays' pill floats over it.)
	ui.column {
		id = "chat-composer-dock",
		w = 420,
		pt = "$space.7",
		ui.column {
			id = "chat-composer",
			hook = "chat.composer",
			provide = { session = "c-lead" },
			w_full = true,
			ds.Composer {
				value = ui.state("fixture_draft", ""),
				harnesses = { { id = "droid", label = "Droid", mark = "droid" } },
				models = { { value = "glm", label = "GLM", harness = "droid" } },
				model = ui.state("fixture_model", "glm" :: string?),
				effort = ui.state("fixture_effort", "medium" :: string?),
				tasks = ui.state("fixture_tasks", { { id = "p1", kind = "process", name = "cargo test" } } :: { any }),
				head = ui.div { hook = "chat.composer.head", w_full = true },
			},
		},
	},
}
