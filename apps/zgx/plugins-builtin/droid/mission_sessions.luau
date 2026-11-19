--!strict
-- A mission's Sessions tab (Droid 1.0), the Factory desktop app's mission
-- sidebar (`VZu` R:1054160-1054520, rules R:1053730-1054160, words `k5u`
-- I:1719-1731) as a plugin tab in the chat panel of the mission's
-- orchestrator and workers (decisions.md session 35, "Sessions list and a
-- worker: D"; Factory puts it in the app's sidebar's place):
--
-- - the filter All / Workers / Validators (`UZu`; "No sessions match this
--   filter.");
-- - the Orchestrator first, its line "Awaiting your input" or how long ago
--   it last moved, pressed back to the orchestrator's chat;
-- - the sessions by milestone (Unassigned first with no heading, then
--   "Milestone {n}: {title}"), each "Worker #3 · Retry backoff", its line
--   (what it is doing, else its age), its unread mark, Daemon's run time
--   once done (row 184); pressed, its chat opens in place, beside with Ctrl
--   held (mission_tab.luau `open_worker`).
--
-- What each says is decided in Rust (apps/zgx/src/plugins/droid/
-- mission.rs `published`'s `sessions`); the tab draws it.
--
--   local Sessions = require("./mission_sessions")(zeron, droid, Mission)
--   Sessions.KIND, Sessions.tab(panel, chat), Sessions.View { chat }

local Text = require("@ds/text")
local badge = require("@ds/badge")
local Segmented = require("@ds/segmented")
local ListRow = require("@ds/list_row").ListRow
local status = require("@ds/status")

local FILTERS = { "all", "workers", "validators" }
-- Which role each filter keeps.
local ROLE: { [string]: string } = { workers = "worker", validators = "validator" }

return function(zeron: any, droid: any, Mission: any)
	local M = {}
	M.KIND = "droid-mission-sessions"

	function M.tab(panel: any, chat: string)
		panel.open_tab {
			kind = M.KIND,
			title = zeron.s("mission.sessions.tab"),
			icon = "list",
			data = { chat = chat, key = `{M.KIND}:{chat}` },
		}
	end

	local function row(id: string?, label: string, line: string?, trail: Node?, on_click: () -> ()): Node
		return ListRow {
			id = id,
			class = "droid-mission-session-row",
			label = label,
			on_click = on_click,
			ui.row {
				w_full = true,
				px = "$space.2",
				py = "$space.1",
				gap = "$space.2",
				items = "center",
				ui.column {
					grow = 1,
					min_w = 0,
					Text { label, style = "body", truncate = true, min_w = 0 },
					if line then Text { line, style = "caption", tone = "secondary", truncate = true, min_w = 0 } else nil,
				},
				trail,
			},
		}
	end

	M.View = ui.component(function(props: { chat: string? }): Node
		local chat = props.chat or ""
		local mission = droid.mission_watch(chat)
		local filter = ui.use_state("all")
		local function ready(): any
			local m = mission()
			return if m and m.state == "ready" then m else nil
		end
		local function key(): string
			local m = ready()
			if not m then
				return ""
			end
			local out = { filter:get(), m.sessions.orchestrator.line or "" }
			for _, g in m.sessions.groups do
				for _, s in g.sessions do
					table.insert(out, `{s.session}|{s.line or ""}|{tostring(s.unread)}|{tostring(s.working)}|{s.run or ""}`)
				end
			end
			return table.concat(out, "\n")
		end
		local options: { any } = {}
		for _, f in FILTERS do
			table.insert(options, { value = f, label = zeron.t(`mission.sessions.filter.{f}`) })
		end
		return ui.column {
			id = "droid-mission-sessions",
			w_full = true,
			h_full = true,
			gap = "$space.3",
			p = "$space.4",
			Segmented { id = "droid-mission-sessions-filter", value = filter, options = options, label = zeron.t("mission.sessions.filter_label") },
			ui.presence(key, function(_key: string): Node
				local m = ready()
				if not m then
					return ui.div {}
				end
				local o = m.sessions.orchestrator
				local list: { Node } = {
					row("droid-mission-orchestrator", zeron.s("mission.sessions.orchestrator"), o.line, nil, function()
						zeron.open({ session = chat })
					end),
				}
				local f = filter:peek()
				local any = false
				for _, g in m.sessions.groups do
					local rows: { Node } = {}
					for _, s in g.sessions do
						if f == "all" or ROLE[f] == s.role then
							local trail: { Node } = {}
							if s.working then
								table.insert(trail, status.Spinner { size = 12 })
							end
							if s.run then
								table.insert(trail, Text { s.run, style = "caption", tone = "tertiary" })
							end
							if s.unread then
								table.insert(trail, badge.Dot { tone = "accent" })
							end
							table.insert(
								rows,
								row(nil, `{s.label} · {s.name}`, s.line, ui.row { gap = "$space.2", items = "center", table.unpack(trail) }, function()
									Mission.open_worker(chat, s.session)
								end)
							)
						end
					end
					if #rows > 0 then
						any = true
						if g.heading then
							table.insert(list, Text { g.heading, style = "caption", tone = "tertiary", px = "$space.2", pt = "$space.2" })
						end
						for _, r in rows do
							table.insert(list, r)
						end
					end
				end
				if not any and f ~= "all" then
					table.insert(list, Text { zeron.t("mission.sessions.none"), style = "caption", tone = "tertiary", px = "$space.2" })
				end
				return ui.scroll { w_full = true, grow = 1, ui.column { w_full = true, gap = "$zeron.list.gap", table.unpack(list) } }
			end, { w_full = true, grow = 1 }),
		}
	end)

	return M
end
