-- Daemon's Droid plugin's status line (plugins-builtin/droid/status_line.luau)
-- beside two chats' transcripts, as the chat page has them
-- (`hook:chat.transcript`, the session provided), each with its turn's foot
-- as Zeron's turn glue says it (screens/chat/turn_glue.luau, its working
-- word or what's said in its place): for the plugin's tests
-- (src/plugins/droid/page_tests.rs). The host plays the proxy's
-- `plugin.droid.droid` and the window's `chat.turn_word`.

local ds = require("@ds")
ds.setup()
local TurnGlue = require("@app/screens/chat/turn_glue")

local function chat(id: string): Node
	local said = TurnGlue.of(function(): any
		return { id = id, state = "ready", running = true }
	end)
	return ui.column {
		provide = { session = id },
		w_full = true,
		ui.column {
			hook = "chat.transcript",
			w_full = true,
			ui.text {
				id = `foot-{id}`,
				function(): string
					local s = said({ id = `reply-{id}`, started = os.time() }, false)
					-- (Whether it spins first: the tree cuts a long text short.)
					return `{id}: {if s and s.spinner then "(spins) " else ""}{if s then s.text else "working"}`
				end,
			},
		},
	}
end

-- `.away`, "1" while the window shows another chat than chat-a: its
-- transcript taken down, as the chat page's goes when a chat is opened.
local away = ui.state("droid_status_line_fixture.away", "0")

return ui.column {
	id = "root",
	w_full = true,
	h_full = true,
	theme = "zeron-dark",
	bg = "$zeron.window",
	ui.presence(function(): string
		return away:get()
	end, function(key: string): Node
		return if key == "1" then ui.div {} else chat("chat-a")
	end, { w_full = true }),
	chat("chat-b"),
}
