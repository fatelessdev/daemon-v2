--!strict
-- `/create-skill`'s dialog, as the Factory desktop app's `Cdc` (R:568241-
-- 568393, words `chat.createSkillModal` I:11771-11805): what it does in
-- three lines (`ydc`), the workflow to capture (its helper under it, or the
-- error in its place), the examples each with Use (`bdc`), then Cancel and
-- Start skill creation. Start is off while the field is empty and spins
-- "Starting..." while it starts, the examples' Use off with it (`Cdc`
-- R:568382-568395, `disabled: d`); ⌘/Ctrl+Enter in the field starts it, as
-- Factory's `onKeyDown`. Start asks the proxy (`droid.create_skill`: the
-- session forked, a chat made on the fork, skill creation started there,
-- `HZd`) and opens the new chat; a failure says the error's message, else
-- Factory's generic error, under the field. Escape and a click outside
-- still close it while it starts, and Cancel stays live (ds Dialog's Cancel
-- is held only with the whole dialog): Factory disables Cancel then
-- (deviation 152).
--
--   local CreateSkill = require("./create_skill")(zeron, droid)
--   CreateSkill { chat = id, text = "what /create-skill was given", open = state }

local Text = require("@ds/text")
local Dialog = require("@ds/dialog").Dialog
local TextArea = require("@ds/text_area")
local Button = require("@ds/button")

-- Factory's lines (`ydc`) and examples (`bdc`), in its order.
local HOW = { "fork", "review", "save" }
local EXAMPLES = { "commit_messages", "failing_ci", "npm_upgrade", "production_error" }

local function trim(s: string): string
	return string.match(s, "^%s*(.-)%s*$") or ""
end

-- A failed call's message (`C instanceof Error && C.message`), "" for none.
local function message(err: any): string
	if type(err) == "table" and err.message then
		return tostring(err.message)
	end
	return if err == nil then "" else tostring(err)
end

return function(zeron: any, droid: any)
	return ui.component(function(props: { chat: string, text: string, open: State<boolean> }): Node
		local open = props.open
		local description = ui.use_state(props.text)
		local busy = ui.use_state(false)
		-- The error said under the field ("" for none), until it's typed in.
		local err = ui.use_state("")
		local typed = props.text
		ui.effect(function()
			local now = description:get()
			if now ~= typed then
				typed = now
				if err:peek() ~= "" then
					err:set("")
				end
			end
		end)

		local function start()
			if busy:peek() then
				return
			end
			local said = trim(description:peek())
			if said == "" then
				err:set(zeron.s("create_skill.empty_error"))
				return
			end
			busy:set(true)
			err:set("")
			droid.create_skill(props.chat, said):after(function(answer: any)
				busy:set(false)
				open:set(false)
				if type(answer) == "table" and type(answer.chat) == "string" then
					zeron.open({ session = answer.chat })
				end
			end, function(why: any)
				busy:set(false)
				local said_why = message(why)
				err:set(if said_why ~= "" then said_why else zeron.s("create_skill.generic_error"))
			end)
		end

		local how: { Node } = {}
		for _, key in HOW do
			table.insert(how, Text { zeron.t(`create_skill.how.{key}`), style = "caption", tone = "secondary", wrap = true })
		end
		local examples: { Node } = {}
		for _, key in EXAMPLES do
			local text = zeron.s(`create_skill.examples.{key}`)
			table.insert(examples, ui.row {
				w_full = true,
				gap = "$space.3",
				items = "start",
				justify = "between",
				Text { text, style = "caption", tone = "secondary", wrap = true, grow = 1, min_w = 0 },
				Button {
					zeron.t("create_skill.use"),
					id = `droid-create-skill-use-{key}`,
					tone = "secondary",
					size = "sm",
					label = zeron.s("create_skill.use_example", { example = text }),
					-- Off while it starts, as Factory's (`disabled: d`).
					disabled = function(): boolean
						return busy:get()
					end,
					on_click = function()
						description:set(text)
					end,
				},
			})
		end

		return Dialog {
			id = "droid-create-skill",
			open = open,
			size = "md",
			title = zeron.t("create_skill.title"),
			body = zeron.t("create_skill.description"),
			cancel = zeron.t("create_skill.cancel"),
			confirm = {
				label = function(): string
					return zeron.s(if busy:get() then "create_skill.starting" else "create_skill.start")
				end,
				keep_open = true,
				busy = function(): boolean
					return busy:get()
				end,
				disabled = function(): boolean
					return trim(description:get()) == "" or busy:get()
				end,
				on_click = start,
			},
			ui.column { w_full = true, gap = "$space.1", table.unpack(how) },
			ui.div { w_full = true, h = 1, bg = "$border.subtle" },
			TextArea {
				id = "droid-create-skill-description",
				value = description,
				label = zeron.t("create_skill.field_label"),
				placeholder = zeron.s("create_skill.field_placeholder"),
				hint = zeron.t("create_skill.field_helper"),
				error = function(): string?
					local now = err:get()
					return if now ~= "" then now else nil
				end,
				rows = 3,
				max_rows = 8,
				autofocus = true,
				w_full = true,
				on_submit = function()
					if trim(description:peek()) ~= "" then
						start()
					end
				end,
			},
			ui.column {
				w_full = true,
				gap = "$space.2",
				Text { zeron.t("create_skill.examples_label"), style = "label", tone = "tertiary" },
				table.unpack(examples),
			},
		}
	end)
end
