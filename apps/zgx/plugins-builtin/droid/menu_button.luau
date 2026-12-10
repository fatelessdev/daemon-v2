--!strict
-- A button opening a ContextMenu under it, aligned to its trailing edge
-- (used by the Shared files and Tasks tab toolbars).

local Button = require("@ds/button")
local ContextMenu = require("@ds/context_menu")

return function(label: string, items: () -> { any }?, button: { [any]: any }): Node
	local open_at: ((x: number, y: number) -> boolean)? = nil
	local ref = ui.ref()
	local b = table.clone(button)
	b.ref = ref
	b.on_click = function()
		local el, at = ref:peek(), open_at
		if not (el and at) then
			return
		end
		local menu_w = (ui.theme.get("zeron.menu.width") :: number?) or 232
		local x, y, w, h = el.x or 0, el.y or 0, el.width or 0, el.height or 0
		at(x + w - menu_w, y + h + 4)
	end
	return ContextMenu {
		label = label,
		shrink = 0,
		hook = function(at: (x: number, y: number) -> boolean)
			open_at = at
		end,
		items = items,
		Button(b :: any),
	}
end
