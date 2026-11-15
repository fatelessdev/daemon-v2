--!strict
-- The run's page on the Dashboard (`automationVisualViewerV2`, Factory's
-- `Hii` over `n4d`, R:747401-747650): the automation's VISUAL.html in a web
-- view ("web"), as Factory draws it in an iframe. Its theme is set as
-- Factory sets it: `data-theme` on its `<html>` before it loads (`W_d`),
-- then `factory:set-theme` posted to the page as it loads and each time the
-- appearance changes (`X_d`), here through the view's `:run(js)`. With no
-- page yet, Factory's "No visual output available" and its hint; with a
-- blank one, "Unable to display visual content" and why.
--
--   V.load(id, session?, into)   asks for the page; `into` (a state) holds
--                                "loading", then the answer, or { error }
--   V.has(answer)                there's a page to show (Fullscreen's guard)
--   V.View { answer, h }         the page, or what stands in its place

local Text = require("@ds/text")
local status = require("@ds/status")

local SET_THEME = "factory:set-theme"

return function(zeron: any, droid: any, P: any)
	local V = {}
	local appearance = ui.shared("zeron.appearance", "dark")

	local function theme(): string
		local a = appearance:get()
		return if a == "light" then "light" else "dark"
	end

	-- `W_d`: the page's `<html>` told its theme, any it had dropped.
	function V.themed(html: string, t: string): string
		local out = string.gsub(html, "<[hH][tT][mM][lL]([^>]*)>", function(attrs: string): string
			local kept = string.gsub(attrs, '%s[dD][aA][tT][aA]%-[tT][hH][eE][mM][eE]%s*=%s*"[^"]*"', "")
			return `<html{kept} data-theme="{t}">`
		end, 1)
		return out
	end

	function V.post(t: string): string
		return `window.postMessage(\{ type: "{SET_THEME}", theme: "{t}" \}, "*");`
	end

	function V.load(id: string, session: string?, into: any)
		into:set("loading")
		droid.automation.visual(id, session):after(function(answer: any)
			into:set(answer or {})
		end, function(err: any)
			into:set({ error = P.reason(err) })
		end)
	end

	function V.has(answer: any): boolean
		return type(answer) == "table" and answer.exists == true and type(answer.content) == "string"
	end

	-- `INt`: a message and its details, centred.
	local function note(message: any, tone: string?, details: { any }): Node
		local lines: { Node } = { Text { message, style = "body", tone = (tone or "secondary") :: any, wrap = true } }
		for _, d in details do
			table.insert(lines, Text { d, style = "caption", tone = "secondary", wrap = true })
		end
		return ui.column {
			class = "droid-automation-visual-note",
			w_full = true,
			h_full = true,
			items = "center",
			justify = "center",
			p = "$space.6",
			gap = "$space.3",
			table.unpack(lines),
		}
	end

	local function page(html: string): Node
		local web = (ui :: any).web({})
		local shown = theme()
		ui.effect(function()
			local t = theme()
			if t ~= shown then
				shown = t
				web:run(V.post(t))
			end
		end)
		return (ui :: any).webview {
			class = "droid-automation-visual",
			web = web,
			html = V.themed(html, shown),
			w_full = true,
			h_full = true,
			rounded = "$radius.md",
			on_load = function()
				web:run(V.post(theme()))
			end,
		}
	end

	V.View = ui.component(function(props: { answer: any, h: any }): Node
		return ui.presence(function(): string
			local a = props.answer:get()
			if a == nil or a == "loading" then
				return "loading"
			elseif type(a) == "table" and a.error then
				return "error"
			elseif not V.has(a) then
				return "missing"
			elseif string.match(a.content, "^%s*$") then
				return "invalid"
			end
			-- (A new page, or the same one again after a run: drawn again.)
			return `page:{#a.content}:{string.sub(a.content, 1, 64)}:{string.sub(a.content, -64)}`
		end, function(key: string): Node
			local a = props.answer:peek()
			if key == "loading" then
				return ui.column {
					w_full = true,
					h = 200,
					items = "center",
					justify = "center",
					status.Spinner { size = 24 },
				}
			elseif key == "error" then
				return note(a.error, "danger", {})
			elseif key == "missing" then
				return note(zeron.t("automations.dashboard.missing"), nil, { zeron.t("automations.dashboard.generate") })
			elseif key == "invalid" then
				return note(zeron.t("automations.dashboard.unavailable"), "danger", {
					zeron.t("automations.dashboard.empty_invalid"),
					zeron.t("automations.dashboard.invalid"),
				})
			end
			return page(a.content)
		end, { w_full = true, h = props.h })
	end)

	return V
end
