import { ConnectionFailureReason } from '@factory/daemon-sdk';
import { JsonRpcInternalErrorReason } from '@factory/droid-sdk-core/protocol/shared';
import { MetaError } from '@factory/logging/errors';
import { assertNever } from '@factory/utils/errors';

import { CHAT_THREAD_ID_SOURCES } from '@/services/mission-v2/constants';
import {
  MissionMachineUnavailableReason,
  MissionMessageDeliveryFailureReason,
} from '@/services/mission-v2/enums';
import type { MissionRosterFound } from '@/services/mission-v2/types';

/**
 * A roster listing that failed after it found its sources, which it reports
 * with the failure: its owner relists on a timer only for a roster the
 * backend serves, which pushes nothing.
 */
export class MissionRosterListingError extends MetaError {
  constructor(
    readonly found: MissionRosterFound,
    cause: unknown
  ) {
    super('Mission roster listing failed', { cause });
    Object.setPrototypeOf(this, MissionRosterListingError.prototype);
  }
}

/**
 * A mission tool failure with feedback for the model. User-chosen labels stay
 * in `toolMessage`, out of the telemetry error message and metadata; the tool
 * boundary renders `toolMessage` instead of the static error.
 */
export abstract class MissionToolError extends MetaError {
  abstract readonly toolMessage: string;
}

/**
 * A mission target the tool call can't reach: unknown, removed, a machine
 * whose computer can't run agents, or an agent whose computer was deleted.
 */
export class MissionTargetError extends MissionToolError {
  private constructor(
    message: string,
    metadata: { reason: string; count?: number; cause?: unknown },
    readonly toolMessage: string
  ) {
    super(message, metadata);
    Object.setPrototypeOf(this, MissionTargetError.prototype);
  }

  static unknown(
    target: 'agent' | 'machine',
    knownTargets: readonly string[],
    /** Several agents' session ids match a shortened or mistyped one. */
    { ambiguous = false }: { ambiguous?: boolean } = {}
  ): MissionTargetError {
    const known = knownTargets.join(', ') || '(none)';
    return new MissionTargetError(
      'Unknown mission target',
      {
        reason:
          target === 'machine'
            ? 'unknown_machine_label'
            : ambiguous
              ? 'ambiguous_agent'
              : MissionMessageDeliveryFailureReason.UnknownAgent,
        count: knownTargets.length,
      },
      target === 'machine'
        ? `No workstream machine matches the target. Valid targets: ${known}. Omit target to use the default machine from the workstream brief.`
        : ambiguous
          ? `More than one agent in this workstream has a session id like that. Known agents: ${known}. Pass the full session id.`
          : `No agent in this workstream has that session id. Known agents: ${known}. Use ListAgents for session ids.`
    );
  }

  /** The target names a machine the workstream has removed. */
  static removedMachine(
    removedLabel: string,
    currentTargets: readonly string[]
  ): MissionTargetError {
    const known = currentTargets.join(', ') || '(none)';
    return new MissionTargetError(
      'Mission machine was removed',
      { reason: 'removed_machine_label', count: currentTargets.length },
      `Workstream machine "${removedLabel}" was removed. Current machines: ${known}. Choose a current machine instead.`
    );
  }

  /**
   * The target names a listed machine whose computer can't run agents, which
   * the user can fix or remove; the reason says which.
   */
  static unavailableMachine({
    label,
    reason,
    otherTargets,
    cause,
  }: {
    label: string;
    reason: MissionMachineUnavailableReason;
    otherTargets: readonly string[];
    cause: unknown;
  }): MissionTargetError {
    const others = otherTargets.join(', ') || '(none)';
    const remedy = `remove "${label}" in the workstream's Machines settings`;
    let why: string;
    switch (reason) {
      case MissionMachineUnavailableReason.Deleted:
        why = `its computer was deleted. Tell the user, who can ${remedy}`;
        break;
      case MissionMachineUnavailableReason.MissingRelayUrl:
        why = `Factory has no address to reach its computer by. Tell the user, who can check the computer in Settings › Computers or ${remedy}`;
        break;
      case MissionMachineUnavailableReason.ProvisioningFailed:
        why = `its computer failed to provision. Tell the user, who can check the computer in Settings › Computers or ${remedy}`;
        break;
      default:
        why = assertNever(reason);
    }
    return new MissionTargetError(
      'Mission machine is unavailable',
      { reason, count: otherTargets.length, cause },
      `Workstream machine "${label}" can't run agents: ${why}. Other machines: ${others}.`
    );
  }

