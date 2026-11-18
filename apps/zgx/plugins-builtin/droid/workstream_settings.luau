-- Daemon: Workstream settings (findings 5.26, B22d), Factory's dialog
-- (`lrc` R:559484, words `RFu` I:16318) as a page in Zeron's Settings
-- under "Daemon" (hook S1; the user, 2026-11-18): the window's workstreams,
-- one row each; a row opens its General: Name ("Shown in the sidebar and
-- above the workstream.") and the four model fields, each saved as it is
-- picked and applied to the lead (apps/zgx/src/plugins/droid/
-- workstream_settings.rs). No Usage (account-wide) and no PR auto-fix yet
-- (5.26 Q8). The lead's row menu has "Settings" (Factory's `missionSettings`,
-- R:465540, R:634867), opening the page at its workstream.
--
--   local ws = require("./workstream_settings")(zeron, droid, parts)
--   ws.open(chat)   Settings opened at that workstream

local SettingsUI = require("@ds/settings")
local TextField = require("@ds/text_field")
local Dropdown = require("@ds/dropdown")
local Button = require("@ds/button")
local Text = require("@ds/text")
local EmptyState = require("@ds/empty_state")

local PAGE = "workstream_settings"
local FIELDS = { "orchestrator_model", "orchestrator_reasoning", "agent_model", "agent_reasoning" }

return function(zeron, droid, parts)
	local M = {}
	local chosen = ui.state("droid.ws_settings.chosen", nil :: string?)
	local asked = ui.state("droid.ws_settings.asked", 0)

	function M.open(chat: string?)
		chosen:set(chat)
		asked:set(asked:peek() + 1)
		zeron.open({ settings = `droid-{PAGE}` })
	end

	local Fields = ui.component(function(props: { w: any, reload: () -> () }): Node
		local w = props.w
		local name = ui.use_state(w.title or "")
		local rename_error = ui.use_state(nil :: string?)
		local models_error = ui.use_state(nil :: string?)
		local saving = ui.use_state(false)
		local function rename(text: string)
			local title = string.match(text, "^%s*(.-)%s*$") or ""
			if title == "" or title == w.title then
				return
			end
			rename_error:set(nil)
			droid.workstream_settings.rename(w.chat, title):after(props.reload, function(err: any)
				rename_error:set(parts.reason(err))
			end)
		end
		local rows: { Node } = {}
		for _, key in FIELDS do
			local f = w.fields[key]
			local value = ui.use_state(f.value :: string?)
			table.insert(rows, SettingsUI.Row {
				label = zeron.t(`ws_settings.{key}`),
				description = zeron.t(`ws_settings.{key}_description`),
				control = Dropdown {
					id = `droid-ws-{key}`,
					value = value,
					items = (function()
						local out = {}
						for _, c in f.choices do
							table.insert(out, { value = c.value, label = c.label })
						end
						return out
					end)(),
					search = false,
					on_choose = function(v: string)
						if saving:peek() then
							return
						end
						saving:set(true)
						models_error:set(nil)
						droid.workstream_settings.pick(w.chat, key, v):after(function()
							saving:set(false)
							props.reload()
						end, function(err: any)
							saving:set(false)
							models_error:set(parts.reason(err))
						end)
					end,
				},
			})
		end
		return ui.column {
			w_full = true,
			gap = "$space.4",
			SettingsUI.Section {
				title = zeron.t("ws_settings.general"),
				SettingsUI.Group {
					SettingsUI.Row {
						label = zeron.t("ws_settings.name"),
						description = function(): string
							return rename_error:get() or zeron.s("ws_settings.name_description")
						end,
						control = TextField {
							id = "droid-ws-name",
							value = name,
							name = zeron.t("ws_settings.name"),
							w = 260,
							on_commit = rename,
							on_focus_change = function(focused: boolean)
								if not focused then
									rename(name:peek())
								end
							end,
						},
					},
				},
			},
			SettingsUI.Section {
				title = zeron.t("ws_settings.models"),
				SettingsUI.Group(rows :: any),
				ui.show(function(): boolean
					return models_error:get() ~= nil
				end, Text { function(): string
					return models_error:get() or ""
				end, style = "caption", tone = "danger" }),
			},
		}
	end)

	zeron.page {
		id = PAGE,
		title = zeron.t("ws_settings.title"),
		icon = "settings",
		settings = "Daemon",
		build = function(): Node
			local list = ui.use_state(nil :: any)
			local function reload()
				droid.workstream_settings.list():after(function(answer: any)
					list:set(answer.workstreams or {})
				end, parts.fail)
			end
			ui.effect(function()
				asked:get()
				reload()
			end)
			return ui.presence(function(): string
				local now = list:get()
				if now == nil then
					return "loading"
				end
				local key = { chosen:get() or "" }
				for _, w in now do
					table.insert(key, `{w.chat}|{w.title or ""}|{w.fields.orchestrator_model.value}|{w.fields.orchestrator_reasoning.value}|{w.fields.agent_model.value}|{w.fields.agent_reasoning.value}`)
				end
				return table.concat(key, "\n")
			end, function(key: string): Node
				local now = list:peek()
				if now == nil then
					return ui.column {}
				end
				local pick = chosen:peek()
				for _, w in now do
					if w.chat == pick then
						return SettingsUI.Page {
							title = w.title or zeron.s("ws_settings.title"),
							description = zeron.t("ws_settings.title"),
							trail = Button {
								id = "droid-ws-back",
								size = "sm",
								tone = "secondary",
								on_click = function()
									chosen:set(nil)
								end,
								zeron.t("ws_settings.all"),
							},
							Fields { w = w, reload = reload },
						}
					end
				end
				if #now == 0 then
					return SettingsUI.Page {
						title = zeron.t("ws_settings.title"),
						EmptyState { icon = "list", title = zeron.t("workstreams.empty") },
					}
				end
				local rows: { Node } = {}
				for _, w in now do
					table.insert(rows, SettingsUI.Row {
						label = w.title or zeron.s("workstreams.untitled"),
						on_click = function()
							chosen:set(w.chat)
						end,
					})
				end
				return SettingsUI.Page {
					title = zeron.t("ws_settings.title"),
					SettingsUI.Group(rows :: any),
				}
			end, { w_full = true })
		end,
	}

	-- "Settings" on the leads' rows, offered as their chats are known (each
	-- workstream row's `chat`), as session_commands.luau offers its items.
	local offered = ""
	zeron.place {
		at = "hook:chat.transcript",
		after = function(): Node
			local rows = droid.workstreams()
			ui.effect(function()
				local chats: { string } = {}
				for _, w in (rows() or {}) :: { any } do
					if type(w.chat) == "string" then
						table.insert(chats, w.chat)
					end
				end
				table.sort(chats)
				local key = table.concat(chats, "\n")
				ui.after(0, function()
					if key == offered then
						return
					end
					offered = key
					zeron.menu {
						kind = "session",
						id = "workstream_settings",
						label = zeron.s("ws_settings.menu"),
						only = chats,
						run = function(context: any)
							if type(context) == "table" and type(context.id) == "string" then
								M.open(context.id)
							end
						end,
					}
				end)
			end)
			return ui.div {}
		end,
	}

	return M
end
