import {
  DEFAULT_TASK_TOOL_DESCRIPTION,
  DELEGATED_SESSION_TASK_TOOL_DESCRIPTION,
  DELEGATION_CUSTOM_DROID_BULLET,
  DELEGATION_PROMPT_SECTION,
  TASK_REMOTE_EXECUTION_HEADING,
} from '@factory/droid-core/tools/definitions/cli/constants';
import {
  SYSTEM_REMINDER_END,
  SYSTEM_REMINDER_START,
} from '@factory/droid-sdk-core/protocol/droid';
import { logException } from '@factory/logging';

import {
  buildBuiltInDroidsDescriptionSection,
  getBuiltInDroidConfigs,
} from '@/services/droids/BuiltInDroidConfigs';
import {
  getCustomDroidPaths,
  getDroidLoaderSingleton,
} from '@/services/droids/CustomDroidRegistry';
import { getExecRuntimeConfig } from '@/services/ExecRuntimeConfigService';
import {
  isDroidAvailableInSession,
  isDelegatedTurnExitSession,
  isMissionOrchestratorSession,
  isMissionWorkerSession,
} from '@/services/mission/sessionTags';
import { getSettingsService } from '@/services/SettingsService';
import { escapeUserMessageSystemTags } from '@/utils/escapeUserMessageSystemTags';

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
 * Best-effort check for whether the current session is a mission session.
 * Mission orchestrators/workers must not be nudged toward the Task tool, so
 * the delegation guidance is suppressed for them. Uses a dynamic import to
 * avoid a static dependency on the heavy SessionService module.
 */
async function isMissionSessionActive(): Promise<boolean> {
  try {
    const { getSessionService } = await import('@/services/SessionService');
    const svc = getSessionService();
    const tags = svc.getCurrentSessionTags?.();
    return (
      svc.isMissionMode?.() === true ||
      isMissionOrchestratorSession(tags) ||
      isMissionWorkerSession(tags)
    );
  } catch {
    return false;
  }
}

/**
 * Best-effort check for whether the current session is a delegated session
 * whose host process exits as soon as its turn completes (mission worker or
 * subagent exec). Those sessions cannot deliver a background Task's completed
 * report — the grandchild dies with the exiting host — so their Task
 * description must not promise automatic delivery.
 */
async function isDelegatedTurnExitSessionActive(): Promise<boolean> {
  try {
    const { getSessionService } = await import('@/services/SessionService');
    const tags = getSessionService().getCurrentSessionTags?.();
    return isDelegatedTurnExitSession(tags);
  } catch {
    return false;
  }
}

/**
 * Best-effort check for whether builtin skills are available this session.
 * The remote-execution section only points at the `handoff-to-droid-computer`
 * builtin skill when it will actually be loadable, so the nudge is suppressed
 * when the session disabled builtin skills. Dynamic import keeps this off the
 * static SessionService dependency path.
 */
