--!strict
-- Daemon: a MessageUser lead's threads, as the Factory desktop app 1.28.0
-- draws them (strings `chat.missionThreadV2`, `zBf`). A lead whose tag says
-- `userMessaging: "tool"` (flag `MissionsV2MessageUser`) reaches the person
-- only through its posts; Droid's harness places them, the person's
-- messages and the lead's questions and doc requests in threads as the
-- app's `bye` does (crates/harness/src/droid/chat_threads.rs), and the proxy
-- publishes them with the chat's session (`droid.session(chat)().threads`:
-- `{ rootId, root?, entries }`, each entry `{ id, fromUser, text,
-- createdAt, automation?, kind, waiting? }`).
--
-- - A root's row (`NCc`/`BCc`, R28:158823-158880), under the post
--   (`hook:chat.droid_post`, ds/transcript) or under the person's message
--   (beside its words, `.message-user >> role:article`), at its end for a thread the person
--   started: the people in it, "{n} replies" (when there are replies, or no
--   questions), "{n} new" with an accent dot, "{n} questions", and "Last
--   reply {when}" while it's hovered. Pressed, it opens the thread.
-- - "Reply in thread" (`U2o`): on a post while it's hovered, and among a
--   person's message's hover actions (`chat.message.actions`).
-- - The thread (`xCc`/`hSc`, R28:157940-158745), a tab of the chat's panel
--   ("Thread"): "{n} Replies" or "No replies yet" · "Started by {name}";
--   the root (or "This thread's first message is not available"); a line
--   with the reply count; the replies, with a "New" line before the first
--   one newer than when the thread was last opened; "Reply to {name}"
--   (`SN`, R28:393963: the reply sent with `replyTo: [root]`,
--   `droid.session_act(chat, { kind = "replyInThread", … })`).
-- - What's new (`l9` R28:205945, `a7n` R28:103755, `ZDi` R28:202281): a
--   thread's replies after the person's own last one there, made more than
--   1.5 s after the thread was read (else the chat was first seen), in a
--   thread the person took part in or Droid started. Reads are kept per
--   chat, as the app's own store keeps them (`kdp` R28:318746):
--   `{ at = { [root] }, before, opened = { [root] }, opened_before }`; the
--   chat's first view sets `before` and `opened_before` to its newest
--   message (R28:394435); a thread shown marks it read and opened.
--
-- Where Daemon differs (deviation 256): the thread opens as a panel tab,
-- not over the transcript; a waiting question in a thread is answered in
-- Zeron's question panel over the message box, and pressing the row opens
-- the thread; quoting an excerpt in a reply is not built.
--
--   require("./threads")(zeron, droid)   placed once, at load; returns
--   `{ KIND, View }` for the tab

local Text = require("@ds/text")
local Icon = require("@ds/icon")
local Markdown = require("@ds/markdown")
local people = require("@ds/people")
local comment = require("@ds/comment")
local control = require("@ds/control")

-- `AAd`: a reply counts as new past this long after the read.
local NEW_AFTER_MS = 1500

