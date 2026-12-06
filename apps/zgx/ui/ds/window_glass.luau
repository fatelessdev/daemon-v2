-- Daemon: Settings → Appearance → Glass, three looks of the window. Frosted
-- and Opaque are Zeron's (`material.frosted` on and off); Clear is Daemon's:
-- Frosted's tint with the desktop behind it unblurred. Clear tells the host
-- to drop the window's glass (`window.glass_blur`, src/window_glass.rs), so
-- the compositor stops blurring behind it: with a video wallpaper playing on
-- niri, 12% GPU busy frosted against 7% clear and 8% on an empty workspace
-- (measured 2026-12-04). Opaque keeps Zeron's glass, as Zeron does.
-- `follow` is called by ds/material, so every window that loads the design
-- system tells its host from the start.

export type Mode = "frosted" | "clear" | "opaque"

local M = {}

-- Whether a see-through window asks the compositor to blur behind it. Kept
-- while Opaque is chosen, so going back to glass goes back to the same one.
M.blur = ui.persist("glass_blur", true)

-- The choice in Settings: drawn from `material.frosted` and `M.blur`.
M.mode = ui.state("glass_mode", "frosted" :: Mode)

function M.follow(material: { frosted: State<boolean> })
	local function now(): Mode
		if not material.frosted:get() then
			return "opaque"
		end
		return if M.blur:get() then "frosted" else "clear"
	end
	-- From what was kept, before the choice may write it back.
	M.mode:set(now())
	-- A choice made here sets Zeron's switch and Daemon's blur.
	ui.effect(function()
		local mode = M.mode:get()
		if mode == "opaque" then
			material.frosted:set(false)
		else
			material.frosted:set(true)
			M.blur:set(mode == "frosted")
		end
	end)
	-- A choice made elsewhere (setup's Frosted and Opaque) shows here.
	ui.effect(function()
		local mode = now()
		if M.mode:peek() ~= mode then
			M.mode:set(mode)
		end
	end)
	-- A plugin's copy of the design system isn't the window's and isn't let
	-- at the host's shared (as ds/material reads the system's transparency).
	local ok, told = pcall(ui.shared, "window.glass_blur", true)
	if not ok then
		return
	end
	ui.effect(function()
		told:set(not material.frosted:get() or M.blur:get())
	end)
end

return M
