--!strict
-- A listener's data flow (Factory's `Occ`, R:566129-566217, drawn by `wcc`
-- in its diagonal layout; GPUI crates/ui/src/automations/data_flow.rs): a
-- source slab, two towers and two cabinets on an isometric floor, laid out
-- by the proxy (droid/listener_flow.rs `shapes`, Factory's lengths at the
-- fixed fit of deviation 85: no pan or zoom) and painted here on a canvas,
-- as the GPUI app painted it.
--
-- Each stage says what it is on hover (its `detail`; Integrations adds
-- "Connected integrations:" and each source once, `Tcc` R:565745). Triage
-- opens the listener agent (`onOpenListener`); Agents and PRs filter tabs
-- zgx doesn't have yet, so they take no click, as Factory leaves a stage
-- whose handler isn't given (`selectableNodeIds`, R:566156-566163;
-- deviation 126). Labels: Triage and Agents are the pane's own words for
-- `intake` and `worker` (`nodeLabels`, R:566164-566179).
--
--   Flow.View(listener, session)  `listener` as droid.listeners() gives it,
--                                 `session` its session (Triage opens it)
--   Flow.glyph(name, size)        a source's mark: GitHub's, else the bell
--                                 (deviation 82), in the ink around it

local Icon = require("@ds/icon")
local Surface = require("@ds/surface")
local ink = require("@ds/visual_ink")

