-- Daemon's Droid plugin's "Set defaults for {mode} Mode" (plugins-builtin/
-- droid/mode_defaults.luau, B26h) under a chat's message box, nested and
-- handed its states as screens/chat/composer.luau nests and hands them:
-- the box with its hooks (`chat.composer`, `chat.composer.head`), Zeron's
-- composer with its model picker and the gear the composer fills for
-- Droid (hook M1, screens/chat/chat_modes `defaults`), and a plugin's asked
-- mode followed (`chat.mode_asked`). For the plugin's test
-- (src/plugins/droid/page_tests_b22.rs).
--
--   droid_mode_defaults_fixture.session   the chat ("" for a new one)
--   droid_mode_defaults_fixture.model     the chat's model ("harness/id")
--   droid_mode_defaults_fixture.plan      Plan mode (Spec)
--   droid_mode_defaults_fixture.effort, .access, .options
--                                         what a new chat took (`chat.mode_asked`)

local ds = require("@ds")
ds.setup()
local store = require("@app/screens/chat/store")
local AccessLevels = require("@app/screens/chat/access_levels")
local ChatModes = require("@app/screens/chat/chat_modes")

local EFFORT = { { value = "medium", label = "Medium" }, { value = "high", label = "High" } }
store.catalog:set {
	state = "ready",
	harnesses = {
		{ id = "acp.daemon-droid", label = "Droid", mark = "droid" } :: any,
		{ id = "acp.codex", label = "Codex", mark = "openai" } :: any,
	},
	models = {
		{ value = "acp.daemon-droid/opus", label = "Opus 5.5", harness = "acp.daemon-droid", efforts = EFFORT, effort = "high" },
		{ value = "acp.daemon-droid/haiku", label = "Haiku 5", harness = "acp.daemon-droid", efforts = EFFORT, effort = "high" },
		{ value = "acp.codex/gpt", label = "GPT", harness = "acp.codex", efforts = EFFORT, effort = "high" },
	},
}

local session = ui.shared("droid_mode_defaults_fixture.session", "c-open" :: string?)
local model = ui.shared("droid_mode_defaults_fixture.model", "acp.daemon-droid/opus" :: string?)
local effort = ui.shared("droid_mode_defaults_fixture.effort", "high" :: string?)
local access = ui.shared("droid_mode_defaults_fixture.access", "off" :: string?)
local options = ui.shared("droid_mode_defaults_fixture.options", {} :: { [string]: string })
local plan = ui.shared("droid_mode_defaults_fixture.plan", false)
local session_id = ui.computed(function(): string?
	local s = session:get()
	return if s == "" then nil else s
end)
local function new_chat(): boolean
	return session_id:get() == nil
end
ChatModes.follow(options, plan, model, new_chat, effort, access)
local modes_read = ChatModes.provide {
	options = options,
	new_chat = new_chat,
	model = function(): string?
		return model:get()
	end,
	harness = function(): string?
		return AccessLevels.harness_of(model:get())
	end,
	folder = function(): string?
		return "C:/work/app"
	end,
}

return ui.column {
	id = "root",
	w_full = true,
	h_full = true,
	theme = "zeron-dark",
	bg = "$zeron.window",
	justify = "center",
	px = "$space.4",
	ui.div {
		id = "chat-composer",
		hook = "chat.composer",
		provide = ChatModes.with({ session = session_id }, modes_read),
		w_full = true,
		max_w = 720,
		ui.div { hook = "chat.composer.head", w_full = true },
		ds.Composer {
			value = ui.state("droid_mode_defaults_fixture.draft", ""),
			expanded = true,
			menus_below = true,
			plan = plan,
			model = model,
			effort = effort,
			options = options,
			defaults = ChatModes.defaults(session_id, plan, options),
			harnesses = function(): { ds.Harness }
				return store.catalog:get().harnesses
			end,
			models = function(): { ds.Model }
				return store.catalog:get().models
			end,
		},
	},
}
