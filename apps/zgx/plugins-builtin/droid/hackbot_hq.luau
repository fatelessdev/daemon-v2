--!strict
-- Daemon (Hackbot HQ, deviation 237): a Hackbot HQ team in Daemon's window.
-- Factory has no workstream profile; the user's brief decides each piece.
--
-- - Its lead's sidebar row: an "H" tile before its title (palette red.600,
--   the hue the user chose for Hackbot beside the projects' tiles).
-- - Its composer's foot, before the model: on its lead's chat "Hackbot HQ ·
--   bwrap", which opens the Hackbot HQ page; on an agent's chat (a split
--   pane beside the lead) "AskUser: disabled · bwrap".
-- - Its lead's chat panel: a Profile tab, offered on the panel's empty page
--   beside Agents (letter P), saying what the profile changes.
--
-- Which chats are a team's comes from the proxy (droid.luau `hackbot`,
-- droid.rs `hackbot_chats`).
--
--   local hq = require("./hackbot_hq")(zeron, droid)
--   hq.KIND, hq.View { chat }, hq.tab(panel)

local Text = require("@ds/text")
local Icon = require("@ds/icon")
local Badge = require("@ds/badge").Badge
local PanelHome = require("@ds/panel_home")

-- Where the composer's link goes: the Hackbot HQ plugin's page.
local HQ_PAGE = { plugin = "hackbot-hq", page = "hackbot-hq" }

