--!strict
-- A Ledger workstream's Migration tab (Factory's progress pane, `Yau` /
-- `Ksc` / `qsc` / `Wsc`, R:557905-558799 and R:899429-899531; GPUI
-- crates/ui/src/harness/progress_view.rs), a plugin tab in the lead's chat
-- panel (`zeron.tab`, "panel.tabs"), offered only on a Ledger lead's chat.
--
-- The proxy (droid.luau `progress`, apps/zgx/src/plugins/droid/
-- progress.rs) reads the report while the tab shows and gives it ready to
-- draw: its state in `Yau`'s order, the workstream's documents, and the
-- report's sections with their prose already cut down to what Factory's
-- `K_e` draws. The tab words and draws it, nothing more:
--
-- - the header (`Ksc`): the workstream, its documents, the estimate's
--   meter (success while at 100% or at work, else muted) and its "About"
--   tip;
-- - ready (`qsc`): History, then Now (updated when), the status and
--   summary, Active (each effort opening to its description and agents, an
--   agent opening its session) and Up next;
-- - else (`Wsc`): "Loading progress…", or the state's title and words (an
--   unreadable report with its own chip).
--
-- Document chips and the report's own chip can't be pressed yet, and links
-- into the shared folder read as plain words (deviation 134; the chips'
-- glyphs, deviation 82).

local Text = require("@ds/text")
local Icon = require("@ds/icon")
local IconButton = require("@ds/icon_button").IconButton
local Markdown = require("@ds/markdown")
local progress = require("@ds/progress")
local status = require("@ds/status")

local SUCCESS = "$zeron.tone.success.ink"

