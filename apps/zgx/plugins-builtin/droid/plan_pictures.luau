--!strict
-- The pictures a plan names (`![alt](src)`), as the Factory desktop app's
-- review panel loads them (`QPo` R:859405, `IWd` R:859185; row 143), drawn
-- as Zeron draws a reply's (`@ds/markdown`'s `pictures`, ds/reply_picture):
--
-- - A web address (`https:`, `http:`, `data:`, `blob:`, `//`: `pWd`) is
--   drawn as it is.
-- - Anything else is a file in the chat's session's folder (`yWd`: a
--   `file://` taken off, `/C:/…` read as `C:/…`, `%xx` decoded), read
--   through Droid's daemon (`getWorkspaceFileContent`, base64) by the
--   proxy, which keeps it as a file (`droid.review.picture`). Loading
--   while it comes; when Droid can't read it, it says so and isn't asked
--   again. A connection that failed is asked again after 1 second, doubling
--   to 15 (`xWd`, `vWd`), loading meanwhile, as Factory's query stays
--   pending through its retries.
-- - Each read once a chat, kept while the plugin runs.
--
--   local pictures = require("./plan_pictures")(zeron, droid)(chat)
--   Markdown { text = plan, pictures = pictures, group = "plan:…" }

-- `pWd`.
local WEB = { "^https?:", "^data:", "^blob:", "^//" }

local function web(src: string): boolean
	local low = string.lower(src)
	for _, p in WEB do
		if string.find(low, p) then
			return true
		end
	end
	return false
end

-- `yWd`: the path a `src` names.
local function path_of(src: string): string
	local file = string.find(string.lower(src), "^file://") ~= nil
	local n = if file then string.sub(src, 8) else src
	if string.find(n, "^/%a:[\\/]") then
		n = string.sub(n, 2)
	elseif file and string.sub(n, 1, 1) ~= "/" and not string.find(n, "^%a:[\\/]") then
		n = "//" .. n
	end
	-- (`decodeURIComponent`, which leaves a malformed one as it was.)
	if string.find(n, "%%[^%x]") or string.find(n, "%%%x[^%x]") or string.find(n, "%%%x?$") then
		return n
	end
	local decoded = string.gsub(n, "%%(%x%x)", function(h: string): string
		return string.char(tonumber(h, 16) :: number)
	end)
	return decoded
end

-- `xWd`: the wait before asking again after `tries` failed connections.
local function wait(tries: number): number
	return math.min(1000 * 2 ^ (tries - 1), 15000)
end

return function(_zeron: any, droid: any)
	-- Every picture read, by `<chat>|<path>`.
	local kept = ui.state("droid.plan.pictures", {} :: { [string]: any })

	local function set(key: string, p: any)
		kept:set_key({ key }, p)
	end

	return function(chat: string): any
		local function key(src: string): string
			return `{chat}|{path_of(src)}`
		end
		local read: (src: string) -> ()
		read = function(src: string)
			local k = key(src)
			local was = kept:peek()[k]
			local tries = if was then was.tries or 0 else 0
			set(k, { state = "loading", tries = tries, asked = true })
			droid.review.picture(chat, path_of(src)):after(function(got: any)
				if type(got) == "table" and type(got.src) == "string" then
					set(k, { state = "ready", src = got.src, tries = 0, asked = true })
				else
					local why = if type(got) == "table" and type(got.error) == "string" then got.error else nil
					set(k, { state = "failed", error = why, tries = 0, asked = true })
				end
			end, function(_err: any)
				-- (A connection that failed: loading still, asked again.)
				local now = tries + 1
				set(k, { state = "loading", tries = now, asked = true })
				ui.after(wait(now), function()
					read(src)
				end)
			end)
		end
		return {
			resolve = function(src: string): any
				if web(src) then
					return { state = "ready", src = src }
				end
				return kept:get()[key(src)] or { state = "loading" }
			end,
			fetch = function(src: string)
				if web(src) then
					return
				end
				local was = kept:peek()[key(src)]
				if was and was.asked then
					return
				end
				read(src)
			end,
		}
	end
end
