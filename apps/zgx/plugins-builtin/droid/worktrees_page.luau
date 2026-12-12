-- Daemon: Settings › Daemon › Worktrees (findings 5.30 W2, B27d), Factory's
-- Worktrees settings page (`Z$o` R:1036074, words `lBu` I:9462, the
-- profile editor `akc` R:630405 with its words `SUu` I:17336) as a page in
-- Zeron's Settings under "Daemon" (hook S1), drawn as Zeron draws its own
-- pages (settings/general.luau). Its ops are apps/zgx/src/plugins/droid/
-- worktrees.rs.
--
-- "Worktree Settings": where Droid's worktrees go is Zeron's own folder
-- (5.30 Q8, the user's option C: the engine keeps Droid's
-- `worktreeDirectory` on it), so the row names it and leads to General,
-- where it is set; the ephemeral limit is a stepper whose tooltip is
-- Factory's (`lWu`), a typed limit outside 1-100 put back with nothing sent
-- (`ONd` R:797608), a failed save said over the rows (`A`).
-- "Setup profiles": a project picked from Zeron's projects, its profiles
-- Local then Shared (`rui`), each with Copy, Delete (local ones) and Edit
-- or View (`ie`); a failure said over them (`g`), as Factory says it. The
-- editor is Zeron's dialog with `akc`'s fields; Save stays off while
-- `akc`'s rule says why, the why on a line under the fields (row 213).
-- "Managed worktrees" (`sWu` R:1035677, B27e): Droid's worktrees per
-- repository, Ephemeral then Persistent, each with Delete, which opens the
-- delete dialog (worktree_delete.luau, mounted window-wide by
-- archive_guard.luau).

local SettingsUI = require("@ds/settings")
local Button = require("@ds/button")
local Dialog = require("@ds/dialog").Dialog
local Callout = require("@ds/banner").Callout
local NumberStepper = require("@ds/stepper")
local Select = require("@ds/select")
local TextField = require("@ds/text_field")
local TextArea = require("@ds/text_area")
local Icon = require("@ds/icon")
local Tooltip = require("@ds/tooltip")
local skeleton = require("@ds/skeleton")

local PAGE = "worktrees"
-- The project picker beside Add profile (a Settings row's Select's width).
local PROJECT_W = 200
-- `aWu`: when cleanup leaves a worktree be.
local BLOCKERS = { "persistent", "pinned_session", "active_session", "uncommitted_changes", "open_pull_request", "unpublished_commits" }
-- Where a repository's shared profiles live (`rWu` R:1035981).
local SHARED_DIR = ".factory/worktree-setups/"

