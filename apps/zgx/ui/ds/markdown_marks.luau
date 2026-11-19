-- Daemon (zgx hook H4, spec review on zgx 5.23 §4): standing marks on a
-- Markdown text, as Factory's spec reviewer marks what a comment is on
-- (`Qco`'s `specComment` mark, R:435390-435403: the accent's dim wash,
-- underlined in the accent, a click on it picking its comment, R:435856).
-- `@ds/markdown` takes them as its `marks` prop; this holds what they do,
-- so that file only calls in.
--
--   Markdown { text = plan, marks = {
--     name = "plan-3",              -- this text among the window's
--     list = function() return { { id, from = End, to = End } } end,
--     on_mark = function(id) … end, -- a marked word clicked (optional)
--     under = function(block) return node end, -- under a top-level block (optional)
--   } }
--
-- Each run of words the text draws as one text node (a paragraph, a
-- heading, a list item's words, a table cell, a code block) is named
-- `<name>:<block>.<run>`: its top-level block (from 1) and its place among
-- that block's runs (from 1). The host's selection names the node each of
-- its ends is in and the byte offset there (src/selection_ends.rs, H3), so
-- an end is `{ block, run, at }` (`M.at`), `at` a byte offset from 0. A mark
-- covers from its `from` up to (not including) its `to`, across runs.

local M = {}

export type End = { block: number, run: number, at: number }
export type Mark = { id: string, from: End, to: End }
export type Marks = {
	name: string,
	list: () -> { Mark },
	on_mark: ((id: string) -> ())?,
	under: ((block: number) -> Node?)?,
}
-- A block being built: its marks, and the runs counted so far (`fixed`:
-- the run a part built later keeps, ds/markdown's `runs`).
export type Building = { m: Marks, block: number, k: number, list: { Mark }, fixed: number? }
-- A run's marks, as byte ranges `[s, e)` of its text.
export type Run = { id: string, ranges: { { s: number, e: number, id: string } }, on_mark: ((id: string) -> ())? }

-- The wash and underline of a marked word (Factory: `accent.bgDim` and
-- `accent.fill`; Zeron's comment wash, as a diff's commented line).
local WASH = "$zeron.diff.comment_wash"
local LINE = "$accent"

function M.id(name: string, block: number, run: number): string
	return `{name}:{block}.{run}`
end

-- An end the selection names (`id`, `offset`), if it is in this text.
function M.at(name: string, id: string?, offset: number?): End?
	if type(id) ~= "string" or type(offset) ~= "number" then
		return nil
	end
	local prefix = name .. ":"
	if string.sub(id, 1, #prefix) ~= prefix then
		return nil
	end
	local block, run = string.match(string.sub(id, #prefix + 1), "^(%d+)%.(%d+)$")
	if not block then
		return nil
	end
	return { block = tonumber(block) :: number, run = tonumber(run) :: number, at = offset }
end

-- Whether end `a` comes before `b`.
function M.before(a: End, b: End): boolean
	if a.block ~= b.block then
		return a.block < b.block
	elseif a.run ~= b.run then
		return a.run < b.run
	end
	return a.at < b.at
end

local function within(m: Mark, block: number): boolean
	return m.from.block <= block and m.to.block >= block
end

-- What block `block` is built again for: the marks over it.
function M.signature(list: { Mark }, block: number): string
	local out: { string } = {}
	for _, m in list do
		if within(m, block) then
			table.insert(out, `{m.id}@{m.from.block}.{m.from.run}.{m.from.at}-{m.to.block}.{m.to.run}.{m.to.at}`)
		end
	end
	return table.concat(out, ";")
end

-- The next run of a block being built (nil: no marks).
function M.run(b: Building?): Run?
	if not b then
		return nil
	end
	local k = b.fixed
	if not k then
		b.k += 1
		k = b.k
	end
	local here: End = { block = b.block, run = k :: number, at = 0 }
	local ranges = {}
	for _, m in b.list do
		local starts = m.from.block == b.block and m.from.run == k
		local ends = m.to.block == b.block and m.to.run == k
		if (starts or M.before(m.from, here)) and (ends or M.before(here, m.to)) then
			local s = if starts then m.from.at else 0
			local e = if ends then m.to.at else math.huge
			if e > s then
				table.insert(ranges, { s = s, e = e, id = m.id })
			end
		end
	end
	return { id = M.id(b.m.name, b.block, k :: number), ranges = ranges, on_mark = b.m.on_mark }
end

-- A block's next run kept for a part built later (a run built again as the
-- page's chips are learnt keeps its name).
function M.pin(b: Building): Building
	local pinned = table.clone(b)
	b.k += 1
	pinned.fixed = b.k
	return pinned
end

local function wash(span: { [any]: any }, id: string, r: Run)
	span.bg = WASH
	span.underline = true
	span.underline_color = LINE
	local on_mark = r.on_mark
	if on_mark and span.on_click == nil and span.href == nil then
		span.on_click = function()
			on_mark(id)
		end
	end
end

-- `span` added to a run's spans (`props`), cut where its marks start and end
-- and washed between; `cur.at` is how far into the run's text it starts.
function M.put(props: { [any]: any }, span: { [any]: any }, r: Run, cur: { at: number })
	local text = span[1]
	local n = if type(text) == "string" then #text else 0
	local from, to = cur.at, cur.at + n
	cur.at = to
	local hits = {}
	for _, range in r.ranges do
		if range.s < to and range.e > from then
			table.insert(hits, range)
		end
	end
	if #hits == 0 then
		table.insert(props, ui.span(span))
		return
	end
	-- A chip is one piece: washed whole.
	if span.icon or n == 0 then
		wash(span, hits[1].id, r)
		table.insert(props, ui.span(span))
		return
	end
	local cuts = { from, to }
	for _, h in hits do
		table.insert(cuts, math.max(h.s, from))
		table.insert(cuts, math.min(h.e, to))
	end
	table.sort(cuts)
	for i = 1, #cuts - 1 do
		local a, b = cuts[i], cuts[i + 1]
		if b > a then
			local piece = table.clone(span)
			piece[1] = string.sub(text, a - from + 1, b - from)
			-- (The first mark over it is its own: Factory's primary id.)
			for _, h in hits do
				if h.s <= a and h.e >= b then
					wash(piece, h.id, r)
					break
				end
			end
			table.insert(props, ui.span(piece))
		end
	end
end

-- Top-level block `n`, built by `build` with its marks and built again as
-- they change, and what the caller puts under it (its own room above it,
-- so a block with nothing under it keeps the text's rhythm). `box`: the box's own
-- props (a heading's pull toward what it heads).
function M.block(marks: Marks, n: number, build: (b: Building) -> Node, box: { [any]: any }?): Node
	local shown: { Mark } = {}
	local column: { [any]: any } = { w_full = true, min_w = 0 }
	for k, v in box or {} do
		column[k] = v
	end
	table.insert(
		column,
		ui.presence(function(): string
			shown = marks.list()
			return M.signature(shown, n)
		end, function(): Node
			local here = {}
			for _, m in shown do
				if within(m, n) then
					table.insert(here, m)
				end
			end
			return build({ m = marks, block = n, k = 0, list = here })
		end, { w_full = true, min_w = 0 })
	)
	if marks.under then
		local under = marks.under(n)
		if under then
			table.insert(column, under)
		end
	end
	return ui.column(column)
end

return M
