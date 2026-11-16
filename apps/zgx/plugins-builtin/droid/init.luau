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
-- And Droid's status line (status_line.luau): compacting, or a model retry,
-- said in a Droid chat's turn's working word's place.

local zeron = require("./zeron")("droid")
local droid = require("./droid")("droid")
local ListRow = require("@ds/list_row").ListRow
local Text = require("@ds/text")
local EmptyState = require("@ds/empty_state")
local PanelHome = require("@ds/panel_home")
local Markdown = require("@ds/markdown")

type Row = { id: string, chat: string?, title: string?, agents: number, state: string }

local automations = require("./auto_page")(zeron, droid)
local parts = automations.parts
local ledger = require("./ledger_pane")(zeron, droid, parts)

-- Droid's status line in a Droid chat's turn's working word's place
-- (status_line.luau; deviation 43).
require("./status_line")(zeron, droid)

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
			Text { zeron.t("page.workstreams"), style = "title", heading = 1 },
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
					return EmptyState { icon = "list", title = zeron.t("workstreams.empty") }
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
	return automations.Pane { chat = if type(tab.data) == "table" then tab.data.chat else nil }
end)

local MIGRATION = "droid-migration"

zeron.tab(MIGRATION, function(tab: any): Node
	return ledger.View { chat = if type(tab.data) == "table" then tab.data.chat else nil }
end)

-- A spec's or mission proposal's review, opened from its card in the chat
-- (ui/ds/review_card.luau, ui/screens/chat/review_open.luau) in the chat
-- panel's Plan tab. A placeholder until the Plan tab is built (B14b): the
-- waiting review's title and plan, read-only.
local PLAN = "droid-plan"

zeron.tab(PLAN, function(tab: any): Node
	local data = if type(tab.data) == "table" then tab.data else {}
	local reviews = droid.reviews()
	local function review(): any
		local r = reviews()[data.chat or ""]
		return if r and (data.tool == nil or r.tool == nil or r.tool == data.tool) then r else nil
	end
	return ui.scroll {
		id = "droid-plan",
		w_full = true,
		h_full = true,
		ui.presence(function(): string
			local r = review()
			return if r then r.request else "none"
		end, function(key: string): Node
			local r = review()
			if key == "none" or not r then
				return ui.column {}
			end
			return ui.column {
				w_full = true,
				p = "$space.4",
				gap = "$space.3",
				Text { r.title or data.title or zeron.s("plan.untitled"), style = "title", heading = 1 },
				Markdown { text = r.plan },
			}
		end, { w_full = true }),
	}
end)

-- The panel's empty page: Migration and Automations, in the order of
-- Factory's right pane launcher (`rightPaneV2Launcher.progress` then
-- `.automations`, R:562799), after Zeron's own rows: Migration only on a
-- Ledger lead's chat (`mi`, R:906816), Automations on any lead's; their
-- letters M and A (`panel_key`, as the Git plugin's C and H).
zeron.place {
	at = "hook:panel.empty",
	after = function(): Node
		local session = zeron.context("session")
		local panel = zeron.context("panel")
		if not session or not panel then
			return ui.div {}
		end
		local teams = droid.workstreams()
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
			if letter == "A" and lead() then
				ui.after(0, open)
			elseif letter == "M" and ledgered() then
				ui.after(0, open_migration)
			end
		end)
		return ui.show(lead, ui.column {
			id = "droid-empty-rows",
			w_full = true,
			gap = "$zeron.list.gap",
			ui.show(ledgered, PanelHome.Choice {
				id = "droid-open-migration",
				icon = "checklist",
				label = zeron.t("progress.tab") :: any,
				key = "M",
				on_click = open_migration,
			}),
			PanelHome.Choice {
				id = "droid-open-automations",
				icon = "clock-circle",
				label = zeron.t("automations.pane.tab") :: any,
				key = "A",
				on_click = open,
			},
		})
	end,
}