return function(zeron: any, droid: any)
	local M = {}
	M.KIND = "droid-thread"

	local reads = zeron.store("thread_reads", {} :: { [string]: any })

	-- Droid's id for a message the transcript shows (rewind.luau's rule).
	local function droid_id(id: string): string
		return (string.gsub(id, "^droid%-msg:", ""))
	end

	-- The chat's threads by root, or nil for a chat that isn't a
	-- MessageUser lead's.
	local function threads_of(chat: string): () -> { [string]: any }?
		local read = droid.session(chat)
		return function(): { [string]: any }?
			local now = read()
			if type(now) ~= "table" or type(now.threads) ~= "table" then
				return nil
			end
			local by: { [string]: any } = {}
			for _, t in now.threads do
				by[t.rootId] = t
			end
			return by
		end
	end

	-- The person's own message (`r7n`): theirs, not an automation's.
	local function own(e: any): boolean
		return e ~= nil and e.fromUser == true and e.automation == nil
	end

	-- A message's author as the thread names it (`iTt`).
	local function author(e: any): string
		if e == nil then
			return zeron.s("threads.droid")
		elseif e.fromUser and e.automation ~= nil then
			return if e.automation ~= "" then e.automation else zeron.s("threads.automation")
		end
		return zeron.s(if e.fromUser then "threads.you" else "threads.droid")
	end

	local function who(e: any): any
		local name = author(e)
		return { id = if e and e.fromUser then "you" else name, name = name }
	end

	-- The chat's reads, as kept (`untracked`: read without following them).
	local function reads_of(chat: string, untracked: boolean?): any
		return ((if untracked then reads:peek() else reads:get()) or {})[chat] or {}
	end

	local function newest(t: any): number
		local at = if t.root then t.root.createdAt or 0 else 0
		for _, e in t.entries or {} do
			at = math.max(at, e.createdAt or 0)
		end
		return at
	end

	-- The chat's first view: what's there now counts as read and opened.
	local function first_view(chat: string, by: { [string]: any })
		local r = reads:peek() or {}
		if r[chat] ~= nil and r[chat].before ~= nil then
			return
		end
		local at = 0
		for _, t in by do
			at = math.max(at, newest(t))
		end
		local next = table.clone(r)
		next[chat] = { at = {}, opened = {}, before = at, opened_before = at }
		reads:set(next)
	end

	-- The chat's threads, once they're there, seen for the first time.
	local function seen(chat: string, by: () -> { [string]: any }?)
		ui.effect(function()
			local all = by()
			if all then
				first_view(chat, all)
			end
		end)
	end

	-- A thread shown: read to its newest reply, opened to its newest message.
	local function mark(chat: string, t: any)
		local r = reads:peek() or {}
		local mine = r[chat] or { at = {}, opened = {} }
		local replies, all = 0, newest(t)
		for _, e in t.entries or {} do
			if e.kind ~= "question" then
				replies = math.max(replies, e.createdAt or 0)
			end
		end
		local at, opened = mine.at or {}, mine.opened or {}
		if replies <= (at[t.rootId] or mine.before or 0) and all <= (opened[t.rootId] or mine.opened_before or -math.huge) then
			return
		end
		local next = table.clone(r)
		local at2, opened2 = table.clone(at), table.clone(opened)
		at2[t.rootId] = math.max(replies, at[t.rootId] or 0)
		opened2[t.rootId] = math.max(all, opened[t.rootId] or 0)
		next[chat] = { at = at2, opened = opened2, before = mine.before, opened_before = mine.opened_before }
		reads:set(next)
	end

	-- `l9`: the thread's new replies.
	local function new_count(chat: string, t: any): number
		local r = reads_of(chat)
		local read = (r.at or {})[t.rootId] or r.before
		if read == nil then
			return 0
		end
		local replies: { any } = {}
		for _, e in t.entries or {} do
			if e.kind ~= "question" then
				table.insert(replies, e)
			end
		end
		-- `a7n`: the person took part, or Droid started it.
		local took_part = own(t.root)
		for _, e in replies do
			took_part = took_part or own(e)
		end
		if not took_part and (t.root == nil or t.root.fromUser) then
			return 0
		end
		local from = 1
		for i, e in replies do
			if own(e) then
				from = i + 1
			end
		end
		local n = 0
		for i = from, #replies do
			if (replies[i].createdAt or 0) > read + NEW_AFTER_MS then
				n += 1
			end
		end
		return n
	end

	local function open(panel: any, chat: string, root: string)
		if panel == nil then
			return
		end
		panel.open_tab {
			kind = M.KIND,
			title = zeron.s("threads.thread"),
			icon = "chat-round-line",
			data = { chat = chat, root = root, key = `{M.KIND}:{chat}` },
			replace = true,
		}
	end

	-- `U2o`: "Reply in thread", Zeron's hover action's size and inks.
	local function reply_button(on_click: () -> ()): Node
		return ui.button {
			class = "droid-thread-reply",
			label = zeron.t("threads.reply_in_thread"),
			tooltip = zeron.s("threads.reply_in_thread"),
			w = 24,
			h = 24,
			p = 0,
			items = "center",
			justify = "center",
			rounded = "$radius.md",
			bg = "#00000000",
			color = "$text.secondary",
			hover = { bg = "$zeron.secondary.bg" },
			active = { bg = "$zeron.secondary.hover" },
			focus = control.ring,
			cursor = "pointer",
			on_click = on_click,
			Icon { name = "chat-round-line", size = 14 },
		}
	end

	-- `NCc`/`BCc`: a root's row, nothing while its thread holds nothing.
	local Row = ui.component(function(props: { chat: string, thread: () -> any?, on_open: () -> () }): Node
		local hovered = ui.use_state(false)
		local function summary(): any?
			local t = props.thread()
			if t == nil then
				return nil
			end
			local entries: { any } = {}
			local waiting, last = 0, nil
			for _, e in t.entries or {} do
				if not (e.kind == "question" and (e.text or "") == "") then
					table.insert(entries, e)
					if e.kind == "question" and e.waiting then
						waiting += 1
					else
						last = e.createdAt
					end
				end
			end
			if #entries == 0 then
				return nil
			end
			local replies = #entries - waiting
			local parts: { string } = {}
			if replies > 0 or waiting == 0 then
				table.insert(parts, zeron.s("threads.reply_count", { count = replies }))
			end
			local new = new_count(props.chat, t)
			if new > 0 then
				table.insert(parts, zeron.s("threads.new_count", { count = new }))
			end
			if waiting > 0 then
				table.insert(parts, zeron.s("threads.question_count", { count = waiting }))
			end
			local faces: { any } = {}
			local seen: { [string]: boolean } = {}
			for _, e in { t.root, table.unpack(entries) } do
				local w = who(e)
				if not seen[w.id] then
					seen[w.id] = true
					table.insert(faces, w)
				end
			end
			return {
				replies = replies,
				new = new,
				waiting = waiting,
				last = last,
				label = table.concat(parts, ", "),
				faces = faces,
				side = if own(t.root) then "end" else "start",
			}
		end
		return ui.presence(function(): string?
			local s = summary()
			return if s then s.side else nil
		end, function(side: string): Node
			local function s(): any
				return summary() or { replies = 0, new = 0, waiting = 0, faces = {} }
			end
			return ui.row {
				class = "droid-thread-row",
				w_full = true,
				justify = if side == "end" then "end" else "start",
				ui.row {
					role = "button",
					label = function(): string
						local now = s()
						return zeron.s(if now.waiting > 0 then "threads.row_open_question" else "threads.row_open", { summary = now.label or "" })
					end,
					focusable = true,
					gap = "$space.2",
					items = "center",
					h = 28,
					px = "$space.2",
					rounded = "$radius.md",
					hover = { bg = "$zeron.secondary.bg" },
					focus = control.ring,
					cursor = "pointer",
					on_hover = function(inside: boolean)
						hovered:set(inside)
					end,
					on_click = props.on_open,
					ui.row {
						gap = ui.raw(-4, "faces overlap as Factory's stack (`Oco`)"),
						items = "center",
						ui.each(ui.computed(function()
							return s().faces
						end), function(w: any): Node
							return people.face(w, 18)
						end, { key = function(w: any): string
							return w.id
						end }),
					},
					ui.show(function(): boolean
						return s().replies > 0 or s().waiting == 0
					end, Text {
						function(): string
							return zeron.s("threads.reply_count", { count = s().replies })
						end,
						style = "caption",
						tone = "accent",
						weight = "$font.weight.medium",
					}),
					ui.show(function(): boolean
						return s().new > 0
					end, ui.row {
						gap = "$space.1",
						items = "center",
						ui.div { w = 6, h = 6, rounded = "$radius.full", bg = "$accent", aria_hidden = true },
						Text {
							function(): string
								return zeron.s("threads.new_count", { count = s().new })
							end,
							style = "caption",
						},
					}),
					ui.show(function(): boolean
						return s().waiting > 0
					end, ui.row {
						gap = "$space.1",
						items = "center",
						Icon { name = "status-input", size = 12 },
						Text {
							function(): string
								return zeron.s("threads.question_count", { count = s().waiting })
							end,
							style = "caption",
						},
					}),
					ui.presence(function(): number?
						local last = s().last
						return if hovered:get() and last ~= nil then last else nil
					end, function(last: number): Node
						return ui.row {
							gap = "$space.1",
							items = "center",
							Text { zeron.t("threads.last_reply"), style = "caption", tone = "tertiary" },
							people.Timestamp { at = last / 1000, size = "xs", tone = "tertiary" },
						}
					end),
				},
			}
		end, { w_full = true })
	end)

	-- The tab: one thread of chat `chat`.
	M.View = ui.component(function(props: { chat: string?, root: string?, panel: any }): Node
		local chat, root = props.chat, props.root
		if type(chat) ~= "string" or type(root) ~= "string" then
			return ui.div {}
		end
		local chat_id: string, root_id: string = chat, root
		local by = threads_of(chat_id)
		local function thread(): any?
			local all = by()
			return if all then all[root_id] else nil
		end
		-- When it was opened before now: the "New" line's mark (`my`).
		local before = reads_of(chat_id, true)
		local opened_at = (before.opened or {})[root_id] or before.opened_before
		ui.effect(function()
			local t = thread()
			if t then
				mark(chat_id, t)
			end
		end)
		local draft = ui.use_state("")
		local sending = ui.use_state(false)
		local function send(text: string)
			if sending:peek() then
				return
			end
			sending:set(true)
			droid.session_act(chat_id, { kind = "replyInThread", text = text, replyTo = root_id }):after(function()
				sending:set(false)
			end, function(why: any)
				sending:set(false)
				draft:set(text)
				zeron.toast(if type(why) == "table" and why.message then tostring(why.message) else tostring(why), { tone = "danger" })
			end)
		end
		local function card(e: any, new_line: boolean): Node
			local icon = if e.kind == "question" then "status-input" elseif e.kind == "request" then "document" else nil
			return ui.column {
				w_full = true,
				gap = "$space.3",
				if new_line
					then ui.row {
						role = "group",
						label = zeron.t("threads.new_line_label"),
						w_full = true,
						gap = "$space.2",
						items = "center",
						ui.div { h = 1, grow = 1, bg = "$accent" },
						Text { zeron.t("threads.new_line"), style = "caption", color = "$accent" },
					}
					else nil,
				comment.CommentCard {
					author = who(e),
					at = (e.createdAt or 0) / 1000,
					body = e.text or "",
					actions = {},
					badge = if icon then ui.div { color = "$text.tertiary", Icon { name = icon, size = 12 } } else nil,
					content = Markdown { text = function()
						return e.text or ""
					end },
				},
			}
		end
		return ui.presence(function(): string
			local t = thread()
			if t == nil then
				return ""
			end
			local ids = { t.root and t.root.id or "-" }
			for _, e in t.entries or {} do
				table.insert(ids, `{e.id}:{e.waiting and 1 or 0}:{#(e.text or "")}`)
			end
			return table.concat(ids, "|")
		end, function(key: string): Node
			local t = thread()
			if key == "" or t == nil then
				return ui.column { w_full = true, p = "$space.4", Text { zeron.t("threads.first_message_not_available"), tone = "secondary" } }
			end
			local count = #(t.entries or {})
			local cards: { Node } = {}
			local marked = false
			for _, e in t.entries or {} do
				local fresh = not marked and opened_at ~= nil and not own(e) and (e.createdAt or 0) > opened_at
				marked = marked or fresh
				table.insert(cards, card(e, fresh))
			end
			local started = author(t.root)
			return ui.column {
				id = "droid-thread",
				w_full = true,
				h_full = true,
				ui.row {
					id = "droid-thread-header",
					w_full = true,
					gap = "$space.2",
					items = "center",
					px = "$space.4",
					py = "$space.3",
					Text {
						if count > 0 then zeron.s("threads.replies_title", { count = count }) else zeron.s("threads.no_replies"),
						weight = "$font.weight.medium",
					},
					if t.root then Text { "·", tone = "tertiary", aria_hidden = true } else nil,
					if t.root then Text { zeron.s("threads.started_by", { name = started }), tone = "secondary" } else nil,
				},
				ui.scroll {
					w_full = true,
					grow = 1,
					ui.column {
						w_full = true,
						gap = "$space.4",
						px = "$space.4",
						pb = "$space.4",
						if t.root
							then comment.CommentCard {
								author = who(t.root),
								at = (t.root.createdAt or 0) / 1000,
								body = t.root.text or "",
								actions = {},
								content = Markdown { text = function()
									return t.root.text or ""
								end },
							}
							else Text { zeron.t("threads.first_message_not_available"), tone = "secondary", wrap = true },
						ui.row {
							w_full = true,
							gap = "$space.2",
							items = "center",
							Text {
								if count > 0 then zeron.s("threads.reply_count", { count = count }) else zeron.s("threads.no_replies"),
								style = "caption",
								tone = "tertiary",
							},
							ui.div { h = 1, grow = 1, bg = "$border.subtle" },
						},
						table.unpack(cards),
					},
				},
				ui.div {
					w_full = true,
					p = "$space.4",
					comment.ReplyComposer {
						value = draft,
						open = true,
						placeholder = zeron.s("threads.reply_placeholder", { name = started }),
						name = zeron.s("threads.reply_placeholder", { name = started }),
						submit = zeron.s("threads.reply"),
						on_submit = send,
					},
				},
			}
		end, { w_full = true, h_full = true })
	end)

	-- A post's reply action and row (ds/transcript's `chat.droid_post`).
	zeron.place {
		at = "hook:chat.droid_post",
		after = function(): Node
			local session = zeron.context("session")
			local post = zeron.context("post")
			-- (The state itself, followed here: `zeron.context` reads it once.)
			local ok, over = pcall(ui.use_context, "post_hovered", nil)
			local hovered = if ok then over else nil
			local panel = zeron.context("panel")
			if not session or type(session.id) ~= "string" or type(post) ~= "string" then
				return ui.div {}
			end
			local chat: string, root: string = session.id, post
			local by = threads_of(chat)
			seen(chat, by)
			local function go()
				open(panel, chat, root)
			end
			return ui.column {
				w_full = true,
				gap = "$space.1",
				Row {
					chat = chat,
					thread = function(): any?
						local all = by()
						return if all then all[root] else nil
					end,
					on_open = go,
				},
				ui.show(function(): boolean
					local all = by()
					return all ~= nil and all[root] ~= nil and hovered ~= nil and hovered:get() == true
				end, ui.row { w_full = true, reply_button(go) }),
			}
		end,
	}

	-- A person's message: its row under it, and "Reply in thread" among its
	-- hover actions.
	local function person(build: (chat: string, root: string, by: () -> { [string]: any }?, panel: any) -> Node): () -> Node
		return function(): Node
			local session = zeron.context("session")
			local message = zeron.context("message")
			local panel = zeron.context("panel")
			if not session or type(session.id) ~= "string" or not message or type(message.id) ~= "string" then
				return ui.div {}
			end
			return build(session.id, droid_id(message.id), threads_of(session.id), panel)
		end
	end
	zeron.place {
		-- (Beside the person's words, the component's root, not the message's
		-- hook: what goes beside that reads none of what it provides.)
		at = ".message-user >> role:article",
		after = person(function(chat, root, by, panel): Node
			seen(chat, by)
			return Row {
				chat = chat,
				thread = function(): any?
					local all = by()
					return if all then all[root] else nil
				end,
				on_open = function()
					open(panel, chat, root)
				end,
			}
		end),
	}
	zeron.place {
		at = ".message-user >> hook:chat.message.actions",
		after = person(function(chat, root, by, panel): Node
			return ui.show(function(): boolean
				local all = by()
				return all ~= nil and all[root] ~= nil
			end, reply_button(function()
				open(panel, chat, root)
			end))
		end),
	}

	return M
end
