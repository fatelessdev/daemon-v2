--!strict
-- Daemon (hook A1, findings 5.30 W3, B27f): archiving a Droid chat is
-- handed to the Droid plugin, which asks Factory's archive guard first
-- (`ZLo` R:874361, `TOo` R:845237; 5.30 Q10): when the chat's session is
-- the last live one of a Droid-managed worktree, archiving it would delete
-- that worktree, so the worktree delete dialog opens instead, with
-- "Archiving this session will delete its worktree." (reason Archive);
-- otherwise the plugin archives it at once. Cancel archives nothing.
--
-- `sidebar.luau` `M.archive` (every archive's way: the row's menu, ⌘⇧A,
-- the palette, a side chat's corner) asks `claim(id)` first. A Droid chat
-- (its harness Droid, with Droid's session) is claimed while the Droid
-- plugin is on: it is handed on as `chat.droid_archive` (`{ n, chat }`),
-- and once it has left the list, the page leaves it as `M.archive` would.
-- With the plugin off nothing is claimed and Zeron archives as before.
--
--   droid_archive.claim(id)  true when the archive was handed on

local sessions = require("@account/sessions")
local route = require("@app/screens/shell/route")
local plugin_state = require("@app/screens/plugins/state")

local M = {}

local DROID = "acp.daemon-droid"

local asked = ui.shared("chat.droid_archive", nil :: any)
-- The chats handed on, until they leave the list.
local handed = ui.state("shell_droid_archive_handed", {} :: { [string]: boolean })

local function droid_on(): boolean
	for _, p in plugin_state.list:peek() do
		if p.id == "droid" then
			return p.status == "on"
		end
	end
	return false
end

function M.claim(id: string): boolean
	if not droid_on() then
		return false
	end
	local chat = nil
	for _, c in sessions.now:peek().chats or {} do
		if c.id == id then
			chat = c
			break
		end
	end
	if chat == nil or chat.harness ~= DROID or chat.harness_session == nil then
		return false
	end
	local now = table.clone(handed:peek())
	now[id] = true
	handed:set(now)
	local before = asked:peek()
	asked:set({ n = (if type(before) == "table" then before.n or 0 else 0) + 1, chat = id })
	return true
end

-- A handed chat archived (by the plugin, or with its worktree): off the
-- page if it is open there, as `M.archive` leaves it.
ui.effect(function()
	local chats = sessions.now:get().chats or {}
	local now = handed:peek()
	if next(now) == nil then
		return
	end
	local live: { [string]: boolean } = {}
	for _, c in chats do
		live[c.id] = true
	end
	local left = table.clone(now)
	local moved = false
	for id in now do
		if not live[id] then
			left[id] = nil
			moved = true
			if route.current:peek().session == id then
				route.new_chat()
			end
		end
	end
	if moved then
		handed:set(left)
	end
end)

return M