return function(zeron: any, droid: any)
	local M = {}
	M.KIND = "droid-hackbot-profile"

	local function role(chat: string): string?
		local h = droid.hackbot(chat)
		return if type(h) == "table" and type(h.role) == "string" then h.role else nil
	end

	-- The lead's row: the tile before its title (`.session-title`, where
	-- the sidebar takes a plugin's badge).
	zeron.place {
		at = ".session-title",
		before = function(): Node
			local session = zeron.context("session")
			if not session or type(session.id) ~= "string" then
				return ui.div {}
			end
			local chat: string = session.id
			droid.workstreams()
			return ui.show(function(): boolean
				return role(chat) == "lead"
			end, ui.div {
				class = "droid-hackbot-tile",
				shrink = 0,
				w = 16,
				h = 16,
				mr = "$zeron.space.tight",
				rounded = "$radius.sm",
				bg = "$palette.red.600",
				color = "$palette.red.50",
				items = "center",
				justify = "center",
				aria_hidden = true,
				ui.text { "H", literal = true, text_size = "$font.size.xs", weight = "$font.weight.semibold" },
			})
		end,
	}

	local function dot(): Node
		return Text { "·", literal = true, style = "caption", tone = "tertiary" }
	end

	-- The composer's foot, before the model.
	zeron.place {
		at = "hook:chat.composer.toolbar.end",
		before = function(): Node
			local session = zeron.context("session")
			if not session or type(session.id) ~= "string" then
				return ui.div {}
			end
			local chat: string = session.id
			droid.workstreams()
			return ui.switch(function(): string
				return role(chat) or "none"
			end, {
				none = ui.div {},
				lead = ui.button {
					id = "droid-hackbot-status",
					label = zeron.t("hackbot.open_hq"),
					tooltip = zeron.s("hackbot.open_hq"),
					h = 24,
					px = "$space.1",
					mr = "$space.1",
					gap = "$space.1",
					items = "center",
					shrink = 0,
					rounded = "$radius.sm",
					cursor = "pointer",
					color = "$text.secondary",
					hover = { bg = "$zeron.secondary.hover" },
					on_click = function()
						zeron.open(HQ_PAGE)
					end,
					Icon { name = "shield-check", size = 13 },
					Text { zeron.t("hackbot.status"), style = "caption", tone = "secondary" },
					dot(),
					Text { zeron.t("hackbot.sandbox"), style = "caption", tone = "tertiary" },
				},
				agent = ui.row {
					id = "droid-hackbot-agent-status",
					px = "$space.1",
					mr = "$space.1",
					gap = "$space.1",
					items = "center",
					shrink = 0,
					Text { zeron.t("hackbot.agent_ask_user"), style = "caption", tone = "tertiary" },
					dot(),
					Text { zeron.t("hackbot.sandbox"), style = "caption", tone = "tertiary" },
				},
			})
		end,
	}

	-- The tab opened in `panel` (a lead's), or brought forward.
	function M.tab(panel: any)
		local chat = panel.session
		panel.open_tab {
			kind = M.KIND,
			title = zeron.s("hackbot.profile.tab"),
			icon = "shield-check",
			data = { chat = chat, key = `{M.KIND}:{chat}` },
		}
	end

	local function section(title: string?, rows: { Node }): Node
		local out: { Node } = {}
		if title then
			table.insert(out, Text { zeron.t(title), style = "label", tone = "secondary" })
		end
		for _, r in rows do
			table.insert(out, r)
		end
		return ui.column { w_full = true, gap = "$space.2", table.unpack(out) }
	end
	-- A row: its name, and its value (a locale key, or a function giving
	-- data, `mono` for code).
	local function row(name: string, value: string | () -> string, mono: boolean?, quiet: boolean?): Node
		return ui.row {
			class = "droid-hackbot-row",
			w_full = true,
			gap = "$space.3",
			items = "start",
			Text { zeron.t(name), style = "caption", tone = "tertiary", w = 120, shrink = 0 },
			if type(value) == "function"
				then Text { value, literal = true, style = if mono then "mono" else "caption", wrap = true, grow = 1, min_w = 0 }
				else Text {
					if mono then value else zeron.t(value),
					literal = mono == true,
					style = if mono then "mono" else "caption",
					tone = if quiet then "tertiary" else "primary",
					wrap = true,
					grow = 1,
					min_w = 0,
				},
		}
	end

	-- The tab's body: what the profile changes, as the brief lists it.
	M.View = ui.component(function(props: { chat: string? }): Node
		local chat = props.chat
		droid.workstreams()
		local function info(): any
			return if chat then droid.hackbot(chat) or {} else {}
		end
		-- Whether Hackbot's gateway socket is bound on the daemon's host
		-- (`ws_host`, DroidDefaults' `hackbotGateway`): nil while asked.
		local gateway = ui.use_state(nil :: boolean?)
		ui.effect(function()
			droid.new_workstream.host():after(function(h: any)
				gateway:set(type(h) == "table" and h.gateway == true)
			end, function()
				gateway:set(false)
			end)
		end)
		return ui.scroll {
			id = "droid-hackbot-profile",
			w_full = true,
			h_full = true,
			ui.column {
				w_full = true,
				p = "$space.4",
				gap = "$space.5",
				section(nil, {
					ui.row {
						gap = "$space.2",
						items = "center",
						Text { 'workstreamProfile: "hackbot-hq"', literal = true, style = "mono" },
						Badge { zeron.s("hackbot.profile.active"), tone = "accent" },
					},
					row("hackbot.profile.directory", function(): string
						return info().cwd or "—"
					end, true),
					row("hackbot.profile.branch", function(): string
						return info().branch or "—"
					end, true),
				}),
				section("hackbot.profile.prompt", {
					row("hackbot.profile.software_engineer", "hackbot.profile.stripped", false, true),
					row("hackbot.profile.shared_folder", "hackbot.profile.stripped", false, true),
					row("hackbot.profile.listener", "hackbot.profile.stripped", false, true),
					row("hackbot.profile.ledger", "hackbot.profile.stripped", false, true),
				}),
				section("hackbot.profile.skills", {
					ui.row {
						gap = "$space.1",
						items = "center",
						Badge { "bb-*", icon = "lock-keyhole-unlocked", mono = true },
						Text { zeron.t("hackbot.profile.locked"), style = "caption", tone = "tertiary" },
					},
					row("hackbot.profile.builtin_skills", "disableBuiltinSkills: true", true),
				}),
				section("hackbot.profile.sandbox", {
					row("hackbot.profile.execute", "bwrap --unshare-all --die-with-parent --clearenv", true),
					row("hackbot.profile.gateway", function(): string
						local g = gateway:get()
						if g == nil then
							return zeron.s("hackbot.profile.checking")
						end
						return zeron.s(if g then "hackbot.profile.bound" else "hackbot.profile.unbound")
					end),
					row("hackbot.profile.web", "hackbot.profile.web_value"),
					row("hackbot.profile.raw_network", "hackbot.profile.none"),
				}),
				section("hackbot.profile.agents", {
					row("hackbot.profile.autonomy", "hackbot.profile.high"),
					row("hackbot.profile.child_ask_user", "hackbot.profile.disabled"),
					row("hackbot.profile.steering", "hackbot.profile.optional"),
				}),
			},
		}
	end)

	zeron.tab(M.KIND, function(tab: any): Node
		return M.View { chat = if type(tab.data) == "table" then tab.data.chat else nil }
	end)

	-- The panel's empty page: Profile on a Hackbot HQ lead's chat, its
	-- letter P (as init.luau's rows take theirs).
	zeron.place {
		at = "hook:panel.empty",
		after = function(): Node
			local session = zeron.context("session")
			local panel = zeron.context("panel")
			if not session or not panel or type(session.id) ~= "string" then
				return ui.div {}
			end
			local chat: string = session.id
			droid.workstreams()
			local function lead(): boolean
				return role(chat) == "lead"
			end
			local key = zeron.live("panel_key")
			local now = key()
			local seen = if type(now) == "table" then now.n else nil
			ui.effect(function()
				local k = key()
				if type(k) ~= "table" or k.n == seen then
					return
				end
				seen = k.n
				if string.upper(tostring(k.key or "")) == "P" and lead() then
					ui.after(0, function()
						M.tab(panel)
					end)
				end
			end)
			return ui.show(lead, PanelHome.Choice {
				id = "droid-open-hackbot-profile",
				icon = "shield-check",
				label = zeron.t("hackbot.profile.tab") :: any,
				key = "P",
				on_click = function()
					M.tab(panel)
				end,
			})
		end,
	}

	return M
end
