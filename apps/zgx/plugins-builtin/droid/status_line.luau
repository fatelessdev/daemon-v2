--!strict
-- Droid's status line: what a Droid chat's session is busy with besides its
-- reply, worded and ordered as the Factory desktop app's active-session
-- status (renderer R:878660-878705; the proxy decides it,
-- crates/proto/src/droid_status_line.rs): compacting the conversation, with
-- its spinner, then a model retry while the session works; and a typed
-- `/compress` or `/handoff` at work ("Compressing history...", Factory's
-- `droidStatusIndicator.compacting` I:13092, with its spinner); and while
-- Droid waits on the person, Factory's "Waiting for your input..." (its chat
-- status indicator, I:13096). Factory draws it
-- as a line over the composer; here it stands in the turn's working word's
-- place for as long as it applies, as the GPUI app had it replace its
-- strip's word (crates/ui/src/shell.rs 13237-13245): the user's placement,
-- deviation 43. Zeron's turn foot reads what this says
-- (ui/screens/chat/turn_glue.luau, `chat.turn_word`).
--
-- A node of nothing beside every chat's transcript (`hook:chat.transcript`)
-- keeps the chat's session watched while it shows and says the line, worded
-- from `locales/` (`status_line.<key>`, Factory's text unchanged), as it
-- moves.
--
--   local line = require("./status_line")(zeron, droid)
--   line.words({ key = "retrying", attempt = 2, spins = false })
--     → { text = "Retrying the model request (attempt 2)...", spinner = false }

export type Line = { text: string, spinner: boolean }
export type Word = { text: string?, spinner: boolean, live: boolean }

return function(zeron: any, droid: any)
	local M = {}

	-- The words for a published `status` (nil: no line).
	function M.words(status: any): Line?
		if type(status) ~= "table" then
			return nil
		end
		if status.key == "compacting" then
			return { text = zeron.s("status_line.compacting"), spinner = status.spins == true }
		elseif status.key == "compressing" then
			-- (A typed `/compress` or `/handoff` at work: Factory's
			-- `droidStatusIndicator.compacting`, its spinner beside.)
			return { text = zeron.s("status_line.compressing"), spinner = status.spins == true }
		elseif status.key == "retrying" then
			return { text = zeron.s("status_line.retrying", { attempt = status.attempt or 1 }), spinner = status.spins == true }
		end
		return nil
	end

	-- What's told of a published session in the turn's working word's place
	-- (nil: nothing). Daemon (R35): `live` while Droid works or waits, so the
	-- turn foot doesn't call a reply Droid is still on cut off in a chat with
	-- no run here; and while Droid waits on the person, Factory's waiting
	-- line with its spinner ("Waiting for your input...", I:13096: `Svl`
	-- R:446657 reads Waiting first, `xla` R:317070 its words, `kla`'s `y1`
	-- R:317256 the spinner beside every mode).
	function M.word(now: any): Word?
		if type(now) ~= "table" then
			return nil
		end
		local live = now.working == true
		local line = if now.waiting == true
			then { text = zeron.s("status_line.waiting"), spinner = true }
			else M.words(now.status)
		if not line and not live then
			return nil
		end
		return { text = if line then line.text else nil, spinner = line ~= nil and line.spinner, live = live }
	end

	zeron.place {
		at = "hook:chat.transcript",
		after = function(): Node
			local session = zeron.context("session")
			if not session or type(session.id) ~= "string" then
				return ui.div {}
			end
			local chat: string = session.id
			local read = droid.session(chat)
			-- (Told only as its words move; nothing said yet.)
			local said = ""
			ui.effect(function()
				local line = M.word(read())
				local key = if line then `{line.text or ""}\0{line.spinner}\0{line.live}` else ""
				if key ~= said then
					said = key
					-- (After the watch is asked, never from inside the
					-- build: the host's answer moves the turn foot.)
					ui.after(0, function()
						droid.turn_word(chat, line)
					end)
				end
			end)
			return ui.div {}
		end,
	}

	return M
end
