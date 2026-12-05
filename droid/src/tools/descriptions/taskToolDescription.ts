import {
  DEFAULT_TASK_TOOL_DESCRIPTION,
  DELEGATED_SESSION_TASK_TOOL_DESCRIPTION,
  DELEGATION_CUSTOM_DROID_BULLET,
  DELEGATION_PROMPT_SECTION,
  DELEGATION_PROMPT_SECTION_OPENAI,
  FUSION_TASK_TOOL_DESCRIPTION,
} from '@factory/droid-core/tools/definitions/cli/constants';
import { ComplexityTier } from '@factory/droid-core/tools/enums';
import {
  SYSTEM_REMINDER_END,
  SYSTEM_REMINDER_START,
} from '@factory/droid-sdk-core/protocol/droid';
import { logException } from '@factory/logging';

import { getTuiModelConfig, modelSupportsImages } from '@/models/config';
import { isFusionActive } from '@/models/fusion';
import { getFusionHelperModelId } from '@/models/fusionSidekick';
import {
  buildBuiltInDroidsDescriptionSection,
  getBuiltInDroidConfigs,
} from '@/services/droids/BuiltInDroidConfigs';
import {
  getCustomDroidPaths,
  getDroidLoaderSingleton,
} from '@/services/droids/CustomDroidRegistry';
import {
  isDroidAvailableInSession,
  isDelegatedTurnExitSession,
  isMissionOrchestratorSession,
  isMissionWorkerSession,
} from '@/services/mission/sessionTags';
import { escapeUserMessageSystemTags } from '@/utils/escapeUserMessageSystemTags';
import { isReminderWithSentinel } from '@/utils/systemReminderUtils';

import type { CustomDroid } from '@factory/common/settings';
import type { SessionTag } from '@factory/droid-sdk-core/protocol/session';

// Fraction of the working token limit spent on custom droid descriptions in
// the subagents reminder. Mirrors the skills-listing budget strategy in
// `@/skills/availableSkillsReminder`.
const CUSTOM_DROID_LISTING_BUDGET_FRACTION = 0.01;
// Flat tokens->chars factor for sizing the budget.
const CUSTOM_DROID_LISTING_CHARS_PER_TOKEN = 4;
// Used when the working token limit is unknown.
const CUSTOM_DROID_LISTING_FALLBACK_BUDGET_CHARS = 4000;

function computeCustomDroidListingBudgetChars(
  workingTokenLimit?: number
): number {
  if (
    workingTokenLimit !== undefined &&
    Number.isFinite(workingTokenLimit) &&
    workingTokenLimit > 0
  ) {
    return Math.max(
      1,
      Math.floor(
        workingTokenLimit *
          CUSTOM_DROID_LISTING_CHARS_PER_TOKEN *
          CUSTOM_DROID_LISTING_BUDGET_FRACTION
      )
    );
  }
  return CUSTOM_DROID_LISTING_FALLBACK_BUDGET_CHARS;
}

/**
 * Truncates a description to fit `budgetChars`, appending an ellipsis when it
 * doesn't fit. Returns '' when there's no room for any description text.
 */
function truncateDescriptionToBudget(
  description: string,
  budgetChars: number
): string {
  if (!description || budgetChars <= 0) {
    return '';
  }
  if (description.length <= budgetChars) {
    return description;
  }
  if (budgetChars === 1) {
    return '\u2026';
  }
  return `${description.slice(0, budgetChars - 1)}\u2026`;
}

/**
 * Whether the session is a mission session. Mission orchestrators/workers
 * must not be nudged toward the Task tool, so the delegation guidance is
 * suppressed for them.
 */
function isMissionSession(
  sessionTags: SessionTag[] | undefined,
  missionMode: boolean
): boolean {
  return (
    missionMode ||
    isMissionOrchestratorSession(sessionTags) ||
    isMissionWorkerSession(sessionTags)
  );
}

/**
 * Best-effort {@link isMissionSession} for the current session. Uses a dynamic
 * import to avoid a static dependency on the heavy SessionService module.
 */
async function isMissionSessionActive(): Promise<boolean> {
  try {
    const { getSessionService } = await import('@/services/SessionService');
    const svc = getSessionService();
    return isMissionSession(
      svc.getCurrentSessionTags?.(),
      svc.isMissionMode?.() === true
    );
  } catch {
    return false;
  }
}

/**
 * Builds the custom droid section of the task tool description.
 *
 * When the scoped delegation guidance is active, this section is a plain
 * catalog: the "when to launch a custom droid" criterion lives in the
 * delegation section's decision list instead, so the legacy
 * "USE IT" / "launch it immediately" nudges are omitted.
 *
 * Names and the fixed location metadata are always shown in full; only
 * the free-text description is bounded. Descriptions share one budget
 * (`CUSTOM_DROID_LISTING_BUDGET_FRACTION` of the working token limit, minus
 * the space every name/metadata pair always consumes) split evenly across all
 * droids, truncated with an ellipsis when a description doesn't fit its
 * share. This keeps an unbounded number of long descriptions from blowing up
 * the reminder while still surfacing every droid's name.
 */
