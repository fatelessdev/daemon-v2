-- A table of data laid straight on the page: no frame or fills, a quiet
-- header over a hairline, hairlines between rows, a row washed under the
-- pointer. Its first column's text lines up with the words around it; the
-- wash hangs past the text either side by a cell's padding. Columns share
-- the width evenly unless given one (`w`); what's too long for its column
-- wraps, the header's too, and a row's cells line up along their first line.
-- For a reply's markdown table, see ds/markdown; this is for data a screen
-- or a visual lays out itself, whose cells may be any node.
--
--   DataTable {
--     columns = { { label = "Name" }, { label = "ms", align = "end" } },
--     rows = 12,
--     cell = function(r, c) return ui.text { … } end,
--   }

export type Column = {
	label: string?,
	align: ("start" | "center" | "end")?,
	w: number?,
	-- (Daemon: a header that sorts its column, as the Droid plugin's
	-- automations list sorts by title: pressed, `on_sort`; its arrow up or
	-- down while `sort` says so, its room kept while it's "none".)
	sort: ("none" | "asc" | "desc")?,
	on_sort: (() -> ())?,
}
export type Props = {
	columns: { Column },
	-- How many rows (and columns, if more than `columns` names).
	rows: number,
	count: number?,
	cell: (row: number, column: number) -> Node,
	hover: boolean?,
	label: string?,
	-- (Daemon: a row that opens what it shows, as the Droid plugin's
	-- automations list opens one; its name for assistive technology.)
	on_row: ((row: number) -> ())?,
	row_label: ((row: number) -> string)?,
	-- (Daemon: a row of a list that keeps its own selection, keys and menu,
	-- as the Droid plugin's shared files: what the caller adds to a row's
	-- box (a ref, its selected wash, its press and keys), and the row
	-- wrapped in something of its own (its context menu).)
	row_props: ((row: number) -> { [string]: any })?,
	wrap_row: ((row: number, node: Node) -> Node)?,
}

local Icon = require("@self/icon")

local JUSTIFY = { start = "start", center = "center", ["end"] = "end" }

return function(props: Props): Node
	local columns = props.columns
	local count = math.max(props.count or 0, #columns)
	local hover = props.hover ~= false
	local space = ui.theme.get("space.3")
	local pad = if type(space) == "number" then space else 12
	local function cell(c: number, content: Node): Node
		local col = columns[c] or {}
		return ui.row {
			min_w = 0,
			grow = if col.w then 0 else 1,
			basis = if col.w then nil else 0,
			shrink = if col.w then 0 else 1,
			w = if col.w then ui.raw(col.w, "the column's width, as the data asks") else nil,
			px = "$space.3",
			py = "$space.2",
			items = "start",
			justify = JUSTIFY[col.align or "start"],
			overflow = "hidden",
			content,
		}
	end
	local out: { Node } = {}
	local labelled = false
	for _, col in columns do
		if col.label and col.label ~= "" then
			labelled = true
		end
	end
	if labelled then
		local head: { Node } = {}
		for c = 1, count do
			local col = columns[c] or {}
			local text = ui.text {
				col.label or "",
				literal = true,
				wrap = true,
				min_w = 0,
				text_size = "$zeron.visual.text.sm.size",
				line_height = "$zeron.visual.text.sm.line",
				weight = "$font.weight.medium",
				color = "$text.secondary",
			}
			local words: Node = text
			local sort = col.on_sort
			if sort then
				local way = col.sort or "none"
				-- (Its room kept while unsorted, as a slot's glyph is:
				-- command_palette, code_editor's search.)
				local arrow = ui.div {
					w = 12,
					h = 12,
					shrink = 0,
					items = "center",
					justify = "center",
					color = "$text.tertiary",
					if way == "none" then nil else Icon { name = if way == "asc" then "alt-arrow-up" else "alt-arrow-down", size = 12 },
				}
				local at_end = col.align == "end"
				words = ui.row {
					min_w = 0,
					items = "center",
					gap = "$space.1",
					cursor = "pointer",
					role = "button",
					focusable = true,
					label = col.label,
					on_click = function()
						sort()
					end,
					if at_end then arrow else text,
					if at_end then text else arrow,
				}
			end
			table.insert(head, cell(c, words))
		end
		table.insert(out, ui.row { class = "data-table-head", w_full = true, head })
	end
	for r = 1, props.rows do
		if r > 1 or labelled then
			table.insert(out, ui.div {
				h = 1,
				shrink = 0,
				mx = "$space.3",
				bg = if r == 1 then "$border" else "$border.subtle",
			})
		end
		local cells: { Node } = {}
		for c = 1, count do
			table.insert(cells, cell(c, props.cell(r, c)))
		end
		local open = props.on_row
		local box: { [any]: any } = {
			class = "data-table-row",
			w_full = true,
			rounded = "$radius.md",
			hover = if hover then { bg = "$hover" } else nil,
			cursor = if open then "pointer" else nil,
			role = if open then "button" else nil,
			focusable = if open then true else nil,
			label = if open and props.row_label then props.row_label(r) else nil,
			on_click = if open then function()
				open(r)
			end else nil,
			cells,
		}
		for k, v in if props.row_props then props.row_props(r) else {} do
			box[k] = v
		end
		local row = ui.row(box)
		table.insert(out, if props.wrap_row then props.wrap_row(r, row) else row)
	end
	return ui.column {
		class = "data-table",
		role = "group",
		label = props.label,
		-- (Out past the words' edge by a cell's padding, so the text lines up
		-- with them and the wash hangs past it.)
		mx = ui.raw(-pad, "a cell's padding: the first column's text on the words' edge"),
		self = "stretch",
		out,
	}
end
