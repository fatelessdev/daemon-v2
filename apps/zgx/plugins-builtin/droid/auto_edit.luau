--!strict
-- Edit, on an automation's page (Factory's `V_d`; GPUI detail.rs
-- `render_edit`), in Factory's order: Name; Schedule (Frequency, its
-- preview as it's typed, `droid.automation.schedule`); Instructions (Model
-- and Reasoning from Droid's models, `zeron.models`, then the prompt);
-- Optional settings (Description, Working directory, with the folder
-- dialog, "files"); Delete automation. Save stays off, saying "No changes
-- have been made", until a field differs from what was read (the proxy's
-- `check_edit` `changed`), and while a field doesn't read (`ready`).
--
--   E.new(row)                  the form, filled from the row
--   E.Actions { form, on_cancel, on_saved }   Cancel · Save, for the crumbs row
--   E.Form { form, on_delete }  the fields

local Text = require("@ds/text")
local Button = require("@ds/button")
local Icon = require("@ds/icon")
local IconButton = require("@ds/icon_button").IconButton
local TextField = require("@ds/text_field")
local TextArea = require("@ds/text_area")
local Select = require("@ds/select")
local settings = require("@ds/settings")

return function(zeron: any, droid: any, P: any)
	local E = {}

	-- (Made once, in the page's component; `fill` sets it from the row as
	-- editing starts, as GPUI's `start_edit` does.)
	function E.new(row: any): any
		local form = {
			id = row.id,
			initial = {},
			name = ui.use_state(""),
			schedule = ui.use_state(""),
			prompt = ui.use_state(""),
			description = ui.use_state(""),
			working_directory = ui.use_state(""),
			model = ui.use_state(P.DEFAULT :: any),
			reasoning = ui.use_state(P.DEFAULT :: any),
			saving = ui.use_state(false),
		}
		E.fill(form, row)
		return form
	end

	function E.fill(form: any, row: any)
		local initial = {
			name = row.name or "",
			schedule = row.schedule or "",
			prompt = row.prompt or "",
			description = row.description or "",
			working_directory = row.working_directory or "",
			model = row.model,
			reasoning_effort = row.reasoning_effort,
		}
		form.id = row.id
		form.initial = initial
		form.name:set(initial.name)
		form.schedule:set(initial.schedule)
		form.prompt:set(initial.prompt)
		form.description:set(initial.description)
		form.working_directory:set(initial.working_directory)
		form.model:set(initial.model or P.DEFAULT)
		form.reasoning:set(initial.reasoning_effort or P.DEFAULT)
		form.saving:set(false)
	end

	-- The form as Save sends it (followed where it's read).
	function E.update(form: any): { [string]: any }
		return {
			name = form.name:get(),
			schedule = form.schedule:get(),
			prompt = form.prompt:get(),
			description = form.description:get(),
			working_directory = form.working_directory:get(),
			model = P.picked(form.model:get()),
			reasoning_effort = P.picked(form.reasoning:get()),
		}
	end

	function E.check(form: any): any
		return droid.automation.check_edit(E.update(form), form.initial)
	end

	E.Actions = ui.component(function(props: { form: any, on_cancel: () -> (), on_saved: () -> () }): Node
		local form = props.form
		local function changed(): boolean
			return E.check(form).changed == true
		end
		local function off(): boolean
			local c = E.check(form)
			return form.saving:get() or not c.changed or not c.ready
		end
		return ui.row {
			items = "center",
			gap = "$space.2",
			Button {
				id = "droid-automation-edit-cancel",
				tone = "ghost",
				size = "sm",
				disabled = function(): boolean
					return form.saving:get()
				end,
				on_click = props.on_cancel,
				zeron.t("automations.form.cancel"),
			},
			-- "No changes have been made" while nothing has (a tooltip is a
			-- plain string, so the button is drawn again as that changes).
			ui.presence(function(): string
				return if changed() then "changed" else "unchanged"
			end, function(now: string): Node
				return ui.div {
				tooltip = if now == "changed" then nil else zeron.s("automations.form.unchanged"),
				Button {
					id = "droid-automation-edit-save",
					tone = "primary",
					size = "sm",
					disabled = off,
					on_click = function()
						if off() then
							return
						end
						form.saving:set(true)
						droid.automation.edit(form.id, E.update(form)):after(function()
							form.saving:set(false)
							props.on_saved()
						end, function(err: any)
							form.saving:set(false)
							P.fail(err)
						end)
					end,
					ui.text {
						function(): string
							return zeron.s(if form.saving:get() then "automations.form.saving" else "automations.form.save")
						end,
					},
				},
				}
			end),
		}
	end)

	-- A card's heading: its glyph, its title, what it's for.
	local function head(icon: string?, title: string, about: string?): Node
		return ui.column {
			w_full = true,
			gap = "$space.1",
			ui.row {
				items = "center",
				gap = "$space.2",
				if icon then ui.div { color = "$text.secondary", Icon { name = icon :: any, size = 14 } } else nil,
				Text { title, style = "heading" },
			},
			if about then Text { about, style = "caption", tone = "tertiary", wrap = true } else nil,
		}
	end

	local function card(children: { Node }): Node
		return settings.Group {
			ui.column {
				w_full = true,
				p = "$space.4",
				gap = "$space.3",
				table.unpack(children),
			},
		}
	end

	E.Form = ui.component(function(props: { form: any, on_delete: () -> () }): Node
		local form = props.form
		P.models()
		local function errors(): any
			return E.check(form).errors or {}
		end
		local function schedule_hint(): string?
			return droid.automation.schedule(form.schedule:get()).preview
		end
		return ui.column {
			class = "droid-automation-edit",
			w_full = true,
			max_w = ui.raw(760, "the mockup's edit column"),
			gap = "$space.4",
			TextField {
				id = "droid-automation-edit-name",
				value = form.name,
				label = zeron.t("automations.form.name"),
				placeholder = zeron.s("automations.form.name_placeholder"),
				error = function(): string?
					return errors().name
				end,
				w_full = true,
			},
			card {
				head("calendar", zeron.s("automations.form.schedule"), zeron.s("automations.form.schedule_about")),
				TextField {
					id = "droid-automation-edit-schedule",
					value = form.schedule,
					label = zeron.t("automations.form.frequency"),
					placeholder = droid.automation.schedule("").placeholder,
					hint = schedule_hint,
					error = function(): string?
						return errors().schedule
					end,
					w_full = true,
				},
			},
			card {
				head("document", zeron.s("automations.form.instructions"), zeron.s("automations.form.instructions_about")),
				ui.row {
					w_full = true,
					gap = "$space.3",
					Select {
						id = "droid-automation-edit-model",
						value = form.model,
						label = zeron.t("automations.form.model"),
						options = P.model_options,
						on_change = function()
							-- (Another model's efforts: back to its default.)
							form.reasoning:set(P.DEFAULT)
						end,
						w = 240,
					},
					Select {
						id = "droid-automation-edit-reasoning",
						value = form.reasoning,
						label = zeron.t("automations.form.reasoning"),
						options = function(): { any }
							return P.effort_options(P.picked(form.model:get()))
						end,
						w = 180,
					},
				},
				TextArea {
					id = "droid-automation-edit-prompt",
					value = form.prompt,
					placeholder = zeron.s("automations.form.prompt_placeholder"),
					rows = 6,
					max_rows = 16,
					w_full = true,
				},
			},
			card {
				head(nil, zeron.s("automations.form.optional"), nil),
				TextField {
					id = "droid-automation-edit-description",
					value = form.description,
					label = zeron.t("automations.form.description"),
					placeholder = zeron.s("automations.form.description_placeholder"),
					hint = zeron.t("automations.form.description_placeholder"),
					error = function(): string?
						return errors().description
					end,
					w_full = true,
				},
				TextField {
					id = "droid-automation-edit-folder",
					value = form.working_directory,
					label = zeron.t("automations.form.working_directory"),
					placeholder = zeron.s("automations.form.working_directory_placeholder"),
					hint = zeron.t("automations.form.working_directory_hint"),
					w_full = true,
					trailing = IconButton {
						icon = "folder",
						label = zeron.s("automations.form.choose_folder"),
						size = "sm",
						tone = "quiet",
						on_click = function()
							droid.folder(zeron.s("automations.form.folder_title")):after(function(path: any)
								if type(path) == "string" and path ~= "" then
									form.working_directory:set(path)
								end
							end, P.fail)
						end,
					},
				},
			},
			settings.Group {
				settings.Row {
					label = zeron.t("automations.form.delete_title"),
					description = zeron.t("automations.form.delete_body"),
					danger = true,
					control = Button {
						id = "droid-automation-edit-delete",
						tone = "danger",
						size = "sm",
						on_click = props.on_delete,
						zeron.t("automations.form.delete"),
					},
				},
			},
		}
	end)

	return E
end
