-- Daemon: Settings › Custom Models (findings 5.29, B26e), Factory's page
-- (`ZFo` R:951825-952060, rows `Fyu`, the remove dialog `Nyu`, words
-- `zku` I:5750, `Hku`, `$ku`) as a page in Zeron's Settings under "Daemon"
-- (hook S1), drawn as Zeron draws its own pages (settings/general.luau):
-- "Custom Models · N" over Droid's custom models, each a Settings row
-- (its name, its provider and "Invalid" beside it, `model · baseUrl ·
-- key` under it) with Remove, which asks first in Zeron's dialog. The
-- states are Factory's: Droid's failure, a skeleton while it answers,
-- "Update and restart Droid…" for a Droid with no revision, "No custom
-- models yet…". A failed removal is a toast (`n(Nxt(…))`) and the dialog
-- closes either way. Rows come from apps/zgx/src/plugins/droid/
-- custom_models.rs; Add Model and Edit come with the editor (B26f).

local SettingsUI = require("@ds/settings")
local Button = require("@ds/button")
local Dialog = require("@ds/dialog").Dialog
local EmptyState = require("@ds/empty_state")
local skeleton = require("@ds/skeleton")
local Badge = require("@ds/badge").Badge

local PAGE = "custom_models"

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
		title = zeron.t("cm.title"),
		icon = "settings",
		settings = "Daemon",
		build = function(): Node
			local list = ui.use_state(nil :: any)
			local failed = ui.use_state(nil :: string?)
			ui.effect(function()
				droid.custom_models.list():after(function(answer: any)
					failed:set(nil)
					list:set(answer)
				end, function(err: any)
					failed:set(tostring(err))
				end)
			end)
			-- The row Remove asked about (`Nyu`'s `pendingDelete`).
			local pending = ui.use_state(nil :: any)
			local open = ui.use_state(false)
			local removing = ui.use_state(false)
			local function remove()
				local row, now = pending:peek(), list:peek()
				if row == nil or now == nil or removing:peek() then
					return
				end
				removing:set(true)
				-- Either way the dialog closes (`finally g(void 0)`).
				local function done()
					removing:set(false)
					open:set(false)
					pending:set(nil)
				end
				droid.custom_models.remove(row.index, row.model, now.revision):after(function(answer: any)
					done()
					list:set(answer)
				end, function(err: any)
					done()
					parts.fail(err)
				end)
			end

			local function model_row(row: any): Node
				return SettingsUI.Row {
					label = row.name,
					truncate = true,
					badge = ui.row {
						gap = "$space.1",
						items = "center",
						Badge { row.provider, size = "sm" },
						if row.invalid then Badge { zeron.s("cm.invalid"), tone = "danger", size = "sm" } else nil,
					},
					description = row.meta,
					detail = if row.invalid then zeron.t("cm.invalid_tooltip") else nil,
					control = Button {
						zeron.s("cm.remove"),
						tone = "secondary",
						size = "sm",
						label = zeron.s("cm.remove_label", { name = row.name }),
						disabled = removing,
						on_click = function()
							pending:set(row)
							open:set(true)
						end,
					},
				}
			end

			local page = ui.presence(function(): string
				local now = list:get()
				if now == nil then
					return if failed:get() then "failed" else "loading"
				end
				local key = { if now.revision == nil then "old" else "ready" }
				for _, m in (now.models or {}) :: { any } do
					table.insert(key, `{m.index}\0{m.name}\0{m.meta}`)
				end
				return table.concat(key, "\n")
			end, function(state: string): Node
				local now = list:peek()
				local body: { Node } = {}
				if state == "failed" then
					table.insert(body, EmptyState { icon = "danger-triangle", size = "sm", title = failed:peek() or zeron.s("cm.failed") })
				elseif state == "loading" then
					table.insert(body, SettingsUI.Group { skeleton.Row { title = 140 }, skeleton.Row { title = 110 } })
				else
					if now.revision == nil then
						table.insert(body, ui.text { zeron.t("cm.old_droid"), color = "$text.secondary" })
					end
					if #(now.models or {}) == 0 then
						table.insert(body, EmptyState { icon = "widget", size = "sm", title = zeron.t("cm.empty") })
					else
						local rows: { Node } = {}
						for _, m in now.models :: { any } do
							table.insert(rows, model_row(m))
						end
						table.insert(body, SettingsUI.Group(rows :: any))
					end
				end
				return centred(SettingsUI.Page {
					title = zeron.t("cm.title"),
					SettingsUI.Section {
						title = zeron.s("cm.title_count", { total = if now then #(now.models or {}) else 0 }),
						description = zeron.t("cm.description"),
						table.unpack(body),
					},
				})
			end, { w_full = true, items = "center" })

			return ui.column {
				w_full = true,
				page,
				Dialog {
					open = open,
					title = zeron.t("cm.remove_title"),
					body = function(): string
						local row = pending:get()
						return zeron.s("cm.remove_body", { name = if row then row.name else "" })
					end,
					tone = "danger",
					cancel = zeron.t("cm.cancel"),
					confirm = {
						label = zeron.t("cm.remove_confirm"),
						keep_open = true,
						busy = function(): boolean
							return removing:get()
						end,
						on_click = remove,
					},
				},
			}
		end,
	}
end
