-- Daemon: Workstream settings (findings 5.26, B22d), Factory's dialog
-- (`lrc` R:559484, words `RFu` I:16318; its container R:1056245-1056510)
-- as a page in Zeron's Settings under "Daemon" (hook S1; the user,
-- 2026-11-18), drawn as Zeron draws its own pages (the user, 2026-11-18:
-- Factory's options in Zeron's form): the window's workstreams, one row
-- each leading to its page, as Providers leads to a provider's
-- (screens/settings/add_agent.luau `back`, `sub_page`); a workstream's page
-- has General's Name (Zeron's Name row, settings/profile.luau 759-771) and
-- Models' four fields (Zeron's Select rows, settings/general.luau 163-176),
-- each saved as it is picked and applied to the lead
-- (apps/zgx/src/plugins/droid/workstream_settings.rs). A failed save is a
-- toast and the field shows what is saved again, as Zeron's settings say
-- it (settings/projects.luau 296). No Usage (account-wide) and no PR
-- auto-fix yet (5.26 Q8). The leads' rows have "Settings" (Factory's
-- `missionSettings`, R:465540, R:634867), opening the page at its
-- workstream.
--
--   local ws = require("./workstream_settings")(zeron, droid, parts)
--   ws.open(chat)   Settings opened at that workstream

local SettingsUI = require("@ds/settings")
local TextField = require("@ds/text_field")
local Select = require("@ds/select")
local EmptyState = require("@ds/empty_state")
local Icon = require("@ds/icon")
local skeleton = require("@ds/skeleton")

local PAGE = "workstream_settings"
local FIELDS = { "orchestrator_model", "orchestrator_reasoning", "agent_model", "agent_reasoning" }
-- A Select in a Settings row (settings/general.luau 166): within the row's
-- control cap (`zeron.settings.control`, 240).
local SELECT_W = 200

