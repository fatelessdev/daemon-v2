-- Daemon: an agent's own access levels in the access chip, in place of
-- Zeron's three modes: Droid's autonomy levels, as the Factory desktop
-- app's composer has them (`chat.chatComposerAutonomyMenuV3`, the
-- renderer's `_pa`): the chip names the level ("Medium Autonomy"), its menu
-- is "Autonomy level" over the four, each with what it allows and a check
-- on the current one. The host lists them (src/droid_autonomy.rs: each
-- level's wire value, the Zeron mode nearest it and that mode's icon; the
-- icon is Daemon's, Factory draws a meter of bars); the words are here.

local locale = require("@self/locale")

local M = {}

-- A level as the host lists it.
export type Level = { value: string, mode: string, icon: string }

-- Factory's words for each level (`chat.chatComposerAutonomyMenuV3.levels`).
local WORDS: { [string]: { label: string, description: string } } = {
	off = { label = "ds.composer.access.autonomy.off", description = "ds.composer.access.autonomy.off_hint" },
	low = { label = "ds.composer.access.autonomy.low", description = "ds.composer.access.autonomy.low_hint" },
	medium = { label = "ds.composer.access.autonomy.medium", description = "ds.composer.access.autonomy.medium_hint" },
	high = { label = "ds.composer.access.autonomy.high", description = "ds.composer.access.autonomy.high_hint" },
}

-- The chip's items for the levels, in the locale's words (made as they're
-- read, as Zeron's three are). A level with no words here is said by its
-- value.
function M.items(levels: { Level }): { any }
	local out = {}
	for _, level in levels do
		local words = WORDS[level.value]
		table.insert(out, {
			value = level.value,
			icon = level.icon,
			label = if words then locale.s(words.label) else level.value,
			description = if words then locale.s(words.description) else nil,
		})
	end
	return out
end

-- The menu's heading over them (`chat.chatComposerAutonomyMenuV3.heading`).
function M.heading(): string
	return locale.s("ds.composer.access.autonomy.heading")
end

return M
