--!strict
-- A Shared files tab's transfers, as bars at its foot (Factory's statuses
-- `Doc` R:555090-555290 and the download's `evo` R:555328; B16d): the
-- addition's (Checking, the Replace question with its paths, Adding n of
-- m with Cancel, the summary with Details and Dismiss, a failure) and the
-- download's (Preparing the zip, Downloading n of m with "Switching tabs
-- cancels the download." and Cancel, a failure with Dismiss). The proxy
-- runs both (files_transfers.rs) and words their lines; the buttons'
-- words are Factory's (`add`, `download`, I:16213-16268).

local Text = require("@ds/text")
local Button = require("@ds/button")

return function(zeron: any)
	local B = {}

	local function bar(id: string, children: { Node }): Node
		local box: { [any]: any } = {
			id = id,
			w_full = true,
			shrink = 0,
			px = "$space.3",
			py = "$space.2",
			gap = "$space.1",
			bg = "$surface.raised",
			border_sides = { 1, 0, 0, 0 },
			border_color = "$border.subtle",
		}
		for _, c in children do
			table.insert(box, c)
		end
		return ui.column(box)
	end

	local function line(text: string, buttons: { Node }): Node
		local row: { [any]: any } = {
			w_full = true,
			items = "center",
			gap = "$space.2",
			Text { text, style = "caption", grow = 1, min_w = 0, truncate = true },
		}
		for _, b in buttons do
			table.insert(row, b)
		end
		return ui.row(row)
	end

	local function button(id: string, words: string, on_click: () -> (), tone: string?): Node
		return Button { id = id, tone = tone or "ghost", size = "xs", on_click = on_click, zeron.s(words) }
	end

	local function list(paths: { string }, more: string?): Node
		local rows: { [any]: any } = { w_full = true, gap = 0 }
		for _, p in paths do
			table.insert(rows, Text { p, style = "label", tone = "secondary", truncate = true })
		end
		if more then
			table.insert(rows, Text { more, style = "label", tone = "tertiary" })
		end
		return ui.column(rows)
	end

	-- `transfer()`: the tab's published `transfer`; `ask(op, fields)`.
	B.View = ui.component(function(props: { transfer: () -> any, ask: (string, { [string]: any }?) -> () }): Node
		local ask = props.ask
		local details = ui.use_state(false)
		local function add(): Node
			return ui.presence(function(): string
				local t = props.transfer()
				local a = t and t.add
				if not a then
					return ""
				end
				-- (Each change of words draws the bar again: they're short.)
				return `{a.state}|{a.text}|{details:get() and 1 or 0}`
			end, function(key: string): Node
				local t = props.transfer()
				local a = t and t.add
				if key == "" or not a then
					return ui.div {}
				end
				if a.state == "confirming" then
					return bar("droid-files-replace", {
						Text { a.title, style = "caption", weight = "$font.weight.medium" },
						Text { a.text, style = "label", tone = "secondary" },
						list(a.paths or {}, a.more),
						ui.row {
							w_full = true,
							justify = "end",
							gap = "$space.1",
							button("droid-files-replace-cancel", "files.transfer.cancel", function()
								ask("answer", { answer = "cancel" })
							end),
							button("droid-files-replace-skip", "files.transfer.skip_these", function()
								ask("answer", { answer = "skip" })
							end),
							button("droid-files-replace-replace", "files.transfer.replace", function()
								ask("answer", { answer = "replace" })
							end, "primary"),
						},
					})
				end
				if a.state == "running" then
					return bar("droid-files-adding", {
						line(a.text, {
							button("droid-files-add-cancel", "files.transfer.cancel", function()
								ask("cancel")
							end),
						}),
					})
				end
				if a.state == "finished" then
					local has = a.details ~= nil and #a.details > 0
					local buttons = {}
					if has then
						table.insert(
							buttons,
							button("droid-files-add-details", if details:peek() then "files.transfer.hide_details" else "files.transfer.details", function()
								details:set(not details:peek())
							end)
						)
					end
					table.insert(
						buttons,
						button("droid-files-add-dismiss", "files.transfer.dismiss", function()
							details:set(false)
							ask("dismiss", { which = "add" })
						end)
					)
					return bar("droid-files-added", {
						line(a.text, buttons),
						if has and details:peek() then list(a.details, a.more) else nil :: any,
					})
				end
				if a.state == "failed" then
					return bar("droid-files-add-failed", {
						line(a.text, {
							button("droid-files-add-dismiss", "files.transfer.dismiss", function()
								ask("dismiss", { which = "add" })
							end),
						}),
					})
				end
				-- Checking.
				return bar("droid-files-preparing", { line(a.text, {}) })
			end, { w_full = true })
		end
		local function download(): Node
			return ui.presence(function(): string
				local t = props.transfer()
				local d = t and t.download
				return if d then `{d.state}|{d.text}` else ""
			end, function(key: string): Node
				local t = props.transfer()
				local d = t and t.download
				if key == "" or not d then
					return ui.div {}
				end
				local failed = d.state == "failed"
				local kids: { Node } = {
					line(d.text, {
						button(
							if failed then "droid-files-download-dismiss" else "droid-files-download-cancel",
							if failed then "files.transfer.dismiss" else "files.transfer.cancel",
							function()
								ask("dismiss", { which = "download" })
							end
						),
					}),
				}
				if d.note then
					table.insert(kids, Text { d.note, style = "label", tone = "secondary" })
				end
				return bar("droid-files-download", kids)
			end, { w_full = true })
		end
		return ui.column { w_full = true, shrink = 0, add(), download() }
	end)

	return B
end
