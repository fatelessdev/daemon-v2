export enum MissionStorageMode {
  PremOrSyncOn = 'prem-or-sync-on',
  SyncOffSingleMachine = 'sync-off-single-machine',
  SyncOffMultiMachine = 'sync-off-multi-machine',
}

/** What a mission agent publishes after its own turn or its Task children change. */
export enum MissionAgentChildStatusAction {
  None = 'none',
  /** Publish Running for the children, dropping the agent's own prompts. */
  PublishRunning = 'publish-running',
  /** Publish Idle: the last child stopped after the agent's own turn ended. */
  PublishIdle = 'publish-idle',
  /** Post the attention again: a child's permission wait began or ended. */
  RepostAttention = 'repost-attention',
}

/**
 * What an automation run tells the daemon after its own turn ends or its Task
 * children change.
 */
export enum DaemonWorkingStateAction {
  None = 'none',
  /** Report ExecutingTool: the children keep the run's Idle from the daemon. */
  ReportExecutingTool = 'report-executing-tool',
  /** Report the Idle held for the children: the last one settled. */
  ReportIdle = 'report-idle',
}

/** Why an automation run reported the Idle its Task children had held from the daemon. */
export enum DaemonIdleReleaseReason {
  /** No direct child runs and no completion or Script result is owed. */
  SubagentsSettled = 'subagents-settled',
  /** The host is closing or exiting, whatever the children still do. */
  HostClosing = 'host-closing',
  /** Another session became current and this one's state is dropped. */
  SessionSwitch = 'session-switch',
}

/** Why the mission roster made a logged backend or daemon call. */
export enum MissionRosterCallReason {
  /** A view opened, or moved to another mission. */
  Open = 'open',
  /** The relist timer. */
  Poll = 'poll',
  /** A lead's tool that changes its agents returned. */
  ToolResult = 'tool-result',
  /** An agent the lead started, which no listing has placed yet. */
  Wake = 'wake',
  /** A mission session started or ended a turn. */
  TurnChange = 'turn-change',
  /** A daemon listed a session of the mission the view hasn't listed. */
  Discovery = 'discovery',
  /** The screen moved to a session listed by another machine. */
  Move = 'move',
  /** The user asked. */
  Request = 'request',
  /** A PRs tab opened. */
  PullRequests = 'pull-requests',
  /** An idle or waiting session's latest reply. */
  IdlePreview = 'idle-preview',
  /** A working session's latest step, as an open view starts showing it. */
  WorkingPreview = 'working-preview',
  /** A working session saved a step and runs its tools. */
  StepPreview = 'step-preview',
  /** A working session saved no step a view heard of for a while. */
  SafetyPreview = 'safety-preview',
  /** A listed session's folder. */
  Folder = 'folder',
}
/** How a session became a mission's orchestrator; `triggerSource` on mission_v2_started_count. */
export enum MissionV2StartTrigger {
  NewSession = 'new_session',
}

/**
 * The machines a mission's agents may run on beyond the orchestrator's;
 * `executionLocation` on mission_v2_started_count.
 */
export enum MissionAgentMachineKinds {
  /** Only the orchestrator's machine. */
  Local = 'local',
  Computer = 'computer',
  Template = 'template',
  /** Both existing computers and templates. */
  Mixed = 'mixed',
}

/** How a mission tool call ended; `outcome` on the spawn and delivery metrics. */
export enum MissionToolOutcome {
  Success = 'success',
  Failure = 'failure',
  Aborted = 'aborted',
}

/** A SpawnAgent step, in order; `phase` on the spawn metrics. */
export enum MissionAgentSpawnPhase {
  /** Target lookup and the settings, privacy and host identity reads. */
  Resolve = 'resolve',
  /** Provisioning a template's computer, or reading an existing computer. */
  Provision = 'provision',
  PrepareSpace = 'prepare_space',
  Connect = 'connect',
  SessionInit = 'session_init',
  OpeningPrompt = 'opening_prompt',
  /** The whole spawn: a duration row only, never where a spawn stopped. */
  Total = 'total',
}

/** Why a SpawnAgent failed; `errorType` on the spawn metrics. */
export enum MissionAgentSpawnFailureReason {
  /** The model named no configured machine, or the mission has none. */
  InvalidTarget = 'invalid_target',
  /** A multi-machine mission whose orchestrator machine has no computer id. */
  OrchestratorUnroutable = 'orchestrator_unroutable',
  /** The existing computer is gone, unreachable, or failed provisioning. */
  ComputerUnusable = 'computer_unusable',
  ProvisionFailed = 'provision_failed',
  ProvisionTimeout = 'provision_timeout',
  ConnectFailed = 'connect_failed',
  SessionInitFailed = 'session_init_failed',
  /** The agent session exists but its opening prompt was not delivered. */
  OpeningPromptUndelivered = 'opening_prompt_undelivered',
  /** The model named a listener the mission does not have, or listeners are off. */
  InvalidListener = 'invalid_listener',
  /** The mission's shared space, which holds its listeners, was not ready. */
  SpaceUnavailable = 'space_unavailable',
  Unknown = 'unknown',
}

/**
 * Why a SendMessage or InterruptAgent failed; `errorType` on the delivery
 * metrics. The routing values are the reasons mission routing errors carry,
 * so an error that names one passes it through unchanged.
 */
export enum MissionMessageDeliveryFailureReason {
  UnknownAgent = 'unknown_agent',
  AgentResolutionUnavailable = 'agent_resolution_unavailable',
  Forbidden = 'forbidden',
  AgentPlacementUnavailable = 'agent_placement_unavailable',
  AgentComputerUnusable = 'agent_computer_unusable',
  AgentUnreachable = 'agent_unreachable',
  /** The connection closed or timed out; the message may have landed. */
  DeliveryUncertain = 'delivery_uncertain',
  /** The call addressed the calling session itself. */
  InvalidRecipient = 'invalid_recipient',
  Unknown = 'unknown',
}
