--!strict
-- Daemon's Droid plugin's Mission mode (B24e): its row in the access panel
-- of a new Droid chat's composer (`hook:chat.composer.modes`, HM1), the
-- onboarding dialog it opens, as Factory's new session does, and the
-- readiness report the dialog offers.
--
-- Factory: Mission is chosen on a new session only (`YHd({ enabled: ke &&
-- !Te })` R:851744); the dialog `ZOd` (R:791262) opens by `KHd` (R:845373):
-- Mission chosen, not dismissed for that folder in this run, and the
-- onboarding never seen (`has-seen-mission-onboarding`, `Dyd` R:719250) or
-- the folder's readiness gate not Ok. Continue (`$l` R:851772) dismisses it
-- for the folder, marks it seen and acknowledges the warning; Cancel leaves
-- Mission off. Mission is an interaction mode beside Spec, so it turns Plan
-- off (screens/chat/chat_modes). Words: `w5u` R:986679.
--
-- "Run agent readiness report" (gate NoReport, `x4c`) and "Fix agent
-- readiness report" (LowScore, `w4c`): Factory's leave Mission (Auto mode)
-- and open its web analytics (R:853493-853506); Daemon's leave Mission and
-- start a Droid chat in the folder sent Droid's own `/readiness-report` or
-- `/readiness-fix` (the user's Q9, decisions.md session 35), shown in the
-- transcript in those words (`chat.prompt_lines`, ds/transcript).
--
-- The composer's states reach a plugin read only, so a mode is asked
-- through `chat.mode_asked` (screens/chat/chat_modes).
--
-- New Mission (the Missions page, `M.new_mission`) opens a new chat and
-- switches Mission on there, as Factory's New Mission opens a new session
-- in Mission mode (its onboarding and gate as above); a new chat whose
-- model isn't Droid's gets Droid's first listed model first.

local Text = require("@ds/text")
local Switch = require("@ds/switch")
local Menu = require("@ds/menu")
local Dialog = require("@ds/dialog").Dialog

-- Droid's harness, as Zeron names it.
local HARNESS = "acp.daemon-droid"
-- Droid's commands the report buttons send, and the words each shows as.
local COMMANDS = { run = "/readiness-report", fix = "/readiness-fix" }

return function(zeron: any, droid: any)
	-- Folders whose dialog was answered in this run (Factory's `Bi`).
	local dismissed: { [string]: boolean } = {}
	local seen = zeron.store("mission.onboarding_seen", false)
	-- The dialog's state: the folder, its gate and the chat's model.
	local asking = ui.state("droid.mission_mode.asking", nil :: any)
	local open = ui.state("droid.mission_mode.open", false)

	-- The commands' words in the transcript (once loaded: what a plugin
	-- writes of the window's as it loads doesn't reach it).
	ui.after(0, function()
		local lines = ui.shared("chat.prompt_lines", {} :: { [string]: string })
		local now = table.clone(lines:peek() or {})
		now[COMMANDS.run] = zeron.s("mission.readiness.run")
		now[COMMANDS.fix] = zeron.s("mission.readiness.fix")
		lines:set(now)
	end)

	-- Mission asked on or off of the new chat.
	local mode_asked = ui.shared("chat.mode_asked", nil :: any)
	local asks = 0
	local function ask(on: boolean, model: string?)
		asks += 1
		mode_asked:set({ option = if model then nil else "missionMode", value = if on then "on" else "", model = model, seq = `{ui.now()}:{asks}` })
	end
	-- New Mission asked: Mission switched on in the next new chat shown.
	local wanted = ui.state("droid.mission_mode.wanted", false)
	local picking = false

	-- Mission switched on in `folder`: straight in, or the dialog first.
	local function switch_on(folder: string?, model: string?)
		if folder == nil or dismissed[folder] then
			ask(true)
			return
		end
		droid.mission.entry(folder):after(function(entry: any)
			local gate = if type(entry) == "table" then entry.gate else nil
			if seen:peek() and gate == nil then
				ask(true)
				return
			end
			asking:set({ folder = folder, gate = gate, model = model })
			open:set(true)
		end, function(err: any)
			zeron.toast(zeron.s("mission.mode.failed", { why = zeron.reason(err) }), { tone = "danger" })
		end)
	end

	-- The readiness report (`which`: "run" or "fix") in a new Droid chat in
	-- the folder, opened.
	local function report(which: string)
		local a = asking:peek() or {}
		local model: string? = a.model
		if model and string.sub(model, 1, #HARNESS + 1) == HARNESS .. "/" then
			model = string.sub(model, #HARNESS + 2)
		end
		zeron.new_chat({ prompt = COMMANDS[which], harness = HARNESS, model = model, cwd = a.folder }):after(function(sent: any)
			if type(sent) == "table" and sent.chat then
				zeron.open({ session = sent.chat })
			end
		end, function(err: any)
			zeron.toast(zeron.s("mission.readiness.failed", { why = zeron.reason(err) }), { tone = "danger" })
		end)
	end

	local function line(key: string, tone: string?): Node
		return Text { zeron.t(key), style = "caption", tone = tone or "secondary", wrap = true }
	end

	-- Which report the gate offers (`x4c`, `w4c`), if any.
	local function offered(): string?
		local gate = (asking:get() or {}).gate
		local state = if type(gate) == "table" then gate.state else nil
		return if state == "no_report" then "run" elseif state == "low_score" then "fix" else nil
	end

	-- The dialog, at the message box's head; and New Mission's switch, once
	-- the new chat is there (with Droid's model).
	zeron.place {
		at = "hook:chat.composer.head",
		after = function(): Node
			local new_chat = zeron.live("mode_new_chat")
			local harness = zeron.live("mode_harness")
			local folder = zeron.live("mode_folder")
			local model = zeron.live("mode_model")
			ui.effect(function()
				if not wanted:get() or not new_chat() then
					return
				end
				if harness() ~= HARNESS then
					if not picking then
						picking = true
						zeron.models(HARNESS):after(function(list: any)
							picking = false
							local first = if type(list) == "table" then list[1] else nil
							if first and first.id then
								ask(false, `{HARNESS}/{first.id}`)
							else
								wanted:set(false)
							end
						end, function(err: any)
							picking = false
							wanted:set(false)
							zeron.toast(zeron.s("mission.mode.failed", { why = zeron.reason(err) }), { tone = "danger" })
						end)
					end
					return
				end
				wanted:set(false)
				switch_on(folder(), model())
			end)
			local function body(): Node
				local a = asking:peek() or {}
				local gate = a.gate
				local lines: { [any]: any } = { gap = "$zeron.space.snug" }
				if not seen:peek() then
					for _, key in { "mission.onboarding.how", "mission.onboarding.how1", "mission.onboarding.how2", "mission.onboarding.how3", "mission.onboarding.how4", "mission.onboarding.concepts", "mission.onboarding.orchestrator", "mission.onboarding.workers", "mission.onboarding.milestones" } do
						table.insert(lines, line(key))
					end
					for _, key in { "mission.onboarding.warnings", "mission.onboarding.warn1", "mission.onboarding.warn2", "mission.onboarding.warn3" } do
						table.insert(lines, line(key, "danger"))
					end
				end
				if gate ~= nil then
					table.insert(lines, line("mission.onboarding.not_ready", "danger"))
					table.insert(lines, Text { tostring(gate.warning or ""), style = "caption", tone = "secondary", wrap = true })
				end
				return ui.column(lines)
			end
			-- (Built for the report it offers: a dialog's foot is made once.)
			return ui.presence(function(): string
				return offered() or ""
			end, function(which: string): Node
				return Dialog {
					id = "droid-mission-onboarding",
					open = open,
					size = "md",
					title = zeron.t("mission.onboarding.title"),
					cancel = zeron.t("mission.onboarding.cancel"),
					aside = if which ~= ""
						then {
							label = zeron.t(`mission.onboarding.{which}`),
							on_click = function()
								report(which)
							end,
						}
						else nil,
					confirm = {
						label = function(): string
							return zeron.s(if (asking:get() or {}).gate ~= nil then "mission.onboarding.proceed" else "mission.onboarding.continue")
						end,
						on_click = function()
							local a = asking:peek() or {}
							dismissed[a.folder] = true
							seen:set(true)
							if a.gate ~= nil then
								droid.mission.entry(a.folder, true):after(function() end, function(err: any)
									print(`droid: mission: the warning wasn't acknowledged: {zeron.reason(err)}`)
								end)
							end
							ask(true)
						end,
					},
					build = body,
				}
			end)
		end,
	}

	-- The row: on a new chat whose model is Droid's.
	zeron.place {
		at = "hook:chat.composer.modes",
		after = function(): Node
			local new_chat = zeron.context("mode_new_chat")
			local harness = zeron.context("mode_harness")
			if not new_chat or harness ~= HARNESS then
				return ui.div {}
			end
			local options = zeron.live("mode_options")
			local folder = zeron.live("mode_folder")
			local model = zeron.live("mode_model")
			local value = ui.computed(function(): boolean
				return (options() or {}).missionMode == "on"
			end)
			local function flip()
				if value:peek() then
					ask(false)
				else
					switch_on(folder(), model())
				end
			end
			-- (The switch's own state, kept to the chat's: its flip asks
			-- first, as above, and shows what the chat then is.)
			local shown = ui.state("droid.mission_mode.shown", value:peek())
			ui.effect(function()
				shown:set(value:get())
			end)
			local function switched(_on: boolean)
				shown:set(value:peek())
				flip()
			end
			local row: { [any]: any } = {
				id = "droid-mission-mode",
				on_click = flip,
				Menu.glyph("flag"),
				ui.column {
					grow = 1,
					min_w = 0,
					gap = "$zeron.space.hair",
					-- (Plan mode's row's words, as ds/composer.luau `plan_row`
					-- sets them: the two rows sit together in one panel.)
					ui.text {
						zeron.t("mission.mode.title"),
						text_size = "$font.size.md",
						line_height = "$font.line.md",
						weight = "$font.weight.medium",
						color = "$text.primary",
					},
					ui.text {
						zeron.t("mission.mode.hint"),
						text_size = "$font.size.sm",
						line_height = "$font.line.sm",
						color = "$text.tertiary",
						wrap = true,
					},
				},
				ui.div { self = "center", Switch { value = shown, label = zeron.t("mission.mode.title"), on_change = switched } },
			}
			Menu.look(row, true)
			return ui.row(row)
		end,
	}

	return {
		new_mission = function()
			wanted:set(true)
			zeron.open("home")
		end,
	}
end
