-- Daemon: the archive guard's plugin side (hook A1, findings 5.30 W3,
-- B27f; Factory's `Lft` R:878755 with `ZLo` R:874361 and `TOo`
-- R:845237, 5.30 Q10). Zeron hands a Droid chat's archive on as
-- `chat.droid_archive` (ui/screens/shell/droid_archive.luau); the proxy
-- reads Droid's managed worktrees afresh (`wt_archive_check`,
-- worktree_rules.rs `archive_guard`): the chat's session the last live one
-- of a managed worktree, the worktree delete dialog opens with reason
-- Archive, and Cancel archives nothing; otherwise the proxy has archived
-- it. The delete dialog (worktree_delete.luau) is mounted here, by the
-- title bar's actions, which every route builds, so it opens over any page.

return function(zeron, droid, parts)
	local Delete = require("./worktree_delete")(zeron, droid, parts)
	local asked = ui.shared("chat.droid_archive", nil :: any)
	zeron.place {
		at = "#titlebar-actions",
		after = function(): Node
			local now = asked:peek()
			local seen = if type(now) == "table" then now.n else nil
			ui.effect(function()
				local a = asked:get()
				if type(a) ~= "table" or a.n == seen or type(a.chat) ~= "string" then
					return
				end
				seen = a.n
				droid.worktrees.archive_check(a.chat):after(function(answer: any)
					if type(answer) == "table" and type(answer.held) == "table" then
						Delete.open({ path = answer.held.path, reason = "archive", sessions = answer.held.sessions, branch = answer.held.branch })
					end
				end, function(err: any)
					parts.fail(err)
				end)
			end)
			-- (Out of the actions' row: the dialog is a modal over the window.)
			return ui.div { id = "droid-worktree-delete", absolute = true, w = 0, h = 0, Delete.Dialog() }
		end,
	}
end
