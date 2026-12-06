-- How full a model's context is, as the composer's ring shows it and its
-- card says it (Zeron's crates/ui/src/context_usage.rs): what the agent
-- reports (tokens in it, the window's size, either missing), how full that
-- is, the ink it reads in (the text's own, amber from three quarters, red
-- from nine tenths), and the card itself.
--
--   context_usage.fraction(u)  0 to 1, or nil while it can't be said
--   context_usage.lines(u)     the card's two lines, as Zeron writes them
--   context_usage.ink(f)       the ring's and the bar's ink at `f`
--   Card { usage = fn }        the card (ds/hover_card's), "Context window"
--                              and how full at its head, a slim bar, the
--                              lines (followed as the usage changes)
--
-- Daemon (hook K1, findings 5.29 section 7, the user's Q9; deviation row
-- 203): a usage may carry `cache`, how well the provider's prompt cache held
-- (apps/zgx/src/cache_row.rs: Droid's split), and the card then ends with
-- GPUI's session card row, "Cache hits 91%" and, muted, "last call 12%",
-- its tooltip's breakdown below it (zgx shows one tooltip at a time, and
-- the card is one).

local locale = require("@self/locale")
local HoverCard = require("@self/hover_card")
local progress = require("@self/progress")
local Icon = require("@self/icon")

-- (Daemon, K1: a cache's share served from it as a whole percent, nil
-- before anything was sent, and the counts it is made of.)
export type CacheFigures = { rate: number?, cached: number, uncached: number, written: number, output: number }
export type Usage = { tokens: number?, window: number?, cache: { session: CacheFigures, last: CacheFigures? }? }

local M = {}

-- A count of tokens, its thousands grouped ("408,389").
function M.grouped(n: number): string
	local digits = string.format("%d", math.max(0, math.floor(n + 0.5)))
	local out = string.reverse((string.gsub(string.reverse(digits), "(%d%d%d)", "%1,")))
	return (string.gsub(out, "^,", ""))
end

function M.fraction(u: Usage?): number?
	if u and u.tokens and u.window and u.window > 0 then
		return math.clamp(u.tokens / u.window, 0, 1)
	end
	return nil
end

-- Used of the window and what is left; or what is known of it (tokens
-- with no window, a window with nothing counted yet, nothing at all).
function M.lines(u: Usage?): (string, string?)
	local tokens = if u then u.tokens else nil
	local window = if u then u.window else nil
	if tokens and window and window > 0 then
		return locale.s("ds.composer.context.of", { used = M.grouped(tokens), window = M.grouped(window) }),
			locale.s("ds.composer.context.left", { n = M.grouped(math.max(window - tokens, 0)) })
	elseif tokens then
		return locale.s("ds.composer.context.used_only", { n = M.grouped(tokens) }), locale.s("ds.composer.context.no_limit")
	elseif window and window > 0 then
		return locale.s("ds.composer.context.capacity", { n = M.grouped(window) }), locale.s("ds.composer.context.waiting")
	end
	return locale.s("ds.composer.context.unreported"), nil
end

function M.ink(f: number): string
	return if f >= 0.9 then "$danger" elseif f >= 0.75 then "$warning" else "$text.secondary"
end

-- The ring itself: a faint track under an arc from twelve o'clock, in the
-- ink of how full it is, the chips' glyph size (12 across its ink, so it
-- reads as one of them rather than a size up).
function M.Ring(props: { fraction: () -> number, ink: ((f: number) -> string)? }): Node
	local ink = props.ink or M.ink
	return ui.canvas {
		w = 12,
		h = 12,
		shrink = 0,
		draw = function(c, w, h)
			local f = props.fraction()
			c:stroke(ui.path():arc(w / 2, h / 2, 5.25, 0, 360), "$border.strong", 1.5)
			if f > 0 then
				c:stroke(ui.path():arc(w / 2, h / 2, 5.25, -90, 360 * f), ink(f), 1.5, { cap = "round" })
			end
		end,
	}
end

-- A plan's usage, as Zeron's account ring reads it: the accent, so it reads
-- apart from the context ring; amber from four fifths, red from 95%.
function M.usage_ink(f: number): string
	return if f >= 0.95 then "$danger" elseif f >= 0.8 then "$warning" else "$accent"
end

-- Daemon (K1): the cache row's words, GPUI's (crates/ui/src/shell/
-- session_info.rs `cache_row`, `cache_tooltip`).
local function hits(f: CacheFigures): string
	return if f.rate then locale.s("ds.composer.context.percent", { n = f.rate }) else "—"
end
function M.cache_lines(u: Usage?): (string?, string?, string?)
	local cache = if u then u.cache else nil
	if not cache then
		return nil, nil, nil
	end
	local function block(title: string, f: CacheFigures): string
		local counts = locale.s("ds.composer.context.cache_counts", {
			cached = M.grouped(f.cached),
			uncached = M.grouped(f.uncached),
			written = M.grouped(f.written),
		})
		return locale.s(title) .. "\n" .. counts .. "\n" .. locale.s("ds.composer.context.cache_output", { n = M.grouped(f.output) })
	end
	local detail = block("ds.composer.context.cache_session", cache.session)
	if cache.last then
		detail ..= "\n\n" .. block("ds.composer.context.cache_last_call", cache.last)
	end
	return locale.s("ds.composer.context.cache", { rate = hits(cache.session) }),
		if cache.last then locale.s("ds.composer.context.cache_last", { rate = hits(cache.last) }) else nil,
		detail
end

local function tone(f: number): progress.Tone
	return if f >= 0.9 then "danger" elseif f >= 0.75 then "warning" else "neutral"
end

-- The card: a hover card (ds/hover_card: the menus' glass, framed once),
-- a group's inset (its heading's row, then the
-- body on the heading's text edge). The percentage sits at the heading's
-- end in the ring's ink; the figures are tabular, so they don't jitter as
-- they count.
function M.Card(props: { usage: () -> Usage? }): Node
	local usage = props.usage
	local function fraction(): number?
		return M.fraction(usage())
	end
	local function known(): boolean
		return fraction() ~= nil
	end
	return HoverCard.Card {
		id = "composer-context-card",
		w = 248,
		p = "$space.1",
		gap = 0,
		ui.row {
			h = "$zeron.menu.heading",
			px = "$space.2",
			gap = "$space.2",
			items = "center",
			ui.text {
				locale.t("ds.composer.context.heading"),
				grow = 1,
				text_size = "$font.size.xs",
				weight = "$font.weight.medium",
				color = "$text.tertiary",
			},
			ui.show(known, ui.text {
				function(): string
					return locale.s("ds.composer.context.percent", { n = math.floor((fraction() or 0) * 100 + 0.5) })
				end,
				tabular = true,
				text_size = "$font.size.xs",
				weight = "$font.weight.medium",
				color = function(): string
					return M.ink(fraction() or 0)
				end,
			}),
		},
		ui.column {
			px = "$space.2",
			pt = "$space.1",
			pb = "$space.2",
			gap = "$space.2",
			ui.show(known, progress.ProgressBar {
				value = fraction,
				size = "thin",
				w_full = true,
				label = locale.t("ds.composer.context.heading"),
				tone = function(): progress.Tone
					return tone(fraction() or 0)
				end,
			}),
			ui.column {
				gap = "$zeron.space.hair",
				ui.text {
					function(): string
						return (M.lines(usage()))
					end,
					id = "composer-context-used",
					tabular = true,
					text_size = "$font.size.sm",
					line_height = "$font.line.sm",
					weight = "$font.weight.medium",
					color = "$text.primary",
				},
				ui.show(function(): boolean
					local _, second = M.lines(usage())
					return second ~= nil
				end, ui.text {
					function(): string
						local _, second = M.lines(usage())
						return second or ""
					end,
					id = "composer-context-left",
					tabular = true,
					text_size = "$font.size.sm",
					line_height = "$font.line.sm",
					color = "$text.tertiary",
				}),
			},
			-- Daemon (K1): the cache row, once the agent reports the split.
			ui.show(function(): boolean
				return (M.cache_lines(usage())) ~= nil
			end, ui.column {
				id = "composer-context-cache",
				gap = "$space.1",
				ui.row {
					gap = "$space.2",
					items = "center",
					Icon { name = "fast-tier", size = 12 },
					ui.text {
						function(): string
							return (M.cache_lines(usage())) or ""
						end,
						id = "composer-context-cache-hits",
						grow = 1,
						tabular = true,
						text_size = "$font.size.sm",
						line_height = "$font.line.sm",
						color = "$text.primary",
					},
					ui.text {
						function(): string
							local _, last = M.cache_lines(usage())
							return last or ""
						end,
						id = "composer-context-cache-last",
						tabular = true,
						text_size = "$font.size.xs",
						color = "$text.tertiary",
					},
				},
				ui.text {
					function(): string
						local _, _, detail = M.cache_lines(usage())
						return detail or ""
					end,
					id = "composer-context-cache-detail",
					tabular = true,
					wrap = true,
					text_size = "$font.size.xs",
					line_height = "$font.line.xs",
					color = "$text.tertiary",
				},
			}),
		},
	}
end

return M
