--!strict
-- A workstream's Shared files tab (Factory's mission files explorer, `Ooc`
-- R:555457, its toolbar `boc` R:554213, list `goc` R:553789, grid `ooc`
-- R:553386, crumbs `XAo` R:553266 and row menu `tvo` R:555378), a plugin
-- tab in the lead's chat panel (`zeron.tab`, "panel.tabs"), opened from the
-- panel's empty page (its own row, letter D: 5.25 Q2) and from elsewhere in
-- the panel on something in the folder (files_link.luau).
--
-- The proxy (droid.luau `files`, apps/zgx/src/plugins/droid/files.rs)
-- lists the folder while the tab is drawn and gives the explorer ready to
-- draw: its state, its folder and crumbs, the rows (sorted, filtered,
-- folders opened in place) and what is active. The tab draws it and asks
-- for each change (`droid.file`); its keys are its own (files_keys.luau,
-- 5.25 Q6). The look (decisions.md, session 27): the list on Zeron's
-- data table (Name, Modified, Kind; a header sorts; folders open in
-- place), the grid's tiles on Zeron's raised surface. The view, List or
-- Grid, is the plugin's to keep (`zeron.store`, Factory's
-- `missionFilesViewMode`, List by default R:647154; 5.25 Q11).
--
-- Words: Factory's (`xFu`, I:16123), but a file's Modified time, said as
-- Zeron says a time ago ("5m": `ds/status` `ago`; Factory's `Xoe`, 5.25
-- Q5; deviation 168).
--
-- An open file shows here in the explorer's place (files_open.luau).

local Text = require("@ds/text")
local Icon = require("@ds/icon")
local Button = require("@ds/button")
local IconButton = require("@ds/icon_button").IconButton
local SearchField = require("@ds/search_field")
local ContextMenu = require("@ds/context_menu")
local EmptyState = require("@ds/empty_state")
local DataTable = require("@ds/data_table")
local Surface = require("@ds/surface")
local FileIcon = require("@ds/file_icons")
local Badge = require("@ds/badge")
local status = require("@ds/status")
local Keys = require("./files_keys")
local OpenFile = require("./files_open")
local TransferBars = require("./files_bars")

-- The list's Modified and Kind columns (`Aic`, `vic`: 88; Modified 104
-- here, as zgx's cells pad 12 a side and keep the sort arrow's room, so
-- its header reads on one line), a level's indent (12, at most 8 levels
-- deep: `goc`), the grid's tiles (`bic`, `K9t`, `Cic`: 112 square, 8
-- apart, 12 in).
local DATE_W, KIND_W, INDENT, DEEPEST = 104, 88, 12, 8
local TILE, TILE_GAP, GRID_PAD = 112, 8, 12
-- The most a folder lists (`showingFirst`'s count: the proxy's cap, B16a).
local CAP = 500
local SELECTED = "$zeron.selected.flat.bg"
local CLEAR = "#00000000"

