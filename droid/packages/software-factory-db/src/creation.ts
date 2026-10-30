import { v5 as uuidv5 } from 'uuid';

import {
  SOFTWARE_FACTORY_CREATION_EVENT_TITLE,
  SOFTWARE_FACTORY_CREATION_MAX_REVISIONS,
  SOFTWARE_FACTORY_CREATION_STEPS,
  SoftwareFactoryCreationProgressInputSchema,
  SoftwareFactoryCreationProgressSchema,
  SoftwareFactoryCreationScopeSchema,
  SoftwareFactoryCreationStage,
  SoftwareFactoryCreationStatus,
  SoftwareFactoryCreationOutcome,
  SoftwareFactoryCreationStep,
  SoftwareFactoryWorkstreamStage,
} from '@factory/common/api/software-factory';
import { canonicalJsonStringify, parseJsonValue } from '@factory/utils/json';

import { CREATION_STAGE_TARGETS } from './constants';
import { SoftwareFactoryStoreErrorCode } from './enums';
import { SoftwareFactoryStoreError } from './errors';

import type {
  SoftwareFactoryCreationJournal,
  SoftwareFactoryCreationProgress,
  SoftwareFactoryCreationProgressInput,
  SoftwareFactoryCreationScope,
  SoftwareFactoryEvent,
} from '@factory/common/api/software-factory';

/**
 * Steps a stage report passes over without recording them. Their outputs are
 * reviewed together at the Specification gate, and autonomy is chosen inside
 * the Activation gate.
 */
const SOFTWARE_FACTORY_CREATION_SKIPPABLE_STEPS: ReadonlySet<SoftwareFactoryCreationStep> =
  new Set([
    SoftwareFactoryCreationStep.Signals,
    SoftwareFactoryCreationStep.Changes,
    SoftwareFactoryCreationStep.Implementation,
    SoftwareFactoryCreationStep.Steward,
    SoftwareFactoryCreationStep.Dashboard,
    SoftwareFactoryCreationStep.Autonomy,
  ]);

/** Stable slots make concurrent appends contend on the event primary key. */
export function creationEventIds(
  scope: SoftwareFactoryCreationScope
): string[] {
  SoftwareFactoryCreationScopeSchema.parse({
    workstreamId: scope.workstreamId,
    requestId: scope.requestId,
    sessionId: scope.sessionId,
  });
  return Array.from(
    { length: SOFTWARE_FACTORY_CREATION_MAX_REVISIONS },
    (_, index) =>
      uuidv5(`creation:${scope.sessionId}:${index + 1}`, scope.workstreamId)
  );
}

type CreationCheckpoint = Omit<
  SoftwareFactoryCreationProgressInput,
  'workstreamId' | 'requestId' | 'sessionId' | 'expectedRevision'
>;

const CREATION_STEP_DONE_MESSAGES: Partial<
  Record<SoftwareFactoryCreationStep, string>
> = {
  [SoftwareFactoryCreationStep.Integrations]: 'Proposal approved',
  [SoftwareFactoryCreationStep.Intake]: 'Intake test run finished',
  [SoftwareFactoryCreationStep.Triage]: 'Triage test run finished',
  [SoftwareFactoryCreationStep.Worker]: 'Investigation test run finished',
  [SoftwareFactoryCreationStep.Specification]: 'Test run approved',
};

/**
 * Plans the checkpoints that move the journal to a reported stage, so the
 * creation skill reports one word per stage instead of authoring the journal.
 * Reaching a stage completes the stage before it. The journal is display-only,
 * so out-of-order reports are recorded rather than rejected.
 */
