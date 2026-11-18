-- Daemon: a Droid workstream's agent opened from its lead's roster (the
-- Droid plugin's Agents tab, through `zeron.open { session, beside, add }`),
-- as the user chose (findings 5.22, Q1): its chat in a split pane beside
-- the lead's chat, focused. One agent pane: another agent's click swaps it
-- (an open split's agent pane is reused); `add` (a shift-click) puts it
-- beside the last instead. An agent already in the split is focused. The
-- lead's panel stays beside each of them (screens/panel/state `M.key`, H1).
-- Factory opens the agent as a centre tab of the lead's page (`openCycling`,
-- `zru` R:896866): deviation row 174.
--
--   agent_split.open(id, lead, add)   `id` (an agent's chat) opened beside
--                                      `lead` (its lead's chat)

local route = require("@app/screens/shell/route")
local split = require("@app/screens/shell/split")
local sessions = require("@account/sessions")

local M = {}

-- Whether `id` is one of `lead`'s agents' chats (`child_kind` "agent"), or
-- one of a mission orchestrator's workers' ("worker", B24d's Ctrl+click).
local function agent_of(id: string, lead: string): boolean
	for _, c in sessions.children(lead) do
		if c.id == id then
			return c.child_kind == "agent" or c.child_kind == "worker"
		end
	end
	return false
end

function M.open(id: string, lead: string, add: boolean)
	local focused = split.focused:peek()
	local members = split.members:peek()
	if #members == 0 and focused then
		members = { focused }
	end
	if table.find(members, id) then
		split.focus(id)
		return
	end
	-- The lead not on show (nor one of its agents): the agent alone.
	local here = table.find(members, lead) ~= nil
	local panes: { string } = {}
	for _, m in members do
		if m ~= lead and agent_of(m, lead) then
			table.insert(panes, m)
		end
	end
	if not here and #panes == 0 then
		route.open_session(id)
		return
	end
	-- The pane to swap: the focused agent's, else the last agent's.
	local old = if focused and table.find(panes, focused) then focused else panes[#panes]
	if old and not add then
		-- (Taken out once the split has the new one: its computeds catch up
		-- with the drop only after this.)
		split.drop(id, old, "right", true)
		ui.after(0, function()
			split.close(old)
		end)
	elseif split.can_take(id) then
		split.drop(id, old or lead, "right", true)
	else
		route.open_session(id)
	end
end

return M
