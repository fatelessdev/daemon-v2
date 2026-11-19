--!strict
-- Daemon (hook W1, findings 5.32 B, B28b): the sidebar's Workstreams
-- section, as the Factory desktop app's sidebar has it (`ksn` R:503820:
-- Pinned, then Workstreams, then the rest; its render R:637441-637453).
-- The Droid plugin fills `sidebar.droid_workstreams` (its words, and its
-- leads' chats newest first, each with its symbol and its team's state:
-- plugins-builtin/droid/workstreams_section.luau); this hands it to Zeron's
-- sidebar (ds/sidebar.luau `made`) while the plugin is on. With the plugin
-- off, there is no section and the leads stay in their groups.
--
-- A lead's row shows its team's state, as Factory's `sGe` rolls it up
-- (R:200016-200023, applied in `utf` R:1058137-1058144): an agent waiting
-- on you wins; else the lead's own state while it isn't idle; else an agent
-- at work. Its leading slot shows its symbol (`missionSymbol`, R:636866).
-- The section's "+" (`qc` R:637037-637043), and its empty state's row, ask
-- the plugin for New Workstream through `sidebar.droid_new_workstream`.
--
--   droid_workstreams.sections         ds.Sidebar's `made` (its "+":
--                                      `new_workstream`, its `on_made`)
--   droid_workstreams.status(chat, own) the row's state (own: Zeron's)
--   droid_workstreams.symbol(chat)     the row's glyph, or nil
--   droid_workstreams.new_workstream() New Workstream asked, as the "+" does

local plugin_state = require("@app/screens/plugins/state")

local M = {}

local ID = "daemon.workstreams"

local filled = ui.shared("sidebar.droid_workstreams", nil :: any)
local asked = ui.shared("sidebar.droid_new_workstream", nil :: any)

local function droid_on(): boolean
	for _, p in plugin_state.list:get() do
		if p.id == "droid" then
			return p.status == "on"
		end
	end
	return false
end

-- What the plugin filled, while it is on.
local now = ui.computed(function(): any
	local f = filled:get()
	if type(f) ~= "table" or type(f.rows) ~= "table" or not droid_on() then
		return nil
	end
	return f
end)

-- Its rows by chat.
local by_chat = ui.computed(function(): { [string]: any }
	local out: { [string]: any } = {}
	local f = now:get()
	for _, r in (if f then f.rows else {}) :: { any } do
		if type(r) == "table" and type(r.chat) == "string" then
			out[r.chat] = r
		end
	end
	return out
end)

-- New Workstream asked of the plugin (the section's "+").
local function ask()
	local before = asked:peek()
	asked:set({ n = (if type(before) == "table" then before.n or 0 else 0) + 1 })
end
M.new_workstream = ask

M.sections = ui.computed(function(): { any }
	local f = now:get()
	if not f then
		return {}
	end
	local ids: { string } = {}
	for _, r in f.rows :: { any } do
		if type(r) == "table" and type(r.chat) == "string" then
			table.insert(ids, r.chat)
		end
	end
	return { {
		id = ID,
		title = tostring(f.title or ""),
		sessions = ids,
		add = tostring(f.add or ""),
	} }
end)

-- A lead's own state Factory counts as idle: none, or Zeron's finished,
-- failed, woken or limited marks.
local IDLE: { [string]: boolean } = { done = true, failed = true, woke = true, limited = true }

function M.status(chat: string, own: string?): string?
	local r = by_chat:get()[chat]
	if not r then
		return own
	end
	-- (Waiting on a tool's confirmation reads as Zeron's waiting on you.)
	if r.team == "waiting" then
		return "input"
	end
	if own ~= nil and not IDLE[own] then
		return own
	end
	if r.team == "working" then
		return "working"
	end
	return own
end

function M.symbol(chat: string): string?
	local r = by_chat:get()[chat]
	return if r and type(r.symbol) == "string" then r.symbol else nil
end

return M
