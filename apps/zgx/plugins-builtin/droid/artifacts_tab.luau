--!strict
-- A Droid chat's Artifacts tab: the Factory desktop app's (1.28.0) session
-- artifacts pane (`OTd` R28:213265; its right-pane tool "Artifacts", icon
-- `link`, "Links and outputs from this session"), a plugin tab in the chat's
-- panel, offered on the panel's empty page once the session has one
-- (`Nh = … && !!Mf?.length`, R:910484).
--
-- - Each group (`J5d`, R28:214026) under a heading that folds it (`AJe`,
--   R28:213096): a chevron, its name (`pCo`) and its count.
-- - A row (`RCo`, R28:213963): its mark, its label, then "{reference} ·
--   {action} {time}" (`kCo`, `_Co`: the time narrow), the full time on hover.
-- - Pressed, a link opens in the browser; a file in its default app, not
--   once it was deleted (Factory opens a pull request in its own pane and a
--   file in its preview pane; deviation 254).
-- - None: "No artifacts yet" (`sessionArtifactsPanel.empty`).
--
-- What each row says is decided in Rust (apps/zgx/src/plugins/droid/
-- artifacts.rs, published with the chat's session as `artifacts`); the tab
-- draws it, the time in Zeron's words (`locale.ago_short`).
--
--   local Artifacts = require("./artifacts_tab")(zeron, droid)
--   Artifacts.KIND, Artifacts.offered(chat), Artifacts.tab(panel, chat), Artifacts.View { chat }

local Text = require("@ds/text")
local Icon = require("@ds/icon")
local ListRow = require("@ds/list_row").ListRow
local EmptyState = require("@ds/empty_state")
local locale = require("@ds/locale")

-- A row's mark by its kind (Zeron has no providers' marks, favicons or file
-- type badges; deviation 254).
local MARK: { [string]: string } = {
	pull_request = "pull-request",
	issue = "tag",
	document = "document",
	record = "link",
	file = "document",
	link = "global",
}

return function(zeron: any, droid: any)
	local M = {}
	M.KIND = "droid-artifacts"

	local function groups_of(chat: string): () -> { any }
		local now = droid.session(chat)
		return function(): { any }
			local s = now()
			return if type(s) == "table" and type(s.artifacts) == "table" then s.artifacts else {}
		end
	end

	-- Whether the chat's session has anything to show.
	function M.offered(chat: string): () -> boolean
		local groups = groups_of(chat)
		return function(): boolean
			return #groups() > 0
		end
	end

	function M.tab(panel: any, chat: string)
		panel.open_tab {
			kind = M.KIND,
			title = zeron.s("artifacts.tab"),
			icon = "link",
			data = { chat = chat, key = `{M.KIND}:{chat}` },
		}
	end

	-- `pCo`: a connected app by its own name, the rest by the tab's words.
	local function group_name(g: any): string
		return if type(g.name) == "string" then g.name else zeron.s(`artifacts.group.{g.group}`)
	end

	-- `_Co` and `kCo`: "{reference} · {action} {time}".
	local function activity(link: any): string
		local action = zeron.s(`artifacts.action.{link.action}`)
		local said = zeron.s("artifacts.activity", { action = action, time = locale.ago_short(os.time() - link.at) })
		return if link.reference then `{link.reference} · {said}` else said
	end

	local function open(link: any)
		if type(link.file_path) == "string" then
			local done = droid.review.file({ path = link.file_path }, "open")
			if type(done) == "table" and done.error then
				zeron.toast(tostring(done.error), { tone = "danger" })
			end
		else
			zeron.open_url(link.url)
		end
	end

	local function row(link: any): Node
		local gone = link.gone == true
		return ListRow {
			class = "droid-artifact-row",
			label = link.label,
			on_click = if gone then nil else function()
				open(link)
			end,
			ui.row {
				-- (`Xke`: a row that can't be opened is dimmed.)
				opacity = if gone then 0.4 else nil,
				w_full = true,
				px = "$space.2",
				py = "$space.1",
				gap = "$space.2",
				items = "center",
				Icon { name = MARK[link.kind] or "global", size = 14 },
				Text { link.label, style = "body", truncate = true, min_w = 0, shrink = 1 },
				Text {
					activity(link),
					style = "caption",
					tone = "tertiary",
					truncate = true,
					min_w = 0,
					shrink = 2,
					tooltip = locale.exact(link.at),
				},
			},
		}
	end

	-- `AJe`: the group's heading, which folds it.
	local function heading(g: any, folded: boolean, toggle: () -> ()): Node
		local name = group_name(g)
		return ui.row {
			id = `droid-artifacts-fold-{g.id}`,
			role = "button",
			label = name,
			expanded = not folded,
			cursor = "pointer",
			items = "center",
			gap = "$space.2",
			px = "$space.2",
			py = "$space.1",
			rounded = "$radius.md",
			hover = { bg = "$hover" },
			on_click = toggle,
			Icon { name = if folded then "alt-arrow-right" else "alt-arrow-down", size = 12, color = "$text.tertiary" },
			Text { name, style = "label" },
			Text { tostring(#g.links), style = "caption", tone = "tertiary" },
		}
	end

	M.View = ui.component(function(props: { chat: string? }): Node
		local groups = groups_of(props.chat or "")
		local folded = ui.use_state({} :: { [string]: boolean })
		local function key(): string
			local out = {}
			for _, g in groups() do
				table.insert(out, `#{g.id}|{tostring(folded:get()[g.id])}`)
				for _, l in g.links do
					table.insert(out, `{l.id}|{l.label}|{l.action}|{tostring(l.at)}|{tostring(l.gone)}`)
				end
			end
			return table.concat(out, "\n")
		end
		return ui.column {
			id = "droid-artifacts",
			w_full = true,
			h_full = true,
			p = "$space.3",
			ui.presence(key, function(k: string): Node
				if k == "" then
					return EmptyState { icon = "link", title = zeron.s("artifacts.empty"), size = "sm", fill = true }
				end
				local list: { Node } = {}
				for _, g in groups() do
					local shut = folded:peek()[g.id] == true
					local rows: { Node } = {}
					if not shut then
						for _, l in g.links do
							table.insert(rows, row(l))
						end
					end
					table.insert(
						list,
						ui.column {
							id = `droid-artifacts-{string.gsub(g.id, ":", "-")}`,
							role = "group",
							label = group_name(g),
							w_full = true,
							gap = "$zeron.list.gap",
							heading(g, shut, function()
								local now = table.clone(folded:peek())
								now[g.id] = if now[g.id] then nil else true
								folded:set(now)
							end),
							table.unpack(rows),
						}
					)
				end
				return ui.scroll { w_full = true, grow = 1, ui.column { w_full = true, gap = "$space.3", table.unpack(list) } }
			end, { w_full = true, grow = 1 }),
		}
	end)

	return M
end
