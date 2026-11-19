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
-- - The line: "{count} agents working" and View agents (the Agents tab),
--   its tooltip "As of the last check of the agent list." unless one of
--   them is followed live (`VWd`).
--
-- Drawn in Zeron's notice (ds/banner) first in `#chat-composer`, after its
-- head hook (`chat.composer.head`), so it reads the chat the composer provides.
--
--   require("./lead_cards")(zeron, droid, Agents)   placed once, at load

local Banner = require("@ds/banner")

return function(zeron: any, droid: any, Agents: any)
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
				return Banner.Banner {
					tone = "neutral",
					icon = "bot",
					title = function(): string
						local l = line()
						return zeron.s("lead_cards.working", { count = if l then l.working or 0 else 0 })
					end,
					action = { label = zeron.s("lead_cards.view_agents"), on_click = agents_tab },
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
				pb = "$space.1",
				ui.show(function(): boolean
					return card() ~= nil
				end, ui.div {
						id = "droid-attention-card",
						w_full = true,
						Banner.Banner {
							tone = "warning",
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
								if (c.waiting or 0) > 1 then
									said ..= " · " .. zeron.s("lead_cards.waiting_count", { count = c.waiting })
								end
								return said
							end,
							action = {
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
					}),
				-- (Its tooltip only while none of them is followed live.)
				ui.show(function(): boolean
					local l = line()
					return l ~= nil and not l.live
				end, ui.div {
					id = "droid-activity-line",
					w_full = true,
					tooltip = zeron.s("lead_cards.as_of_last_check"),
					working_line(),
				}),
				ui.show(function(): boolean
					local l = line()
					return l ~= nil and l.live == true
				end, ui.div { id = "droid-activity-line-live", w_full = true, working_line() }),
			}
		end,
	}
end
