--!strict
-- Where the Automations page stands and what its rows' actions do, shared
-- by the page (auto_page.luau) and a workstream's Automations tab
-- (auto_pane.luau): one plugin, one place to say it, as the GPUI page's
-- `Screen`, `Dialog` and actions are (crates/ui/src/automations/page.rs).
--
--   nav.screen    { name = "list" } | { name = "detail", id, tab } |
--                 { name = "edit", id } | { name = "templates" } |
--                 { name = "wizard", template }
--   nav.dialog    nil | { kind = "delete" | "attention" | "review" |
--                 "droid" | "welcome", row?, step? }: the one dialog open
--   nav.act       the row menu's actions (`Z1e`), each given a row
--   nav.open_row  a list row opened (`open_row`): a setup waiting for an
--                 answer asks first (Attention); a setup under way opens
--                 its session; any other its Overview

return function(zeron: any, droid: any, P: any)
	local N = {}
	N.screen = ui.state("droid.automations.screen", { name = "list" } :: any)
	N.dialog = ui.state("droid.automations.dialog", nil :: any)
	-- (The list's search, filter and page, kept while an automation shows,
	-- as Factory keeps them in its route's search.)
	N.query = ui.state("droid.automations.query", "")
	N.trigger = ui.state("droid.automations.trigger", "all" :: string?)
	N.page = ui.state("droid.automations.page", 0)

	function N.go(screen: any)
		N.screen:set(screen)
	end
	function N.list()
		N.go({ name = "list" })
	end
	function N.detail(id: string, tab: string?)
		N.go({ name = "detail", id = id, tab = tab or "overview" })
	end
	function N.ask(kind: string, row: any?)
		N.dialog:set({ kind = kind, row = row, step = 1 })
	end
	function N.close()
		N.dialog:set(nil)
	end

	-- What a menu's pause, resume or delete did: nothing to open, an error
	-- said (the proxy reads the list again either way).
	local function done(_answer: any) end

	N.act = {
		run_now = function(row: any)
			droid.automation.run_now(row.id):after(P.open_chat, P.fail)
		end,
		-- Edit with session: Review & Improve (GPUI `open_improve`).
		edit_session = function(row: any)
			N.ask("review", row)
		end,
		pause_or_resume = function(row: any)
			local call = if row.paused then droid.automation.resume else droid.automation.pause
			call(row.id):after(done, P.fail)
		end,
		delete = function(row: any)
			N.ask("delete", row)
		end,
	}

	function N.open_row(row: any)
		local pending = row.pending
		if type(pending) == "table" and pending.waiting_for_input then
			N.ask("attention", row)
			return
		end
		if type(pending) == "table" then
			P.go_to_session(pending.session, nil)
			return
		end
		N.detail(row.id)
	end

	-- The row with this id in the list as last read, or nil.
	function N.row(list: any, id: string?): any
		if type(list) ~= "table" or id == nil then
			return nil
		end
		for _, r in list.rows or {} do
			if r.id == id then
				return r
			end
		end
		return nil
	end

	return N
end
