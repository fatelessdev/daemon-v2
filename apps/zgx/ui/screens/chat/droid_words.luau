-- Daemon: the message box's words in a Droid workstream (hook H4, findings
-- 5.22): "Message this agent…" in an agent's chat (a child chat of kind
-- "agent"), "Message the orchestrator…" in a lead's (`chat.droid_leads`,
-- the Droid plugin's lead chats, set by its bridge as it publishes), as
-- Factory's composer words them (`missionComposer.agentPlaceholder`
-- R:910653, `leadPlaceholder` R:907660; GPUI harness/children.rs
-- `placeholder`).
--
--   droid_words.placeholder(chat)   the locale key for `chat`, or nil for
--                                   the chat page's own

local sessions = require("@account/sessions")

local M = {}

local leads = ui.shared("chat.droid_leads", {} :: { string })

function M.placeholder(chat: string?): string?
	if chat == nil then
		return nil
	end
	for _, list in (sessions.now:get().children or {}) :: any do
		for _, c in list do
			if c.id == chat then
				return if c.child_kind == "agent" then "chat.composer.droid_agent" else nil
			end
		end
	end
	return if table.find(leads:get(), chat) then "chat.composer.droid_lead" else nil
end

return M
