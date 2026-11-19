-- A Droid review's card (ds/review_card) for an answered call, the chat
-- page's handlers played here: the row's `droid_review` (`review_card.review`,
-- apps/zgx/src/droid_spec.rs `row`) and what its host's run journal reads
-- back (`review_card.input`, the proxy's `review_input`). A new card is
-- mounted each time `review_card.n` moves.

ui.theme.strict("warn")
local ds = require("@ds")
ds.setup()
local ReviewCard = require("@ds/review_card")

local n = ui.shared("review_card.n", 0)
local review = ui.shared("review_card.review", nil :: any)
local input = ui.shared("review_card.input", nil :: any)

return ui.column {
	w_full = true,
	p = "$space.6",
	ui.presence(function(): number
		return n:get()
	end, function(at: number): Node
		local now = review:peek()
		if at == 0 or now == nil then
			return ui.div {}
		end
		return ReviewCard.Card {
			tool = function(): any
				return { id = `t{at}`, droid_review = now }
			end,
			on = {
				ask = function(): any
					return nil
				end,
				running = function(): boolean
					return false
				end,
				open = function(_) end,
				file = function(_, _) end,
				input = function(_, got: (any) -> ())
					got(input:peek())
				end,
			},
		}
	end),
}
