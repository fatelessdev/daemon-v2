--!strict
-- Daemon: "Set defaults for {mode} Mode" (findings 5.29 section 4, B26h).
-- The model picker's gear on the Droid tab (hook M1) asks for it through
-- `chat.mode_defaults_asked` (ui/screens/chat/chat_modes), carrying the
-- composer's session and mode. The composer that asked opens it as a dialog
-- (the user's Q5; Factory swaps the picker's own content, `O5r` R:188064).
--
-- The rows are the proxy's (apps/zgx/src/plugins/droid/mode_defaults.rs),
-- each a label over a full-width select as Factory's `P9o`, disabled with
-- its "Managed by …" words when locked. Confirm saves the changed rows and
-- applies them to the chat as Factory's `onApplyCurrentValue` does (Q6): an
-- open chat through the proxy's `setChatConfig`, a new chat through
-- `chat.mode_asked` (model, reasoning, access level, spec options). A failure says so
-- in the dialog, which stays open; Cancel (Factory's Back) drops the draft.

local Dialog = require("@ds/dialog").Dialog
local Select = require("@ds/select")

return function(zeron: any, droid: any, parts: any)
	local asked = ui.shared("chat.mode_defaults_asked", nil :: any)
	local mode_asked = ui.shared("chat.mode_asked", nil :: any)
	local asks = 0

	-- A provided value: a state or a computed (read), a function (called),
	-- or the value itself.
	local function read(v: any): any
		if type(v) == "function" then
			return v()
		elseif type(v) == "table" or type(v) == "userdata" then
			local ok, got = pcall(function(): any
				return v:get()
			end)
			if ok then
				return got
			end
		end
		return v
	end

	zeron.place {
		at = "hook:chat.composer.head",
		after = function(): Node
			local session = zeron.context("session")
			local new_chat = zeron.context("mode_new_chat")
			local function chat(): string
				local s = read(session)
				if type(s) == "table" then
					s = s.id
				end
				return if type(s) == "string" then s else ""
			end
			local open = ui.use_state(false)
			local panel = ui.use_state(nil :: any)
			local busy = ui.use_state(false)
			local function shown(answer: any)
				if answer and answer.panel then
					panel:set(answer.panel)
				end
			end

			-- The gear's ask, from this composer: the rows read, then shown.
			local seen = (asked:peek() or {}).seq
			ui.effect(function()
				local a = asked:get()
				if type(a) ~= "table" or a.seq == seen then
					return
				end
				seen = a.seq
				if (a.session or "") ~= chat() then
					return
				end
				panel:set(nil)
				droid.mode_defaults.open(a.mode):after(function(answer: any)
					shown(answer)
					open:set(true)
				end, function(err: any)
					parts.fail(err)
				end)
			end)

			-- A row, following the panel as picks come back (a model's pick
			-- moves its reasoning, and the reasoning's choices with it).
			local function now(key: string): any
				for _, r in ((panel:get() or {}).rows or {}) :: { any } do
					if r.key == key then
						return r
					end
				end
				return nil
			end
			local function row(key: string, label: string): Node
				local value = ui.use_state((now(key) or {}).value)
				ui.effect(function()
					local r = now(key)
					if r and r.value ~= value:peek() then
						value:set(r.value)
					end
				end)
				return Select {
					id = `droid-md-{key}`,
					value = value,
					label = label,
					name = label,
					w_full = true,
					hint = function(): string
						return (now(key) or {}).locked or ""
					end,
					disabled = function(): boolean
						return (now(key) or {}).locked ~= nil or busy:get()
					end,
					options = function(): { any }
						local out = {}
						for _, c in ((now(key) or {}).choices or {}) :: { any } do
							table.insert(out, { value = c.value, label = c.label, disabled = c.disabled })
						end
						return out
					end,
					on_change = function(v: any)
						if v == (now(key) or {}).value then
							return
						end
						droid.mode_defaults.pick(key, v):after(shown, function(err: any)
							parts.fail(err)
						end)
					end,
				}
			end

			-- The rows, built again only when another mode's open.
			local function body(): Node
				return ui.presence(function(): string
					return (panel:get() or {}).title or ""
				end, function(_: string): Node
					local rows: { Node } = {}
					for _, r in ((panel:peek() or {}).rows or {}) :: { any } do
						table.insert(rows, row(r.key, r.label))
					end
					table.insert(rows, ui.text {
						function(): string
							return (panel:get() or {}).error or ""
						end,
						color = "$danger",
						text_size = "$font.size.sm",
						line_height = "$font.line.sm",
					})
					return ui.column { w_full = true, gap = "$space.3", table.unpack(rows) }
				end, { w_full = true })
			end

			-- Closed (Cancel, Escape, Confirm): the proxy drops the draft.
			local was_open = false
			ui.effect(function()
				local on = open:get()
				if was_open and not on then
					droid.mode_defaults.close()
				end
				was_open = on
			end)

			return Dialog {
				open = open,
				size = "md",
				title = function(): string
					return (panel:get() or {}).title or ""
				end,
				cancel = zeron.t("mode_defaults.cancel"),
				confirm = {
					label = zeron.t("mode_defaults.confirm"),
					keep_open = true,
					busy = function(): boolean
						return busy:get()
					end,
					on_click = function()
						if busy:peek() then
							return
						end
						busy:set(true)
						local is_new = read(new_chat) == true
						droid.mode_defaults.confirm(if is_new then nil else chat()):after(function(answer: any)
							busy:set(false)
							if answer and answer.done then
								if is_new and answer.apply then
									asks += 1
									local ask = table.clone(answer.apply)
									ask.seq = `defaults:{ui.now()}:{asks}`
									mode_asked:set(ask)
								end
								open:set(false)
							else
								shown(answer)
							end
						end, function(err: any)
							busy:set(false)
							parts.fail(err)
						end)
					end,
				},
				build = body,
			}
		end,
	}
end
