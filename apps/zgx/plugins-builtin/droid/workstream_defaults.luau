-- Daemon: Settings › Workstream Defaults (findings 5.29, B26d; row 91),
-- the orchestrator compaction budget of Factory's page
-- (`missionDefaultsV2Section` R:1031454-1032056, words `s8u` I:6882) in
-- the frame of defaults_page.luau. As Factory's, a budget picked is a
-- draft: Discard and Save show while it differs from what is saved, Save
-- sends it (`orchestratorCompactionTokenLimit`, a number) and Discard
-- drops it. Save's working state is Zeron's button spinner, not
-- "Saving…" (ds/button.luau `busy`).

local SettingsUI = require("@ds/settings")
local Select = require("@ds/select")
local Button = require("@ds/button")

local KEY = "orchestratorCompactionTokenLimit"

return function(zeron, droid, parts)
	require("./defaults_page")(zeron, droid, parts) {
		id = "workstream_defaults",
		title = "wd.title",
		failed = "wd.failed",
		build = function(kit: any): (string) -> { Node }
			local function saved(): string?
				return (kit.row(KEY) or {}).value
			end
			local Budget = ui.component(function(): Node
				local draft = ui.use_state(saved())
				local saving = ui.use_state(false)
				-- What Droid has saved, once it answers a save.
				ui.effect(function()
					local now = saved()
					if now ~= nil and not saving:peek() then
						draft:set(now)
					end
				end)
				local function dirty(): boolean
					return draft:get() ~= saved()
				end
				return ui.column {
					w_full = true,
					gap = "$space.3",
					SettingsUI.Group {
						SettingsUI.Row {
							label = zeron.t("wd.budget"),
							description = zeron.t("wd.budget_description"),
							detail = function(): string?
								return kit.locked_words(KEY)
							end,
							disabled = function(): boolean
								return kit.locked_words(KEY) ~= nil or saving:get()
							end,
							control = Select {
								id = "droid-wd-budget",
								value = draft,
								name = zeron.t("wd.budget"),
								w = kit.SELECT_W,
								options = function(): { any }
									return (kit.row(KEY) or {}).choices or {}
								end,
							},
						},
					},
					ui.show(dirty, ui.row {
						w_full = true,
						justify = "end",
						gap = "$space.2",
						Button {
							zeron.s("wd.discard"),
							tone = "secondary",
							size = "sm",
							on_click = function()
								if not saving:peek() then
									draft:set(saved())
								end
							end,
						},
						Button {
							zeron.s("wd.save"),
							size = "sm",
							busy = saving,
							on_click = function()
								saving:set(true)
								kit.save(KEY, draft:peek(), function() end, function()
									saving:set(false)
								end)
							end,
						},
					}),
				}
			end)
			return function(): { Node }
				return { Budget {} }
			end
		end,
	}
end
