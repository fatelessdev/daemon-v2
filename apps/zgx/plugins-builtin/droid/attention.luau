--!strict
-- Daemon: the doc a workstream's agent asked the person to look at
-- (Droid's `RequestAttention`, flag `workstream_doc_collab_m2`), over the
-- chat's message box. Droid keeps one per session until it is opened or
-- dismissed (`src/services/attentionRequests.ts`), sent whole after every
-- change (`attention_requests_changed`) and with each load
-- (`pendingAttentionRequests`); the proxy publishes it with the chat's
-- session (`droid.session(chat)().attention`: `{ requestId, path, heading?
-- { slug, text }, note, requestedAt }`, session_watch.rs).
--
-- The Factory desktop app this follows (1.1.0) has no RequestAttention UI,
-- so the look is Daemon's, from Zeron's pieces (docs/zgx/decisions.md,
-- "RequestAttention"): Zeron's notice (ds/banner) at the composer's head,
-- as the lead's attention card (lead_cards.luau):
--
-- - Title "Droid asked you to look at {file}", "{file} › {heading}" when it
--   names a section; its body the agent's note.
-- - Open: the Shared files tab opened at the file (files_link.luau, as a
--   chat's file link opens it), then the request cleared: Droid's "until
--   it is opened".
-- - Its dismiss: the request cleared (`clearAttention`, Droid's
--   `daemon.clear_attention_request`); a refusal is a toast.
--
--   require("./attention")(zeron, droid)   placed once, at load

local Banner = require("@ds/banner")

return function(zeron: any, droid: any)
	local Link = require("./files_link")(zeron, droid)

	local function failed(err: any)
		zeron.toast(if type(err) == "table" and err.message then tostring(err.message) else tostring(err), { tone = "danger" })
	end

	-- What the title names: the file's name, and its section when it names one.
	local function target(r: any): string
		local name = tostring(r.path or "")
		local heading = if type(r.heading) == "table" then r.heading.text else nil
		if type(heading) == "string" and heading ~= "" then
			return `{name} › {heading}`
		end
		return name
	end

	zeron.place {
		at = "hook:chat.composer.head",
		after = function(): Node
			local session = zeron.context("session")
			-- (The composer provides its session's id; a page, its record.)
			if type(session) == "table" and session.id == nil and type(session.get) == "function" then
				session = session:get()
			end
			local chat: string? = if type(session) == "table" then session.id elseif type(session) == "string" then session else nil
			if type(chat) ~= "string" then
				return ui.div {}
			end
			local id: string = chat
			local panel = zeron.context("panel")
			local now = droid.session(id)
			local teams = droid.workstreams()
			local function request(): any
				local s = now()
				local list = if type(s) == "table" and type(s.attention) == "table" then s.attention else nil
				return list and list[1]
			end
			-- The workstream whose folder holds the file: the lead's, this
			-- chat being its lead (Factory: the doc is in the session's shared
			-- folder).
			local function workstream(): string?
				for _, w in teams() or {} do
					if w.chat ~= nil and w.chat == id then
						return w.id
					end
				end
				return nil
			end
			local function clear(r: any)
				droid.session_act(id, { kind = "clearAttention", requestId = r.requestId }):after(function() end, failed)
			end
			return ui.presence(function(): string
				local r = request()
				return if r then tostring(r.requestId) else ""
			end, function(key: string): Node
				if key == "" then
					return ui.div {}
				end
				return ui.div {
					id = "droid-doc-request",
					w_full = true,
					pb = "$space.2",
					Banner.Banner {
						tone = "info",
						icon = "document",
						title = function(): string
							local r = request()
							return if r then zeron.s("attention.title", { target = target(r) }) else ""
						end,
						body = function(): string
							local r = request()
							return if r then tostring(r.note or "") else ""
						end,
						action = {
							label = zeron.s("attention.open"),
							primary = true,
							on_click = function()
								local r, ws = request(), workstream()
								if not r then
									return
								end
								if ws then
									Link.opener(panel).path(ws, r.path)
								end
								clear(r)
							end,
						},
						on_dismiss = function()
							local r = request()
							if r then
								clear(r)
							end
						end,
					},
				}
			end, {
				w_full = true,
				enter = { opacity = { 0, 1 }, y = { 8, 0 }, duration = 180, ease = "outQuad" },
				exit = { opacity = 0, y = 8, duration = 120 },
			})
		end,
	}
end
