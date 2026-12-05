-- Daemon's Droid plugin's MessageUser threads (plugins-builtin/droid/
-- threads.luau) on a lead's transcript, as the chat page has it: the
-- session and its panel provided, the lead's post a text block carrying its
-- call (`post`, src/droid_post.rs), and a person's message read from the
-- chat's synced copy; beside it the chat panel's slot for the thread tab,
-- shown while `droid_threads_fixture.root` names a root. For the plugin's
-- tests (src/plugins/droid/page_tests.rs). The host plays the proxy's
-- `plugin.droid.droid` and `droid_call`.

ui.theme.strict("warn")
local ds = require("@ds")
ds.setup()
local T = require("@ds/transcript")

local root = ui.state("droid_threads_fixture.root", "")

local messages = ui.shared("transcript_messages", {
	{ id = "a1", role = "assistant", text = "", at = "Sep 8, 4:10 PM", blocks = {
		{ id = "call-post", kind = "text", text = "Started the audit.", post = "call-post" },
	} },
	{ id = "droid-msg:u1", role = "user", text = "Check the login page too", at = "Sep 8, 4:12 PM", copy = "Check the login page too" },
} :: { any })

return ui.component(function(): Node
	return ui.row {
		id = "root",
		w_full = true,
		h_full = true,
		theme = "zeron-dark",
		bg = "$zeron.window",
		provide = { session = "chat-a", panel = "fixture-panel" },
		ui.column {
			w = 640,
			h_full = true,
			ui.column {
				hook = "chat.transcript",
				w_full = true,
				h_full = true,
				T.Transcript { messages = messages },
			},
		},
		ui.presence(function(): string?
			local r = root:get()
			return if r ~= "" then r else nil
		end, function(r: string): Node
			return ui.column {
				w = 440,
				h_full = true,
				provide = { tab = { kind = "droid-thread", title = "Thread", data = { chat = "chat-a", root = r } } },
				ui.column { id = "slot", class = "plugin-tab plugin-droid", w_full = true, h_full = true, ui.text { "placeholder" } },
			}
		end, { h_full = true }),
	}
end)({})
