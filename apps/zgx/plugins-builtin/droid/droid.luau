--!strict
-- Droid, through Daemon ("droid"): what the app's proxy
-- (apps/zgx/src/plugins/droid.rs) hears of this device's Droid, for this
-- plugin alone. Kept here rather than in zeron.luau, so upstream's SDK stays
-- as it ships.
--
--   droid.workstreams()   in a build function: keeps the workstreams up to
--                         date while the node shows (Droid's daemon pushes
--                         its working states; the app reads them again every
--                         30 seconds and as the window comes to the front)
--                         and returns a function reading them: `{ { id,
--                         chat?, title?, agents, state } }`, most recently
--                         active first (`state` "question" | "approval" |
--                         "working" | "idle"; no `title`: untitled), or nil
--                         until first read

return function(id: string): any
	local prefix = `plugin.{id}`
	local heard = ui.shared(`{prefix}.droid`, {} :: any)
	local M = {}

	-- How many nodes show the workstreams; the host told only as that goes
	-- from none to some and back.
	local showing = 0
	local told = false
	local asking = false
	local function tell()
		asking = false
		if (showing > 0) ~= told then
			told = showing > 0
			ui.invoke(`{prefix}.droid_watch`, told)
		end
	end
	local function soon()
		if not asking then
			asking = true
			ui.after(0, tell)
		end
	end

	function M.workstreams(): () -> any
		showing += 1
		soon()
		pcall(ui.on_cleanup, function()
			showing -= 1
			soon()
		end)
		return function(): any
			return (heard:get() or {}).workstreams
		end
	end

	return M
end
