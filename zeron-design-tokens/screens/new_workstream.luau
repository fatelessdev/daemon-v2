-- Daemon: New Workstream and its launch in the lead's chat (findings 5.26,
-- B22a and B22b), as the Factory desktop app's (`Kef` R:1057169, laid out
-- by `wnc` R:551171; the launch `AKd` R:861772, its welcome block `vnc`
-- R:550448; Discard `mKd` R:861726).
--
-- The dialog: Factory's options (the name with its symbol and its count,
-- 120 at most; the working directory, this device's projects, "Add new
-- project" the window's folder dialog, 5.26 Q2, checked by Droid's daemon
-- as it is picked; where the orchestrator starts) in Zeron's form dialog,
-- as Edit project's (the user, 2026-11-18): no "↵ to start" (Zeron's
-- dialog shows only its words and its buttons; Enter is its confirm;
-- deviation 182). Start makes the lead's chat and opens it at once, the
-- dialog closed; the launch runs on in the proxy (new_workstream.rs). A
-- git folder gets the branch field under it (branch_field.luau, B27b),
-- and Start carries its choice.
--
-- The chat, while its launch runs or failed and nothing is in it yet (Q6):
-- Factory's welcome block over the transcript, its step at its foot, or the
-- failure's callout with Discard, which deletes the chat and opens the
-- dialog again with what was typed. The message box holds its Send
-- meanwhile (hook C1, ui/screens/chat/droid_words.luau).
--
--   local nw = require("./new_workstream")(zeron, droid, parts)
--   nw.Dialog()      the dialog, mounted where it opens from
--   nw.open(prefill) opened (prefill: { title, symbol, path, space }?)
--   nw.glyph(symbol) a Factory symbol's glyph

local Dialog = require("@ds/dialog").Dialog
local TextField = require("@ds/text_field")
local Dropdown = require("@ds/dropdown")
local Text = require("@ds/text")
local Callout = require("@ds/banner").Callout
local Icon = require("@ds/icon")
local StatusIcon = require("@ds/status").StatusIcon
local FadeText = require("@ds/fade_text")
local Switch = require("@ds/switch")
local field = require("@ds/field")
local control = require("@ds/control")
local motion = require("@ds/motion")
local material = require("@ds/material")

-- Factory's symbols in its order (`Gge`), Flag the default; each drawn with
-- the nearest of Zeron's glyphs (the row's substitutions).
local SYMBOLS = {
	{ "target", "Target", "magnifer" }, { "flag", "Flag", "flag" }, { "sparkles", "Sparkles", "magic-stick" },
	{ "bug", "Bug", "action-debug" }, { "code", "Code", "file-code" }, { "terminal", "Terminal", "terminal" },
	{ "git-branch", "Branch", "git-branch" }, { "git-pull-request", "Pull request", "pull-request" },
	{ "workflow", "Workflow", "git-merge" }, { "layers", "Layers", "widget" }, { "shield", "Shield", "shield-check" },
	{ "lock-keyhole", "Lock", "lock-keyhole-unlocked" }, { "flask-conical", "Experiment", "action-test" },
	{ "activity", "Activity", "status-working" }, { "wrench", "Wrench", "action-configure" },
	{ "server", "Server", "remote-server" }, { "cloud", "Cloud", "cloud" }, { "chart-column", "Chart", "tuning" },
	{ "book-open", "Book", "clipboard" }, { "file-text", "Document", "document" }, { "palette", "Palette", "palette" },
	{ "bot", "Bot", "bot" }, { "factory", "Factory", "action-build" }, { "monitor", "Monitor", "monitor" },
}
local MAX = 120
-- A field the dialog's width: `md` (460, tokens.luau `dialog.md`) less its
-- padding (`$space.5` each side, ds/dialog.luau).
local FIELD_W = 420

