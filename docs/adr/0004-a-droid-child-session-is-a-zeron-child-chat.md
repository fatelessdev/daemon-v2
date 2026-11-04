# A Droid child session is a Zeron child chat

Every Droid session opens on Zeron's own chat page. That covers a workstream agent, a subagent and a mission worker as much as a lead or a plain chat. A **child** (an agent, a subagent, a worker) is a Zeron **child chat**: `parent_chat_id` names its parent's chat, `child_kind` says what it is (`agent`, `subagent`, `worker`; Zeron's `side` and `subagent` stay as they are), and `harness_session_id` binds it to its session on Droid's daemon. The child chat is made the first time it is opened (the engine's `OpenDroidChild`, idempotent on the session id) and lives on as an ordinary chat. Its transcript is its session, read live from the daemon as any Droid chat's is (`engine/droid_transcript.rs`). Its composer sends to its own session through the same driver path as any Droid chat (`daemon.add_user_message` on its id). Its questions and permission requests, tagged with its session id, render in its own composer. Zeron already keeps children out of the main sidebar (`Chat::is_top_level`), as Factory gives agents and subagents no rows of their own (`sYt`, R:200064).

So the child views and their special paths go: the workstream agent mode of the lead's chat (`MissionV2View::agent`, its footer banner, `AgentTarget` and `MissionCommand::MessageWorker`), the mission worker column override (`MissionWorkerView` and its doc), and the read-only subagent tab. What tells sessions apart is the titlebar's identity (a breadcrumb up `parent_chat_id`, a status chip, a `···` menu) and the kind-specific panels a chat's kind brings: the Agents tab for a lead, Mission Control for an orchestrator, a locked composer for a worker while its mission runs.

Decided with the user in the grilling (`references/ui-map/brief.md` §1-§2): "the fault was never the chat page; it was making children a mode inside the lead's chat." Factory's structure agrees: one page component renders every session kind (`o7e`, R:908996), and its requests are tagged by session id (`references/re/factory-re/notes/10-daemon-plumbing.md`).

## Considered options

- **A separate harness session page** next to Zeron's chat page: free to look different, but a second transcript, composer and question path to keep at parity. That is the class of bug the child viewers had, where each one missed something.
- **Virtual sessions** (`droid-session:{id}`, no chat record), with the chat page taught to render a session id: no chat rows are made, but every chat-keyed piece (composer drafts, runs, queue, cards, the titlebar, navigation history, split panes) would need a second key. Zeron's child chats already are that key.
- **Keep routing through the lead's run** (`MessageWorker`) and only restyle: the composer would still talk to the lead, the agent's own questions would still come in through the lead, and a worker would have no composer. Rejected by the brief (rank 37 reopened).

## Consequences

- A child chat exists only once you open the child; rosters, the Subagents tab and the mission sidebar list children from Droid's daemon, as now, and map a session to its chat when one exists.
- `ChildKind` gains `agent` and `worker` (a small upstream edit in `crates/proto`). Older builds read the new kinds as `None`, which the field already tolerates.
- Split panes (brief §2) and the Inbox (§9) key on chat ids like everything else.