  /** The agent's computer was deleted, so no machine is left to run it. */
  static agentComputerDeleted(): MissionTargetError {
    return new MissionTargetError(
      'Archived mission target',
      { reason: MissionMessageDeliveryFailureReason.AgentComputerDeleted },
      "This agent's computer was deleted, so the agent is gone and takes no more messages or interrupts. Spawn a replacement with SpawnAgent, giving it the work this agent owned."
    );
  }
}

/**
 * `getMissionComputer`'s refusal of a computer agents can't run on, with the
 * reason, which spawn and delivery metrics key on.
 */
export class MissionComputerUnavailableError extends MetaError {
  constructor(
    readonly reason: MissionMachineUnavailableReason,
    { computerId, message }: { computerId: string; message: string }
  ) {
    super(message, { computerId, reason });
    Object.setPrototypeOf(this, MissionComputerUnavailableError.prototype);
  }
}

/**
 * A call the caller may not make as sent, such as a taskId from an agent. The
 * tool boundary reports it as an invalid request rather than a failed call.
 */
export class MissionToolInputError extends MissionToolError {
  private constructor(
    message: string,
    metadata: { reason: string; missionId?: string; cause?: unknown },
    readonly toolMessage: string
  ) {
    super(message, metadata);
    Object.setPrototypeOf(this, MissionToolInputError.prototype);
  }

  /** An agent, or a session whose stored workstream tasks value is off. */
  static taskIdUnavailable(missionId?: string): MissionToolInputError {
    const message = 'taskId is not available in this session.';
    return new MissionToolInputError(
      message,
      { reason: 'task_id_unavailable', missionId },
      message
    );
  }

  /** SpawnAgent without a taskId while a task is required. */
  static taskIdRequired(missionId: string): MissionToolInputError {
    return new MissionToolInputError(
      'taskId is required to spawn an agent.',
      { reason: 'task_id_required', missionId },
      'taskId is required. Create a task with CreateTask first, then pass its id as taskId.'
    );
  }

  /** A hand-off `taskId` that names no task, while a SpawnAgent task is required. */
  static taskNotFound(
    missionId: string,
    taskId: string,
    cause: unknown
  ): MissionToolInputError {
    return new MissionToolInputError(
      'The taskId names no task in this workstream.',
      { reason: 'task_not_found', missionId, cause },
      `Task ${taskId} not found in this workstream. Create a task with CreateTask first, then pass its id as taskId, or find the id with ListTasks.`
    );
  }

  /** A RequestAttention target that isn't a document:// URI of a shared-folder path. */
  static unsupportedAttentionTarget(): MissionToolInputError {
    return new MissionToolInputError(
      'Unsupported attention target',
      { reason: 'unsupported_attention_target' },
      'target must be a document:// URI naming a file in the shared folder by its path, such as document://specs/plan.md or document://specs/plan.md#data-migration.'
    );
  }

  /** A RequestAttention threadId that names no thread or message of the chat. */
  static unknownAttentionThread(threadId: string): MissionToolInputError {
    return new MissionToolInputError(
      'Attention request names no message of the chat',
      { reason: 'unknown_thread' },
      `${threadId} is not a thread or a message in this chat. Set threadId to ${CHAT_THREAD_ID_SOURCES}; omit it to make the request outside any thread.`
    );
  }

  /** No file at the path a RequestAttention target names. */
  static attentionDocumentNotFound(path: string): MissionToolInputError {
    return new MissionToolInputError(
      'No document at the attention target',
      { reason: 'attention_document_not_found' },
      `There is no file at ${path} in the shared folder. Write the file first, or check its path.`
    );
  }