-- The faces' and lines' colours. Factory's (R:564942-564945): top
-- `surface-3`, left `surface-2`, right `surface-1`, all three steps above
-- the floor, and the outline `border-2`. Zeron's `surface.sunken` sits below
-- the pane (near black on a dark theme: the round's in-app check, 2026-11-16),
-- so the faces are the text's ink over the pane, three steps up, the way
-- Zeron's own raised surface is made (`ui/ds/palettes.luau`, text at 6%).
local TONES: { [string]: any } = {
	top = { token = "text", alpha = 0.16 },
	left = { token = "text", alpha = 0.11 },
	right = { token = "text", alpha = 0.07 },
	wall = { token = "text", alpha = 0.07 },
	outline = "$border.strong",
	slot = "$border",
}

return function(zeron: any, _droid: any, P: any)
	local Flow = {}

	-- The GitHub mark, Zeron's `ui/assets/icons/github-mark.svg` inline: a
	-- plugin's `src = "assets/…"` doesn't reach the app's assets (blank in
	-- the round's in-app check, 2026-11-16), and `code` needs no file.
	local GITHUB_MARK = [[<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="currentColor"><path d="M8 0c4.42 0 8 3.58 8 8a8.013 8.013 0 0 1-5.45 7.59c-.4.08-.55-.17-.55-.38 0-.27.01-1.13.01-2.2 0-.75-.25-1.23-.54-1.48 1.78-.2 3.65-.88 3.65-3.95 0-.88-.31-1.59-.82-2.15.08-.2.36-1.02-.08-2.12 0 0-.67-.22-2.2.82-.64-.18-1.32-.27-2-.27-.68 0-1.36.09-2 .27-1.53-1.03-2.2-.82-2.2-.82-.44 1.1-.16 1.92-.08 2.12-.51.56-.82 1.28-.82 2.15 0 3.06 1.86 3.75 3.64 3.95-.23.2-.44.55-.51 1.07-.46.21-1.61.55-2.33-.66-.15-.24-.6-.83-1.23-.82-.67.01-.27.38.01.53.34.19.73.9.82 1.13.16.45.68 1.31 2.69.94 0 .67.01 1.3.01 1.49 0 .21-.15.45-.55.38A7.995 7.995 0 0 1 0 8c0-4.42 3.58-8 8-8Z"/></svg>]]

	function Flow.glyph(name: string?, size: number): Node
		if name == "github" then
			return ui.svg { code = GITHUB_MARK, tint = "currentColor", w = size, h = size, shrink = 0, aria_hidden = true }
		end
		return Icon { name = "bell", size = size }
	end

	-- A list of `{ x, y }` as a path, closed for a face.
	local function path(points: { { number } }, closed: boolean): any
		local p = ui.path():move(points[1][1], points[1][2])
		for i = 2, #points do
			p = p:line(points[i][1], points[i][2])
		end
		return if closed then p:close() else p
	end

	-- What a stage says on hover.
	local function tip(flow: any, stage: string): string
		local detail = zeron.s(`listener.flow.stage.{stage}.detail`)
		local names = flow.integrations or {}
		if stage ~= "integrations" or #names == 0 then
			return detail
		end
		local lines = { detail, "", zeron.s("listener.flow.connected") }
		for _, name in names do
			table.insert(lines, `• {name}`)
		end
		return table.concat(lines, "\n")
	end

	function Flow.View(listener: any, session: string): Node
		local flow = listener.flow or {}
		local width, height = flow.width or 0, flow.height or 320
		local function open()
			P.go_to_session(session, listener.title or listener.name)
		end

		local function draw(c: any, w: number, h: number)
			c:clip(ui.path():rect(0, 0, w, h))
			-- The floor, then the dashed lines between stages, then each stage
			-- in Factory's order, its faces and edges as listed.
			local grid = ink.hex({ token = "border", alpha = 0.14 })
			for _, line in flow.grid or {} do
				c:line(line[1][1], line[1][2], line[2][1], line[2][2], grid, 0.75)
			end
			local link = ink.hex({ token = "muted", alpha = 0.72 })
			for _, line in flow.connectors or {} do
				c:line(line[1][1], line[1][2], line[2][1], line[2][2], link, 1.5, { dash = { 9, 6 } })
			end
			for _, node in flow.nodes or {} do
				for _, d in node.draw or {} do
					local tone = TONES[d.tone] or "$border"
					if type(tone) == "table" then
						tone = ink.hex(tone)
					end
					if d.op == "fill" then
						c:fill(path(d.points, true), tone)
					else
						c:stroke(path(d.points, false), tone, 1)
					end
				end
			end
			c:restore()
		end

		local layers: { Node } = {
			ui.canvas {
				absolute = true,
				left = 0,
				top = 0,
				w = width,
				h = height,
				label = zeron.s("listener.flow.label", { name = listener.name or "" }),
				draw = draw,
			},
		}
		-- The marks on the slab (`data-source-mark`).
		for _, m in flow.marks or {} do
			table.insert(layers, ui.div {
				absolute = true,
				left = m.x,
				top = m.y,
				w = m.size,
				h = m.size,
				pointer_events = "none",
				color = "$text.secondary",
				Flow.glyph(m.glyph, m.size),
			})
		end
		-- Each stage's footprint (its hover and click), then its label box.
		for _, node in flow.nodes or {} do
			local says = tip(flow, node.stage)
			local hit = node.hit or {}
			local word = zeron.s(`listener.flow.stage.{node.stage}.label`)
			table.insert(layers, ui.div {
				class = `droid-flow-stage droid-flow-{node.stage}`,
				absolute = true,
				left = hit.x,
				top = hit.y,
				w = hit.w,
				h = hit.h,
				tooltip = says,
				role = if node.opens then "button" else nil,
				label = if node.opens then word else nil,
				focusable = node.opens == true,
				cursor = if node.opens then "pointer" else nil,
				on_click = if node.opens then open else nil,
			})
			local box = node.label
			if box then
				table.insert(layers, ui.row {
					absolute = true,
					left = box.x,
					top = box.y,
					w = box.w,
					h = box.h,
					items = "center",
					justify = "center",
					rounded = "$radius.sm",
					border = 1,
					border_color = "$border",
					bg = "$surface.raised",
					tooltip = says,
					cursor = if node.opens then "pointer" else nil,
					hover = if node.opens then { bg = "$hover" } else nil,
					on_click = if node.opens then open else nil,
					ui.text {
						string.upper(word),
						text_size = "$font.size.xs",
						line_height = "$font.line.xs",
						weight = "$font.weight.medium",
						color = if node.opens then "$text.primary" else "$text.secondary",
					},
				})
			end
		end

		return Surface {
			id = "droid-pane-flow",
			kind = "raised",
			w_full = true,
			rounded = "$radius.md",
			ui.scroll_x {
				w_full = true,
				fade_x = { 16, 16 },
				fade_overflow = true,
				ui.row {
					min_w = "100%",
					justify = "center",
					ui.div {
						relative = true,
						w = width,
						h = height,
						shrink = 0,
						overflow = "hidden",
						table.unpack(layers),
					},
				},
			},
		}
	end

	return Flow
end
