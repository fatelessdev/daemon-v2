--!strict
-- What a Droid chat's typed commands come to, and its context breakdown
-- (B15a). `/compress`, `/handoff`, `/create-skill` and
-- `/rewind-conversation` are Droid's driver's
-- (crates/harness/src/droid/app_commands.rs); the window takes each finished
-- one and the proxy publishes it as an event on the chat
-- (`droid.session(chat)`'s `events`, apps/zgx/src/plugins/droid/
-- session_actions.rs). A node beside every chat's transcript
-- (`hook:chat.transcript`, the session provided) acts on each event once:
--
--   compressed     a toast: "Compressed N messages into a summary" ("Nothing
--                  to compress yet" for none), the GPUI app's words
--                  (crates/ui/src/harness/compress.rs `done`; deviation 43)
--   failed         Factory's toast, its title and the error: "Failed to
--                  compress session" / "Failed to hand off session" (`S3`,
--                  `ly` R:876173-876232)
--   handoff        the new chat opened (`ly`: Factory opens the new session)
--   create_skill   `/create-skill`'s dialog, the text it was given trimmed
--                  (`J1` R:876335: `w1(args?.trim() ?? "")`;
--                  create_skill.luau)
--   rewind_conversation  the rewind modal at its list (`sb`: `nA()`,
--                  R:876348; rewind.luau `open`, the idle toast included)
--
-- Above a handoff's new chat, until its session works, Factory's empty
-- state (R:880199-880214): "This session is a continuation from a
-- compressed session:", a space, and the chat it continues (its title,
-- else its session's id), opening it.
--
-- And a click on Zeron's context ring in a Droid chat opens Factory's
-- breakdown (context_breakdown.luau): this plugin's "context" menu item,
-- offered on the Droid chats it shows (ui/screens/plugins/menus.luau
-- `first`).
--
-- And "Copy as Markdown" (B15c), Factory's session menu item (`St`
-- R:465696-465708) on the chat's row menu (zgx has no header menu;
-- deviation 56): on the Droid chats shown that aren't a mission's agent
-- (`isMissionAgent`, R:465545), the session as Factory writes it (`C0a`,
-- from Droid's daemon: `session_act { kind = "markdown" }`), copied, then
-- Factory's toast "Copied session as Markdown" (`NY` R:480653-480680); a
-- failure: "Failed to copy session as Markdown" and why (Droid's words, or
-- Factory's "Clipboard is unavailable. Try again." when the window's
-- clipboard won't take it).
--
-- And Rewind (B15b, rewind.luau): Factory's button among the person's
-- messages' hover actions, its modal, and once a rewind has made its chat,
-- that chat opened with the message's words put in its composer (`LZd`:
-- the draft), written into that chat's own draft (`zeron.compose`'s `session`).
--
-- One dialog at a time, drawn by the node whose chat it is.

