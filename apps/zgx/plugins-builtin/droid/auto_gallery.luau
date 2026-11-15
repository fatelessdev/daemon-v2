--!strict
-- Templates (`automationMarketplace*`, R:547655-547957; GPUI gallery.rs) and
-- the wizard (`createAutomationCoreV2`, R:775060-777363): the hero with
-- Create with Droid and How automations work, the search, Popular use
-- cases and Start from scratch; a card opens the five steps (Name,
-- Schedule, Where it runs, Instructions, Additional settings), each step's
-- error said once Next was tried (the proxy's `check_setup`, Factory's
-- `Ou`), ending in Create with session, which opens the setup chat.

local Text = require("@ds/text")
local Button = require("@ds/button")
local Icon = require("@ds/icon")
local SearchField = require("@ds/search_field")
local Surface = require("@ds/surface")
local TextField = require("@ds/text_field")
local TextArea = require("@ds/text_area")
local Select = require("@ds/select")
local Badge = require("@ds/badge")

local STEPS = { "name", "schedule", "where", "instructions", "additional" }

return function(zeron: any, droid: any, P: any, N: any)
	local G = {}

	local function card(t: any, icon: string): Node
		return Surface {
			id = `droid-template-{t.id}`,
			kind = "raised",
			interactive = true,
			grow = 1,
			basis = 0,
			min_w = 0,
			p = "$space.4",
			gap = "$space.2",
			rounded = "$radius.lg",
			role = "button",
			label = t.name,
			on_click = function()
				N.go({ name = "wizard", template = t })
			end,
			ui.div { color = "$text.secondary", Icon { name = icon :: any, size = 16 } },
			ui.div { h = 4 },
			Text { t.name, style = "heading", wrap = true },
			Text { t.description, style = "caption", tone = "tertiary", wrap = true },
		}
	end

	-- Three a row, as GPUI's grid (a short row keeps its cards' width).
	local function grid(list: { any }, icon: string): Node
		local rows: { Node } = {}
		for i = 1, #list, 3 do
			local cells: { Node } = {}
			for j = i, i + 2 do
				table.insert(cells, if list[j] then card(list[j], icon) else ui.div { grow = 1, basis = 0 })
			end
			table.insert(rows, ui.row { w_full = true, gap = "$space.3", items = "stretch", table.unpack(cells) })
		end
		return ui.column { w_full = true, gap = "$space.3", table.unpack(rows) }
	end

	local function section(title: string, about: any): Node
		return ui.column {
			w_full = true,
			gap = "$space.1",
			pt = "$space.3",
			Text { title, style = "heading", heading = 2 },
			Text { about, style = "caption", tone = "tertiary", wrap = true },
		}
	end

	G.Templates = ui.component(function(): Node
		local query = ui.use_state("")
		local hero = Surface {
			id = "droid-templates-hero",
			kind = "raised",
			w_full = true,
			p = "$space.6",
			gap = "$space.3",
			rounded = "$radius.lg",
			Text { zeron.t("automations.templates.hero_title"), style = "title", heading = 2, wrap = true, max_w = 520 },
			Text { zeron.t("automations.templates.hero_body"), style = "body", tone = "secondary", wrap = true, max_w = 620 },
			ui.row {
				gap = "$space.2",
				pt = "$space.2",
				Button {
					id = "droid-templates-create-with-droid",
					tone = "primary",
					size = "sm",
					on_click = function()
						N.ask("droid")
					end,
					zeron.t("automations.templates.create_droid"),
				},
				Button {
					id = "droid-templates-how",
					tone = "ghost",
					size = "sm",
					on_click = function()
						N.ask("welcome")
					end,
					zeron.t("automations.templates.how"),
				},
			},
		}
		return ui.column {
			id = "droid-automation-templates",
			w_full = true,
			gap = "$space.5",
			P.crumbs {
				{ label = zeron.t("automations.crumb"), on_click = N.list },
				{ label = zeron.t("automations.crumb_templates") },
			},
			hero,
			SearchField { value = query, placeholder = zeron.s("automations.templates.search"), size = "sm", w = 340 },
			ui.presence(function(): string
				return query:get()
			end, function(q: string): Node
				local found = droid.automation.templates(q)
				local out: { Node } = {}
				local cases, scratch = found.use_cases or {}, found.from_scratch or {}
				if #cases == 0 and #scratch == 0 then
					table.insert(out, ui.column {
						w_full = true,
						gap = "$space.2",
						Text { zeron.t("automations.templates.none", { query = string.match(q, "^%s*(.-)%s*$") }), style = "body", tone = "tertiary" },
						Text { zeron.t("automations.templates.none_body"), style = "caption", tone = "tertiary" },
						ui.row {
							Button {
								tone = "ghost",
								size = "sm",
								on_click = function()
									N.ask("droid")
								end,
								zeron.t("automations.templates.describe"),
							},
						},
					})
				end
				if #cases > 0 then
					table.insert(out, section(zeron.s("automations.templates.use_cases", { n = #cases }), zeron.t("automations.templates.use_cases_about")))
					table.insert(out, grid(cases, "refresh"))
				end
				if #scratch > 0 then
					table.insert(out, section(zeron.s("automations.templates.scratch"), zeron.t("automations.templates.scratch_about")))
					table.insert(out, grid(scratch, "calendar"))
				end
				return ui.column { w_full = true, gap = "$space.3", table.unpack(out) }
			end, { w_full = true }),
		}
	end)

	-- The stepper (`createAutomationCoreV2`'s): each step numbered and
	-- named, the one shown lit, a rule between. (Drawn here: ds/steps is
	-- dots without names.)
	local function stepper(at: any): Node
		local out: { Node } = {}
		for i, key in STEPS do
			local function on(): boolean
				return at:get() == i
			end
			local function done(): boolean
				return at:get() > i
			end
			table.insert(out, ui.row {
				class = "droid-wizard-step",
				items = "center",
				gap = "$space.2",
				shrink = 0,
				label = zeron.s(`automations.wizard.step.{key}`),
				ui.row {
					w = 18,
					h = 18,
					items = "center",
					justify = "center",
					rounded = "$radius.sm",
					bg = function(): string
						return if on() then "$accent" else "$hover"
					end,
					ui.text {
						tostring(i),
						text_size = "$font.size.xs",
						color = function(): string
							return if on() then "$accent.text" elseif done() then "$text.primary" else "$text.tertiary"
						end,
					},
				},
				ui.text {
					zeron.t(`automations.wizard.step.{key}`),
					text_size = "$font.size.sm",
					color = function(): string
						return if on() then "$text.primary" else "$text.tertiary"
					end,
				},
			})
			if i < #STEPS then
				table.insert(out, ui.div { w = 40, h = 1, shrink = 0, bg = "$border" })
			end
		end
		return ui.row {
			id = "droid-wizard-steps",
			w_full = true,
			justify = "center",
			items = "center",
			gap = "$space.3",
			pb = "$space.4",
			border = 1,
			border_sides = { 0, 0, 1, 0 },
			border_color = "$border",
			table.unpack(out),
		}
	end

	local function heading(title: any, about: any?): Node
		return ui.column {
			w_full = true,
			gap = "$space.1",
			pb = "$space.2",
			Text { title, style = "title", heading = 2 },
			if about then Text { about, style = "body", tone = "tertiary", wrap = true } else nil,
		}
	end

	G.Wizard = ui.component(function(props: { template: any }): Node
		local t = props.template
		-- (Start from scratch starts blank, GPUI `start_wizard`.)
		local scratch = t.id == "scheduled"
		local f = {
			name = ui.use_state(if scratch then "" else t.name),
			description = ui.use_state(if scratch then "" else t.description),
			schedule = ui.use_state(t.schedule or ""),
			prompt = ui.use_state(t.prompt or ""),
			model = ui.use_state(P.DEFAULT :: any),
			reasoning = ui.use_state(P.DEFAULT :: any),
			working_directory = ui.use_state(""),
			visualization = ui.use_state(""),
			memory = ui.use_state(t.memory_strategy or ""),
		}
		local at = ui.use_state(1)
		local tried = ui.use_state(false)
		local creating = ui.use_state(false)
		P.models()
		local function fields(): { [string]: any }
			return {
				name = f.name:get(),
				description = f.description:get(),
				schedule = f.schedule:get(),
				prompt = f.prompt:get(),
				model = P.picked(f.model:get()),
				reasoning_effort = P.picked(f.reasoning:get()),
				working_directory = f.working_directory:get(),
				visualization = f.visualization:get(),
				memory = f.memory:get(),
				template = t.id,
			}
		end
		local function error_of(step: number): string?
			return (droid.automation.check_setup(fields()).errors or {})[STEPS[step]]
		end
		local function shown_error(step: number): string?
			return if tried:get() then error_of(step) else nil
		end
		local function create()
			if creating:peek() then
				return
			end
			creating:set(true)
			droid.automation.setup(fields()):after(function(answer: any)
				creating:set(false)
				N.list()
				P.open_chat(answer)
			end, function(err: any)
				creating:set(false)
				P.fail(err)
			end)
		end
		local function next()
			local step = at:peek()
			if error_of(step) then
				tried:set(true)
				return
			end
			if step >= #STEPS then
				create()
			else
				tried:set(false)
				at:set(step + 1)
			end
		end

		local function step_body(step: number): Node
			if step == 1 then
				return ui.column {
					w_full = true,
					gap = "$space.4",
					heading(zeron.t("automations.wizard.name_heading")),
					TextField {
						id = "droid-wizard-name",
						value = f.name,
						label = zeron.t("automations.form.name"),
						placeholder = zeron.s("automations.wizard.name_placeholder"),
						autofocus = true,
						error = function(): string?
							local e = shown_error(1)
							return if e and string.sub(e, 1, 3) == "Add" then e else nil
						end,
						w_full = true,
					},
					TextField {
						id = "droid-wizard-description",
						value = f.description,
						label = zeron.t("automations.form.description"),
						placeholder = zeron.s("automations.form.description_placeholder"),
						hint = zeron.t("automations.form.description_placeholder"),
						error = function(): string?
							local e = shown_error(1)
							return if e and string.sub(e, 1, 11) == "Description" then e else nil
						end,
						w_full = true,
					},
				}
			elseif step == 2 then
				return ui.column {
					w_full = true,
					gap = "$space.4",
					heading(zeron.t("automations.wizard.schedule_heading"), zeron.t("automations.wizard.schedule_about")),
					TextField {
						id = "droid-wizard-schedule",
						value = f.schedule,
						label = zeron.t("automations.form.frequency"),
						placeholder = droid.automation.schedule("").placeholder,
						autofocus = true,
						hint = function(): string?
							return droid.automation.schedule(f.schedule:get()).preview
						end,
						error = function(): string?
							return shown_error(2) or droid.automation.schedule(f.schedule:get()).error
						end,
						w_full = true,
					},
				}
			elseif step == 3 then
				return ui.column {
					w_full = true,
					gap = "$space.4",
					heading(zeron.t("automations.wizard.where_heading")),
					ui.column {
						w_full = true,
						gap = "$space.2",
						Text { zeron.t("automations.wizard.run_on"), style = "label", tone = "secondary" },
						Surface {
							kind = "sunken",
							w_full = true,
							px = "$space.3",
							h = 34,
							rounded = "$radius.md",
							ui.row {
								h_full = true,
								items = "center",
								gap = "$space.2",
								Badge.Dot { tone = "success", size = 8 },
								Text { zeron.t("automations.wizard.this_machine"), style = "body" },
							},
						},
					},
				}
			elseif step == 4 then
				return ui.column {
					w_full = true,
					gap = "$space.4",
					heading(zeron.t("automations.wizard.instructions_heading")),
					TextArea {
						id = "droid-wizard-prompt",
						value = f.prompt,
						label = zeron.t("automations.form.instructions"),
						placeholder = zeron.s("automations.form.prompt_placeholder"),
						rows = 6,
						max_rows = 16,
						autofocus = true,
						error = function(): string?
							return shown_error(4)
						end,
						w_full = true,
					},
					ui.row {
						w_full = true,
						gap = "$space.3",
						Select {
							id = "droid-wizard-model",
							value = f.model,
							label = zeron.t("automations.form.model"),
							options = P.model_options,
							on_change = function()
								f.reasoning:set(P.DEFAULT)
							end,
							w = 240,
						},
						Select {
							id = "droid-wizard-reasoning",
							value = f.reasoning,
							label = zeron.t("automations.form.reasoning"),
							options = function(): { any }
								return P.effort_options(P.picked(f.model:get()))
							end,
							w = 180,
						},
					},
				}
			end
			return ui.column {
				w_full = true,
				gap = "$space.4",
				heading(zeron.t("automations.wizard.additional_heading"), zeron.t("automations.wizard.additional_about")),
				TextField {
					id = "droid-wizard-folder",
					value = f.working_directory,
					label = zeron.t("automations.form.working_directory"),
					placeholder = zeron.s("automations.form.working_directory_placeholder"),
					hint = zeron.t("automations.form.working_directory_hint"),
					w_full = true,
					trailing = require("@ds/icon_button").IconButton {
						icon = "folder",
						label = zeron.s("automations.form.choose_folder"),
						size = "sm",
						tone = "quiet",
						on_click = function()
							droid.folder(zeron.s("automations.form.folder_title")):after(function(path: any)
								if type(path) == "string" and path ~= "" then
									f.working_directory:set(path)
								end
							end, P.fail)
						end,
					},
				},
				TextArea {
					id = "droid-wizard-visualization",
					value = f.visualization,
					label = zeron.t("automations.wizard.visualization"),
					hint = zeron.t("automations.wizard.visualization_hint"),
					placeholder = zeron.s("automations.wizard.visualization_placeholder"),
					rows = 3,
					max_rows = 10,
					w_full = true,
				},
				TextArea {
					id = "droid-wizard-memory",
					value = f.memory,
					label = zeron.t("automations.wizard.memory"),
					placeholder = zeron.s("automations.wizard.memory_placeholder"),
					rows = 3,
					max_rows = 10,
					w_full = true,
				},
			}
		end

		return ui.column {
			id = "droid-automation-wizard",
			w_full = true,
			gap = "$space.5",
			P.crumbs {
				{ label = zeron.t("automations.crumb"), on_click = N.list },
				{
					label = zeron.t("automations.crumb_templates"),
					on_click = function()
						N.go({ name = "templates" })
					end,
				},
				{ label = t.wizard_title },
			},
			stepper(at),
			ui.column {
				w_full = true,
				items = "center",
				ui.column {
					w_full = true,
					max_w = ui.raw(720, "the mockup's wizard column"),
					gap = "$space.6",
					pt = "$space.4",
					ui.presence(function(): string
						return tostring(at:get())
					end, function(key: string): Node
						return step_body(tonumber(key) or 1)
					end, { w_full = true }),
					ui.row {
						w_full = true,
						items = "center",
						pt = "$space.4",
						border = 1,
						border_sides = { 1, 0, 0, 0 },
						border_color = "$border",
						Button {
							id = "droid-wizard-cancel",
							tone = "ghost",
							size = "sm",
							on_click = function()
								N.go({ name = "templates" })
							end,
							zeron.t("automations.wizard.cancel"),
						},
						ui.div { grow = 1 },
						ui.row {
							gap = "$space.2",
							ui.show(function(): boolean
								return at:get() > 1
							end, Button {
								id = "droid-wizard-back",
								tone = "ghost",
								size = "sm",
								on_click = function()
									if at:peek() > 1 then
										tried:set(false)
										at:set(at:peek() - 1)
									end
								end,
								zeron.t("automations.wizard.back"),
							}),
							Button {
								id = "droid-wizard-next",
								tone = "primary",
								size = "sm",
								disabled = function(): boolean
									return creating:get()
								end,
								on_click = next,
								ui.text {
									function(): string
										if creating:get() then
											return zeron.s("automations.wizard.creating")
										end
										return zeron.s(if at:get() >= #STEPS then "automations.wizard.create" else "automations.wizard.next")
									end,
								},
							},
						},
					},
				},
			},
		}
	end)

	return G
end
