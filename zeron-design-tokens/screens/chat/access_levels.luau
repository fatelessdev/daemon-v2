-- Daemon: the access chip's own levels for an agent that has them (Droid's
-- autonomy, ds/composer_levels): a chat's, as the host sends them with it
-- (src/droid_autonomy.rs); a draft's, its model's agent's in the catalog.
-- A draft's access is said in the chip it shows: a Zeron mode on Droid's
-- chip is the level it maps to (the first nearest it: supervised Off,
-- edits Low, full High, as `Autonomy::of` maps them), a level on Zeron's
-- chip its nearest mode. A chat's own is the host's, in its own agent's
-- terms already.

local ds = require("@ds")
local store = require("@app/screens/chat/store")

type Level = ds.ComposerLevel

local M = {}

local MODES = { supervised = true, edits = true, full = true }

-- The levels an agent offers in place of Zeron's three (nil: Zeron's).
function M.of_harness(harness: string?): { Level }?
	if harness == nil then
		return nil
	end
	for _, h in store.catalog:get().harnesses do
		if h.id == harness then
			return (h :: any).access_levels
		end
	end
	return nil
end

-- The agent of a model pick (a picker value).
function M.harness_of(model: string?): string?
	if model == nil then
		return nil
	end
	for _, m in store.catalog:get().models do
		if m.value == model then
			return m.harness
		end
	end
	return nil
end

-- The Zeron mode nearest a value: a mode itself, else that of the level of
-- any listed agent it is.
local function mode_of(value: string): string?
	if MODES[value] then
		return value
	end
	for _, h in store.catalog:get().harnesses do
		for _, level in ((h :: any).access_levels or {}) :: { Level } do
			if level.value == value then
				return level.mode
			end
		end
	end
	return nil
end

-- What a draft's access says on the chip offering `levels` (nil: Zeron's).
function M.said(value: string?, levels: { Level }?): string?
	if value == nil then
		return nil
	end
	if levels == nil then
		return mode_of(value) or value
	end
	for _, level in levels do
		if level.value == value then
			return value
		end
	end
	local mode = mode_of(value)
	for _, level in levels do
		if level.mode == mode then
			return level.value
		end
	end
	return value
end

-- Keeps a draft's `access` in the terms of the chip it shows, while
-- `drafting()`, as `levels()` changes with its model.
function M.follow(access: State<string?>, levels: () -> { Level }?, drafting: () -> boolean)
	ui.effect(function()
		if not drafting() then
			return
		end
		local v = access:get()
		local want = M.said(v, levels())
		if want ~= v then
			access:set(want)
		end
	end)
end

return M
