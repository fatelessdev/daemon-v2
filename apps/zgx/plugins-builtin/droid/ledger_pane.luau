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
-- The view stays on the newest History entry, the older ones above it,
-- until the person scrolls or opens something in it (`qsc`, R:558430-
-- 558458). A web link to a pull request is a pill of the PR glyph and its
-- repository and number (`K_e`'s links, R:557775-557797).
--
-- A document chip, the report's own chip and a link in the prose to a file
-- in the shared folder (`Woc`, drawn as Zeron's file chip) open it in the
-- workstream's Shared files tab (`onOpenFile`: `Mg.openPath` and the Files
-- tab, R:906817; files_link.luau). A pull request's link opens in the
-- browser (deviation 134); other web links stay Zeron's underlined words
-- (deviation 82: Zeron has no link glyph).

local Text = require("@ds/text")
local Icon = require("@ds/icon")
local IconButton = require("@ds/icon_button").IconButton
local Markdown = require("@ds/markdown")
local progress = require("@ds/progress")
local status = require("@ds/status")

local SUCCESS = "$zeron.tone.success.ink"

return function(zeron: any, droid: any, P: any)
	local M = {}
	local Link = require("./files_link")(zeron, droid)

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

	-- A chip's glyph: the promise's shield and the plan's map (the header's
	-- `PKe` icons, R:558860-558868), else code for JSON and a page for the
	-- rest (`PKe`'s own, R:557657).
	local CHIP_ICONS: { [string]: string } = { promise = "shield-check", plan = "map-arrow-right" }

	-- A document's chip (`PKe`): its glyph, name and extension, its path on
	-- hover; pressed, the file opened (`go`).
	local function chip(doc: any, go: (path: string) -> ()): Node
		local function press()
			go(doc.path)
		end
		return ui.row {
			class = `droid-ledger-chip droid-ledger-{doc.kind}`,
			role = "button",
			focusable = true,
			label = `{doc.name}{doc.extension or ""}`,
			cursor = "pointer",
			hover = { bg = "$hover" },
			on_click = press,
			on_key = function(e: any): boolean?
				if (e.key == "Enter" or e.key == " " or e.key == "Space") and not (e.cmd or e.ctrl or e.alt) then
					press()
					return true
				end
				return nil
			end,
			shrink = 0,
			items = "center",
			gap = "$space.1",
			px = "$space.2",
			py = "$space.1",
			rounded = "$radius.sm",
			border = 1,
			border_color = "$border",
			tooltip = doc.path,
			Icon { name = CHIP_ICONS[doc.kind] or (if doc.extension == ".json" then "file-code" else "document"), size = 12, color = "$text.secondary" },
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

	-- The pull requests the shown reports link to, by link, with their names
	-- (the proxy's `pull_requests`, Factory's `G0` and `jot`): each drawn as
	-- a pill of the PR glyph and its name.
	local named: { [string]: string } = {}
	local function pill(url: string): { icon: string, label: string }?
		local label = named[url]
		return if label then { icon = "pull-request", label = label } else nil
	end

	-- `qoc`: a link's percent escapes decoded.
	local function decoded(text: string): string
		return (string.gsub(text, "%%(%x%x)", function(hex: string): string
			return string.char(tonumber(hex, 16) :: number)
		end))
	end
	-- `Woc` (R:557203): a link that is a path in the shared folder (no
	-- scheme, not `#…` or `//…`, its query and fragment dropped, a leading
	-- `./` or `/` too, no empty, `.` or `..` part), as that path; else nil.
	local function folder_path(href: string): string?
		if string.sub(href, 1, 1) == "#" or string.sub(href, 1, 2) == "//" or string.match(href, "^%a[%w+.%-]*:") then
			return nil
		end
		local path = string.gsub(decoded(string.match(href, "^[^?#]*") or ""), "^%.?/", "")
		for part in string.gmatch(path .. "/", "([^/]*)/") do
			if part == "" or part == "." or part == ".." then
				return nil
			end
		end
		return path
	end

	-- The report's prose (`K_e`): a pull request's link a pill, a link into
	-- the shared folder a file chip opening it (`go`).
	local function prose(text: string, ink: string, go: (path: string) -> ()): Node
		return Markdown {
			text = text,
			small = true,
			ink = ink,
			link_pill = pill,
			link_chip = function(target: string): { file: boolean? }?
				return if folder_path(target) then { file = true } else nil
			end,
			open = function(target: string)
				local path = folder_path(target)
				if path then
					go(path)
				end
			end,
		}
	end

	-- Words opened and shut, kept across the tab's redraws (by id).
	-- (`unpin`: something opened in the view, which keeps it where it is.)
	local function toggled(state: any, id: string, unpin: () -> ()): () -> ()
		return function()
			unpin()
			local now = table.clone(state:peek())
			now[id] = if now[id] then nil else true
			state:set(now)
		end
	end

	-- The header (`Ksc`).
	local function header(title: string, p: any, go: (path: string) -> ()): Node
		local documents: { Node } = {}
		for _, d in (p and p.documents) or {} do
			table.insert(documents, chip(d, go))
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
	local function history_row(h: any, opened: any, pin: any, last: boolean, go: (path: string) -> ()): Node
		local has = (h.description or "") ~= ""
		local open = opened:peek()[h.id] == true
		local title: Node = Text { h.title, style = "caption", min_w = 0, wrap = true }
		return ui.column {
			id = `droid-ledger-history-{h.id}`,
			class = "droid-ledger-history",
			w_full = true,
			on_resize = if last then pin.last else nil,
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
					on_click = toggled(opened, h.id, pin.unpin),
					title,
					chevron(open),
				}
				else title,
			if has and open then prose(h.description, "$text.secondary", go) else nil,
		}
	end

	-- An effort's agent (`Qsc`): opening its session; one no longer on the
	-- team can't, and reads "Agent unavailable"; its assignment on hover.
	local function agent_row(a: any, go: (path: string) -> ()): Node
		local named = a.name ~= nil
		local working = named and a.working == true
		local name = a.name or zeron.s("progress.agent_unavailable")
		local state = if working then zeron.s("progress.working") else zeron.s("progress.idle")
		local assigned = (a.assignment or "") ~= ""
		-- (Its assignment as compact Markdown in the secondary ink, to its
		-- left: `Qsc`'s `K_e` tooltip. The tooltip sits on a wrapper around
		-- the row, as `Gn` wraps its trigger in a full-width span (`hor`,
		-- R:123800; `Gn` R:123804, `fullWidth` from `Qsc`), so it shows on
		-- an unavailable agent's disabled row too. zgx's pointer finds no
		-- node over a disabled one, so that row lets the pointer through to
		-- the wrapper, as a browser's disabled button does to its span.)
		return ui.row {
			w_full = true,
			tooltip = if assigned then prose(a.assignment, "$text.secondary", go) else nil,
			tooltip_placement = if assigned then { side = "left" } else nil,
			ui.row {
				pointer_events = if named then nil else "none",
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
				on_click = if named
					then function()
						P.go_to_session(a.session, a.name)
					end
					else nil,
				mark(working),
				Text { name, style = "caption", tone = if named then "primary" else "tertiary", truncate = true, min_w = 0, grow = 1 },
				ui.text { state, literal = true, shrink = 0, text_size = "$font.size.xs", color = if working then SUCCESS else "$text.tertiary" },
			},
		}
	end

	-- An effort under Active (`$sc`): opening to its description and agents.
	local function effort_row(e: any, opened: any, pin: any, go: (path: string) -> ()): Node
		local agents = e.agents or {}
		local expandable = (e.description or "") ~= "" or #agents > 0
		local open = expandable and opened:peek()[e.id] == true
		local count: Node? = nil
		if #agents > 0 then
			count = ui.text {
				if e.working > 0 then zeron.s("progress.working_count", { count = e.working }) else zeron.s("progress.idle"),
				literal = true,
				shrink = 0,
				text_size = "$font.size.xs",
				color = if e.working > 0 then SUCCESS else "$text.tertiary",
				label = zeron.s("progress.working_count_description", { count = e.working, total = e.total }),
			}
		end
		local rows: { Node } = {}
		if open then
			for _, a in agents do
				table.insert(rows, agent_row(a, go))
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
				on_click = if expandable then toggled(opened, e.id, pin.unpin) else nil,
				mark(e.working > 0),
				Text { e.title, style = "caption", truncate = true, min_w = 0, grow = 1 },
				count,
				if expandable then chevron(open) else nil,
			},
			if open and (e.description or "") ~= "" then ui.column { w_full = true, pl = "$space.6", prose(e.description, "$text.secondary", go) } else nil,
			if #rows > 0 then ui.column { w_full = true, pl = "$space.4", label = zeron.s("progress.agents", { title = e.title }), table.unpack(rows) } else nil,
		}
	end

	local function section(label: any): Node
		return Text { label, style = "label", tone = "tertiary" }
	end

	-- The report (`qsc`): History, Now, Active, Up next.
	local function ready(read: () -> any, opened_history: any, opened_efforts: any, pin: any, go: (path: string) -> ()): Node
		local report = (read() or {}).report or {}
		for url, label in report.pull_requests or {} do
			named[url] = label
		end
		local history: { Node } = {}
		local entries = report.history or {}
		if #entries == 0 then
			pin.none()
		end
		for i, h in entries do
			table.insert(history, history_row(h, opened_history, pin, i == #entries, go))
		end
		local efforts: { Node } = {}
		for _, e in report.efforts or {} do
			table.insert(efforts, effort_row(e, opened_efforts, pin, go))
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
					on_resize = pin.history,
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
					ui.text { updated, literal = true, shrink = 0, text_size = "$font.size.xs", color = "$text.tertiary" },
				},
				if status_line ~= "" or summary ~= ""
					then ui.column {
						w_full = true,
						gap = "$space.1",
						if status_line ~= "" then Text { status_line, style = "body", weight = "$font.weight.medium", wrap = true } else nil,
						if summary ~= "" then prose(summary, "$text.primary", go) else nil,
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
						prose(remaining, "$text.secondary", go),
					}
					else nil,
			},
		}
	end

	-- No report to draw (`Wsc`).
	local function empty(p: any, go: (path: string) -> ()): Node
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
			if state == "unreadable" and p.file then chip(p.file, go) else nil,
		}
	end

	-- The tab: `chat`, the lead's chat it's on.
	M.View = ui.component(function(props: { chat: string?, panel: any }): Node
		local teams = droid.workstreams()
		local function team(): any
			return team_of(teams(), props.chat)
		end
		-- The workstream's report, read while the tab shows.
		local read = droid.progress(function(): string?
			local w = team()
			return if w and w.ledger then w.id else nil
		end)
		-- A path in the workstream's shared folder, opened in its Shared
		-- files tab.
		local open = Link.opener(props.panel)
		local function go(path: string)
			local w = team()
			if w then
				open.path(w.id, path)
			end
		end
		local opened_history = ui.use_state({} :: { [string]: boolean })
		local opened_efforts = ui.use_state({} :: { [string]: boolean })
		-- The view on the newest History entry (`qsc`'s effect): while
		-- pinned, each resize (the view's, the report's, the entries') puts
		-- that entry's top at the view's top, the entries above it scrolled
		-- out, or as near as the report's end lets it; a scroll of more than
		-- 2 points the pin didn't make (the person's, or the view trimming
		-- what no longer reaches), or an entry or effort opened (Factory: any
		-- click in it), lets go for as long as the tab shows. (zgx has no
		-- click-capture: the pane's own presses are the clicks that move it;
		-- deviation 136.)
		-- `at`: the offset the pin last set, already within what the view
		-- can reach, so the view keeps it as set (Factory reads it back, `j`).
		local offset = ui.use_state(0)
		local pinned = { on = true, at = 0, history = 0, last = 0, view = 0, content = 0 }
		local function settle()
			if not pinned.on or pinned.history == 0 or pinned.last == 0 then
				return
			end
			local reach = math.max(0, pinned.content - pinned.view)
			local to = math.clamp(pinned.history - pinned.last, 0, reach)
			pinned.at = to
			offset:set(to)
		end
		ui.effect(function()
			if math.abs(offset:get() - pinned.at) > 2 then
				pinned.on = false
			end
		end)
		local function sized(field: string): (size: { w: number, h: number }) -> ()
			return function(size: { w: number, h: number })
				(pinned :: any)[field] = size.h
				settle()
			end
		end
		local pin = {
			unpin = function()
				pinned.on = false
			end,
			history = sized("history"),
			last = sized("last"),
			-- No entry to hold (Factory's effect finds none and does nothing).
			none = function()
				pinned.history, pinned.last = 0, 0
			end,
		}
		-- (The view stays put as the report moves, its offset with it: only
		-- the header and what the report says are drawn again, everything
		-- but the clock's, and what's opened and shut in place.)
		return ui.column {
			id = "droid-migration-pane",
			w_full = true,
			h_full = true,
			ui.presence(function(): string
				local w = team()
				local p = read()
				return `{w and w.title or ""}|{p and p.state or "loading"}|{p and p.key or ""}`
			end, function(): Node
				local w = team()
				return header((w and w.title) or zeron.s("workstreams.untitled"), read(), go)
			end, { w_full = true }),
			ui.scroll {
				id = "droid-ledger-scroll",
				w_full = true,
				grow = 1,
				offset = offset,
				on_resize = sized("view"),
				fade = { 16, 16 },
				fade_overflow = true,
				ui.column {
					w_full = true,
					px = "$space.3",
					pb = "$space.3",
					on_resize = sized("content"),
					ui.presence(function(): string
						local p = read()
						local h, e = {}, {}
						for id in opened_history:get() do
							table.insert(h, id)
						end
						for id in opened_efforts:get() do
							table.insert(e, id)
						end
						table.sort(h)
						table.sort(e)
						return `{p and p.state or "loading"}|{p and p.key or ""}|{table.concat(h, ",")}|{table.concat(e, ",")}`
					end, function(): Node
						local p = read()
						if p and p.state == "ready" then
							return ready(read, opened_history, opened_efforts, pin, go)
						end
						pin.none()
						return empty(p, go)
					end, { w_full = true }),
				},
			},
		}
	end)

	return M
end