return function(zeron, droid, parts)
	local Delete = require("./worktree_delete")(zeron, droid, parts)
	local function centred(...: Node): Node
		-- (On the page area's middle, as custom_models.luau `centred`.)
		return ui.column {
			w_full = true,
			items = "center",
			ui.column {
				w_full = true,
				max_w = ui.theme.get("zeron.settings.measure") :: number?,
				gap = "$space.4",
				...,
			},
		}
	end
	local function note(text: any): Node
		return ui.text { text, literal = true, text_size = "$font.size.sm", line_height = "$font.line.sm", color = "$text.secondary", wrap = true }
	end

	-- `lWu`: the intro, each blocker after a bullet, the branch note.
	local function limit_tooltip(): string
		local lines = { zeron.s("wt.limit_tooltip_intro") }
		for _, b in BLOCKERS do
			table.insert(lines, `• {zeron.s(`wt.blocker.{b}`)}`)
		end
		table.insert(lines, zeron.s("wt.limit_tooltip_branch"))
		return table.concat(lines, "\n")
	end

	zeron.page {
		id = PAGE,
		title = zeron.t("wt.title"),
		icon = "folder",
		settings = "Daemon",
		build = function(): Node
			-- Worktree Settings.
			local saved = ui.use_state(nil :: any)
			local load_failed = ui.use_state(nil :: string?)
			local limit = ui.use_state(15)
			local limit_error = ui.use_state(nil :: string?)
			local limit_saving = ui.use_state(false)
			ui.effect(function()
				droid.worktrees.settings():after(function(s: any)
					saved:set(s)
					limit:set(s.limit)
				end, function(err: any)
					load_failed:set(parts.reason(err))
				end)
			end)
			-- (`V`: one save at a time; a limit that isn't one goes back.)
			local function commit(v: number)
				local now = saved:peek()
				if now == nil or limit_saving:peek() then
					limit:set(if now then now.limit else 15)
					return
				end
				limit_error:set(nil)
				limit_saving:set(true)
				droid.worktrees.limit(v):after(function(answer: any)
					limit_saving:set(false)
					if type(answer) == "table" and type(answer.limit) == "number" then
						saved:set(answer)
						limit:set(answer.limit)
					else
						limit:set(now.limit)
					end
				end, function(err: any)
					limit_saving:set(false)
					limit:set(now.limit)
					limit_error:set(parts.reason(err) or zeron.s("wt.limit_failed"))
				end)
			end

			local settings_section = ui.presence(function(): string
				local s = saved:get()
				if s == nil then
					return if load_failed:get() then "failed" else "loading"
				end
				return `ready\0{s.folder or ""}\0{s.limitLocked == true}`
			end, function(state: string): Node
				local body: { Node } = {}
				if state == "failed" then
					table.insert(body, Callout { tone = "danger", title = load_failed:peek() or "" })
				elseif state == "loading" then
					table.insert(body, SettingsUI.Group { skeleton.Row { title = 140 }, skeleton.Row { title = 110 } })
				else
					local s = saved:peek()
					table.insert(body, SettingsUI.Group {
						SettingsUI.Row {
							label = zeron.t("wt.folder"),
							description = zeron.s("wt.folder_uses", { path = s.folder or "" }),
							control = Button {
								zeron.s("wt.folder_open"),
								id = "droid-wt-folder",
								tone = "secondary",
								size = "sm",
								on_click = function()
									zeron.open({ settings = "general" })
								end,
							},
						},
						SettingsUI.Row {
							label = zeron.t("wt.limit"),
							badge = ui.div {
								id = "droid-wt-limit-info",
								color = "$text.tertiary",
								tooltip = Tooltip { limit_tooltip },
								Icon { name = "info-circle", size = 14 },
							},
							control = NumberStepper {
								value = limit,
								unit = zeron.t("wt.limit_unit"),
								name = zeron.t("wt.limit"),
								size = "sm",
								disabled = s.limitLocked == true,
								on_change = commit,
							},
						},
					})
				end
				return ui.column { w_full = true, gap = "$space.3", table.unpack(body) }
			end, { w_full = true })

			-- Setup profiles: the project, its profiles.
			local folders = ui.use_state({} :: { any })
			local path = ui.use_state(nil :: string?)
			droid.new_workstream.folders(nil):after(function(f: any)
				folders:set(f.folders or {})
				if path:peek() == nil and f.start ~= nil and f.folders[f.start + 1] then
					path:set(f.folders[f.start + 1].path)
				end
			end, function() end)
			local list = ui.use_state(nil :: any)
			local list_error = ui.use_state(nil :: string?)
			-- (`g`: what Copy, Save or Delete last failed with.)
			local action_error = ui.use_state(nil :: string?)
			ui.effect(function()
				local p = path:get()
				list:set(nil)
				list_error:set(nil)
				action_error:set(nil)
				if p == nil then
					return
				end
				droid.worktrees.profiles(p):after(function(answer: any)
					if path:peek() == p then
						list:set(answer)
					end
				end, function(err: any)
					if path:peek() == p then
						list_error:set(parts.reason(err))
					end
				end)
			end)

			-- The editor (`f`) and the profile Delete asked about (`h`).
			local editing = ui.use_state(nil :: any)
			local edit_open = ui.use_state(false)
			local view_open = ui.use_state(false)
			local name = ui.use_state("")
			local script = ui.use_state("")
			local prompt = ui.use_state("")
			local cleanup = ui.use_state("")
			local blocker = ui.use_state(nil :: string?)
			local saving = ui.use_state(false)
			local pending = ui.use_state(nil :: any)
			local delete_open = ui.use_state(false)
			local deleting = ui.use_state(false)
			-- (`j`: the rows' buttons wait while either is under way.)
			local function busy(): boolean
				return saving:get() or deleting:get()
			end
			local function draft(): any
				local e = editing:peek() or {}
				return { id = e.id or "", name = name:peek(), script = script:peek(), initialPrompt = prompt:peek(), cleanupScript = cleanup:peek() }
			end
			ui.effect(function()
				local asked = { id = "", name = name:get(), script = script:get(), initialPrompt = prompt:get(), cleanupScript = cleanup:get() }
				droid.worktrees.rule(asked):after(function(answer: any)
					blocker:set(if type(answer) == "table" and type(answer.blocker) == "string" then answer.blocker else nil)
				end, function() end)
			end)
			local function open_editor(profile: any?)
				action_error:set(nil)
				editing:set(profile or {})
				name:set(if profile then profile.name else "")
				script:set(if profile then profile.script or "" else "")
				prompt:set(if profile then profile.initialPrompt or "" else "")
				cleanup:set(if profile then profile.cleanupScript or "" else "")
				if profile and profile.shared then
					view_open:set(true)
				else
					edit_open:set(true)
				end
			end
			local function save()
				local p = path:peek()
				if p == nil or saving:peek() or blocker:peek() ~= nil then
					return
				end
				action_error:set(nil)
				saving:set(true)
				droid.worktrees.save(p, draft()):after(function(answer: any)
					saving:set(false)
					edit_open:set(false)
					if path:peek() == p then
						list:set(answer)
					end
				end, function(err: any)
					-- (`K`: the editor stays open, the failure said on the page.)
					saving:set(false)
					action_error:set(parts.reason(err) or zeron.s("wt.save_failed"))
				end)
			end
			local function copy(profile: any)
				action_error:set(nil)
				droid.worktrees.copy(profile):after(function(answer: any)
					if type(answer) == "table" and pcall(ui.clipboard.write, answer.text) then
						zeron.toast(zeron.s("wt.copied"))
					else
						action_error:set(zeron.s("wt.copy_failed"))
					end
				end, function(err: any)
					action_error:set(parts.reason(err) or zeron.s("wt.copy_failed"))
				end)
			end
			local function delete()
				local p, row = path:peek(), pending:peek()
				if p == nil or row == nil or deleting:peek() then
					return
				end
				action_error:set(nil)
				deleting:set(true)
				droid.worktrees.delete(p, row.id):after(function(answer: any)
					deleting:set(false)
					delete_open:set(false)
					pending:set(nil)
					if path:peek() == p then
						list:set(answer)
					end
				end, function(err: any)
					-- (`te`: the dialog stays, the failure said on the page.)
					deleting:set(false)
					action_error:set(parts.reason(err) or zeron.s("wt.delete_failed"))
				end)
			end

			local function profile_row(row: any): Node
				return SettingsUI.Row {
					label = row.name,
					truncate = true,
					description = if row.marks ~= "" then row.marks else nil,
					control = ui.row {
						gap = "$space.2",
						items = "center",
						Button {
							zeron.s("wt.copy"),
							tone = "secondary",
							size = "sm",
							label = zeron.s("wt.copy_label", { name = row.name }),
							disabled = busy,
							on_click = function()
								copy(row)
							end,
						},
						if row.shared
							then nil
							else Button {
								zeron.s("wt.delete"),
								tone = "secondary",
								size = "sm",
								label = zeron.s("wt.delete_label", { name = row.name }),
								disabled = busy,
								on_click = function()
									action_error:set(nil)
									pending:set(row)
									delete_open:set(true)
								end,
							},
						Button {
							zeron.s(if row.shared then "wt.view" else "wt.edit"),
							size = "sm",
							label = zeron.s(if row.shared then "wt.view_label" else "wt.edit_label", { name = row.name }),
							disabled = busy,
							on_click = function()
								open_editor(row)
							end,
						},
					},
				}
			end
			-- `rui`: a group's title over its rows, or its empty line.
			local function group(title: any, rows: { any }, empty: any): Node
				local items: { Node } = {}
				for _, r in rows do
					table.insert(items, profile_row(r))
				end
				return ui.column {
					w_full = true,
					gap = "$space.2",
					ui.text { title, literal = true, px = SettingsUI.inset(), text_size = "$font.size.sm", line_height = "$font.line.sm", weight = "$font.weight.medium", color = "$text.secondary" },
					if #items == 0 then ui.div { px = SettingsUI.inset(), note(empty) } else SettingsUI.Group(items :: any),
				}
			end

			local profiles_body = ui.presence(function(): string
				local key = { path:get() or "", list_error:get() or "", action_error:get() or "" }
				local now = list:get()
				if now == nil then
					table.insert(key, "loading")
				else
					table.insert(key, tostring(now.supported))
					for _, g in { now["local"] or {}, now.shared or {} } :: { any } do
						for _, r in g :: { any } do
							table.insert(key, `{r.id}\0{r.name}\0{r.marks}\0{r.shared}`)
						end
						table.insert(key, "|")
					end
				end
				return table.concat(key, "\n")
			end, function(): Node
				local body: { Node } = {}
				local now = list:peek()
				if action_error:peek() then
					table.insert(body, Callout { tone = "danger", title = action_error:peek() :: string })
				end
				if list_error:peek() then
					table.insert(body, Callout { tone = "danger", title = list_error:peek() or zeron.s("wt.load_failed") })
				end
				if now and now.supported == false then
					table.insert(body, Callout { tone = "warning", title = zeron.s("wt.old_droid") })
				end
				if path:peek() == nil then
					table.insert(body, ui.div { px = SettingsUI.inset(), note(zeron.t("wt.choose_project")) })
				elseif now == nil then
					if not list_error:peek() then
						table.insert(body, SettingsUI.Group { skeleton.Row { title = 140 }, skeleton.Row { title = 110 } })
					end
				else
					table.insert(body, group(zeron.t("wt.local"), now["local"] or {}, zeron.t("wt.no_local")))
					table.insert(body, group(zeron.t("wt.shared"), now.shared or {}, zeron.s("wt.no_shared", { directory = SHARED_DIR })))
				end
				return ui.column { w_full = true, gap = "$space.4", table.unpack(body) }
			end, { w_full = true })

			-- Managed worktrees (`sWu`; B27e): read again as each deletion ends.
			local managed = ui.use_state(nil :: any)
			local managed_error = ui.use_state(nil :: string?)
			ui.effect(function()
				Delete.done:get()
				droid.worktrees.managed():after(function(answer: any)
					managed_error:set(nil)
					managed:set(answer)
				end, function(err: any)
					managed_error:set(parts.reason(err))
				end)
			end)
			-- `aui`: the project (a persistent one's), the path, its sessions
			-- (each opening Daemon's chat for it, row 92) or "No active
			-- sessions", and Delete / "Deleting…".
			local function worktree_row(w: any): Node
				local held = Delete.deleting:peek()[w.path] == true
				local sessions: { Node } = {}
				for _, s in w.sessions :: { any } do
					if type(s.chat) == "string" then
						table.insert(sessions, ui.text {
							s.title,
							literal = true,
							role = "link",
							cursor = "pointer",
							focusable = true,
							text_size = "$font.size.sm",
							line_height = "$font.line.sm",
							color = "$text.secondary",
							hover = { color = "$text.primary" },
							on_click = function()
								zeron.open({ session = s.chat })
							end,
						})
					else
						table.insert(sessions, ui.text { s.title, literal = true, text_size = "$font.size.sm", line_height = "$font.line.sm", color = "$text.secondary" })
					end
				end
				if #sessions == 0 then
					table.insert(sessions, ui.text { zeron.t("wt.no_active_sessions"), text_size = "$font.size.sm", line_height = "$font.line.sm", color = "$text.tertiary" })
				end
				return ui.row {
					w_full = true,
					px = SettingsUI.inset(),
					py = "$space.3",
					gap = "$space.4",
					items = "start",
					ui.column {
						grow = 1,
						min_w = 0,
						gap = "$space.2",
						if type(w.project) == "string" then ui.text { w.project, literal = true, text_size = "$font.size.sm", color = "$text.tertiary" } else nil,
						ui.text { w.path, literal = true, text_size = "$font.size.sm", line_height = "$font.line.sm", wrap = true },
						ui.column { gap = "$space.1", table.unpack(sessions) },
					},
					Button {
						zeron.s(if held then "wt.deleting" else "wt.delete"),
						tone = "danger",
						size = "sm",
						label = zeron.s("wt.delete_label", { name = w.path }),
						disabled = held,
						on_click = function()
							Delete.open({ path = w.path, reason = "delete", sessions = #w.sessions, branch = w.branch })
						end,
					},
				}
			end
			local function lifecycle(word: string, rows: { any }): Node?
				if #rows == 0 then
					return nil
				end
				local items: { Node } = {}
				for _, w in rows do
					table.insert(items, worktree_row(w))
				end
				return ui.column {
					w_full = true,
					gap = "$space.2",
					ui.text { zeron.s(word, { total = #rows }), literal = true, px = SettingsUI.inset(), text_size = "$font.size.sm", line_height = "$font.line.sm", color = "$text.secondary" },
					SettingsUI.Group(items :: any),
				}
			end
			local managed_body = ui.presence(function(): string
				local key = { managed_error:get() or "" }
				local deleting = Delete.deleting:get()
				local now = managed:get()
				if now == nil then
					table.insert(key, "loading")
				else
					for _, r in now :: { any } do
						for _, group in { r.ephemeral, r.persistent } :: { any } do
							for _, w in group :: { any } do
								local titles = {}
								for _, s in w.sessions :: { any } do
									table.insert(titles, `{s.title}\0{s.chat}`)
								end
								table.insert(key, `{r.root}\0{w.path}\0{deleting[w.path] == true}\0{table.concat(titles, "\0")}`)
							end
							table.insert(key, "|")
						end
					end
				end
				return table.concat(key, "\n")
			end, function(): Node
				local now = managed:peek()
				if managed_error:peek() then
					return Callout { tone = "danger", title = managed_error:peek() or zeron.s("wt.managed_failed") }
				elseif now == nil then
					return SettingsUI.Group { skeleton.Row { title = 140 }, skeleton.Row { title = 110 } }
				elseif #now == 0 then
					return ui.div { px = SettingsUI.inset(), note(zeron.t("wt.no_managed")) }
				end
				local repos: { Node } = {}
				for _, r in now :: { any } do
					table.insert(repos, ui.column {
						w_full = true,
						gap = "$space.3",
						ui.text { r.root, literal = true, px = SettingsUI.inset(), text_size = "$font.size.sm", line_height = "$font.line.sm", weight = "$font.weight.medium" },
						lifecycle("wt.ephemeral_count", r.ephemeral),
						lifecycle("wt.persistent_count", r.persistent),
					})
				end
				return ui.column { w_full = true, gap = "$space.5", table.unpack(repos) }
			end, { w_full = true })

			-- `akc`'s fields: the name, then the three, each with its line.
			local function fields(read_only: boolean): { Node }
				return {
					TextField {
						value = name,
						label = zeron.s("wt.profile_name_required"),
						placeholder = zeron.t("wt.name_placeholder"),
						disabled = read_only,
					},
					TextArea { value = script, label = zeron.t("wt.setup_script"), hint = zeron.t("wt.setup_hint"), placeholder = zeron.t("wt.setup_placeholder"), mono = true, rows = 3, disabled = read_only },
					TextArea { value = prompt, label = zeron.t("wt.prompt"), hint = zeron.t("wt.prompt_hint"), placeholder = zeron.t("wt.prompt_placeholder"), rows = 3, disabled = read_only },
					TextArea { value = cleanup, label = zeron.t("wt.cleanup_script"), hint = zeron.t("wt.cleanup_hint"), placeholder = zeron.t("wt.cleanup_placeholder"), mono = true, rows = 3, disabled = read_only },
				}
			end
			local edit_fields = fields(false)
			table.insert(edit_fields, ui.text {
				function(): string
					local b = blocker:get()
					return if b then zeron.s(`wt.blocker_{b}`) else ""
				end,
				id = "droid-wt-blocker",
				text_size = "$font.size.xs",
				line_height = "$font.line.xs",
				color = "$text.tertiary",
			})

			return ui.column {
				w_full = true,
				centred(SettingsUI.Page {
					title = zeron.t("wt.title"),
					SettingsUI.Section {
						title = zeron.t("wt.settings"),
						ui.show(function(): boolean
							return limit_error:get() ~= nil
						end, Callout {
							tone = "danger",
							title = function(): string
								return limit_error:get() or ""
							end,
						}),
						settings_section,
					},
					SettingsUI.Section {
						title = zeron.t("wt.profiles"),
						description = zeron.t("wt.profiles_description"),
						trail = ui.row {
							gap = "$space.2",
							items = "center",
							Select {
								id = "droid-wt-project",
								value = path,
								name = zeron.t("wt.project"),
								placeholder = zeron.t("wt.project"),
								w = PROJECT_W,
								size = "sm",
								options = function(): { any }
									local out = {}
									for _, f in folders:get() do
										table.insert(out, { value = f.path, label = f.name, description = f.path, icon = "folder" })
									end
									return out
								end,
							},
							Button {
								zeron.s("wt.add_profile"),
								Icon { name = "plus", size = 14 },
								id = "droid-wt-add",
								size = "sm",
								disabled = function(): boolean
									return path:get() == nil or busy()
								end,
								on_click = function()
									open_editor(nil)
								end,
							},
						},
						profiles_body,
					},
					SettingsUI.Section {
						title = zeron.t("wt.managed"),
						description = zeron.t("wt.managed_description"),
						managed_body,
					},
				}),
				Dialog {
					open = edit_open,
					size = "lg",
					title = function(): string
						return zeron.s(if (editing:get() or {}).id then "wt.edit_title" else "wt.add_title")
					end,
					cancel = zeron.t("wt.cancel"),
					confirm = {
						label = function(): string
							return zeron.s(if saving:get() then "wt.saving" else "wt.save")
						end,
						keep_open = true,
						busy = function(): boolean
							return saving:get()
						end,
						disabled = function(): boolean
							return blocker:get() ~= nil
						end,
						on_click = save,
					},
					ui.column { w_full = true, gap = "$space.3", table.unpack(edit_fields) },
				},
				Dialog {
					open = view_open,
					size = "lg",
					title = zeron.t("wt.shared_title"),
					cancel = zeron.t("wt.close"),
					ui.column { w_full = true, gap = "$space.3", table.unpack(fields(true)) },
				},
				Dialog {
					open = delete_open,
					size = "sm",
					title = zeron.t("wt.delete_title"),
					body = function(): string
						local row = pending:get()
						return zeron.s("wt.delete_body", { name = if row then row.name else "" })
					end,
					tone = "danger",
					cancel = zeron.t("wt.cancel"),
					hold = function(): boolean
						return deleting:get()
					end,
					confirm = {
						label = function(): string
							return zeron.s(if deleting:get() then "wt.deleting" else "wt.delete_confirm")
						end,
						keep_open = true,
						busy = function(): boolean
							return deleting:get()
						end,
						on_click = delete,
					},
				},
			}
		end,
	}
end
