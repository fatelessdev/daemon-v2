--!strict
-- Droid in Daemon: a page of the plugin's own in the sidebar ("pages.add"),
-- Workstreams, listing this device's workstreams (a lead session and the
-- agents it spawned, GLOSSARY.md) as the GPUI sidebar's section lists them,
-- each row the lead's name, how many agents it has and what its team most
-- needs (a question, an approval, an agent at work). The rows come shaped
-- and ordered from the app's proxy (droid.luau, apps/zgx/src/plugins/
-- droid.rs): the plugin draws them and decides nothing.
--
-- Plain design-system rows for now (`@ds`, as lent to plugins): the page's
-- real design waits on its mockups.

local zeron = require("./zeron")("droid")
local droid = require("./droid")("droid")
local ListRow = require("@ds/list_row").ListRow
local Text = require("@ds/text")
local EmptyState = require("@ds/empty_state")

type Row = { id: string, chat: string?, title: string?, agents: number, state: string }

local function row(w: Row): Node
	local title = w.title or zeron.s("workstreams.untitled")
	local said = zeron.s("workstreams.agents", { n = w.agents })
	if w.state ~= "idle" then
		said = `{said} · {zeron.s(`workstreams.state.{w.state}`)}`
	end
	return ListRow {
		class = "droid-workstream-row",
		label = title,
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
