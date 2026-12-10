--!strict
-- A mission's header over the chat column (B24f; decisions.md session 35,
-- Q3 A: `hook:chat.transcript.head`) on its orchestrator's chat and its
-- workers', and a flag on its orchestrator's row in the sidebar (Q11 A).
--
-- Factory's header (`oLo` R:863828, `GKd` R:863521, `zKd` R:863377, words
-- `x5u` I:1662-1679): "⛬ MISSION" and the folder; the title (or
-- "Mission"); Time (`e3r`: hh:mm:ss of the active time, "—" without one;
-- its hover `$Kd`: active time, average per milestone and per feature,
-- `jri`), Progress (done/total) and Usage (tokens here, row 58); the state
-- bar: the state's dot, its word upper-cased (`NKd`; "RESUMING" while a
-- resume is under way), a bar filled to done/total in the state's tone
-- (`nLo`), and the action (`HKd`): Pause while Running or Orchestrator
-- turn (`interruptSession`, `t2` R:905712), Resume while Paused
-- (`addUserMessage(root, "[resume the mission]")`, `vPo` R:856401), then
-- Resuming, off, until the newest log entry changes (`_Vd` R:856397, kept
-- by the proxy: mission_watch.rs). What it shows is decided in Rust
-- (mission.rs `published`, `header`); drawn here.
--
-- On a worker's chat the title leads back: the mission's title, pressed,
-- opens the orchestrator's chat in place (Factory's "Orchestrator" row,
-- `VZu`), then "›" and the worker's title.
--
--   require("./mission_header")(zeron, droid)   placed once, at load

local Text = require("@ds/text")
local Button = require("@ds/button")
local Icon = require("@ds/icon")
local status = require("@ds/status")
local ProgressBar = require("@ds/progress").ProgressBar

-- `nLo`'s tones as Zeron's (as the Missions page has them).
local TONE: { [string]: string } = { active = "accent", done = "success", paused = "neutral", waiting = "warning" }
local DOT: { [string]: string } = { active = "$accent", done = "$success", paused = "$text.tertiary", waiting = "$warning" }

