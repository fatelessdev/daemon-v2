-- Daemon: a new chat's wallpaper behind open chats too (the GPUI app's
-- crates/ui/src/chat_wallpaper.rs, its "Wallpaper in chats" setting, on by
-- default as there). Daemon's own feature: stock Zeron and Factory draw the
-- art behind a new chat only.
--
-- The page (screens/shell/page) widens when its wallpaper shows with
-- `in_chat`; Settings → Appearance's new-chat section holds the switch.
--
--   chat_wallpaper.on        a state: whether the art stays behind an open
--                            chat (kept across launches, as Zeron keeps its
--                            appearance settings: screens/shell/appearance)
--   chat_wallpaper.in_chat(in_session, grouped)
--                            whether the page's wallpaper shows for an open
--                            chat now: the switch on, a chat open, and the
--                            page not split (in a split the page's card
--                            stands over the focused pane only, so the art
--                            would move from pane to pane as the focus does)
--
-- What it leaves to Zeron (the user's defaults, brief B10): the title bar's
-- look over the art (`art.showing`) stays a new chat's, a plugin's scene
-- follows the pointer only on a new chat (it holds still behind a chat),
-- and a plugin's page shows no art.

local M = {}

M.on = ui.persist("shell_wallpaper_in_chats", true)

function M.in_chat(in_session: () -> boolean, grouped: () -> boolean): boolean
	return M.on:get() and in_session() and not grouped()
end

return M
