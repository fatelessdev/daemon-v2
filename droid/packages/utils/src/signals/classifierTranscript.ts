import {
  isWorkstreamSetupMessage,
  serializeConversation,
} from '@factory/droid-sdk-core/protocol/sessionV2';

import {
  LOCAL_SIGNALS_RUBRIC_MULTIPLE_ARTIFACTS,
  LOCAL_SIGNALS_RUBRIC_TRANSCRIPT_POLICY,
} from './constants';
import { serializeForClassifier } from './serializeForClassifier';

import type {
  LocalSignalsRubricTranscriptPolicy,
  SerializeClassifierWindowOptions,
} from './types';
import type { LocalSignalsIssueTracker } from '@factory/common/api/v0/local-signals';
import type { FactoryDroidMessage } from '@factory/droid-sdk-core/protocol/sessionV2';

const DEFAULT_RUBRIC_TRANSCRIPT_POLICY: LocalSignalsRubricTranscriptPolicy = {
  toolPayloads: false,
  messageIds: false,
  issueTrackerContext: false,
};

/** The compiled-in policy for a rubric; an unknown id gets the plain form. */
export function getRubricTranscriptPolicy(
  rubricId: string
): LocalSignalsRubricTranscriptPolicy {
  // Rubric ids can come from remote config; ignore inherited keys.
  return Object.hasOwn(LOCAL_SIGNALS_RUBRIC_TRANSCRIPT_POLICY, rubricId)
    ? (LOCAL_SIGNALS_RUBRIC_TRANSCRIPT_POLICY[rubricId] ??
        DEFAULT_RUBRIC_TRANSCRIPT_POLICY)
    : DEFAULT_RUBRIC_TRANSCRIPT_POLICY;
}

/** Whether a rubric asks for the multi-artifact arrays by default; unknown ids do not. */
export function getRubricMultipleArtifactsDefault(rubricId: string): boolean {
  // Rubric ids can come from remote config; ignore inherited keys.
  return (
    Object.hasOwn(LOCAL_SIGNALS_RUBRIC_MULTIPLE_ARTIFACTS, rubricId) &&
    (LOCAL_SIGNALS_RUBRIC_MULTIPLE_ARTIFACTS[rubricId] ?? false)
  );
}

/**
 * A per-rubric boolean from the org's Local Signals config when the map names
 * the rubric, else the compiled-in setting. The config maps are served by the
 * backend to the CLI and read by the signals-async engine, so a switch flips
 * both paths together without a release.
 */
function resolveRubricOverride(
  rubricId: string,
  compiledIn: boolean,
  overrides: Readonly<Record<string, boolean>>
): boolean {
  // Keys come from remote config; ignore inherited keys like `constructor`.
  if (!Object.hasOwn(overrides, rubricId)) return compiledIn;
  return overrides[rubricId] ?? compiledIn;
}

/**
 * Whether this rubric's window is serialized with tool payloads: the org's
 * `toolPayloads` entry for the rubric when present, else the compiled-in
 * setting. Payload exposure raises classifier input and trades precision for
 * recall, so it can be switched per rubric without a release.
 */
export function resolveRubricToolPayloads(
  rubric: { rubricId: string; serializeWithToolPayloads: boolean },
  overrides: Readonly<Record<string, boolean>>
): boolean {
  return resolveRubricOverride(
    rubric.rubricId,
    rubric.serializeWithToolPayloads,
    overrides
  );
}

/**
 * Whether this rubric's pass asks for and parses the multi-artifact arrays
 * (`additionalPrs` / `additionalTickets`): the org's `multipleArtifacts`
 * entry for the rubric when present, else the compiled-in setting. The arrays
 * change the prompt and the persisted shape, so they can be switched off per
 * rubric without a release if they misbehave on some org's sessions.
 */
export function resolveRubricMultipleArtifacts(
  rubric: { rubricId: string; multipleArtifacts: boolean },
  overrides: Readonly<Record<string, boolean>>
): boolean {
  return resolveRubricOverride(
    rubric.rubricId,
    rubric.multipleArtifacts,
    overrides
  );
}

/**
 * The transcript a rubric classifies: `serializeForClassifier` (artifact-
 * bearing tool payloads shown) when `toolPayloads` is set, else the
 * abbreviated `serializeConversation` form. The one place both the CLI live
 * path and the signals-async engine turn a message window into classifier
 * text, so the two cannot drift in what the model sees of tool calls. A
 * workstream's setup row is a user message the user never said, so it is
 * left out.
 */
export function serializeClassifierWindow(
  window: readonly FactoryDroidMessage[],
  {
    toolPayloads,
    includeMessageIds,
    neutralLabels,
  }: SerializeClassifierWindowOptions
): string {
  const messages = window.filter(
    (message) => !isWorkstreamSetupMessage(message)
  );
  return toolPayloads
    ? serializeForClassifier(messages, { includeMessageIds, neutralLabels })
    : serializeConversation(messages, {
        abbreviateTools: true,
        includeMessageIds,
        neutralLabels,
      });
}

/**
 * Prefix the classifier input with the organization's issue tracker, so the
 * model attributes a bare `KEY-123` to the right tracker field. Applied after
 * any transcript truncation, so the context never costs transcript budget and
 * the window itself is untouched. Returns `content` unchanged when the org
 * has no single tracker.
 */
export function withIssueTrackerContext(
  content: string,
  issueTracker: LocalSignalsIssueTracker | undefined
): string {
  if (!issueTracker) return content;
  const label = issueTracker === 'linear' ? 'Linear' : 'Jira';
  return `Organization context: issue tracker = ${label}\n\n${content}`;
}
