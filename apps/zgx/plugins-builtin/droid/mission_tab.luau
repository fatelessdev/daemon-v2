--!strict
-- A mission's Mission tab (Droid 1.0), the Factory desktop app's mission
-- panel `MKd` (R:863076-863185) as a plugin tab in the orchestrator's chat
-- panel (`zeron.tab`, "panel.tabs"; findings 5.27 section 2, decisions.md
-- session 35):
--
-- - Model (`DKd` R:862950, words `T5u` I:1713): Orchestrator, Worker and
--   Validator, each its label and an inline model-and-effort picker (`sxt`,
--   `MKt`: Zeron's own picker, ds/model_picker). Orchestrator is the chat's
--   own model (`mve`: `zeron.set_model`), Worker and Validator the
--   mission's settings (`fJ`, `Ave`: `mission_settings`). Unset reads
--   "Default" (Factory shows its own default models; row 189). Under them,
--   Daemon's two Experimental switches for this mission alone, Skip
--   scrutiny and Skip user testing (row 186; Droid's words, common.json
--   `missionModels`).
-- - Features (`CKd` R:862100, words `I5u` I:1657): "Features" with
--   "done/total", "No features defined yet", the milestones in `eLo`'s
--   order headed "Milestone {n}: {title}", their features in `bKd`'s order,
--   each marked as `vKd` marks it (✓ done, a filled dot under way, a ring
--   otherwise); a feature pressed opens its page in the tab (`XWd`, Back
--   returns; row 189), with the feature's worker sessions.
-- - Progress Log (`kKd`/`TKd`, words `_5u` I:1709): newest first, each
--   entry's words and how long ago (`Ydn`), and a finished worker's run
--   time (row 184).
--
-- What each says is decided in Rust (apps/zgx/src/plugins/droid/
-- mission.rs `published`); the tab draws it.
--
--   local Mission = require("./mission_tab")(zeron, droid)
--   Mission.KIND, Mission.tab(panel, chat)   the tab opened on orchestrator
--                                            chat `chat`'s mission
--   Mission.View { chat }                    the tab's body
--   Mission.opener()                         placed once, at load: the tab
--                                            opened every time a mission
--                                            chat is
--   Mission.open_worker(chat, worker)        a worker of orchestrator chat
--                                            `chat` opened in place, beside
--                                            it with Ctrl (⌘ on macOS) held

local Text = require("@ds/text")
local Icon = require("@ds/icon")
local badge = require("@ds/badge")
local Switch = require("@ds/switch")
local ModelPicker = require("@ds/model_picker")
local ListRow = require("@ds/list_row").ListRow
local EmptyState = require("@ds/empty_state")
local status = require("@ds/status")

-- Droid's harness, as Zeron names it.
local HARNESS = "acp.daemon-droid"

-- A feature page's status tone (`KWd`), as Zeron's badge tones.
local STATUS_TONE: { [string]: string } = { completed = "success", in_progress = "warning", pending = "neutral", cancelled = "danger" }

return function(zeron: any, droid: any)
	local M = {}
	M.KIND = "droid-mission"

	-- The tab opened in `panel` on orchestrator chat `chat`'s mission, or
	-- brought forward.
	function M.tab(panel: any, chat: string)
		panel.open_tab {
			kind = M.KIND,
			title = zeron.s("mission.tab"),
			icon = "flag",
			data = { chat = chat, key = `{M.KIND}:{chat}` },
		}
	end

	-- Droid's models (`zeron.models`, "models.read"), read once for every
	-- tab, as the picker lists them.
	local catalog = ui.state("droid.mission.models", nil :: { any }?)
	local asked = false
	local function models(): { any }
		if not asked then
			asked = true
			zeron.models(HARNESS):after(function(list: any)
				catalog:set(if type(list) == "table" then list else {})
			end, function(err: any)
				print(`droid: mission: the models weren't read: {tostring(err)}`)
				catalog:set({})
			end)
		end
		local out: { any } = {}
		for _, m in catalog:get() or {} do
			local levels: { any } = {}
			for _, e in m.efforts or {} do
				local word = tostring(e)
				table.insert(levels, { value = word, label = string.upper(string.sub(word, 1, 1)) .. string.sub(word, 2) })
			end
			table.insert(out, { value = m.id, label = m.label or m.id, harness = HARNESS, efforts = if #levels > 0 then levels else nil })
		end
		return out
	end
	local HARNESSES = { { id = HARNESS, label = "Droid", mark = "droid" } }

	-- A model's levels, and the one it starts on, as the picker reads them
	-- (its middle one).
	local function levels_of(model: string?): { any }
		for _, m in models() do
			if m.value == model then
				return m.efforts or {}
			end
		end
		return {}
	end
	local function own_effort(model: string?): string?
		local levels = levels_of(model)
		return if #levels > 0 then levels[math.ceil(#levels / 2)].value else nil
	end
	-- The level a model moved to runs at, as the picker keeps it: the one
	-- held when the model has it, else the model's own.
	local function effort_for(model: string?, held: string?): string?
		for _, l in levels_of(model) do
			if l.value == held then
				return held
			end
		end
		return own_effort(model)
	end

	-- A state the picker writes into, following `published`.
	local function follow(published: () -> string?): any
		local held = ui.use_state(published())
		ui.effect(function()
			local v = published()
			if held:peek() ~= v then
				held:set(v)
			end
		end)
		return held
	end

	-- One Model row (`sxt`): the label, then the inline picker. A model
	-- picked is sent with the level it runs at (Factory's
	-- `onUpdateSettings({ modelId, reasoningEffort })`); a level moved, alone.
	-- What the picker fills in itself (an unset level shown as the model's
	-- own) is no pick and isn't sent.
	local ModelRow = ui.component(function(props: { row_id: string, label: string, model: () -> string?, effort: () -> string?, send: (model: string?, effort: string?, revert: () -> ()) -> () }): Node
		local held_model = follow(props.model)
		local held_effort = follow(props.effort)
		local model = {
			get = function(_): string?
				return held_model:get()
			end,
			peek = function(_): string?
				return held_model:peek()
			end,
			set = function(_, v: string?)
				local before_m = held_model:peek()
				if v == nil or v == before_m then
					return
				end
				local before_e = held_effort:peek()
				local e = effort_for(v, before_e)
				held_model:set(v)
				held_effort:set(e)
				props.send(v, e, function()
					held_model:set(before_m)
					held_effort:set(before_e)
				end)
			end,
		}
		local effort = {
			get = function(_): string?
				return held_effort:get()
			end,
			peek = function(_): string?
				return held_effort:peek()
			end,
			set = function(_, v: string?)
				local was = held_effort:peek()
				if v == nil or v == was then
					return
				end
				held_effort:set(v)
				if not (was == nil and v == own_effort(held_model:peek())) then
					props.send(nil, v, function()
						held_effort:set(was)
					end)
				end
			end,
		}
		return ui.row {
			id = props.row_id,
			w_full = true,
			items = "center",
			justify = "between",
			gap = "$space.3",
			Text { props.label, style = "body", min_w = 0, truncate = true },
			ModelPicker {
				model = model,
				effort = effort,
				harnesses = HARNESSES,
				models = models,
				label = props.label,
				model_label = function(): string?
					return props.model() or zeron.s("mission.models.default")
				end,
			} :: any,
		}
	end)

	local function failed(err: any)
		zeron.toast(if type(err) == "table" and err.message then tostring(err.message) else tostring(err), { tone = "danger" })
	end

	-- A worker (its session) of orchestrator chat `chat` opened (Factory's
	-- `xve`, the worker shown in the mission's page, `?worker=` R:909109):
	-- its chat in place of the orchestrator's, the mission's panel and
	-- header kept; with Zeron's ⌘ (Ctrl off macOS) held, beside it in the
	-- split (decisions.md session 35; row 190).
	function M.open_worker(chat: string, worker: string)
		local held = (ui :: any).modifiers
		local mac = string.find(ui.shortcut_text("cmd"), "⌘", 1, true) ~= nil
		local key = if held then (if mac then held.meta else held.control) else nil
		local beside = key ~= nil and key:peek() == true
		droid.mission.worker(chat, worker):after(function(answer: any)
			if type(answer) == "table" and type(answer.chat) == "string" then
				zeron.open(if beside then { session = answer.chat, beside = chat } else { session = answer.chat })
			end
		end, function(err: any)
			zeron.toast(zeron.s("mission.open_failed", { err = if type(err) == "table" and err.message then tostring(err.message) else tostring(err) }), { tone = "danger" })
		end)
	end

	local function section(title: Node, ...: Node): Node
		return ui.column {
			w_full = true,
			gap = "$space.2",
			title,
			...,
		}
	end

	local function heading(words: any, trail: string?): Node
		return ui.row {
			w_full = true,
			items = "center",
			justify = "between",
			Text { words, style = "heading" },
			if trail then Text { trail, style = "caption", tone = "secondary" } else ui.div {},
		}
	end

	-- `vKd`: ✓ done, a filled dot under way, a ring otherwise.
	local function mark(state: string): Node
		if state == "completed" then
			return Icon { name = "check", size = 12, color = "$success" }
		end
		return ui.div {
			w = 8,
			h = 8,
			rounded = "$radius.full",
			bg = if state == "in_progress" then "$text.primary" else nil,
			border = if state == "in_progress" then nil else 2,
			border_color = "$border",
		}
	end

	-- A skip switch: its words, Experimental, the switch.
	local function skip(id: string, key: string, on: () -> boolean, send: (boolean, () -> ()) -> ()): Node
		local value = ui.use_state(on())
		ui.effect(function()
			local v = on()
			if value:peek() ~= v then
				value:set(v)
			end
		end)
		return ui.row {
			id = id,
			w_full = true,
			items = "center",
			gap = "$space.2",
			ui.column {
				grow = 1,
				min_w = 0,
				ui.row {
					items = "center",
					gap = "$space.2",
					Text { zeron.t(`mission.models.{key}`), style = "body" },
					badge.Badge { zeron.s("mission.models.experimental"), tone = "warning" },
				},
				Text { zeron.t(`mission.models.{key}_description`), style = "caption", tone = "secondary" },
			},
			Switch {
				value = value,
				label = zeron.s(`mission.models.{key}`),
				on_change = function(v: boolean)
					send(v, function()
						value:set(not v)
					end)
				end,
			},
		}
	end

	-- The feature page (`XWd`, `JWd`) inside the tab.
	local function feature_page(chat: string, f: any, back: () -> ()): Node
		local function list(title: string, items: { string }?): Node?
			if not items or #items == 0 then
				return nil
			end
			local rows: { Node } = {}
			for _, item in items do
				table.insert(rows, ui.row { gap = "$space.2", items = "start", Text { "•", style = "caption", tone = "secondary" }, Text { item, style = "caption", tone = "secondary", grow = 1, min_w = 0 } })
			end
			return section(Text { zeron.t(title), style = "body" }, ui.column { w_full = true, gap = "$space.1", table.unpack(rows) })
		end
		local parts: { Node } = {
			ListRow {
				id = "droid-mission-feature-back",
				label = zeron.s("mission.feature.back"),
				on_click = back,
				ui.row { px = "$space.2", py = "$space.1", gap = "$space.1", items = "center", Icon { name = "chevron-left", size = 14 }, Text { zeron.t("mission.feature.back"), style = "body" } },
			},
			ui.column {
				w_full = true,
				gap = "$space.1",
				Text {
					if f.milestone then zeron.s("mission.feature.milestone", { milestone = f.milestone }) else zeron.s("mission.feature.unassigned"),
					style = "caption",
					tone = "tertiary",
				},
				Text { f.title, style = "title", heading = 2 },
				ui.row { badge.Badge { f.word, tone = STATUS_TONE[f.status] or "neutral" } },
			},
		}
		if type(f.description) == "string" and f.description ~= "" then
			table.insert(parts, section(Text { zeron.t("mission.feature.description"), style = "body" }, Text { f.description, style = "caption", tone = "secondary", wrap = true }))
		end
		for _, part in {
			list("mission.feature.preconditions", f.preconditions),
			list("mission.feature.expected", f.expected),
			list("mission.feature.fulfills", f.fulfills),
		} do
			table.insert(parts, part)
		end
		-- (Daemon's: the feature's worker sessions, with their run times.)
		if f.workers and #f.workers > 0 then
			local rows: { Node } = {}
			for _, w in f.workers do
				table.insert(
					rows,
					ListRow {
						class = "droid-mission-feature-worker",
						label = w.title,
						on_click = function()
							M.open_worker(chat, w.session)
						end,
						ui.row {
							w_full = true,
							px = "$space.2",
							py = "$space.1",
							gap = "$space.2",
							items = "center",
							Text { w.title, style = "caption", grow = 1, min_w = 0, truncate = true },
							if w.run then Text { w.run, style = "caption", tone = "tertiary" } else ui.div {},
						},
					}
				)
			end
			table.insert(parts, section(Text { zeron.t("mission.feature.workers"), style = "body" }, ui.column { w_full = true, gap = "$space.1", table.unpack(rows) }))
		end
		return ui.column { id = "droid-mission-feature", w_full = true, gap = "$space.5", table.unpack(parts) }
	end

	-- Opened every time a mission chat (its orchestrator's, or a worker's)
	-- is opened (the user's "Every time", decisions.md session 35; Factory
	-- shows the panel on a mission's page whenever it has mission data,
	-- `Z1` R:880425, and by default, R:908095): once in each build of the
	-- chat's message box, as its mission is first ready. The panel's tab
	-- only, as the Agents tab's auto-open (lead_cards.luau).
	function M.opener()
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
				-- (Read as it's built: a context isn't there later.)
				local panel = zeron.context("panel")
				local of = droid.mission_of(chat)
				local mission = droid.mission_watch(of)
				local opened = false
				ui.effect(function()
					local m = mission()
					local orchestrator = of()
					if opened or not panel or not orchestrator or not m or m.state ~= "ready" then
						return
					end
					-- (Opened once the frame is done, and marked then: a
					-- timer made here goes with this effect's next run, as
					-- the mission's frames come in a burst at launch, so
					-- each run asks again until one opens it.)
					ui.after(0, function()
						if opened then
							return
						end
						opened = true
						M.tab(panel, orchestrator)
					end)
				end)
				return ui.div {}
			end,
		}
	end

	M.View = ui.component(function(props: { chat: string? }): Node
		local chat = props.chat or ""
		local mission = droid.mission_watch(chat)
		-- The feature on show (its id), nil for the panel.
		local open = ui.use_state(nil :: string?)
		local function ready(): any
			local m = mission()
			return if m and m.state == "ready" then m else nil
		end

		-- The chat's own model (the orchestrator's: `zeron.chat_model`).
		local own = ui.use_state({} :: any)
		zeron.chat_model(chat):after(function(m: any)
			own:set(if type(m) == "table" then m else {})
		end, function(_err: any) end)

		local function settings(patch: { [string]: any }, revert: (() -> ())?)
			droid.mission.settings(chat, patch):after(function() end, function(err: any)
				if revert then
					revert()
				end
				failed(err)
			end)
		end
		local function model_of(role: string): () -> string?
			return function(): string?
				local m = ready()
				return if m then (m.models[role] or {}).model else nil
			end
		end
		local function effort_of(role: string): () -> string?
			return function(): string?
				local m = ready()
				return if m then (m.models[role] or {}).effort else nil
			end
		end

		local function models_part(): Node
			return section(
				heading(zeron.t("mission.models.title")),
				ModelRow {
					row_id = "droid-mission-model-orchestrator",
					label = zeron.s("mission.models.orchestrator"),
					model = function(): string?
						return own:get().model
					end,
					effort = function(): string?
						return own:get().effort
					end,
					send = function(model: string?, effort: string?, revert: () -> ())
						local before = own:peek()
						local now = table.clone(before)
						now.model = model or now.model
						now.effort = effort or now.effort
						own:set(now)
						zeron.set_model({ chat = chat, model = model, effort = effort }):after(function() end, function(err: any)
							own:set(before)
							revert()
							failed(err)
						end)
					end,
				},
				ModelRow {
					row_id = "droid-mission-model-worker",
					label = zeron.s("mission.models.worker"),
					model = model_of("worker"),
					effort = effort_of("worker"),
					send = function(model: string?, effort: string?, revert: () -> ())
						settings({ worker_model = model, worker_effort = effort }, revert)
					end,
				},
				ModelRow {
					row_id = "droid-mission-model-validator",
					label = zeron.s("mission.models.validator"),
					model = model_of("validator"),
					effort = effort_of("validator"),
					send = function(model: string?, effort: string?, revert: () -> ())
						settings({ validator_model = model, validator_effort = effort }, revert)
					end,
				},
				skip("droid-mission-skip-scrutiny", "skip_scrutiny", function(): boolean
					local m = ready()
					return m ~= nil and m.models.skip_scrutiny == true
				end, function(on: boolean, revert: () -> ())
					settings({ skip_scrutiny = on }, revert)
				end),
				skip("droid-mission-skip-user-testing", "skip_user_testing", function(): boolean
					local m = ready()
					return m ~= nil and m.models.skip_user_testing == true
				end, function(on: boolean, revert: () -> ())
					settings({ skip_user_testing = on }, revert)
				end)
			)
		end

		local function features_key(): string
			local m = ready()
			if not m then
				return ""
			end
			local key = { `{m.header.done}/{m.header.total}` }
			for _, g in m.features do
				for _, f in g.features do
					table.insert(key, `{g.milestone}|{f.id}|{f.status}`)
				end
			end
			return table.concat(key, "\n")
		end
		local function features_part(): Node
			return ui.presence(features_key, function(_key: string): Node
				local m = ready()
				if not m then
					return ui.div {}
				end
				local groups: { Node } = {}
				for _, g in m.features do
					local rows: { Node } = {}
					for _, f in g.features do
						table.insert(
							rows,
							ListRow {
								class = "droid-mission-feature-row",
								label = f.title,
								on_click = function()
									open:set(f.id)
								end,
								ui.row {
									w_full = true,
									px = "$space.2",
									py = "$space.1",
									gap = "$space.2",
									items = "center",
									ui.row { w = 16, justify = "center", items = "center", mark(f.status) },
									Text { f.title, style = "caption", tone = if f.status == "in_progress" then "primary" else "secondary", grow = 1, min_w = 0, truncate = true },
								},
							}
						)
					end
					table.insert(groups, ui.column { w_full = true, gap = "$space.1", Text { g.heading, style = "body" }, ui.column { w_full = true, table.unpack(rows) } })
				end
				return section(
					heading(zeron.t("mission.features.title"), `{m.header.done}/{m.header.total}`),
					if #groups == 0 then Text { zeron.t("mission.features.none"), style = "caption", tone = "tertiary" } else ui.column { w_full = true, gap = "$space.3", table.unpack(groups) }
				)
			end, { w_full = true })
		end

		local function log_key(): string
			local m = ready()
			if not m then
				return ""
			end
			local key = {}
			for _, e in m.log do
				table.insert(key, `{e.text}|{e.at or ""}|{e.run or ""}`)
			end
			return table.concat(key, "\n")
		end
		local function log_part(): Node
			return ui.presence(log_key, function(_key: string): Node
				local m = ready()
				if not m then
					return ui.div {}
				end
				local rows: { Node } = {}
				for _, e in m.log do
					-- (An entry naming a worker opens it: `TKd`'s `onWorkerClick`.)
					local row = ui.row {
						class = "droid-mission-log-row",
						w_full = true,
						px = "$space.2",
						gap = "$space.3",
						items = "baseline",
						Text { e.text, style = "caption", tone = "secondary", grow = 1, min_w = 0, truncate = true },
						Text {
							function(): string
								local at = if e.at then status.ago(status.since(e.at / 1000)) else ""
								return if e.run then zeron.s("mission.log.run", { ago = at, run = e.run }) else at
							end,
							style = "caption",
							tone = "tertiary",
						},
					}
					table.insert(
						rows,
						if type(e.worker) == "string"
							then ListRow {
								label = e.text,
								on_click = function()
									M.open_worker(chat, e.worker)
								end,
								row,
							}
							else row
					)
				end
				return section(
					heading(zeron.t("mission.log.title")),
					if #rows == 0 then Text { zeron.t("mission.log.none"), style = "caption", tone = "tertiary" } else ui.column { w_full = true, gap = "$space.1", table.unpack(rows) }
				)
			end, { w_full = true })
		end

		local function shown(): string
			local m = mission()
			if not m or m.state == "loading" then
				return "loading"
			elseif m.state ~= "ready" then
				return "none"
			end
			local f = open:get()
			local page = if f then m.feature[f] else nil
			-- (Drawn again as its status or its workers move.)
			return if page then `feature:{page.status}:{#(page.workers or {})}:{page.workers and page.workers[#page.workers] and page.workers[#page.workers].run or ""}` else "panel"
		end
		return ui.column {
			id = "droid-mission-tab",
			w_full = true,
			h_full = true,
			ui.presence(shown, function(s: string): Node
				if s == "loading" then
					return ui.row { w_full = true, h = 120, justify = "center", items = "center", status.Spinner {} }
				elseif s == "none" then
					return EmptyState { icon = "flag", title = zeron.t("mission.none") }
				end
				local body: Node
				if string.sub(s, 1, 8) == "feature:" then
					local m = ready()
					body = feature_page(chat, m.feature[open:peek() or ""], function()
						open:set(nil)
					end)
				else
					body = ui.column { w_full = true, gap = "$space.6", models_part(), features_part(), log_part() }
				end
				return ui.scroll { w_full = true, grow = 1, p = "$space.4", body }
			end, { w_full = true, grow = 1 }),
		}
	end)

	return M
end
