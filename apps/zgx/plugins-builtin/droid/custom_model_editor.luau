-- Daemon: the Custom Models editor (findings 5.29, B26f), Factory's modal
-- (`dEc`/`phn` R:609486, the provider-change confirm `cEc`) as a Settings
-- sub page of Custom Models (5.29 Q7; as Providers leads to a provider's,
-- screens/settings/add_agent.luau `back`). The proxy keeps the editor
-- (apps/zgx/src/plugins/droid/custom_model_editor.rs) and answers each
-- change with what to draw: `items` in order (a field, a note, "Advanced
-- options", a stored secret), the JSON mode's text and words, the confirm,
-- the first problem once Save was asked, Droid's refusal. This file only
-- draws them in Zeron's controls: Select rows, text fields (a key's
-- hidden), a text area for JSON, Zeron's segmented control for Form and
-- JSON, Cancel and the save button (its spinner, not "Saving...").
--
--   local E = require("./custom_model_editor")(zeron, droid, parts)
--   E.Editor { view = state, ask = function(change) end, saving = state,
--     save = function() end, close = function() end }

local SettingsUI = require("@ds/settings")
local Select = require("@ds/select")
local Button = require("@ds/button")
local TextField = require("@ds/text_field")
local TextArea = require("@ds/text_area")
local Segmented = require("@ds/segmented")
local Icon = require("@ds/icon")

local FIELD_W = 260