-- How long a name is as Droid counts it (UTF-16 units, as Factory's
-- input's `maxLength` and ws_start, new_workstream.rs, count it).
local function units(s: string): number
	local n = 0
	local ok = pcall(function()
		for _, c in utf8.codes(s) do
			n += if c >= 0x10000 then 2 else 1
		end
	end)
	return if ok then n else #s
end
-- The longest start of `s` within `max` units.
local function cut(s: string, max: number): string
	local n, stop = 0, 0
	for at, c in utf8.codes(s) do
		local w = if c >= 0x10000 then 2 else 1
		if n + w > max then
			return string.sub(s, 1, at - 1)
		end
		n += w
		stop = at
	end
	return s
end
-- A folder as this system writes it (a drive's path with its own
-- separators), and its last name.
local function shown_path(p: string): string
	if string.match(p, "^%a:[/\\]") then
		return (string.gsub(p, "/", "\\"))
	end
	return p
end
local function base_name(p: string): string
	local trimmed = string.gsub(p, "[/\\]+$", "")
	return string.match(trimmed, "([^/\\]+)$") or p
end

-- A field-shaped button opening a Dropdown's panel: ds/select.luau's trigger
-- (103-197), its fill, edge and ring, at a control's height; `square`, a
-- control's square (the name's symbol). What it holds is its children.
local field_button = ui.component(function(props: any): Node
	local hovered = ui.use_state(false)
	local menu = props.menu
	local function invalid(): boolean
		return props.invalid ~= nil and props.invalid()
	end
	return ui.button {
		id = props.button_id,
		label = props.label,
		h = control.H.md,
		w = if props.square then control.H.md else nil,
		w_full = not props.square,
		px = if props.square then nil else control.PAD.md,
		pr = if props.square then nil else "$space.2",
		gap = "$space.2",
		items = "center",
		justify = if props.square then "center" else nil,
		shrink = 0,
		rounded = control.RADIUS.md,
		border = 1,
		cursor = "pointer",
		expanded = function()
			return menu.open:get()
		end,
		bg = function()
			local lit = hovered:get() or menu.open:get()
			if material.see_through() then
				return if lit then "$zeron.field.glass_hover" else "$zeron.field.glass"
			end
			return if lit then "$zeron.field.hover" else "$zeron.field.bg"
		end,
		border_color = function()
			if invalid() then
				return "$zeron.field.edge_error"
			elseif menu.open:get() then
				return "$zeron.field.edge_focus"
			elseif hovered:get() then
				return "$zeron.field.edge_hover"
			end
			return "$zeron.field.edge"
		end,
		hover = {},
		active = {},
		focus = {
			outline = "$zeron.focus.width",
			outline_offset = "$zeron.focus.offset",
			outline_color = "$zeron.focus.ring",
		},
		on_hover = function(inside: boolean)
			hovered:set(inside)
			if menu.on_hover then
				menu.on_hover(inside)
			end
		end,
		on_click = function()
			menu.toggle()
		end,
		on_key = function(e)
			if not menu.open:peek() and (e.key == "ArrowDown" or e.key == "ArrowUp") then
				menu.toggle()
				return true
			end
			return false
		end,
		table.unpack(props),
	}
end)

