--!strict
-- The Plan tab: a Droid spec's or mission proposal's review in the chat's
-- panel, as the Factory desktop app's review panel (`ZJl` R:540251, wrapped
-- by `Plu` R:900939) in its right pane's "Plan" tab (`rightPaneTools.plan`,
-- R:659233-659237). 5.23 §4 P1; comments are B14c's.
--
-- - It opens by itself when a chat shown asks a review, once for each
--   request while the chat's page shows (`beu`'s
--   `handleAutoOpenSpecReviewPermission`, R:870725-870758, announced once a
--   mount, R:870621-870641); and from the review's card in the transcript
--   (ui/screens/chat/review_open.luau), pending or read-only
--   (`handleOpenSpecReview`, R:870767-870805). One review a chat: the tab
--   (`plan:<chat>`) shows the latest opened in place of the one before.
-- - The header (`ZJl`): the file-text glyph and the title, or
--   "Specification"; "Download Markdown" (the save dialog, deviation 87;
--   off while the plan is blank), and "Close spec review".
-- - The plan through `@ds/markdown`, every block laid out (unwindowed);
--   "No spec content." when blank. Read-only (deviation 84: no editor).
--   Its comments (plan_comments.luau): text selected gets "Add comment",
--   each comment a card under the paragraph it marks. Its pictures
--   (plan_pictures.luau): a web address shown as it is, a file read through
--   Droid's daemon (`IWd`, row 143).
-- - The foot (plan_bar.luau): the approval bar while the review waits on
--   the person or an answer is on its way, or the failure bar while a
--   sent-back review's comments are unsent.
-- - Answering (`Plu`'s `m`): nothing while an answer is on its way, or
--   when nothing waits and nothing is unsent. Approve sends Droid's outcome
--   for the chosen level and chat with the comments (a mission always
--   `proceed_once`, the proxy forces it); an approved spec's new chat is
--   then opened. Keep iterating / Request changes sends `cancel` without
--   the comments, then the comments as a message of their own; if that
--   fails, the failure bar keeps them for Retry, which sends only the
--   message. Done, the review is cleared and the tab closes (H6,
--   `panel.close_tab`), as Close does (R:900958-900980); a review sent
--   back gives the composer the keys (R:900984-900987, row 142). A failure is only
--   logged and the tab stays; a new chat that couldn't start closes it and
--   says "Failed to continue the spec in a new chat" (`kVd` settles either
--   way, `E0` R:876600).
-- - Read-only once the request goes another way (answered elsewhere: `beu`'s
--   `disableSpecReviewApprovalForPermission`, R:870760-870766). An answered
--   call's plan comes from its host's run journal (`droid.review.input`,
--   row 140).
--
--   local plan = require("./plan_pane")(zeron, droid)
--   zeron.tab(plan.KIND, plan.Tab)
--   plan.opener()          -- the node that opens it as a review comes

local Text = require("@ds/text")
local Icon = require("@ds/icon")
local IconButton = require("@ds/icon_button").IconButton
local Markdown = require("@ds/markdown")
local Comments = require("./plan_comments")
local Pictures = require("./plan_pictures")

-- The proxy's word for a new chat that couldn't start (spec.rs
-- `HANDOFF_FAILED`): matched, then said in the locale's words.
local HANDOFF_FAILED = "Failed to continue the spec in a new chat"

return function(zeron: any, droid: any)
	local M = {}
	local bar = require("./plan_bar")(zeron)
	local comments_of = Comments(zeron)
	local pictures_of = Pictures(zeron, droid)

	M.KIND = "droid-plan"

	-- The tab's data for chat `chat`'s review of call `tool`.
	function M.data(chat: string, tool: string?, kind: string?, title: string?, pending: boolean): { [string]: any }
		return { chat = chat, key = `plan:{chat}`, tool = tool, kind = kind, title = title, pending = pending }
	end

	-- Each review shown, by `<chat>:<tool>` (`qjt`'s `<session>:<toolUse>`:
	-- another review starts clean), kept outside the tab so it outlives a
	-- swap of the tab; let go as the review is cleared.
	type Review = {
		key: string,
		-- What it reviews: `{ kind, plan, title?, request?, savings?, levels,
		-- handoff, default_level }`, the request only while it was opened
		-- pending; nil until known.
		snap: any,
		submitting: any,
		-- `u`: a sent-back review whose comments weren't delivered.
		failed: any,
		-- `f`: the level the person chose (nil: the chat's own, `Olu`).
		level: any,
		-- `p`: the chat the approval went to ("current" | "new").
		choice: any,
		-- Its comments (plan_comments.luau): `{ { id, anchor, body, from,
		-- to } }`, what `submit` sends (the proxy reads `anchor` and `body`).
		comments: any,
		read: boolean,
		-- Its number (its states' names), and its comments made so far.
		n: number,
		made: number?,
	}
	local reviews: { [string]: Review } = {}
	-- (Each made afresh: a cleared review's states aren't found again.)
	local made = 0

	local function review_of(data: any): Review
		local key = `{data.chat}:{data.tool or ""}`
		local r = reviews[key]
		if not r then
			made += 1
			local name = `droid.plan.{made}`
			r = {
				key = key,
				snap = ui.state(`{name}.snap`, nil :: any),
				submitting = ui.state(`{name}.submitting`, false),
				failed = ui.state(`{name}.failed`, false),
				level = ui.state(`{name}.level`, nil :: any),
				choice = ui.state(`{name}.choice`, "current"),
				comments = ui.state(`{name}.comments`, {} :: { any }),
				read = false,
				n = made,
			}
			reviews[key] = r
		end
		return r :: Review
	end

	-- What a waiting review (`droid.reviews()`'s) says, kept.
	local function snapshot(live: any, pending: boolean): any
		return {
			kind = live.kind,
			plan = live.plan or "",
			title = live.title,
			request = if pending then live.request else nil,
			savings = live.savings,
			levels = live.levels or {},
			handoff = live.handoff == true,
			default_level = live.default_level or "medium",
		}
	end

	local function reason(err: any): string
		if type(err) == "table" and err.message then
			return tostring(err.message)
		end
		return tostring(err)
	end

	local function blank(s: any): boolean
		return type(s) ~= "string" or string.find(s, "%S") == nil
	end

	local function header(title: () -> string, plan: () -> string, kind: () -> string, close: () -> ()): Node
		return ui.row {
			id = "droid-plan-header",
			w_full = true,
			h = 40,
			shrink = 0,
			items = "center",
			gap = "$space.1",
			pl = "$space.2",
			pr = "$space.3",
			border_sides = { 0, 0, 1, 0 },
			border_color = "$border.subtle",
			ui.row {
				grow = 1,
				min_w = 0,
				items = "center",
				gap = "$space.1",
				ui.div { shrink = 0, color = "$text.secondary", Icon { name = "document", size = 16 } },
				-- (`ButtonLabel` in the secondary tone.)
				Text { title, style = "body", tone = "secondary", weight = "$font.weight.medium", truncate = true, min_w = 0 },
			},
			ui.row {
				shrink = 0,
				items = "center",
				gap = "$space.1",
				IconButton {
					id = "droid-plan-download",
					icon = "download",
					size = "md",
					label = zeron.s("plan.download"),
					disabled = function(): boolean
						return blank(plan())
					end,
					on_click = function()
						if not blank(plan()) then
							droid.review.save(kind(), plan()):after(function() end, function(err: any)
								print(`droid: plan: not saved: {reason(err)}`)
							end)
						end
					end,
				},
				IconButton { id = "droid-plan-close", icon = "close", size = "md", label = zeron.s("plan.close"), on_click = close },
			},
		}
	end

	-- The tab (`zeron.tab`): `tab.data` is `M.data`'s.
	function M.Tab(tab: any): Node
		local data = if type(tab.data) == "table" then tab.data else {}
		local chat: string = data.chat or ""
		local r = review_of(data)
		local panel = zeron.context("panel")
		local waiting = droid.reviews()
		-- The chat's waiting review, if it's this call's.
		local function live(): any
			local x = waiting()[chat]
			if x and (data.tool == nil or x.tool == nil or x.tool == data.tool) then
				return x
			end
			return nil
		end
		-- `isPendingApproval`: opened pending, and its request still waits.
		local function pending(): boolean
			local s = r.snap:get()
			local x = live()
			return s ~= nil and s.request ~= nil and x ~= nil and x.request == s.request
		end
		-- What it reviews: the waiting review's, else what the answered call
		-- asked (row 140), else nothing to show.
		ui.effect(function()
			local x = live()
			local s = r.snap:peek()
			if x and (s == nil or (data.pending == true and s.request == nil)) then
				local now = snapshot(x, data.pending == true)
				ui.after(0, function()
					r.snap:set(now)
				end)
			elseif not x and s == nil and not r.read and data.tool then
				r.read = true
				ui.after(0, function()
					droid.review.input(chat, data.tool):after(function(found: any)
						if r.snap:peek() == nil then
							local plan = if type(found) == "table" then found.plan else nil
							r.snap:set({
								kind = (if type(found) == "table" then found.kind else nil) or data.kind or "spec",
								plan = plan or "",
								title = if type(found) == "table" then found.title else nil,
							})
						end
					end, function(err: any)
						print(`droid: plan: the call's input wasn't read: {reason(err)}`)
					end)
				end)
			end
		end)

		local mounted = true
		ui.on_cleanup(function()
			mounted = false
		end)
		-- (`g`, and the end of `m`: the review cleared, the tab gone.)
		local function close()
			reviews[r.key] = nil
			r.failed:set(false)
			if panel and panel.close_tab then
				panel.close_tab { key = data.key or `plan:{chat}` }
			end
		end

		local function kind(): string
			local s = r.snap:get()
			return (if s then s.kind else nil) or data.kind or "spec"
		end
		local function plan(): string
			local s = r.snap:get()
			return if s and type(s.plan) == "string" then s.plan else ""
		end
		local function title(): string
			local s = r.snap:get()
			local t = if s and not blank(s.title) then s.title else data.title
			return if blank(t) then zeron.s("plan.untitled") else string.gsub(t, "^%s+", "")
		end

		-- `Plu`'s `m`.
		local function submit(choice: any)
			local s = r.snap:peek()
			local failed = r.failed:peek()
			if r.submitting:peek() or not s or (not failed and not pending()) then
				return
			end
			local cancel = choice.outcome == "cancel"
			local comments = r.comments:peek()
			-- (`C`: a sent-back review's comments go as a message.)
			local with_message = cancel and #comments > 0
			r.submitting:set(true)
			if not cancel then
				r.choice:set(if choice.new_chat then "new" else "current")
			end
			local function settle(answer: any)
				r.submitting:set(false)
				if not mounted then
					return
				end
				close()
				if type(answer) == "table" and type(answer.chat) == "string" then
					zeron.open({ session = answer.chat })
				end
				-- (`b`: sent back, the composer takes the keys.)
				if cancel then
					zeron.focus_composer()
				end
			end
			local function failure(err: any)
				r.submitting:set(false)
				print(`droid: plan: the review wasn't answered: {reason(err)}`)
			end
			local function send()
				droid.review.retry(chat, s.plan or "", comments):after(function(sent: any)
					if type(sent) == "table" and sent.feedback_failed then
						r.submitting:set(false)
					else
						settle(nil)
					end
				end, failure)
			end
			if failed then
				if with_message then
					send()
				else
					settle(nil)
				end
				return
			end
			local asked = if cancel then { outcome = "cancel" } else { level = r.level:peek() or s.default_level, new_chat = choice.new_chat == true }
			droid.review.answer(chat, s.request, asked, if with_message then {} else comments):after(function(answer: any)
				if with_message then
					r.failed:set(true)
					send()
				else
					settle(answer)
				end
			end, function(err: any)
				if reason(err) == HANDOFF_FAILED then
					-- (The approval went; its new chat didn't start.)
					zeron.toast(zeron.s("plan.handoff_failed"), { tone = "danger" })
					settle(nil)
				else
					failure(err)
				end
			end)
		end

		-- The foot (`pe`): the failure bar, else the approval bar while it
		-- shows (`showApprovalBar`).
		local function foot(): string
			local s = r.snap:get()
			if not s then
				return "none"
			elseif r.failed:get() then
				return "failed"
			elseif r.submitting:get() or pending() then
				return `approval:{s.request or ""}`
			end
			return "none"
		end
		-- Comments allowed (`D`, R:540280): while either bar shows.
		local comments = comments_of.new(r, function(): boolean
			return foot() ~= "none"
		end)
		local pictures = pictures_of(chat)
		local view = ui.ref()

		local function bar_review(): any
			local s = r.snap:peek() or {}
			return {
				kind = s.kind or kind(),
				levels = s.levels or {},
				handoff = s.handoff == true and (s.kind or kind()) ~= "mission",
				savings = s.savings,
				default_level = s.default_level,
				level = r.level,
				choice = r.choice,
				submitting = r.submitting,
				comments = r.comments,
			}
		end

		return ui.column {
			id = "droid-plan",
			w_full = true,
			h_full = true,
			min_h = 0,
			header(title, plan, kind, close),
			ui.scroll {
				id = "droid-plan-body",
				ref = view,
				w_full = true,
				grow = 1,
				min_h = 0,
				ui.presence(function(): string
					local s = r.snap:get()
					return if s == nil then "unknown" elseif blank(s.plan) then "blank" else "plan"
				end, function(key: string): Node
					if key == "unknown" then
						return ui.column {}
					end
					return ui.column {
						w_full = true,
						px = "$space.5",
						py = "$space.4",
						if key == "blank"
							then Text { zeron.t("plan.empty"), style = "body", tone = "tertiary" }
							else comments.Body(Markdown { text = plan, marks = comments.marks, pictures = pictures, group = `plan:{r.key}` }, view),
					}
				end, { w_full = true }),
			},
			ui.presence(foot, function(key: string): Node
				if key == "failed" then
					return bar.Failure {
						review = bar_review(),
						retry = function()
							submit({ outcome = "cancel" })
						end,
					}
				elseif key ~= "none" then
					return bar.Approval { review = bar_review(), submit = submit }
				end
				return ui.div {}
			end, { w_full = true }),
		}
	end

	-- A node of nothing beside each chat's transcript that opens the Plan
	-- tab as the chat's review comes, each request once while it shows.
	function M.opener()
		zeron.place {
			at = "hook:chat.transcript",
			after = function(): Node
				local session = zeron.context("session")
				local panel = zeron.context("panel")
				if not session or type(session.id) ~= "string" or not panel then
					return ui.div {}
				end
				local chat: string = session.id
				local waiting = droid.reviews()
				local announced: { [string]: boolean } = {}
				ui.effect(function()
					local x = waiting()[chat]
					if not x or type(x.request) ~= "string" or announced[x.request] then
						return
					end
					-- (Marked as it opens, once the frame is done: a timer
					-- made here goes with this effect's next run, so each
					-- run asks again until one opens it; R40 C, 2e454282.)
					local request = x.request
					ui.after(0, function()
						if announced[request] then
							return
						end
						announced[request] = true
						panel.open_tab {
							kind = M.KIND,
							title = zeron.s("plan.tab"),
							icon = "document",
							data = M.data(chat, x.tool, x.kind, x.title, true),
							replace = true,
						}
					end)
				end)
				return ui.div {}
			end,
		}
	end

	return M
end
