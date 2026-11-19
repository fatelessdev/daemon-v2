--!strict
-- The open file in a workstream's Shared files tab, in the explorer's place
-- (Factory's `Nau` and its view `zoc` R:556283; B16c). Zeron's files pane
-- (`ds/files_pane`): the folder's tree beside Zeron's file viewer, one band
-- across both.
--
-- What Factory's view does, kept:
--
-- - The header: Back to files at its start; the file's folders, each a
--   click away (`XAo`'s `onOpenFolder`: `files_open_folder`); then View
--   source / View preview for an HTML page (`pse`; Markdown's is the
--   viewer's own switch), Reload file (busy, "Reloading file…", while a
--   read or a listing asked for is on its way), Download file (B16d; off
--   with nothing read), Copy contents (text only,
--   "Copied" a moment), and the tree's toggle (the pane's own, at its
--   start: Zeron's place for it).
-- - The banners (`Zo`): deleted ("This file was deleted", its last version
--   or none) as a warning, missing ("Not in the shared folder") as info.
-- - The body: text and Markdown in Zeron's viewer, read only; an image
--   from its bytes (`Foc`: the host's image of the proxy's file); a PDF (`Uoc`) and an
--   HTML page (`fAo`, sandboxed: no scripts) in the plugin's web view
--   (5.25 Q3, deviation 81 narrowed); anything else "binary" in Zeron's
--   words (5.25 Q5); loading, error and empty in Zeron's words too.
-- - The tree beside it (`Goc`): the whole folder, no search, opened to
--   the file shown; a file chosen there opens (from the tree, so Back just
--   closes). Shown by default (`w`), kept (`zeron.store`, 5.25 Q11).
-- - Escape, Alt+Left and Cmd+[ go back (`Hoc`); Escape first closes the
--   tree laid over a narrow pane (`$e`).

local FilesPane = require("@ds/files_pane")
local FileTree = require("@ds/file_tree")
local IconButton = require("@ds/icon_button").IconButton
local Icon = require("@ds/icon")
local Banner = require("@ds/banner")
local status = require("@ds/status")
local Keys = require("./files_keys")

-- How long Copy says "Copied", in milliseconds (`fm`'s beat).
local COPIED_FOR = 1500

-- An HTML page's file name (`pse`).
local function is_html(path: string): boolean
	local ext = string.lower(string.match(path, "%.([^./]+)$") or "")
	return ext == "html" or ext == "htm"
end

-- The page a PDF or an HTML file shows in. An HTML page is sandboxed as
-- Factory's iframe is (no scripts, no forms, nothing reaching the app).
local function escaped(text: string): string
	return (string.gsub(text, "[&\"<>]", { ["&"] = "&amp;", ['"'] = "&quot;", ["<"] = "&lt;", [">"] = "&gt;" }))
end
local function html_page(text: string): string
	return `<!doctype html><html><head><meta charset="utf-8"><style>html,body,iframe\{margin:0;padding:0;border:0;width:100%;height:100%;background:#fff}</style></head><body><iframe sandbox="" srcdoc="{escaped(text)}"></iframe></body></html>`
end
local function file_url(path: string): string
	local p = string.gsub(path, "\\", "/")
	return if string.sub(p, 1, 1) == "/" then `file://{p}` else `file:///{p}`
end

return function(zeron: any, _droid: any)
	local O = {}

	-- Kept for the plugin, as Factory keeps them (`tiu` R:882833).
	local tree_shown = zeron.store("files_tree_shown", true)

	O.View = ui.component(function(props: {
		open: () -> any,
		ask: (op: string, fields: { [string]: any }?) -> (),
		back: () -> (),
	}): Node
		local open = props.open
		local ask = props.ask

		-- What Zeron's viewer is given (5.25 Q5), from the proxy's doc.
		local source = ui.use_state(false)
		local function doc(): any
			local o = open()
			if not o then
				return nil
			end
			local d = o.doc
			if not d then
				-- (Deleted or missing with nothing read: the banner alone.)
				return { path = o.path, state = "none" }
			end
			if d.state == "binary" then
				local ct = d.content_type or ""
				-- (A picture, lent by the host: bridge.rs `host_pictures`.)
				if d.image and string.sub(ct, 1, 6) == "image/" then
					return { path = o.path, state = "ready", image = d.image, size = d.size }
				end
				if d.file and ct == "application/pdf" then
					return { path = o.path, state = "pdf", file = d.file, size = d.size }
				end
				return { path = o.path, state = "binary", size = d.size }
			end
			if d.state == "ready" and is_html(o.path) and (d.text or "") ~= "" then
				return { path = o.path, state = if source:get() then "ready" else "html", text = d.text }
			end
			return { path = o.path, state = d.state, text = d.text }
		end

		-- Another file: its preview first (`ne !== m && te(!1)`).
		local shown_path = (open() or {}).path
		ui.effect(function()
			local o = open()
			local p = o and o.path
			if p ~= shown_path then
				shown_path = p
				source:set(false)
			end
		end)

		local own = {
			when = function(d: any): boolean
				return d.state == "none" or d.state == "html" or d.state == "pdf"
			end,
			view = function(d: any): Node
				if d.state == "none" then
					return ui.div { w_full = true, grow = 1 }
				end
				local web = (ui :: any).web({})
				return ui.column {
					id = "droid-files-page",
					w_full = true,
					h_full = true,
					min_h = 0,
					(ui :: any).webview {
						web = web,
						src = if d.state == "pdf" then file_url(d.file) else nil,
						html = if d.state == "html" then html_page(d.text) else nil,
						w_full = true,
						h_full = true,
					},
				}
			end,
		}

		-- The header's controls.
		local function reloading(): boolean
			local o = open()
			return o ~= nil and o.reloading == true
		end
		local copied = ui.use_state(false)
		local copy_for = 0
		local function button(id: string, label: string, glyph: Node, on_click: () -> (), disabled: boolean?): Node
			return IconButton {
				id = id,
				label = label,
				tooltip_side = "bottom",
				size = "lg",
				tone = "quiet",
				disabled = disabled,
				on_click = on_click,
				glyph,
			}
		end
		local start = button("droid-files-back", zeron.s("files.back"), Icon { name = "alt-arrow-left", size = 16 }, props.back)
		local function html_shown(): boolean
			local o = open()
			local d = o and o.doc
			return o ~= nil and d ~= nil and d.state == "ready" and is_html(o.path) and (d.text or "") ~= ""
		end
		local function has_text(): boolean
			local o = open()
			local d = o and o.doc
			return d ~= nil and d.text ~= nil
		end
		local function copy()
			local o = open()
			local text = o and o.doc and o.doc.text
			if text == nil then
				return
			end
			if pcall(ui.clipboard.write, text) then
				copied:set(true)
				copy_for += 1
				local mine = copy_for
				ui.after(COPIED_FOR, function()
					if copy_for == mine then
						copied:set(false)
					end
				end)
			end
		end
		local actions = {
			-- View source / View preview, an HTML page's (`pse`).
			ui.presence(function(): string
				return if not html_shown() then "" elseif source:get() then "source" else "preview"
			end, function(k: string): Node
				if k == "" then
					return ui.div {}
				end
				return button(
					"droid-files-source",
					zeron.s(if k == "source" then "files.open.view_preview" else "files.open.view_source"),
					Icon { name = if k == "source" then "eye" else "file-code", size = 16 },
					function()
						source:set(not source:peek())
					end
				)
			end),
			-- Reload file, busy while it reloads (`mt`: no click then).
			ui.presence(function(): string
				return if reloading() then "busy" else "idle"
			end, function(k: string): Node
				if k == "busy" then
					return button("droid-files-reload", zeron.s("files.open.reloading"), status.Spinner { size = 12, ink = "$text.secondary" }, function() end, true)
				end
				return button("droid-files-reload", zeron.s("files.open.reload"), Icon { name = "refresh", size = 16 }, function()
					ask("reload")
				end)
			end),
			-- Download file: off with nothing read (`At = !Te`).
			ui.presence(function(): string
				local o = open()
				local d = o and o.doc
				return if o and o.id and d and (d.state == "ready" or d.state == "binary") then "on" else "off"
			end, function(k: string): Node
				return button("droid-files-download", zeron.s("files.open.download"), Icon { name = "download", size = 16 }, function()
					local o = open()
					if o and o.id then
						ask("download", { id = o.id })
					end
				end, k == "off")
			end),
			-- Copy contents: text only (`i === void 0`), none to copy yet: off.
			ui.presence(function(): string
				local o = open()
				local d = o and o.doc
				if d and d.state == "binary" then
					return ""
				end
				return if copied:get() then "copied" elseif has_text() then "copy" else "off"
			end, function(k: string): Node
				if k == "" then
					return ui.div {}
				end
				return button(
					"droid-files-copy",
					zeron.s(if k == "copied" then "files.open.copied" else "files.open.copy"),
					Icon { name = if k == "copied" then "check" else "copy", size = 16 },
					copy,
					k == "off"
				)
			end),
		}

		-- The tree: the folder's files, kept in step with each listing.
		local function paths_of(o: any): ({ string }, { [string]: string })
			local paths, ids = {}, {}
			for _, f in (o and o.tree) or {} do
				table.insert(paths, f.path)
				ids[f.path] = f.id
			end
			table.sort(paths)
			return paths, ids
		end
		local first, ids = paths_of(open())
		local listed = table.concat(first, "\n")
		local model = FileTree.lines(zeron.s("files.root"), listed)
		local revision = ui.use_state(0)
		ui.effect(function()
			local paths, now = paths_of(open())
			ids = now
			local text = table.concat(paths, "\n")
			if text ~= listed then
				listed = text
				local fresh = FileTree.lines(zeron.s("files.root"), text) :: any
				for k in model :: any do
					(model :: any)[k] = nil
				end
				for k, v in fresh do
					(model :: any)[k] = v
				end
				revision:set(revision:peek() + 1)
			end
		end)
		local active = ui.use_state((open() or {}).path :: string?)
		ui.effect(function()
			local o = open()
			local p = o and o.path
			if p ~= active:peek() then
				active:set(p)
			end
		end)
		local over = ui.use_state(false)
		-- The open file takes the focus as it opens: the row that had it went
		-- with the list, and Escape must still reach it (`Hoc` listens on the
		-- window).
		local frame = ui.ref()
		ui.after(0, function()
			local el = frame:peek()
			if el then
				el:focus()
			end
		end)

		local function banner(): Node
			return ui.presence(function(): string
				local o = open()
				if not o or o.file_state == "present" then
					return ""
				end
				return `{o.file_state}|{o.last_version and 1 or 0}`
			end, function(key: string): Node
				local o = open()
				if key == "" or not o then
					return ui.div {}
				end
				if o.file_state == "deleted" then
					return ui.div {
						id = "droid-files-deleted",
						w_full = true,
						px = "$space.3",
						py = "$space.2",
						Banner.Banner {
							tone = "warning",
							title = zeron.s("files.open.deleted_title"),
							body = zeron.s(if o.last_version then "files.open.deleted_last" else "files.open.deleted_none"),
						},
					}
				end
				return ui.div {
					id = "droid-files-missing",
					w_full = true,
					px = "$space.3",
					py = "$space.2",
					Banner.Banner {
						tone = "info",
						title = zeron.s("files.open.missing_title"),
						body = zeron.s("files.open.missing_description"),
					},
				}
			end, { w_full = true })
		end

		return ui.column {
			id = "droid-files-open",
			ref = frame,
			-- Also takes the focus a click on the body lets go (the body is not
			-- focusable).
			focusable = true,
			focus = { border = 0 },
			w_full = true,
			h_full = true,
			on_key = function(e: any): boolean?
				if e.editing then
					return nil
				end
				if e.key == "Escape" and over:peek() then
					over:set(false)
					return true
				end
				if Keys.leaves_file(e) then
					props.back()
					return true
				end
				return nil
			end,
			banner(),
			FilesPane {
				w_full = true,
				grow = 1,
				min_h = 0,
				shown = tree_shown,
				over = over,
				tree = {
					model = model,
					revision = revision,
					active = active,
					search = false,
					readonly = true,
					label = zeron.s("files.open.tree"),
					on_open = function(path: string)
						local id = ids[path]
						if id then
							ask("open", { id = id, from_tree = true })
						end
					end,
					-- Download and Download folder (`Goc`'s `onDownloadFile`,
					-- `onDownloadFolder`; `tvo`'s words).
					more_menu = function(path: string, kind: string): { any }
						if kind == "folder" then
							return { { label = zeron.s("files.menu.download_folder"), on_select = function()
								ask("download", { folder = path })
							end } }
						end
						local id = ids[path]
						if not id then
							return {}
						end
						return { { label = zeron.s("files.menu.download"), on_select = function()
							ask("download", { id = id })
						end } }
					end,
				},
				viewer = {
					doc = doc,
					readonly = true,
					root = zeron.s("files.root"),
					on_crumb = function(folder: string)
						ask("open_folder", { folder = folder })
					end,
					on_retry = function()
						ask("reload")
					end,
					start = start,
					actions = actions,
					own = own,
				},
			},
		}
	end)

	return O
end
