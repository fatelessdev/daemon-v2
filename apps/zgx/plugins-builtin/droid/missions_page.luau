--!strict
-- The Missions page, "Mission Control" (Droid 1.0), as the Factory desktop
-- app's (`Sjo` R:918208-918460, words `D5u` I:1809-1835): its head with
-- the description and New Mission (`vhu`, `Yfu`), the filter All /
-- Running / Paused / Completed (`Ahu`, Zeron's segmented control), then
-- the table Title · Repository · Progress · Created (`mhu`; no Computer
-- column, deviation 71), newest first, a row opening its mission
-- (`mission_open`: its chat, else a new chat in Mission mode resumed on
-- it). Loading is a spinner, a failed first read the error's words, an
-- empty list the filter's line. The rows come shaped from the proxy
-- (apps/zgx/src/plugins/droid/missions_page.rs); the page draws them.
--
-- Laid out as the Automations page is (Zeron's plugin pages: a scrolling
-- column centred at 960 at most). Factory's 24-tick bar is Zeron's
-- progress bar here, in the state's tone (`nLo`).

local Text = require("@ds/text")
local Button = require("@ds/button")
local Icon = require("@ds/icon")
local DataTable = require("@ds/data_table")
local EmptyState = require("@ds/empty_state")
local Segmented = require("@ds/segmented")
local status = require("@ds/status")
local ProgressBar = require("@ds/progress").ProgressBar

local FILTERS = { "all", "running", "paused", "completed" }

-- `nLo`'s tones as Zeron's.
local TONE: { [string]: string } = { active = "accent", done = "success", paused = "neutral", waiting = "warning" }

return function(zeron: any, droid: any, P: any, M: any)
	local function head(): Node
		return ui.column {
			w_full = true,
			gap = "$space.2",
			ui.row {
				w_full = true,
				items = "center",
				gap = "$space.2",
				Text { zeron.t("missions.title"), style = "title", heading = 1, grow = 1, min_w = 0, truncate = true },
				Button {
					id = "droid-missions-new",
					tone = "primary",
					size = "sm",
					on_click = function()
						M.new_mission()
					end,
					Icon { name = "plus", size = 14 },
					zeron.t("missions.new"),
				},
			},
			Text {
				zeron.t("missions.description"),
				style = "caption",
				tone = "secondary",
				max_w = ui.raw(420, "Factory's description width (`vhu`)"),
			},
		}
	end

	local function open(row: any)
		droid.mission.open(row.id):after(P.open_chat, function(err: any)
			P.fail(zeron.s("workstreams.resume_failed", { err = P.reason(err) }))
		end)
	end

	local function progress(row: any): Node
		local total = tonumber(row.total) or 0
		local done = tonumber(row.done) or 0
		return ui.row {
			min_w = 0,
			w_full = true,
			items = "center",
			gap = "$space.2",
			ProgressBar {
				value = if total > 0 then function(): number?
					return done / total
				end else function(): number?
					return 0
				end,
				tone = (TONE[row.tone] or "accent") :: any,
				size = "thin",
				w = 96,
				label = row.progress,
			},
			Text { row.progress, style = "caption", tone = "secondary", tabular = true },
		}
	end

	local function table_of(rows: { any }): Node
		local function cell(r: number, c: number): Node
			local row = rows[r]
			if c == 1 then
				return Text { row.title, style = "body", truncate = true, min_w = 0 }
			elseif c == 2 then
				return Text { row.repository, style = "body", tone = "secondary", truncate = true, min_w = 0 }
			elseif c == 3 then
				return progress(row)
			end
			return Text { row.created or "—", style = "body", tone = "secondary", truncate = true, min_w = 0 }
		end
		return DataTable {
			label = zeron.s("missions.title"),
			columns = {
				{ label = zeron.s("missions.column.title") },
				{ label = zeron.s("missions.column.repository") },
				{ label = zeron.s("missions.column.progress"), w = 180 },
				{ label = zeron.s("missions.column.created"), w = 190 },
			},
			rows = #rows,
			cell = cell,
			on_row = function(r: number)
				open(rows[r])
			end,
			row_label = function(r: number): string
				return rows[r].title
			end,
		}
	end

	local Body = ui.component(function(props: { read: () -> any }): Node
		local filter = ui.use_state("all")
		local function shown(): { any }
			local list = props.read()
			local out: { any } = {}
			if type(list) ~= "table" or type(list.rows) ~= "table" then
				return out
			end
			local f = filter:get()
			for _, r in list.rows do
				if f == "all" or r.filter == f then
					table.insert(out, r)
				end
			end
			return out
		end
		local options: { any } = {}
		for _, f in FILTERS do
			table.insert(options, { value = f, label = zeron.t(`missions.filter.{f}`) })
		end
		return ui.column {
			w_full = true,
			gap = "$space.4",
			Segmented { id = "droid-missions-filter", value = filter, options = options, label = zeron.t("missions.title") },
			ui.presence(function(): string
				local list = props.read()
				if list == nil or list.state == "loading" then
					return "loading"
				elseif list.state == "failed" then
					return "failed"
				end
				local rows = shown()
				if #rows == 0 then
					return `empty:{filter:get()}`
				end
				local key = { filter:get() }
				for _, r in rows do
					table.insert(key, `{r.id}|{r.chat or ""}|{r.title}|{r.repository}|{r.tone}|{r.progress}|{r.created or ""}`)
				end
				return table.concat(key, "\n")
			end, function(key: string): Node
				if key == "loading" then
					return ui.column {
						w_full = true,
						h = 200,
						items = "center",
						justify = "center",
						label = zeron.s("missions.title"),
						status.Spinner { size = 16 },
					}
				elseif key == "failed" then
					local list = props.read()
					local why = if type(list) == "table" and type(list.error) == "string" and list.error ~= "" then list.error else zeron.s("missions.failed")
					return Text { why, style = "body", tone = "secondary" }
				elseif string.sub(key, 1, 6) == "empty:" then
					local f = string.sub(key, 7)
					return EmptyState {
						icon = "flag",
						title = zeron.t(`missions.empty.{f}`),
						body = if f == "all" then zeron.t("missions.empty_hint") else nil,
					}
				end
				return table_of(shown())
			end, { w_full = true }),
		}
	end)

	return ui.component(function(_props: any): Node
		local read = droid.missions()
		return ui.column {
			id = "droid-missions",
			w_full = true,
			h_full = true,
			selectable = true,
			ui.scroll {
				w_full = true,
				h_full = true,
				fade = { 16, 16 },
				fade_overflow = true,
				ui.column {
					w_full = true,
					min_h = "100%",
					items = "center",
					px = "$space.6",
					pt = "$space.6",
					pb = "$space.6",
					ui.column {
						w_full = true,
						max_w = ui.raw(960, "the plugin pages' column (the GitHub board's)"),
						gap = "$space.5",
						head(),
						Body { read = read },
					},
				},
			},
		}
	end)
end
