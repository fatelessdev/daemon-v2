-- Daemon: the worktree delete dialog (findings 5.30 W2/W3, B27e), Factory's
-- `okc` (R:629830, words `CUu` I:17300) as its caller `fef` (R:1055089)
-- drives it: asked for a worktree from Settings › Worktrees' "Managed
-- worktrees" (reason Delete) or by archiving its last live chat (reason
-- Archive, B27f). It inspects the worktree as it opens
-- (`daemon.inspect_worktree_deletion`) and shows, in `okc`'s order: the
-- first line (Archive's, or how many sessions go with it), the work it
-- holds, a failed check, "Checking current git status...", stale origin
-- refs, the path, the branch with "Delete local branch" and, while known,
-- "Delete origin branch" beside the PR's state (both off at first, `pNe`;
-- 5.30 Q9: checkboxes). Delete worktree (off while inspecting) closes at
-- once and sends `cleanup_worktree`, forced once inspected (`ve`); the path
-- is "Deleting…" until Droid answers, then Factory's toast (`ee`, I:3593),
-- and Daemon's chats for the sessions Droid archived are archived
-- (worktrees.rs `after_cleanup`). One dialog for the window, mounted by
-- archive_guard.luau: `open` asks.

local Dialog = require("@ds/dialog").Dialog
local Checkbox = require("@ds/checkbox")
local Badge = require("@ds/badge").Badge
local DiffStat = require("@ds/badge").DiffStat
local Icon = require("@ds/icon")

local PR = {
	open = { icon = "pull-request", word = "wt.del.pr_open" },
	merged = { icon = "git-merge", word = "wt.del.pr_merged" },
	closed = { icon = "pull-request-closed", word = "wt.del.pr_closed" },
}

