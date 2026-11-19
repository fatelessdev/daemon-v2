-- Daemon (hook S1, findings 5.26): a built-in plugin's page listed in
-- Settings under its heading (`zeron.page { settings = "Daemon" }`, kept
-- by the host for Zeron's own plugins alone) in place of the sidebar, and
-- drawn as the page area draws a plugin's page (screens/shell/page.luau
-- `plugin_page`): an element the plugin fills by selector
-- (`.plugin-page.plugin-<id>`, the page provided). Its id in Settings is
-- `<plugin>-<page>` (`zeron.open { settings = "droid-workstream_settings" }`).
--
-- The user put Workstream settings here (2026-11-18): "one of the sections
-- should be Daemon and has the workstream settings menu".

local settings = require("@app/screens/shell/settings")
local ds = require("@ds")

local pages = ui.shared("plugins.pages", {} :: { any })

local function view(plugin: string, id: string, title: string): () -> Node
	return function(): Node
		return ui.column {
			w_full = true,
			provide = { page = { id = id, title = title } },
			ui.column {
				class = `plugin-page plugin-{plugin}`,
				w_full = true,
				ds.EmptyState { icon = "widget", size = "sm", title = title },
			},
		}
	end
end

settings.extra("plugin-pages", function(): { any }
	local out = {}
	for _, p in (pages:get() or {}) :: { any } do
		if type(p.settings) == "string" then
			table.insert(out, {
				id = `{p.plugin}-{p.id}`,
				title = p.title,
				icon = p.icon or "widget",
				group = p.settings,
				view = view(p.plugin, p.id, p.title),
			})
		end
	end
	return out
end)

return {}
