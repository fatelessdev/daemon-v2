-- A prompt still waiting for its reply, drawn by ds/transcript with a
-- `turn_state` that says something in the working word's place (as Droid's
-- status line does through `chat.turn_word` while a model request is
-- retried before the first reply): for src/plugins/droid/page_tests.rs's
-- check that the waiting line draws those words.

ui.theme.strict("warn")
local ds = require("@ds")
ds.setup()
local T = require("@ds/transcript")

local messages = ui.shared("transcript_messages", {} :: { any })
local word = ui.shared("turn_word", nil :: any)

-- (Inside a component: the transcript keeps state of its own.)
return ui.component(function(): Node
	return ui.column {
		id = "conversation",
		w_full = true,
		h_full = true,
		T.Transcript {
			messages = messages,
			turn_state = function(_m: any, _sending: boolean): any
				return word:get()
			end,
		},
	}
end)({})
