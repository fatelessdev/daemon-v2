--!strict
-- Daemon (H6, 5.23): a plugin closes a tab of its own, and swaps one for
-- another, as the Factory desktop app's Plan tab exists only while a review
-- does: Close and every finished submit clear the review and the tab goes
-- (`Plu`, R:900958-900980; `ehn`, R:785219-785228), and opening another
-- review shows that one in its place (`w1`, R:904951-904957).
--
--   Panel.close_plugin_tab(session, { plugin, key, page? })
--       the plugin's tab whose `data.key` is `key`: in the panel showing,
--       as a person's close (the panel shutting with its last tab, as
--       Settings says); in another session's, gone from its tabs.
--   open_plugin_tab's `replace`: the one found by `data.key` swapped for
--       the new one when their data differ (`differs`).

local M = {}

-- Whether tab `tab`'s data differs from `data` (each a flat record).
function M.differs(tab: any, data: any): boolean
	local was = if type(tab) == "table" and type(tab.data) == "table" then tab.data else {}
	local now = if type(data) == "table" then data else {}
	for k, v in now do
		if was[k] ~= v then
			return true
		end
	end
	for k, v in was do
		if now[k] ~= v then
			return true
		end
	end
	return false
end

-- `state` is screens/panel/state; `shown` the key of the panel showing and
-- `close` its person's close, if one shows.
function M.close(state: any, session: any, tab: { [string]: any }, shown: string?, close: ((id: string) -> ())?)
	local page = tab.page
	if type(page) == "table" and page.plugin ~= tab.plugin then
		return
	end
	local k = state.key(session, nil, page)
	if not k or type(tab.key) ~= "string" then
		return
	end
	local found: string? = nil
	for _, t in state.of(k).tabs do
		local data = if type(t.data) == "table" then t.data else {}
		if t.kind == "plugin" and t.plugin == tab.plugin and data.key == tab.key then
			found = t.id
		end
	end
	if not found then
		return
	end
	if close and shown == k then
		close(found)
	else
		state.close(k, found)
	end
end

return M
