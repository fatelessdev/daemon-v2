-- Daemon: New Workstream's branch field (findings 5.30 W1, B27b-c), as the
-- Factory desktop app's (`Vef` R:1056822 with `fpn` R:844420, `KOo`
-- R:849253, the dropdown `Vnc` R:552010) in the layout the user chose
-- (decisions.md session 35, 5.30 Q1 "D"): the search (with the origin-sync
-- button, `PCl` R:457322) and the branches first, then "Create branch",
-- then a "Run in a worktree" switch whose settings unfold under it
-- (Worktree branch, Lifecycle, Setup profile, Default, Worktree Setup
-- Settings), each showing its value. No submenu for the settings
-- themselves; each row opens its choices beside it.
--
-- Outside a worktree a pick, or a branch created, checks the folder out on
-- it now (`fpn`'s `F`): running chats there are asked about first (`mYe`
-- R:628256), uncommitted changes may need a choice (`AYe` R:628438), and
-- a refusal is a toast, "Go there" in it for a branch another worktree
-- holds (`pOo` R:843860). In a worktree nothing is switched: a pick is the
-- worktree's base and Create names its new branch (`KOo`).
--
-- Every rule is the proxy's (branch_choice.rs `ws_branch_rule`,
-- branch_switch.rs `ws_checkout`): the trigger's words, the note under the
-- field, the list, whether "Use existing branch" may stand, and what a
-- switch comes to. This file draws and remembers.
--
-- "Worktree Setup Settings" opens Settings › Daemon › Worktrees, a page
-- B27d adds.
--
--   local BranchField = require("./branch_field")(zeron, droid, parts)
--   BranchField {
--     path = function() -> string?,   the folder (as kept)
--     shown = function(p) -> string,   the folder as the note names it
--     title = function() -> string,    the workstream's name
--     out = State<any>,                set to { choice, branches, switching } for Start
--     button = field_button,           new_workstream.luau's field trigger
--     width = number,
--   }

local Dropdown = require("@ds/dropdown")
local Dialog = require("@ds/dialog").Dialog
local TextField = require("@ds/text_field")
local Switch = require("@ds/switch")
local Menu = require("@ds/menu")
local Icon = require("@ds/icon")
local IconButton = require("@ds/icon_button").IconButton
local FadeText = require("@ds/fade_text")
local field = require("@ds/field")
local control = require("@ds/control")

-- `IHd` (R:843921): origin branches read again every 2 s while Droid is
-- still fetching them (`originBranchesPending`, `kHd`).
local PENDING_MS = 2000

local function has(list: { string }?, b: string): boolean
	for _, x in list or {} do
		if x == b then
			return true
		end
	end
	return false
end

