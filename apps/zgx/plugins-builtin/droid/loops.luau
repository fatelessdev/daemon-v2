--!strict
-- Daemon: a Droid chat's scheduled loops (its session's `session_prompt`
-- crons, from `/loop` or Droid's cron tool), over its message box, as the
-- Factory desktop app's loop indicator draws them (`Kyl` R:451886-452140,
-- a row `qyl` R:451632-451880; placed in the composer's banner at its end,
-- `justify: flex-end`, R:880080-880096). What it shows is decided by the
-- app's proxy (apps/zgx/src/plugins/droid/loops.rs, published with the
-- chat's session, `droid.session(chat)().loops`); the words Factory keeps
-- in `chat.loopIndicator` (I:12439-12456) are worded here from `locales/`
-- (`loops.*`).
--
-- - The pill: a secondary button with the dot (`Gyl`'s tone, pulsing while
--   a loop runs), "{count} loop(s) · running" while one runs, else the
--   proxy's summary (`Pyl`); its spoken name "Scheduled loops: {label}".
--   Shown only while the session has a loop.
-- - Pressed, the list opens above it from its end (`side: top`, `align:
--   end`): a header ("Scheduled loops", upper-cased, and the count, or
--   "Couldn’t refresh" in the error tone when the last read failed), a
--   divider (`as`), then the rows, at most six before it scrolls (`jyl`).
-- - A row: its dot; the prompt's first line, the whole prompt its tooltip;
--   under it the cadence and state (`Vyl`), "· ran {n}×" once it has fired;
--   then Resume ("Resume loop") when paused, else Pause ("Pause loop"), and
--   Stop ("Stop loop"), each disabled while an action on that loop is on its
--   way (`isPending`). No confirmation on Stop (`Btu`). A refusal is
--   Factory's toast, "Failed to update loop" (`za`, I:2963), with the reason.
--
-- At the composer's head hook (`chat.composer.head`), as lead_cards.luau:
-- decided in session 41 (no change to Zeron's files).
--
--   require("./loops")(zeron, droid)   placed once, at load

local Button = require("@ds/button")
local IconButton = require("@ds/icon_button").IconButton
local Badge = require("@ds/badge")
local Glass = require("@ds/glass")
local Menu = require("@ds/menu")
local Text = require("@ds/text")

-- A row's height (`Jdo`) and how many show before the list scrolls (`jyl`).
local ROW = 44
local VISIBLE = 6

-- A dot's colour for its tone (`Nyl`: accent, tertiary text, error).
local DOT: { [string]: string } = { live = "$accent", idle = "$text.tertiary", error = "$zeron.tone.danger.ink" }
-- A status line's tone (`Pe`).
local TONE: { [string]: string } = { accent = "accent", tertiary = "tertiary", error = "danger" }

return function(zeron: any, droid: any)
	local M = {}

	-- A row's second line (`Vyl`, with `descriptionWithFireCount`).
	function M.status(row: any): string
		local s = row.status or {}
		local cadence = tostring(s.cadence or "")
		local text = if s.key == "cadence" or s.key == nil
			then cadence
			else zeron.s(`loops.status.{s.key}`, { cadence = cadence, next = s.next, error = s.error })
		local fires = tonumber(row.fires) or 0
		if fires > 0 then
			return zeron.s("loops.with_fires", { description = text, n = fires })
		end
		return text
	end

	-- The pill's words: `loopsRunning` while one runs, else the summary.
	function M.label(loops: any): string
		if loops.pill.running then
			return zeron.s("loops.running", { n = loops.pill.running })
		end
		return tostring(loops.pill.summary or "")
	end

	-- Factory's Pause glyph (Zeron's set has none): two bars.
	local function pause_glyph(): Node
		local function bar(): Node
			return ui.div { w = 3, h = 10, rounded = "$radius.sm", bg = "$text.secondary" }
		end
		return ui.row { gap = "$space.1", items = "center", bar(), bar() }
	end

	-- What a row shows, as one string: the list is drawn again as it moves.
	local function digest(rows: { any }): string
		local out: { string } = {}
		for _, r in rows do
			local s = r.status or {}
			table.insert(out, table.concat({
				tostring(r.id), tostring(r.title), tostring(r.prompt), tostring(r.tone), tostring(r.text_tone),
				tostring(r.paused), tostring(r.running), tostring(r.busy), tostring(r.fires),
				tostring(s.key), tostring(s.cadence), tostring(s.next), tostring(s.error),
			}, ""))
		end
		return table.concat(out, "")
	end

	local function row(r: any, act: (string, string) -> ()): Node
		local busy = r.busy == true
		local toggle = if r.paused
			then IconButton {
				id = `droid-loop-resume-{r.id}`,
				icon = "action-play",
				label = zeron.s("loops.resume"),
				size = "sm",
				tone = "quiet",
				disabled = busy,
				on_click = function()
					act("resumeLoop", r.id)
				end,
			}
			else IconButton {
				id = `droid-loop-pause-{r.id}`,
				label = zeron.s("loops.pause"),
				size = "sm",
				tone = "quiet",
				disabled = busy,
				on_click = function()
					act("pauseLoop", r.id)
				end,
				pause_glyph(),
			}
		return ui.row {
			id = `droid-loop-{r.id}`,
			w_full = true,
			h = ROW,
			shrink = 0,
			items = "center",
			gap = "$space.2",
			px = "$space.2",
			rounded = "$radius.md",
			hover = { bg = "$hover" },
			Badge.Dot { color = DOT[r.tone] or DOT.idle, size = 6, pulse = r.running == true },
			ui.column {
				grow = 1,
				min_w = 0,
				gap = "$space.1",
				Text { tostring(r.title or ""), style = "body", truncate = true, tooltip = tostring(r.prompt or "") },
				Text { M.status(r), style = "caption", tone = TONE[r.text_tone] or "tertiary", truncate = true },
			},
			ui.row {
				shrink = 0,
				gap = "$space.1",
				toggle,
				IconButton {
					id = `droid-loop-stop-{r.id}`,
					icon = "trash-bin-minimalistic",
					label = zeron.s("loops.stop"),
					size = "sm",
					tone = "quiet",
					disabled = busy,
					on_click = function()
						act("stopLoop", r.id)
					end,
				},
			},
		}
	end

	-- The pill and its list for chat `chat`, reading `loops` (the
	-- published `loops`, or nil: nothing).
	local Indicator = ui.component(function(props: { chat: string, loops: () -> any }): Node
		local chat, loops = props.chat, props.loops
		local open = ui.use_state(false)
		local function act(kind: string, cron: string)
			droid.session_act(chat, { kind = kind, cronId = cron }):after(function() end, function(why: any)
				local said = if type(why) == "table" and why.message then tostring(why.message) else tostring(why or "")
				local title = zeron.s("loops.update_failed")
				zeron.toast(if said ~= "" then `{title}: {said}` else title, { tone = "danger" })
			end)
		end
		local pill = Button {
			id = "droid-loops",
			tone = "secondary",
			size = "sm",
			label = function(): string
				local l = loops()
				return if l then zeron.s("loops.label", { label = M.label(l) }) else ""
			end,
			on_click = function()
				open:set(not open:peek())
			end,
			ui.presence(function(): string
				local l = loops()
				return if l then `{l.pill.tone}:{tostring(l.pill.pulsing)}` else ""
			end, function(key: string): Node
				local tone, pulsing = string.match(key, "^(%a*):(%a*)$")
				return Badge.Dot { color = DOT[tone or "idle"] or DOT.idle, size = 6, pulse = pulsing == "true" }
			end),
			ui.text {
				function(): string
					local l = loops()
					return if l then M.label(l) else ""
				end,
			},
		}
		return ui.popover(Glass.style({
			open = open,
			anchor = pill,
			label = zeron.s("loops.scheduled"),
			placement = { side = "top", align = "end", offset = 4 },
			w = 340,
			p = "$space.1",
			gap = "$space.1",
			build = function(): Node
				return ui.column {
					id = "droid-loops-list",
					role = "group",
					label = zeron.s("loops.scheduled"),
					w_full = true,
					gap = "$space.1",
					ui.row {
						w_full = true,
						items = "center",
						justify = "between",
						gap = "$space.2",
						px = "$space.2",
						py = "$space.1",
						Text { string.upper(zeron.s("loops.scheduled")), style = "label", tone = "tertiary" },
						Text {
							function(): string
								local l = loops()
								if not l then
									return ""
								end
								return if l.stale then zeron.s("loops.could_not_refresh") else tostring(l.count or 0)
							end,
							style = "label",
							tone = "tertiary",
							color = function(): string
								local l = loops()
								return if l and l.stale then "$danger" else "$text.tertiary"
							end,
						},
					},
					Menu.Rule(),
					ui.presence(function(): string
						-- (Redrawn as any row moves: its state, its words, busy.)
						local l = loops()
						return if l then digest(l.rows) else ""
					end, function(_key: string): Node
						local l = loops()
						local rows = if l then l.rows else {}
						local list: { Node } = {}
						for _, r in rows do
							table.insert(list, row(r, act))
						end
						return ui.scroll {
							w_full = true,
							h = math.min(#rows, VISIBLE) * ROW,
							ui.column(list),
						}
					end, { w_full = true }),
				}
			end,
		}, "menu"))
	end)

	zeron.place {
		at = "hook:chat.composer.head",
		after = function(): Node
			local session = zeron.context("session")
			-- (The composer provides its session's id; a page, its record.)
			if type(session) == "table" and session.id == nil and type(session.get) == "function" then
				session = session:get()
			end
			local chat: string? = if type(session) == "table" then session.id elseif type(session) == "string" then session else nil
			if type(chat) ~= "string" then
				return ui.div {}
			end
			local id: string = chat
			local now = droid.session(id)
			local function loops(): any
				local s = now()
				return if type(s) == "table" and type(s.loops) == "table" then s.loops else nil
			end
			return ui.presence(function(): string
				return if loops() then "1" else ""
			end, function(key: string): Node
				if key == "" then
					return ui.div {}
				end
				return ui.row {
					w_full = true,
					justify = "end",
					pb = "$space.2",
					Indicator { chat = id, loops = loops },
				}
			end, { w_full = true })
		end,
	}

	return M
end
