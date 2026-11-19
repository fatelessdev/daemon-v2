-- Daemon (hook H3, findings 5.22 section 6): the panel on show, for
-- plugins (`zeron.panel_shown()`): `{ key, open, tab }`, `key` whose tabs
-- (screens/panel/state `M.key`, a Droid agent's chat its lead's), `open`
-- whether the panel is open, `tab` its active tab (`{ kind, plugin?,
-- plugin_kind? }`, none on its home). Published as the window's shared
-- `zeron.panel_shown`. The Droid plugin hides a lead's activity line
-- while its Agents tab is on show (Factory's `agentsViewFocused`, R:908104).

local route = require("@app/screens/shell/route")
local state = require("@app/screens/panel/state")

local shell_view: any = nil
do
	local ok, found = pcall(function()
		return (require :: any)("@app/screens/shell/view")
	end)
	if ok then
		shell_view = found
	end
end

local shown = ui.shared("zeron.panel_shown", nil :: any)

local now = ui.computed(function(): any
	local key = state.key(route.session:get(), route.project:get(), route.page:get())
	if not key then
		return nil
	end
	local s = state.of(key)
	local t = if s.active then state.find(key, s.active) else nil
	local open = shell_view ~= nil and shell_view.files ~= nil and shell_view.files:get() == true
	return {
		key = key,
		open = open,
		tab = if t then { kind = t.kind, plugin = (t :: any).plugin, plugin_kind = (t :: any).plugin_kind } else nil,
	}
end)

local said = ""
ui.effect(function()
	local v = now:get()
	local tab = if v and v.tab then `{v.tab.kind}/{v.tab.plugin or ""}/{v.tab.plugin_kind or ""}` else ""
	local key = if v then `{v.key}\0{v.open}\0{tab}` else ""
	if key ~= said then
		said = key
		shown:set(v)
	end
end)

return {}
