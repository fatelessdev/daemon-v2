-- Daemon's Droid plugin's Rewind (plugins-builtin/droid/rewind.luau) on a
-- Droid chat's transcript, as the chat page has it: the session provided,
-- `hook:chat.transcript` around ds/transcript (whose person's messages
-- carry Zeron's `chat.message.actions` among their hover actions); and a
-- second chat's node, as a rewind's new chat draws one once it's open: for
-- the plugin's tests (src/plugins/droid/page_tests.rs). The host plays the
-- proxy's `plugin.droid.droid` and `droid_call`.

ui.theme.strict("warn")
local ds = require("@ds")
ds.setup()
local T = require("@ds/transcript")

local messages = ui.shared("transcript_messages", {
	-- (One read from the chat's synced copy: Droid's id behind the mirror's.)
	{ id = "droid-msg:u1", role = "user", text = "First question\n\nwith   lines", at = "Sep 8, 4:10 PM", copy = "First question" },
	{ id = "a1", role = "assistant", text = "An answer.", at = "Sep 8, 4:11 PM", copy = "An answer." },
	{ id = "u2", role = "user", text = "Second question", at = "Sep 8, 4:12 PM", copy = "Second question" },
	{ id = "a2", role = "assistant", text = "Another answer.", at = "Sep 8, 4:13 PM", copy = "Another answer." },
} :: { any })

return ui.component(function(): Node
	return ui.column {
		id = "root",
		w_full = true,
		h_full = true,
		theme = "zeron-dark",
		bg = "$zeron.window",
		ui.column {
			provide = { session = "chat-a" },
			w_full = true,
			grow = 1,
			min_h = 0,
			ui.column {
				hook = "chat.transcript",
				w_full = true,
				h_full = true,
				T.Transcript { messages = messages },
			},
		},
		ui.column {
			provide = { session = "c-fork" },
			w_full = true,
			ui.column { hook = "chat.transcript", w_full = true, ui.text { "the fork" } },
		},
	}
end)({})