return function(zeron, droid, parts)
	local M = {}

	local function quiet(text: any): Node
		return ui.text { text, literal = true, text_size = "$font.size.sm", line_height = "$font.line.sm", color = "$text.secondary" }
	end
	local function danger(text: any): Node
		return ui.text { text, literal = true, text_size = "$font.size.sm", line_height = "$font.line.sm", color = "$danger" }
	end

	-- A text, number or key field: what is typed is sent as it changes.
	local TextRow = ui.component(function(props: { item: any, ask: (any) -> (), now: () -> any }): Node
		local item = props.item
		local value = ui.use_state(item.value or "")
		local sent = item.value or ""
		ui.effect(function()
			local v = value:get()
			if v ~= sent then
				sent = v
				props.ask({ field = item.id, value = v })
			end
		end)
		local suggestions = item.suggestions or {}
		return SettingsUI.Row {
			label = item.label,
			description = item.helper,
			stacked = true,
			control = ui.column {
				w_full = true,
				gap = "$space.2",
				TextField {
					value = value,
					name = item.label,
					placeholder = item.placeholder,
					password = item.type == "secret",
					inputmode = if item.type == "number" then "numeric" else nil,
					error = function(): string?
						return (props.now() or {}).error
					end,
					w_full = true,
				},
				if #suggestions > 0
					then ui.row {
						w_full = true,
						wrap = true,
						gap = "$space.1",
						table.unpack((function(): { Node }
							local out = {}
							for _, m in suggestions :: { string } do
								table.insert(out, Button {
									m,
									tone = "ghost",
									size = "xs",
									on_click = function()
										value:set(m)
									end,
								})
							end
							return out
						end)()),
					}
					else nil,
			},
		}
	end)

	-- A choice: the provider and the authentication are their own changes.
	local ChoiceRow = ui.component(function(props: { item: any, ask: (any) -> () }): Node
		local item = props.item
		local value = ui.use_state(item.value)
		return SettingsUI.Row {
			label = item.label,
			description = item.helper,
			control = Select {
				id = `droid-cm-{item.id}`,
				value = value,
				name = item.label,
				w = FIELD_W,
				options = item.options or {},
				on_change = function(v: any)
					if item.id == "preset" then
						props.ask({ preset = v })
					elseif item.id == "authentication" then
						props.ask({ auth = v })
					else
						props.ask({ field = item.id, value = v })
					end
				end,
			},
		}
	end)

	-- Custom headers (`KeyValue`): a name and a value a row, Remove, and
	-- "Add entry"; every change sends the rows.
	local HeadersRow = ui.component(function(props: { item: any, ask: (any) -> () }): Node
		local item = props.item
		local rows = ui.use_state((item.entries or {}) :: { any })
		local function send(next: { any })
			rows:set(next)
			props.ask({ headers = next })
		end
		local Entry = ui.component(function(p: { i: number }): Node
			local entry = (rows:peek() :: { any })[p.i] or { "", "" }
			local name = ui.use_state(entry[1] or "")
			local val = ui.use_state(entry[2] or "")
			ui.effect(function()
				local n, v = name:get(), val:get()
				local now = table.clone(rows:peek() :: { any })
				local at = now[p.i]
				if at and (at[1] ~= n or at[2] ~= v) then
					now[p.i] = { n, v }
					send(now)
				end
			end)
			return ui.row {
				w_full = true,
				gap = "$space.2",
				items = "center",
				TextField { value = name, name = zeron.s("cm.header_name"), placeholder = zeron.s("cm.header_name"), grow = 1 },
				TextField { value = val, name = zeron.s("cm.header_value"), placeholder = zeron.s("cm.header_value"), grow = 1 },
				Button {
					zeron.s("cm.remove"),
					tone = "ghost",
					size = "sm",
					on_click = function()
						local now = table.clone(rows:peek() :: { any })
						table.remove(now, p.i)
						send(now)
					end,
				},
			}
		end)
		return SettingsUI.Row {
			label = item.label,
			description = item.helper,
			stacked = true,
			control = ui.column {
				w_full = true,
				gap = "$space.2",
				ui.presence(function(): string
					return tostring(#(rows:get() :: { any }))
				end, function(): Node
					local out: { Node } = {}
					for i in rows:peek() :: { any } do
						table.insert(out, Entry { i = i })
					end
					return ui.column { w_full = true, gap = "$space.2", table.unpack(out) }
				end, { w_full = true }),
				ui.row {
					Button {
						zeron.s("cm.add_entry"),
						tone = "secondary",
						size = "sm",
						on_click = function()
							local now = table.clone(rows:peek() :: { any })
							table.insert(now, { "", "" })
							rows:set(now)
						end,
					},
				},
			},
		}
	end)

	-- A JSON object field (extra arguments) or the whole configuration.
	local JsonBox = ui.component(function(props: { text: string, send: (string) -> (), name: any, rows: number }): Node
		local value = ui.use_state(props.text)
		local sent = props.text
		ui.effect(function()
			local v = value:get()
			if v ~= sent then
				sent = v
				props.send(v)
			end
		end)
		return TextArea { value = value, name = props.name, mono = true, rows = props.rows, max_rows = 24, w_full = true }
	end)

	local function item_node(item: any, ask: (any) -> (), now: () -> any): Node
		if item.kind == "note" then
			return ui.row { px = SettingsUI.inset(), py = "$space.1", quiet(item.text) }
		elseif item.kind == "advanced" then
			return ui.row {
				px = SettingsUI.inset(),
				py = "$space.2",
				Button {
					zeron.s("cm.advanced"),
					Icon { name = if item.open then "alt-arrow-down" else "alt-arrow-right", size = 14 },
					tone = "ghost",
					size = "sm",
					on_click = function()
						ask({ advanced = not item.open })
					end,
				},
			}
		elseif item.kind == "secret" then
			return SettingsUI.Row {
				label = item.text,
				control = Button {
					item.action,
					tone = "secondary",
					size = "sm",
					on_click = function()
						ask({ remove_secret = item.path })
					end,
				},
			}
		elseif item.type == "choice" then
			return ChoiceRow { item = item, ask = ask }
		elseif item.type == "headers" then
			return HeadersRow { item = item, ask = ask }
		elseif item.type == "json" then
			return SettingsUI.Row {
				label = item.label,
				description = item.helper,
				stacked = true,
				control = JsonBox {
					text = item.value or "",
					name = item.label,
					rows = 4,
					send = function(v: string)
						ask({ field = item.id, value = v })
					end,
				},
			}
		end
		return TextRow { item = item, ask = ask, now = now }
	end

	-- The editor's page. `view` holds the proxy's answer; `ask(change)`
	-- sends one change; `save` and `close` leave by Save and Cancel (or the
	-- crumb back to the list).
	M.Editor = ui.component(function(props: { view: State<any>, ask: (any) -> (), save: () -> (), close: () -> (), saving: State<boolean> }): Node
		local view = props.view
		local function now(): any
			return view:get() or {}
		end
		local mode = ui.use_state((now().mode or "form") :: string)
		ui.effect(function()
			local m = mode:get()
			if m ~= (view:peek() or {}).mode then
				props.ask({ mode = m })
			end
		end)
		ui.effect(function()
			local m = now().mode
			if m and m ~= mode:peek() then
				mode:set(m)
			end
		end)
		-- What the body is drawn again on: a structural change (a provider,
		-- an authentication, Advanced, the fields there are), not each key.
		local formats = 0
		local function shape(): string
			local v = now()
			local key = { v.mode or "", if v.confirm then "confirm" else "", tostring(formats) }
			for _, item in (v.items or {}) :: { any } do
				table.insert(key, `{item.kind}:{item.id or item.text or ""}:{if item.id == "preset" or item.id == "authentication" or item.id == "provider" then item.value else ""}:{item.open == true}:{#(item.suggestions or {})}`)
			end
			return table.concat(key, "\n")
		end
		local function item_now(id: string): () -> any
			return function(): any
				for _, item in (now().items or {}) :: { any } do
					if item.id == id then
						return item
					end
				end
				return {}
			end
		end
		local body = ui.presence(shape, function(): Node
			local v = view:peek() or {}
			if v.confirm then
				local c = v.confirm
				return SettingsUI.Group {
					ui.column {
						w_full = true,
						px = SettingsUI.inset(),
						py = "$space.3",
						gap = "$space.2",
						ui.text { c.title, literal = true, weight = "$font.weight.medium" },
						quiet(c.endpoint),
						quiet(c.format),
						quiet(zeron.t("cm.change_retained")),
						if c.bearer then quiet(zeron.t("cm.change_bearer")) else nil,
						ui.row {
							w_full = true,
							justify = "end",
							gap = "$space.2",
							Button {
								zeron.s("cm.keep_provider"),
								tone = "secondary",
								size = "sm",
								on_click = function()
									props.ask({ confirm = false })
								end,
							},
							Button {
								zeron.s("cm.change_provider"),
								size = "sm",
								on_click = function()
									props.ask({ confirm = true })
								end,
							},
						},
					},
				}
			end
			if v.mode == "json" then
				return ui.column {
					w_full = true,
					gap = "$space.2",
					ui.row {
						w_full = true,
						items = "center",
						ui.text { zeron.t("cm.json_title"), weight = "$font.weight.medium", grow = 1 },
						Button {
							zeron.s("cm.format"),
							tone = "ghost",
							size = "sm",
							on_click = function()
								formats += 1
								props.ask({ format = true })
							end,
						},
					},
					JsonBox {
						text = v.json or "",
						name = zeron.t("cm.json_title"),
						rows = 14,
						send = function(text: string)
							props.ask({ json = text })
						end,
					},
					quiet(function(): string
						return now().json_hint or ""
					end),
					if v.json_note then quiet(v.json_note) else nil,
				}
			end
			local rows: { Node } = {}
			for _, item in (v.items or {}) :: { any } do
				if item.kind ~= "secret" then
					table.insert(rows, item_node(item, props.ask, item_now(item.id or "")))
				end
			end
			local out: { Node } = { SettingsUI.Group(rows :: any) }
			for _, item in (v.items or {}) :: { any } do
				if item.kind == "secret" then
					table.insert(out, SettingsUI.Group { item_node(item, props.ask, item_now("")) })
				end
			end
			return ui.column { w_full = true, gap = "$space.3", table.unpack(out) }
		end, { w_full = true })

		return ui.column {
			w_full = true,
			gap = "$space.3",
			SettingsUI.Section {
				description = zeron.t("cm.editor_description"),
				trail = Segmented {
					value = mode,
					label = zeron.t("cm.mode"),
					-- (Form while the configuration can't be edited there:
					-- the proxy keeps JSON, and the control follows it.)
					options = {
						{ value = "form", label = zeron.s("cm.form") },
						{ value = "json", label = zeron.s("cm.json") },
					},
				},
				body,
			},
			-- The first problem once Save was asked, and Droid's refusal.
			ui.show(function(): boolean
				return now().problem ~= nil
			end, danger(function(): string
				return now().problem or ""
			end)),
			ui.show(function(): boolean
				return now().save_error ~= nil
			end, danger(function(): string
				return now().save_error or ""
			end)),
			ui.row {
				w_full = true,
				justify = "end",
				gap = "$space.2",
				Button {
					zeron.s("cm.cancel"),
					tone = "secondary",
					size = "sm",
					on_click = props.close,
				},
				Button {
					(view:peek() or {}).save or zeron.s("cm.add_model"),
					id = "droid-cm-save",
					size = "sm",
					busy = props.saving,
					on_click = props.save,
				},
			},
		}
	end)

	return M
end
