-- Daemon's Droid plugin's Migration tab (plugins-builtin/droid
-- ledger_pane.luau) and the panel's empty page that offers it, in a lead's
-- chat ("c-lead"), with the design system set up as the app sets it up: for
-- the tab's tests (src/plugins/droid/page_tests.rs). The host plays the
-- proxy's `plugin.droid.droid`; the test sets `droid_migration_fixture.mode`
-- ("tab", "profile", "artifacts", "tasks" or "empty") and the home's letters
-- (`.panel_key`).

local ds = require("@ds")
ds.setup()

local mode = ui.state("droid_migration_fixture.mode", "tab")
-- The home's letters, as screens/panel provides them: `{ key, n }`, `n`
-- moving on each press.
local panel_key = ui.state("droid_migration_fixture.panel_key", { key = "", n = 0 })

return ui.presence(function(): string
	return mode:get()
end, function(m: string): Node
	local inner: Node
	if m == "empty" then
		-- The panel's empty page, as screens/panel draws it: its own rows in
		-- `hook:panel.empty`, plugins' after them.
		inner = ui.column {
			id = "panel-empty",
			provide = { panel_key = panel_key },
			w_full = true,
			grow = 1,
			p = "$space.4",
			ui.column {
				hook = "panel.empty",
				w_full = true,
				gap = "$space.1",
				ui.row { id = "panel-open-browser", w_full = true, h = 36, px = "$space.2", items = "center", ui.text { "Browser", text_size = "$font.size.md" } },
			},
		}
	else
		-- ("profile": a Hackbot HQ lead's Profile tab, hackbot_hq.luau;
		-- "artifacts": the chat's Artifacts tab, artifacts_tab.luau; "tasks":
		-- the workstream's Tasks tab, tasks_tab.luau.)
		local tab = if m == "profile"
			then { kind = "droid-hackbot-profile", title = "Profile", data = { chat = "c-lead" } }
			elseif m == "artifacts" then { kind = "droid-artifacts", title = "Artifacts", data = { chat = "c-lead" } }
			elseif m == "tasks" then { kind = "droid-tasks", title = "Tasks", data = { chat = "c-lead" } }
			else { kind = "droid-migration", title = "Migration", data = { chat = "c-lead" } }
		inner = ui.column {
			w_full = true,
			h_full = true,
			provide = { tab = tab },
			ui.column { id = "slot", class = "plugin-tab plugin-droid", w_full = true, h_full = true, ui.text { "placeholder" } },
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
		inner,
	}
end, { w_full = true, h_full = true })