export function planCreationStage({
  previous,
  stage,
  failed,
  setupNodes,
  artifacts = [],
  specification,
}: {
  previous: SoftwareFactoryCreationProgress | undefined;
  stage: SoftwareFactoryCreationStage;
  failed?: string;
  setupNodes: readonly ('intake' | 'triage' | 'worker' | 'steward')[];
  artifacts?: CreationCheckpoint['artifacts'];
  specification?: string;
}): CreationCheckpoint[] {
  const target = CREATION_STAGE_TARGETS[stage];
  const targetIndex = SOFTWARE_FACTORY_CREATION_STEPS.indexOf(target.step);
  const planned: CreationCheckpoint[] = [];
  let current: Pick<CreationCheckpoint, 'step' | 'status'> | undefined =
    previous;

  if (!current) {
    // The proposal card was approved before the draft existed.
    const checkpoint: CreationCheckpoint = {
      step: SoftwareFactoryCreationStep.Integrations,
      status: SoftwareFactoryCreationStatus.Complete,
      message: 'Proposal approved',
      artifacts: [],
    };
    planned.push(
      {
        step: SoftwareFactoryCreationStep.Integrations,
        status: SoftwareFactoryCreationStatus.AwaitingConfirmation,
        message: 'Proposal ready for review',
        artifacts: [],
      },
      checkpoint
    );
    current = checkpoint;
  }

  const currentIndex = SOFTWARE_FACTORY_CREATION_STEPS.indexOf(current.step);
  const failure = (step: SoftwareFactoryCreationStep): CreationCheckpoint => ({
    step,
    status: SoftwareFactoryCreationStatus.Error,
    outcome: SoftwareFactoryCreationOutcome.Blocked,
    message: failed ?? 'Setup failed',
    artifacts: [],
  });
  // A repeated or late report never rewinds the journal.
  const alreadyReached =
    currentIndex > targetIndex ||
    (currentIndex === targetIndex &&
      (current.status === SoftwareFactoryCreationStatus.Complete ||
        current.status === target.status ||
        (target.status === SoftwareFactoryCreationStatus.Building &&
          current.status === SoftwareFactoryCreationStatus.Running)));
  if (alreadyReached) {
    // Rerunning a test-run step and reporting its stage again refreshes the
    // cards; an unchanged report stays a no-op.
    const refreshed =
      failed === undefined &&
      previous !== undefined &&
      previous.step === target.step &&
      previous.status === target.status &&
      (canonicalJsonStringify(previous.artifacts) !==
        canonicalJsonStringify(artifacts) ||
        previous.specification !== specification);
    if (refreshed) {
      return [
        {
          step: target.step,
          status: target.status,
          message: target.message,
          artifacts,
          ...(specification ? { specification } : {}),
        },
      ];
    }
    return failed === undefined ? planned : [...planned, failure(current.step)];
  }

  if (
    currentIndex < targetIndex &&
    current.status !== SoftwareFactoryCreationStatus.Complete
  ) {
    planned.push({
      step: current.step,
      status: SoftwareFactoryCreationStatus.Complete,
      message: CREATION_STEP_DONE_MESSAGES[current.step] ?? 'Step finished',
      artifacts: [],
    });
  }
  const unrecorded = SOFTWARE_FACTORY_CREATION_STEPS.slice(
    currentIndex + 1,
    targetIndex
  ).filter((step) => !SOFTWARE_FACTORY_CREATION_SKIPPABLE_STEPS.has(step));
  for (const step of unrecorded) {
    planned.push({
      step,
      status: SoftwareFactoryCreationStatus.Complete,
      message: CREATION_STEP_DONE_MESSAGES[step] ?? 'Step finished',
      artifacts: [],
    });
  }

  const setupState =
    stage === SoftwareFactoryCreationStage.Building ? 'building' : 'created';
  const setup =
    target.step === SoftwareFactoryCreationStep.Intake
      ? Object.fromEntries(setupNodes.map((node) => [node, setupState]))
      : undefined;
  planned.push(
    failed === undefined
      ? {
          step: target.step,
          status: target.status,
          message: target.message,
          artifacts,
          ...(specification ? { specification } : {}),
          ...(setup ? { setup } : {}),
        }
      : failure(target.step)
  );
  return planned;
}

/**
 * Builds the next display checkpoint. Only the revision is checked: the
 * journal is visual, so step order and creation session are not enforced.
 */
