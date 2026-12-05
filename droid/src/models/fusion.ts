import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import { ComplexityTier } from '@factory/droid-core/tools/enums';
import { getFlag } from '@factory/runtime/feature-flags';
import { assertNever } from '@factory/utils/errors';
import { FUSION_PRESET } from '@factory/utils/llm';
import {
  hasSubagentSessionTag,
  isMissionSessionMetadata,
} from '@factory/utils/session';

import { getI18n } from '@/i18n';
import { getAvailableModels } from '@/models/availabilityCore';
import { getTuiModelConfig } from '@/models/config';
import { FusionEntryOutcome, FusionIneligibilityKind } from '@/models/enums';
import type { FusionIneligibility } from '@/models/types';
import { getSessionService } from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';
import type { CliClientSpecificToolDependencies } from '@/tools/types';
import { FusionSelectionError } from '@/utils/errors';

import type { DecompSessionType } from '@factory/droid-sdk-core/protocol/droid';
import type { SessionTag } from '@factory/droid-sdk-core/protocol/session';

/** What decides Fusion eligibility before a session exists. */
interface FusionSessionContext {
  callingSessionId?: string;
  tags?: SessionTag[];
  decompSessionType?: DecompSessionType;
  isMissionMode?: boolean;
}

/**
 * The parts of the owning session's SessionService that decide Fusion. Task
 * and Script callers pass the SessionService of the session that owns the
 * call, never a child's or the ambient one.
 */
interface FusionSessionState {
  getFusion(): boolean;
  getModel(): string;
  isSpecMode(): boolean;
  isMissionMode(): boolean;
  getCallingSessionId(): string | undefined;
  getCurrentSessionTags(): SessionTag[] | undefined;
  getDecompSessionType(): DecompSessionType | undefined;
}

const FLAG_OFF: FusionIneligibility = {
  kind: FusionIneligibilityKind.FlagOff,
};

function getIneligibility(
  context: Omit<FusionSessionContext, 'callingSessionId'> & {
    // Lazy because a SessionService reads it from the transcript file.
    getCallingSessionId: () => string | undefined;
  }
): FusionIneligibility | undefined {
  if (!getFlag(FactoryFeatureFlags.SubagentOpus55Fusion)) {
    return FLAG_OFF;
  }
  if (hasSubagentSessionTag(context.tags) || context.getCallingSessionId()) {
    return { kind: FusionIneligibilityKind.ChildSession };
  }
  if (
    context.isMissionMode ||
    isMissionSessionMetadata({
      decompSessionType: context.decompSessionType,
      tags: context.tags,
    })
  ) {
    return { kind: FusionIneligibilityKind.MissionSession };
  }
  const availableModelIds = new Set<string>(getAvailableModels());
  const fusionModels = [
    FUSION_PRESET.lead,
    ...Object.values(ComplexityTier).map((tier) => FUSION_PRESET.helpers[tier]),
  ];
  for (const { modelId } of fusionModels) {
    if (!availableModelIds.has(modelId)) {
      return { kind: FusionIneligibilityKind.ModelUnavailable, modelId };
    }
    const access = getSettingsService().validateModelAccess(modelId);
    if (!access.allowed) {
      return {
        kind: FusionIneligibilityKind.ModelBlocked,
        modelId,
        policyReason: access.reason,
      };
    }
  }
  return undefined;
}

/** English description of an ineligibility, for protocol errors and exec. */
function describeFusionIneligibility(
  ineligibility: FusionIneligibility | undefined
): string | undefined {
  if (ineligibility === undefined) return undefined;
  switch (ineligibility.kind) {
    case FusionIneligibilityKind.FlagOff:
      return 'Fusion is not enabled for this account.';
    case FusionIneligibilityKind.ChildSession:
      return 'Fusion is only available in top-level sessions, and this session was started by another session.';
    case FusionIneligibilityKind.MissionSession:
      return 'Fusion is not available in mission sessions.';
    case FusionIneligibilityKind.ModelUnavailable:
      return `Fusion needs ${ineligibility.modelId}, which is not available to this account.`;
    case FusionIneligibilityKind.ModelBlocked:
      return `Fusion needs ${ineligibility.modelId}, which is blocked by organization policy${ineligibility.policyReason ? `: ${ineligibility.policyReason}` : ''}.`;
    default:
      return assertNever(ineligibility);
  }
}

/**
 * Why a session with this context cannot use Fusion, or undefined when it
 * can. For callers that must decide before the session exists.
 */
function getFusionContextIneligibilityReason({
  callingSessionId,
  ...context
}: FusionSessionContext): string | undefined {
  return describeFusionIneligibility(
    getIneligibility({
      ...context,
      getCallingSessionId: () => callingSessionId,
    })
  );
}

/** Why the session cannot use Fusion, or undefined when it can. */
export function getFusionIneligibility(
  sessionService: FusionSessionState
): FusionIneligibility | undefined {
  // Checked before reading session state so sessions without the flag never
  // touch it.
  if (!getFlag(FactoryFeatureFlags.SubagentOpus55Fusion)) {
    return FLAG_OFF;
  }
  return getIneligibility({
    tags: sessionService.getCurrentSessionTags(),
    decompSessionType: sessionService.getDecompSessionType(),
    isMissionMode: sessionService.isMissionMode(),
    getCallingSessionId: () => sessionService.getCallingSessionId(),
  });
}

