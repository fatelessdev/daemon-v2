-- Daemon: Settings › Missions (findings 5.29, B26d), Factory's page
-- (`zQo` R:1009447-1009920, words `o8u` I:6863-6880) in the frame of
-- defaults_page.luau: "Mission Defaults", the orchestrator's, the
-- workers' and the validators' model and reasoning, and the two switches,
-- each saved as it is picked as Factory saves them
-- (`missionOrchestratorModel`, `missionModelSettings.<field>`). The
-- validator's model nobody saved shows as the orchestrator's (5.29 Q4,
-- row 199; session_defaults.rs `missions`).

local SettingsUI = require("@ds/settings")

-- Each pair (model, reasoning), by Droid's request field and its words.
local PAIRS = {
	{ "missionOrchestratorModel", "orchestrator_model", "missionOrchestratorReasoningEffort", "orchestrator_reasoning" },
	{ "missionModelSettings.workerModel", "worker_model", "missionModelSettings.workerReasoningEffort", "worker_reasoning" },
	{ "missionModelSettings.validationWorkerModel", "validator_model", "missionModelSettings.validationWorkerReasoningEffort", "validator_reasoning" },
}

return function(zeron, droid, parts)
	require("./defaults_page")(zeron, droid, parts) {
		id = "mission_defaults",
		title = "md.title",
		failed = "md.failed",
		build = function(kit: any): (string) -> { Node }
			return function(): { Node }
				local rows: { Node } = {}
				for _, pair in PAIRS do
					table.insert(rows, kit.SelectRow { key = pair[1], label = zeron.t(`md.{pair[2]}`) })
					table.insert(rows, kit.SelectRow { key = pair[3], label = zeron.t(`md.{pair[4]}`) })
				end
				table.insert(rows, kit.SwitchRow {
					key = "missionModelSettings.skipScrutiny",
					label = zeron.t("md.skip_scrutiny"),
					description = zeron.t("md.skip_scrutiny_description"),
				})
				table.insert(rows, kit.SwitchRow {
					key = "missionModelSettings.skipUserTesting",
					label = zeron.t("md.skip_user_testing"),
					description = zeron.t("md.skip_user_testing_description"),
				})
				return {
					SettingsUI.Section {
						title = zeron.t("md.heading"),
						description = zeron.t("md.description"),
						SettingsUI.Group(rows :: any),
					},
				}
			end
		end,
	}
end
