--!strict
-- A workstream's Shared files tab, opened on something in it from elsewhere
-- in the lead's chat panel: a file (the Migration tab's document chips and
-- its prose's links into the folder, Factory's `onOpenFile`: `Mg.openPath`
-- and the Files tab, R:906817) or a folder (the Automations tab's "Open
-- skills", `R.openFolder(folderPath)` and `onShowFiles`, R:883897-883901).
-- The proxy moves the tab (`files_open_path`, `files_open_folder`,
-- apps/zgx/src/plugins/droid/files.rs), then the tab is opened, or brought
-- forward if it's open.
--
--   local Link = require("./files_link")(zeron, droid)
--   Link.KIND, Link.tab(panel)            the tab's kind; opened as the home's row opens it
--   local open = Link.opener(panel)       `panel` read where it can be: in a
--                                         `zeron.tab` builder, given to the view
--   open.path(workstream, path)           a file, or a folder, by its path in the folder
--   open.folder(workstream, folder)       a folder

return function(zeron: any, droid: any)
	local M = {}

	M.KIND = "droid-files"

	-- The tab opened in `panel` (a session's, `zeron.context("panel")`), or
	-- brought forward: one a chat, by its key.
	function M.tab(panel: any)
		local chat = panel.session
		panel.open_tab {
			kind = M.KIND,
			title = zeron.s("files.tab"),
			icon = "folder",
			data = { chat = chat, key = `{M.KIND}:{chat}` },
		}
	end

	local function failed(err: any)
		zeron.toast(if type(err) == "table" and err.message then tostring(err.message) else tostring(err))
	end

	-- (`panel` is `zeron.context("panel")` as the tab's builder read it: a
	-- view's own build runs outside the place, where it reads nil.)
	function M.opener(panel: any): { path: (workstream: string, path: string) -> (), folder: (workstream: string, folder: string) -> () }
		local function go(op: string, workstream: string, fields: { [string]: any })
			if panel == nil then
				return
			end
			droid.file(op, workstream, fields):after(function() end, failed)
			M.tab(panel)
		end
		return {
			path = function(workstream: string, path: string)
				go("open_path", workstream, { path = path })
			end,
			folder = function(workstream: string, folder: string)
				go("open_folder", workstream, { folder = folder })
			end,
		}
	end

	return M
end
