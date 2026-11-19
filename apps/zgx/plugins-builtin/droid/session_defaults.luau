-- Daemon: Settings › Session Defaults (findings 5.29, B26b), Factory's page
-- (`Fzu` R:1017949-1019097, words `r7u` I:8305-8370) as a page in Zeron's
-- Settings under "Daemon" (hook S1), drawn as Zeron draws its own pages
-- (Factory's options in Zeron's form, as workstream_settings.luau): its
-- sections General and Spec Mode, each row one of Zeron's Select or Switch
-- rows (settings/general.luau), saved as it is picked
-- (apps/zgx/src/plugins/droid/session_defaults.rs). A row Droid's settings
-- lock is disabled and says who manages it on its second line (Factory's
-- tooltip `O9o` R:833008). A failed save is a toast and the row shows what
-- is saved again, as Zeron's settings say it (settings/projects.luau 296).
-- Then Compaction (B26c: the default limit, each model's override with
-- Add and Remove, the compaction model, the threshold switch) and Subagent
-- Task Models (the subagents' autonomy, and per tier, picked with Zeron's
-- segmented control for Factory's tabs, its model and reasoning).

local SettingsUI = require("@ds/settings")
local Select = require("@ds/select")
local Switch = require("@ds/switch")
local Button = require("@ds/button")
local IconButton = require("@ds/icon_button").IconButton
local TextField = require("@ds/text_field")
local Segmented = require("@ds/segmented")
local EmptyState = require("@ds/empty_state")
local skeleton = require("@ds/skeleton")

local PAGE = "session_defaults"
-- A Select in a Settings row (settings/general.luau 166), as
-- workstream_settings.luau's.
local SELECT_W = 200
-- The spec folder's own choice for a folder picked (`jCe`, R:1017823).
local CUSTOM = "__custom__"

return function(zeron, droid, parts)
	local function centred(...: Node): Node
		-- (On the page area's middle, as workstream_settings.luau `centred`.)
		return ui.column {
			w_full = true,
			items = "center",
			ui.column {
				w_full = true,
				max_w = ui.theme.get("zeron.settings.measure") :: number?,
				gap = "$space.4",
				...,
			},
		}
	end

	zeron.page {
		id = PAGE,
		title = zeron.t("sd.title"),
		icon = "settings",
		settings = "Daemon",
		build = function(): Node
			local rows = ui.use_state(nil :: any)
			local failed = ui.use_state(false)
			local empty = ui.use_state(false)
			local function shown(answer: any)
				failed:set(false)
				empty:set(answer.empty == true)
				rows:set(answer.rows)
			end
			ui.effect(function()
				droid.session_defaults.get():after(shown, function()
					failed:set(true)
				end)
			end)
			local function row(key: string): any
				return (rows:get() or {})[key]
			end
			-- A row picked: saved, the page as Droid answers; a failed save
			-- puts the row back (`back`) and says so.
			local function save(key: string, value: any, back: () -> ())
				droid.session_defaults.set(key, value):after(shown, function(err: any)
					back()
					parts.fail(err)
				end)
			end

			-- One of Zeron's Select rows over a row of Droid's defaults.
			local SelectRow = ui.component(function(props: { key: string, description: any?, label: any? }): Node
				local key, description = props.key, props.description
				local label = props.label or zeron.t(`sd.{key}`)
				local value = ui.use_state((row(key) or {}).value :: string?)
				ui.effect(function()
					local now = row(key)
					if now and now.value ~= value:peek() then
						value:set(now.value)
					end
				end)
				return SettingsUI.Row {
					label = label,
					description = description,
					detail = function(): string?
						local now = row(key)
						return if now and now.locked then now.locked else nil
					end,
					disabled = function(): boolean
						local now = row(key)
						return now ~= nil and (now.locked ~= nil or now.inherits == true)
					end,
					control = Select {
						id = `droid-sd-{key}`,
						value = value,
						name = label,
						w = SELECT_W,
						options = function(): { any }
							local out = {}
							for _, c in ((row(key) or {}).choices or {}) :: { any } do
								table.insert(out, { value = c.value, label = c.label, disabled = c.disabled })
							end
							return out
						end,
						on_change = function(v: any)
							local before = (row(key) or {}).value
							save(key, v, function()
								value:set(before)
							end)
						end,
					},
				}
			end)
			local function select_row(key: string, description: any?): Node
				return SelectRow { key = key, description = description }
			end

			-- "Promote Anthropic conversation caches to 1hr" (shown always,
			-- deviation 197).
			local SwitchRow = ui.component(function(props: { key: string, label: any, description: any }): Node
				local key = props.key
				local on = ui.use_state((row(key) or {}).on == true)
				ui.effect(function()
					local now = row(key)
					if now and (now.on == true) ~= on:peek() then
						on:set(now.on == true)
					end
				end)
				return SettingsUI.Row {
					label = props.label,
					description = props.description,
					detail = function(): string?
						local now = row(key)
						return if now and now.locked then now.locked else nil
					end,
					disabled = function(): boolean
						local now = row(key)
						return now ~= nil and now.locked ~= nil
					end,
					control = Switch {
						value = on,
						label = props.label,
						on_change = function(v: boolean)
							save(key, v, function()
								on:set(not v)
							end)
						end,
					},
				}
			end)

			-- The spec folder (`jzu` R:1017833): User home, Project or a
			-- folder of your own, picked with the window's folder dialog.
			local spec_dir_row = ui.component(function(): Node
				local key = "specSaveDir"
				local function which(): string
					local now = row(key)
					return if now and now.which == "custom" then CUSTOM else (now and now.which) or "user"
				end
				local value = ui.use_state(which())
				ui.effect(function()
					local now = which()
					if now ~= value:peek() then
						value:set(now)
					end
				end)
				local function browse(back: () -> ())
					droid.folder(zeron.s("sd.specSaveDir")):after(function(p: any)
						if type(p) == "string" and p ~= "" then
							save(key, p, back)
						else
							back()
						end
					end, function(err: any)
						back()
						parts.fail(zeron.s("sd.picker_failed"))
					end)
				end
				return SettingsUI.Row {
					label = zeron.t("sd.specSaveDir"),
					description = function(): string
						local now = row(key) or {}
						return zeron.s("sd.specSaveDir_description", { user = now.user or "~/.factory/docs", dir = now.dir or ".factory" })
					end,
					detail = function(): string?
						local now = row(key)
						if now and now.locked then
							return now.locked
						end
						return if now and now.which == "custom" then now.path else nil
					end,
					detail_action = Button {
						zeron.s("sd.browse"),
						tone = "secondary",
						size = "xs",
						on_click = function()
							browse(function() end)
						end,
					},
					disabled = function(): boolean
						local now = row(key)
						return now ~= nil and now.locked ~= nil
					end,
					control = Select {
						id = "droid-sd-specSaveDir",
						value = value,
						name = zeron.t("sd.specSaveDir"),
						w = SELECT_W,
						options = function(): { any }
							return {
								{ value = "user", label = zeron.s("sd.spec_user") },
								{ value = "project", label = zeron.s("sd.spec_project") },
								{ value = CUSTOM, label = zeron.s(if which() == CUSTOM then "sd.spec_custom" else "sd.spec_custom_pick") },
							}
						end,
						on_change = function(v: any)
							local before = which()
							local function back()
								value:set(before)
							end
							local now = row(key) or {}
							if v == CUSTOM then
								browse(back)
							elseif v == "project" then
								save(key, now.project, back)
							else
								-- User home saves null (`g(null)`).
								save(key, "", back)
							end
						end,
					},
				}
			end)

			local function overrides(): any
				return row("compactionTokenLimitPerModel") or {}
			end
			local function locked_overrides(): boolean
				return overrides().locked ~= nil
			end
			-- A model's override set (a limit) or removed (nil), from the
			-- limits as Droid has them now.
			local function set_override(model: string, limit: string?, back: () -> ())
				droid.session_defaults.override(model, limit):after(shown, function(err: any)
					back()
					parts.fail(err)
				end)
			end
			-- A model's override (`Tzu`): its limit, and Remove.
			local OverrideRow = ui.component(function(props: { model: string, label: string }): Node
				local function now(): any
					for _, o in (overrides().overrides or {}) :: { any } do
						if o.model == props.model then
							return o
						end
					end
					return {}
				end
				local value = ui.use_state(now().value :: string?)
				ui.effect(function()
					local v = now().value
					if v ~= nil and v ~= value:peek() then
						value:set(v)
					end
				end)
				return SettingsUI.Row {
					label = props.label,
					truncate = true,
					disabled = locked_overrides,
					control = ui.row {
						gap = "$space.2",
						items = "center",
						Select {
							id = `droid-sd-override-{props.model}`,
							value = value,
							name = zeron.s("sd.override_limit", { model = props.label }),
							w = 120,
							options = function(): { any }
								return now().choices or {}
							end,
							on_change = function(v: any)
								local before = now().value
								set_override(props.model, v, function()
									value:set(before)
								end)
							end,
						},
						IconButton {
							icon = "trash-bin-minimalistic",
							label = zeron.s("sd.override_remove", { model = props.label }),
							size = "sm",
							on_click = function()
								set_override(props.model, nil, function() end)
							end,
						},
					},
				}
			end)
			-- "Add override" (`Bzu`): a model with no override yet and its
			-- limit, 250000 to start with.
			local AddOverride = ui.component(function(): Node
				local model = ui.use_state(nil :: string?)
				local limit = ui.use_state("250000")
				local function add()
					local m = model:peek()
					if m == nil or m == "" then
						return
					end
					set_override(m, limit:peek(), function() end)
					model:set(nil)
					limit:set("250000")
				end
				return SettingsUI.Row {
					label = zeron.t("sd.add_override"),
					stacked = true,
					disabled = locked_overrides,
					control = ui.row {
						w_full = true,
						gap = "$space.2",
						items = "center",
						Select {
							id = "droid-sd-override-model",
							value = model,
							name = zeron.t("sd.override_model"),
							w = SELECT_W,
							options = function(): { any }
								return overrides().addable or {}
							end,
						},
						TextField {
							id = "droid-sd-override-limit",
							value = limit,
							label = zeron.s("sd.override_limit_new"),
							inputmode = "numeric",
							w = 120,
							on_commit = function()
								add()
							end,
						},
						Button {
							zeron.s("sd.add"),
							tone = "secondary",
							size = "sm",
							on_click = add,
						},
					},
				}
			end)
			local function compaction(): { Node }
				local out: { Node } = { select_row("compactionTokenLimit") }
				for _, o in (overrides().overrides or {}) :: { any } do
					table.insert(out, OverrideRow { model = o.model, label = o.label })
				end
				table.insert(out, AddOverride {})
				table.insert(out, select_row("compactionModel"))
				table.insert(out, SwitchRow {
					key = "compactionThresholdCheckEnabled",
					label = zeron.t("sd.threshold"),
					description = zeron.t("sd.threshold_description"),
				})
				return out
			end
			-- The tiers (Factory's tabs Light / Medium / Heavy task, as
			-- Zeron's segmented control), each with its model and reasoning.
			local Tiers = ui.component(function(): Node
				local tier = ui.use_state("light")
				return ui.column {
					w_full = true,
					SettingsUI.Row {
						label = zeron.t("sd.tier"),
						control = Segmented {
							value = tier,
							label = zeron.t("sd.tier"),
							options = {
								{ value = "light", label = zeron.t("sd.tier_light") },
								{ value = "medium", label = zeron.t("sd.tier_medium") },
								{ value = "heavy", label = zeron.t("sd.tier_heavy") },
							},
						},
					},
					ui.presence(function(): string
						return tier:get()
					end, function(t: string): Node
						return ui.column {
							w_full = true,
							SelectRow { key = `subagentModel.{t}`, label = zeron.t(`sd.tier_{t}_model`) },
							SelectRow { key = `subagentReasoning.{t}`, label = zeron.t("sd.reasoning") },
						}
					end, { w_full = true }),
				}
			end)

			return ui.presence(function(): string
				local now = rows:get()
				if now == nil then
					return if failed:get() then "failed" else "loading"
				end
				local key = { if now.imageGenerationModel then "ready\nimage" else "ready" }
				for _, o in ((now.compactionTokenLimitPerModel or {}).overrides or {}) :: { any } do
					table.insert(key, `{o.model}\0{o.label}`)
				end
				return table.concat(key, "\n")
			end, function(state: string): Node
				if state == "loading" or state == "failed" then
					return centred(SettingsUI.Page {
						title = zeron.t("sd.title"),
						if state == "failed"
							then EmptyState { icon = "danger-triangle", size = "sm", title = zeron.t("sd.failed") }
							else SettingsUI.Group { skeleton.Row { title = 140 }, skeleton.Row { title = 110 } },
					})
				end
				local general: { Node } = {
					select_row("modelId", function(): string?
						return if empty:get() then zeron.s("sd.no_models") else nil
					end),
					select_row("reasoningEffort"),
					select_row("interactionMode"),
					select_row("autonomyLevel"),
				}
				if string.sub(state, 1, 11) == "ready\nimage" then
					table.insert(general, select_row("imageGenerationModel", zeron.t("sd.imageGenerationModel_description")))
				end
				table.insert(general, SwitchRow { key = "enableOneHourAnthropicCaching", label = zeron.t("sd.caching"), description = zeron.t("sd.caching_description") })
				return centred(SettingsUI.Page {
					title = zeron.t("sd.title"),
					SettingsUI.Section {
						title = zeron.t("sd.general"),
						description = zeron.t("sd.general_description"),
						SettingsUI.Group(general :: any),
					},
					SettingsUI.Section {
						title = zeron.t("sd.spec"),
						description = zeron.t("sd.spec_description"),
						SettingsUI.Group {
							select_row("specModeModelId"),
							select_row("specModeReasoningEffort"),
							spec_dir_row {},
						},
					},
					SettingsUI.Section {
						title = zeron.t("sd.compaction"),
						description = zeron.t("sd.compaction_description"),
						SettingsUI.Group(compaction() :: any),
					},
					SettingsUI.Section {
						title = zeron.t("sd.subagents"),
						description = zeron.t("sd.subagents_description"),
						SettingsUI.Group {
							select_row("subagentAutonomyLevel"),
							Tiers {},
						},
					},
				})
			end, { w_full = true, items = "center" })
		end,
	}
end