  /** A local shared-folder file that changed while RequestAttention read it. */
  static attentionDocumentChanged(path: string): MissionToolInputError {
    return new MissionToolInputError(
      'Attention target changed while being read',
      { reason: 'attention_document_changed' },
      `${path} changed while it was being read. Try RequestAttention again.`
    );
  }

  /** A local shared-folder file bigger than a shared doc may be. */
  static attentionDocumentTooLarge(
    path: string,
    maxBytes: number
  ): MissionToolInputError {
    return new MissionToolInputError(
      'Attention target is too large',
      { reason: 'attention_document_too_large' },
      `${path} is larger than ${maxBytes / 1024} KiB, the most a shared doc can be. Split it into smaller docs, or name the file in your reply instead.`
    );
  }
}

/**
 * A mission computer refused work because its host resources were exhausted.
 */
export class MissionHostResourcesExhaustedError extends MissionToolError {
  readonly toolMessage: string;

  constructor(
    /** The computer, with the phrase that names it to the model. */
    computer: { id: string | undefined; description: string },
    {
      cause,
      sessionId,
      canTargetAnotherMachine,
      messageTool,
    }: {
      cause: unknown;
      sessionId?: string;
      canTargetAnotherMachine: boolean;
      /** The tool the spawner gives an existing agent more work with. */
      messageTool: 'SendMessage' | 'MessageSession';
    }
  ) {
    super('Mission agent computer ran out of host resources', {
      reason: JsonRpcInternalErrorReason.HostResourcesExhausted,
      computerId: computer.id,
      sessionId,
      cause,
    });
    Object.setPrototypeOf(this, MissionHostResourcesExhaustedError.prototype);
    const failure = `(${JsonRpcInternalErrorReason.HostResourcesExhausted}): ${computer.description} ran out of disk space, memory, or another host resource.`;
    this.toolMessage = sessionId
      ? `Agent session ${sessionId} was created but its opening prompt was not delivered ${failure} Free resources on that computer, then use ${messageTool}({ sessionId: "${sessionId}", message }) instead of spawning again.`
      : `The agent was not started ${failure} Free resources on that computer${canTargetAnotherMachine ? ', or target another machine,' : ''} before spawning again.`;
  }
}

/**
 * The server listed work without the `watching` filter, as a server that
 * predates it does, so the page would hold sessions that aren't watched.
 */
export class UnsupportedWorkFilterError extends MissionToolError {
  readonly toolMessage =
    "This server can't list only the sessions you're watching. List work without watching instead.";

  constructor() {
    super('Server did not apply the watching work filter', {
      reason: 'unsupported_work_filter',
    });
    Object.setPrototypeOf(this, UnsupportedWorkFilterError.prototype);
  }
}

/** An AnswerPrompt answer the top-level session may not give. */
export class PromptAnswerRefusedError extends MissionToolError {
  private constructor(
    message: string,
    metadata: { sessionId: string; reason: string },
    readonly toolMessage: string
  ) {
    super(message, metadata);
    Object.setPrototypeOf(this, PromptAnswerRefusedError.prototype);
  }

  /**
   * An approval only a person may give: a high-impact tool call, or a prompt
   * that overrides a safeguard.
   */
  static needsPerson(session: {
    sessionId: string;
    title?: string | null;
  }): PromptAnswerRefusedError {
    const name = session.title
      ? `"${session.title}"`
      : `session ${session.sessionId}`;
    return new PromptAnswerRefusedError(
      'Prompt needs a person to approve it',
      { sessionId: session.sessionId, reason: 'person_approval_required' },
      `AnswerPrompt can't approve a high-impact tool call or a safeguard override. Tell the user to approve it in ${name}.`
    );
  }

  /**
   * No readable pending prompt has the requestId, so what an approval would
   * let run is unknown.
   */
  static unreadable(sessionId: string): PromptAnswerRefusedError {
    return new PromptAnswerRefusedError(
      'Prompt to approve is not readable',
      { sessionId, reason: 'prompt_unreadable' },
      'The session has no pending prompt with that requestId that this client can read, so it was not answered. Someone may have answered it already; read the session with ViewSession for its pending prompts.'
    );
  }

