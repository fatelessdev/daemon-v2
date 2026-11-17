--!strict
-- Daemon: what a Droid review's card in the chat page asks of its chat
-- (ds/review_card `On`): the chat's waiting ask and whether it runs; the
-- review opened in the chat panel's Plan tab, the Droid plugin's
-- `droid-plan` (`rightPaneTools.plan` "Plan", I:3679; its pane is B14b's),
-- as Factory's card opens its review panel (`onOpenSpecReview`, pending or
-- read-only); and a saved spec's file, through the Droid plugin's proxy
-- (apps/zgx/src/plugins/droid/spec.rs `review_file`); and what an answered
-- call asked (its plan and title) and gave (its state, an approved spec's
-- file), read on the chat's host (its Droid session, else its run journal)
-- through the same proxy (`review_input`, row 140), for the card's title,
-- state and file buttons and its read-only Plan tab, as Factory's card
-- always has them.
--
-- The panel can't be required from here (it requires the chat screens):
-- it lends its `open_plugin_tab` (`M.opener`), as it lends the lanes theirs.

local locale = require("@ds/locale")

local M = {}

M.opener = nil :: ((session: any, tab: { [string]: any }) -> ())?

-- What each answered call asked, by `<chat>:<tool>`: `{ kind, plan,
-- title?, state?, saved_file? }` (`state`, the card state its result reads), false when its host doesn't keep it (an answered call's input
-- never changes), and who waits while it's read.
local inputs: { [string]: any } = {}
local waiting: { [string]: { (any) -> () } } = {}

local function read_input(chat: string, tool: string, got: (any) -> ())
	local key = `{chat}:{tool}`
	local known = inputs[key]
	if known ~= nil then
		got(if known == false then nil else known)
		return
	end
	if waiting[key] then
		table.insert(waiting[key], got)
		return
	end
	waiting[key] = { got }
	local function settle(found: any)
		local value = if type(found) == "table" and type(found.plan) == "string" then found else nil
		inputs[key] = if value then value else false
		local told = waiting[key] or {}
		waiting[key] = nil
		for _, tell in told do
			tell(value)
		end
	end
	ui.call("plugin.droid.droid_call", { op = "review_input", chat = chat, tool = tool }):after(settle, function(err: any)
		-- (Not kept for next time: the plugin may be off, or its host away.)
		local told = waiting[key] or {}
		waiting[key] = nil
		for _, tell in told do
			tell(nil)
		end
	end)
end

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
				-- found again by the chat, showing this review in place of
				-- another's, as setting a review replaces it, `w1`
				-- R:904951-904957.)
				data = { chat = chat, key = `plan:{chat}`, tool = review.tool, kind = review.kind, title = review.title, pending = review.pending },
				replace = true,
			})
		end,
		input = function(tool: string, got: (any) -> ())
			local chat = which()
			if not chat then
				got(nil)
				return
			end
			read_input(chat, tool, got)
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