function buildDroidSection(
  validDroids: CustomDroid[],
  useScopedDelegationGuidance: boolean,
  workingTokenLimit?: number
): string {
  const { project, personal } = getCustomDroidPaths();

  const lines: string[] = [
    '',
    '',
    `Custom droids available (from ${project} and ${personal}):`,
  ];

  if (!useScopedDelegationGuidance) {
    lines.push(
      'If a relevant custom droid exists, USE IT by calling the Task tool.'
    );
  }

  const entries = validDroids.map((droid) => {
    const name = `${escapeUserMessageSystemTags(droid.metadata.name ?? '')}:`;
    const locationLabel = droid.location === 'project' ? 'project' : 'personal';
    const meta = `(location: ${locationLabel})`;
    const description = droid.metadata.description
      ? escapeUserMessageSystemTags(droid.metadata.description)
      : '';
    return { name, meta, description };
  });

  const fixedCharCount = entries.reduce(
    (sum, entry) => sum + entry.name.length + entry.meta.length,
    0
  );
  const budgetChars = computeCustomDroidListingBudgetChars(workingTokenLimit);
  const descriptionBudgetChars = Math.max(0, budgetChars - fixedCharCount);
  const perDroidDescriptionBudget = Math.floor(
    descriptionBudgetChars / entries.length
  );

  for (const entry of entries) {
    const details: string[] = [entry.name];

    const description = truncateDescriptionToBudget(
      entry.description,
      perDroidDescriptionBudget
    );
    if (description) {
      details.push(description);
    }

    details.push(entry.meta);

    lines.push(`- ${details.join(' ')}`);
  }

  lines.push('');
  if (!useScopedDelegationGuidance) {
    lines.push(
      'GUIDANCE: For each user task, first check if any custom droid above is a good match.'
    );
    lines.push(
      'If one is relevant, launch it immediately rather than attempting the task yourself.'
    );
  }
  lines.push('Only invoke subagents that are currently available.');

  return lines.join('\n');
}

/**
 * Best-effort read of the current session's tags, used to scope
 * mission-validation droids out of the catalog. Dynamic import keeps this off
 * the static SessionService dependency path.
 */
async function getCurrentSessionTagsSafe(): Promise<SessionTag[] | undefined> {
  try {
    const { getSessionService } = await import('@/services/SessionService');
    return getSessionService().getCurrentSessionTags?.();
  } catch {
    return undefined;
  }
}

async function loadValidDroids(
  sessionTags: SessionTag[] | undefined
): Promise<CustomDroid[]> {
  try {
    const loader = getDroidLoaderSingleton();
    const droids = await loader.loadAllDroids();
    return droids.filter(
      (droid) =>
        droid.validationResult.valid &&
        isDroidAvailableInSession(droid.metadata.name, sessionTags)
    );
  } catch (error) {
    logException(error, '[Tool] Failed to load custom droids');
    return [];
  }
}

interface DroidCatalogState {
  sessionTags: SessionTag[] | undefined;
  validDroids: CustomDroid[];
  // On-disk custom droids shadow same-named built-ins at runtime, so this set
  // is used to hide the shadowed built-ins from counts and sections.
  customDroidNames: Set<string>;
  builtInCount: number;
}

/**
 * Loads the custom-droid catalog once and derives the shadowed-name set and
 * built-in count from that single snapshot. The session tags are read once so
 * custom and built-in gating see the same session.
 */
async function loadDroidCatalogState(): Promise<DroidCatalogState> {
  const sessionTags = await getCurrentSessionTagsSafe();
  const validDroids = await loadValidDroids(sessionTags);
  const customDroidNames = new Set(
    validDroids
      .map((droid) => droid.metadata.name)
      .filter((name): name is string => Boolean(name))
  );
  const builtInCount = getBuiltInDroidConfigs(
    sessionTags,
    customDroidNames
  ).length;
  return { sessionTags, validDroids, customDroidNames, builtInCount };
}

/**
 * How many droids the current session can launch: its custom droids plus the
 * built-ins they do not shadow.
 */
export async function countAvailableDroids(): Promise<number> {
  const { validDroids, builtInCount } = await loadDroidCatalogState();
  return validDroids.length + builtInCount;
}

/** Whether a custom droid is available to a session with these tags. */
export async function hasCustomDroidsForSession(
  sessionTags: SessionTag[] | undefined
): Promise<boolean> {
  return (await loadValidDroids(sessionTags)).length > 0;
}