-- `e3r`: hh:mm:ss.
local function clock(ms: number?): string
	if ms == nil then
		return "—"
	end
	local s = math.floor(math.max(0, ms) / 1000)
	return string.format("%02d:%02d:%02d", s // 3600, (s // 60) % 60, s % 60)
end

-- `jri`: minutes as "12.5m", "1.3h".
local function span(minutes: number): string
	return if minutes >= 60 then string.format("%.1fh", minutes / 60) else string.format("%.1fm", minutes)
end

return function(zeron: any, droid: any)
	local function metric(label: string, value: Node, tip: string?): Node
		return ui.column {
			gap = "$zeron.space.hair",
			items = "end",
			tooltip = tip,
			Text { label, style = "caption", tone = "tertiary" },
			value,
		}
	end

	local function header(chat: string, orchestrator: string, h: any, worker_title: string?): Node
		-- (Ticking each second while the mission's clock runs.)
		local now = ui.state("droid.mission_header.now", os.time() * 1000)
		if h.active_from then
			local stop = ui.every(1000, function()
				now:set(os.time() * 1000)
			end)
			ui.on_cleanup(stop)
		end
		local function active(): number?
			if h.active_from then
				return math.max(0, now:get() - h.active_from)
			end
			return h.active_ms
		end
		local function tip(): string?
			local a = active()
			if a == nil then
				return nil
			end
			local minutes = a / 60000
			local lines = { zeron.s("mission.header.active_time", { time = span(minutes) }) }
			if (h.milestones or 0) > 0 then
				table.insert(lines, zeron.s("mission.header.avg_milestone", { time = span(minutes / h.milestones) }))
			end
			if (h.total or 0) > 0 then
				table.insert(lines, zeron.s("mission.header.avg_feature", { time = span(minutes / h.total) }))
			end
			return table.concat(lines, "\n")
		end
		local title = if type(h.title) == "string" and h.title ~= "" then h.title else zeron.s("mission.header.untitled")
		local heading: Node = if worker_title
			then ui.row {
				min_w = 0,
				items = "center",
				gap = "$space.1",
				Button {
					id = "droid-mission-header-back",
					tone = "ghost",
					size = "xs",
					label = zeron.s("mission.header.back", { title = title }),
					on_click = function()
						zeron.open({ session = orchestrator })
					end,
					title,
				},
				Text { "›", style = "label", tone = "tertiary" },
				Text { worker_title, style = "label", truncate = true, min_w = 0 },
			}
			else Text { title, style = "label", truncate = true, min_w = 0 }
		local action: Node = if h.can_pause
			then Button {
				id = "droid-mission-pause",
				tone = "secondary",
				size = "xs",
				on_click = function()
					droid.mission.pause(orchestrator):after(function() end, function(err: any)
						zeron.toast(zeron.s("mission.header.pause_failed", { why = zeron.reason(err) }), { tone = "danger" })
					end)
				end,
				zeron.t("mission.header.pause"),
			}
			elseif h.resuming then Button {
				id = "droid-mission-resuming",
				tone = "secondary",
				size = "xs",
				disabled = true,
				status.Spinner { size = 12 },
				zeron.t("mission.header.resuming"),
			}
			elseif h.can_resume then Button {
				id = "droid-mission-resume",
				tone = "secondary",
				size = "xs",
				on_click = function()
					droid.mission.resume(orchestrator):after(function() end, function(err: any)
						zeron.toast(zeron.s("mission.header.resume_failed", { why = zeron.reason(err) }), { tone = "danger" })
					end)
				end,
				zeron.t("mission.header.resume"),
			}
			else ui.div {}
		local total = tonumber(h.total) or 0
		local done = tonumber(h.done) or 0
		return ui.column {
			id = "droid-mission-header",
			w_full = true,
			px = "$space.6",
			pt = "$space.4",
			ui.column {
				w_full = true,
				gap = "$space.2",
				p = "$space.3",
				rounded = "$radius.md",
				border = 1,
				border_color = "$border",
				ui.row {
					w_full = true,
					items = "center",
					gap = "$space.4",
					ui.column {
						grow = 1,
						min_w = 0,
						gap = "$zeron.space.hair",
						Text {
							if type(h.folder) == "string" and h.folder ~= "" then `{zeron.s("mission.header.mission")} · {h.folder}` else zeron.s("mission.header.mission"),
							style = "caption",
							tone = "tertiary",
							truncate = true,
							min_w = 0,
						},
						heading,
					},
					metric(zeron.s("mission.header.time"), Text {
						function(): string
							return clock(active())
						end,
						style = "label",
						tabular = true,
					}, tip()),
					metric(zeron.s("mission.header.progress"), Text { `{done}/{total}`, style = "label", tabular = true }),
					if h.tokens then metric(zeron.s("mission.header.usage"), Text { h.tokens, style = "label", tabular = true }) else nil,
				},
				ui.row {
					w_full = true,
					items = "center",
					gap = "$space.2",
					ui.div { w = 6, h = 6, shrink = 0, rounded = "$radius.full", bg = DOT[h.tone] or DOT.active },
					Text { h.word, id = "droid-mission-state", style = "caption", weight = "$font.weight.medium", tone = "secondary" },
					ui.div {
						grow = 1,
						min_w = 0,
						ProgressBar {
							value = function(): number?
								return if total > 0 then done / total else 0
							end,
							tone = (TONE[h.tone] or "accent") :: any,
							size = "thin",
							w_full = true,
							label = `{done}/{total}`,
						},
					},
					action,
				},
			},
		}
	end

	zeron.place {
		at = "hook:chat.transcript.head",
		after = function(): Node
			local session = zeron.context("session")
			if not session or type(session.id) ~= "string" then
				return ui.div {}
			end
			local chat: string = session.id
			local of = droid.mission_of(chat)
			local worker = droid.mission_worker(chat)
			local mission = droid.mission_watch(of)
			return ui.presence(function(): string
				local m, o = mission(), of()
				if not m or m.state ~= "ready" or not m.header or not o then
					return ""
				end
				local h, w = m.header, worker()
				local info = if w then (m.workers or {})[w] else nil
				return table.concat({ o, h.word, h.tone, h.title or "", h.folder or "", tostring(h.done), tostring(h.total), tostring(h.milestones), tostring(h.active_ms or ""), tostring(h.active_from or ""), h.tokens or "", tostring(h.can_pause), tostring(h.can_resume), tostring(h.resuming), if info then info.title or "" else "" }, "|")
			end, function(key: string): Node
				local m, o = mission(), of()
				if key == "" or not m or not o then
					return ui.div {}
				end
				local w = worker()
				local info = if w then (m.workers or {})[w] else nil
				return header(chat, o, m.header, if o ~= chat then (if info then info.title else "") else nil)
			end, { w_full = true })
		end,
	}

	-- The sidebar's mark: a flag and "Mission · 3/6 features" on the row of
	-- a mission's orchestrator chat (Q11 A, `zeron.place` on Zeron's row).
	zeron.place {
		at = ".session-title",
		after = function(): Node
			local session = zeron.context("session")
			if not session or type(session.id) ~= "string" then
				return ui.div {}
			end
			local chat: string = session.id
			local of = droid.mission_of(chat)
			local mission = droid.mission_watch(function(): string?
				local o = of()
				return if o == chat then o else nil
			end)
			return ui.show(function(): boolean
				return of() == chat
			end, ui.row {
				id = "droid-mission-mark",
				shrink = 0,
				items = "center",
				gap = "$space.1",
				pl = "$space.1",
				Icon { name = "flag", size = 12, color = "$text.tertiary" },
				Text {
					function(): string
						local m = mission()
						local h = if m and m.state == "ready" then m.header else nil
						if h and (tonumber(h.total) or 0) > 0 then
							return zeron.s("mission.mark.features", { done = h.done, total = h.total })
						end
						return zeron.s("mission.mark.title")
					end,
					style = "caption",
					tone = "tertiary",
					tabular = true,
				},
			})
		end,
	}
end