/** English reason the session cannot use Fusion, or undefined when it can. */
function getFusionIneligibilityReason(
  sessionService: FusionSessionState
): string | undefined {
  return describeFusionIneligibility(getFusionIneligibility(sessionService));
}

/** Throws when a session with this context could not use Fusion. */
export function assertFusionContextEligible(
  context: FusionSessionContext
): void {
  const reason = getFusionContextIneligibilityReason(context);
  if (reason !== undefined) {
    throw new FusionSelectionError({ kind: 'ineligible', reason });
  }
}

/** Throws when the session cannot use Fusion. */
export function assertFusionSessionEligible(
  sessionService: FusionSessionState
): void {
  const reason = getFusionIneligibilityReason(sessionService);
  if (reason !== undefined) {
    throw new FusionSelectionError({ kind: 'ineligible', reason });
  }
}

/**
 * Throws when a Fusion request names a model other than the preset lead.
 * `field` is spelled as the caller wrote it: an exec flag or a protocol param.
 */
export function assertFusionLeadModel(
  modelId: string | undefined,
  field: '--model' | 'modelId'
): void {
  const expected = FUSION_PRESET.lead.modelId;
  if (modelId !== undefined && modelId !== expected) {
    throw new FusionSelectionError({
      kind: 'presetMismatch',
      field,
      expected,
      actual: modelId,
    });
  }
}

/** The name of Fusion wherever a model name is shown. */
export function getFusionDisplayName(): string {
  return getI18n().t('common:modelSelector.fusionLabel', {
    lead: getTuiModelConfig(FUSION_PRESET.lead.modelId).shortDisplayName,
  });
}

export function isFusionEligible(sessionService: FusionSessionState): boolean {
  return getFusionIneligibilityReason(sessionService) === undefined;
}

/**
 * Whether Fusion behavior applies to the session now: the user selected it,
 * the session runs the lead model, it is eligible, and it is not in Spec
 * mode. A selection that fails any of these stays stored but dormant.
 */
export function isFusionActive(sessionService: FusionSessionState): boolean {
  // The flag comes first so a session without it never reads session state.
  return (
    getFlag(FactoryFeatureFlags.SubagentOpus55Fusion) &&
    sessionService.getFusion() &&
    sessionService.getModel() === FUSION_PRESET.lead.modelId &&
    !sessionService.isSpecMode() &&
    isFusionEligible(sessionService)
  );
}

/**
 * Whether the session that owns a tool call is in Fusion. A Script-launched
 * call uses the value captured at launch, because the ambient session may no
 * longer be its owner; a direct call reads its agent-scoped session.
 */
export function isOwnerFusionActive(
  dependencies:
    | Pick<CliClientSpecificToolDependencies, 'sessionExecutionContext'>
    | undefined
): boolean {
  const context = dependencies?.sessionExecutionContext;
  return context ? context.fusionActive : isFusionActive(getSessionService());
}

/**
 * Adds `fusion: false` to a model update while the session is in Fusion:
 * the daemon would otherwise keep Fusion when the new model is the lead.
 */
export function withFusionExit<T extends object>(
  update: T,
  sessionFusion: boolean | undefined
): T & { fusion?: false } {
  return sessionFusion === true ? { ...update, fusion: false } : update;
}

/**
 * Runs a user model switch and leaves Fusion once it succeeds; a failed
 * switch keeps the session as it was.
 */
export async function switchModelLeavingFusion<T extends { success: boolean }>({
  switchModel,
  leaveFusion,
}: {
  switchModel: () => Promise<T>;
  leaveFusion: () => void;
}): Promise<T> {
  const result = await switchModel();
  if (result.success) leaveFusion();
  return result;
}

/**
 * Enters Fusion locally, then asks the daemon to confirm it. A daemon
 * rejection leaves Fusion locally again so the two never disagree.
 */
export async function enterFusion({
  applyLocally,
  confirmWithDaemon,
  leaveLocally,
}: {
  /** Throws when the session cannot use Fusion. */
  applyLocally: () => Promise<{ success: boolean; error?: string }>;
  /** Resolves false when the daemon rejects the change. */
  confirmWithDaemon: () => Promise<boolean>;
  leaveLocally: () => void;
}): Promise<{ outcome: FusionEntryOutcome; cause?: unknown }> {
  let result: { success: boolean; error?: string };
  try {
    result = await applyLocally();
  } catch (error) {
    return { outcome: FusionEntryOutcome.Ineligible, cause: error };
  }
  if (!result.success) {
    return {
      outcome: FusionEntryOutcome.ModelSwitchFailed,
      cause: result.error,
    };
  }
  if (await confirmWithDaemon()) return { outcome: FusionEntryOutcome.Entered };
  leaveLocally();
  return { outcome: FusionEntryOutcome.Rejected };
}
