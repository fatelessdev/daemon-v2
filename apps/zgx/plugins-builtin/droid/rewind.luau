--!strict
-- Rewind (B15b, findings 5.24 "Rewind"): the Factory desktop app's button on
-- each of the person's messages and its modal.
--
-- Two ways in, as Factory's (`nA` R:875786-875796, `M.open`): while Droid
-- isn't idle, Factory's toast and nothing opens; else the modal.
--   The button (`pAl` R:442773-442810): the `rewind` glyph, "Rewind
--   conversation to this message" as its tooltip and name, among a
--   message's hover actions beside Zeron's Copy (Zeron's
--   `chat.message.actions`, the person's messages only: `IC = role ===
--   User`, R:449622), where the proxy offers Rewind
--   (`droid.session(chat).rewind`, Factory's `nb` R:875789:
--   apps/zgx/src/plugins/droid/rewind.rs). It opens the modal at its
--   confirm step for that message.
--   `/rewind-conversation` (`sb`, R:876348), run by Droid's driver
--   (crates/harness/src/droid/app_commands.rs) and told as an event
--   (session_commands.luau). It opens the modal at its list.
--
-- The modal (`fWd` R:858872-859020, size Md, "Rewind Conversation"), on the
-- person's messages that have words, newest first (`uWd`), as Droid's
-- daemon holds them (`droid.session_act(chat, { kind = "rewindPoints" })`),
-- asked as the button is pressed and the modal opened once they're here:
--   pick     "Pick a message to rewind to. …", or "No messages to rewind to
--            yet."; a list 360 tall that scrolls, each row its number (the
--            newest the highest), its preview and a chevron; Cancel
--   confirm  "Are you sure you want to rewind to this message? …", the
--            message's preview as the person's bubble (`h3l`); Cancel when
--            opened from a message, else Back to the list; then "Rewind",
--            "Rewinding…" while it works, off with nothing picked
-- While it works nothing closes it. A failure says "Failed to rewind
-- conversation" and the error, and the modal stays.
--
-- Rewind asks the proxy (`droid.rewind`: `LZd` R:867180-867215, the session
-- rewound into a fork, a chat made on it, the pin moved, the old chat
-- archived), then `done(chat, words)`: the new chat to open with the
-- message's words in its composer (session_commands.luau).
--
--   local Rewind = require("./rewind")(zeron, droid)
--   zeron.place { at = Rewind.AT, after = function()
--     return Rewind.Button { chat = <session's id>, message = <message's id>, ask = … }
--   end }
--   Rewind.open(chat, Rewind.offered(now), nil, ask)   -- the command
--   Rewind.Dialog { chat, points, message?, open, done }

local Text = require("@ds/text")
local Dialog = require("@ds/dialog").Dialog
local Button = require("@ds/button")
local Icon = require("@ds/icon")
local control = require("@ds/control")

-- Factory's `rewind` glyph (lucide's), in Zeron's line (1.5, round ends).
local GLYPH = 'code:<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M12 6a2 2 0 0 0-3.414-1.414l-6 6a2 2 0 0 0 0 2.828l6 6A2 2 0 0 0 12 18z"/><path d="M22 6a2 2 0 0 0-3.414-1.414l-6 6a2 2 0 0 0 0 2.828l6 6A2 2 0 0 0 22 18z"/></svg>'

-- A preview's length (`Rri`).
local PREVIEW = 160

local M = {}

-- Where the button goes: a person's message's hover actions.
M.AT = ".message-user >> hook:chat.message.actions"

-- Droid's id for a message the transcript shows: its own on this device;
-- a chat read from its synced copy names it `droid-msg:<id>`
-- (crates/engine/src/droid_mirror.rs `PREFIX`).
function M.droid_id(id: string): string
	return (string.gsub(id, "^droid%-msg:", ""))
end

-- A message's line in the modal (`Bri`): its whitespace folded, cut at 160
-- characters with "…".
function M.preview(text: string): string
	local folded = string.match((string.gsub(text, "%s+", " ")), "^%s*(.-)%s*$") or ""
	local n = utf8.len(folded) or #folded
	if n <= PREVIEW then
		return folded
	end
	local cut = utf8.offset(folded, PREVIEW + 1) or (#folded + 1)
	return string.sub(folded, 1, cut - 1) .. "…"
end

-- A failed call's message ("" for none).
local function message(err: any): string
	if type(err) == "table" and err.message then
		return tostring(err.message)
	end
	return if err == nil then "" else tostring(err)
end

return function(zeron: any, droid: any)
	local function failed(why: any)
		local said = message(why)
		local title = zeron.s("rewind.failed")
		zeron.toast(if said ~= "" then `{title}: {said}` else title, { tone = "danger" })
	end

	-- What the proxy offers a chat of Rewind, from its session's state
	-- (`droid.session(chat)`'s): `{ idle }`, or nil where it isn't offered.
	function M.offered(now: any): any
		return if type(now) == "table" and type(now.rewind) == "table" then now.rewind else nil
	end

	-- Rewind asked of chat `chat` (`nA`), `rewind` what the proxy offers it:
	-- nothing where it isn't offered; Factory's toast while Droid isn't
	-- idle; else the person's messages read, then `ask(chat, points,
	-- message)`: the modal asked open at `message` (Droid's id) or, with
	-- none, at its list. `settled()` once nothing waits.
	function M.open(chat: string, rewind: any, message: string?, ask: (chat: string, points: { any }, message: string?) -> (), settled: (() -> ())?)
		local function over()
			if settled then
				settled()
			end
		end
		if rewind == nil then
			return over()
		end
		if rewind.idle ~= true then
			zeron.toast(zeron.s("rewind.only_when_idle"))
			return over()
		end
		droid.session_act(chat, { kind = "rewindPoints" }):after(function(points: any)
			over()
			ask(chat, if type(points) == "table" then points else {}, message)
		end, function(why: any)
			over()
			failed(why)
		end)
	end

	-- The button for message `message` (its id as the transcript has it) of
	-- chat `chat`, read where it's placed (`zeron.context`, in the place's
	-- build function); `ask(chat, points, message)`: the modal asked open.
	M.Button = ui.component(function(props: { chat: string, message: string, ask: (chat: string, points: { any }, message: string?) -> () }): Node
		local chat: string, id: string = props.chat, M.droid_id(props.message)
		-- (`session(chat)` shows the chat to the proxy, which then offers
		-- it; Daemon: an Antigravity chat's offer is read beside a Droid
		-- chat's, `droid.rewind_offer`.)
		droid.session(chat)
		local function offered(): any
			return droid.rewind_offer(chat)
		end
		local asking = false
		local function press()
			local rewind = offered()
			if rewind == nil or asking then
				return
			end
			asking = true
			M.open(chat, rewind, id, props.ask, function()
				asking = false
			end)
		end
		return ui.show(function(): boolean
			return offered() ~= nil
		end, ui.button {
			class = "droid-rewind-button",
			label = zeron.t("rewind.button"),
			tooltip = zeron.s("rewind.button"),
			-- (Zeron's Copy beside it: its size, corner and inks.)
			w = 24,
			h = 24,
			p = 0,
			items = "center",
			justify = "center",
			rounded = "$radius.md",
			bg = "#00000000",
			color = "$text.secondary",
			hover = { bg = "$zeron.secondary.bg" },
			active = { bg = "$zeron.secondary.hover" },
			focus = control.ring,
			cursor = "pointer",
			on_click = press,
			ui.svg { src = GLYPH, w = 14, h = 14, shrink = 0, tint = "currentColor", aria_hidden = true },
		})
	end)

	local function quote(text: string): Node
		-- (`h3l`: the person's bubble, the width of the modal.)
		return ui.column {
			w_full = true,
			px = "$space.4",
			py = "$zeron.space.snug",
			rounded = "$zeron.prose.bubble.radius",
			bg = "$zeron.prose.bubble.bg",
			Text { text, literal = true, wrap = true },
		}
	end

	local function row(p: any, number: number, pick: (id: string) -> ()): Node
		return ui.row {
			class = "droid-rewind-option",
			role = "button",
			label = M.preview(tostring(p.text or "")),
			w_full = true,
			items = "center",
			gap = "$space.3",
			px = "$space.3",
			py = "$space.2",
			rounded = "$radius.sm",
			bg = "$zeron.secondary.bg",
			hover = { bg = "$zeron.secondary.hover" },
			cursor = "pointer",
			on_click = function()
				pick(tostring(p.messageId))
			end,
			Text { tostring(number), literal = true, style = "caption", tone = "tertiary", shrink = 0 },
			Text { M.preview(tostring(p.text or "")), literal = true, truncate = true, grow = 1, min_w = 0 },
			ui.div { color = "$text.tertiary", shrink = 0, Icon { name = "alt-arrow-right", size = 14 } },
		}
	end

	M.Dialog = ui.component(function(props: { chat: string, points: { any }, message: string?, open: State<boolean>, done: (chat: string, words: string) -> () }): Node
		local open, points = props.open, props.points
		local step = ui.use_state(if props.message then "confirm" else "pick")
		local picked = ui.use_state(props.message)
		local working = ui.use_state(false)
		local function point(id: string?): any
			for _, p in points do
				if id ~= nil and p.messageId == id then
					return p
				end
			end
			return nil
		end
		local function pick(id: string)
			picked:set(id)
			step:set("confirm")
		end
		local function rewind()
			local id = picked:peek()
			if id == nil or working:peek() then
				return
			end
			working:set(true)
			local p = point(id)
			droid.rewind(props.chat, id):after(function(answer: any)
				working:set(false)
				open:set(false)
				if type(answer) == "table" and type(answer.chat) == "string" then
					props.done(answer.chat, if p then tostring(p.text or "") else "")
				end
			end, function(why: any)
				working:set(false)
				failed(why)
			end)
		end
		local function held(): boolean
			return working:get()
		end
		local function rewind_label(): string
			return zeron.s(if working:get() then "rewind.rewinding" else "rewind.rewind")
		end
		local function off(): boolean
			return working:get() or picked:get() == nil
		end

		local function pick_step(): Node
			local rows: { Node } = {}
			for i, p in points do
				table.insert(rows, row(p, #points - i + 1, pick))
			end
			return Dialog {
				id = "droid-rewind",
				open = open,
				size = "md",
				title = zeron.t("rewind.title"),
				body = zeron.t("rewind.pick"),
				cancel = zeron.t("rewind.cancel"),
				if #points == 0
					then Text { zeron.t("rewind.none"), tone = "secondary", wrap = true }
					else ui.scroll {
						w_full = true,
						h = ui.raw(360, "Factory's list height (`fWd`)"),
						ui.column { w_full = true, gap = "$space.1", table.unpack(rows) },
					},
			}
		end

		local function confirm_step(): Node
			local p = point(picked:peek())
			local shown = if p then quote(M.preview(tostring(p.text or ""))) else nil
			if props.message then
				return Dialog {
					id = "droid-rewind",
					open = open,
					size = "md",
					title = zeron.t("rewind.title"),
					body = zeron.t("rewind.sure"),
					cancel = zeron.t("rewind.cancel"),
					hold = held,
					confirm = { label = rewind_label, keep_open = true, disabled = off, on_click = rewind },
					shown,
				}
			end
			-- (From the list: Back in Cancel's place, as `fWd`.)
			return Dialog {
				id = "droid-rewind",
				open = open,
				size = "md",
				title = zeron.t("rewind.title"),
				body = zeron.t("rewind.sure"),
				cancel = false,
				hold = held,
				shown,
				ui.row {
					w_full = true,
					gap = "$space.2",
					justify = "end",
					items = "center",
					Button {
						zeron.t("rewind.back"),
						tone = "secondary",
						disabled = held,
						on_click = function()
							step:set("pick")
						end,
					},
					Button { rewind_label, tone = "primary", disabled = off, on_click = rewind },
				},
			}
		end

		return ui.presence(function(): string
			return step:get()
		end, function(key: string): Node
			return if key == "pick" then pick_step() else confirm_step()
		end)
	end)

	return M
end