return function(zeron, droid, parts)
	local M = {}
	local BranchField = require("./branch_field")(zeron, droid, parts)
	local opened = ui.state("droid.new_workstream.open", 0)
	-- The last open acted on: a dialog mounted again later (the Workstreams
	-- page left, then shown) opens nothing for it.
	local taken = ui.state("droid.new_workstream.taken", 0)
	local prefill = ui.state("droid.new_workstream.prefill", nil :: any)

	function M.open(fill: any?)
		prefill:set(fill)
		opened:set(opened:peek() + 1)
	end

	-- A Factory symbol's glyph (Flag's for one not known): also the
	-- sidebar row's (workstreams_section.luau).
	local function glyph(value: string): string
		for _, s in SYMBOLS do
			if s[1] == value then
				return s[3]
			end
		end
		return "flag"
	end
	M.glyph = glyph

	local Form = ui.component(function(props: { fill: any, open: State<boolean> }): Node
		local fill = props.fill or {}
		local name = ui.use_state(fill.title or "")
		local symbol = ui.use_state(fill.symbol or (if fill.hackbot == true then "shield" else "flag") :: string?)
		local folders = ui.use_state({} :: { any })
		local path = ui.use_state(fill.path :: string?)
		local checking = ui.use_state(false)
		local folder_error = ui.use_state(nil :: string?)
		local error = ui.use_state(nil :: string?)
		local busy = ui.use_state(false)
		-- The folder is a git repository (`isGitRepository`, R:1056990), and
		-- the branch field's choice with the branches it was made on.
		local git = ui.use_state(false)
		local branch = ui.use_state(nil :: any)
		-- Daemon (Hackbot HQ, deviation 237): the team's profile, the symbol
		-- it picks until one is chosen by hand, and the host the
		-- workstream's Droid daemon runs on (`ws_host`, asked as it's turned
		-- on: `{ platform, gateway }`, `false` when the ask failed).
		local hackbot = ui.use_state(fill.hackbot == true)
		local picked = ui.use_state(fill.symbol ~= nil and fill.symbol ~= (if fill.hackbot == true then "shield" else "flag"))
		local host = ui.use_state(nil :: any)
		local asked_host = false
		local function ask_host()
			if asked_host then
				return
			end
			asked_host = true
			droid.new_workstream.host():after(function(h: any)
				host:set(if type(h) == "table" then h else false)
			end, function()
				host:set(false)
			end)
		end
		if hackbot:peek() then
			ask_host()
		end
		-- (The bridge refuses the same host: new_workstream.rs `host_refusal`.)
		local function host_refused(): boolean
			local h = host:get()
			return hackbot:get() and h ~= nil and not (type(h) == "table" and h.platform == "linux")
		end

		-- The folder checked as it is picked; an answer for a folder since
		-- left (its check slower than the next pick's) says nothing.
		local function check(p: string?)
			folder_error:set(nil)
			git:set(false)
			if not p then
				return
			end
			checking:set(true)
			droid.new_workstream.check(p):after(function(c: any)
				if path:peek() == p then
					checking:set(false)
					folder_error:set(if type(c.error) == "string" then c.error else nil)
					git:set(c.git == true)
				end
			end, function(err: any)
				if path:peek() == p then
					checking:set(false)
					folder_error:set(parts.reason(err))
				end
			end)
		end
		droid.new_workstream.folders(zeron.context("session") and zeron.context("session").id or nil):after(function(f: any)
			folders:set(f.folders or {})
			if path:peek() == nil and f.start ~= nil and f.folders[f.start + 1] then
				path:set(f.folders[f.start + 1].path)
			end
			check(path:peek())
		end, parts.fail)

		-- (The name stops at 120 of Droid's units, as Factory's input's
		-- `maxLength` counts them and ws_start checks them.)
		ui.effect(function()
			local now = name:get()
			if units(now) > MAX then
				name:set(cut(now, MAX))
			end
		end)
		local function trimmed(): string
			return string.match(name:get(), "^%s*(.-)%s*$") or ""
		end
		local function can_start(): boolean
			local host_ok = not hackbot:get() or (host:get() ~= nil and not host_refused())
			return trimmed() ~= "" and path:get() ~= nil and not checking:get() and folder_error:get() == nil and not busy:get() and host_ok
		end
		local function space_of(p: string?): string?
			for _, f in folders:peek() do
				if f.path == p then
					return f.space
				end
			end
			return nil
		end
		local function start()
			if not can_start() then
				return
			end
			busy:set(true)
			error:set(nil)
			local p = path:peek() :: string
			local form = { title = trimmed(), symbol = symbol:peek(), path = p, space = space_of(p) or ui.null }
			local b = branch:peek()
			if git:peek() and b then
				form.choice = b.choice
				form.branches = b.branches
				-- (Start while the folder switches branch: refused with
				-- Factory's line, `Vef` prepareSubmit.)
				form.switching = b.switching == true
			end
			if hackbot:peek() then
				form.hackbot = true
			end
			droid.new_workstream.start(form):after(function(answer: any)
				busy:set(false)
				props.open:set(false)
				parts.open_chat(answer)
			end, function(err: any)
				busy:set(false)
				error:set(parts.reason(err))
			end)
		end

		local items = function(): { any }
			local out = {}
			for _, f in folders:get() do
				table.insert(out, { value = f.path, label = f.name, description = shown_path(f.path), icon = "folder" })
			end
			local p = path:get()
			if p and not space_of(p) then
				table.insert(out, { value = p, label = base_name(p), description = shown_path(p), icon = "folder" })
			end
			return out
		end
		-- What the folder field says: the project's name, or the folder's.
		local function chosen_name(): string?
			local p = path:get()
			if not p then
				return nil
			end
			for _, f in folders:get() do
				if f.path == p then
					return f.name
				end
			end
			return base_name(p)
		end
		local symbol_items = {}
		for _, s in SYMBOLS do
			table.insert(symbol_items, { value = s[1], label = s[2], icon = s[3] })
		end
		local function symbol_label(): string
			local s = symbol:get() or "flag"
			for _, x in SYMBOLS do
				if x[1] == s then
					return zeron.s("new_workstream.symbol_trigger", { symbol = x[2] })
				end
			end
			return zeron.s("new_workstream.symbol")
		end

		-- Zeron's form dialog (Edit project's, screens/shell/project_editor.luau
		-- 697-760): its words, its fields, its foot; Enter starts it
		-- (ds/dialog.luau's own confirm), never leaving a field.
		return Dialog {
			id = "droid-new-workstream",
			open = props.open,
			size = "md",
			title = zeron.t("new_workstream.title"),
			confirm = {
				label = zeron.t("new_workstream.start"),
				keep_open = true,
				busy = function(): boolean
					return busy:get()
				end,
				disabled = function(): boolean
					return not can_start()
				end,
				on_click = start,
			},
			cancel = zeron.t("new_workstream.cancel"),
			ui.column {
				w_full = true,
				gap = "$space.4",
				-- The name with its symbol: one label over the line (ds/field
				-- `label`), the symbol a control's square at the name box's
				-- height, the count under the box at its end.
				ui.column {
					w_full = true,
					gap = "$zeron.space.tight",
					field.label(zeron.t("new_workstream.name")),
					ui.row {
						w_full = true,
						gap = "$space.2",
						items = "start",
						Dropdown {
							value = symbol,
							items = symbol_items,
							search = false,
							label = symbol_label,
							on_choose = function()
								picked:set(true)
							end,
							trigger = function(menu: any): Node
								return field_button {
									button_id = "droid-new-workstream-symbol",
									label = symbol_label,
									menu = menu,
									square = true,
									ui.div {
										color = "$text.secondary",
										Icon {
											name = function(): any
												return glyph(symbol:get() or "flag")
											end,
											size = control.ICON.md,
										},
									},
								}
							end,
						},
						TextField {
							id = "droid-new-workstream-name",
							value = name,
							name = zeron.t("new_workstream.name"),
							placeholder = zeron.t("new_workstream.placeholder"),
							autofocus = true,
							grow = 1,
							min_w = 0,
							count = {
								of = function(): number
									return units(name:get())
								end,
								max = MAX,
								say = function(n: number): any
									return zeron.s("new_workstream.count", { count = n, max = MAX }), false
								end,
							},
						},
					},
				},
				-- The working directory: Zeron's field (its label, a box the
				-- width of the dialog, the location or the problem under it).
				field.wrap {
					w_full = true,
					label = zeron.t("new_workstream.working_directory"),
					hint = function(): string
						if checking:get() then
							return zeron.s("new_workstream.checking")
						end
						local p = path:get()
						-- (A git folder's note is the branch field's, under it.)
						if not p or git:get() then
							return ""
						end
						return zeron.s("new_workstream.location", { path = shown_path(p) })
					end,
					error = function(): string?
						return folder_error:get()
					end,
					box = Dropdown {
						value = path,
						items = items,
						search = zeron.t("new_workstream.search_folders"),
						label = zeron.t("new_workstream.working_directory"),
						width = FIELD_W,
						on_choose = function(p: string)
							path:set(p)
							check(p)
						end,
						actions = {
							{
								label = zeron.t("new_workstream.add_project"),
								icon = "plus",
								on_click = function()
									droid.folder(zeron.s("new_workstream.working_directory")):after(function(p: any)
										if type(p) == "string" then
											path:set(p)
											check(p)
										end
									end, function()
										-- (The window's folder dialog failed: said as
										-- the dialog's own failure, the folder kept.)
										error:set(zeron.s("new_workstream.picker_failed"))
									end)
								end,
							},
						},
						trigger = function(menu: any): Node
							return field_button {
								button_id = "droid-new-workstream-folder",
								label = zeron.t("new_workstream.working_directory"),
								menu = menu,
								invalid = function(): boolean
									return folder_error:get() ~= nil
								end,
								ui.div { shrink = 0, y = -0.5, color = "$text.secondary", Icon { name = "folder", size = control.ICON.md } },
								FadeText {
									function(): string
										return chosen_name() or zeron.s("new_workstream.working_directory")
									end,
									grow = 1,
									text_size = control.TEXT.md,
									color = function(): string
										return if path:get() then "$text.primary" else "$zeron.field.placeholder"
									end,
								},
								ui.switch(function(): string
									return if checking:get() then "checking" else "idle"
								end, {
									checking = ui.div { shrink = 0, StatusIcon { kind = "working", size = 14 } },
									idle = ui.div {
										shrink = 0,
										color = function(): string
											return if menu.open:get() then "$text.secondary" else "$text.tertiary"
										end,
										rotate = motion.spring(menu.open, { from = 0, to = 180, stiffness = 380, damping = 30 }),
										Icon { name = "alt-arrow-down", size = 14 },
									},
								}),
							}
						end,
					},
				},
				ui.show(function(): boolean
					return git:get() and path:get() ~= nil and not checking:get()
				end, BranchField {
					path = function(): string?
						return path:get()
					end,
					shown = shown_path,
					title = trimmed,
					out = branch,
					button = field_button,
					width = FIELD_W,
				}),
				-- Daemon (Hackbot HQ, deviation 237): the team's profile, one
				-- switch row as branch_field's "Run in a worktree", its
				-- capabilities under it once on, and the host refused when
				-- the workstream's Droid daemon isn't on Linux.
				ui.column {
					id = "droid-new-workstream-hackbot",
					w_full = true,
					gap = "$zeron.space.tight",
					ui.row {
						w_full = true,
						gap = "$space.2",
						items = "center",
						ui.div { shrink = 0, color = "$text.secondary", Icon { name = "shield-check", size = control.ICON.md } },
						ui.column {
							grow = 1,
							min_w = 0,
							gap = "$zeron.space.hair",
							ui.text {
								zeron.t("new_workstream.hackbot"),
								text_size = "$font.size.md",
								line_height = "$font.line.md",
								weight = "$font.weight.medium",
								color = "$text.primary",
							},
							Text { zeron.t("new_workstream.hackbot_profile"), style = "caption", tone = "tertiary", wrap = true },
						},
						Switch {
							value = hackbot,
							label = zeron.s("new_workstream.hackbot"),
							on_change = function(on: boolean)
								if not picked:peek() then
									symbol:set(if on then "shield" else "flag")
								end
								if on then
									ask_host()
								end
							end,
						},
					},
					ui.show(function(): boolean
						return hackbot:get()
					end, ui.column {
						class = "droid-new-workstream-capabilities",
						w_full = true,
						gap = "$zeron.space.hair",
						-- (Its words under the switch's name: past the glyph and its gap.)
						pl = "$space.5",
						Text { zeron.t("new_workstream.hackbot_caps_sandbox"), style = "caption", tone = "tertiary", wrap = true },
						Text { zeron.t("new_workstream.hackbot_caps_team"), style = "caption", tone = "tertiary", wrap = true },
					}),
					ui.show(host_refused, ui.row {
						class = "droid-new-workstream-host",
						role = "alert",
						w_full = true,
						gap = "$space.2",
						items = "center",
						color = "$danger",
						Icon { name = "danger-triangle", size = 14 },
						Text { zeron.t("new_workstream.hackbot_needs_linux"), style = "caption", tone = "danger", wrap = true, grow = 1 },
					}),
				},
				-- Start refused: Edit project's alert row (project_editor.luau
				-- 739-758).
				ui.show(function(): boolean
					return error:get() ~= nil
				end, ui.row {
					class = "droid-new-workstream-error",
					role = "alert",
					w_full = true,
					gap = "$space.2",
					items = "center",
					color = "$danger",
					Icon { name = "danger-triangle", size = 14 },
					ui.text {
						function(): string
							return error:get() or ""
						end,
						text_size = "$font.size.sm",
						wrap = true,
						grow = 1,
					},
				}),
			},
		}
	end)

	-- Mounted by the title bar's actions (workstreams_section.luau), which
	-- every route builds, so it opens over any page. Each open makes a
	-- fresh form (Factory keys the dialog by its prefill); closing leaves it
	-- in place so the dialog's own leave plays (ds/dialog.luau). An open is
	-- acted on once, wherever the page is: built again later (left, then
	-- shown), it opens nothing.
	function M.Dialog(): Node
		local open = ui.use_state(false)
		local form = ui.use_state(0)
		ui.effect(function()
			local n = opened:get()
			if n > taken:peek() then
				taken:set(n)
				form:set(n)
				open:set(true)
			end
		end)
		return ui.presence(function(): string
			local n = form:get()
			return if n > 0 then `form{n}` else "none"
		end, function(key: string): Node
			if key == "none" then
				return ui.div {}
			end
			return Form { fill = prefill:peek(), open = open }
		end)
	end


	-- The launch in its chat, over an empty transcript (`vnc`, Q6 (b)): in
	-- the transcript's flow, the list below it (`chat.transcript.head`;
	-- beside `chat.transcript` it lay under the list, R33's Discard).
	zeron.place {
		at = "hook:chat.transcript.head",
		after = function(): Node
			local session = zeron.context("session")
			if not session or type(session.id) ~= "string" then
				return ui.div {}
			end
			local chat: string = session.id
			local launch = function(): any
				local now = droid.launches()
				return if now then now[chat] else nil
			end
			return ui.presence(function(): string
				local l = launch()
				if not l then
					return ""
				end
				return if type(l.failed) == "string" then `failed\n{l.failed}` else `step\n{l.step}`
			end, function(key: string): Node
				local l = launch()
				if not l then
					return ui.div {}
				end
				local failed = if type(l.failed) == "string" then l.failed else nil
				local blocks: { Node } = {}
				if failed then
					table.insert(blocks, Callout {
						tone = "danger",
						title = zeron.t("launch.failed_title"),
						body = failed,
						action = {
							label = zeron.t("launch.discard"),
							on_click = function()
								droid.new_workstream.discard(chat):after(function(fill: any)
									-- (Its chat gone: the window goes home, as
									-- Factory's goes to its sessions list.)
									zeron.open("home")
									M.open(fill)
								end, parts.fail)
							end,
						},
					})
				end
				table.insert(blocks, Text { zeron.t("launch.title"), style = "title", heading = 2 })
				-- Daemon (Hackbot HQ, deviation 237): its team audits bounded
				-- slices, reports through the gateway and is steered from the
				-- composer; it has no shared folder and never asks.
				local hackbot = l.hackbot == true
				if not failed then
					table.insert(blocks, Text { zeron.t(if hackbot then "launch.hackbot_setting_up" else "launch.setting_up"), style = "body", tone = "secondary" })
				end
				table.insert(blocks, Text { zeron.t("launch.how"), style = "label" })
				local cards = if hackbot
					then { { "users-group-rounded", "hackbot_agents" }, { "shield-check", "hackbot_gateway" }, { "chat-round-line", "hackbot_steer" } }
					else { { "users-group-rounded", "agents" }, { "folder-with-files", "files" } }
				for _, card in cards do
					table.insert(blocks, ui.row {
						gap = "$space.2",
						items = "start",
						Icon { name = card[1] :: any, size = 16 },
						ui.column {
							gap = "$zeron.space.hair",
							min_w = 0,
							Text { zeron.t(`launch.{card[2]}_title`), style = "body" },
							Text { zeron.t(`launch.{card[2]}_body`), style = "caption", tone = "tertiary" },
						},
					})
				end
				if not failed then
					-- (Factory's shimmering step, `mnc`, in Zeron's working
					-- ring and words, as the review card's "Awaiting review".)
					table.insert(blocks, ui.row {
						role = "status",
						class = "droid-launch-step",
						gap = "$space.1",
						items = "center",
						StatusIcon { kind = "working", size = 12 },
						Text { zeron.t(`launch.step.{l.step}`), style = "caption", tone = "secondary" },
					})
				end
				return ui.column {
					id = "droid-launch",
					w_full = true,
					max_w = 720,
					px = "$space.6",
					pt = "$space.6",
					gap = "$space.3",
					table.unpack(blocks),
				}
			end, { w_full = true, items = "center" })
		end,
	}

	return M
end
