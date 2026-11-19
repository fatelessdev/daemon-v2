--!strict
-- The Shared files explorer's keys, as the Factory desktop app decides
-- them: the list's `oe` (R:553946-553981) and the grid's `ne`
-- (R:553546-553578), carried from the frozen GPUI app's
-- crates/ui/src/harness/shared_files_keys.rs (5.25 Q6: in the plugin's
-- Luau, no round trip per key). No drawing here: given the rows, the active
-- one and the key, what it does. The Menu key and Shift+F10 (`ase`) are
-- zgx's own on the focused row (ds/context_menu), so not here.
--
--   Keys.list(rows, active, has_parent, e)   -> Action?
--   Keys.grid(count, columns, active, has_parent, e)   -> Action?
--
-- `active` is the active row's place (1-based) or nil; `e` a key event (`{
-- key, alt, ctrl, meta, shift }`, zgx's names: "ArrowDown", "Home",
-- "Enter", "Backspace"). An Action: `{ move = n }` (that row made active),
-- `{ toggle = path }` (a folder opened or shut), `{ open = n }` (that row
-- activated: a folder entered, a file opened), `{ parent = true }` (up a
-- folder); nil, not a key of the explorer's.

export type Action = { move: number?, toggle: string?, open: number?, parent: boolean? }
export type Row = { type: string, path: string, depth: number, expanded: boolean? }

local M = {}

-- Alt or Meta with ArrowUp: up a folder (both handlers' first test).
local function goes_up(e: any): boolean
	return (e.alt == true or e.meta == true) and e.key == "ArrowUp"
end

local function modified(e: any): boolean
	return e.alt == true or e.ctrl == true or e.meta == true
end

-- No active row yet: any move lands on the first, Enter opens it (the row
-- that holds the Tab stop, `R = k === -1 ? 0 : k`).
local function from_none(e: any, has_parent: boolean): Action?
	local k = e.key
	if k == "ArrowDown" or k == "ArrowUp" or k == "Home" or k == "End" or k == "ArrowLeft" or k == "ArrowRight" then
		return { move = 1 }
	elseif k == "Enter" then
		return { open = 1 }
	elseif k == "Backspace" and has_parent then
		return { parent = true }
	end
	return nil
end

-- `poc`: the closest row above that is less deep.
local function parent_row(rows: { Row }, at: number): number?
	local depth = rows[at].depth
	for i = at - 1, 1, -1 do
		if rows[i].depth < depth then
			return i
		end
	end
	return nil
end

-- `oe`: the list. Right on a shut folder opens it, on an open one steps
-- into it; Left on an open folder shuts it, else goes to the row it's in.
-- (While searching, rows are files alone: no folder to open or shut.)
function M.list(rows: { Row }, active: number?, has_parent: boolean, e: any): Action?
	local n = #rows
	if n == 0 then
		return nil
	end
	if goes_up(e) then
		return if has_parent then { parent = true } else nil
	end
	if modified(e) then
		return nil
	end
	local at = if active and active >= 1 and active <= n then active else nil
	if not at then
		return from_none(e, has_parent)
	end
	local row = rows[at]
	local folder = row.type == "folder"
	local k = e.key
	if k == "ArrowDown" then
		return { move = math.min(at + 1, n) }
	elseif k == "ArrowUp" then
		return { move = math.max(at - 1, 1) }
	elseif k == "Home" then
		return { move = 1 }
	elseif k == "End" then
		return { move = n }
	elseif k == "ArrowRight" then
		if not folder then
			return nil
		end
		return if row.expanded then { move = math.min(at + 1, n) } else { toggle = row.path }
	elseif k == "ArrowLeft" then
		if folder and row.expanded then
			return { toggle = row.path }
		end
		local up = parent_row(rows, at)
		return if up then { move = up } else nil
	elseif k == "Enter" then
		return { open = at }
	elseif k == "Backspace" then
		return if has_parent then { parent = true } else nil
	end
	return nil
end

-- `ne`: the grid, `columns` wide. Across by one, down and up by a row
-- (none past the last row, a short last row landing on its last tile),
-- Home and End along the row, Ctrl+Home and Ctrl+End to the first and last.
function M.grid(count: number, columns: number, active: number?, has_parent: boolean, e: any): Action?
	if count == 0 then
		return nil
	end
	local cols = math.max(1, columns)
	if goes_up(e) then
		return if has_parent then { parent = true } else nil
	end
	if e.ctrl == true and e.key == "Home" then
		return { move = 1 }
	end
	if e.ctrl == true and e.key == "End" then
		return { move = count }
	end
	if modified(e) then
		return nil
	end
	local at = if active and active >= 1 and active <= count then active else nil
	if not at then
		return from_none(e, has_parent)
	end
	-- (0-based, as Factory counts: the row's first tile.)
	local i = at - 1
	local start = (i // cols) * cols
	local last = count - 1
	local k = e.key
	if k == "ArrowRight" then
		return { move = math.min(i + 1, last) + 1 }
	elseif k == "ArrowLeft" then
		return { move = math.max(i - 1, 0) + 1 }
	elseif k == "ArrowDown" then
		if start + cols > last then
			return nil
		end
		return { move = math.min(i + cols, last) + 1 }
	elseif k == "ArrowUp" then
		if i - cols < 0 then
			return nil
		end
		return { move = i - cols + 1 }
	elseif k == "Home" then
		return { move = start + 1 }
	elseif k == "End" then
		return { move = math.min(start + cols - 1, last) + 1 }
	elseif k == "Enter" then
		return { open = at }
	elseif k == "Backspace" then
		return if has_parent then { parent = true } else nil
	end
	return nil
end

-- `ioc`: how many tiles a row of the grid holds, `width` wide: 112-point
-- tiles 8 apart inside 12 points either side (`bic`, `K9t`, `Cic`).
function M.columns(width: number): number
	return math.max(1, math.floor((width - 2 * 12 + 8) / (112 + 8)))
end

-- `Hoc` (R:556278): the keys that leave an open file (Escape, Alt+Left,
-- Meta+[), for the open file's view (B16c).
function M.leaves_file(e: any): boolean
	return e.key == "Escape" or (e.alt == true and e.key == "ArrowLeft") or ((e.meta == true or e.cmd == true) and e.key == "[")
end

return M
