--!strict
-- The Automations dialogs (ds/dialog), one open at a time (`nav.dialog`),
-- each as Factory has it:
--
--   delete     "Delete automation" (`f_u`/`s_u`): Delete · "Deleting...";
--              leaving the automation's page if it was showing
--   attention  a setup waiting for an answer (`automationsListModalsV2`):
--              Go to session · Dismiss
--   review     Review & Improve (`F8o`): the focus, then Start session ·
--              "Starting..."; nothing closes it while it starts
--   droid      Create with Droid (`Q7o`): name and job, examples; Continue
--              in chat opens a new Droid chat with the draft in its
--              composer, not sent (`v6d`; the draft without "with Factory":
--              the user, 2026-11-15); with no model to start it on, the
--              dialog stays and says why
--   welcome    How automations work (`automationsWelcomeV2`): the cards one
--              after another, Skip · Next, the last Browse templates; seen
--              once closed (`zeron.store`, Factory's localStorage key)

local Text = require("@ds/text")
local Dialog = require("@ds/dialog").Dialog
local TextField = require("@ds/text_field")
local TextArea = require("@ds/text_area")
local Steps = require("@ds/steps")
local Surface = require("@ds/surface")

return function(zeron: any, droid: any, P: any, N: any)
	local D = {}
	D.welcome_seen = zeron.store("welcome_seen", false)

	-- A dialog's open state, closing the dialog (`nav.dialog`) once it shuts.
	local function opened(): any
		local open = ui.use_state(true)
		ui.effect(function()
			if not open:get() then
				ui.after(0.2, function()
					N.close()
				end)
			end
		end)
		-- (Shut and then taken down before that wait ran out, as when its
		-- action opens a chat and the page goes with it: it is closed now,
		-- or the tab or the page brings it back empty when next shown. Only
		-- while `nav.dialog` is still this one: never a dialog asked since.)
		local function key(d: any): string
			return if d == nil then "" else `{d.kind}:{if d.row then d.row.id else ""}:{d.step or 1}`
		end
		local mine = key(N.dialog:peek())
		ui.on_cleanup(function()
			if not open:peek() and key(N.dialog:peek()) == mine then
				N.close()
			end
		end)
		return open
	end

	local Delete = ui.component(function(props: { row: any }): Node
		local open = opened()
		local busy = ui.use_state(false)
		local row = props.row
		return Dialog {
			id = "droid-automation-delete",
			open = open,
			tone = "danger",
			title = zeron.t("automations.delete.title"),
			body = zeron.t("automations.delete.body", { name = row.name }),
			hold = function(): boolean
				return busy:get()
			end,
			confirm = {
				label = function(): string
					return zeron.s(if busy:get() then "automations.delete.deleting" else "automations.delete.confirm")
				end,
				keep_open = true,
				disabled = function(): boolean
					return busy:get()
				end,
				on_click = function()
					busy:set(true)
					droid.automation.delete(row.id):after(function()
						busy:set(false)
						local s = N.screen:peek()
						if s.id == row.id then
							N.list()
						end
						open:set(false)
					end, function(err: any)
						busy:set(false)
						P.fail(err)
					end)
				end,
			},
		}
	end)

	local Attention = ui.component(function(props: { row: any }): Node
		local open = opened()
		local pending = props.row.pending or {}
		return Dialog {
			id = "droid-automation-attention",
			open = open,
			title = zeron.t("automations.attention.title"),
			body = zeron.t("automations.attention.body"),
			cancel = zeron.t("automations.attention.dismiss"),
			confirm = {
				label = zeron.t("automations.attention.go"),
				on_click = function()
					P.go_to_session(pending.session, nil)
				end,
			},
		}
	end)

	local Review = ui.component(function(props: { row: any }): Node
		local open = opened()
		local focus = ui.use_state("")
		local busy = ui.use_state(false)
		local row = props.row
		local function start()
			if busy:peek() then
				return
			end
			busy:set(true)
			local said = string.match(focus:peek(), "^%s*(.-)%s*$") or ""
			droid.automation.review(row.id, if said ~= "" then said else nil):after(function(answer: any)
				busy:set(false)
				open:set(false)
				P.open_chat(answer)
			end, function(err: any)
				busy:set(false)
				P.fail(err)
			end)
		end
		return Dialog {
			id = "droid-automation-review",
			open = open,
			title = zeron.t("automations.review.title"),
			body = zeron.t("automations.review.body", { name = row.name }),
			hold = function(): boolean
				return busy:get()
			end,
			confirm = {
				label = function(): string
					return zeron.s(if busy:get() then "automations.review.starting" else "automations.review.start")
				end,
				keep_open = true,
				disabled = function(): boolean
					return busy:get()
				end,
				on_click = start,
			},
			TextArea {
				id = "droid-automation-review-focus",
				value = focus,
				label = zeron.t("automations.review.focus"),
				placeholder = zeron.s("automations.review.focus_placeholder"),
				rows = 3,
				max_rows = 8,
				autofocus = true,
				w_full = true,
				on_submit = function()
					start()
				end,
			},
		}
	end)

	-- Droid's own default model: the row its list marks, as zgx's composer
	-- picks an agent's (`screens/chat/composer.luau` `default_of`), else its
	-- first. nil with none listed.
	local function default_model(list: any): any
		if type(list) ~= "table" then
			return nil
		end
		for _, m in list do
			if type(m) == "table" and m.default == true then
				return m
			end
		end
		return list[1]
	end

	-- Continue in chat, always a Droid chat (deviation 125): Droid's default
	-- model made what a new chat starts on (`zeron.set_default_model`), then
	-- a new chat with the draft in its composer (`zeron.compose`), not sent.
	-- `settled(why)`: nil once the chat is open; Factory's "No models
	-- available." (`evaluations.evaluationRunPanel.noModelsAvailable`,
	-- R:190716) when Droid lists none; "" when the model couldn't be set or
	-- the list read, said as the plugin's other failures are (`P.fail`).
	-- No chat is opened on another harness.
	function D.continue_in_chat(draft: string, settled: (why: string?) -> ())
		local function with_models(list: any)
			local model = default_model(list)
			if model == nil or type(model.id) ~= "string" then
				settled(zeron.s("automations.droid.no_models"))
				return
			end
			zeron.set_default_model({ harness = P.HARNESS, model = model.id }):after(function()
				settled(nil)
				zeron.open("home")
				ui.after(0.15, function()
					zeron.compose(draft)
				end)
			end, function(err: any)
				P.fail(err)
				settled("")
			end)
		end
		local now = P.models():peek()
		if type(now) == "table" and #now > 0 then
			with_models(now)
		else
			-- (Not read yet, or read as none: asked again now.)
			zeron.models(P.HARNESS):after(function(list: any)
				P.models():set(if type(list) == "table" then list else {})
				with_models(list)
			end, function(err: any)
				P.fail(err)
				settled("")
			end)
		end
	end

	local CreateWithDroid = ui.component(function(): Node
		local open = opened()
		local name = ui.use_state("")
		local what = ui.use_state("")
		local busy = ui.use_state(false)
		-- Why the chat didn't open, said in the dialog ("" for none).
		local why = ui.use_state("")
		P.models()
		local function draft(): string?
			return droid.automation.draft(name:get(), what:get()).draft
		end
		local examples: { Node } = {}
		for i, text in droid.automation.draft("", "").suggestions or {} do
			table.insert(examples, Surface {
				id = `droid-automation-example-{i}`,
				kind = "sunken",
				interactive = true,
				w_full = true,
				px = "$space.3",
				py = "$space.2",
				rounded = "$radius.md",
				role = "button",
				label = text,
				on_click = function()
					what:set(text)
				end,
				Text { text, style = "caption", tone = "secondary", wrap = true },
			})
		end
		return Dialog {
			id = "droid-automation-create-with-droid",
			open = open,
			size = "md",
			title = zeron.t("automations.droid.title"),
			body = zeron.t("automations.droid.body"),
			confirm = {
				label = zeron.t("automations.droid.continue"),
				-- (Open until the chat is: with no model to start it on, it
				-- stays and says why.)
				keep_open = true,
				busy = function(): boolean
					return busy:get()
				end,
				disabled = function(): boolean
					return draft() == nil
				end,
				on_click = function()
					local d = draft()
					if d == nil or busy:peek() then
						return
					end
					busy:set(true)
					why:set("")
					D.continue_in_chat(d, function(said: string?)
						busy:set(false)
						if said == nil then
							open:set(false)
						else
							why:set(said)
						end
					end)
				end,
			},
			Text { zeron.t("automations.droid.eyebrow"), style = "label", tone = "tertiary" },
			TextField {
				id = "droid-automation-droid-name",
				value = name,
				label = zeron.t("automations.droid.name"),
				hint = zeron.t("automations.droid.name_hint"),
				placeholder = zeron.s("automations.droid.name_placeholder"),
				w_full = true,
			},
			TextArea {
				id = "droid-automation-droid-what",
				value = what,
				label = zeron.t("automations.droid.what"),
				hint = zeron.t("automations.droid.what_hint"),
				placeholder = zeron.s("automations.droid.what_placeholder"),
				rows = 4,
				max_rows = 10,
				autofocus = true,
				w_full = true,
			},
			-- (Why Continue in chat didn't open one, as Factory says it in
			-- plain text, R:190716; until the next try.)
			ui.show(function(): boolean
				return why:get() ~= ""
			end, Text {
				function(): string
					return why:get()
				end,
				id = "droid-automation-droid-why",
				style = "body",
				tone = "secondary",
				wrap = true,
			}),
			ui.column {
				w_full = true,
				gap = "$space.2",
				Text { zeron.t("automations.droid.examples"), style = "label", tone = "tertiary" },
				table.unpack(examples),
			},
		}
	end)

	-- A card's words, its terms in the primary ink (`automationsWelcomeV2`).
	local function words(runs: { any }): Node
		local spans: { any } = {
			text_size = "$font.size.md",
			line_height = 22,
			color = "$text.secondary",
			wrap = true,
		}
		for _, r in runs do
			table.insert(spans, if r.term
				then ui.span { r.text, literal = true, color = "$text.primary", weight = "$font.weight.medium" }
				else ui.span { r.text, literal = true })
		end
		return ui.rich(spans)
	end

	local Welcome = ui.component(function(props: { step: number? }): Node
		local open = opened()
		local cards = droid.automation.welcome().cards or {}
		local step = ui.use_state(math.clamp(props.step or 1, 1, math.max(1, #cards)))
		ui.effect(function()
			if not open:get() then
				D.welcome_seen:set(true)
			end
		end)
		local function last(): boolean
			return step:get() >= #cards
		end
		return Dialog {
			id = "droid-automations-welcome",
			open = open,
			size = "md",
			title = function(): string
				local c = cards[step:get()]
				return if c then c.title else ""
			end,
			cancel = zeron.t("automations.welcome.skip"),
			confirm = {
				label = function(): string
					return zeron.s(if last() then "automations.welcome.browse" else "automations.welcome.next")
				end,
				keep_open = true,
				on_click = function()
					if last() then
						open:set(false)
						N.go({ name = "templates" })
					else
						step:set(step:peek() + 1)
					end
				end,
			},
			ui.presence(function(): string
				return tostring(step:get())
			end, function(key: string): Node
				local c = cards[tonumber(key) or 1] or { eyebrow = "", runs = {} }
				return ui.column {
					w_full = true,
					gap = "$space.3",
					Text { c.eyebrow, style = "label", tone = "tertiary" },
					words(c.runs),
				}
			end, { w_full = true }),
			ui.row { w_full = true, justify = "center", pt = "$space.2", Steps { count = #cards, current = step } },
		}
	end)

	-- The dialog open now, if any (one node for the page and the tab).
	function D.View(): Node
		return ui.presence(function(): string
			local d = N.dialog:get()
			if d == nil then
				return ""
			end
			return `{d.kind}:{if d.row then d.row.id else ""}:{d.step or 1}`
		end, function(key: string): Node
			local d = N.dialog:peek()
			if key == "" or d == nil then
				return ui.div {}
			end
			if d.kind == "delete" then
				return Delete { row = d.row }
			elseif d.kind == "attention" then
				return Attention { row = d.row }
			elseif d.kind == "review" then
				return Review { row = d.row }
			elseif d.kind == "droid" then
				return CreateWithDroid {}
			elseif d.kind == "welcome" then
				return Welcome { step = d.step }
			end
			return ui.div {}
		end)
	end

	return D
end