return function(zeron, droid, parts)
	local MenuRow = require("./menu_row")
	-- Factory's remembered choices (`Jl` atoms): "run-in-worktree" `Iko`
	-- (its Default, off), "mission-worktree-lifecycle" `Gef` (Persistent,
	-- R:1056821), "include-origin-branches" `wko` and
	-- "pull-from-origin-at-session-start" `xko` (both off), and the setup
	-- profile per repository root `p2d` ("" not chosen: Droid's
	-- `lastUsedProfileId`; "none": without one).
	local by_default = zeron.store("worktree.default", false)
	local lifecycle_kept = zeron.store("worktree.lifecycle", "persistent")
	local profiles_kept = zeron.store("worktree.profiles", {})
	local include_origin = zeron.store("worktree.include_origin", false)
	local pull_origin = zeron.store("worktree.pull_from_origin", false)

	return ui.component(function(props: { [string]: any }): Node
		local data = ui.use_state(nil :: any)
		local rule = ui.use_state(nil :: any)
		local worktree = ui.use_state(by_default:peek() == true)
		local base = ui.use_state(nil :: string?)
		local from_origin = ui.use_state(false)
		local new_branch = ui.use_state(nil :: string?)
		local mode = ui.use_state("copy" :: string?)
		local lifecycle = ui.use_state(lifecycle_kept:peek() :: string?)
		local profile = ui.use_state(nil :: string?)
		local shown = ui.use_state(nil :: string?)
		local creating = ui.use_state(false)
		local new_name = ui.use_state("")
		local default_on = ui.use_state(if by_default:peek() == true then "on" else "off" :: string?)
		-- A checkout on its way (`isSwitching`), and the two dialogs a
		-- switch may ask with: the running chats (`h`) and the uncommitted
		-- changes (`u`), each holding the checkout it answers.
		local switching = ui.use_state(false)
		local asking = ui.use_state(nil :: any)
		local asking_open = ui.use_state(false)
		local resolving = ui.use_state(nil :: any)
		local resolving_open = ui.use_state(false)
		local rows_open: { State<boolean> } = {}

		-- `qOo`'s selection: a base pick starts it over (`y`), a new branch
		-- keeps the base and goes back to a copy (`C`), and the folder or
		-- the worktree switch changed clears it (`m`, `L`).
		local function clear()
			base:set(nil)
			from_origin:set(false)
			new_branch:set(nil)
			mode:set("copy")
		end

		-- The folder's branches and profiles, read as the folder changes
		-- (the pick started over), as "Include origin branches" turns, after
		-- a switch, and every 2 s while origin branches are on their way.
		local asked_for: string? = nil
		local loads = 0
		local function load(p: string, fresh: boolean)
			loads += 1
			local mine = loads
			droid.new_workstream.branches(p, include_origin:peek() == true):after(function(d: any)
				if mine ~= loads then
					return
				end
				if fresh then
					if d.profilesFailed then
						zeron.toast(zeron.s("new_workstream.failed_profiles"), { tone = "warning" })
					end
					if d.managedFailed then
						zeron.toast(zeron.s("new_workstream.failed_managed"), { tone = "warning" })
					end
					-- The profile: the one kept for this repository, else
					-- Droid's last used (`Ce`, R:849452).
					local kept = (profiles_kept:peek() or {})[d.repoRoot or ""]
					local id = if kept == "none" then nil elseif type(kept) == "string" and kept ~= "" then kept else d.lastUsedProfileId
					local found = nil
					for _, pr in d.profiles or {} do
						if pr.id == id then
							found = pr.id
						end
					end
					profile:set(found)
				end
				data:set(d)
				if d.branches and d.branches.originBranchesPending == true then
					ui.after(PENDING_MS, function()
						if mine == loads then
							load(p, false)
						end
					end)
				end
			end, function(err: any)
				if mine == loads then
					parts.fail(err)
				end
			end)
		end
		ui.effect(function()
			local p = props.path()
			include_origin:get()
			if p == asked_for and p ~= nil then
				load(p, false)
				return
			end
			data:set(nil)
			rule:set(nil)
			clear()
			asked_for = p
			if p then
				load(p, true)
			end
		end)

		local function chosen_profile(): any
			local d = data:get()
			local id = profile:get()
			for _, pr in (d and d.profiles) or {} do
				if pr.id == id then
					return { id = pr.id, script = pr.script, initialPrompt = pr.initialPrompt or ui.null }
				end
			end
			return ui.null
		end
		local function choice(): any
			return {
				worktree = worktree:get(),
				base = base:get() or ui.null,
				baseFromOrigin = from_origin:get(),
				newBranch = new_branch:get() or ui.null,
				mode = mode:get(),
				lifecycle = lifecycle:get(),
				profile = chosen_profile(),
				pullFromOrigin = pull_origin:get() == true,
			}
		end

		-- The rules' answer for what is chosen now; a slower answer for an
		-- older choice says nothing.
		local seq = 0
		local function ask(extra: any?): any
			local d = data:peek()
			local p = props.path()
			if not d or not p then
				return nil
			end
			local asked = {
				path = props.shown(p),
				title = props.title(),
				query = "",
				choice = choice(),
				branches = d.branches,
			}
			for k, v in extra or {} do
				asked[k] = v
			end
			return droid.new_workstream.branch_rule(asked)
		end
		ui.effect(function()
			local d = data:get()
			local p = props.path()
			local c = choice()
			local t = props.title()
			if not d or not p then
				props.out:set(nil)
				return
			end
			props.out:set({ choice = c, branches = d.branches, switching = switching:get() })
			seq += 1
			local mine = seq
			droid.new_workstream.branch_rule({ path = props.shown(p), title = t, query = "", choice = c, branches = d.branches }):after(function(r: any)
				if mine == seq then
					rule:set(r)
					shown:set(r.branch)
				end
			end, parts.fail)
		end)

		local function listing(): any
			local d = data:get()
			return (d and d.branches) or {}
		end
		local items = function(): { any }
			local r = rule:get()
			local l = listing()
			local out = {}
			for _, b in (r and r.branches) or {} do
				local origin = has(l.originBranches, b)
				table.insert(out, {
					value = b,
					label = b,
					icon = if origin then "cloud" else "git-branch",
					tag = if b == l.currentBranch then zeron.s("new_workstream.current") elseif origin then zeron.s("new_workstream.origin") else nil,
				})
			end
			return out
		end

		-- A refusal said: a toast, with "Go there" when Daemon holds a chat
		-- in the worktree that has the branch (5.30 Q7).
		local function say(words: string, chat: string?, tone: string?, title: string?)
			local opts: { [string]: any } = {
				tone = tone or "danger",
				title = title,
			}
			if type(chat) == "string" then
				opts.label = zeron.s("new_workstream.go_there")
				opts.open = { session = chat }
			end
			zeron.toast(words, opts)
		end

		-- A checkout outside a worktree (`F`): the proxy asks first about
		-- running chats, then Droid; what it answers opens a dialog, says a
		-- refusal, or reads the branches again on the new checkout.
		local function checkout(args: { [string]: any })
			local p = args.path
			switching:set(true)
			droid.new_workstream.checkout(args):after(function(r: any)
				switching:set(false)
				if props.path() ~= p then
					return
				end
				if r.ask == "sessions" then
					asking:set({ args = args, count = r.count })
					asking_open:set(true)
				elseif r.needsResolution then
					resolving:set({ args = args, n = r.needsResolution })
					resolving_open:set(true)
				elseif r.checkedOut then
					if type(r.toast) == "string" then
						zeron.toast(r.toast, { tone = r.tone or "warning" })
					end
					load(p, false)
				elseif type(r.toast) == "string" then
					say(r.toast, r.goThere, r.tone, if r.tone == "danger" then zeron.s("new_workstream.failed_switch") else nil)
				end
			end, function(err: any)
				switching:set(false)
				parts.fail(err)
			end)
		end
		-- The checkout again, the warning answered (`skipActiveSessionsCheck`)
		-- and the changes' choice made (`resolution`).
		local function again(held: any, resolution: string?)
			local args = table.clone(held.args)
			args.confirmed = true
			if resolution then
				args.resolution = resolution
			end
			checkout(args)
		end

		-- "Use existing branch" asked: the proxy's verdict (`onModeChange`);
		-- refused, the row goes back and the reason is a toast, "Go there"
		-- in it for a branch another worktree holds.
		local mode_shown = ui.use_state("copy" :: string?)
		ui.effect(function()
			mode_shown:set(mode:get())
		end)
		local function want_mode(v: string)
			local asked = ask({ mode = v })
			if not asked then
				mode_shown:set(mode:peek())
				return
			end
			asked:after(function(r: any)
				local verdict = r.verdict or {}
				if verdict.ok then
					mode:set(v)
				else
					mode_shown:set(mode:peek())
					if type(verdict.toast) == "string" then
						say(verdict.toast, verdict.goThere, verdict.tone)
					end
				end
			end, function(err: any)
				mode_shown:set(mode:peek())
				parts.fail(err)
			end)
		end

		local function profile_items(): { any }
			local d = data:get()
			if not d then
				return { { value = "loading", label = zeron.s("new_workstream.loading_profiles"), disabled = true } }
			end
			if #(d.profiles or {}) == 0 then
				return { { value = "none-yet", label = zeron.s("new_workstream.no_profiles"), disabled = true } }
			end
			local out = { { value = "", label = zeron.s("new_workstream.without_profile"), icon = "close-circle" } }
			for _, pr in d.profiles do
				table.insert(out, {
					value = pr.id,
					label = pr.name,
					icon = if pr.shared then "action-build" else "folder",
					description = if pr.shared then zeron.s("new_workstream.shared_by_repository") else nil,
				})
			end
			return out
		end
		local profile_value = ui.use_state("" :: string?)
		ui.effect(function()
			profile_value:set(profile:get() or "")
		end)
		local function profile_words(): string
			local d = data:get()
			if not d then
				return zeron.s("new_workstream.loading_profiles")
			end
			if #(d.profiles or {}) == 0 then
				return zeron.s("new_workstream.no_profiles")
			end
			for _, pr in d.profiles do
				if pr.id == profile:get() then
					return pr.name
				end
			end
			return zeron.s("new_workstream.without_profile")
		end

		local function setting_rows(): Node
			return ui.column {
				w_full = true,
				MenuRow {
					label = zeron.s("new_workstream.worktree_branch"),
					indent = true,
					siblings = rows_open,
					value = mode_shown,
					items = {
						{ value = "copy", label = zeron.s("new_workstream.branch_copy"), icon = "git-branch" },
						{ value = "existing", label = zeron.s("new_workstream.branch_existing"), icon = "git-branch" },
					},
					say = function(): string
						return zeron.s(if mode:get() == "existing" then "new_workstream.branch_existing" else "new_workstream.branch_copy")
					end,
					on_choose = want_mode,
				},
				MenuRow {
					label = zeron.s("new_workstream.lifecycle"),
					indent = true,
					siblings = rows_open,
					value = lifecycle,
					items = {
						{ value = "ephemeral", label = zeron.s("new_workstream.ephemeral"), description = zeron.s("new_workstream.ephemeral_tip") },
						{ value = "persistent", label = zeron.s("new_workstream.persistent"), description = zeron.s("new_workstream.persistent_tip") },
					},
					say = function(): string
						return zeron.s(if lifecycle:get() == "ephemeral" then "new_workstream.ephemeral" else "new_workstream.persistent")
					end,
					on_choose = function(v: string)
						lifecycle_kept:set(v)
					end,
				},
				MenuRow {
					label = zeron.s("new_workstream.setup_profile"),
					indent = true,
					width = 300,
					siblings = rows_open,
					value = profile_value,
					items = profile_items,
					say = profile_words,
					on_choose = function(v: string)
						profile:set(if v == "" then nil else v)
						local d = data:peek()
						local root = d and d.repoRoot
						if type(root) == "string" then
							local kept = table.clone(profiles_kept:peek() or {})
							kept[root] = if v == "" then "none" else v
							profiles_kept:set(kept)
						end
					end,
				},
				-- Factory's "Default" (`xAo` R:551507): whether new
				-- sessions start in a worktree.
				MenuRow {
					label = zeron.s("new_workstream.default"),
					indent = true,
					siblings = rows_open,
					value = default_on,
					items = {
						{ value = "on", label = zeron.s("new_workstream.on"), description = zeron.s("new_workstream.default_tip") },
						{ value = "off", label = zeron.s("new_workstream.off"), description = zeron.s("new_workstream.default_tip") },
					},
					say = function(): string
						return zeron.s(if default_on:get() == "on" then "new_workstream.on" else "new_workstream.off")
					end,
					on_choose = function(v: string)
						by_default:set(v == "on")
					end,
				},
				Menu.Row {
					role = "menuitem",
					label = zeron.s("new_workstream.setup_settings"),
					icon = "settings",
					on_click = function()
						zeron.open({ settings = "droid-worktrees" })
					end,
				},
			}
		end

		local extra = ui.column {
			w_full = true,
			Menu.Row {
				label = zeron.s("new_workstream.run_in_worktree"),
				bare = true,
				FadeText { zeron.s("new_workstream.run_in_worktree"), text_size = "$font.size.md", color = "$text.primary", grow = 1 },
				trail = {
					Switch {
						value = worktree,
						label = zeron.s("new_workstream.run_in_worktree"),
						on_change = function()
							-- (`L`: the switch starts the pick over.)
							clear()
						end,
					},
				},
			},
			ui.show(function(): boolean
				return worktree:get()
			end, setting_rows()),
		}

		-- The origin-sync button at the search's end (`PCl`): its glyph says
		-- whether sessions pull from origin; its menu sets that and whether
		-- the list includes origin branches.
		local function choice_row(label: string, icon: string, on: () -> boolean, set: () -> ()): Node
			return Menu.Row {
				role = "menuitemradio",
				label = label,
				icon = icon,
				checked = on,
				on_click = set,
			}
		end
		local origin_value = ui.use_state(nil :: string?)
		local function origin_sync(): Node
			return Dropdown {
				value = origin_value,
				items = {},
				search = false,
				list_when = function(): boolean
					return false
				end,
				label = zeron.s("new_workstream.origin_sync"),
				width = 230,
				submenu = true,
				placement = { side = "right", align = "start", offset = 7 },
				head = ui.column {
					w_full = true,
					Menu.Heading { zeron.t("new_workstream.on_session_start"), first = true },
					choice_row(zeron.s("new_workstream.pull_from_origin"), "cloud", function(): boolean
						return pull_origin:get() == true
					end, function()
						pull_origin:set(true)
					end),
					choice_row(zeron.s("new_workstream.stay_on_local"), "laptop", function(): boolean
						return pull_origin:get() ~= true
					end, function()
						pull_origin:set(false)
					end),
					Menu.Rule {},
					Menu.Heading { zeron.t("new_workstream.branch_list") },
					choice_row(zeron.s("new_workstream.include_origin"), "cloud", function(): boolean
						return include_origin:get() == true
					end, function()
						include_origin:set(true)
					end),
					choice_row(zeron.s("new_workstream.local_only"), "git-branch", function(): boolean
						return include_origin:get() ~= true
					end, function()
						include_origin:set(false)
					end),
				},
				trigger = function(menu: any): Node
					return IconButton {
						id = "droid-new-workstream-origin-sync",
						icon = function(): any
							return if pull_origin:get() == true then "cloud" else "laptop"
						end,
						label = zeron.s("new_workstream.origin_sync"),
						size = "sm",
						on_click = menu.toggle,
					}
				end,
			}
		end

		-- "Create branch" (`Luo` R:458128): in a worktree it names the
		-- worktree's new branch, cut from the base; outside one it creates
		-- the branch and checks the folder out on it (`create: !0`).
		local function create()
			local name = string.match(new_name:peek(), "^%s*(.-)%s*$") or ""
			if name == "" then
				return
			end
			creating:set(false)
			if worktree:peek() then
				new_branch:set(name)
				mode:set("copy")
			else
				local p = props.path()
				if p and not switching:peek() then
					checkout({ path = p, branch = name, create = true })
				end
			end
		end
		local create_dialog = Dialog {
			id = "droid-create-branch",
			open = creating,
			size = "sm",
			title = zeron.t("new_workstream.create_branch"),
			confirm = {
				label = zeron.t("new_workstream.create"),
				disabled = function(): boolean
					return (string.match(new_name:get(), "^%s*(.-)%s*$") or "") == ""
				end,
				on_click = create,
			},
			cancel = zeron.t("new_workstream.cancel"),
			ui.column {
				w_full = true,
				gap = "$space.3",
				ui.text {
					function(): string
						local r = rule:get()
						local b = r and r.branch
						if type(b) == "string" then
							return zeron.s("new_workstream.base_branch", { branch = b })
						end
						return zeron.s("new_workstream.base_detached")
					end,
					text_size = "$font.size.sm",
					color = "$text.secondary",
					wrap = true,
				},
				ui.show(function(): boolean
					return worktree:get()
				end, ui.text { zeron.t("new_workstream.created_in_worktree"), text_size = "$font.size.sm", color = "$text.tertiary", wrap = true }),
				TextField {
					id = "droid-create-branch-name",
					value = new_name,
					name = zeron.t("new_workstream.create_branch"),
					placeholder = zeron.t("new_workstream.new_branch_name"),
					autofocus = true,
				},
			},
		}

		-- `mYe` (R:628256): running chats in the folder would switch with it.
		local sessions_dialog = Dialog {
			id = "droid-switch-sessions",
			open = asking_open,
			size = "sm",
			icon = "danger-triangle",
			title = zeron.t("new_workstream.active_sessions"),
			confirm = {
				label = zeron.t("new_workstream.continue"),
				on_click = function()
					local held = asking:peek()
					if held then
						again(held)
					end
				end,
			},
			cancel = zeron.t("new_workstream.cancel"),
			ui.column {
				w_full = true,
				gap = "$space.3",
				ui.text {
					function(): string
						local held = asking:get()
						if not held then
							return ""
						end
						return zeron.s("new_workstream.sessions_affected", { count = held.count, branch = held.args.branch })
					end,
					text_size = "$font.size.sm",
					color = "$text.secondary",
					wrap = true,
				},
				ui.text { zeron.t("new_workstream.would_you_continue"), text_size = "$font.size.sm", color = "$text.secondary", wrap = true },
			},
		}

		-- `AYe` (R:628438): the changes on the current branch, stashed or
		-- committed as WIP before the switch.
		local resolve_dialog = Dialog {
			id = "droid-switch-uncommitted",
			open = resolving_open,
			size = "sm",
			title = zeron.t("new_workstream.uncommitted"),
			confirm = {
				label = zeron.t("new_workstream.commit_wip"),
				on_click = function()
					local held = resolving:peek()
					if held then
						again(held, "commit")
					end
				end,
			},
			aside = {
				label = zeron.t("new_workstream.stash"),
				on_click = function()
					local held = resolving:peek()
					if held then
						again(held, "stash")
					end
				end,
			},
			cancel = zeron.t("new_workstream.cancel"),
			ui.column {
				w_full = true,
				gap = "$space.2",
				ui.text {
					function(): string
						local held = resolving:get()
						return if held then zeron.s("new_workstream.choose_before_switching", { branch = held.args.branch }) else ""
					end,
					text_size = "$font.size.sm",
					color = "$text.secondary",
					wrap = true,
				},
				ui.row {
					gap = "$space.2",
					items = "center",
					ui.text {
						function(): string
							local held = resolving:get()
							return if held then zeron.s("new_workstream.files_changed", { count = held.n.changedFiles }) else ""
						end,
						text_size = "$font.size.sm",
						color = "$text.primary",
					},
					ui.text {
						function(): string
							local held = resolving:get()
							return if held then `+{held.n.additions}` else ""
						end,
						text_size = "$font.size.sm",
						color = "$zeron.diff.added",
					},
					ui.text {
						function(): string
							local held = resolving:get()
							return if held then `−{held.n.deletions}` else ""
						end,
						text_size = "$font.size.sm",
						color = "$zeron.diff.removed",
					},
				},
				ui.show(function(): boolean
					local held = resolving:get()
					return held ~= nil and (held.n.untrackedFiles or 0) > 0
				end, ui.text {
					function(): string
						local held = resolving:get()
						return if held then zeron.s("new_workstream.untracked_files", { count = held.n.untrackedFiles }) else ""
					end,
					text_size = "$font.size.sm",
					color = "$text.primary",
				}),
			},
		}

		return ui.column {
			w_full = true,
			create_dialog,
			sessions_dialog,
			resolve_dialog,
			field.wrap {
				w_full = true,
				label = zeron.t("new_workstream.branch"),
				hint = function(): string
					local r = rule:get()
					return (r and r.note) or ""
				end,
				box = Dropdown {
					value = shown,
					items = items,
					search = zeron.t("new_workstream.search"),
					search_trail = function(_close: () -> ()): Node?
						return origin_sync()
					end,
					label = function(): string
						local r = rule:get()
						return (r and r.aria) or zeron.s("new_workstream.branch")
					end,
					width = props.width,
					keep_open = false,
					empty = function(_q: string): any
						return { title = zeron.t("new_workstream.no_match") }
					end,
					on_choose = function(b: string)
						if worktree:peek() then
							-- (`y`: a base pick starts the selection over.)
							base:set(b)
							from_origin:set(has(listing().originBranches, b))
							new_branch:set(nil)
							mode:set("copy")
							return
						end
						-- Outside a worktree the trigger keeps the folder's
						-- checkout until the switch is done (`onSelectBranch`:
						-- the current one again does nothing).
						local r = rule:peek()
						shown:set(r and r.branch)
						local p = props.path()
						local l = listing()
						if not p or switching:peek() or b == l.currentBranch then
							return
						end
						checkout({ path = p, branch = b, fromOrigin = has(l.originBranches, b) })
					end,
					actions = {
						{
							label = zeron.t("new_workstream.create_branch"),
							icon = "plus",
							on_click = function()
								new_name:set("")
								creating:set(true)
							end,
						},
					},
					extra = extra,
					trigger = function(menu: any): Node
						return props.button {
							button_id = "droid-new-workstream-branch",
							label = function(): string
								local r = rule:get()
								return (r and r.aria) or zeron.s("new_workstream.branch")
							end,
							menu = menu,
							ui.div {
								shrink = 0,
								y = -0.5,
								color = "$text.secondary",
								Icon {
									name = function(): any
										return if worktree:get() then "worktree" else "git-branch"
									end,
									size = control.ICON.md,
								},
							},
							FadeText {
								function(): string
									return shown:get() or zeron.s("new_workstream.branch")
								end,
								grow = 1,
								text_size = control.TEXT.md,
								color = "$text.primary",
							},
							ui.show(function(): boolean
								return worktree:get()
							end, ui.text { zeron.t("new_workstream.worktree_suffix"), text_size = control.TEXT.md, color = "$text.tertiary", shrink = 0 }),
							ui.div { shrink = 0, color = "$text.tertiary", Icon { name = "alt-arrow-down", size = 14 } },
						}
					end,
				},
			},
		}
	end)
end