  /** An option that sets the session's autonomy for the rest of its run. */
  static changesAutonomy(session: {
    sessionId: string;
    title?: string | null;
  }): PromptAnswerRefusedError {
    const name = session.title
      ? `"${session.title}"`
      : `session ${session.sessionId}`;
    return new PromptAnswerRefusedError(
      'Prompt answer would change autonomy',
      { sessionId: session.sessionId, reason: 'autonomy_change' },
      `AnswerPrompt can't pick an option that changes a session's autonomy. Answer with proceed_once, or tell the user to choose it in ${name}.`
    );
  }

  /** Answers by index to questions the pending prompt doesn't ask. */
  static unknownQuestions(
    sessionId: string,
    indexes: readonly number[]
  ): PromptAnswerRefusedError {
    return new PromptAnswerRefusedError(
      'Prompt answer names unknown questions',
      { sessionId, reason: 'unknown_question' },
      `The pending prompt has no question with index ${indexes.join(', ')}. Answer each question by the index ViewSession lists.`
    );
  }
}

/**
 * The server refused to launch an environment machine's computer at the
 * machine's stored size. Nothing is launched at another size: the stored size
 * is what the user chose, so they clear or change it.
 */
export class MissionMachineSizeRefused extends MissionToolError {
  readonly toolMessage: string;

  constructor({
    machineLabel,
    size,
    code,
    detail,
    cause,
  }: {
    machineLabel: string;
    /** The size as the user reads it. */
    size: string;
    /** The server's public `computer_size_*` code. */
    code: string;
    detail: string | undefined;
    cause: unknown;
  }) {
    super('Mission machine computer size was refused', { reason: code, cause });
    Object.setPrototypeOf(this, MissionMachineSizeRefused.prototype);
    // The server's sentence is quoted as written.
    const reason = detail ? ` ${detail}` : '';
    this.toolMessage = `${machineLabel} can't launch at ${size} (${code}).${reason} Clear ${machineLabel}'s size in the Machines settings, or spawn the agent on another machine.`;
  }
}

/**
 * A Remote Control computer whose connect attempt ended classified as
 * offline: the relay reported nothing connected as that computer, or the
 * attempt ran out of retries without a clearer cause.
 */
export class MissionComputerNotConnectedError extends MissionToolError {
  readonly toolMessage: string;

  constructor(
    /** The computer, with the phrase that names it to the model. */
    computer: { id: string | undefined; description: string },
    { cause, machineLabel }: { cause: unknown; machineLabel: string }
  ) {
    super('Mission agent computer is not connected', {
      reason: ConnectionFailureReason.ComputerOffline,
      computerId: computer.id,
      cause,
    });
    Object.setPrototypeOf(this, MissionComputerNotConnectedError.prototype);
    this.toolMessage = `The agent was not started: workstream machine "${machineLabel}" is ${computer.description}, which is not connected to Factory right now. Open Factory on that computer and check that Remote Control is on, or target another machine, before spawning again.`;
  }
}

/**
 * A spawn that failed before its session was requested, and whose computer
 * was not confirmed deleted. It keeps the failure's reason, and its
 * `toolMessage` adds `notice`, which says the computer may still be running.
 */
export class MissionAgentComputerUndeletedError extends MissionToolError {
  readonly toolMessage: string;

  constructor({
    computerId,
    failure,
    notice,
    cause,
  }: {
    computerId: string;
    /** The failure as the model would otherwise read it. */
    failure: string;
    notice: string;
    cause: unknown;
  }) {
    const reason =
      cause instanceof MetaError && typeof cause.metadata?.reason === 'string'
        ? cause.metadata.reason
        : undefined;
    super('Mission agent spawn failed and its computer was not deleted', {
      ...(reason !== undefined && { reason }),
      computerId,
      cause,
    });
    Object.setPrototypeOf(this, MissionAgentComputerUndeletedError.prototype);
    this.toolMessage = `${failure.replace(/[.\s]+$/, '')}. ${notice}`;
  }
}
