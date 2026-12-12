-- Daemon: a workstream lead's attention card and activity line, above its
-- message box (findings 5.11), as the Factory desktop app draws them over
-- the lead's composer (`Xjl`, `OFl`: R:876477, R:878280-878310,
-- R:880100-880125). What each says is decided in Rust and published with the
-- roster (src/plugins/droid/lead_cards.rs: `card`, `line`):
--
-- - The card: the agent that has waited on you longest, its line (else
--   "Needs your attention"), "{count} waiting" when more than one, and View
--   Agent (its chat opened beside the lead, its unread mark cleared, and the
--   Agents tab opened: R:904668).
-- - When what it waits on is a doc it asked you to look at (1.28.0's `GVd`
--   R28:236829, `Gwh`): a file mark, "{line} · {path} › {heading}", and
--   Open file and Dismiss in place of View Agent. Open file (`Fas`,
--   R28:409023): the agent's chat opened beside the lead (not the Agents
--   tab), the Shared files tab at the file (at its top: Daemon's viewer has
--   no jump to a heading, deviation 253), then every pending request for
--   that file cleared, the lead's and each agent's; Dismiss clears that one.
--   A failed clear is logged, not shown (`Fas`).
-- - The line: "{count} agents working" and View agents (the Agents tab),
--   its tooltip "As of the last check of the agent list." unless one of
--   them is followed live (`VWd`).
--
-- Drawn at the composer's head hook (`chat.composer.head`, its top over the
-- frame, so the floating pills stand over it and the transcript makes room),
-- so it reads the chat the composer provides. The card is Zeron's notice
-- (ds/banner), as Factory's is a card (`Xjl`). The line is a pill in the
-- look of the composer's own floating pills (the trays', "Jump to latest":
-- ds/composer_dock's capsule, menu glass): Factory's is a bare row of 12 pt
-- text, its indicator and a text button (`OFl` R:508824), no card; a
-- full-width notice was heavier than either.
--
--   require("./lead_cards")(zeron, droid, Agents)   placed once, at load

local Banner = require("@ds/banner")
local AgentLoader = require("@ds/agent_loader")
local Icon = require("@ds/icon")
local control = require("@ds/control")
local glass = require("@ds/glass")

-- ds/composer_dock's floating pill: its height and its capsules' inset.
local PILL_H, PILL_PAD = 30, 3
local INNER = PILL_H - PILL_PAD * 2

-- The activity line as a pill: the indicator (Factory's working ring while
-- one is followed live, else its still mark), "{count} agents working"
-- (its tooltip while none is), and View agents, a capsule in it.
local function ActivityPill(props: { count: () -> number, live: () -> boolean, view: () -> (), view_label: string, working: (n: number) -> string, stale: string }): Node
	local p = glass.style({
		id = "droid-activity-pill",
		h = PILL_H,
		p = ui.raw(PILL_PAD - 1, "the capsules' inset in the pill, less its border"),
		gap = "$zeron.space.hair",
		items = "center",
		shrink = 0,
		rounded = ui.raw(PILL_H / 2, "a capsule, as the composer's floating pills"),
		-- (Its tooltip only while none of them is followed live: the
		-- status drawn again as that changes.)
		ui.presence(function(): string
			return if props.live() then "live" else "still"
		end, function(key: string): Node
			return ui.row {
				pl = "$space.2",
				pr = "$space.1",
				gap = "$zeron.space.tight",
				items = "center",
				shrink = 0,
				role = "status",
				tooltip = if key == "live" then nil else props.stale,
				ui.div {
					w = 16,
					h = 16,
					shrink = 0,
					items = "center",
					justify = "center",
					if key == "live" then AgentLoader { glyph = "subagent", size = 14 } else Icon { name = "bot", size = 14, color = "$text.tertiary" },
				},
				ui.text {
					function(): string
						return props.working(props.count())
					end,
					shrink = 0,
					text_size = "$font.size.sm",
					weight = "$font.weight.medium",
					color = "$text.primary",
				},
			}
		end),
		ui.button {
			id = "droid-view-agents",
			h = INNER,
			px = "$space.2",
			items = "center",
			shrink = 0,
			rounded = ui.raw(INNER / 2, "concentric with the pill: its corner less the inset"),
			bg = "#00000000",
			color = "$text.secondary",
			cursor = "pointer",
			hover = { bg = "$hover", color = "$text.primary" },
			active = { bg = "$pressed", color = "$text.primary" },
			focus = control.ring,
			label = props.view_label,
			on_click = props.view,
			ui.text { props.view_label, literal = true, text_size = "$font.size.sm", weight = "$font.weight.medium" },
		},
	}, "menu")
	p.shadow = "$shadow.md"
	return ui.row(p)
