-- Daemon: a page of Droid's defaults in Zeron's Settings under "Daemon"
-- (hook S1), shared by Session Defaults, Missions and Workstream Defaults
-- (findings 5.29, B26b-d). Each reads Droid's defaults as rows
-- (apps/zgx/src/plugins/droid/session_defaults.rs `page`) and saves a row
-- by Droid's request field as it is picked, drawn as Zeron draws its own
-- pages (settings/general.luau): Zeron's Select and Switch rows, a
-- skeleton while Droid answers, an empty state when it can't. A row
-- Droid's settings lock is disabled and says who manages it on its second
-- line (Factory's tooltip `O9o` R:833008). A failed save is a toast and
-- the row shows what is saved again, as Zeron's settings say it
-- (settings/projects.luau 296).
--
-- `page { id, title, failed, key?, build }`: `title` and `failed` are
-- string keys; `build(kit)` runs once as the page opens and gives back
-- `render(state)`, the page's sections. `key(rows)`, when given, adds to
-- the state the page is drawn again on (a row that comes or goes).

local SettingsUI = require("@ds/settings")
local Select = require("@ds/select")
local Switch = require("@ds/switch")
local EmptyState = require("@ds/empty_state")
local skeleton = require("@ds/skeleton")

-- A Select in a Settings row (settings/general.luau 166), as
-- workstream_settings.luau's.
local SELECT_W = 200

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

	return function(spec: { id: string, title: string, failed: string, key: ((any) -> string)?, build: (any) -> (string) -> { Node } })
		zeron.page {
			id = spec.id,
			title = zeron.t(spec.title),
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
				-- A row picked: saved, the page as Droid answers; a failed
				-- save puts the row back (`back`) and says so. `done`, when
				-- given, hears either.
				local function save(key: string, value: any, back: () -> (), done: (() -> ())?)
					droid.session_defaults.set(key, value):after(function(answer: any)
						shown(answer)
						if done then
							done()
						end
					end, function(err: any)
						back()
						parts.fail(err)
						if done then
							done()
						end
					end)
				end
				local function locked_words(key: string): string?
					local now = row(key)
					return if now and now.locked then now.locked else nil
				end

				-- One of Zeron's Select rows over a row of Droid's defaults
				-- (its label `sd.<key>` unless given).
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
							return locked_words(key)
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

				-- One of Zeron's Switch rows over an on-or-off row.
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
							return locked_words(key)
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

				local render = spec.build {
					row = row,
					save = save,
					shown = shown,
					empty = empty,
					locked_words = locked_words,
					SelectRow = SelectRow,
					SwitchRow = SwitchRow,
					SELECT_W = SELECT_W,
				}

				return ui.presence(function(): string
					local now = rows:get()
					if now == nil then
						return if failed:get() then "failed" else "loading"
					end
					return if spec.key then "ready\n" .. spec.key(now) else "ready"
				end, function(state: string): Node
					if state == "loading" or state == "failed" then
						return centred(SettingsUI.Page {
							title = zeron.t(spec.title),
							if state == "failed"
								then EmptyState { icon = "danger-triangle", size = "sm", title = zeron.t(spec.failed) }
								else SettingsUI.Group { skeleton.Row { title = 140 }, skeleton.Row { title = 110 } },
						})
					end
					local page: { any } = { title = zeron.t(spec.title) }
					for _, section in render(state) do
						table.insert(page, section)
					end
					return centred(SettingsUI.Page(page :: any))
				end, { w_full = true, items = "center" })
			end,
		}
	end
end