return function(zeron: any, droid: any, P: any)
	local M = {}

	-- The workstream led from `chat` (nil: not a lead's).
	local function team_of(rows: any, chat: string?): any
		for _, w in rows or {} do
			if w.chat ~= nil and w.chat == chat then
				return w
			end
		end
		return nil
	end

	-- Whether the panel offers Migration on `chat`: a Ledger lead's
	-- (Factory's `mi`, R:906816).
	function M.offered(rows: any, chat: string?): boolean
		local w = team_of(rows, chat)
		return w ~= nil and w.ledger == true
	end

	-- A document's chip (`PKe`): its glyph, name and extension, its path on
	-- hover. Not pressable yet (deviation 134).
	local function chip(doc: any): Node
		return ui.row {
			class = `droid-ledger-chip droid-ledger-{doc.kind}`,
			shrink = 0,
			items = "center",
			gap = "$space.1",
			px = "$space.2",
			py = "$space.1",
			rounded = "$radius.sm",
			border = 1,
			border_color = "$border",
			tooltip = doc.path,
			Icon { name = if doc.extension == ".json" then "file-code" else "document", size = 12, color = "$text.secondary" },
			ui.row {
				Text { doc.name, style = "label" },
				Text { doc.extension, style = "label", tone = "tertiary" },
			},
		}
	end

	-- An agent or effort's mark (`avo`): the spinner while at work, else
	-- the bot.
	local function mark(working: boolean): Node
		return ui.row {
			shrink = 0,
			items = "center",
			justify = "center",
			w = 14,
			h = 14,
			if working then status.Spinner { size = 12, ink = SUCCESS } else Icon { name = "bot", size = 12, color = "$text.tertiary" },
		}
	end

	local function chevron(open: boolean): Node
		return Icon { name = if open then "alt-arrow-down" else "alt-arrow-right", size = 10, color = "$text.tertiary" }
	end

	local function prose(text: string, ink: string): Node
		return Markdown { text = text, small = true, ink = ink }
	end

	-- Words opened and shut, kept across the tab's redraws (by id).
	local function toggled(state: any, id: string): () -> ()
		return function()
			local now = table.clone(state:peek())
			now[id] = if now[id] then nil else true
			state:set(now)
		end
	end

	-- The header (`Ksc`).
	local function header(title: string, p: any): Node
		local documents: { Node } = {}
		for _, d in (p and p.documents) or {} do
			table.insert(documents, chip(d))
		end
		local report = p and p.report
		local percent = report and report.percent
		return ui.column {
			id = "droid-ledger-header",
			w_full = true,
			shrink = 0,
			gap = "$space.2",
			px = "$space.3",
			pt = "$space.3",
			pb = "$space.2",
			ui.row {
				w_full = true,
				items = "center",
				gap = "$space.2",
				Icon { name = "checklist", size = 16 },
				Text { title, style = "heading", truncate = true, min_w = 0, grow = 1 },
			},
			if #documents > 0
				then ui.row {
					id = "droid-ledger-documents",
					label = zeron.s("progress.documents"),
					wrap = true,
					items = "center",
					gap = "$space.2",
					table.unpack(documents),
				}
				else nil,
			if percent ~= nil
				then ui.row {
					id = "droid-ledger-estimate",
					w_full = true,
					items = "center",
					gap = "$space.2",
					progress.ProgressBar {
						value = function(): number?
							return percent / 100
						end,
						tone = if percent == 100 or p.working then "success" else "neutral",
						size = "thin",
						grow = 1,
						label = zeron.s("progress.estimate_label"),
					},
					IconButton {
						icon = "info-circle",
						size = "sm",
						label = zeron.s("progress.about_estimate"),
						tooltip = zeron.s("progress.estimate_description"),
					},
				}
				else nil,
		}
	end

	-- One entry of the history (`Gsc`): its time (the full time on hover),
	-- its title opening to its description when it has one.
	local function history_row(h: any, opened: any): Node
		local has = (h.description or "") ~= ""
		local open = opened:peek()[h.id] == true
		local title: Node = Text { h.title, style = "caption", min_w = 0, wrap = true }
		return ui.column {
			class = "droid-ledger-history",
			w_full = true,
			gap = "$zeron.space.hair",
			py = "$space.1",
			if h.time then Text { h.time, style = "label", tone = "tertiary", tooltip = h.full_time } else nil,
			if has
				then ui.row {
					items = "center",
					gap = "$space.1",
					role = "button",
					label = zeron.s("progress.details", { title = h.title }),
					cursor = "pointer",
					on_click = toggled(opened, h.id),
					title,
					chevron(open),
				}
				else title,
			if has and open then prose(h.description, "$text.secondary") else nil,
		}
	end

	-- An effort's agent (`Qsc`): opening its session; one no longer on the
	-- team can't, and reads "Agent unavailable"; its assignment on hover.
	local function agent_row(a: any): Node
		local named = a.name ~= nil
		local working = named and a.working == true
		local name = a.name or zeron.s("progress.agent_unavailable")
		local state = if working then zeron.s("progress.working") else zeron.s("progress.idle")
		return ui.row {
			class = "droid-ledger-agent",
			w_full = true,
			items = "center",
			gap = "$space.2",
			px = "$space.2",
			py = "$space.1",
			rounded = "$radius.md",
			role = "button",
			label = zeron.s("progress.open_agent", { name = name, state = state }),
			disabled = not named,
			cursor = if named then "pointer" else nil,
			hover = if named then { bg = "$hover" } else nil,
			tooltip = if (a.assignment or "") ~= "" then a.assignment else nil,
			on_click = if named
				then function()
					P.go_to_session(a.session, a.name)
				end
				else nil,
			mark(working),
			Text { name, style = "caption", tone = if named then "primary" else "tertiary", truncate = true, min_w = 0, grow = 1 },
			ui.text { state, shrink = 0, text_size = "$font.size.xs", color = if working then SUCCESS else "$text.tertiary" },
		}
	end

	-- An effort under Active (`$sc`): opening to its description and agents.
	local function effort_row(e: any, opened: any): Node
		local agents = e.agents or {}
		local expandable = (e.description or "") ~= "" or #agents > 0
		local open = expandable and opened:peek()[e.id] == true
		local count: Node? = nil
		if #agents > 0 then
			count = ui.text {
				if e.working > 0 then zeron.s("progress.working_count", { count = e.working }) else zeron.s("progress.idle"),
				shrink = 0,
				text_size = "$font.size.xs",
				color = if e.working > 0 then SUCCESS else "$text.tertiary",
				label = zeron.s("progress.working_count_description", { count = e.working, total = e.total }),
			}
		end
		local rows: { Node } = {}
		if open then
			for _, a in agents do
				table.insert(rows, agent_row(a))
			end
		end
		return ui.column {
			class = "droid-ledger-effort",
			w_full = true,
			gap = "$space.1",
			ui.row {
				w_full = true,
				items = "center",
				gap = "$space.2",
				px = "$space.1",
				py = "$space.1",
				rounded = "$radius.md",
				role = if expandable then "button" else nil,
				label = if expandable then zeron.s("progress.details", { title = e.title }) else nil,
				cursor = if expandable then "pointer" else nil,
				hover = if expandable then { bg = "$hover" } else nil,
				on_click = if expandable then toggled(opened, e.id) else nil,
				mark(e.working > 0),
				Text { e.title, style = "caption", truncate = true, min_w = 0, grow = 1 },
				count,
				if expandable then chevron(open) else nil,
			},
			if open and (e.description or "") ~= "" then ui.column { w_full = true, pl = "$space.6", prose(e.description, "$text.secondary") } else nil,
			if #rows > 0 then ui.column { w_full = true, pl = "$space.4", label = zeron.s("progress.agents", { title = e.title }), table.unpack(rows) } else nil,
		}
	end

	local function section(label: any): Node
		return Text { label, style = "label", tone = "tertiary" }
	end

	-- The report (`qsc`): History, Now, Active, Up next.
	local function ready(read: () -> any, opened_history: any, opened_efforts: any): Node
		local report = (read() or {}).report or {}
		local history: { Node } = {}
		for _, h in report.history or {} do
			table.insert(history, history_row(h, opened_history))
		end
		local efforts: { Node } = {}
		for _, e in report.efforts or {} do
			table.insert(efforts, effort_row(e, opened_efforts))
		end
		-- "Updated …", moving on with the panel's clock (the proxy's 30 s).
		local function updated(): string
			local u = ((read() or {}).report or {}).updated
			if type(u) ~= "table" then
				return ""
			end
			if u.just_now then
				return zeron.s("progress.updated_just_now")
			end
			return zeron.s("progress.updated", { time = u.ago })
		end
		local status_line = report.status or ""
		local summary = report.summary or ""
		local remaining = report.remaining or ""
		return ui.column {
			id = "droid-ledger-timeline",
			label = zeron.s("progress.timeline"),
			w_full = true,
			gap = "$space.4",
			if #history > 0
				then ui.column {
					id = "droid-ledger-history",
					label = zeron.s("progress.history"),
					w_full = true,
					table.unpack(history),
				}
				else nil,
			ui.column {
				id = "droid-ledger-now",
				w_full = true,
				gap = "$space.3",
				ui.row {
					w_full = true,
					items = "center",
					gap = "$space.2",
					section(zeron.t("progress.now")),
					ui.div { grow = 1, h = 1, bg = "$border.subtle" },
					ui.text { updated, shrink = 0, text_size = "$font.size.xs", color = "$text.tertiary" },
				},
				if status_line ~= "" or summary ~= ""
					then ui.column {
						w_full = true,
						gap = "$space.1",
						if status_line ~= "" then Text { status_line, style = "body", weight = "$font.weight.medium", wrap = true } else nil,
						if summary ~= "" then prose(summary, "$text.primary") else nil,
					}
					else nil,
				if #efforts > 0
					then ui.column {
						id = "droid-ledger-active",
						w_full = true,
						gap = "$space.1",
						section(zeron.t("progress.active")),
						table.unpack(efforts),
					}
					else nil,
				if remaining ~= ""
					then ui.column {
						id = "droid-ledger-remaining",
						w_full = true,
						gap = "$space.1",
						section(zeron.t("progress.remaining")),
						prose(remaining, "$text.secondary"),
					}
					else nil,
			},
		}
	end

	-- No report to draw (`Wsc`).
	local function empty(p: any): Node
		local state = p and p.state or "loading"
		if state == "loading" then
			return ui.column {
				id = "droid-ledger-empty",
				w_full = true,
				items = "center",
				py = "$space.6",
				Text { zeron.t("progress.loading"), style = "caption", tone = "tertiary" },
			}
		end
		return ui.column {
			id = "droid-ledger-empty",
			w_full = true,
			items = "center",
			gap = "$space.2",
			py = "$space.6",
			Text { zeron.t(`progress.{state}.title`), style = "body", weight = "$font.weight.medium" },
			Text { zeron.t(`progress.{state}.description`), style = "caption", tone = "secondary", align = "center", wrap = true, w_full = true },
			if state == "unreadable" and p.file then chip(p.file) else nil,
		}
	end

	-- The tab: `chat`, the lead's chat it's on.
	M.View = ui.component(function(props: { chat: string? }): Node
		local teams = droid.workstreams()
		local function team(): any
			return team_of(teams(), props.chat)
		end
		-- The workstream's report, read while the tab shows.
		local read = droid.progress(function(): string?
			local w = team()
			return if w and w.ledger then w.id else nil
		end)
		local opened_history = ui.use_state({} :: { [string]: boolean })
		local opened_efforts = ui.use_state({} :: { [string]: boolean })
		return ui.column {
			id = "droid-migration-pane",
			w_full = true,
			h_full = true,
			-- (Drawn again as the report moves: everything but the clock's.)
			ui.presence(function(): string
				local w = team()
				local p = read()
				return `{w and w.title or ""}|{p and p.state or "loading"}|{p and p.key or ""}`
			end, function(): Node
				local w = team()
				local p = read()
				local title = (w and w.title) or zeron.s("workstreams.untitled")
				return ui.column {
					w_full = true,
					h_full = true,
					header(title, p),
					ui.scroll {
						w_full = true,
						grow = 1,
						fade = { 16, 16 },
						fade_overflow = true,
						ui.column {
							w_full = true,
							px = "$space.3",
							pb = "$space.3",
							-- (Opened and shut in place: the entries' and efforts' own
							-- redraws.)
							ui.presence(function(): string
								local h, e = {}, {}
								for id in opened_history:get() do
									table.insert(h, id)
								end
								for id in opened_efforts:get() do
									table.insert(e, id)
								end
								table.sort(h)
								table.sort(e)
								return `{table.concat(h, ",")}|{table.concat(e, ",")}`
							end, function(): Node
								if p and p.state == "ready" then
									return ready(read, opened_history, opened_efforts)
								end
								return empty(p)
							end, { w_full = true }),
						},
					},
				}
			end, { w_full = true, h_full = true }),
		}
	end)

	return M
end
