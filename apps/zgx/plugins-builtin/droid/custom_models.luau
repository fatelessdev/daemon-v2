-- Daemon: Settings › Custom Models (findings 5.29, B26e), Factory's page
-- (`ZFo` R:951825-952060, rows `Fyu`, the remove dialog `Nyu`, words
-- `zku` I:5750, `Hku`, `$ku`) as a page in Zeron's Settings under "Daemon"
-- (hook S1), drawn as Zeron draws its own pages (settings/general.luau):
-- "Custom Models · N" over Droid's custom models, each a Settings row
-- (its name, its provider and "Invalid" beside it, `model · baseUrl ·
-- key` under it) with Remove, which asks first in Zeron's dialog. The
-- states are Factory's: Droid's failure, a skeleton while it answers,
-- "Update and restart Droid…" for a Droid with no revision, "No custom
-- models yet…". A failed removal is a toast (`n(Nxt(…))`) and the dialog
-- closes either way. Rows come from apps/zgx/src/plugins/droid/
-- custom_models.rs. Add Model and a row's Edit open the editor (B26f,
-- custom_model_editor.luau) as a sub page, as Providers leads to a
-- provider's (screens/settings/add_agent.luau `back`); a save lands back on
-- the list as Droid answers it.

local SettingsUI = require("@ds/settings")
local Button = require("@ds/button")
local Dialog = require("@ds/dialog").Dialog
local EmptyState = require("@ds/empty_state")
local skeleton = require("@ds/skeleton")
local Badge = require("@ds/badge").Badge
local Icon = require("@ds/icon")
local progress = require("@ds/progress")
local provider_card = require("@ds/provider_card")

local PAGE = "custom_models"

-- Droid's own words (a model's name, its provider, its `model · baseUrl ·
-- key` line, Droid's and Go's errors) shown as they are: zgx reads
-- `{name}` in a string as state (zgx-script node.rs `template`), so a key
-- kept as `${OPENCODE_API_KEY}` threw and withdrew the plugin; a
-- function's text is never read so.
local function as_is(text: string?): () -> string
	return function(): string
		return text or ""
	end
end

