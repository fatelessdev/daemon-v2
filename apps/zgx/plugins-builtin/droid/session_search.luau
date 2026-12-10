--!strict
-- Droid's sessions found by what they say, in the command palette (B15c),
-- as the Factory desktop app's palette finds them (`nof`; its rows `tof`,
-- R:1067368-1067391, drawn at R:1065919-1065990): what's typed (two letters
-- or more: the palette's own least, where Factory waits for three;
-- deviation 157) asked of Droid's search (`droid.search`), each session
-- found a row under "In Sessions":
--
--   its title, else "Untitled Session" (`commandPalette.untitledSession`);
--   "N matches" at its end when it has any (`xn > 0`); drawn as the chat
--   here that holds it (its state and project, as the palette draws that
--   chat), else when it last moved, Droid's mark; and its first two
--   snippets under it, the match marked (`Rif`).
--
-- Chosen, it opens: in the chat that holds it, else a chat made and bound
-- to it, as the GPUI shell's `open_droid_search_hit` (`droid.search_open`);
-- a failure is the proxy's words ("Couldn't open the Droid session: …").

return function(zeron: any, droid: any)
	local function open(row: any)
		if type(row.chat) == "string" then
			zeron.open({ session = row.chat })
			return
		end
		droid.search_open(row.session, row.title):after(function(answer: any)
			if type(answer) == "table" and type(answer.chat) == "string" then
				zeron.open({ session = answer.chat })
			end
		end, function(why: any)
			zeron.toast(if type(why) == "table" and why.message then tostring(why.message) else tostring(why or ""), { tone = "danger" })
		end)
	end

	zeron.palette_search(function(query: string): any
		return {
			after = function(_, ok: (any) -> (), fail: (any) -> ())
				droid.search(query):after(function(found: any)
					local rows = {}
					for _, row in (if type(found) == "table" then found else {}) :: { any } do
						local count = tonumber(row.count) or 0
						table.insert(rows, {
							id = row.session,
							label = row.title or zeron.s("session_search.untitled"),
							section = zeron.s("session_search.section"),
							hint = if count > 0 then zeron.s("session_search.matches", { n = count }) else nil,
							chat = row.chat,
							time = row.time,
							mark = "droid",
							snippets = row.snippets,
							run = function()
								open(row)
							end,
						})
					end
					ok(rows)
				end, fail)
			end,
		}
	end)
end
