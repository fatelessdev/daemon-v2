-- Daemon's Droid plugin's Mission mode (plugins-builtin/droid/
-- mission_mode.luau) in a new chat's message box, nested and handed its
-- states as screens/chat/composer.luau nests and hands them (and follows a
-- plugin's asked mode, screens/chat/chat_modes): the dock, the
-- box with its hooks (`chat.composer`, `chat.composer.head`), Zeron's
-- composer with the access chip, Droid's autonomy levels (the catalog's,
-- AccessLevels), Plan and what the modes hook (`chat.composer.modes`)
-- provides. Above it, the chat's transcript; in its place, when the route
-- says so, the Missions page as the page area draws one (the host plays
-- `zeron.open`: a test moves the route). For the plugin's tests
-- (src/plugins/droid/page_tests_b24.rs).
--
--   droid_mission_mode_fixture.options   the chat's options (`missionMode`)
--   droid_mission_mode_fixture.plan      Plan mode
--   droid_mission_mode_fixture.folder    the folder a new chat starts in
--   droid_mission_mode_fixture.model     the chat's model ("harness/id")
--   droid_mission_mode_fixture.route     "chat" (a new chat) or "missions"
--   droid_mission_mode_fixture.messages  the chat's transcript

local ds = require("@ds")
ds.setup()
local store = require("@app/screens/chat/store")
local AccessLevels = require("@app/screens/chat/access_levels")
local ChatModes = require("@app/screens/chat/chat_modes")
-- (The transcript, which shows a message in the words a plugin gives it,
-- `chat.prompt_lines`.)
local T = require("@ds/transcript")

local EFFORT = { { value = "medium", label = "Medium" }, { value = "high", label = "High" } }
-- (Droid's levels as the host lists them, src/droid_autonomy.rs.)
local LEVELS = {
	{ value = "off", mode = "supervised", icon = "access-supervised" },
	{ value = "low", mode = "edits", icon = "access-edits" },
	{ value = "medium", mode = "edits", icon = "access-edits" },
	{ value = "high", mode = "full", icon = "access-full" },
}
store.catalog:set {
	state = "ready",
	harnesses = {
		{ id = "acp.daemon-droid", label = "Droid", mark = "droid", access_levels = LEVELS } :: any,
		{ id = "acp.codex", label = "Codex", mark = "openai" } :: any,
	},
	models = {
		{ value = "acp.daemon-droid/opus", label = "Opus 5.5", harness = "acp.daemon-droid", efforts = EFFORT, effort = "high" },
		{ value = "acp.daemon-droid/sonnet", label = "Sonnet 5", harness = "acp.daemon-droid", efforts = EFFORT, effort = "high" },
		{ value = "acp.codex/gpt", label = "GPT", harness = "acp.codex", efforts = EFFORT, effort = "high" },
	},
}

local model = ui.shared("droid_mission_mode_fixture.model", "acp.daemon-droid/opus" :: string?)
local route = ui.shared("droid_mission_mode_fixture.route", "chat")
local messages = ui.shared("droid_mission_mode_fixture.messages", {} :: { any })
local effort = ui.state("droid_mission_mode_fixture.effort", "high" :: string?)
local options = ui.shared("droid_mission_mode_fixture.options", {} :: { [string]: string })
local access = ui.state("droid_mission_mode_fixture.access", "high" :: string?)
local plan = ui.shared("droid_mission_mode_fixture.plan", false)
local folder = ui.shared("droid_mission_mode_fixture.folder", "C:/work/app")
local function new_chat(): boolean
	return true
end
ChatModes.follow(options, plan, model, new_chat)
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
		return folder:get()
	end,
}

local function chat(): Node
	return ui.column {
		w_full = true,
		h_full = true,
		relative = true,
		ui.column {
			id = "chat-transcript",
			absolute = true,
			left = 0,
			right = 0,
			top = 0,
			h = 360,
			T.Transcript { messages = messages },
		},
		ui.column {
			id = "chat-composer-dock",
			absolute = true,
			left = 0,
			right = 0,
			top = "50%",
			px = "$space.4",
			justify = "center",
			ui.div {
				id = "chat-composer",
				hook = "chat.composer",
				-- (A new chat: no session.)
				provide = ChatModes.with({ session = nil }, modes_read),
				w_full = true,
				max_w = 720,
				ui.div { hook = "chat.composer.head", w_full = true },
				ds.Composer {
					value = ui.state("droid_mission_mode_fixture.draft", ""),
					expanded = true,
					menus_below = true,
					access = access,
					access_levels = function(): { ds.ComposerLevel }?
						return AccessLevels.of_harness(AccessLevels.harness_of(model:get()))
					end,
					plan = plan,
					model = model,
					effort = effort,
					options = options,
					harnesses = function(): { ds.Harness }
						return store.catalog:get().harnesses
					end,
					models = function(): { ds.Model }
						return store.catalog:get().models
					end,
				},
			},
		},
	}
end

-- The Missions page in its page's place, as droid_missions_fixture.luau.
local function missions(): Node
	return ui.column {
		w_full = true,
		h_full = true,
		provide = { page = { id = "missions", title = "Mission Control" } },
		ui.column { id = "slot", class = "plugin-page plugin-droid", w_full = true, h_full = true, ui.text { "placeholder" } },
	}
end

return ui.column {
	id = "root",
	w_full = true,
	h_full = true,
	theme = "zeron-dark",
	bg = "$zeron.window",
	ui.presence(function(): string
		return route:get()
	end, function(at: string): Node
		return if at == "missions" then missions() else chat()
	end),
}