/**
 * The Task tool description for one session's turn. Everything that differs
 * between sessions, or changes within one, is a parameter: the turn's tool
 * catalog composes the description from current values, so a mode, tag, or
 * model change is reflected on the next request.
 */
export function composeTaskToolDescription({
  sessionTags,
  missionMode,
  hasCustomDroids,
  useOpenAIDelegationGuidance,
  fusion,
}: {
  sessionTags: SessionTag[] | undefined;
  missionMode: boolean;
  hasCustomDroids: boolean;
  useOpenAIDelegationGuidance: boolean;
  fusion: boolean;
}): string {
  if (fusion) return FUSION_TASK_TOOL_DESCRIPTION;
  // A delegated session's host exits with the turn and takes any background
  // grandchild with it, so its description must not promise a later delivery.
  const baseDescription = isDelegatedTurnExitSession(sessionTags)
    ? DELEGATED_SESSION_TASK_TOOL_DESCRIPTION
    : DEFAULT_TASK_TOOL_DESCRIPTION;
  const delegationSection = isMissionSession(sessionTags, missionMode)
    ? ''
    : (useOpenAIDelegationGuidance
        ? DELEGATION_PROMPT_SECTION_OPENAI
        : DELEGATION_PROMPT_SECTION) +
      (hasCustomDroids ? DELEGATION_CUSTOM_DROID_BULLET : '');
  return baseDescription + delegationSection;
}

/**
 * Header that opens a CLI-authored available-subagents reminder. Matched
 * by header rather than full text because the catalog drifts with custom-droid
 * changes and mission state; consumers only need to know a copy is present.
 */
const SUBAGENTS_REMINDER_HEADER =
  'Available subagents for the Task tool are listed below.';

/**
 * Lists the complexity tiers and model-pinned custom droids whose model cannot
 * view images in a Fusion session.
 */
function buildFusionImageSupportSection(validDroids: CustomDroid[]): string {
  const entries = [
    ...Object.values(ComplexityTier).map((tier) => ({
      label: `${tier} complexity`,
      modelId: getFusionHelperModelId(tier),
    })),
    ...validDroids.flatMap((droid) =>
      droid.metadata.model && droid.metadata.model !== 'inherit'
        ? [
            {
              label: escapeUserMessageSystemTags(droid.metadata.name ?? ''),
              modelId: droid.metadata.model,
            },
          ]
        : []
    ),
  ].filter(({ modelId }) => !modelSupportsImages(modelId));
  if (entries.length === 0) return '';

  return [
    '',
    '',
    'These subagents run on a model that cannot view images, so do not give them steps that require looking at an image:',
    ...entries.map(
      ({ label, modelId }) =>
        `- ${label}: ${getTuiModelConfig(modelId).displayName}`
    ),
  ].join('\n');
}

/**
 * Builds the available-subagents system reminder, which surfaces the built-in
 * and custom droid catalog to the primary agent as message content instead of
 * baking it into the Task tool description. Keeping the catalog out of the tool
 * description stabilizes the cacheable request prefix (tool definitions sit at
 * the front of the prompt-cache prefix), so the catalog can change mid-session
 * without busting the downstream cache.
 */
export async function buildAvailableSubagentsReminder(options?: {
  // Compaction/working token limit of the active model; falls back to a fixed
  // budget when omitted (see `computeCustomDroidListingBudgetChars`).
  workingTokenLimit?: number;
}): Promise<string> {
  const { sessionTags, validDroids, customDroidNames, builtInCount } =
    await loadDroidCatalogState();
  const builtInSection = buildBuiltInDroidsDescriptionSection(
    sessionTags,
    customDroidNames
  );

  const count = validDroids.length + builtInCount;
  if (count === 0) return '';

  const delegationActive = !(await isMissionSessionActive());
  const customSection =
    validDroids.length > 0
      ? buildDroidSection(
          validDroids,
          delegationActive,
          options?.workingTokenLimit
        )
      : '';

  const { getSessionService } = await import('@/services/SessionService');
  const imageSupportSection = isFusionActive(getSessionService())
    ? buildFusionImageSupportSection(validDroids)
    : '';

  const catalog = builtInSection + customSection + imageSupportSection;
  if (catalog.trim() === '') return '';

  return `${SYSTEM_REMINDER_START}
${SUBAGENTS_REMINDER_HEADER} The Task tool relies on this system reminder for valid subagent_type names.
${catalog}
${SYSTEM_REMINDER_END}`;
}

/** Whether a text block is a CLI-authored available-subagents reminder. */
export function isAvailableSubagentsReminder(text: string): boolean {
  return isReminderWithSentinel(text, SUBAGENTS_REMINDER_HEADER);
}
