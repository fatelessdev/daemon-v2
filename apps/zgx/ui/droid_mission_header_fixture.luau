-- Daemon's Droid plugin's mission header (plugins-builtin/droid
-- mission_header.luau) over two chats' transcripts, a mission's
-- orchestrator ("c-orch") and one of its workers ("c-work"), and its mark
-- on the sidebar's rows (and a Hackbot HQ team's marks on its rows and
-- composers), with the design system set up as the app sets it
-- up: for the header's tests (src/plugins/droid/page_tests_b24.rs). The
-- host plays the proxy's `plugin.droid.droid`.

local ds = require("@ds")
ds.setup()

-- (As screens/chat/session.luau:261-272 lays a chat out: the session
-- provided over the page, the hooked column, its head hook first, then the
-- transcript's list.)
local function chat(id: string): Node
	return ui.column {
		id = `chat-{id}`,
		provide = { session = id },
		w_full = true,
		h = 260,
		ui.column {
			hook = "chat.transcript",
			w_full = true,
			h_full = true,
			min_h = 0,
			ui.div { hook = "chat.transcript.head", w_full = true },
			ui.column { w_full = true, grow = 1, min_h = 0 },
		},
		-- (The composer's foot's right group, as ds/composer.luau hooks it.)
		ui.row { hook = "chat.composer.toolbar.end", pointer_events = "none", items = "center", shrink = 0 },
	}
end

-- (As ds/sidebar.luau:1348-1356 nests a row: the session provided on
-- `.session-row`, its title in `.session-title`.)
local function row(id: string): Node
	return ui.row {
		id = `row-{id}`,
		class = "session-row",
		provide = { session = id },
		w = 280,
		h = 32,
		ui.row {
			class = "session-title",
			grow = 1,
			min_w = 0,
			items = "center",
			ui.text { id },
		},
	}
end

return ui.row {
	id = "root",
	w_full = true,
	h_full = true,
	theme = "zeron-dark",
	bg = "$zeron.window",
	ui.column { w = 280, row("c-orch"), row("c-work"), row("c-other") },
	ui.column { grow = 1, chat("c-orch"), chat("c-work") },
}
