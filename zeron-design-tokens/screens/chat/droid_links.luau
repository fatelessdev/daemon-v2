--!strict
-- Daemon: a file link into a Droid workstream's shared folder (B16e, Q4),
-- claimed before the chat's own file links (`FileLinks.resolve`) and opened
-- in the workstream's Shared files tab, as Factory's chat opens one
-- (`Vwn` R:200293, used at R:905905: `Mg.openPath(path)` then the Files
-- tab). Droid names a shared file by its local copy,
-- `<factory dir>/spaces/<spaceId>/docs/<path>` (droid/src/services/
-- space-sync/layout.ts), so these are the links its replies write.
--
-- The bridge publishes the window's lead chats with their workstream and
-- space (`chat.droid_spaces`, apps/zgx/src/plugins/droid/bridge.rs); a
-- claimed link is handed to the Droid plugin as `chat.droid_link`
-- (`{ n, at, lead, workstream, path }`), which opens the tab from the
-- chat it was clicked in (plugins-builtin/droid/files_link.luau).
--
--   droid_links.path_in(target, space)  the path in the folder, or nil
--   droid_links.claim(target, chat)     true when the link was handed on

local sessions = require("@account/sessions")

local M = {}

local spaces = ui.shared("chat.droid_spaces", {} :: { [string]: any })
local asked = ui.shared("chat.droid_link", nil :: any)

local UUID = "^%x%x%x%x%x%x%x%x%-%x%x%x%x%-%x%x%x%x%-%x%x%x%x%-%x%x%x%x%x%x%x%x%x%x%x%x$"

local function decoded(raw: string): string
	if not string.find(raw, "%", 1, true) then
		return raw
	end
	return (string.gsub(raw, "%%(%x%x)", function(h: string): string
		return string.char(tonumber(h, 16) :: number)
	end))
end

-- `Vwn`: the link's segments (backslashes as slashes, "" and "." left
-- out); the first `spaces/<uuid>/docs`; its uuid this space's (any case);
-- what follows, joined, unless a segment of it is "..".
function M.path_in(target: string, space: string?): string?
	if space == nil or space == "" then
		return nil
	end
	local path = string.match(target, "^%s*(.-)%s*$") or target
	-- (A `file://` link, or one with a line after `#`: its path.)
	if string.sub(path, 1, 7) == "file://" then
		path = string.sub(path, 8)
	end
	path = string.match(path, "^([^#]*)") or path
	path = decoded((string.gsub(path, "\\", "/")))
	local parts: { string } = {}
	for s in string.gmatch(path, "[^/]+") do
		if s ~= "." then
			table.insert(parts, s)
		end
	end
	for i, s in parts do
		if s == "spaces" and string.match(parts[i + 1] or "", UUID) and parts[i + 2] == "docs" then
			if string.lower(parts[i + 1]) ~= string.lower(space) then
				return nil
			end
			local rest = table.move(parts, i + 3, #parts, 1, {})
			if table.find(rest, "..") then
				return nil
			end
			return table.concat(rest, "/")
		end
	end
	return nil
end

-- The lead chat whose workstream `chat` is in: itself, or an agent's lead.
local function lead_of(chat: string): string?
	if spaces:peek()[chat] then
		return chat
	end
	for parent, list in (sessions.now:peek().children or {}) :: any do
		for _, c in list do
			if c.id == chat and c.child_kind == "agent" then
				return if spaces:peek()[parent] then parent else nil
			end
		end
	end
	return nil
end

function M.claim(target: string, chat: string?): boolean
	if chat == nil then
		return false
	end
	local lead = lead_of(chat)
	local w = lead and spaces:peek()[lead]
	if not lead or type(w) ~= "table" then
		return false
	end
	local path = M.path_in(target, w.space)
	if path == nil then
		return false
	end
	local last = asked:peek()
	asked:set({ n = (if type(last) == "table" then last.n else 0) + 1, at = chat, lead = lead, workstream = w.workstream, path = path })
	return true
end

return M