export function nextCreationProgress(
  previous: SoftwareFactoryCreationProgress | undefined,
  rawInput: SoftwareFactoryCreationProgressInput
): SoftwareFactoryCreationProgress {
  const { expectedRevision, ...input } =
    SoftwareFactoryCreationProgressInputSchema.parse(rawInput);
  const next: SoftwareFactoryCreationProgress = {
    ...input,
    ...(input.setup || previous?.setup
      ? { setup: { ...previous?.setup, ...input.setup } }
      : {}),
    ...((input.driUserId ?? previous?.driUserId)
      ? { driUserId: input.driUserId ?? previous?.driUserId }
      : {}),
    type: 'workstream_creation',
    version: 1,
    revision: expectedRevision + 1,
  };
  if (
    previous &&
    canonicalJsonStringify(previous) === canonicalJsonStringify(next)
  ) {
    return previous;
  }
  if ((previous?.revision ?? 0) !== expectedRevision) {
    throw new SoftwareFactoryStoreError(
      SoftwareFactoryStoreErrorCode.StaleCreationProgress,
      'Creation progress has changed. Read it again before continuing.'
    );
  }
  return next;
}

export function readCreationJournal(
  scope: SoftwareFactoryCreationScope,
  events: readonly SoftwareFactoryEvent[]
): SoftwareFactoryCreationJournal {
  const ids = creationEventIds(scope);
  const checkpoints = events
    .map((event) => {
      let value;
      try {
        value = parseJsonValue(event.detail ?? '');
      } catch (error) {
        throw new SoftwareFactoryStoreError(
          SoftwareFactoryStoreErrorCode.InvalidCreationProgress,
          'Creation progress could not be read. Reconnect before continuing.',
          { errorName: error instanceof Error ? error.name : 'InvalidJson' }
        );
      }
      const parsed = SoftwareFactoryCreationProgressSchema.safeParse(value);
      if (
        !parsed.success ||
        event.title !== SOFTWARE_FACTORY_CREATION_EVENT_TITLE ||
        event.stage !== SoftwareFactoryWorkstreamStage.System ||
        event.workstreamId !== scope.workstreamId ||
        event.id !== ids[parsed.data.revision - 1]
      ) {
        throw new SoftwareFactoryStoreError(
          SoftwareFactoryStoreErrorCode.InvalidCreationProgress,
          'Creation progress could not be read. Reconnect before continuing.'
        );
      }
      return {
        eventId: event.id,
        createdAt: event.createdAt,
        progress: parsed.data,
      };
    })
    .sort((left, right) => left.progress.revision - right.progress.revision);

  let previous: SoftwareFactoryCreationProgress | undefined;
  for (const [index, { progress: checkpoint }] of checkpoints.entries()) {
    if (checkpoint.revision !== index + 1) {
      throw new SoftwareFactoryStoreError(
        SoftwareFactoryStoreErrorCode.InvalidCreationProgress,
        'Creation progress is incomplete. Reconnect before continuing.'
      );
    }
    previous = nextCreationProgress(previous, {
      // Callers may pass a full incoming checkpoint as scope. Never replay its
      // optional fields into older events that did not contain them.
      workstreamId: scope.workstreamId,
      requestId: checkpoint.requestId,
      sessionId: checkpoint.sessionId,
      expectedRevision: index,
      step: checkpoint.step,
      status: checkpoint.status,
      message: checkpoint.message,
      artifacts: checkpoint.artifacts,
      ...(checkpoint.setup ? { setup: checkpoint.setup } : {}),
      ...(checkpoint.outcome ? { outcome: checkpoint.outcome } : {}),
      ...(checkpoint.driUserId ? { driUserId: checkpoint.driUserId } : {}),
      ...(checkpoint.specification
        ? { specification: checkpoint.specification }
        : {}),
    });
    if (
      canonicalJsonStringify(previous) !== canonicalJsonStringify(checkpoint)
    ) {
      throw new SoftwareFactoryStoreError(
        SoftwareFactoryStoreErrorCode.InvalidCreationProgress,
        'Creation progress is inconsistent. Reconnect before continuing.'
      );
    }
  }
  return { progress: previous, history: checkpoints };
}