async function areBuiltinSkillsEnabled(): Promise<boolean> {
  try {
    const { getSessionService } = await import('@/services/SessionService');
    return getSessionService().areBuiltinSkillsDisabled?.() !== true;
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
 * Builds the remote execution section of the task tool description. Names the
 * user's preferred computer when configured and directs the model to the
 * ListComputers tool for discovery, so the description never embeds a
 * point-in-time computer list that could go stale.
 */
function buildRemoteExecutionSection(builtinSkillsEnabled: boolean): string {
  const preferredComputer = getSettingsService().getPreferredComputer();
  const targetingLines = preferredComputer
    ? [
        `The user's preferred computer is "${preferredComputer}". Pass machine_name: "${preferredComputer}" when the user asks for remote execution without naming a specific computer.`,
        'To discover other computers, call the ListComputers tool (load it via ToolSearch first if it is not in your current tool list).',
      ]
    : [
        'To discover the available computer names, call the ListComputers tool (load it via ToolSearch first if it is not in your current tool list).',
      ];

  const handoffLine = builtinSkillsEnabled
    ? [
        "- Before handing this session's task to a cloud computer, use the `handoff-to-droid-computer` skill to assemble the subagent's prompt so the remote droid resumes exactly where you left off.",
      ]
    : [];

  return [
    '',
    TASK_REMOTE_EXECUTION_HEADING,
    '',
    "Subagents can run on one of the org's cloud computers by passing machine_name.",
    '',
    ...targetingLines,
    '',
    'GUIDANCE:',
    '- Omit machine_name to run on the local machine. Local execution is the default; only target a cloud computer when the user asks for it or the task clearly requires that machine.',
    "- Remote subagents operate on the remote machine's filesystem: local file paths mentioned in the prompt do not exist there (image_paths are forwarded automatically and still work).",
    ...handoffLine,
    '- If a launch fails because the computer is unavailable, report it to the user.',
    '- If the user wants remote execution but the target computer is ambiguous, use AskUser to confirm which computer to use before launching.',
  ].join('\n');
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

async function loadValidDroids(): Promise<CustomDroid[]> {
  try {
    const loader = getDroidLoaderSingleton();
    const droids = await loader.loadAllDroids();
    const sessionTags = await getCurrentSessionTagsSafe();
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
  validDroids: CustomDroid[];
  // On-disk custom droids shadow same-named built-ins at runtime, so this set
  // is used to hide the shadowed built-ins from counts and sections.
  customDroidNames: Set<string>;
  builtInCount: number;
}

/**
 * Loads the custom-droid catalog once and derives the shadowed-name set and
 * built-in count from that single snapshot, so the Task description and the
 * subagents reminder are computed the same way from one read.
 */
async function loadDroidCatalogState(): Promise<DroidCatalogState> {
  const validDroids = await loadValidDroids();
  const customDroidNames = new Set(
    validDroids
      .map((droid) => droid.metadata.name)
      .filter((name): name is string => Boolean(name))
  );
  const builtInCount = getBuiltInDroidConfigs(customDroidNames).length;
  return { validDroids, customDroidNames, builtInCount };
}

/**
 * Loads once and returns both count and description to avoid duplicate I/O.
 * Built-in droids (worker, explorer) are always available so count >= 2 unless
 * a same-named custom droid shadows one of them.
 *
 * Pass `enableRemoteExecution` when the caller also derives other state from
 * the flag (the Task schema), so description and schema are built from one
 * captured value even if the flag flips mid-registration.
 */
export async function getDroidState(options?: {
  enableRemoteExecution?: boolean;
}): Promise<{
  count: number;
  description: string | null;
}> {
  const { validDroids, builtInCount } = await loadDroidCatalogState();

  const count = validDroids.length + builtInCount;
  if (count === 0) return { count: 0, description: null };

  // Delegated sessions get foreground-only guidance: their host exits with
  // the turn, so their Tasks run in the foreground.
  const baseDescription = (await isDelegatedTurnExitSessionActive())
    ? DELEGATED_SESSION_TASK_TOOL_DESCRIPTION
    : DEFAULT_TASK_TOOL_DESCRIPTION;
  const remoteSection =
    (options?.enableRemoteExecution ??
    getExecRuntimeConfig().isSubagentsRemoteExecutionEnabled())
      ? buildRemoteExecutionSection(await areBuiltinSkillsEnabled())
      : '';

  const delegationActive = !(await isMissionSessionActive());
  const delegationSection = delegationActive
    ? DELEGATION_PROMPT_SECTION +
      (validDroids.length > 0 ? DELEGATION_CUSTOM_DROID_BULLET : '')
    : '';

  return {
    count,
    description: baseDescription + delegationSection + remoteSection,
  };
}

/**
 * Header that identifies a CLI-authored available-subagents reminder. Matched
 * by header rather than full text because the catalog drifts with custom-droid
 * changes and mission state; consumers only need to know a copy is present.
 */
const SUBAGENTS_REMINDER_HEADER =
  'Available subagents for the Task tool are listed below.';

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
  const { validDroids, customDroidNames, builtInCount } =
    await loadDroidCatalogState();
  const builtInSection = buildBuiltInDroidsDescriptionSection(customDroidNames);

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

  const catalog = builtInSection + customSection;
  if (catalog.trim() === '') return '';

  return `${SYSTEM_REMINDER_START}
${SUBAGENTS_REMINDER_HEADER} The Task tool relies on this system reminder for valid subagent_type names.
${catalog}
${SYSTEM_REMINDER_END}`;
}

/** Whether a text block is a CLI-authored available-subagents reminder. */
export function isAvailableSubagentsReminder(text: string): boolean {
  return (
    text.startsWith(SYSTEM_REMINDER_START) &&
    text.includes(SUBAGENTS_REMINDER_HEADER)
  );
}
