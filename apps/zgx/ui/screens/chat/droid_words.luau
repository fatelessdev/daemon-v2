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
--   droid_words.hold(chat)          while a lead's workstream sets up or
--                                   failed to (`chat.droid_launches`, the
--                                   Droid plugin's launches), why nothing
--                                   can be sent: hook C1, Factory's `Cve`
--                                   R:878923 and placeholders R:880236;
--                                   in a mission's chat, Factory's lock
--                                   (`dYd` R:864261: the orchestrator's
--                                   while it runs, a worker's once done),
--                                   from `chat.droid_locks`, set by the
--                                   plugin's mission watch (mission_bridge.rs)

local sessions = require("@account/sessions")

local M = {}

local leads = ui.shared("chat.droid_leads", {} :: { string })
local launches = ui.shared("chat.droid_launches", {} :: { [string]: any })
local locks = ui.shared("chat.droid_locks", {} :: { [string]: string })

local function launch(chat: string?): any
	if chat == nil then
		return nil
	end
	local now = launches:get()
	return if type(now) == "table" then now[chat] else nil
end

function M.hold(chat: string?): string?
	if launch(chat) then
		return ui.t("chat.composer.droid_launch_hold"):get()
	end
	local now = locks:get()
	local why = if chat ~= nil and type(now) == "table" then now[chat] else nil
	return if type(why) == "string" then why else nil
end

function M.placeholder(chat: string?): string?
	if chat == nil then
		return nil
	end
	local l = launch(chat)
	if l then
		return if type(l.failed) == "string" then "chat.composer.droid_launch_failed" else "chat.composer.droid_launching"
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
