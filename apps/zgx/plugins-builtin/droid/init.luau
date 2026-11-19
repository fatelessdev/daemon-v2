--!strict
-- Droid in Daemon: a page of the plugin's own in the sidebar ("pages.add"),
-- Workstreams, listing this device's workstreams (a lead session and the
-- agents it spawned, GLOSSARY.md) as the GPUI sidebar's section lists them,
-- each row the lead's name, how many agents it has and what its team most
-- needs (a question, an approval, an agent at work); pressed, it opens the
-- lead's chat. The rows come shaped
-- and ordered from the app's proxy (droid.luau, apps/zgx/src/plugins/
-- droid.rs): the plugin draws them and decides nothing.
--
-- Plain design-system rows for now (`@ds`, as lent to plugins): the page's
-- real design waits on its mockups.
--
-- Automations (auto_page.luau): a second page of its own, under
-- Workstreams in the sidebar, as Workstreams is (deviation 116); and a
-- workstream's Automations tab in its lead's chat panel ("panel.tabs"),
-- opened from the panel's empty page (its letter, A) while the chat is a
-- lead's.
--
-- A Ledger workstream's Migration tab (ledger_pane.luau), the progress
-- report its orchestrator keeps, in its lead's chat panel beside
-- Automations, opened from the panel's empty page (its letter, M) while the
-- chat is a Ledger lead's.
--
-- A workstream's Shared files tab (files_tab.luau), its shared folder's
-- explorer, in its lead's chat panel, opened from the panel's empty page
-- (its own row, letter D: 5.25 Q2, deviation 167) while the chat is a
-- lead's, and from Migration's documents and Automations' "Open skills"
-- (files_link.luau).
--
-- And Droid's status line (status_line.luau): compacting, or a model retry,
-- said in a Droid chat's turn's working word's place.
--
-- A Droid chat's session commands (session_commands.luau): `/compress`,
-- `/handoff` and `/create-skill` as they finish, and the context breakdown
-- (context_breakdown.luau) a click on Zeron's context ring opens.
--
-- A spec's or mission proposal's review (plan_pane.luau): the chat panel's
-- Plan tab, as the Factory desktop app's review panel.
--
-- A mission's Mission tab (mission_tab.luau, B24c): Factory's mission
-- panel in the chat panel of the mission's orchestrator and workers,
-- opened every time one of their chats is, and from the panel's empty page
-- (letter M: a mission chat is never a Ledger lead, whose Migration row M
-- is). Its Sessions tab (mission_sessions.luau, B24d), letter W, and a
-- finished worker's handoff card first in its chat (mission_handoff.luau).

local zeron = require("./zeron")("droid")
local droid = require("./droid")("droid")
local ListRow = require("@ds/list_row").ListRow
local Text = require("@ds/text")
local EmptyState = require("@ds/empty_state")
local PanelHome = require("@ds/panel_home")

type Row = { id: string, chat: string?, title: string?, agents: number, state: string }

local automations = require("./auto_page")(zeron, droid)
local parts = automations.parts
local ledger = require("./ledger_pane")(zeron, droid, parts)
-- New Workstream, opened from this page's head and its empty state for now
-- (5.26 Q10), and the launch in the lead's chat (new_workstream.luau).
local new_workstream = require("./new_workstream")(zeron, droid, parts)
local Button = require("@ds/button")
-- Session Defaults, in Settings under "Daemon" first, as Factory's nav has
-- it (session_defaults.luau; B26b).
require("./session_defaults")(zeron, droid, parts)
-- Then Missions and Workstream Defaults, as Factory's nav orders them
-- (mission_defaults.luau, workstream_defaults.luau; B26d).
require("./mission_defaults")(zeron, droid, parts)
require("./workstream_defaults")(zeron, droid, parts)
-- Then Custom Models (custom_models.luau; B26e).
require("./custom_models")(zeron, droid, parts)
-- Then Worktrees (worktrees_page.luau; B27d).
require("./worktrees_page")(zeron, droid, parts)
-- And the archive guard, with the worktree delete dialog over every page
-- (archive_guard.luau; B27f, hook A1).
require("./archive_guard")(zeron, droid, parts)
-- The model picker's "Set defaults for {mode} Mode", asked by its gear on
-- the Droid tab (mode_defaults.luau; B26h, hook M1).
require("./mode_defaults")(zeron, droid, parts)
-- Workstream settings, in Settings under "Daemon", and the leads' "Settings"
-- (workstream_settings.luau; B22d).
require("./workstream_settings")(zeron, droid, parts)

