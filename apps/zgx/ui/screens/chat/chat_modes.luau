-- Daemon: the interaction modes a plugin adds to a new chat's access panel
-- (hook HM1, `chat.composer.modes` in ds/composer; the Droid plugin's
-- Mission, findings 5.27 section 5). A plugin can't write the composer's
-- states (a provided state reaches it read only), so it reads them where
-- it's placed and asks for a mode through a window shared it may write
-- ("compose"): `chat.mode_asked`, `{ option, value, model?, seq }` (`model`:
-- a model to pick first, a composer's value, "harness/id").
--
-- Mission is an interaction mode beside Spec (Plan here), as Factory's
-- composer has them (`interactionMode`, the mode menu R:335935-336060):
-- one at a time, so Mission on turns Plan off and Plan on turns Mission off.
--
--   chat_modes.provide(states)   what a plugin's mode reads, provided over
--                                the message box: the chat's options
--                                (`mode_options`), whether it's a new chat
--                                (`mode_new_chat`), its model (`mode_model`),
--                                its model's agent (`mode_harness`), its
--                                folder (`mode_folder`)
--   chat_modes.with(provided, read)  `provided` with those added
--   chat_modes.follow(options, plan, model, new_chat, effort?, access?)
--                                a plugin's ask applied to a new chat
--                                (Set defaults' Confirm, Q6, also asks
--                                `effort`, `access` and several `options`);
--                                Mission and Plan kept apart; and Mission
--                                off as a new chat is asked, as Factory's
--                                new session never recalls it (`czd`,
--                                R:846018-846021): on the new-chat page
--                                already shown (route's `new_again`: New
--                                chat, ⌘N), or over a plugin's page with the
--                                new chat under it (route's `new_over_page`)
--                                unless Mission was asked while that page
--                                showed: New Mission asks it over the
--                                Missions page before its move home, so it
--                                stays
--   chat_modes.recalled(field, value)
--                                what the new-chat page puts back of a
--                                choice it kept: all of it but Mission, as
--                                Factory's new session never recalls Mission
--                                (`czd`'s `recalledInteraction`,
--                                R:846018-846021); it is on only as New
--                                Mission or the switch asks it (`ke`,
--                                R:850483)
--   chat_modes.defaults(session, plan, options)
--                                the model picker's gear (hook M1) for
--                                Droid: asks the plugin through
--                                `chat.mode_defaults_asked`, `{ seq,
--                                session, mode }` ("normal", "spec" while
--                                Plan is on, "mission" while Mission is),
--                                as the composer's mode (R:833026)

local M = {}

local route = require("@app/screens/shell/route")

local asked = ui.shared("chat.mode_asked", nil :: any)
local defaults_asked = ui.shared("chat.mode_defaults_asked", nil :: any)
local DROID = "acp.daemon-droid"

function M.defaults(session: any, plan: State<boolean>, options: State<{ [string]: string }>): (harness: string) -> (() -> ())?
	return function(harness: string): (() -> ())?
		if harness ~= DROID then
			return nil
		end
		return function()
			local mode = if plan:peek() then "spec" elseif (options:peek() or {}).missionMode == "on" then "mission" else "normal"
			defaults_asked:set { seq = ((defaults_asked:peek() or {}).seq or 0) + 1, session = session:peek() or "", mode = mode }
		end
	end
end

-- The composer's states and what it knows, as the hook provides them.
export type States = {
	options: State<{ [string]: string }>,
	new_chat: () -> boolean,
	model: () -> string?,
	harness: () -> string?,
	folder: () -> string?,
}

function M.provide(s: States): { [string]: any }
	return {
		mode_options = s.options,
		mode_new_chat = ui.computed(s.new_chat),
		mode_model = ui.computed(s.model),
		mode_harness = ui.computed(s.harness),
		mode_folder = ui.computed(s.folder),
	}
end

function M.with(provided: { [string]: any }, read: { [string]: any }): { [string]: any }
	local out = table.clone(provided)
	for k, v in read do
		out[k] = v
	end
	return out
end

function M.recalled(field: string, value: any): any
	if field ~= "options" or type(value) ~= "table" or value.missionMode == nil then
		return value
	end
	local out = table.clone(value)
	out.missionMode = nil
	return out
end

function M.follow(options: State<{ [string]: string }>, plan: State<boolean>, model: State<string?>, new_chat: () -> boolean, effort: State<string?>?, access: State<string?>?)
	local function mission_off()
		local now = options:peek()
		local next = M.recalled("options", now)
		if new_chat() and next ~= now then
			options:set(next)
		end
	end
	-- Mission asked while a plugin's page showed (New Mission's order), since
	-- that page came up.
	local asked_over_page = false
	local on_page = route.current:peek().name == "plugin"
	ui.effect(function()
		local now = route.current:get().name == "plugin"
		if now and not on_page then
			asked_over_page = false
		end
		on_page = now
	end)
	local heard = route.new_again:peek()
	ui.effect(function()
		local n = route.new_again:get()
		if n == heard then
			return
		end
		heard = n
		mission_off()
	end)
	local heard_over = route.new_over_page:peek()
	ui.effect(function()
		local n = route.new_over_page:get()
		if n == heard_over then
			return
		end
		heard_over = n
		if not asked_over_page then
			mission_off()
		end
		asked_over_page = false
	end)
	local seen = (asked:peek() or {}).seq
	ui.effect(function()
		local a = asked:get()
		if type(a) ~= "table" or a.seq == seen then
			return
		end
		seen = a.seq
		if not new_chat() then
			return
		end
		local now = table.clone(options:peek() or {})
		if type(a.option) == "string" then
			now[a.option] = if type(a.value) == "string" and a.value ~= "" then a.value else nil
		end
		if type(a.options) == "table" then
			for key, value in a.options do
				now[key] = if type(value) == "string" and value ~= "" then value else nil
			end
		end
		ui.batch(function()
			if type(a.model) == "string" and a.model ~= model:peek() then
				model:set(a.model)
			end
			if effort and type(a.effort) == "string" then
				effort:set(a.effort)
			end
			if access and type(a.access) == "string" then
				access:set(a.access)
			end
			options:set(now)
			if a.option == "missionMode" and now.missionMode == "on" then
				plan:set(false)
				asked_over_page = route.current:peek().name == "plugin"
			end
		end)
	end)
	-- Plan on: Mission off.
	ui.effect(function()
		if plan:get() and (options:peek() or {}).missionMode == "on" then
			local now = table.clone(options:peek())
			now.missionMode = nil
			options:set(now)
		end
	end)
end

return M
