--!strict
-- Daemon: what a Droid review's card in the chat page asks of its chat
-- (ds/review_card `On`): the chat's waiting ask and whether it runs; the
-- review opened in the chat panel's Plan tab, the Droid plugin's
-- `droid-plan` (`rightPaneTools.plan` "Plan", I:3679; its pane is B14b's),
-- as Factory's card opens its review panel (`onOpenSpecReview`, pending or
-- read-only); and a saved spec's file, through the Droid plugin's proxy
-- (apps/zgx/src/plugins/droid/spec.rs `review_file`).
--
-- The panel can't be required from here (it requires the chat screens):
-- it lends its `open_plugin_tab` (`M.opener`), as it lends the lanes theirs.

local locale = require("@ds/locale")

local M = {}

M.opener = nil :: ((session: any, tab: { [string]: any }) -> ())?

-- The handlers for chat `which()`'s cards, its session `session()`.
function M.on(which: () -> string?, session: () -> any): any
	return {
		ask = function(): any
			local s = session()
			return if type(s) == "table" then s.ask else nil
		end,
		running = function(): boolean
			local s = session()
			return type(s) == "table" and s.running == true
		end,
		open = function(review: { tool: string, kind: string, title: string?, pending: boolean })
			local chat, opener = which(), M.opener
			if not chat or not opener then
				return
			end
			opener(chat, {
				plugin = "droid",
				kind = "droid-plan",
				title = locale.s("ds.review_card.plan_tab"),
				icon = "document",
				-- (One review a chat, `qjt`'s `<session>:<toolUse>`: the tab
				-- found again by the chat.)
				data = { chat = chat, key = `plan:{chat}`, tool = review.tool, kind = review.kind, title = review.title, pending = review.pending },
			})
		end,
		file = function(where: { path: string?, ref: string? }, how: string)
			ui.call("plugin.droid.droid_call", { op = "review_file", path = where.path or ui.null, ref = where.ref or ui.null, how = how })
				:after(function() end, function(err: any)
					print(`zeron-zgx: a saved spec wasn't opened: {err}`)
				end)
		end,
	}
end

return M
