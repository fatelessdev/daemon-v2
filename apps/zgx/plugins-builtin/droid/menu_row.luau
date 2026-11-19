-- Daemon: a panel's row that opens its choices beside it (findings 5.30,
-- B27b): its name, its value muted at its end, a chevron; pressed or
-- hovered, a side panel of the choices opens, as the composer's "where it
-- works" rows do (ui/ds/composer.luau `submenu`, not exported: built here
-- from the same ds pieces rather than edited into ds).
--
--   MenuRow {
--     label = "Lifecycle",          its name (what assistive technology calls it)
--     value = state,                the choice (State<string?>)
--     items = { Dropdown.Item },    or a function of them
--     say = function() -> string    the value as the row shows it
--     on_choose = function(v)       a pick (the caller may put `value` back)
--     siblings = { },               the other rows' open states: one opens at a time
--     indent = true,                set in under the row it belongs to
--   }

local Dropdown = require("@ds/dropdown")
local Menu = require("@ds/menu")
local FadeText = require("@ds/fade_text")

return function(props: { [string]: any }): Node
	local siblings: { State<boolean> } = props.siblings or {}
	local own: State<boolean>? = nil
	local function close_siblings()
		for _, open in siblings do
			if open ~= own then
				open:set(false)
			end
		end
	end
	return Dropdown {
		on_open = close_siblings,
		value = props.value,
		items = props.items,
		label = props.label,
		search = false,
		width = props.width or 260,
		submenu = true,
		-- (Beside the panel, as a submenu sits: composer.luau's offset.)
		placement = { side = "right", align = "start", offset = 7 },
		on_choose = props.on_choose,
		empty = props.empty,
		trigger = function(menu: any): Node
			own = menu.open
			table.insert(siblings, menu.open)
			local function open_it()
				close_siblings()
				if not menu.open:peek() then
					menu.toggle()
				end
			end
			return Menu.Row {
				role = "menuitem",
				label = props.label,
				bare = props.indent ~= true,
				bg = function()
					return if menu.open:get() then "$hover" else "#00000000"
				end,
				on_click = open_it,
				on_hover = function(inside: boolean)
					if menu.on_hover then
						menu.on_hover(inside)
					end
					if inside then
						open_it()
					end
				end,
				FadeText { props.label, text_size = "$font.size.md", color = "$text.primary", grow = 1 },
				trail = {
					ui.text {
						function(): string
							return props.say()
						end,
						text_size = "$font.size.md",
						color = "$text.tertiary",
						shrink = 0,
					},
				},
				submenu = true,
			}
		end,
	}
end
