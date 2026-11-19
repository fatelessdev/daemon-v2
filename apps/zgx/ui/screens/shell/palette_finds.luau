-- Daemon: what plugins find as the palette is typed in
-- (`zeron.palette_search`; the host's plugins/palette_sources.rs), after
-- Zeron's own finds: Droid's search over its sessions' content (B15c), as
-- the Factory desktop app's palette lists it (`tof`, R:1065919-1065990).
-- Each row is drawn as a session: the chat it stands for as the palette
-- draws that chat (its state, project, branch), else when it last moved
-- and its agent's mark; its hint ("3 matches") at its end and its snippets
-- under it (ds/command_palette `snippets`). Choosing one goes back to its
-- plugin, which opens it. One that stands for a chat here is that chat's
-- one row (`covers`: its own row left out, its pin and Unarchive kept), as
-- Factory's palette lists a session once, its title match and content
-- hits merged (`XUe` R:922642-922660).
--
-- `finds.with(files, query, chats)`: the palette's search, `files` Zeron's
-- promise of its files' rows (or nil: no session open), the plugins' rows
-- after them, told again as each part comes; `chats()` the palette's own
-- session rows by id (`session:<chat>`). Nothing typed: Zeron's alone.

local locale = require("@ds/locale")

local M = {}

local function rows_of(found: { any }, chats: () -> { [string]: any }): { any }
	local held: { [string]: any }? = nil
	local out: { any } = {}
	for _, r in found do
		if type(r) ~= "table" or type(r.id) ~= "string" or type(r.label) ~= "string" then
			continue
		end
		local look: any, own: any = nil, nil
		if type(r.chat) == "string" then
			held = held or chats()
			own = (held :: { [string]: any })[`session:{r.chat}`]
			look = if own and own.session then table.clone(own.session) else nil
		end
		local plugin, id = r.plugin, r.id
		table.insert(out, {
			id = `find:{plugin}:{id}`,
			label = r.label,
			section = if type(r.section) == "string" then r.section else locale.s("shell.palette.sessions"),
			scope = "sessions",
			session = look or { time = r.time, agent = r.mark },
			hint = r.hint,
			snippets = r.snippets,
			covers = if own then own.id else nil,
			pinned = if own then own.pinned else nil,
			alt = if own then own.alt else nil,
			verb = locale.s("shell.palette.open"),
			run = function()
				ui.invoke("plugins.palette_open", { plugin = plugin, row = id })
			end,
		})
	end
	return out
end

function M.with(files: any, query: string, chats: () -> { [string]: any }): any
	if query == "" then
		return files
	end
	return {
		after = function(_, ok: (any) -> (), _fail: ((any) -> ())?)
			local from_files: { any } = {}
			local from_plugins: { any } = {}
			local function tell()
				local out = table.clone(from_files)
				for _, it in from_plugins do
					table.insert(out, it)
				end
				ok(out)
			end
			if files then
				-- (A failed file search still lets the plugins' rows show.)
				files:after(function(items: any)
					from_files = if type(items) == "table" then items else {}
					tell()
				end, function()
					tell()
				end)
			end
			ui.call("plugins.palette_search", query):after(function(found: any)
				from_plugins = rows_of(if type(found) == "table" then found else {}, chats)
				tell()
			end, function()
				tell()
			end)
		end,
	}
end

return M
