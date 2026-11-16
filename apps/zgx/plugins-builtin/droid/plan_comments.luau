--!strict
-- The Plan tab's comments (plan_pane.luau), as the Factory desktop app's
-- spec reviewer (`Qco`, R:435560-436060; kept by `ZJl`, R:540270-540320),
-- in Zeron's form: each comment Zeron's comment card under the paragraph it
-- marks, not Factory's 200-point rail (the user, session 22, layout B;
-- deviation 83).
--
-- - Allowed while the review waits on the person, an answer is on its way
--   or its comments are unsent (`D`, R:540280); otherwise none show.
-- - Text selected in the plan (both ends in it, its trimmed words not
--   blank) shows a bar 40 points above the selection, centred on it, never
--   nearer the view's top than 8 (`npl`, R:435575-435595), with only "Add
--   comment" ("Leave a comment on the selected text"; Bold, Italic and Code
--   are the editor's, deviation 84). The host lends the selection with
--   where its ends are (src/selection_ends.rs, H3), read as a press is let
--   go or a key is.
-- - Add comment (`J`) marks the selection as a draft and opens the draft
--   under its paragraph: "Leave a comment..." ("Comment"); Escape cancels;
--   Enter (not Shift+Enter, with words) or ⌘Enter saves (R:435870-435935).
--   Saving (`ee`) keeps `{ id, anchor, body }` (the body trimmed); the line
--   Droid is told (`XJl`) is worked out by the proxy from the anchor.
-- - Marked words are washed and underlined (`@ds/markdown`'s marks, H4); a
--   click on them picks their comment (R:435856). Each comment is its own
--   card, even one made inside another's marked words (the user, session
--   22). A card's words are edited in place ("Edit comment"); its Delete
--   ("Delete comment") shows while the card is under the pointer, its
--   Delete has the keys, or its words were clicked (R:435940-435990).
--
--   local comments = require("./plan_comments")(zeron)
--   local c = comments.new(r, allowed)  -- r: the pane's review
--   Markdown { text = plan, marks = c.marks }
--   c.Body(content)                      -- the plan, with the bar over it

local Button = require("@ds/button")
local Icon = require("@ds/icon")
local TextArea = require("@ds/text_area")
local Toolbar = require("@ds/toolbar").Toolbar
local InlineBlock = require("@ds/inline_block").InlineBlock
local Comment = require("@ds/comment")
local Marks = require("@ds/markdown_marks")

-- The draft's mark (Factory's `aue`).
local DRAFT = "__draft__"
-- How far above the selection the bar sits, and the least room over it
-- (`npl`, R:435023; R:435591).
local ABOVE, TOP = 40, 8

