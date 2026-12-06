--!strict
-- Daemon: a Droid spec's or mission proposal's call in a reply, as the
-- Factory desktop app draws it (5.23 §4 C1). The row's `droid_review` (apps/zgx/
-- src/droid_spec.rs `row`) says how it stands; the chat page's handlers
-- (`On`, screens/chat/review_open) say whether its review waits now and
-- open it in the Plan tab.
--
-- - A spec: Factory's deliverable card (`Etl` and `HBt`, R:408085-408330):
--   an icon tile, the title ("Untitled specification" without one), the
--   type line ("Writing spec…" while it's written, else the state's word,
--   "Approved" as a badge) and, while it waits, "Awaiting review" at its
--   end. A click opens the review (`Review {title}`) when there's a plan to
--   show (`v`): zgx's doc keeps no tool input, so the waiting review's
--   (the question carries the plan), else, once the call is answered, what
--   it asked read back from its host's run journal (`On.input`, row 140);
--   pending while its review waits, else read-only (`handleOpenSpecReview`,
--   R:870767-870805). Its state is the row's, but a call whose part keeps
--   no result (`no_result`, a Droid chat's) reads the state its result in
--   the run journal gives (read with its input, row 140): a spec sent back
--   with Keep iterating is "Changes requested", not "Failed" (B18e). An
--   approved spec's saved file has
--   Download, Default App and File Explorer as small buttons of their own
--   (deviation 89; Factory's "Open in" menu, `Prt`).
-- - A mission proposal: Factory's ordinary row (`Ppl`, R:436073): "Propose
--   Mission", its title, "Open" when it can be opened, and "accepted",
--   "changes requested" or "awaiting approval".
--
-- `Card { tool = now, on = handlers }`, `now` the row's tool as it stands.

local Icon = require("@self/icon")
local IconButton = require("@self/icon_button").IconButton
local Badge = require("@self/badge").Badge
local status = require("@self/status")
local locale = require("@self/locale")

local M = {}

-- What the chat page lends a card: its `ask` (session.ask), whether it
-- runs, the review opened (`pending`: answerable, else read-only), and a
-- saved spec's file opened (`how`: "open", "reveal", "download"), and what
-- an answered call asked (`{ kind, plan, title?, state?, saved_file? }`, or
-- nil, `state` the one its result reads, `saved_file` an approved spec's),
-- told to `got`.
export type On = {
	ask: () -> any,
	running: () -> boolean,
	open: (review: { tool: string, kind: string, title: string?, pending: boolean }) -> (),
	file: (where: { path: string?, ref: string? }, how: string) -> (),
	input: ((tool: string, got: (any) -> ()) -> ())?,
}

export type Review = {
	kind: string,
	state: string,
	title: string?,
	plan: string?,
	saved_file: string?,
	output_ref: string?,
	waiting_state: string?,
	running_state: string?,
	no_result: boolean?,
}

-- How it stands now: a call not yet answered reads as its review waiting
-- (the chat's ask is this call's review: `isPendingReview`, the same tool
-- use, R:445088), else as its run going on (`PD`), else as it was built.
local function stands(id: string, r: Review, on: On): (string, any)
	if r.waiting_state then
		local a = on.ask()
		if type(a) == "table" and a.kind == "review" and a.tool == id then
			return r.waiting_state, a
		end
		if on.running() then
			return r.running_state or r.state, nil
		end
	end
	return r.state, nil
end

-- How it stands, with what was read back: an answered call whose part keeps
-- no result reads the state its result gives (`input.state`, row 140), once
-- read.
local function standing(id: string, r: Review, on: On, input: any): (string, any)
	local s, a = stands(id, r, on)
	if r.no_result and a == nil and type(input) == "table" and type(input.state) == "string" then
		return input.state, nil
	end
	return s, a
end

-- `chat.v3ExitSpecModeToolResult.*`: the type line for each state.
local SPEC_WORD: { [string]: string } = {
	loading = "ds.review_card.writing",
	["awaiting-review"] = "ds.review_card.specification",
	rejected = "ds.review_card.changes_requested",
	unreviewed = "ds.review_card.not_reviewed",
	interrupted = "ds.review_card.interrupted",
	failed = "ds.review_card.failed",
}

-- What an answered call asked (row 140): read once its call is answered
-- (`waiting_state` gone), nil until then or when its host doesn't keep it.
local function asked(id: string, review: () -> Review, on: On): () -> any
	local input = ui.use_state(nil :: any)
	local read = false
	ui.effect(function()
		if read or review().waiting_state ~= nil or not on.input then
			return
		end
		read = true
		ui.after(0, function()
			local ask_input = on.input :: any
			ask_input(id, function(found: any)
				input:set(found)
			end)
		end)
	end)
	return function(): any
		return input:get()
	end
end

-- The title the card shows: the row's, what the call asked, the waiting
-- review's.
local function title_of(r: Review, input: any, a: any): string?
	for _, t in { r.title, if input then input.title else nil, if a then a.title else nil } do
		if type(t) == "string" and t ~= "" then
			return t
		end
	end
	return nil
end

local function has_plan(input: any): boolean
	return type(input) == "table" and type(input.plan) == "string" and string.find(input.plan, "%S") ~= nil
end

local function reveal_word(): string
	local ok, name = pcall(function(): any
		return ui.shared("platform", ""):peek()
	end)
	return if ok and name == "macos" then locale.s("ds.review_card.finder") else locale.s("ds.review_card.file_explorer")
end

local function spec_card(now: () -> any, on: On): Node
	local id = now().id
	local function review(): Review
		return now().droid_review
	end
	local input = asked(id, review, on)
	local function state(): string
		return (standing(id, review(), on, input()))
	end
	local function title(): string
		local _, a = standing(id, review(), on, input())
		return title_of(review(), input(), a) or locale.s("ds.review_card.untitled")
	end
	-- Waiting on the person (`isPendingReview`).
	local function awaiting(): boolean
		return state() == "awaiting-review"
	end
	-- Openable with a plan to show (`v`): the waiting review's, else what
	-- the answered call asked; never while it's written.
	local function openable(): boolean
		local s, a = standing(id, review(), on, input())
		return s ~= "loading" and (a ~= nil or has_plan(input()))
	end
	-- An approved spec's saved file: the row's, else what its call gave
	-- (`input.saved_file`, `ktl`'s `filePath`, R:408483), as a Droid chat's
	-- part keeps no result (B20a).
	local function saved(): { path: string?, ref: string? }?
		local r = review()
		local got = input()
		local path = r.saved_file or (if type(got) == "table" and type(got.saved_file) == "string" then got.saved_file else nil)
		if state() ~= "accepted" or (path == nil and r.output_ref == nil) then
			return nil
		end
		return { path = path, ref = r.output_ref }
	end
	local function act(how: string): () -> ()
		return function()
			local where = saved()
			if where then
				on.file(where, how)
			end
		end
	end
	return ui.button {
		id = `review-card-{id}`,
		w_full = true,
		p = "$space.3",
		gap = "$space.3",
		items = "center",
		rounded = "$radius.md",
		border = 1,
		border_color = "$border.subtle",
		bg = "#00000000",
		hover = { bg = "$hover" },
		active = { bg = "$pressed" },
		selectable = false,
		cursor = function(): any
			return if openable() then "pointer" else "default"
		end,
		label = function(): string
			return locale.s("ds.review_card.review", { title = title() })
		end,
		on_click = function()
			if openable() then
				local _, a = standing(id, review(), on, input())
				on.open({ tool = id, kind = "spec", title = title(), pending = a ~= nil })
			end
		end,
		ui.div {
			w = 32,
			h = 32,
			shrink = 0,
			rounded = "$radius.sm",
			bg = "$surface.sunken",
			items = "center",
			justify = "center",
			color = "$text.secondary",
			Icon { name = "document", size = 16 },
		},
		ui.column {
			grow = 1,
			min_w = 0,
			gap = "$zeron.space.hair",
			ui.text { title, literal = true, truncate = true, text_size = "$font.size.md", line_height = "$font.line.md", weight = "$font.weight.medium", color = "$text.primary" },
			ui.presence(state, function(s: string): Node
				if s == "accepted" then
					return ui.row { Badge { locale.s("ds.review_card.approved"), tone = "success", size = "sm" } }
				end
				return ui.row {
					gap = "$space.1",
					items = "center",
					if s == "loading" then status.StatusIcon { kind = "working", size = 12 } else nil,
					ui.text { locale.s(SPEC_WORD[s] or "ds.review_card.specification"), text_size = "$font.size.sm", line_height = "$font.line.sm", color = "$text.tertiary" },
				}
			end),
		},
		-- While it waits: Factory's shimmering "Awaiting review".
		ui.show(awaiting, ui.row {
			shrink = 0,
			gap = "$space.1",
			items = "center",
			status.StatusIcon { kind = "working", size = 12 },
			ui.text { locale.t("ds.review_card.awaiting_review"), text_size = "$font.size.sm", color = "$text.secondary" },
		}),
		ui.show(function(): boolean
			return saved() ~= nil
		end, ui.row {
			shrink = 0,
			gap = "$space.1",
			items = "center",
			IconButton { icon = "download", size = "sm", tone = "quiet", label = locale.s("ds.review_card.download"), on_click = act("download") },
			IconButton { icon = "arrow-up-right", size = "sm", tone = "quiet", label = locale.s("ds.review_card.default_app"), on_click = act("open") },
			IconButton { icon = "folder", size = "sm", tone = "quiet", label = reveal_word(), on_click = act("reveal") },
		}),
	}
end

local function mission_row(now: () -> any, on: On): Node
	local id = now().id
	local function review(): Review
		return now().droid_review
	end
	local input = asked(id, review, on)
	local function state(): string
		return (standing(id, review(), on, input()))
	end
	local function title(): string?
		local _, a = standing(id, review(), on, input())
		return title_of(review(), input(), a)
	end
	-- `A`: a proposal to show (the waiting review's, else what the answered
	-- call asked), not loading, and somewhere to open it.
	local function openable(): boolean
		local s, a = standing(id, review(), on, input())
		return s ~= "loading" and (a ~= nil or has_plan(input()))
	end
	local function word(): string?
		local s = state()
		if s == "accepted" then
			return locale.s("ds.review_card.accepted")
		elseif s == "rejected" then
			return locale.s("ds.review_card.changes_requested_status")
		elseif s == "awaiting-review" then
			return locale.s("ds.review_card.awaiting_approval")
		end
		return nil
	end
	-- `Ppl`'s glyph for each state.
	local function glyph(): string
		local s = state()
		return if s == "loading" then "working" elseif s == "failed" or s == "interrupted" then "failed" elseif s == "awaiting-review" then "approval" else "done"
	end
	return ui.button {
		id = `review-row-{id}`,
		w_full = true,
		h = 28,
		p = 0,
		gap = "$space.1",
		items = "center",
		bg = "#00000000",
		hover = { bg = "#00000000" },
		active = { bg = "#00000000" },
		selectable = false,
		cursor = function(): any
			return if openable() then "pointer" else "default"
		end,
		label = locale.s("ds.review_card.propose_mission"),
		on_click = function()
			if openable() then
				-- (Pending while it awaits approval, R:436344-436352.)
				local s, a = standing(id, review(), on, input())
				on.open({ tool = id, kind = "mission", title = title(), pending = s == "awaiting-review" and a ~= nil })
			end
		end,
		status.StatusIcon { kind = glyph :: any, size = 14 },
		ui.text { locale.t("ds.review_card.propose_mission"), shrink = 0, text_size = "$font.size.sm", color = "$text.secondary" },
		ui.text {
			function(): string
				return title() or ""
			end,
			literal = true,
			shrink = 1,
			truncate = true,
			text_size = "$font.size.sm",
			color = "$text.primary",
		},
		ui.show(openable, ui.text { locale.t("ds.review_card.open"), shrink = 0, text_size = "$font.size.xs", color = "$text.tertiary" }),
		ui.text {
			function(): string
				return word() or ""
			end,
			shrink = 0,
			text_size = "$font.size.xs",
			color = "$text.tertiary",
		},
	}
end

-- (A component: it keeps what its answered call asked.)
M.Card = ui.component(function(props: { tool: () -> any, on: On }): Node
	if props.tool().droid_review.kind == "mission" then
		return mission_row(props.tool, props.on)
	end
	return spec_card(props.tool, props.on)
end)

return M