return function(zeron, droid, parts)
	local M = {}
	-- What was asked: `{ path, reason = "delete" | "archive", sessions?,
	-- branch? }` (`k4e`).
	local target = ui.state("droid.wt_delete.target", nil :: any)
	local open = ui.state("droid.wt_delete.open", false)
	-- The paths being deleted (`T4e`), and a count that moves as each
	-- deletion ends, for the lists that show them.
	M.deleting = ui.state("droid.wt_delete.deleting", {} :: { [string]: boolean })
	M.done = ui.state("droid.wt_delete.done", 0)

	-- (`fef`'s `x`: a path already being deleted opens nothing.)
	function M.open(asked: any)
		if M.deleting:peek()[asked.path] then
			return
		end
		target:set(asked)
		open:set(true)
	end
	local function deleting(path: string, on: boolean)
		local now = table.clone(M.deleting:peek())
		now[path] = if on then true else nil
		M.deleting:set(now)
	end

	local function line(text: any, tone: string?): Node
		return ui.text {
			text,
			literal = true,
			text_size = "$font.size.sm",
			line_height = "$font.line.sm",
			color = tone or "$text.primary",
			wrap = true,
		}
	end
	local function warned(...: Node): Node
		return ui.row {
			gap = "$space.2",
			items = "start",
			ui.div { color = "$zeron.tone.warning.ink", pt = 2, Icon { name = "danger-triangle", size = 14 } },
			ui.column { gap = "$space.1", grow = 1, min_w = 0, ... },
		}
	end

	function M.Dialog(): Node
		return ui.component(function(): Node
			-- What `inspect_worktree_deletion` found (`L`), and how it went.
			local found = ui.use_state(nil :: any)
			local inspecting = ui.use_state(false)
			local failed = ui.use_state(false)
			local delete_local = ui.use_state(false)
			local delete_remote = ui.use_state(false)
			ui.effect(function()
				local t = target:get()
				if not open:get() or t == nil then
					return
				end
				found:set(nil)
				failed:set(false)
				delete_local:set(false)
				delete_remote:set(false)
				inspecting:set(true)
				droid.worktrees.inspect(t.path):after(function(answer: any)
					if target:peek() == t then
						found:set(answer)
						inspecting:set(false)
					end
				end, function()
					if target:peek() == t then
						failed:set(true)
						inspecting:set(false)
					end
				end)
			end)

			local function confirm()
				local t = target:peek()
				if t == nil or inspecting:peek() then
					return
				end
				local force = found:peek() ~= nil
				local loc, remote = delete_local:peek(), delete_remote:peek()
				open:set(false)
				deleting(t.path, true)
				droid.worktrees.cleanup(t.path, loc, remote, force):after(function(answer: any)
					deleting(t.path, false)
					M.done:set(M.done:peek() + 1)
					local toast = if type(answer) == "table" then answer.toast else nil
					if type(toast) == "table" and toast.key then
						zeron.toast(zeron.s(`wt.del.toast_{toast.key}`, { warnings = toast.warnings or "" }), { tone = "warning" })
					end
				end, function(err: any)
					deleting(t.path, false)
					M.done:set(M.done:peek() + 1)
					zeron.toast(parts.reason(err), { tone = "danger", title = zeron.s("wt.del.failed") })
				end)
			end

			local body = ui.presence(function(): string
				local f = found:get()
				local t = target:get()
				return table.concat({
					if t then t.path else "",
					tostring(inspecting:get()),
					tostring(failed:get()),
					if f then "found" else "none",
				}, "\n")
			end, function(): Node
				local t = target:peek() or {}
				local f = found:peek()
				local busy = inspecting:peek()
				local items: { Node } = {}
				-- `J`: Archive's line, or the sessions that go with it.
				if t.reason == "archive" then
					table.insert(items, line(zeron.t("wt.del.archiving")))
				elseif type(t.sessions) == "number" and t.sessions > 0 then
					table.insert(items, line(zeron.s("wt.del.also_archive", { count = t.sessions })))
				else
					table.insert(items, line(zeron.t("wt.del.also_archive_all")))
				end
				-- `K`: the work it holds.
				if f then
					local lines: { Node } = {}
					if f.additions > 0 or f.deletions > 0 then
						table.insert(lines, ui.row {
							gap = "$space.1",
							items = "center",
							DiffStat { added = f.additions, removed = f.deletions },
							line(zeron.t("wt.del.uncommitted")),
						})
					elseif f.changedFiles > 0 then
						table.insert(lines, line(zeron.s("wt.del.changed_files", { count = f.changedFiles })))
					end
					if f.untrackedFiles > 0 then
						table.insert(lines, line(zeron.s("wt.del.untracked_files", { count = f.untrackedFiles })))
					end
					if #lines > 0 then
						table.insert(items, warned(line(zeron.t("wt.del.warning")), table.unpack(lines)))
					end
				end
				if failed:peek() and not busy then
					table.insert(items, warned(line(zeron.t("wt.del.inspect_failed"))))
				end
				if busy then
					table.insert(items, line(zeron.t("wt.del.checking"), "$text.secondary"))
				end
				if f and f.remoteRefsStale and not busy then
					table.insert(items, line(zeron.t("wt.del.stale"), "$text.tertiary"))
				end
				if t.path then
					table.insert(items, ui.row {
						gap = "$space.1",
						items = "baseline",
						line(zeron.t("wt.del.path")),
						ui.text { t.path, literal = true, text_size = "$font.size.sm", color = "$text.secondary", font = "$font.mono", wrap = true, min_w = 0 },
					})
				end
				local branch = (f and type(f.branch) == "string" and f.branch) or t.branch
				if type(branch) == "string" and branch ~= "" then
					table.insert(items, ui.row {
						gap = "$space.1",
						items = "center",
						line(zeron.t("wt.del.branch")),
						Badge { branch, icon = "git-branch", mono = true, size = "sm" },
					})
					local choices: { Node } = {
						Checkbox { value = delete_local, label = zeron.t("wt.del.delete_local") },
					}
					-- (`he`: an origin branch unless the inspection says none.)
					local has_remote = f == nil or f.hasRemoteBranch == true
					local pr = if f and type(f.pullRequest) == "string" then PR[f.pullRequest] else nil
					if not busy and (has_remote or pr) then
						table.insert(choices, ui.row {
							gap = "$space.2",
							items = "center",
							if has_remote then Checkbox { value = delete_remote, label = zeron.t("wt.del.delete_origin") } else nil,
							if pr then Badge { zeron.s(pr.word), icon = pr.icon, color = `$zeron.pr.{f.pullRequest}`, size = "sm" } else nil,
						})
						if has_remote and f and f.pullRequest == "open" then
							table.insert(choices, ui.show(function(): boolean
								return delete_remote:get()
							end, line(zeron.t("wt.del.closes_pr"), "$text.secondary")))
						end
					end
					table.insert(items, ui.column { gap = "$space.2", table.unpack(choices) })
				end
				return ui.column { w_full = true, gap = "$space.3", table.unpack(items) }
			end, { w_full = true })

			return Dialog {
				open = open,
				size = "sm",
				title = zeron.t("wt.del.title"),
				tone = "danger",
				cancel = zeron.t("wt.cancel"),
				confirm = {
					label = zeron.t("wt.del.title"),
					disabled = function(): boolean
						return inspecting:get()
					end,
					on_click = confirm,
				},
				body,
			}
		end)({})
	end

	return M
end
