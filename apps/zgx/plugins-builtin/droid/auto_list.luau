--!strict
-- The Automations list (`automationsListV2`; GPUI crates/ui/src/automations/
-- list.rs): the heading with Refresh and New automation, the search (name,
-- description, stage, id, uuid and setup session: the proxy's
-- `matches_search`) and the trigger filter (All, Scheduled; "Clear
-- filters" while one is applied), then the
-- table: Title · Trigger type · Runs on · `···`, each title after its
-- status dot (or its spinner) with its tooltip, setups first; the Title
-- header sorts by name, up, down and back (`uLi`, R:169449-169472). Fifteen a
-- page, as Factory's table pages them (`uLi`, R:169446), "{visible} of
-- {total}" and the pager only when there's more than one page. With no
-- automations at all: "No automations yet" and its two ways in.

local Text = require("@ds/text")
local Button = require("@ds/button")
local Icon = require("@ds/icon")
local IconButton = require("@ds/icon_button").IconButton
local SearchField = require("@ds/search_field")
local Dropdown = require("@ds/dropdown")
local DataTable = require("@ds/data_table")
local EmptyState = require("@ds/empty_state")
local skeleton = require("@ds/skeleton")

local PAGE_SIZE = 15

return function(zeron: any, droid: any, P: any, N: any)
	local function head(): Node
		return ui.row {
			w_full = true,
			items = "center",
			gap = "$space.2",
			Text { zeron.t("automations.title"), style = "title", heading = 1, grow = 1, min_w = 0, truncate = true },
			IconButton {
				id = "droid-automations-refresh",
				icon = "refresh",
				label = zeron.s("automations.refresh"),
				tone = "quiet",
				on_click = function()
					droid.automation.refresh():after(function() end, P.fail)
				end,
			},
			Button {
				id = "droid-automations-new",
				tone = "primary",
				size = "sm",
				on_click = function()
					N.go({ name = "templates" })
				end,
				Icon { name = "plus", size = 14 },
				zeron.t("automations.new"),
			},
		}
	end

	local function filters(): Node
		return ui.row {
			w_full = true,
			items = "center",
			gap = "$space.2",
			SearchField {
				value = N.query,
				placeholder = zeron.s("automations.search"),
				size = "sm",
				w = 320,
				on_commit = function()
					N.page:set(0)
				end,
			},
			-- (A few choices, each with its glyph, as Zeron's own chips list
			-- theirs (the Git plugin's scope chip, the composer's access
			-- chip): an item with no glyph gets a letter tile in the accent.
			-- Scheduled is Factory's calendar, `X1e`, R:168654-168656; its
			-- popover opens from the trigger's start, `Sh` align start,
			-- R:547402.)
			Dropdown {
				value = N.trigger :: any,
				icon = "tuning",
				tone = "chip",
				search = false,
				width = 200,
				placement = { side = "bottom", align = "start", offset = 4 },
				label = function(): string
					return zeron.s(if (N.trigger:get() or "all") == "all" then "automations.filter" else "automations.filter_applied")
				end,
				heading = function(): string
					return zeron.s("automations.trigger_type")
				end,
				items = {
					{ value = "all", label = zeron.s("automations.trigger.all"), icon = "list" },
					{ value = "scheduled", label = zeron.s("automations.trigger.scheduled"), icon = "calendar" },
				},
				on_choose = function(v: string)
					N.trigger:set(v)
					N.page:set(0)
				end,
				-- (Under a rule, only while a filter is applied: "Clear
				-- filters" back to All, Factory's R:547368-547381. Zeron's
				-- clear glyph, its fields' and its file filter's ×.)
				actions = {
					{
						label = zeron.t("automations.clear"),
						icon = "close",
						shown = function(): boolean
							return (N.trigger:get() or "all") ~= "all"
						end,
						on_click = function()
							N.trigger:set("all")
							N.page:set(0)
						end,
					},
				},
			},
		}
	end

	-- The Title header's next sort, pressed: none, ascending, descending,
	-- none again (`rCr`, R:169884-169886).
	local NEXT: { [string]: string } = { none = "asc", asc = "desc", desc = "none" }

	-- One page of the table, as `.filter` leaves it.
	local function table_of(list: any, shown: any, sort: any): Node
		local by: { [string]: any } = {}
		for _, r in list.rows do
			by[r.id] = r
		end
		local rows: { any } = {}
		for _, id in shown.ids do
			table.insert(rows, by[id])
		end
		local function cell(r: number, c: number): Node
			local row = rows[r]
			if c == 1 then
				return ui.row {
					min_w = 0,
					w_full = true,
					items = "center",
					gap = "$space.3",
					P.dot(row),
					Text { row.name, style = "body", truncate = true, min_w = 0 },
				}
			elseif c == 2 then
				return Text { row.trigger_label, style = "body", tone = "secondary", truncate = true, min_w = 0 }
			elseif c == 3 then
				return Text { row.runs_on, style = "body", tone = "secondary", truncate = true, min_w = 0 }
			end
			return P.RowMenu { row = row, act = N.act, size = "sm" }
		end
		return DataTable {
			label = zeron.s("automations.title"),
			columns = {
				-- (Sorts the list, not the page: the proxy sorts before it
				-- pages, `uLi`; the page number stays, as `ZD` keeps it while
				-- the count does, R:168677-168686.)
				{
					label = zeron.s("automations.column.title"),
					sort = sort:peek(),
					on_sort = function()
						sort:set(NEXT[sort:peek()] or "none")
					end,
				},
				{ label = zeron.s("automations.column.trigger"), w = 160 },
				{ label = zeron.s("automations.column.runs_on"), w = 160 },
				{ label = "", w = 52, align = "end" },
			},
			rows = #rows,
			cell = cell,
			on_row = function(r: number)
				N.open_row(rows[r])
			end,
			row_label = function(r: number): string
				return rows[r].name
			end,
		}
	end

	local function pager(shown: any): Node?
		if shown.page_count <= 1 then
			return nil
		end
		local page = shown.page
		return ui.row {
			w_full = true,
			items = "center",
			justify = "end",
			gap = "$space.2",
			Text { shown.summary, style = "caption", tone = "tertiary", tabular = true },
			IconButton {
				icon = "alt-arrow-left",
				label = zeron.s("automations.previous_page"),
				size = "sm",
				tone = "quiet",
				disabled = page <= 0,
				on_click = function()
					N.page:set(math.max(0, page - 1))
				end,
			},
			IconButton {
				icon = "alt-arrow-right",
				label = zeron.s("automations.next_page"),
				size = "sm",
				tone = "quiet",
				disabled = page + 1 >= shown.page_count,
				on_click = function()
					N.page:set(page + 1)
				end,
			},
		}
	end

	local function empty(): Node
		return EmptyState {
			icon = "clock-circle",
			title = zeron.t("automations.empty.title"),
			body = zeron.t("automations.empty.body"),
			action = {
				label = zeron.t("automations.empty.browse"),
				on_click = function()
					N.go({ name = "templates" })
				end,
			},
			secondary = {
				label = zeron.t("automations.empty.droid"),
				on_click = function()
					N.ask("droid")
				end,
			},
		}
	end

	local function loading(): Node
		return ui.column {
			w_full = true,
			gap = "$space.2",
			label = zeron.s("automations.loading"),
			skeleton.Row { lead = 12, title = 220, trail = 120 },
			skeleton.Row { lead = 12, title = 180, trail = 120 },
			skeleton.Row { lead = 12, title = 240, trail = 120 },
		}
	end

	-- The body: drawn again as what it shows changes (its key). `sort` is
	-- the Title header's, held with the table as `uLi` holds it (R:169448):
	-- none again each time the list is shown.
	local function body(read: () -> any, sort: any): Node
		local function shown_now(): any
			local list = read()
			if list == nil then
				return nil
			end
			return droid.automation.filter {
				query = N.query:get(),
				trigger = N.trigger:get() or "all",
				sort = sort:get(),
				page_size = PAGE_SIZE,
				page = N.page:get(),
			}
		end
		return ui.presence(function(): string
			local list = read()
			if list == nil then
				return "loading"
			end
			if list.failed and #list.rows == 0 then
				return "failed"
			end
			local shown = shown_now()
			if shown.total == 0 then
				return "empty"
			end
			if shown.matched == 0 then
				return "none"
			end
			local by: { [string]: any } = {}
			for _, r in list.rows do
				by[r.id] = r
			end
			local key = { `{shown.page}/{shown.page_count}/{shown.summary}/{sort:get()}` }
			for _, id in shown.ids do
				local r = by[id]
				table.insert(key, `{r.id}|{r.name}|{r.tone}|{r.tooltip}|{r.spinner}|{r.paused}|{r.trigger_label}|{r.runs_on}|{r.actions_unavailable or ""}|{if r.pending then "p" else ""}`)
			end
			return table.concat(key, "\n")
		end, function(key: string): Node
			if key == "loading" then
				return loading()
			elseif key == "failed" then
				return Text { zeron.t("automations.failed"), style = "caption", tone = "tertiary" }
			elseif key == "empty" then
				return empty()
			elseif key == "none" then
				return ui.column {
					w_full = true,
					items = "center",
					py = "$space.8",
					Text { zeron.t("automations.no_match"), style = "body", tone = "tertiary" },
				}
			end
			local list = read()
			local shown = shown_now()
			return ui.column {
				w_full = true,
				gap = "$space.3",
				table_of(list, shown, sort),
				pager(shown),
			}
		end, { w_full = true })
	end

	local Body = ui.component(function(props: { read: () -> any }): Node
		return body(props.read, ui.use_state("none"))
	end)

	return function(read: () -> any): { Node }
		return { head(), filters(), Body { read = read } }
	end
end
