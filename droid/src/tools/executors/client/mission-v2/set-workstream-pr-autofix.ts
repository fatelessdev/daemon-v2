import {
  PR_AUTOFIX_DEFAULT_UPDATE_TYPES,
  type PrAutofixMissionResponse,
  type PrAutofixMissionUpdateRequest,
} from '@factory/common/api/pr-autofix';
import { TOOL_LLM_ID_SET_WORKSTREAM_PR_AUTOFIX } from '@factory/droid-sdk-core/protocol/tools';

import { BackendClient } from '@/api/BackendClient';
import { getPrAutofixMission, updatePrAutofixMission } from '@/api/prAutofix';
import { runMissionTool } from '@/tools/executors/client/mission-v2/run-mission-tool';
import type {
  CliClientSpecificToolDependencies,
  CliClientToolDependencies,
} from '@/tools/types';

import type { MissionV2SessionTagMetadata } from '@factory/common/session';
import type {
  SetWorkstreamPrAutofixInput,
  SetWorkstreamPrAutofixResult,
} from '@factory/droid-core/tools/definitions';
import type {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';

/** The workstream's settings as they apply now, with its own choices. */
function describeSettings(
  mission: Pick<
    PrAutofixMissionResponse,
    | 'override'
    | 'defaultEnabled'
    | 'deliveryLimitOverride'
    | 'defaultDeliveryLimit'
    | 'updateTypesOverride'
    | 'defaultUpdateTypes'
    | 'includeDraftPrsOverride'
    | 'defaultIncludeDraftPrs'
  >,
  message: string
): SetWorkstreamPrAutofixResult {
  const deliveryLimit =
    mission.deliveryLimitOverride ?? mission.defaultDeliveryLimit;
  const updateTypes = mission.updateTypesOverride ?? mission.defaultUpdateTypes;
  const includeDraftPrs =
    mission.includeDraftPrsOverride ?? mission.defaultIncludeDraftPrs;
  return {
    enabled: mission.override ?? mission.defaultEnabled,
    enabledOverride: mission.override,
    ...(deliveryLimit !== undefined && { deliveryLimit }),
    deliveryLimitOverride: mission.deliveryLimitOverride ?? null,
    ...(updateTypes !== undefined && { updateTypes }),
    updateTypesOverride: mission.updateTypesOverride ?? null,
    ...(includeDraftPrs !== undefined && { includeDraftPrs }),
    includeDraftPrsOverride: mission.includeDraftPrsOverride ?? null,
    message,
  };
}

/**
 * The update request for `parameters`. The route always takes the on/off
 * override, so an unchanged one is sent back as read; update types given in
 * part fill the rest from those that apply now.
 */
function toUpdateRequest(
  missionId: string,
  current: PrAutofixMissionResponse,
  parameters: SetWorkstreamPrAutofixInput
): PrAutofixMissionUpdateRequest {
  const { enabled, deliveryLimit, updateTypes, includeDraftPrs } = parameters;
  return {
    missionId,
    override: enabled === undefined ? current.override : enabled,
    ...(deliveryLimit !== undefined && {
      deliveryLimitOverride: deliveryLimit,
    }),
    ...(updateTypes !== undefined && {
      updateTypesOverride:
        updateTypes === null
          ? null
          : {
              ...(current.updateTypesOverride ??
                current.defaultUpdateTypes ??
                PR_AUTOFIX_DEFAULT_UPDATE_TYPES),
              ...updateTypes,
            },
    }),
    ...(includeDraftPrs !== undefined && {
      includeDraftPrsOverride: includeDraftPrs,
    }),
  };
}

async function setWorkstreamPrAutofix(
  identity: MissionV2SessionTagMetadata,
  dependencies: CliClientToolDependencies,
  parameters: SetWorkstreamPrAutofixInput
): Promise<SetWorkstreamPrAutofixResult> {
  const client = new BackendClient();
  const current = await getPrAutofixMission(client, {
    missionId: identity.missionId,
    prUrls: [],
  });
  const changes = Object.values(parameters).some(
    (value) => value !== undefined
  );
  if (!changes) {
    return describeSettings(
      current,
      "These are the workstream's current PR auto-fix settings."
    );
  }
  const stored = await updatePrAutofixMission(
    client,
    toUpdateRequest(identity.missionId, current, parameters)
  );
  dependencies.onSideEffectCommitted?.();
  return describeSettings(
    {
      ...current,
      override: stored.override,
      // A server that predates a setting doesn't report it back; it then
      // kept what it had.
      deliveryLimitOverride:
        stored.deliveryLimitOverride === undefined
          ? current.deliveryLimitOverride
          : stored.deliveryLimitOverride,
      updateTypesOverride:
        stored.updateTypesOverride === undefined
          ? current.updateTypesOverride
          : stored.updateTypesOverride,
      includeDraftPrsOverride:
        stored.includeDraftPrsOverride === undefined
          ? current.includeDraftPrsOverride
          : stored.includeDraftPrsOverride,
    },
    (parameters.enabled === undefined
      ? "Saved the workstream's PR auto-fix settings."
      : "Saved the workstream's PR auto-fix settings. The on/off setting applies to PRs opened from now on; use SetPrAutofix for PRs already open.") +
      (stored.needsRemoteControl
        ? " This computer isn't reachable, so PR updates and PR-closed notices reach no session on it until the user turns on Remote Control in the Factory desktop app (Settings → Droid Computers → This computer → Remote Control) and keeps Factory open."
        : '')
  );
}

export class SetWorkstreamPrAutofixExecutor implements ClientToolExecutor<
  CliClientSpecificToolDependencies,
  SetWorkstreamPrAutofixResult,
  never,
  SetWorkstreamPrAutofixInput
> {
  execute(
    dependencies: CliClientToolDependencies,
    parameters: SetWorkstreamPrAutofixInput
  ): AsyncGenerator<DraftToolFeedback<SetWorkstreamPrAutofixResult>> {
    return runMissionTool(dependencies, {
      toolName: TOOL_LLM_ID_SET_WORKSTREAM_PR_AUTOFIX,
      action: (identity) =>
        setWorkstreamPrAutofix(identity, dependencies, parameters),
    });
  }
}