return function(zeron: any, droid: any)
	local M = {}
	local Open = OpenFile(zeron, droid)
	local Bars = TransferBars(zeron)

	local function failed(err: any)
		zeron.toast(if type(err) == "table" and err.message then tostring(err.message) else tostring(err), { tone = "danger" })
	end

	-- The highlighter's extensions, sent as a tab first draws (5.25 Q7: what
	-- the Code kind takes).
	local languages_sent = false

	-- A file's time, as Zeron says a time ago, following the clock.
	local function ago(ms: number?): () -> string
		return function(): string
			return if ms and ms > 0 then status.ago(status.since(ms / 1000)) else ""
		end
	end

	local function kind_word(row: any): string
		return if row.type == "folder" then zeron.s("files.kinds.folder") else zeron.s(`files.kinds.{row.kind or "other"}`)
	end

	-- A value kept here and in the proxy (the search, the active row): set
	-- here, it is sent; set there (a path opened clears the search), it is
	-- followed. What comes back of what was sent is its echo, not a change.
	local function kept(published: () -> string, send: (string) -> ()): any
		local here = ui.use_state(published())
		local last = here:peek()
		local heard = last
		local pending: { string } = {}
		ui.effect(function()
			local v = published()
			if v == heard then
				return
			end
			heard = v
			local at = table.find(pending, v)
			if at then
				for _ = 1, at do
					table.remove(pending, 1)
				end
				return
			end
			table.clear(pending)
			last = v
			here:set(v)
		end)
		ui.effect(function()
			local v = here:get()
			if v == last then
				return
			end
			last = v
			table.insert(pending, v)
			send(v)
		end)
		return here
	end

	-- A button opening a menu under it, from its end (as the Automations
	-- tab's filter opens its own).
	local function menu_button(label: string, items: () -> { any }, button: { [any]: any }): Node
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

	-- The tab: `chat`, the lead's chat it's on.
	M.View = ui.component(function(props: { chat: string? }): Node
		if not languages_sent then
			languages_sent = true
			droid.file_languages(require("@ds/syntax").extensions()):after(function() end, function() end)
		end
		local teams = droid.workstreams()
		local function workstream(): string?
			for _, w in teams() or {} do
				if w.chat ~= nil and w.chat == props.chat then
					return w.id
				end
			end
			return nil
		end
		-- The folder, listed while the tab shows.
		local files = droid.files(workstream)
		local function explorer(): any
			local f = files()
			return f and f.explorer
		end
		local function ask(op: string, fields: { [string]: any }?)
			local ws = workstream()
			if ws then
				droid.file(op, ws, fields):after(function() end, failed)
			end
		end
		-- Where an addition goes (`add_folder`: the root while searching, Q9),
		-- and whether one may start (a folder, nothing being added: `Ye`).
		local function add_folder(): string
			local e = explorer()
			return if e then e.add_folder or "" else ""
		end
		local function can_add(): boolean
			local f = files()
			return f ~= nil and f.can_add == true
		end
		local view = zeron.store("files_view", "list")
		local function mode(): string
			return if view:get() == "grid" then "grid" else "list"
		end

		local query = kept(function(): string
			local e = explorer()
			return if e then e.query or "" else ""
		end, function(q: string)
			ask("set", { query = q })
		end)
		-- (The active row's id, "" for none.)
		local active = kept(function(): string
			local e = explorer()
			return if e then e.active or "" else ""
		end, function(id: string)
			ask("set", { active = id })
		end)

		-- The list's scroll: the proxy's, as the tab comes back to it
		-- (`HXe`), sent as the tab goes; back to the top for another folder,
		-- search, type or view.
		local offset = ui.use_state(0)
		local heard_scroll: number? = nil
		local shape: string? = nil
		ui.effect(function()
			local e = explorer()
			local s = if e then e.scroll else nil
			if type(s) == "number" and s ~= heard_scroll then
				heard_scroll = s
				offset:set(s)
			end
		end)
		ui.effect(function()
			local e = explorer()
			local now = `{mode()}|{e and e.folder or ""}|{query:get()}|{e and e.kind or ""}`
			if shape ~= nil and now ~= shape then
				offset:set(0)
			end
			shape = now
		end)
		pcall(ui.on_cleanup, function()
			ask("set", { scroll = offset:peek() })
		end)

		local scroller = ui.ref()
		-- A row moved to, brought into view.
		local function reveal(el: any)
			local box = scroller:peek()
			if not (box and el) then
				return
			end
			local top, bottom = el.y or 0, (el.y or 0) + (el.height or 0)
			local view_top, view_bottom = box.y or 0, (box.y or 0) + (box.height or 0)
			if top < view_top then
				offset:set(math.max(0, offset:peek() - (view_top - top)))
			elseif bottom > view_bottom then
				offset:set(offset:peek() + (bottom - view_bottom))
			end
		end

		-- After the folder moves (entered, left, a crumb, a folder opened or
		-- shut from the keys), the active row takes the focus again, the
		-- first without one (Factory's roving Tab stop, `autoFocus`).
		local refocus = false
		local function focus_active(rows: { any }, refs: { any }, tries: number?)
			ui.after(0, function()
				local id = active:peek()
				local at = 1
				for i, r in rows do
					if r.id == id then
						at = i
					end
				end
				local el = if refs[at] then refs[at]:peek() else nil
				if el then
					el:focus()
					reveal(el)
				elseif (tries or 0) < 4 then
					focus_active(rows, refs, (tries or 0) + 1)
				end
			end)
		end

		-- A row or tile activated (`Enter`, a file's click, a folder's double
		-- click): a folder entered (`onEnterFolder`), a file opened.
		local function activate(row: any)
			if row.type == "folder" then
				refocus = true
				ask("folder", { folder = row.path })
			else
				ask("open", { id = row.document })
			end
		end
		-- A click (`goc`, `ooc`): a folder selected, a file opened.
		local function clicked(row: any)
			if row.type ~= "folder" then
				activate(row)
			else
				active:set(row.id)
			end
		end
		-- A press: a folder's double click enters it (zgx counts a press's
		-- clicks, `e.clicks`, as ds/org_list reads them).
		local function pressed(row: any, e: any)
			if row.type == "folder" and type(e) == "table" and (e.clicks or 1) >= 2 then
				activate(row)
			end
		end
		-- A key's action (files_keys.luau) done: true, it was the explorer's.
		local function act(a: any, rows: { any }, refs: { any }): boolean
			if a == nil then
				return false
			end
			if a.move then
				local row = rows[a.move]
				if row then
					active:set(row.id)
					local el = if refs[a.move] then refs[a.move]:peek() else nil
					if el then
						el:focus()
						reveal(el)
					end
				end
			elseif a.toggle then
				refocus = true
				ask("toggle", { folder = a.toggle })
			elseif a.open then
				local row = rows[a.open]
				if row then
					activate(row)
				end
			elseif a.parent then
				refocus = true
				ask("parent")
			end
			return true
		end
		local function active_index(rows: { any }): number?
			local id = active:peek()
			for i, r in rows do
				if r.id == id then
					return i
				end
			end
			return nil
		end

		-- A row's menu (`tvo`): Download, a folder's as one.
		local function row_menu(row: any): { any }
			local folder = row.type == "folder"
			return {
				{
					label = zeron.s(if folder then "files.menu.download_folder" else "files.menu.download"),
					icon = "download",
					on_select = function()
						ask("download", if folder then { folder = row.path } else { id = row.document })
					end,
				},
			}
		end
		-- (`full`: a list's row, the table's width; a tile keeps its own.)
		local function with_menu(row: any, node: Node, full: boolean): Node
			return ContextMenu {
				label = row.name,
				ring = "$radius.md",
				w_full = full,
				shrink = if full then nil else 0,
				items = function(): { any }
					return row_menu(row)
				end,
				node,
			}
		end

		-- The toolbar (`boc`): search, sort, type, view, and add.
		local function toolbar(): Node
			local function sort_word(s: any): string
				return zeron.s(`files.sort.{s.key}_{s.direction}`)
			end
			local sort = menu_button(zeron.s("files.sort_by"), function(): { any }
				local e = explorer() or {}
				local now = e.sort or {}
				local out: { any } = { { heading = zeron.s("files.sort_by") } }
				for _, s in e.sorts or {} do
					table.insert(out, {
						label = sort_word(s),
						checked = function(): boolean
							return s.key == now.key and s.direction == now.direction
						end,
						on_select = function()
							ask("set", { sort = { key = s.key, direction = s.direction } })
						end,
					})
				end
				return out
			end, {
				id = "droid-files-sort",
				tone = "ghost",
				size = "xs",
				label = zeron.s("files.sort_by"),
				tooltip = zeron.s("files.sort_by"),
				Text {
					function(): string
						local e = explorer()
						return if e and e.sort then sort_word(e.sort) else ""
					end,
					style = "caption",
				},
				Icon { name = "alt-arrow-down", size = 12 },
			})
			local function applied(): number
				local e = explorer()
				return if e and e.kind then 1 else 0
			end
			local filter = menu_button(zeron.s("files.filter"), function(): { any }
				local e = explorer() or {}
				local out: { any } = {
					{ heading = zeron.s("files.type") },
					{
						label = zeron.s("files.all_types"),
						checked = function(): boolean
							return e.kind == nil
						end,
						on_select = function()
							ask("set", { kind = "" })
						end,
					},
				}
				for _, k in e.kinds or {} do
					table.insert(out, {
						label = zeron.s(`files.kinds.{k}`),
						checked = function(): boolean
							return e.kind == k
						end,
						on_select = function()
							ask("set", { kind = k })
						end,
					})
				end
				if e.clear_filters then
					table.insert(out, { separator = true })
					table.insert(out, {
						label = zeron.s("files.clear_filters"),
						on_select = function()
							ask("set", { kind = "" })
						end,
					})
				end
				return out
			end, {
				id = "droid-files-filter",
				tone = "ghost",
				size = "xs",
				label = function(): string
					local n = applied()
					return if n == 0 then zeron.s("files.filter") else zeron.s("files.filter_applied", { count = n })
				end,
				tooltip = zeron.s("files.filter"),
				Icon { name = "tuning", size = 12 },
				ui.show(function(): boolean
					return applied() > 0
				end, Badge.Count { n = applied }),
			})
			local function view_button(which: string, icon: string, word: string): Node
				return IconButton {
					id = `droid-files-view-{which}`,
					icon = icon :: any,
					label = zeron.s(word),
					size = "sm",
					lit = function(): boolean
						return mode() == which
					end,
					on_click = function()
						view:set(which)
					end,
				}
			end
			local add = menu_button(zeron.s("files.add.label"), function(): { any }?
				if not can_add() then
					return nil
				end
				return {
					{
						label = zeron.s("files.add.files"),
						icon = "document-add",
						on_select = function()
							ask("add", { pick = "files", folder = add_folder() })
						end,
					},
					{
						label = zeron.s("files.add.folder"),
						icon = "folder-with-files",
						on_select = function()
							ask("add", { pick = "folder", folder = add_folder() })
						end,
					},
				}
			end, {
				id = "droid-files-add",
				tone = "ghost",
				size = "xs",
				icon = true,
				label = zeron.s("files.add.label"),
				tooltip = zeron.s("files.add.label"),
				disabled = function(): boolean
					return not can_add()
				end,
				Icon { name = "plus", size = 14 },
			})
			return ui.row {
				id = "droid-files-toolbar",
				w_full = true,
				shrink = 0,
				items = "center",
				gap = "$space.1",
				SearchField { value = query, placeholder = zeron.s("files.search"), size = "sm", grow = 1 },
				sort,
				filter,
				ui.row {
					role = "group",
					label = zeron.s("files.view"),
					shrink = 0,
					items = "center",
					view_button("list", "list", "files.list_view"),
					view_button("grid", "widget", "files.grid_view"),
				},
				-- (Offered with a folder, `onAddFiles`: `Uau`.)
				ui.show(function(): boolean
					local f = files()
					return f ~= nil and f.space ~= nil
				end, ui.row {
					shrink = 0,
					items = "center",
					gap = "$space.1",
					ui.div { w = 1, h = 16, bg = "$border" },
					add,
				}),
			}
		end

		-- The path row (`XAo`), shown with files listed: up a folder, the
		-- crumbs from "Shared files" (the last one where it is), or a
		-- search's count.
		local function path_row(): Node
			local f = files()
			local e = f and f.explorer
			if not (f and e and f.state == "ready") then
				return ui.div {}
			end
			local out: { Node } = {}
			if e.searching then
				table.insert(out, Text {
					zeron.s("files.results", { count = e.results or 0 }),
					id = "droid-files-results",
					style = "caption",
					tone = "secondary",
					live = "polite",
				})
			else
				if e.parent ~= nil then
					table.insert(out, IconButton {
						id = "droid-files-parent",
						icon = "alt-arrow-left",
						label = zeron.s("files.parent"),
						size = "sm",
						tone = "quiet",
						on_click = function()
							refocus = true
							ask("parent")
						end,
					})
				end
				local crumbs: { any } = { { name = zeron.s("files.root"), path = "" } }
				for _, c in e.crumbs or {} do
					table.insert(crumbs, c)
				end
				for i, c in crumbs do
					if i > 1 then
						table.insert(out, Icon { name = "alt-arrow-right", size = 10, color = "$text.tertiary" })
					end
					if i == #crumbs then
						table.insert(out, Text { c.name, style = "caption", truncate = true, min_w = 0 })
					else
						table.insert(out, Button {
							class = "droid-files-crumb",
							tone = "ghost",
							size = "xs",
							on_click = function()
								refocus = true
								ask("folder", { folder = c.path })
							end,
							c.name,
						})
					end
				end
			end
			return ui.row {
				id = "droid-files-path",
				role = "group",
				label = zeron.s("files.folder_path"),
				w_full = true,
				items = "center",
				gap = "$space.1",
				min_w = 0,
				table.unpack(out),
			}
		end

		-- The list (`goc`).
		local function list(e: any): Node
			local rows: { any } = e.rows or {}
			local refs: { any } = {}
			for i = 1, #rows do
				refs[i] = ui.ref()
			end
			local function column(key: string, w: number?): any
				local now = e.sort or {}
				return {
					label = zeron.s(`files.columns.{key}`),
					w = w,
					sort = if now.key == key then now.direction else "none",
					on_sort = function()
						ask("set", { column = key })
					end,
				}
			end
			local function name_cell(row: any): Node
				local folder = row.type == "folder"
				local lead: Node
				if e.searching then
					lead = ui.div { w = 0 }
				elseif folder then
					lead = IconButton {
						class = "droid-files-chevron",
						icon = if row.expanded then "alt-arrow-down" else "alt-arrow-right",
						label = zeron.s(if row.expanded then "files.collapse" else "files.expand", { name = row.name }),
						size = "sm",
						tone = "quiet",
						on_click = function()
							ask("toggle", { folder = row.path })
						end,
					}
				else
					lead = ui.div { w = 22, h = 22, shrink = 0 }
				end
				return ui.row {
					w_full = true,
					min_w = 0,
					items = "center",
					gap = "$space.1",
					pl = INDENT * math.min(row.depth or 0, DEEPEST),
					lead,
					FileIcon { name = row.name, dir = folder, size = 16 },
					Text { row.name, style = "body", truncate = true, min_w = 0, shrink = 1 },
					if e.searching and (row.folder_path or "") ~= ""
						then Text { row.folder_path, style = "caption", tone = "tertiary", truncate = true, min_w = 0, shrink = 2 }
						else nil,
				}
			end
			local built = DataTable {
				label = if e.searching
					then zeron.s("files.search_results")
					else zeron.s("files.files_in", { folder = if (e.folder_name or "") ~= "" then e.folder_name else zeron.s("files.root") }),
				columns = { column("name"), column("modified", DATE_W), column("kind", KIND_W) },
				rows = #rows,
				cell = function(r: number, c: number): Node
					local row = rows[r]
					if c == 1 then
						return name_cell(row)
					elseif c == 2 then
						return Text { ago(row.modified), style = "caption", tone = "secondary", truncate = true }
					end
					return Text { kind_word(row), style = "caption", tone = "secondary", truncate = true }
				end,
				on_row = function(r: number)
					clicked(rows[r])
				end,
				row_label = function(r: number): string
					return rows[r].name
				end,
				row_props = function(r: number): { [string]: any }
					local row = rows[r]
					return {
						ref = refs[r],
						on_press = function(ev: any)
							pressed(row, ev)
						end,
						bg = function(): string
							return if active:get() == row.id then SELECTED else CLEAR
						end,
						on_key = function(ev: any): boolean?
							if ev.editing then
								return nil
							end
							local a = Keys.list(rows, active_index(rows), explorer() ~= nil and explorer().parent ~= nil, ev)
							return if act(a, rows, refs) then true else nil
						end,
					}
				end,
				wrap_row = function(r: number, node: Node): Node
					return with_menu(rows[r], node, true)
				end,
			}
			if refocus then
				refocus = false
				focus_active(rows, refs)
			end
			return ui.column { id = "droid-files-list", w_full = true, px = "$space.3", built }
		end

		-- The grid (`ooc`): the folder's own items as tiles.
		local function grid(e: any): Node
			local tiles: { any } = {}
			for _, r in e.rows or {} do
				if (r.depth or 0) == 0 then
					table.insert(tiles, r)
				end
			end
			local refs: { any } = {}
			local width = 0
			local out: { Node } = {}
			for i, t in tiles do
				refs[i] = ui.ref()
				local folder = t.type == "folder"
				local detail: () -> string
				local label: string
				local items = zeron.s("files.items", { count = t.items or 0 })
				if folder then
					detail = function(): string
						return items
					end
					label = zeron.s("files.folder_tile", { name = t.name, items = items })
				elseif e.searching then
					local where = if (t.folder_path or "") ~= "" then t.folder_path else zeron.s("files.root")
					detail = function(): string
						return where
					end
					label = zeron.s("files.file_tile_in", { name = t.name, kind = kind_word(t), folder = where })
				else
					detail = ago(t.modified)
					label = if t.modified
						then zeron.s("files.file_tile", { name = t.name, kind = kind_word(t), modified = detail() })
						else zeron.s("files.file_tile_undated", { name = t.name, kind = kind_word(t) })
				end
				table.insert(out, with_menu(t, Surface {
					class = "droid-files-tile",
					kind = "raised",
					depth = "flat",
					selected = function(): boolean
						return active:get() == t.id
					end,
					ref = refs[i],
					focusable = true,
					role = "button",
					label = label,
					w = TILE,
					h = TILE,
					shrink = 0,
					p = "$space.2",
					gap = "$space.1",
					on_click = function()
						clicked(t)
					end,
					on_press = function(ev: any)
						pressed(t, ev)
					end,
					on_key = function(ev: any): boolean?
						if ev.editing then
							return nil
						end
						local a = Keys.grid(#tiles, Keys.columns(width), active_index(tiles), explorer() ~= nil and explorer().parent ~= nil, ev)
						return if act(a, tiles, refs) then true else nil
					end,
					ui.row {
						w = 32,
						h = 32,
						shrink = 0,
						rounded = "$radius.sm",
						bg = "$surface.sunken",
						items = "center",
						justify = "center",
						FileIcon { name = t.name, dir = folder, size = 18 },
					},
					Text { t.name, style = "label", wrap = true, lines = 2, w_full = true, min_w = 0 },
					Text { detail, style = "label", tone = "tertiary", truncate = true, w_full = true, min_w = 0 },
				}, false))
			end
			if refocus then
				refocus = false
				focus_active(tiles, refs)
			end
			return ui.row {
				id = "droid-files-grid",
				role = "grid",
				label = if e.searching
					then zeron.s("files.search_results")
					else zeron.s("files.files_in", { folder = if (e.folder_name or "") ~= "" then e.folder_name else zeron.s("files.root") }),
				w_full = true,
				flex_wrap = true,
				gap = TILE_GAP,
				p = GRID_PAD,
				on_resize = function(size: { w: number, h: number })
					width = size.w
				end,
				table.unpack(out),
			}
		end

		-- What the folder shows (`Ooc`): its state with nothing listed, a
		-- filter or search that matches nothing, else the list or the grid.
		local function body(): Node
			local f = files()
			if f == nil or f.state == "loading" then
				return EmptyState { title = zeron.s("files.loading"), size = "sm" }
			elseif f.state == "error" then
				return EmptyState { title = zeron.s("files.could_not_load"), size = "sm" }
			elseif f.state == "empty" then
				return EmptyState { icon = "folder", title = zeron.s("files.empty_title"), body = zeron.s("files.empty_description"), size = "sm" }
			end
			local e = f.explorer or {}
			if e.empty == "no_matching" then
				return EmptyState { title = zeron.s("files.no_matching"), size = "sm" }
			elseif e.empty == "no_kind" then
				return EmptyState { title = zeron.s("files.no_kind"), size = "sm" }
			end
			return if mode() == "grid" then grid(e) else list(e)
		end
		local function body_key(): string
			local f = files()
			if f == nil then
				return "unheard"
			end
			local e = f.explorer or {}
			local key = { f.state or "", mode(), tostring(e.searching), e.empty or "", e.folder or "", e.folder_name or "" }
			for _, r in e.rows or {} do
				table.insert(key, `{r.id}|{r.depth}|{r.expanded and 1 or 0}|{r.modified or 0}|{r.items or 0}|{r.kind or ""}|{r.document or ""}`)
			end
			return table.concat(key, "\n")
		end
		local function path_key(): string
			local f = files()
			local e = f and f.explorer
			if not (f and e) then
				return ""
			end
			local key = { f.state or "", tostring(e.searching), tostring(e.results), e.folder or "", tostring(e.parent) }
			for _, c in e.crumbs or {} do
				table.insert(key, `{c.name}|{c.path}`)
			end
			return table.concat(key, "\n")
		end

		-- Files dropped or pasted on the explorer join its folder (`Ooc`'s
		-- dropzone and paste; 5.25 Q12: the proxy reads them).
		local hovering = ui.use_state(false)
		local function add_paths(list: { any }?)
			if not can_add() or not list then
				return
			end
			local paths = {}
			for _, f in list do
				if type(f) == "table" and type(f.path) == "string" and f.path ~= "" then
					table.insert(paths, f.path)
				end
			end
			if #paths > 0 then
				ask("add", { paths = paths, folder = add_folder() })
			end
		end
		local explorer_view = ui.column {
			id = "droid-files-explorer",
			w_full = true,
			grow = 1,
			min_h = 0,
			relative = true,
			on_file_hover = function(on: boolean)
				hovering:set(on and can_add())
			end,
			on_file_drop = function(list: any)
				hovering:set(false)
				add_paths(list)
			end,
			on_paste = function(e: any): boolean?
				if e.editing or not e.files or #e.files == 0 then
					return nil
				end
				add_paths(e.files)
				return true
			end,
			ui.show(function(): boolean
				return hovering:get()
			end, ui.column {
				id = "droid-files-drop",
				absolute = true,
				left = 0,
				top = 0,
				right = 0,
				bottom = 0,
				z = 5,
				items = "center",
				justify = "center",
				bg = "$surface.overlay",
				border = 2,
				border_color = "$accent",
				rounded = "$radius.md",
				pointer_events = "none",
				ui.text {
					function(): string
						local e = explorer()
						local name = if e and e.folder_name ~= nil and e.folder_name ~= "" then e.folder_name else zeron.s("files.root")
						return zeron.s("files.add.drop_here", { folder = name })
					end,
					text_size = "$font.size.md",
					color = "$text.primary",
				},
			}),
			ui.column {
				w_full = true,
				shrink = 0,
				px = "$space.3",
				pt = "$space.3",
				pb = "$space.2",
				gap = "$space.2",
				-- (Outside the list's redraws, so the search keeps its focus.)
				toolbar(),
				ui.presence(path_key, path_row, { w_full = true }),
			},
			ui.scroll {
				id = "droid-files-scroll",
				ref = scroller,
				w_full = true,
				grow = 1,
				offset = offset,
				fade = { 16, 16 },
				fade_overflow = true,
				ui.presence(body_key, body, { w_full = true }),
			},
			ui.show(function(): boolean
				local f = files()
				return f ~= nil and f.truncated == true and f.state == "ready"
			end, ui.row {
				id = "droid-files-capped",
				w_full = true,
				shrink = 0,
				px = "$space.3",
				py = "$space.2",
				Text { zeron.s("files.showing_first", { count = CAP }), style = "label", tone = "tertiary" },
			}),
		}

		-- The open file, in the explorer's place (files_open.luau).
		-- (A presence builds for "" too: nothing open, nothing drawn.)
		local function opened(key: string): Node
			if key == "" then
				return ui.div {}
			end
			return Open.View {
				open = function(): any
					local f = files()
					return f and f.open
				end,
				ask = ask,
				back = function()
					refocus = true
					ask("back", { view = mode() })
				end,
			}
		end

		return ui.column {
			id = "droid-files-pane",
			w_full = true,
			h_full = true,
			ui.show(function(): boolean
				local f = files()
				return not (f and f.open)
			end, explorer_view),
			ui.presence(function(): string
				local f = files()
				local o = f and f.open
				if not o then
					return ""
				end
				return "open"
			end, opened, { w_full = true, grow = 1, min_h = 0 }),
			Bars.View {
				transfer = function(): any
					local f = files()
					return f and f.transfer
				end,
				ask = ask,
			},
		}
	end)

	return M
end