end

return function(zeron: any, droid: any, Agents: any)
	local Link = require("./files_link")(zeron, droid)
	-- Each lead's activations as last counted (Q6's auto-open), kept while
	-- the plugin runs, as Factory keeps them per lead page.
	local activations: { [string]: any } = {}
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
			local lead: string = chat
			local teams = droid.workstreams()
			local workstream = Agents.workstream_of(teams, function(): string?
				return lead
			end)
			local roster = droid.roster(workstream)
			local function card(): any
				local r = roster()
				return if r and r.state == "ready" then r.card else nil
			end
			-- (Hidden while the Agents tab is the panel's tab on show: `IYd`'s
			-- `agentsViewFocused`, R:908104; H3.)
			local function line(): any
				local r = roster()
				local p = zeron.panel_shown()
				if p and p.open and p.key == `chat:{lead}` and p.tab and p.tab.plugin_kind == Agents.KIND then
					return nil
				end
				return if r and r.state == "ready" then r.line else nil
			end
			-- (Read as it's built: a context isn't there later, in a click.)
			local panel = zeron.context("panel")
			local function agents_tab()
				if panel then
					Agents.tab(panel)
				end
			end
			local function working_line(): Node
				return ActivityPill {
					count = function(): number
						local l = line()
						return if l then l.working or 0 else 0
					end,
					live = function(): boolean
						local l = line()
						return l ~= nil and l.live == true
					end,
					view = agents_tab,
					view_label = zeron.s("lead_cards.view_agents"),
					working = function(n: number): string
						return zeron.s("lead_cards.working", { count = n })
					end,
					stale = zeron.s("lead_cards.as_of_last_check"),
				}
			end
			-- Q6's auto-open (R:904112-904145, R:907478-907500): each new
			-- activation, an agent newly waiting on you or working (`bYd`,
			-- `sLo`) once the listing gave the baseline, or a new spawn
			-- (`Qri`), opens the panel on the Agents tab (`tb`, R:905334),
			-- unless a file tab has shown in the panel since this lead's chat
			-- came up (`Mr`'s suppression: row 176). The panel's tab only,
			-- never the centre (the user's Q6).
			local seen = activations[lead] or { active = {}, spawned = {}, baseline = false, suppressed = false }
			activations[lead] = seen
			ui.effect(function()
				local p = zeron.panel_shown()
				if p and p.key == `chat:{lead}` and p.open and p.tab and p.tab.kind == "files" then
					seen.suppressed = true
				end
				local r = roster()
				if not r or r.state ~= "ready" then
					return
				end
				local active, spawned, fresh = {}, {}, false
				for _, row in r.rows or {} do
					if row.pending == true then
						spawned[row.session] = true
						fresh = fresh or not seen.spawned[row.session]
					elseif row.status == "waiting_on_you" or row.status == "working" then
						active[row.session] = true
						fresh = fresh or (seen.baseline and not seen.active[row.session])
					end
				end
				-- (The first look only takes the baseline, spawns too.)
				local first = not seen.baseline
				seen.active, seen.spawned, seen.baseline = active, spawned, true
				if fresh and not first then
					seen.pending = true
				end
				-- (A suppressed activation is dropped, as before: it doesn't
				-- open the tab later, once the suppression lifts.)
				if seen.suppressed then
					seen.pending = false
				end
				-- (Opened once the frame is done, and marked then: a timer
				-- made here goes with this effect's next run, which no
				-- longer sees the activation as fresh, so it stays pending
				-- until one opens it; R40 C, 2e454282.)
				if seen.pending and not seen.suppressed then
					ui.after(0, function()
						if not seen.pending or seen.suppressed then
							return
						end
						seen.pending = false
						agents_tab()
					end)
				end
			end)
			return ui.column {
				id = "droid-lead-cards",
				w_full = true,
				gap = "$space.1",
				-- (Its step under it only while it shows something: it is
				-- the composer's head, and an empty one takes no room.)
				pb = function(): any
					return if card() ~= nil or line() ~= nil then "$space.2" else 0
				end,
				-- (Drawn again when what it offers changes: View Agent, or a
				-- doc's Open file and Dismiss.)
				ui.presence(function(): string
					local c = card()
					if not c then
						return ""
					end
					return if type(c.request) == "table" then `doc:{c.session}:{c.request.requestId}` else "agent"
				end, function(key: string): Node
					if key == "" then
						return ui.div {}
					end
					local doc = string.sub(key, 1, 4) == "doc:"
					local function clear(asked: { [string]: any })
						local ws = workstream()
						if ws then
							asked.workstream = ws
							droid.attention_clear(asked):after(function() end, function() end)
						end
					end
					return ui.div {
						id = "droid-attention-card",
						w_full = true,
						Banner.Banner {
							tone = if doc then "neutral" else "warning",
							icon = if doc then "document" else nil,
							title = function(): string
								local c = card()
								return if c then tostring(c.name or "") else ""
							end,
							body = function(): string
								local c = card()
								if not c then
									return ""
								end
								local said = if type(c.summary) == "string" and c.summary ~= "" then c.summary else zeron.s("lead_cards.needs_attention")
								local r = c.request
								if type(r) == "table" then
									said ..= " · " .. (if type(r.heading) == "string" and r.heading ~= "" then `{r.path} › {r.heading}` else tostring(r.path))
								end
								if (c.waiting or 0) > 1 then
									said ..= " · " .. zeron.s("lead_cards.waiting_count", { count = c.waiting })
								end
								return said
							end,
							actions = if doc
								then {
									{
										label = zeron.s("lead_cards.open_file"),
										primary = true,
										on_click = function()
											local c, ws = card(), workstream()
											if not (c and ws and type(c.request) == "table") then
												return
											end
											Agents.open_agent(ws, c.session, lead, false)
											Link.opener(panel).path(ws, c.request.path)
											clear({ path = c.request.path })
										end,
									},
									{
										label = zeron.s("lead_cards.dismiss"),
										on_click = function()
											local c = card()
											if c and type(c.request) == "table" then
												clear({ session = c.session, request = c.request.requestId })
											end
										end,
									},
								}
								else {
									{
										label = zeron.s("lead_cards.view_agent"),
										on_click = function()
											local c, ws = card(), workstream()
											if c and ws then
												Agents.open_agent(ws, c.session, lead, false)
												agents_tab()
											end
										end,
									},
								},
						},
					}
				end, { w_full = true }),
				-- (Its tooltip, in the pill, only while none of them is
				-- followed live.)
				ui.presence(function(): string?
					return if line() ~= nil then "line" else nil
				end, function(): Node
					return ui.row { id = "droid-activity-line", w_full = true, justify = "center", working_line() }
				end, {
					w_full = true,
					enter = { opacity = { 0, 1 }, y = { 8, 0 }, duration = 180, ease = "outQuad" },
					exit = { opacity = 0, y = 8, duration = 120 },
				}),
			}
		end,
	}
end