return function(zeron, droid, parts)
	local M = {}
	local chosen = ui.state("droid.ws_settings.chosen", nil :: string?)
	local asked = ui.state("droid.ws_settings.asked", 0)

	function M.open(chat: string?)
		chosen:set(chat)
		asked:set(asked:peek() + 1)
		zeron.open({ settings = `droid-{PAGE}` })
	end

	-- A page under the list: where it stands, over its title, at a Settings
	-- page's measure, on the page area's middle (add_agent.luau 31-66).
	local function back(): Node
		local label = zeron.t("ws_settings.title")
		return ui.row {
			id = "droid-ws-back",
			self = "start",
			gap = "$space.1",
			items = "center",
			cursor = "pointer",
			role = "button",
			focusable = true,
			label = label,
			color = "$text.tertiary",
			hover = { color = "$text.primary" },
			on_click = function()
				chosen:set(nil)
			end,
			Icon { name = "alt-arrow-left", size = 14 },
			ui.text { label, literal = true, text_size = "$font.size.sm", line_height = "$font.line.sm" },
		}
	end
	local function centred(...: Node): Node
		-- (On the page area's middle, in a column centring it as Settings'
		-- shell centres its own pages, shell/settings.luau 466-471: the
		-- presences around a plugin's page are one-cell grids, where `self`
		-- doesn't move it.)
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

	-- A workstream's fields. `current` reads it as last listed (its choices
	-- follow the lead's model); a pick or a rename reloads the list.
	local Fields = ui.component(function(props: { chat: string, current: () -> any, reload: (done: (() -> ())?) -> () }): Node
		local first = props.current()
		local name = ui.use_state(first.title or "")
		local saving = ui.use_state(false)
		-- The name as saved: Factory's `B` (GPUI's harness/workstream_settings.rs
		-- 5-6): Enter or leaving the field saves it; an empty or unchanged
		-- name puts the field back. (A save on its way counts as saved: Enter
		-- then leaving the field asks once.)
		local saved = first.title or ""
		local function rename(text: string)
			local title = string.match(text, "^%s*(.-)%s*$") or ""
			if title == "" or title == saved then
				name:set(saved)
				return
			end
			local before = saved
			saved = title
			droid.workstream_settings.rename(props.chat, title):after(function()
				props.reload()
			end, function(err: any)
				saved = before
				name:set(before)
				parts.fail(err)
			end)
		end
		local rows: { Node } = {}
		for _, key in FIELDS do
			local value = ui.use_state(first.fields[key].value :: string?)
			-- What is saved, as listed again: the field shows it.
			ui.effect(function()
				local w = props.current()
				local now = if w then w.fields[key].value else nil
				if now ~= nil and now ~= value:peek() then
					value:set(now)
				end
			end)
			table.insert(rows, SettingsUI.Row {
				label = zeron.t(`ws_settings.{key}`),
				description = zeron.t(`ws_settings.{key}_description`),
				control = Select {
					id = `droid-ws-{key}`,
					value = value,
					name = zeron.t(`ws_settings.{key}`),
					w = SELECT_W,
					disabled = function(): boolean
						return saving:get()
					end,
					options = function(): { any }
						local w = props.current()
						local out = {}
						for _, c in (if w then w.fields[key].choices else {}) :: { any } do
							table.insert(out, { value = c.value, label = c.label })
						end
						return out
					end,
					on_change = function(v: any)
						if saving:peek() then
							return
						end
						local w = props.current()
						local before = if w then w.fields[key].value else nil
						saving:set(true)
						droid.workstream_settings.pick(props.chat, key, v):after(function()
							props.reload(function()
								saving:set(false)
							end)
						end, function(err: any)
							value:set(before)
							parts.fail(err)
							saving:set(false)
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
						description = zeron.t("ws_settings.name_description"),
						stacked = true,
						control = TextField {
							id = "droid-ws-name",
							value = name,
							name = zeron.t("ws_settings.name"),
							w_full = true,
							on_commit = rename,
						},
					},
				},
			},
			SettingsUI.Section {
				title = zeron.t("ws_settings.models"),
				SettingsUI.Group(rows :: any),
			},
		}
	end)

	zeron.page {
		id = PAGE,
		title = zeron.t("ws_settings.title"),
		icon = "settings",
		settings = "Daemon",
		build = function(): Node
			-- (Held while the page shows: the proxy keeps the leads known.)
			droid.workstreams()
			local list = ui.use_state(nil :: any)
			local failed = ui.use_state(false)
			local function reload(done: (() -> ())?)
				droid.workstream_settings.list():after(function(answer: any)
					failed:set(false)
					list:set(answer.workstreams or {})
					if done then
						done()
					end
				end, function(err: any)
					if list:peek() == nil then
						failed:set(true)
					end
					parts.fail(err)
					if done then
						done()
					end
				end)
			end
			ui.effect(function()
				asked:get()
				reload()
			end)
			local function find(chat: string?): any
				for _, w in (list:get() or {}) :: { any } do
					if w.chat == chat then
						return w
					end
				end
				return nil
			end
			-- Built again only as what it shows changes: a workstream's own
			-- page stays (its fields follow the list), so a save keeps the
			-- focus and what is typed.
			return ui.presence(function(): string
				local now = list:get()
				if now == nil then
					return if failed:get() then "failed" else "loading"
				end
				local pick = chosen:get()
				if pick and find(pick) then
					return `detail\n{pick}`
				end
				if #now == 0 then
					return "empty"
				end
				local key = { "list" }
				for _, w in now do
					table.insert(key, `{w.chat}\0{w.title or ""}`)
				end
				return table.concat(key, "\n")
			end, function(key: string): Node
				if key == "loading" or key == "failed" then
					return centred(SettingsUI.Page {
						title = zeron.t("ws_settings.title"),
						if key == "failed"
							then EmptyState { icon = "danger-triangle", size = "sm", title = zeron.t("ws_settings.unavailable") }
							else SettingsUI.Group { skeleton.Row { title = 140 }, skeleton.Row { title = 110 } },
					})
				end
				if key == "empty" then
					return centred(SettingsUI.Page {
						title = zeron.t("ws_settings.title"),
						EmptyState { icon = "list", size = "sm", title = zeron.t("workstreams.empty") },
					})
				end
				local pick = chosen:peek()
				local w = if pick then find(pick) else nil
				if w then
					local chat: string = w.chat
					return centred(back(), SettingsUI.Page {
						title = function(): string
							local now = find(chat)
							return (now and now.title) or zeron.s("workstreams.untitled")
						end,
						Fields {
							chat = chat,
							current = function(): any
								return find(chat)
							end,
							reload = reload,
						},
					})
				end
				local rows: { Node } = {}
				for _, row in list:peek() :: { any } do
					table.insert(rows, SettingsUI.Row {
						label = row.title or zeron.s("workstreams.untitled"),
						truncate = true,
						on_click = function()
							chosen:set(row.chat)
						end,
					})
				end
				return centred(SettingsUI.Page {
					title = zeron.t("ws_settings.title"),
					SettingsUI.Group(rows :: any),
				})
			end, { w_full = true, items = "center" })
		end,
	}

	-- "Settings" on the leads' rows, offered from launch (the sidebar's rows
	-- take a right click before any chat is open), each workstream row's
	-- `chat` (the watch held while the plugin runs).
	local rows = droid.workstreams()
	local offered = ""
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

	return M
end