-- Droid's status line in a Droid chat's turn's working word's place
-- (status_line.luau; deviation 43).
require("./status_line")(zeron, droid)

-- What a Droid chat's typed `/compress`, `/handoff` and `/create-skill`
-- come to (a toast, the new chat, the dialog), a handoff's continuation
-- note, and the context breakdown a click on the ring opens
-- (session_commands.luau; B15a).
require("./session_commands")(zeron, droid)

-- A Droid chat's scheduled loops, Factory's pill over its message box
-- (loops.luau; findings 5.16, 5.32 A).
require("./loops")(zeron, droid)

-- Droid's sessions found by what they say, in the command palette
-- (session_search.luau; B15c).
require("./session_search")(zeron, droid)

-- A row pressed opens its lead's chat, as the GPUI section's row does
-- (crates/ui/src/shell/workstreams_section.rs `render_workstream_row`): the
-- proxy answers with the chat that holds it, else a new one resumed on the
-- lead (shell.rs `resume_mission`), and says why when it can't
-- ("Couldn't resume the mission: …", the GPUI app's words).
local function open(id: string)
	droid.workstream.open(id):after(parts.open_chat, function(err: any)
		parts.fail(zeron.s("workstreams.resume_failed", { err = parts.reason(err) }))
	end)
end

local function row(w: Row): Node
	local title = w.title or zeron.s("workstreams.untitled")
	local said = zeron.s("workstreams.agents", { n = w.agents })
	if w.state ~= "idle" then
		said = `{said} · {zeron.s(`workstreams.state.{w.state}`)}`
	end
	return ListRow {
		class = "droid-workstream-row",
		label = title,
		on_click = function()
			open(w.id)
		end,
		ui.column {
			w_full = true,
			px = "$space.3",
			py = "$space.2",
			gap = "$space.1",
			Text { title, style = "body", truncate = true, min_w = 0 },
			Text { said, style = "caption", tone = "tertiary", truncate = true, min_w = 0 },
		},
	}
end

zeron.page {
	id = "workstreams",
	title = zeron.t("page.workstreams"),
	build = function(): Node
		local rows = droid.workstreams()
		return ui.column {
			id = "droid-workstreams",
			w_full = true,
			h_full = true,
			p = "$space.6",
			gap = "$space.4",
			ui.row {
				w_full = true,
				items = "center",
				justify = "between",
				Text { zeron.t("page.workstreams"), style = "title", heading = 1 },
				Button {
					id = "droid-new-workstream-open",
					size = "sm",
					on_click = function()
						new_workstream.open(nil)
					end,
					zeron.t("new_workstream.title"),
				},
			},
			new_workstream.Dialog(),
			-- (Drawn again as a row moves: its words are the key.)
			ui.presence(function(): string
				local now = rows()
				if now == nil then
					return "unheard"
				end
				local key = {}
				for _, w in now :: { Row } do
					table.insert(key, `{w.id}|{w.title or ""}|{w.agents}|{w.state}`)
				end
				return table.concat(key, "\n")
			end, function(key: string): Node
				local now = rows()
				if now == nil then
					return ui.column {}
				end
				if #now == 0 then
					return EmptyState {
						icon = "list",
						title = zeron.t("workstreams.empty"),
						action = {
							label = zeron.t("new_workstream.title"),
							on_click = function()
								new_workstream.open(nil)
							end,
						},
					}
				end
				local list: { Node } = {}
				for _, w in now :: { Row } do
					table.insert(list, row(w))
				end
				return ui.column { w_full = true, table.unpack(list) }
			end, { w_full = true }),
		}
	end,
}

-- The Missions page, "Mission Control" (missions_page.luau, B24b): Droid
-- 1.0's missions, beside Workstreams (5.27 Q12), with Factory's name and
-- flag (`uf.MissionControl` R:639236). New Mission opens a new chat in
-- Mission mode; Mission mode in a new Droid chat's access panel, and its
-- onboarding (mission_mode.luau, B24e).
local mission_mode = require("./mission_mode")(zeron, droid)
local MissionsPage = require("./missions_page")(zeron, droid, parts, mission_mode)
zeron.page {
	id = "missions",
	title = zeron.t("page.missions"),
	icon = "flag",
	build = function(_page: any): Node
		return MissionsPage {}
	end,
}

local PANE = "droid-automations"

zeron.page {
	id = "automations",
	title = zeron.t("page.automations"),
	icon = "clock-circle",
	build = function(_page: any): Node
		return automations.Page {}
	end,
}

zeron.tab(PANE, function(tab: any): Node
	-- (The panel read here, in the place's build: what "Open skills" opens
	-- the Shared files tab in.)
	return automations.Pane { chat = if type(tab.data) == "table" then tab.data.chat else nil, panel = zeron.context("panel") }
end)

local MIGRATION = "droid-migration"

zeron.tab(MIGRATION, function(tab: any): Node
	return ledger.View { chat = if type(tab.data) == "table" then tab.data.chat else nil, panel = zeron.context("panel") }
end)

local Link = require("./files_link")(zeron, droid)
Link.follow()
local shared_files = require("./files_tab")(zeron, droid)
zeron.tab(Link.KIND, function(tab: any): Node
	return shared_files.View { chat = if type(tab.data) == "table" then tab.data.chat else nil }
end)

-- A workstream's Agents tab, its roster (agents_tab.luau, B17b): a tab in
-- the lead's chat panel, the count of agents waiting on you on its chip
-- (Factory's Agents button's badge, `ehn` R:785178-785187).
local Agents = automations.agents
-- Its attention card and activity line over the lead's message box
-- (lead_cards.luau, findings 5.11).
require("./lead_cards")(zeron, droid, Agents)
zeron.tab(Agents.KIND, function(tab: any): Node
	return Agents.View { chat = if type(tab.data) == "table" then tab.data.chat else nil, panel = zeron.context("panel") }
end)
zeron.place {
	at = ".panel-tab-end",
	before = function(): Node
		if zeron.read("plugin_tab") ~= `droid:{Agents.KIND}` then
			return ui.div {}
		end
		local panel = zeron.context("panel")
		return Agents.Badge(if panel then panel.session else nil)
	end,
}

-- A spec's or mission proposal's review in the chat panel's Plan tab
-- (plan_pane.luau, plan_bar.luau): opened as the chat's review comes, and
-- from its card in the chat (ui/ds/review_card.luau,
-- ui/screens/chat/review_open.luau).
local plan = require("./plan_pane")(zeron, droid)
zeron.tab(plan.KIND, plan.Tab)
plan.opener()

local Mission = require("./mission_tab")(zeron, droid)
zeron.tab(Mission.KIND, function(tab: any): Node
	return Mission.View { chat = if type(tab.data) == "table" then tab.data.chat else nil }
end)
Mission.opener()
local Sessions = require("./mission_sessions")(zeron, droid, Mission)
zeron.tab(Sessions.KIND, function(tab: any): Node
	return Sessions.View { chat = if type(tab.data) == "table" then tab.data.chat else nil }
end)
-- The mission's header over its chats, and its flag in the sidebar (B24f;
-- before the handoff card, which follows it at the transcript's head).
require("./mission_header")(zeron, droid)
require("./mission_handoff")(zeron, droid)

-- The panel's empty page: Migration, Shared files and Automations, in the
-- order of Factory's right pane launcher (`nMd`, R:784876: progress, then
-- files, then automations), after Zeron's own rows: Migration only on a
-- Ledger lead's chat (`mi`, R:906816), Shared files and Automations on any
-- lead's; their letters M, D and A (`panel_key`, as the Git plugin's C and
-- H). Shared files is a row of its own beside Zeron's Files (5.25 Q2:
-- Factory's launcher names it "Files", `l6u`; deviation 167).
zeron.place {
	at = "hook:panel.empty",
	after = function(): Node
		local session = zeron.context("session")
		local panel = zeron.context("panel")
		if not session or not panel then
			return ui.div {}
		end
		local teams = droid.workstreams()
		local mission_of = droid.mission_of(session.id)
		local function lead(): boolean
			return automations.sessions_of(teams(), session.id) ~= nil
		end
		local function ledgered(): boolean
			return ledger.offered(teams(), session.id)
		end
		local function open()
			panel.open_tab {
				kind = PANE,
				title = zeron.s("automations.pane.tab"),
				icon = "clock-circle",
				data = { chat = session.id, key = `{PANE}:{session.id}` },
			}
		end
		local function open_migration()
			panel.open_tab {
				kind = MIGRATION,
				title = zeron.s("progress.tab"),
				icon = "checklist",
				data = { chat = session.id, key = `{MIGRATION}:{session.id}` },
			}
		end
		local key = zeron.live("panel_key")
		local now = key()
		local seen = if type(now) == "table" then now.n else nil
		ui.effect(function()
			local k = key()
			if type(k) ~= "table" or k.n == seen then
				return
			end
			seen = k.n
			local letter = string.upper(tostring(k.key or ""))
			if letter == "M" and mission_of() then
				ui.after(0, function()
					Mission.tab(panel, mission_of() :: string)
				end)
			elseif letter == "W" and mission_of() then
				ui.after(0, function()
					Sessions.tab(panel, mission_of() :: string)
				end)
			elseif letter == "A" and lead() then
				ui.after(0, open)
			elseif letter == "M" and ledgered() then
				ui.after(0, open_migration)
			elseif letter == "D" and lead() then
				ui.after(0, function()
					Link.tab(panel)
				end)
			elseif letter == "G" and lead() then
				ui.after(0, function()
					Agents.tab(panel)
				end)
			end
		end)
		return ui.column {
			w_full = true,
			gap = "$zeron.list.gap",
			ui.show(function(): boolean
				return mission_of() ~= nil
			end, PanelHome.Choice {
				id = "droid-open-mission",
				icon = "flag",
				label = zeron.t("mission.tab") :: any,
				key = "M",
				on_click = function()
					local orchestrator = mission_of()
					if orchestrator then
						Mission.tab(panel, orchestrator)
					end
				end,
			}),
			ui.show(function(): boolean
				return mission_of() ~= nil
			end, PanelHome.Choice {
				id = "droid-open-mission-sessions",
				icon = "list",
				label = zeron.t("mission.sessions.tab") :: any,
				key = "W",
				on_click = function()
					local orchestrator = mission_of()
					if orchestrator then
						Sessions.tab(panel, orchestrator)
					end
				end,
			}),
			ui.show(lead, ui.column {
				id = "droid-empty-rows",
				w_full = true,
				gap = "$zeron.list.gap",
				-- (Agents first: the roster is the workstream pane's own tab,
				-- Factory's Agents button beside the launcher, `ehn`.)
				PanelHome.Choice {
					id = "droid-open-agents",
					icon = "bot",
					label = zeron.t("agents.tab") :: any,
					key = "G",
					on_click = function()
						Agents.tab(panel)
					end,
				},
				ui.show(ledgered, PanelHome.Choice {
					id = "droid-open-migration",
					icon = "checklist",
					label = zeron.t("progress.tab") :: any,
					key = "M",
					on_click = open_migration,
				}),
				PanelHome.Choice {
					id = "droid-open-files",
					icon = "folder",
					label = zeron.t("files.tab") :: any,
					key = "D",
					on_click = function()
						Link.tab(panel)
					end,
				},
				PanelHome.Choice {
					id = "droid-open-automations",
					icon = "clock-circle",
					label = zeron.t("automations.pane.tab") :: any,
					key = "A",
					on_click = open,
				},
			}),
		}
	end,
}
