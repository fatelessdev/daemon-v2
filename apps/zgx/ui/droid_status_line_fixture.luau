-- Daemon's Droid plugin's status line (plugins-builtin/droid/status_line.luau)
-- beside two chats' transcripts, as the chat page has them
-- (`hook:chat.transcript`, the session provided), each with its turn's foot
-- as Zeron's turn glue says it (screens/chat/turn_glue.luau, its working
-- word or what's said in its place): for the plugin's tests
-- (src/plugins/droid/page_tests.rs). The host plays the proxy's
-- `plugin.droid.droid` and the window's `chat.turn_word`.
--
-- Each chat also has the composer's head hook (`chat.composer.head`), where
-- the plugin's loops pill sits (loops.luau).
--
-- chat-c is one Droid works in with no run on this device (a workstream's
-- agent, R35): its engine session isn't running, and its reply began a
-- minute ago, past the turn rule's grace.

local ds = require("@ds")
ds.setup()
local TurnGlue = require("@app/screens/chat/turn_glue")

local function chat(id: string, running: boolean?, ago: number?): Node
	local said = TurnGlue.of(function(): any
		return { id = id, state = "ready", running = running ~= false }
	end)
	-- (As screens/chat/session.luau:261-300 lays a chat out: the page's boxed
	-- presence, the hooked column filling it, its head hook first, then the
	-- transcript's list filling the rest; a node beside the hooked column
	-- lies under it, as live.)
	return ui.column {
		provide = { session = id },
		w_full = true,
		h = 200,
		ui.presence(function(): string
			return "session"
		end, function(_k: string): Node
			return ui.column {
				hook = "chat.transcript",
				w_full = true,
				h_full = true,
				min_h = 0,
				ui.div { hook = "chat.transcript.head", w_full = true },
				ui.column {
					w_full = true,
					grow = 1,
					min_h = 0,
					ui.text {
						id = `foot-{id}`,
						function(): string
							local s = said({ id = `reply-{id}`, started = os.time() - (ago or 0) }, false)
							-- (Whether it spins first: the tree cuts a long text short.)
							return `{id}: {if s and s.spinner then "(spins) " else ""}{if s then s.text else "working"}`
						end,
					},
					ui.list {
						id = `transcript-{id}`,
						label = "Conversation",
						w_full = true,
						grow = 1,
						data = ui.state(`fixture.messages.{id}`, {} :: { any }),
						key = "id",
						row = function(_m: any): Node
							return ui.div {}
						end,
					},
				},
				-- (And the place a plugin draws over the message box, as
				-- screens/chat/composer.luau:1746 has it: the loops pill.)
				ui.div { hook = "chat.composer.head", w_full = true },
			}
		end, { w_full = true, h_full = true }),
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
	chat("chat-c", false, 60),
}
