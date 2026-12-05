--!strict
-- A Droid chat's Artifacts tab: the Factory desktop app's session artifacts
-- panel (`session-artifacts-panel`, R:466509; its right-pane tool "Artifacts",
-- "Links and outputs from this session", `IS[Wr.Artifacts]` R:659189), a
-- plugin tab in the chat's panel, offered on the panel's empty page once the
-- session has one (`Nh = … && !!Mf?.length`, R:910484).
--
-- - The groups by provider, each headed by its name (`lSl`), its links as
--   rows: the label, then "{reference} · {action} {time}" (`Kuo`,
--   R:459578), "Linked" when the person linked it.
-- - Pressed, a link opens in the browser (Factory opens a pull request in
--   its own pull request pane, `onOpenPullRequest`; deviation 254).
-- - None: "No pull requests, issues, pages, or links yet" (`tOu.empty`).
--
-- What each row says is decided in Rust (apps/zgx/src/plugins/droid/
-- artifacts.rs, published with the chat's session as `artifacts`); the tab
-- draws it, the time in Zeron's words (`locale.ago`).
--
--   local Artifacts = require("./artifacts_tab")(zeron, droid)
--   Artifacts.KIND, Artifacts.offered(chat), Artifacts.tab(panel, chat), Artifacts.View { chat }

local Text = require("@ds/text")
local Icon = require("@ds/icon")
local ListRow = require("@ds/list_row").ListRow
local EmptyState = require("@ds/empty_state")
local locale = require("@ds/locale")

-- A row's mark by its kind (Zeron has no providers' marks; deviation 254).
local MARK: { [string]: string } = { pull_request = "pull-request", issue = "tag", document = "document", link = "global" }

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
			icon = "paperclip",
			data = { chat = chat, key = `{M.KIND}:{chat}` },
		}
	end

	-- `Kuo`: "{reference} · {action} {time}".
	local function activity(link: any): string
		local action = zeron.s(`artifacts.action.{link.action}`)
		local said = if type(link.at) == "number"
			then zeron.s("artifacts.activity", { action = action, time = locale.ago(os.time() - link.at) })
			else action
		return if link.reference then `{link.reference} · {said}` else said
	end

	local function row(link: any): Node
		return ListRow {
			class = "droid-artifact-row",
			label = link.label,
			on_click = function()
				zeron.open_url(link.url)
			end,
			ui.row {
				w_full = true,
				px = "$space.2",
				py = "$space.1",
				gap = "$space.2",
				items = "center",
				Icon { name = MARK[link.kind] or "global", size = 14 },
				ui.column {
					grow = 1,
					min_w = 0,
					Text { link.label, style = "body", truncate = true, min_w = 0 },
					Text { activity(link), style = "caption", tone = "secondary", truncate = true, min_w = 0 },
				},
			},
		}
	end

	M.View = ui.component(function(props: { chat: string? }): Node
		local groups = groups_of(props.chat or "")
		local function key(): string
			local out = {}
			for _, g in groups() do
				for _, l in g.links do
					table.insert(out, `{l.id}|{l.label}|{l.action}|{tostring(l.at)}`)
				end
			end
			return table.concat(out, "\n")
		end
		return ui.column {
			id = "droid-artifacts",
			w_full = true,
			h_full = true,
			p = "$space.4",
			ui.presence(key, function(k: string): Node
				if k == "" then
					return EmptyState { icon = "paperclip", title = zeron.s("artifacts.empty"), size = "sm", fill = true }
				end
				local list: { Node } = {}
				for _, g in groups() do
					local rows: { Node } = {}
					for _, l in g.links do
						table.insert(rows, row(l))
					end
					table.insert(
						list,
						ui.column {
							id = `droid-artifacts-{g.provider}`,
							role = "group",
							label = zeron.s(`artifacts.group.{g.provider}`),
							w_full = true,
							gap = "$zeron.list.gap",
							Text { zeron.s(`artifacts.group.{g.provider}`), style = "caption", tone = "tertiary", px = "$space.2" },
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
