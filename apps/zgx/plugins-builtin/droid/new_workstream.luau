-- Daemon: New Workstream and its launch in the lead's chat (findings 5.26,
-- B22a and B22b), as the Factory desktop app's (`Kef` R:1057169, laid out
-- by `wnc` R:551171; the launch `AKd` R:861772, its welcome block `vnc`
-- R:550448; Discard `mKd` R:861726).
--
-- The dialog: the name with its symbol and its count (120 at most), the
-- working directory (this device's projects, "Add new project" the
-- window's folder dialog; 5.26 Q2) checked by Droid's daemon as it is
-- picked, the location note, then "↵ to start" (Q7: no "Beta"). Start makes
-- the lead's chat and opens it at once, the dialog closed; the launch runs
-- on in the proxy (new_workstream.rs). No branch field yet (Q4).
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

local Dialog = require("@ds/dialog").Dialog
local TextField = require("@ds/text_field")
local Dropdown = require("@ds/dropdown")
local Text = require("@ds/text")
local Kbd = require("@ds/kbd")
local Callout = require("@ds/banner").Callout
local Icon = require("@ds/icon")
local StatusIcon = require("@ds/status").StatusIcon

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

return function(zeron, droid, parts)
	local M = {}
	local opened = ui.state("droid.new_workstream.open", 0)
	local prefill = ui.state("droid.new_workstream.prefill", nil :: any)

	function M.open(fill: any?)
		prefill:set(fill)
		opened:set(opened:peek() + 1)
	end

	local function glyph(value: string): string
		for _, s in SYMBOLS do
			if s[1] == value then
				return s[3]
			end
		end
		return "flag"
	end

	local Form = ui.component(function(props: { fill: any, open: State<boolean> }): Node
		local fill = props.fill or {}
		local name = ui.use_state(fill.title or "")
		local symbol = ui.use_state(fill.symbol or "flag" :: string?)
		local folders = ui.use_state({} :: { any })
		local path = ui.use_state(fill.path :: string?)
		local checking = ui.use_state(false)
		local folder_error = ui.use_state(nil :: string?)
		local error = ui.use_state(nil :: string?)
		local busy = ui.use_state(false)

		local function check(p: string?)
			folder_error:set(nil)
			if not p then
				return
			end
			checking:set(true)
			droid.new_workstream.check(p):after(function(c: any)
				if path:peek() == p then
					checking:set(false)
					folder_error:set(if type(c.error) == "string" then c.error else nil)
				end
			end, function(err: any)
				checking:set(false)
				folder_error:set(parts.reason(err))
			end)
		end
		droid.new_workstream.folders(zeron.context("session") and zeron.context("session").id or nil):after(function(f: any)
			folders:set(f.folders or {})
			if path:peek() == nil and f.start ~= nil and f.folders[f.start + 1] then
				path:set(f.folders[f.start + 1].path)
			end
			check(path:peek())
		end, parts.fail)

		-- (The name stops at 120, as Factory's input's `maxLength`.)
		ui.effect(function()
			local now = name:get()
			if utf8.len(now) and (utf8.len(now) :: number) > MAX then
				name:set(string.sub(now, 1, (utf8.offset(now, MAX + 1) :: number) - 1))
			end
		end)
		local function trimmed(): string
			return string.match(name:get(), "^%s*(.-)%s*$") or ""
		end
		local function can_start(): boolean
			return trimmed() ~= "" and path:get() ~= nil and not checking:get() and folder_error:get() == nil and not busy:get()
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
			droid.new_workstream.start({ title = trimmed(), symbol = symbol:peek(), path = p, space = space_of(p) or ui.null }):after(function(answer: any)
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
				table.insert(out, { value = f.path, label = f.name, description = f.path })
			end
			local p = path:get()
			if p and not space_of(p) then
				table.insert(out, { value = p, label = p })
			end
			return out
		end
		local symbol_items = {}
		for _, s in SYMBOLS do
			table.insert(symbol_items, { value = s[1], label = s[2], icon = s[3] })
		end

		return Dialog {
			id = "droid-new-workstream",
			open = props.open,
			size = "lg",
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
				ui.row {
					w_full = true,
					gap = "$space.2",
					items = "start",
					Dropdown {
						id = "droid-new-workstream-symbol",
						value = symbol,
						items = symbol_items,
						search = false,
						icon = function(): string
							return glyph(symbol:get() or "flag")
						end,
						label = function(): string
							local s = symbol:get() or "flag"
							for _, x in SYMBOLS do
								if x[1] == s then
									return zeron.s("new_workstream.symbol_trigger", { symbol = x[2] })
								end
							end
							return zeron.s("new_workstream.symbol")
						end,
					},
					TextField {
						id = "droid-new-workstream-name",
						value = name,
						label = zeron.t("new_workstream.name"),
						placeholder = zeron.t("new_workstream.placeholder"),
						autofocus = true,
						grow = 1,
						count = {
							of = function(): number
								return utf8.len(name:get()) or 0
							end,
							max = MAX,
							say = function(n: number): any
								return zeron.s("new_workstream.count", { count = n, max = MAX }), false
							end,
						},
						on_commit = function()
							start()
						end,
					},
				},
				ui.column {
					w_full = true,
					gap = "$space.1",
					Text { zeron.t("new_workstream.working_directory"), style = "label" },
					Dropdown {
						id = "droid-new-workstream-folder",
						value = path,
						items = items,
						icon = "folder",
						placeholder = zeron.t("new_workstream.working_directory"),
						search = zeron.t("new_workstream.search_folders"),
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
										folder_error:set(zeron.s("new_workstream.picker_failed"))
									end)
								end,
							},
						},
					},
					Text {
						function(): string
							local e = folder_error:get()
							if e then
								return e
							end
							if checking:get() then
								return zeron.s("new_workstream.checking")
							end
							local p = path:get()
							return if p then zeron.s("new_workstream.location", { path = p }) else ""
						end,
						style = "caption",
						tone = function(): string
							return if folder_error:get() then "danger" else "tertiary"
						end,
					},
				},
				ui.show(function(): boolean
					return error:get() ~= nil
				end, Text { function(): string
					return error:get() or ""
				end, style = "caption", tone = "danger", class = "droid-new-workstream-error" }),
				ui.row {
					gap = "$space.1",
					items = "center",
					Kbd { keys = "enter" },
					Text { zeron.t("new_workstream.enter_to_start"), style = "caption", tone = "tertiary" },
				},
			},
		}
	end)

	-- Mounted where it opens from (the Workstreams page): a fresh form each
	-- time it opens (Factory keys the dialog by its prefill).
	function M.Dialog(): Node
		local open = ui.use_state(false)
		ui.effect(function()
			if opened:get() > 0 then
				open:set(true)
			end
		end)
		return ui.presence(function(): string
			return if open:get() then `open{opened:peek()}` else "closed"
		end, function(key: string): Node
			if key == "closed" then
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
									zeron.open({ plugin = "droid", page = "workstreams" })
									M.open(fill)
								end, parts.fail)
							end,
						},
					})
				end
				table.insert(blocks, Text { zeron.t("launch.title"), style = "title", heading = 2 })
				if not failed then
					table.insert(blocks, Text { zeron.t("launch.setting_up"), style = "body", tone = "secondary" })
				end
				table.insert(blocks, Text { zeron.t("launch.how"), style = "label" })
				for _, card in { { "users-group-rounded", "agents" }, { "folder-with-files", "files" } } do
					table.insert(blocks, ui.row {
						gap = "$space.2",
						items = "start",
						Icon { name = card[1] :: any, size = 16 },
						ui.column {
							gap = "$space.0_5",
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
