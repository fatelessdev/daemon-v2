-- Daemon's Droid plugin's Plan tab (plugins-builtin/droid plan_pane.luau)
-- in a chat's panel, and a chat's transcript that opens it, with the design
-- system set up as the app sets it up: for the tab's tests
-- (src/plugins/droid/page_tests.rs). The host plays the proxy's
-- `plugin.droid.droid`; the test sets `droid_plan_fixture.mode`: "spec" (a
-- spec waiting in "c-spec"), "mission" (a proposal waiting in "c-mission"),
-- "answered" (an answered call's, read-only, in "c-old") or "transcript"
-- (the chat "c-new"'s transcript, where the tab is opened from); and
-- `.mount`, moved on to mount the tab afresh.

local ds = require("@ds")
ds.setup()

local mode = ui.state("droid_plan_fixture.mode", "spec")
-- Moved on to mount the tab afresh, as the panel does once a closed tab is
-- opened again (the host here only hears `close_tab`).
local mount = ui.state("droid_plan_fixture.mount", "0")

local tabs = {
	spec = { chat = "c-spec", key = "plan:c-spec", tool = "t-1", kind = "spec", title = "Ship the parser", pending = true },
	mission = { chat = "c-mission", key = "plan:c-mission", tool = "m-1", kind = "mission", title = "Port billing", pending = true },
	answered = { chat = "c-old", key = "plan:c-old", tool = "t-old", kind = "spec", pending = false },
}

return ui.presence(function(): string
	return `{mode:get()}:{mount:get()}`
end, function(key: string): Node
	local m = string.match(key, "^[^:]+") or "spec"
	local inner: Node
	local session: string
	if m == "transcript" then
		session = "c-new"
		-- The chat's transcript, as screens/chat draws it: plugins' nodes in
		-- `hook:chat.transcript`.
		inner = ui.column { id = "transcript", hook = "chat.transcript", w_full = true, grow = 1, ui.text { "transcript" } }
	else
		local data = tabs[m]
		session = data.chat
		inner = ui.column {
			w_full = true,
			h_full = true,
			provide = { tab = { kind = "droid-plan", title = "Plan", data = data } },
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
		provide = { session = session, panel = "fixture-panel" },
		inner,
	}
end, { w_full = true, h_full = true })
