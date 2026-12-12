--!strict
-- Fork Session's dialog (Factory's `forkSession` in i18n-en.js, deviation 23):
-- a "Session title" field prefilled with the source chat's title, Cancel and
-- Fork buttons, an error line under the field, and busy state while it runs.
-- Fork asks the proxy (`droid.fork`: the session forked and an independent
-- chat made on it), closes the dialog, and opens the new chat; a failure says
-- the error's message, else Factory's generic error, under the field.
--
--   local ForkSession = require("./fork_session")(zeron, droid)
--   ForkSession { chat = id, title = "source chat title", open = state }

local Dialog = require("@ds/dialog").Dialog
local TextField = require("@ds/text_field")

local function trim(s: string): string
	return string.match(s, "^%s*(.-)%s*$") or ""
end

local function message(err: any): string
	if type(err) == "table" and err.message then
		return tostring(err.message)
	end
	return if err == nil then "" else tostring(err)
end

return function(zeron: any, droid: any)
	return ui.component(function(props: { chat: string, title: string, open: State<boolean> }): Node
		local open = props.open
		local title = ui.use_state(props.title)
		local busy = ui.use_state(false)
		local err = ui.use_state("")
		local typed = props.title
		ui.effect(function()
			local now = title:get()
			if now ~= typed then
				typed = now
				if err:peek() ~= "" then
					err:set("")
				end
			end
		end)

		local function submit()
			if busy:peek() then
				return
			end
			local said = trim(title:peek())
			if said == "" then
				err:set(zeron.s("fork_session.empty_error"))
				return
			end
			busy:set(true)
			err:set("")
			droid.fork(props.chat, said):after(function(answer: any)
				busy:set(false)
				open:set(false)
				if type(answer) == "table" and type(answer.chat) == "string" then
					zeron.open({ session = answer.chat })
				end
			end, function(why: any)
				busy:set(false)
				local said_why = message(why)
				err:set(if said_why ~= "" then said_why else zeron.s("fork_session.generic_error"))
			end)
		end

		return Dialog {
			id = "droid-fork-session",
			open = open,
			size = "sm",
			title = zeron.t("fork_session.title"),
			cancel = zeron.t("fork_session.cancel"),
			confirm = {
				label = function(): string
					return zeron.s(if busy:get() then "fork_session.forking" else "fork_session.fork")
				end,
				keep_open = true,
				busy = function(): boolean
					return busy:get()
				end,
				disabled = function(): boolean
					return trim(title:get()) == "" or busy:get()
				end,
				on_click = submit,
			},
			TextField {
				value = title,
				label = zeron.t("fork_session.field_label"),
				placeholder = zeron.s("fork_session.field_placeholder"),
				error = function(): string?
					local now = err:get()
					return if now ~= "" then now else nil
				end,
				autofocus = true,
				select_on_focus = true,
				w_full = true,
				on_commit = function()
					if trim(title:peek()) ~= "" then
						submit()
					end
				end,
			},
		}
	end)
end
