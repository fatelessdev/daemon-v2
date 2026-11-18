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
		ui.column { id = "slot", class = "plugin-page plugin-droid", w_full = true, h_full = true, ui.text { "placeholder" } },
	},
	ui.column {
		grow = 1,
		h_full = true,
		provide = { session = CHAT },
		ui.column { hook = "chat.transcript", w_full = true, grow = 1, ui.text { "transcript" } },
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