return function(zeron: any, droid: any)
	local CreateSkill = require("./create_skill")(zeron, droid)
	local ForkSession = require("./fork_session")(zeron, droid)
	local Breakdown = require("./context_breakdown")(zeron, droid)
	local Rewind = require("./rewind")(zeron, droid)

	-- The dialog open: nil | { kind ("create_skill" | "fork_session" |
	-- "breakdown" | "rewind"), chat, text?, points?, message?, n (each asked anew) }.
	local dialog = ui.state("droid.session.dialog", nil :: any)
	local asked = 0
	local function ask_dialog(kind: string, chat: string, text: string?, more: { points: { any }?, message: string? }?)
		asked += 1
		dialog:set({ kind = kind, chat = chat, text = text, points = more and more.points, message = more and more.message, n = asked })
	end

	-- A rewind's new chat opened with the words in its composer: written
	-- into its draft (`session = chat`, after what's there) whether or not
	-- it's shown yet; arriving there gives the composer the keys.
	local function rewound(chat: string, words: string)
		if words ~= "" then
			zeron.compose(words, { session = chat })
		end
		zeron.open({ session = chat })
	end

	-- Each event acted on once, by any node; and, for each chat, the newest
	-- event there was when this plugin first heard it (none acted on: told
	-- before this plugin was loaded again).
	local seen: { [number]: boolean } = {}
	local floor: { [string]: number } = {}

	local function act(chat: string, e: any, now: any)
		if e.kind == "compressed" then
			zeron.toast(zeron.s("session_commands.compressed", { n = tonumber(e.removed) or 0 }))
		elseif e.kind == "failed" then
			local title = zeron.s(if e.name == "handoff" then "session_commands.handoff_failed" else "session_commands.compress_failed")
			zeron.toast(`{title}: {tostring(e.error or "")}`, { tone = "danger" })
		elseif e.kind == "handoff" and type(e.chat) == "string" then
			zeron.open({ session = e.chat })
		elseif e.kind == "create_skill" then
			ask_dialog("create_skill", chat, string.match(tostring(e.text or ""), "^%s*(.-)%s*$") or "")
		elseif e.kind == "rewind_conversation" then
			Rewind.open(chat, Rewind.offered(now), nil, function(chat: string, points: { any }, message: string?)
				ask_dialog("rewind", chat, nil, { points = points, message = message })
			end)
		end
	end

	local function heard(chat: string, now: any)
		local events = if type(now) == "table" and type(now.events) == "table" then now.events else {}
		if floor[chat] == nil then
			local newest = 0
			for _, e in events do
				newest = math.max(newest, tonumber(e.id) or 0)
			end
			floor[chat] = newest
			return
		end
		for _, e in events do
			local id = tonumber(e.id) or 0
			if id > floor[chat] and not seen[id] then
				seen[id] = true
				act(chat, e, now)
			end
		end
	end

	-- "Copy as Markdown" on the Droid chats shown that may copy (`only`).
	local copying = false
	local function copy(chat: string)
		if copying then
			return
		end
		copying = true
		local function failed(said: string)
			local title = zeron.s("session_commands.copy_markdown_failed")
			zeron.toast(if said ~= "" then `{title}: {said}` else title, { tone = "danger" })
		end
		droid.session_act(chat, { kind = "markdown" }):after(function(answer: any)
			copying = false
			local text = if type(answer) == "table" then tostring(answer.markdown or "") else ""
			-- (`NY`: a clipboard that won't take it is "Clipboard is
			-- unavailable. Try again.")
			if pcall(ui.clipboard.write, text) then
				zeron.toast(zeron.s("session_commands.copied_markdown"))
			else
				failed(zeron.s("session_commands.clipboard_unavailable"))
			end
		end, function(why: any)
			copying = false
			failed(if type(why) == "table" and why.message then tostring(why.message) else tostring(why or ""))
		end)
	end

	-- The breakdown offered on the Droid chats shown (`only`), and the copy
	-- on those of them that may copy.
	local offered = ""
	local function offer(chats: { string }, copies: { string })
		local key = table.concat(chats, "\n") .. "\n|\n" .. table.concat(copies, "\n")
		if key == offered then
			return
		end
		offered = key
		zeron.menu {
			kind = "context",
			id = "breakdown",
			label = zeron.s("context.title"),
			only = chats,
			run = function(context: any)
				if type(context) == "table" and type(context.id) == "string" then
					ask_dialog("breakdown", context.id)
				end
			end,
		}
		zeron.menu {
			kind = "session",
			id = "copy_markdown",
			label = zeron.s("session_commands.copy_markdown"),
			only = copies,
			run = function(context: any)
				if type(context) == "table" and type(context.id) == "string" then
					copy(context.id)
				end
			end,
		}
		zeron.menu {
			kind = "session",
			id = "fork",
			label = zeron.s("session_commands.fork"),
			only = copies,
			run = function(context: any)
				if type(context) == "table" and type(context.id) == "string" then
					local s = zeron.context_of("session", context.id)
					local title = if type(s) == "table" and type(s.title) == "string" then s.title else ""
					ask_dialog("fork_session", context.id, title)
				end
			end,
		}
	end

	-- A dialog's open state; the dialog forgotten once it has shut (as
	-- auto_dialogs' `opened`), unless another was asked since.
	local function opened(n: number): State<boolean>
		local open = ui.use_state(true)
		ui.effect(function()
			if not open:get() then
				-- (Once it has left: the dialog's leaving takes 130 ms.)
				ui.after(200, function()
					local d = dialog:peek()
					if d ~= nil and d.n == n then
						dialog:set(nil)
					end
				end)
			end
		end)
		-- (Shut and then taken down before that wait ran out, as when Start
		-- skill creation opens its new chat and this chat's transcript goes
		-- with it: forgotten now, or the chat brings it back empty when next
		-- shown, R28 B4. Factory shuts its modal for good as it opens the
		-- chat, `ap(!1)` R:875862. Only while it is still this one.)
		ui.on_cleanup(function()
			local d = dialog:peek()
			if not open:peek() and d ~= nil and d.n == n then
				dialog:set(nil)
			end
		end)
		return open
	end

	local Shown = ui.component(function(props: { d: any }): Node
		local d = props.d
		local open = opened(d.n)
		if d.kind == "create_skill" then
			return CreateSkill { chat = d.chat, text = d.text or "", open = open }
		elseif d.kind == "fork_session" then
			return ForkSession { chat = d.chat, title = d.text or "", open = open }
		elseif d.kind == "rewind" then
			return Rewind.Dialog { chat = d.chat, points = d.points or {}, message = d.message, open = open, done = rewound }
		end
		return Breakdown { chat = d.chat, open = open }
	end)

	local function note(from: any): Node
		local title = tostring(from.title or from.chat or "")
		return ui.row {
			id = "droid-continues",
			w_full = true,
			justify = "center",
			px = "$space.6",
			pt = "$space.4",
			ui.rich {
				text_size = "$font.size.md",
				line_height = "$font.line.md",
				color = "$text.secondary",
				ui.span { zeron.s("session_commands.continues") },
				ui.span { " " },
				ui.span {
					title,
					literal = true,
					color = "$text.primary",
					underline = true,
					underline_offset = 4,
					hover = { underline = true, color = "$accent" },
					on_click = function()
						if type(from.chat) == "string" then
							zeron.open({ session = from.chat })
						end
					end,
				},
			},
		}
	end

	zeron.place {
		at = Rewind.AT,
		after = function(): Node
			local session = zeron.context("session")
			local message = zeron.context("message")
			if not session or type(session.id) ~= "string" or not message or type(message.id) ~= "string" then
				return ui.div {}
			end
			return Rewind.Button {
				chat = session.id,
				message = message.id,
				ask = function(chat: string, points: { any }, message: string?)
					ask_dialog("rewind", chat, nil, { points = points, message = message })
				end,
			}
		end,
	}

	-- The handoff's "continues" note, first in the transcript's flow
	-- (`chat.transcript.head`): placed beside the hooked column, the
	-- transcript's list lay over it and took its click (R34).
	zeron.place {
		at = "hook:chat.transcript.head",
		after = function(): Node
			local session = zeron.context("session")
			if not session or type(session.id) ~= "string" then
				return ui.div {}
			end
			local read = droid.session(session.id)
			return ui.presence(function(): string
				local now = read()
				local from = if type(now) == "table" then now.continues else nil
				return if type(from) == "table" then `{from.chat}\0{from.title}` else ""
			end, function(key: string): Node
				local now = read()
				if key == "" or type(now) ~= "table" then
					return ui.div {}
				end
				return note(now.continues)
			end, { w_full = true })
		end,
	}

	zeron.place {
		at = "hook:chat.transcript",
		before = function(): Node
			local session = zeron.context("session")
			if not session or type(session.id) ~= "string" then
				return ui.div {}
			end
			local chat: string = session.id
			local read = droid.session(chat)
			ui.effect(function()
				local now = read()
				local chats = droid.droid_chats()
				local copies = droid.copy_chats()
				-- (Acted on after the build: a toast, a chat opened, a
				-- dialog, the menu told.)
				ui.after(0, function()
					if now ~= nil then
						heard(chat, now)
					end
					offer(chats, copies)
				end)
			end)
			return ui.column {
				w_full = true,
				ui.presence(function(): string
					local d = dialog:get()
					return if d ~= nil and d.chat == chat then `{d.kind}:{d.n}` else ""
				end, function(key: string): Node
					local d = dialog:peek()
					if key == "" or d == nil then
						return ui.div {}
					end
					return Shown { d = d }
				end),
			}
		end,
	}
end
