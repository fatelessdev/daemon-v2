--!strict
-- A finished mission worker's handoff, as a card first in its chat's
-- transcript (`chat.transcript.head`; decisions.md session 35, row 185):
-- "Handoff · Worker #3 · Retry backoff · Done in 9m 2s", what it says it
-- did (`salientSummary`), what it left undone, and the issues it found,
-- from the worker's completion (the TUI's Handoff viewer's fields; the
-- desktop app shows none). Decided in Rust (apps/zgx/src/plugins/droid/
-- mission.rs `handoff_card`); drawn here.
--
--   require("./mission_handoff")(zeron, droid)   placed once, at load

local Text = require("@ds/text")
local badge = require("@ds/badge")

return function(zeron: any, droid: any)
	local function card(h: any): Node
		local head = { zeron.s("mission.handoff.title"), h.label, h.name }
		if h.run then
			table.insert(head, zeron.s("mission.handoff.done_in", { run = h.run }))
		end
		local parts: { Node } = {
			Text { table.concat(head, " · "), style = "caption", tone = "secondary" },
		}
		if type(h.summary) == "string" then
			table.insert(parts, Text { h.summary, style = "body", wrap = true })
		end
		if type(h.left_undone) == "string" then
			table.insert(parts, Text { `{zeron.s("mission.handoff.left_undone")} · {h.left_undone}`, style = "caption", tone = "secondary", wrap = true })
		end
		if h.issues and #h.issues > 0 then
			local rows: { Node } = { Text { zeron.s("mission.handoff.issues"), style = "caption", tone = "secondary" } }
			for _, i in h.issues do
				table.insert(
					rows,
					ui.row {
						w_full = true,
						gap = "$space.2",
						items = "start",
						if i.blocking then badge.Badge { zeron.s("mission.handoff.blocking"), tone = "danger" } else Text { "•", style = "caption", tone = "secondary" },
						Text { i.text, style = "caption", grow = 1, min_w = 0, wrap = true },
					}
				)
			end
			table.insert(parts, ui.column { w_full = true, gap = "$space.1", table.unpack(rows) })
		end
		return ui.column {
			id = "droid-mission-handoff",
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
				table.unpack(parts),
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
			local mission = droid.mission_watch(function(): string?
				local o = of()
				-- (A worker's chat alone: the orchestrator's has no handoff.)
				return if o ~= nil and o ~= chat then o else nil
			end)
			local function handoff(): any
				local m, w = mission(), worker()
				if not m or m.state ~= "ready" or not w then
					return nil
				end
				local info = (m.workers or {})[w]
				return if info then info.handoff else nil
			end
			return ui.presence(function(): string
				local h = handoff()
				return if h then `{h.summary or ""}|{h.left_undone or ""}|{#(h.issues or {})}|{h.run or ""}` else ""
			end, function(key: string): Node
				local h = handoff()
				if key == "" or not h then
					return ui.div {}
				end
				return card(h)
			end, { w_full = true })
		end,
	}
end
