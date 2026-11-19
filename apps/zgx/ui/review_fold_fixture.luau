-- A reply as the chat bridge lays it out (src/chat.rs `message`, handed in
-- as the shared `review_fold.messages`), drawn by ds/transcript with the
-- chat page's review handlers played here: for page_tests_b19d's check that
-- a Droid review's card stands outside the tools' fold (H7), in the full
-- layout and the compact one (`review_fold.compact`).

ui.theme.strict("warn")
local ds = require("@ds")
ds.setup()
local T = require("@ds/transcript")

local messages = ui.shared("review_fold.messages", {} :: { any })
local compact = ui.shared("review_fold.compact", false)

-- (Inside a component: the transcript keeps state of its own.)
return ui.component(function(): Node
	return ui.column {
		id = "conversation",
		w_full = true,
		h_full = true,
		T.Transcript {
			messages = messages,
			compact = function(): boolean
				return compact:get() == true
			end,
			on_review = {
				ask = function(): any
					return nil
				end,
				running = function(): boolean
					return false
				end,
				open = function(_) end,
				file = function(_, _) end,
			},
		},
	}
end)({})