return function(zeron: any)
	local M = {}

	local function trim(s: string): string
		return string.match(s, "^%s*(.-)%s*$") or ""
	end

	-- `r`: the pane's review (its `comments` state and its `n`);
	-- `allowed()`: whether comments are allowed now.
	function M.new(r: any, allowed: () -> boolean): any
		local name = `droid-plan-{r.n}`
		local draft = ui.state(`droid.plan.{r.n}.draft`, nil :: any)
		local draft_text = ui.state(`droid.plan.{r.n}.draft_text`, "")
		local bar = ui.state(`droid.plan.{r.n}.bar`, nil :: any)
		local picked = ui.state(`droid.plan.{r.n}.picked`, nil :: any)
		local c: any = {}

		-- (`K`: the draft dropped, its mark with it.)
		local function cancel()
			draft:set(nil)
			draft_text:set("")
		end
		-- (`ee`.)
		local function save()
			local d = draft:peek()
			local body = trim(draft_text:peek())
			if not d or body == "" or not allowed() then
				return
			end
			-- (Factory's random id; a count is as unique here, kept with the
			-- review so a tab mounted again goes on from it.)
			r.made = (r.made or 0) + 1
			r.comments:push({ id = `c{r.made}`, anchor = d.anchor, body = body, from = d.from, to = d.to })
			draft:set(nil)
			draft_text:set("")
		end
		-- (`te`.)
		local function remove(id: string)
			local list = {}
			for _, x in r.comments:peek() do
				if x.id ~= id then
					table.insert(list, x)
				end
			end
			r.comments:set(list)
		end
		local function edit(id: string, body: string)
			local list = {}
			for _, x in r.comments:peek() do
				if x.id == id and x.body ~= body then
					x = table.clone(x)
					x.body = body
				end
				table.insert(list, x)
			end
			r.comments:set(list)
		end

		-- The draft's card (`rQn` with `Uco`), in the look of Zeron's inline
		-- composer with Factory's words and keys.
		local function Draft(): Node
			return InlineBlock {
				inset = 0,
				TextArea {
					value = draft_text,
					name = zeron.t("plan.comment.label"),
					placeholder = zeron.t("plan.comment.placeholder"),
					rows = 3,
					max_rows = 12,
					w_full = true,
					autofocus = true,
					on_submit = function()
						save()
					end,
					on_key = function(e: any): boolean?
						if e.key == "Escape" then
							cancel()
							return true
						elseif e.key == "Enter" and not e.shift and trim(draft_text:peek()) ~= "" then
							save()
							return true
						end
						return nil
					end,
				},
				ui.row {
					id = "droid-plan-draft-actions",
					gap = "$space.2",
					items = "center",
					justify = "end",
					w_full = true,
					Button {
						id = "droid-plan-draft-cancel",
						tone = "ghost",
						size = "sm",
						tooltip = zeron.s("plan.comment.cancel_tip"),
						on_click = cancel,
						ui.text { zeron.t("plan.comment.cancel") },
					},
					Button {
						id = "droid-plan-draft-save",
						size = "sm",
						tooltip = zeron.s("plan.comment.save_tip"),
						disabled = function(): boolean
							return trim(draft_text:get()) == ""
						end,
						on_click = save,
						ui.text { zeron.t("plan.comment.save") },
					},
				},
			}
		end

		-- A saved comment's card.
		local function Card(x: any): Node
			local body = ui.state(`droid.plan.{r.n}.body.{x.id}`, x.body)
			ui.effect(function()
				local now = body:get()
				ui.after(0, function()
					edit(x.id, now)
				end)
			end)
			local over = ui.state(`droid.plan.{r.n}.over.{x.id}`, false)
			local keys = ui.state(`droid.plan.{r.n}.keys.{x.id}`, false)
			local function active(): boolean
				return over:get() or keys:get() or picked:get() == x.id
			end
			return InlineBlock {
				inset = 0,
				ui.div {
					id = `droid-plan-comment-{x.id}`,
					class = "droid-plan-comment",
					w_full = true,
					relative = true,
					on_hover = function(inside: boolean)
						over:set(inside)
					end,
					Comment.CommentCard {
						author = { id = "me", name = zeron.s("plan.comment.you") },
						body = x.body,
						compact = true,
						actions = {},
						content = TextArea {
							value = body,
							name = zeron.t("plan.comment.edit"),
							placeholder = zeron.t("plan.comment.placeholder"),
							rows = 1,
							max_rows = 12,
							w_full = true,
						},
					},
					Comment.Actions({
						{
							id = `droid-plan-comment-delete-{x.id}`,
							icon = "trash-bin-minimalistic",
							label = zeron.s("plan.comment.delete"),
							danger = true,
							on_click = function()
								remove(x.id)
							end,
						},
					}, function(inside: boolean)
						keys:set(inside)
					end, {
						absolute = true,
						top = 0,
						right = 0,
						opacity = ui.tween(ui.computed(function(): number
							return if active() then 1 else 0
						end), { duration = 120 }),
					}),
				},
			}
		end

		-- What's under top-level block `n`: the draft and the comments whose
		-- words start in it, in the order their words come.
		local function here(n: number): { any }
			if not allowed() then
				return {}
			end
			local out = {}
			for _, x in r.comments:get() do
				if x.from and x.from.block == n then
					table.insert(out, x)
				end
			end
			local d = draft:get()
			if d and d.from.block == n then
				table.insert(out, { id = DRAFT, from = d.from })
			end
			table.sort(out, function(a: any, b: any): boolean
				return Marks.before(a.from, b.from)
			end)
			return out
		end

		c.marks = {
			name = name,
			list = function(): { any }
				if not allowed() then
					return {}
				end
				local out = {}
				for _, x in r.comments:get() do
					if x.from and x.to then
						table.insert(out, { id = x.id, from = x.from, to = x.to })
					end
				end
				local d = draft:get()
				if d then
					table.insert(out, { id = DRAFT, from = d.from, to = d.to })
				end
				return out
			end,
			on_mark = function(id: string)
				if id ~= DRAFT then
					picked:set(id)
				end
			end,
			under = function(n: number): Node
				return ui.presence(function(): string
					local ids = {}
					for _, x in here(n) do
						table.insert(ids, x.id)
					end
					return table.concat(ids, " ")
				end, function(): Node
					local cards: { Node } = {}
					for _, x in here(n) do
						table.insert(cards, if x.id == DRAFT then Draft() else Card(x))
					end
					if #cards == 0 then
						return ui.div {}
					end
					return ui.column { w_full = true, min_w = 0, pt = "$space.3", gap = "$space.2", table.unpack(cards) }
				end, { w_full = true, min_w = 0 })
			end,
		}

		-- The plan (`content`) with the bar over a selection in it. `view`:
		-- the scroll it shows in (the bar's room at its top).
		function c.Body(content: Node, view: any): Node
			local box = ui.ref()
			local bar_box = ui.ref()
			-- The selection read, as Factory's `selectionchange` hears it.
			local function read()
				local ok, s = pcall(ui.call_sync, "daemon.selection", nil)
				local here_box = box:peek()
				if not ok or type(s) ~= "table" or not allowed() or draft:peek() ~= nil or not here_box then
					bar:set(nil)
					return
				end
				local a = Marks.at(name, s.anchor and s.anchor.id, s.anchor and s.anchor.offset)
				local f = Marks.at(name, s.focus and s.focus.id, s.focus and s.focus.offset)
				local words = trim(if type(s.text) == "string" then s.text else "")
				if not a or not f or words == "" or not s.top then
					bar:set(nil)
					return
				end
				if Marks.before(f, a) then
					a, f = f, a
				end
				local top, bottom = s.top, s.bottom or s.top
				local left = math.min(top.x, bottom.x)
				local right = math.max(top.x + top.w, bottom.x + bottom.w)
				local shown = view and view:peek()
				local least = (if shown and shown.y then shown.y else here_box.y or 0) + TOP
				bar:set({
					anchor = words,
					from = a,
					to = f,
					x = (left + right) / 2 - (here_box.x or 0),
					y = math.max(top.y - ABOVE, least) - (here_box.y or 0),
				})
			end
			local function later()
				ui.after(0, read)
			end
			-- (`J`.)
			local function add()
				local b = bar:peek()
				if not b or not allowed() then
					return
				end
				draft_text:set("")
				draft:set({ anchor = b.anchor, from = b.from, to = b.to })
				bar:set(nil)
				pcall(ui.invoke, "clear_selection", nil)
			end
			return ui.div {
				ref = box,
				w_full = true,
				relative = true,
				ui.column {
					w_full = true,
					min_w = 0,
					selectable = true,
					on_press = function()
						picked:set(nil)
					end,
					on_release = later,
					on_key_up = later,
					content,
				},
				ui.presence(function(): string
					return if bar:get() and allowed() and draft:get() == nil then "on" else "off"
				end, function(on: string): Node
					local b = bar:peek()
					if on ~= "on" or not b then
						return ui.div {}
					end
					return ui.div {
						ref = bar_box,
						absolute = true,
						top = b.y,
						left = function(): number
							return b.x - (bar_box.width or 0) / 2
						end,
						Toolbar {
							look = "island",
							label = zeron.t("plan.comment.add"),
							Button {
								id = "droid-plan-add-comment",
								tone = "ghost",
								size = "sm",
								tooltip = zeron.s("plan.comment.add_tip"),
								on_click = add,
								Icon { name = "chat-add", size = 14 },
								ui.text { zeron.t("plan.comment.add") },
							},
						},
					}
				end, { absolute = true, left = 0, top = 0 }),
			}
		end

		return c
	end

	return M
end
