--!strict
-- The Automations screens' small shared pieces, each from the design system
-- (`@ds`, as lent to plugins): a row's status dot (or its spinner) with its
-- tooltip, the detail page's chip, a card of labelled values (the Overview's
-- Triggers and Configuration), the breadcrumb, the row menu (`···`) and
-- what an action does with its answer (a chat opened, an error said).
-- The words and the rules come from the proxy (droid.luau); nothing here
-- decides what a row is.

local Badge = require("@ds/badge")
local status = require("@ds/status")
local Text = require("@ds/text")
local Icon = require("@ds/icon")
local IconButton = require("@ds/icon_button").IconButton
local Menu = require("@ds/menu")
local settings = require("@ds/settings")

-- The proxy's tones (model.rs `Tone`) as the design system names them.
local TONE: { [string]: string } = {
	info = "info",
	neutral = "neutral",
	warning = "warning",
	error = "danger",
	success = "success",
}

-- The chip's tone (`C_d`): Active green, Paused neutral, Active · Degraded
-- the warning's, Creating the info's (GPUI detail.rs `chip_color`).
local CHIP_TONE: { [string]: string } = {
	active = "success",
	paused = "neutral",
	active_degraded = "warning",
	creating = "info",
}

return function(zeron: any, droid: any)
	local P = {}
	P.TONE = TONE

	function P.tone(word: string?): string
		return TONE[word or "neutral"] or "neutral"
	end

	-- What a failed ask says (a promise's error, or the proxy's words).
	function P.reason(err: any): string
		if type(err) == "table" and err.message then
			return tostring(err.message)
		end
		return tostring(err)
	end

	function P.fail(err: any)
		zeron.toast(P.reason(err), { tone = "danger" })
	end

	-- A chat an action answered with (`{ chat }`), opened.
	function P.open_chat(answer: any)
		if type(answer) == "table" and type(answer.chat) == "string" then
			zeron.open({ session = answer.chat })
		end
	end

	-- A run's (or a setup's) session opened in its chat, as the GPUI page's
	-- Go to Session does (`OpenSession`).
	function P.go_to_session(session: string?, title: string?)
		if type(session) ~= "string" or session == "" then
			return
		end
		droid.automation.open_session(session, title):after(P.open_chat, P.fail)
	end

	-- A row's status (`Xbr`): its dot in its tone, or the working ring while
	-- a pause or resume is on its way, a run runs or a setup sets up; its
	-- tooltip the status, or "Pausing…" / "Resuming…" (list.rs).
	function P.dot(row: any, size: number?): Node
		local s = size or 8
		local tone = P.tone(row.tone)
		return ui.row {
			class = "droid-automation-status",
			w = 12,
			h = 12,
			shrink = 0,
			items = "center",
			justify = "center",
			tooltip = row.tooltip,
			label = row.tooltip,
			if row.spinner
				then status.Spinner { size = 10, ink = `$zeron.tone.{tone}.ink` }
				else Badge.Dot { tone = tone :: any, size = s },
		}
	end

	-- The detail page's chip (`C_d`), its tooltip Factory's where it has one.
	function P.chip(row: any): Node
		return Badge.Badge {
			row.chip_label,
			tone = (CHIP_TONE[row.chip] or "neutral") :: any,
			dot = true,
			tooltip = row.chip_tooltip,
		}
	end

	-- A labelled value (`kv`): the label small in the quiet ink over the
	-- value; `mono` for a value read as code (a raw cron).
	function P.cell(label: string, value: string, mono: boolean?): Node
		return ui.column {
			grow = 1,
			basis = 0,
			min_w = 0,
			px = "$space.4",
			py = "$space.3",
			gap = "$space.1",
			Text { label, style = "label", tone = "tertiary", truncate = true, min_w = 0 },
			Text { value, style = if mono then "mono" else "body", truncate = true, min_w = 0 },
		}
	end

	-- A card of cells side by side (the Overview's Triggers, Configuration):
	-- the settings' card (ds/settings `Group`), one row.
	function P.cells(cells: { Node }): Node
		return settings.Group {
			ui.row { w_full = true, items = "stretch", table.unpack(cells) },
		}
	end

	-- A card holding one block (the Prompt).
	function P.block(label: string, body: Node): Node
		return settings.Group {
			ui.column {
				w_full = true,
				px = "$space.4",
				py = "$space.3",
				gap = "$space.1",
				Text { label, style = "label", tone = "tertiary" },
				body,
			},
		}
	end

	-- A section's heading on the page (Triggers, Events, Recent runs).
	function P.heading(text: any, trail: Node?): Node
		return ui.row {
			w_full = true,
			items = "center",
			gap = "$space.2",
			Text { text, style = "heading", heading = 2, grow = 1, min_w = 0 },
			trail,
		}
	end

	-- "Automations › …" (`automationBreadcrumbV2`): a linked crumb goes there.
	function P.crumbs(items: { { label: any, on_click: (() -> ())? } }, trail: Node?): Node
		local out: { Node } = {}
		for i, item in items do
			if i > 1 then
				table.insert(out, ui.div { color = "$text.tertiary", shrink = 0, Icon { name = "alt-arrow-right", size = 12 } })
			end
			local last = i == #items
			if item.on_click then
				table.insert(out, ui.text {
					item.label,
					literal = true,
					class = "droid-automation-crumb",
					role = "link",
					focusable = true,
					cursor = "pointer",
					text_size = "$font.size.sm",
					color = "$text.tertiary",
					hover = { color = "$text.primary" },
					on_click = item.on_click,
					shrink = 0,
				})
			else
				table.insert(out, Text { item.label, style = "caption", tone = if last then "secondary" else "tertiary", truncate = true, min_w = 0 })
			end
		end
		return ui.row {
			class = "droid-automation-crumbs",
			w_full = true,
			min_h = 28,
			items = "center",
			gap = "$space.2",
			ui.row { grow = 1, min_w = 0, items = "center", gap = "$space.2", table.unpack(out) },
			trail,
		}
	end

	-- The row menu (`Z1e`, list.rs `render_row_menu`): Run now, Edit with
	-- session, Pause / Resume, then Delete. While its setup runs, all but
	-- Delete wait, saying why ("Automation setup is still in progress.").
	-- `act` = { run_now, edit_session, pause_or_resume, delete }, each given
	-- the row. A `···` (ds/icon_button) opening the menus' panel (ds/menu),
	-- as zgx's own rows' `···` open theirs (settings/devices.luau).
	function P.row_menu(row: any, act: any, size: string?): Node
		local open = ui.use_state(false)
		local why = row.actions_unavailable
		local paused = row.paused == true
		local function pick(run: () -> ()): () -> ()
			return function()
				open:set(false)
				run()
			end
		end
		local function item(icon: string, label: string, run: () -> (), held: boolean, danger: boolean?): Node
			return Menu.Row {
				icon = icon :: any,
				label = label,
				danger = danger,
				disabled = held,
				tooltip = if held then why else nil,
				role = "menuitem",
				on_click = if held then nil else pick(run),
			}
		end
		local more = IconButton {
			icon = "more-horizontal",
			label = zeron.s("automations.menu.label"),
			size = (size or "md") :: any,
			tone = "quiet",
			lit = open,
			on_click = function()
				open:set(not open:peek())
			end,
		}
		local held = why ~= nil
		return ui.div {
			class = "droid-automation-menu",
			shrink = 0,
			ui.menu(Menu.panel {
				open = open,
				anchor = more,
				placement = { side = "bottom", align = "end", offset = 4 },
				w = 232,
				Menu.Group {
					item("action-play", zeron.s("automations.menu.run_now"), function()
						act.run_now(row)
					end, held),
					item("pen", zeron.s("automations.menu.edit_session"), function()
						act.edit_session(row)
					end, held),
					item(if paused then "sun" else "moon", zeron.s(if paused then "automations.menu.resume" else "automations.menu.pause"), function()
						act.pause_or_resume(row)
					end, held),
				},
				Menu.Rule {},
				Menu.Group {
					item("trash-bin-minimalistic", zeron.s("automations.menu.delete"), function()
						act.delete(row)
					end, false, true),
				},
			}),
		}
	end

	-- Droid's models (`zeron.models`, "models.read"), read once for every
	-- screen: nil until they come, then { { id, label, efforts } } ({} if
	-- they couldn't be read). The Overview's Model names one; the edit
	-- form and the wizard pick from them (GPUI parts.rs `model_choices`).
	P.HARNESS = "acp.daemon-droid"
	local models = ui.state("droid.automations.models", nil :: any)
	local asked_models = false
	function P.models(): any
		if not asked_models then
			asked_models = true
			zeron.models(P.HARNESS):after(function(list: any)
				models:set(if type(list) == "table" then list else {})
			end, function(err: any)
				print(`droid: automations: the models weren't read: {P.reason(err)}`)
				models:set({})
			end)
		end
		return models
	end

	-- A model's name ("Default" with none; its id if Droid doesn't list it).
	function P.model_label(id: string?): string
		if id == nil or id == "" then
			return zeron.s("automations.overview.default")
		end
		for _, m in P.models():get() or {} do
			if m.id == id then
				return m.label or id
			end
		end
		return id
	end

	-- The pickers' choices (`model_choices`, `reasoning_choices`): Default,
	-- then Droid's models; Default, then what the chosen model offers.
	local DEFAULT = "__default"
	P.DEFAULT = DEFAULT
	function P.model_options(): { any }
		local out: { any } = { { value = DEFAULT, label = zeron.s("automations.form.default") } }
		for _, m in P.models():get() or {} do
			table.insert(out, { value = m.id, label = m.label or m.id })
		end
		return out
	end
	function P.effort_options(model: string?): { any }
		local out: { any } = { { value = DEFAULT, label = zeron.s("automations.form.default") } }
		for _, m in P.models():get() or {} do
			if m.id == model then
				for _, e in m.efforts or {} do
					local word = tostring(e)
					table.insert(out, { value = word, label = string.upper(string.sub(word, 1, 1)) .. string.sub(word, 2) })
				end
			end
		end
		return out
	end
	-- A picker's value as the form sends it (nil for Default).
	function P.picked(v: any): string?
		if v == nil or v == DEFAULT or v == "" then
			return nil
		end
		return tostring(v)
	end

	-- (As a component: its open state is its own.)
	P.RowMenu = ui.component(function(props: any): Node
		return P.row_menu(props.row, props.act, props.size)
	end)

	return P
end
