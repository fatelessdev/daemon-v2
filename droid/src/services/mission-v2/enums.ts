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
  /** A transcript Workstream Control shows from Cloud Sync's copy. */
  SyncedTranscript = 'synced-transcript',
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

/** Where the organization lets a new workstream's shared folder live. */
export enum MissionSharedFolderAccess {
  /** On Factory's servers, which agents on any machine reach. */
  Allowed = 'allowed',
  /** Only on the orchestrator's machine, so every agent runs there. */
  Refused = 'refused',
  /** Unknown: the organization's settings could not be read. */
  Unreadable = 'unreadable',
}

/** What ArchiveAgent finds of an agent's machine before reaching its daemon. */
export enum MissionAgentMachineReach {
  /** The computer no longer exists or never finished provisioning. */
  Gone = 'gone',
  /** Its provider last reported it not running, so nothing runs there. */
  Stopped = 'stopped',
  Reachable = 'reachable',
}

/** What an interrupt for a machine removal found on the agent's machine. */
export enum MissionRemovalInterrupt {
  Interrupted = 'interrupted',
  Idle = 'idle',
  /** No daemon can run the agent any more. */
  Gone = 'gone',
  /** Its computer is stopped, so nothing runs there. */
  Stopped = 'stopped',
  /** Its daemon isn't on the relay, so what runs there can't be read. */
  Unreachable = 'unreachable',
}

/** An effect a machine removal has on an agent, suspended separately. */
export enum MissionRemovalAction {
  Interrupt = 'interrupt',
  Archive = 'archive',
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
  /**
   * Setting up the shared folder, and the placement checks that wait for it,
   * so a refusal of the target can end a spawn here.
   */
  PrepareSpace = 'prepare_space',
  /** Provisioning a template's computer, or reading an existing computer. */
  Provision = 'provision',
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
  /** A task was required and the call named none. */
  TaskRequired = 'task_required',
  /** The `taskId` names no task in the workstream. */
  TaskNotFound = 'task_not_found',
  Unknown = 'unknown',
}

/**
 * What SpawnAgent asks of `taskId`: absent while workstream tasks are off,
 * required while `workstream_spawn_requires_task` is on and the workstream
 * can hold tasks, and optional otherwise.
 */
export enum SpawnAgentTaskIdMode {
  Off = 'off',
  Optional = 'optional',
  Required = 'required',
}

/**
 * Why a computer can't run agents, as `getMissionComputer` refuses it and a
 * fresh environment computer fails. Spawn and delivery metrics key on the
 * values, and SpawnAgent words its error for the model from them. The
 * Machines dialog names its reasons the same way.
 */
export enum MissionMachineUnavailableReason {
  /** The computer no longer exists. */
  Deleted = 'unknown_computer',
  /** Its record has no relay URL to reach it by. */
  MissingRelayUrl = 'missing_relay_url',
  /** Its provisioning failed. */
  ProvisioningFailed = 'computer_provisioning_failed',
}

/**
 * Why a SendMessage or InterruptAgent failed; `errorType` on the delivery
 * metrics. The routing values are the reasons mission routing errors carry,
 * so an error that names one passes it through unchanged.
 */
export enum MissionMessageDeliveryFailureReason {
  UnknownAgent = 'unknown_agent',
  /** The agent was archived because its computer was deleted, so nothing can restore it. */
  AgentComputerDeleted = 'agent_computer_deleted',
  AgentResolutionUnavailable = 'agent_resolution_unavailable',
  Forbidden = 'forbidden',
  AgentPlacementUnavailable = 'agent_placement_unavailable',
  AgentComputerUnusable = 'agent_computer_unusable',
  AgentUnreachable = 'agent_unreachable',
  /** The connection closed or timed out; the message may have landed. */
  DeliveryUncertain = 'delivery_uncertain',
  /** The call addressed the calling session itself. */
  InvalidRecipient = 'invalid_recipient',
  /** The agent's machine was removed from the workstream, so SendMessage refuses it by policy. */
  AgentMachineRemoved = 'agent_machine_removed',
  Unknown = 'unknown',
}