return function(zeron, droid, parts)
	local E = require("./custom_model_editor")(zeron, droid, parts)
	local function centred(...: Node): Node
		-- (On the page area's middle, as workstream_settings.luau `centred`.)
		return ui.column {
			w_full = true,
			items = "center",
			ui.column {
				w_full = true,
				max_w = ui.theme.get("zeron.settings.measure") :: number?,
				gap = "$space.4",
				...,
			},
		}
	end

	zeron.page {
		id = PAGE,
		title = zeron.t("cm.title"),
		icon = "settings",
		settings = "Daemon",
		build = function(): Node
			local list = ui.use_state(nil :: any)
			local failed = ui.use_state(nil :: string?)
			local testing = ui.use_state({} :: { [string]: boolean })
			local test_results = ui.use_state({} :: { [string]: any })
			local test_gen = 0
			local function set_list(answer: any)
				test_gen += 1
				testing:set({})
				test_results:set({})
				list:set(answer)
			end
			ui.effect(function()
				droid.custom_models.list():after(function(answer: any)
					failed:set(nil)
					set_list(answer)
				end, function(err: any)
					failed:set(tostring(err))
				end)
			end)
			-- The row Remove asked about (`Nyu`'s `pendingDelete`).
			local pending = ui.use_state(nil :: any)
			local open = ui.use_state(false)
			local removing = ui.use_state(false)
			local function remove()
				local row, now = pending:peek(), list:peek()
				if row == nil or now == nil or removing:peek() then
					return
				end
				removing:set(true)
				-- Either way the dialog closes (`finally g(void 0)`).
				local function done()
					removing:set(false)
					open:set(false)
					pending:set(nil)
				end
				droid.custom_models.remove(row.index, row.model, now.revision):after(function(answer: any)
					done()
					set_list(answer)
				end, function(err: any)
					done()
					parts.fail(err)
				end)
			end

			-- The editor (`ZFo`'s `f`): its view while open.
			local editor = ui.use_state(nil :: any)
			local saving = ui.use_state(false)
			local function opened(answer: any)
				if answer and answer.editor then
					editor:set(answer.editor)
				end
			end
			local function open_editor(index: number?)
				droid.custom_models.open(index):after(opened, function(err: any)
					parts.fail(err)
				end)
			end
			local function ask(change: any)
				droid.custom_models.edit(change):after(opened, function(err: any)
					parts.fail(err)
				end)
			end
			local function close()
				droid.custom_models.close()
				editor:set(nil)
			end
			local function save()
				if saving:peek() then
					return
				end
				saving:set(true)
				droid.custom_models.save():after(function(answer: any)
					saving:set(false)
					if answer and answer.list then
						editor:set(nil)
						set_list(answer.list)
					else
						opened(answer)
					end
				end, function(err: any)
					saving:set(false)
					parts.fail(err)
				end)
			end
			-- Back to the list, over the editor's title (add_agent.luau 31-66).
			local function back(): Node
				local label = zeron.t("cm.title")
				return ui.row {
					id = "droid-cm-back",
					self = "start",
					gap = "$space.1",
					items = "center",
					cursor = "pointer",
					role = "button",
					focusable = true,
					label = label,
					color = "$text.tertiary",
					hover = { color = "$text.primary" },
					on_click = close,
					Icon { name = "alt-arrow-left", size = 14 },
					ui.text { label, literal = true, text_size = "$font.size.sm", line_height = "$font.line.sm" },
				}
			end
			local function editable(): boolean
				local now = list:get()
				return now ~= nil and now.revision ~= nil and not removing:get()
			end

			-- Daemon (deviation 109): the OpenCode Go allowance under the list, as
			-- GPUI's page drew it (`render_go_usage`): each window's meter in the
			-- accounts' look (ds/provider_card's), their resets over them, or
			-- why there are none. From go_usage.rs `section`.
			local function go_meter(w: any): Node
				local tone = if w.used >= 0.95 then "danger" elseif w.used >= 0.8 then "warning" else "accent"
				return ui.row {
					gap = "$space.2",
					items = "center",
					ui.text { as_is(w.label), w = 64, shrink = 0, text_size = "$font.size.xs", line_height = "$font.line.xs", color = "$text.tertiary" },
					ui.div {
						w = 160,
						shrink = 0,
						progress.ProgressBar { value = function(): number
							return w.used
						end, tone = tone :: any, size = "thin", w_full = true, label = w.label },
					},
					ui.text {
						`{math.floor(w.used * 100 + 0.5)}%`,
						w = 34,
						shrink = 0,
						align = "right",
						tabular = true,
						text_size = "$font.size.xs",
						line_height = "$font.line.xs",
						color = if tone == "accent" then "$text.tertiary" else `$zeron.tone.{tone}.ink`,
					},
				}
			end
			local function go_section(go: any): Node?
				if not go then
					return nil
				end
				local body: { Node } = {}
				local function note(text: string)
					table.insert(body, ui.text { as_is(text), text_size = "$font.size.sm", line_height = "$font.line.sm", color = "$text.secondary" })
				end
				if go.state == "ok" then
					local resets: { string } = {}
					for _, w in go.meters or {} do
						local words = provider_card.reset_words(w.resets)
						table.insert(resets, if words then zeron.s("cm.go_window_resets", { window = w.label, words = words }) else w.label)
					end
					note(table.concat(resets, " · "))
					for _, w in go.meters or {} do
						table.insert(body, go_meter(w))
					end
				elseif go.state == "error" then
					note(go.error or "")
				else
					note(zeron.s(if go.state == "none" then "cm.go_none" else "cm.go_unconfigured"))
				end
				return SettingsUI.Section {
					title = zeron.t("cm.go_title"),
					SettingsUI.Group { ui.column { id = "droid-cm-go", gap = "$space.2", p = "$space.4", table.unpack(body) } },
				}
			end

			-- Daemon (deviation 223): the Claude plan as Factory's "Model Provider
			-- Accounts" offers a ChatGPT plan (`qIu` R:978596): its row says what
			-- it does or that it is connected, and its action is `VIu`'s:
			-- Connect ("Continue with Claude") on a plan login not yet
			-- connected, none on another login, Disconnect once connected,
			-- asked first with Factory's dialog (`LUu`). From claude_plan.rs
			-- `section`.
			local claude_busy = ui.use_state(false)
			local claude_asking = ui.use_state(false)
			local function claude(want: boolean)
				if claude_busy:peek() then
					return
				end
				claude_busy:set(true)
				local call = if want then droid.custom_models.claude_connect else droid.custom_models.claude_disconnect
				call():after(function(answer: any)
					claude_busy:set(false)
					claude_asking:set(false)
					set_list(answer)
				end, function(err: any)
					claude_busy:set(false)
					claude_asking:set(false)
					parts.fail(err)
				end)
			end
			local function claude_section(c: any): Node?
				if not c then
					return nil
				end
				local signed_in = c.login == "plan"
				local description = if c.connected and signed_in
					then (if c.plan then zeron.s("cm.claude_connected_plan", { plan = c.plan }) else zeron.s("cm.claude_connected"))
					elseif c.connected then zeron.s("cm.claude_reconnect")
					elseif signed_in then zeron.s("cm.claude_description")
					else zeron.s(`cm.claude_{c.login}`)
				local control: Node? = nil
				if c.connected then
					control = Button {
						zeron.s("cm.claude_disconnect"),
						id = "droid-cm-claude-disconnect",
						tone = "secondary",
						size = "sm",
						disabled = claude_busy,
						on_click = function()
							claude_asking:set(true)
						end,
					}
				elseif signed_in then
					control = Button {
						zeron.s("cm.claude_connect"),
						id = "droid-cm-claude-connect",
						size = "sm",
						busy = claude_busy,
						on_click = function()
							claude(true)
						end,
					}
				end
				return SettingsUI.Section {
					title = zeron.t("cm.providers_title"),
					description = zeron.t("cm.providers_description"),
					SettingsUI.Group {
						SettingsUI.Row {
							label = zeron.s("cm.claude_name"),
							-- (The plan's name is Claude Code's words: as_is.)
							description = as_is(description),
							control = control,
						},
					},
				}
			end

			local KNOWN_REASONS: { [string]: boolean } = {
				invalid_key = true,
				model_not_found = true,
				base_url = true,
				rate_limited = true,
				network = true,
				unknown = true,
			}
			local function format_test_title(row: any, res: any): string
				if not res then
					return ""
				end
				if res.ok then
					if type(res.latencyMs) == "number" then
						return zeron.s("cm.test_connected_latency", {
							seconds = string.format("%.1f", math.max(0, res.latencyMs) / 1000),
						})
					end
					return zeron.s("cm.test_connected")
				end
				local reason = if type(res.reason) == "string" and KNOWN_REASONS[res.reason] then res.reason else "unknown"
				return zeron.s(`cm.test_reason.{reason}`, { provider = row.provider, model = row.model })
			end
			local function test_row(row: any)
				local now = list:peek()
				if row == nil or row.invalid or now == nil or now.revision == nil or removing:peek() then
					return
				end
				local key = tostring(row.index)
				local busy_map = testing:peek() :: { [string]: boolean }
				if busy_map[key] then
					return
				end
				local gen = test_gen
				local next_busy = table.clone(busy_map)
				next_busy[key] = true
				testing:set(next_busy)
				local next_results = table.clone(test_results:peek() :: { [string]: any })
				next_results[key] = nil
				test_results:set(next_results)
				local function finish(res: any)
					if gen ~= test_gen then
						return
					end
					local b = table.clone(testing:peek() :: { [string]: boolean })
					b[key] = nil
					testing:set(b)
					local r = table.clone(test_results:peek() :: { [string]: any })
					r[key] = res
					test_results:set(r)
				end
				droid.custom_models.test(row.index, row.model, now.revision):after(function(answer: any)
					finish(answer)
				end, function(err: any)
					finish({ ok = false, reason = "unknown", detail = tostring(err) })
				end)
			end

			local function model_row(row: any): Node
				local key = tostring(row.index)
				local function row_testing(): boolean
					return (testing:get() :: { [string]: boolean })[key] == true
				end
				local function row_result(): any
					return (test_results:get() :: { [string]: any })[key]
				end
				local function status_color(): string
					local res = row_result()
					return if res and res.ok then "$zeron.tone.success.ink" else "$danger"
				end
				return ui.column {
					w_full = true,
					SettingsUI.Row {
						label = as_is(row.name),
						truncate = true,
						badge = ui.row {
							gap = "$space.1",
							items = "center",
							Badge { as_is(row.provider) :: any, size = "sm" },
							if row.invalid then Badge { zeron.s("cm.invalid"), tone = "danger", size = "sm" } else nil,
						},
						description = as_is(row.meta),
						detail = if row.invalid then zeron.t("cm.invalid_tooltip") else nil,
						control = ui.row {
							gap = "$space.2",
							items = "center",
							Button {
								zeron.s("cm.test"),
								tone = "secondary",
								size = "sm",
								label = zeron.s("cm.test_label", { name = row.name }),
								busy = row_testing,
								disabled = function(): boolean
									return row.invalid == true or not editable() or row_testing()
								end,
								on_click = function()
									test_row(row)
								end,
							},
							Button {
								zeron.s("cm.edit"),
								tone = "secondary",
								size = "sm",
								label = zeron.s("cm.edit_label", { name = row.name }),
								disabled = function(): boolean
									return not (row.editable and editable())
								end,
								on_click = function()
									open_editor(row.index)
								end,
							},
							Button {
								zeron.s("cm.remove"),
								tone = "secondary",
								size = "sm",
								label = zeron.s("cm.remove_label", { name = row.name }),
								disabled = removing,
								on_click = function()
									pending:set(row)
									open:set(true)
								end,
							},
						},
					},
					ui.show(function(): boolean
						return row_result() ~= nil
					end, function(): Node
						return ui.column {
							w_full = true,
							px = "$space.4",
							pb = "$space.3",
							gap = "$space.1",
							ui.row {
								w_full = true,
								gap = "$space.1",
								items = "center",
								color = status_color,
								Icon {
									name = function(): any
										local res = row_result()
										return if res and res.ok then "check-circle" else "close-circle"
									end,
									size = 14,
								},
								ui.text {
									function(): string
										return format_test_title(row, row_result())
									end,
									grow = 1,
									min_w = 0,
									wrap = true,
									tabular = true,
									text_size = "$font.size.sm",
									line_height = "$font.line.sm",
									color = status_color,
								},
							},
							ui.show(function(): boolean
								local res = row_result()
								return res ~= nil and not res.ok and type(res.detail) == "string" and res.detail ~= ""
							end, function(): Node
								local res = row_result()
								return ui.text {
									as_is(if res and type(res.detail) == "string" then res.detail else nil),
									w_full = true,
									wrap = true,
									text_size = "$font.size.xs",
									line_height = "$font.line.xs",
									color = "$text.tertiary",
								}
							end),
						}
					end),
				}
			end

			local page = ui.presence(function(): string
				if editor:get() ~= nil then
					return "editor"
				end
				local now = list:get()
				if now == nil then
					return if failed:get() then "failed" else "loading"
				end
				local key = { if now.revision == nil then "old" else "ready" }
				for _, m in (now.models or {}) :: { any } do
					table.insert(key, `{m.index}\0{m.name}\0{m.meta}`)
				end
				local c = now.claude
				if c then
					table.insert(key, `claude\0{c.connected}\0{c.login}\0{c.plan or ""}`)
				end
				return table.concat(key, "\n")
			end, function(state: string): Node
				if state == "editor" then
					return centred(
						back(),
						SettingsUI.Page {
							title = (editor:peek() or {}).title or zeron.t("cm.title"),
							E.Editor { view = editor, ask = ask, save = save, close = close, saving = saving },
						}
					)
				end
				local now = list:peek()
				local body: { Node } = {}
				if state == "failed" then
					table.insert(body, EmptyState { icon = "danger-triangle", size = "sm", title = as_is(failed:peek() or zeron.s("cm.failed")) })
				elseif state == "loading" then
					table.insert(body, SettingsUI.Group { skeleton.Row { title = 140 }, skeleton.Row { title = 110 } })
				else
					if now.revision == nil then
						table.insert(body, ui.text { zeron.t("cm.old_droid"), color = "$text.secondary" })
					end
					if #(now.models or {}) == 0 then
						table.insert(body, EmptyState { icon = "widget", size = "sm", title = zeron.t("cm.empty") })
					else
						local rows: { Node } = {}
						for _, m in now.models :: { any } do
							table.insert(rows, model_row(m))
						end
						table.insert(body, SettingsUI.Group(rows :: any))
					end
				end
				return centred(SettingsUI.Page {
					title = zeron.t("cm.title"),
					SettingsUI.Section {
						title = zeron.s("cm.title_count", { total = if now then #(now.models or {}) else 0 }),
						description = zeron.t("cm.description"),
						trail = Button {
							zeron.s("cm.add_model"),
							Icon { name = "plus", size = 14 },
							id = "droid-cm-add",
							size = "sm",
							disabled = function(): boolean
								return not editable()
							end,
							on_click = function()
								open_editor(nil)
							end,
						},
						table.unpack(body),
					},
					if now then claude_section(now.claude) else nil,
					if now then go_section(now.go) else nil,
				})
			end, { w_full = true, items = "center" })

			return ui.column {
				w_full = true,
				page,
				Dialog {
					open = open,
					title = zeron.t("cm.remove_title"),
					body = function(): string
						local row = pending:get()
						return zeron.s("cm.remove_body", { name = if row then row.name else "" })
					end,
					tone = "danger",
					cancel = zeron.t("cm.cancel"),
					confirm = {
						label = zeron.t("cm.remove_confirm"),
						keep_open = true,
						busy = function(): boolean
							return removing:get()
						end,
						on_click = remove,
					},
				},
				Dialog {
					open = claude_asking,
					title = zeron.t("cm.claude_disconnect_title"),
					body = zeron.t("cm.claude_disconnect_body"),
					tone = "danger",
					cancel = zeron.t("cm.cancel"),
					confirm = {
						label = zeron.t("cm.claude_disconnect"),
						keep_open = true,
						busy = function(): boolean
							return claude_busy:get()
						end,
						on_click = function()
							claude(false)
						end,
					},
				},
			}
		end,
	}
end
