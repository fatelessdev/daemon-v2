--!strict
-- The Plan tab's foot (plan_pane.luau): the approval bar and the failure
-- bar of the Factory desktop app's review panel, in Zeron's look.
--
-- - The approval bar (`GJl`, R:540078; its rules `FJl`, R:539617-539700):
--   at its start the autonomy button (`QJl`, R:539766; a spec's only):
--   "Autonomy" and a bar for each offered level but Off, the chosen
--   one's count lit; a click moves to the next offered level, round; off
--   while an answer is on its way or with fewer than two offered; its
--   tooltip the level's (`chat.chatComposerAutonomySelector.levels.*`).
--   At its end the reject button (`HJl`, R:539849: "Keep iterating", a
--   mission's "Request changes", which waits for a comment, saying so) and
--   the approve button (`zJl`, R:539898: "Approve Spec" / "Approve
--   Mission", a spinner before its words while an answer is on its way).
--   When Droid offers a new chat for the spec, the approve button opens
--   "This chat" / "New chat" above it, and reads "Starting new chat…"
--   while the new chat starts.
-- - The failure bar (`Zo`, R:540490-540510): a sent-back review whose
--   comments didn't reach Droid: "Sending feedback…" while they go again,
--   else "Feedback could not be sent", "Your comments are kept here until
--   they are sent." and "Retry sending feedback".
--
--   local bar = require("./plan_bar")(zeron)
--   bar.Approval { review = r, submit = function(choice) … end }
--   bar.Failure { review = r, retry = function() … end }
--
-- `r` is the pane's review (plan_pane.luau `Review`); `choice` is `{
-- outcome = "cancel" }` (sent back) or `{ approve = true, new_chat }`.

local Button = require("@ds/button")
local IconButton = require("@ds/icon_button").IconButton
local Icon = require("@ds/icon")
local Menu = require("@ds/menu")
local Tooltip = require("@ds/tooltip")
local status = require("@ds/status")

return function(zeron: any)
	local M = {}

	-- Droid's levels in order (`jSt`).
	local ORDER = { "off", "low", "medium", "high" }
	local function rank(level: string?): number
		return table.find(ORDER, level or "") or 0
	end

	-- The level used of those offered (`FJl`'s `S`): the highest not above
	-- `chosen`, else the lowest offered, else Off.
	function M.effective(chosen: string, offered: { string }): string
		local best: string? = nil
		for _, level in offered do
			if rank(level) <= rank(chosen) then
				best = level
			end
		end
		return best or offered[1] or "off"
	end

	-- The autonomy button's next level (`QJl`'s `u`): the one after `now`
	-- among those offered, round.
	function M.next_level(now: string, offered: { string }): string?
		if #offered == 0 then
			return nil
		end
		local at = table.find(offered, now) or 0
		return offered[at % #offered + 1]
	end

	-- `nge`: a bar for each offered level but Off, rising, the first
	-- `lit` of them in the ink.
	local function bars(offered: () -> { string }, lit: () -> number): Node
		return ui.presence(function(): string
			local n = 0
			for _, level in offered() do
				if level ~= "off" then
					n += 1
				end
			end
			return tostring(n)
		end, function(key: string): Node
			local list: { Node } = {}
			for i = 1, tonumber(key) or 0 do
				table.insert(list, ui.div {
					w = 3,
					h = 5 + (i - 1) * 2.5,
					rounded = 1,
					bg = function(): string
						return if i <= lit() then "$text.primary" else "$border.subtle"
					end,
				})
			end
			return ui.row { items = "end", gap = 2, table.unpack(list) }
		end)
	end

	local function autonomy(review: any): Node
		local function offered(): { string }
			return review.levels or {}
		end
		local function now(): string
			return M.effective(review.level:get() or review.default_level or "medium", offered())
		end
		local function lit(): number
			local n, at = 0, 0
			for _, level in offered() do
				if level ~= "off" then
					n += 1
					if level == now() then
						at = n
					end
				end
			end
			return at
		end
		-- (`QJl` draws nothing when the level isn't offered: none is.)
		return ui.show(function(): boolean
			return table.find(offered(), now()) ~= nil
		end, Button {
			id = "droid-plan-autonomy",
			tone = "secondary",
			size = "sm",
			label = function(): string
				return zeron.s(`plan.level.{now()}.label`)
			end,
			tooltip = Tooltip { function(): string
				return zeron.s(`plan.level.{now()}.tooltip`)
			end },
			disabled = function(): boolean
				return review.submitting:get() or #offered() < 2
			end,
			on_click = function()
				local next = M.next_level(now(), offered())
				if next then
					review.level:set(next)
				end
			end,
			ui.text { zeron.t("plan.autonomy") },
			bars(offered, lit),
		})
	end

	local function reject(review: any, submit: (any) -> ()): Node
		local mission = review.kind == "mission"
		-- (`x`: a mission sent back needs a comment.)
		local function missing(): boolean
			return mission and #review.comments:get() == 0
		end
		local function button(waits: boolean): Node
			return Button {
				id = "droid-plan-reject",
				tone = "secondary",
				size = "sm",
				-- (While it waits it's off, and zgx's pointer finds no node
				-- over a disabled one: it lets the pointer through to the
				-- wrapper that says why, as a browser's disabled button does
				-- to `Gn`'s span.)
				pointer_events = if waits then "none" else nil,
				disabled = function(): boolean
					return review.submitting:get() or missing()
				end,
				on_click = function()
					submit({ outcome = "cancel" })
				end,
				ui.text { zeron.t(if mission then "plan.request_changes" else "plan.keep_iterating") },
			}
		end
		if not mission then
			return button(false)
		end
		-- (`HJl`, R:539849-539897: the button in `Gn`, its tooltip "Add an
		-- inline comment to request changes" shown only while it waits for
		-- one. The tooltip sits on a wrapper, as `Gn` wraps its trigger: on
		-- the disabled button itself it never shows, R28 B3.)
		return ui.presence(function(): string
			return if missing() then "waits" else "ready"
		end, function(key: string): Node
			if key ~= "waits" then
				return button(false)
			end
			return ui.row { shrink = 0, tooltip = zeron.s("plan.needs_comment"), button(true) }
		end)
	end

	local function approve(review: any, submit: (any) -> ()): Node
		local mission = review.kind == "mission"
		local word = zeron.s(if mission then "plan.approve_mission" else "plan.approve_spec")
		local function busy(): boolean
			return review.submitting:get()
		end
		local spinner = ui.show(busy, status.Spinner { size = 12, ink = "$zeron.primary.text" })
		if not review.handoff then
			return Button {
				id = "droid-plan-approve",
				size = "sm",
				disabled = busy,
				on_click = function()
					submit({ approve = true, new_chat = false })
				end,
				spinner,
				ui.text { word, literal = true },
			}
		end
		-- (`lh`: the button opens where the approved spec is built, above it.)
		local open = ui.use_state(false)
		local trigger = Button {
			id = "droid-plan-approve",
			size = "sm",
			disabled = busy,
			expanded = function(): boolean
				return open:get()
			end,
			on_click = function()
				open:set(not open:peek())
			end,
			spinner,
			ui.text { function(): string
				return if busy() and review.choice:get() == "new" then zeron.s("plan.starting") else word
			end },
			Icon { name = "alt-arrow-up", size = 12 },
		}
		local function pick(new_chat: boolean): () -> ()
			return function()
				open:set(false)
				submit({ approve = true, new_chat = new_chat })
			end
		end
		local savings = if type(review.savings) == "number"
			then ui.text {
				zeron.s("plan.savings", { savings = math.floor(review.savings + 0.5) }),
				literal = true,
				text_size = "$font.size.xs",
				color = "$text.tertiary",
			}
			else nil
		-- (One button, `zJl`'s split `lY` in its `lh`, R:540048-540063: the
		-- menu draws its anchor, the trigger, in place, so it isn't a child
		-- here too; R26 item 4 saw it twice.)
		return ui.div {
			shrink = 0,
			ui.menu(Menu.panel {
				open = open,
				anchor = trigger,
				placement = { side = "top", align = "end", offset = 4 },
				w = 300,
				Menu.Group {
					Menu.Row {
						icon = "chat-round-line",
						label = zeron.s("plan.this_chat"),
						description = zeron.s("plan.this_chat_hint"),
						role = "menuitem",
						on_click = pick(false),
					},
					Menu.Row {
						icon = "chat-add",
						label = zeron.s("plan.new_chat"),
						description = zeron.s("plan.new_chat_hint"),
						trail = if savings then { savings } else nil,
						role = "menuitem",
						on_click = pick(true),
					},
				},
			}),
		}
	end

	-- `GJl`: the autonomy button at the start, reject and approve at the end.
	function M.Approval(props: { review: any, submit: (any) -> () }): Node
		local review = props.review
		return ui.row {
			id = "droid-plan-approval",
			w_full = true,
			shrink = 0,
			wrap = true,
			items = "center",
			justify = "between",
			gap = "$space.2",
			px = "$space.4",
			py = "$space.3",
			border_sides = { 1, 0, 0, 0 },
			border_color = "$border.subtle",
			ui.row { items = "center", if review.kind == "mission" then nil else autonomy(review) },
			ui.row {
				items = "center",
				justify = "end",
				wrap = true,
				gap = "$space.2",
				reject(review, props.submit),
				approve(review, props.submit),
			},
		}
	end

	-- `Zo`: the comments kept after a sent-back review's message failed, a
	-- notice in the tone's wash (as ds/banner's callout) with its Retry.
	function M.Failure(props: { review: any, retry: () -> () }): Node
		local review = props.review
		local function tone(): string
			return if review.submitting:get() then "info" else "danger"
		end
		return ui.div {
			w_full = true,
			shrink = 0,
			p = "$space.4",
			ui.row {
				id = "droid-plan-failure",
				role = "alert",
				w_full = true,
				items = "start",
				gap = "$space.3",
				pl = "$space.4",
				pr = "$space.4",
				py = "$space.3",
				rounded = "$radius.xl",
				border = 1,
				bg = function(): string
					return `$zeron.tone.{tone()}.wash`
				end,
				border_color = function(): string
					return `$zeron.tone.{tone()}.edge`
				end,
				ui.div {
					shrink = 0,
					pt = ui.raw(1, "centres the 16 glyph on an 18 line"),
					color = function(): string
						return `$zeron.tone.{tone()}.ink`
					end,
					-- (ds/banner's glyph for the tone.)
					ui.presence(tone, function(t: string): Node
						return Icon { name = if t == "danger" then "danger-triangle" else "info-circle", size = 16 }
					end),
				},
				ui.column {
					grow = 1,
					min_w = 0,
					gap = "$space.3",
					ui.column {
						gap = "$zeron.space.hair",
						ui.text {
							function(): string
								return zeron.s(if review.submitting:get() then "plan.sending" else "plan.not_sent")
							end,
							text_size = "$font.size.md",
							line_height = "$font.line.md",
							weight = "$font.weight.medium",
							color = "$text.primary",
							wrap = true,
						},
						ui.text { zeron.t("plan.kept"), text_size = "$font.size.md", line_height = "$font.line.md", color = "$text.secondary", wrap = true },
					},
					ui.row {
						ml = ui.raw(-6, "lines a button's label up with the text over it"),
						Button {
							id = "droid-plan-retry",
							tone = "secondary",
							size = "sm",
							disabled = function(): boolean
								return review.submitting:get() or #review.comments:get() == 0
							end,
							on_click = props.retry,
							ui.text { zeron.t("plan.retry") },
						},
					},
				},
			},
		}
	end

	return M
end
