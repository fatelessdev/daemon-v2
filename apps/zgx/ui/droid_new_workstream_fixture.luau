-- Daemon's Droid plugin's New Workstream (plugins-builtin/droid/
-- new_workstream.luau): the Workstreams page in its page's place, beside a
-- lead's chat as the chat page has it (`hook:chat.transcript`, the session
-- provided) over Zeron's message box with Daemon's hold (hook C1,
-- screens/chat/droid_words): for the plugin's tests
-- (src/plugins/droid/page_tests_b22.rs). The host plays the proxy's
-- `plugin.droid.droid` and the window's `chat.droid_launches`.

local ds = require("@ds")
ds.setup()
local droid_words = require("@app/screens/chat/droid_words")

local CHAT = "c-new"
local draft = ui.state("fixture.draft", "")
-- `.page`, "0" while the window shows another page: the Workstreams page
-- taken down, as the page area drops a page that's left; "1" builds it again.
local page_shown = ui.state("droid_new_workstream_fixture.page", "1")

return ui.row {
	id = "root",
	w_full = true,
	h_full = true,
	theme = "zeron-dark",
	bg = "$zeron.window",
	ui.column {
		w = 500,
		h_full = true,
		provide = { page = { id = "workstreams", title = "Workstreams" } },
		ui.presence(function(): string
			return page_shown:get()
		end, function(key: string): Node
			if key == "0" then
				return ui.div {}
			end
			return ui.column { id = "slot", class = "plugin-page plugin-droid", w_full = true, h_full = true, ui.text { "placeholder" } }
		end, { w_full = true, h_full = true }),
	},
	ui.column {
		grow = 1,
		h_full = true,
		provide = { session = CHAT },
		-- (As screens/chat/session.luau has it: the hooked column inside the
		-- page's presence, filled by the transcript's list.)
		ui.column {
			w_full = true,
			grow = 1,
			min_h = 0,
			ui.presence(function(): string
				return "session"
			end, function(_k: string): Node
				return ui.column {
					hook = "chat.transcript",
					w_full = true,
					h_full = true,
					min_h = 0,
					ui.div { hook = "chat.transcript.head", w_full = true },
					ui.list {
						id = "transcript",
						label = "Conversation",
						w_full = true,
						h_full = true,
						data = ui.state("fixture.messages", {} :: { any }),
						key = "id",
						row = function(_m: any): Node
							return ui.div {}
						end,
					},
				}
			end, { w_full = true, h_full = true }),
		},
		ds.Composer {
			value = draft,
			model = ui.state("fixture.model", "m" :: string?),
			effort = ui.state("fixture.effort", "medium" :: string?),
			harnesses = { { id = "droid", label = "Droid", mark = "droid" } },
			models = { { value = "m", label = "Model", harness = "droid" } },
			placeholder = ui.computed(function(): string
				return ui.t(droid_words.placeholder(CHAT) or "chat.composer.placeholder"):get()
			end),
			hold = function(): string?
				return droid_words.hold(CHAT)
			end,
			on_send = function(text: string)
				ui.invoke("fixture.sent", text)
			end,
		},
	},
}
