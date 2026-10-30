import { type Skill } from '@factory/common/settings';
import {
  SYSTEM_REMINDER_END,
  SYSTEM_REMINDER_START,
} from '@factory/droid-sdk-core/protocol/droid';
import { type FactoryDroidMessage } from '@factory/droid-sdk-core/protocol/sessionV2';

import { getTurnToolContext } from '@/agent/turnContext';
import { getAgentSettingsManager } from '@/runtime/agent/AgentRuntimeSettings';
import { getAllSkills } from '@/skills/builtin';
import {
  SKILLS_DELTA_REMINDER_HEADER,
  SKILLS_DELTA_REMINDER_HEADER_PREFIX,
  SKILLS_REMINDER_HEADER,
  SKILLS_REMINDER_HEADER_PREFIX,
} from '@/skills/constants';
import {
  formatSkillName,
  renderSkillEntriesWithinBudget,
} from '@/skills/skillListingRenderer';
import type { SkillListingOptions, SkillsAnnouncement } from '@/skills/types';
import { DynamicContextDiscovery } from '@/utils/dynamicContextDiscovery';
import { reminderTextsMatching } from '@/utils/systemReminderUtils';

const STABLE_SKILL_TOOL_DESCRIPTION = `Activate one skill by exact name from the latest system reminder. Use a relevant skill proactively, but never invent a name or reactivate an active skill.`;

export function getStableSkillToolDescription(): string {
  return STABLE_SKILL_TOOL_DESCRIPTION;
}

export function getModelInvocableSkills(skills: Skill[]): Skill[] {
  return skills.filter((skill) => !skill.metadata.disableModelInvocation);
}

/** The stable skill set behind the Skill tool and the skills reminder. */
const TURN_SKILL_QUERY = { validOnly: true, excludeDynamic: true } as const;

/**
 * Refresh the filesystem-backed settings levels and resolve the turn's
 * skills. The reminder is the model-facing skill catalog, so the refresh
 * makes skills created between turns appear even when no settings watcher
 * event was observed.
 */
function resolveFreshTurnSkills(): Promise<Skill[]> {
  getAgentSettingsManager().invalidateResolvedCache();
  return getAllSkills(TURN_SKILL_QUERY);
}

/**
 * The turn's valid, non-dynamic skills. Inside an open turn this is one
 * refresh and resolution shared by the tool catalog (Skill tool exposure,
 * skill metrics) and the skills reminder; outside a turn it reads the cached
 * settings, as catalog builders always have.
 */
export function loadTurnSkills(): Promise<Skill[]> {
  const context = getTurnToolContext();
  if (!context) {
    return getAllSkills(TURN_SKILL_QUERY);
  }
  if (context.skills === undefined) {
    const resolution = resolveFreshTurnSkills();
    context.skills = resolution;
    // A failed resolution is not the turn's skill set; the next reader
    // retries instead of inheriting the rejection.
    resolution.catch(() => {
      if (context.skills === resolution) {
        context.skills = undefined;
      }
    });
  }
  return context.skills;
}

export async function getAvailableSkillsForReminder(
  compactionId?: string,
  sessionId?: string
): Promise<Skill[]> {
  if (!(compactionId && sessionId)) {
    const skills = getTurnToolContext()
      ? await loadTurnSkills()
      : await resolveFreshTurnSkills();
    return getModelInvocableSkills(skills);
  }
  // A post-compaction listing additionally carries the dynamic skills that
  // graduated during the previous epoch, so it resolves on its own.
  getAgentSettingsManager().invalidateResolvedCache();
  const discovery = DynamicContextDiscovery.getInstance();
  discovery.startPostCompactionDiscoveryEpoch(sessionId, compactionId);
  const skills = await getAllSkills({
    validOnly: true,
    excludeDynamic: false,
    dynamicSkillsOverride: discovery.getGraduatedDynamicSkills(sessionId),
  });
  return getModelInvocableSkills(skills);
}

export function formatAvailableSkillsReminder(
  skills: Skill[],
  options: SkillListingOptions = {}
): string {
  const modelInvocableSkills = getModelInvocableSkills(skills);
  if (modelInvocableSkills.length === 0) {
    return '';
  }

  return `${SYSTEM_REMINDER_START}
${SKILLS_REMINDER_HEADER}
${renderSkillEntriesWithinBudget(modelInvocableSkills, options)}
${SYSTEM_REMINDER_END}`;
}

/**
 * Whether a text block is a CLI-authored available-skills reminder. Matched
 * by header rather than full text: the listing drifts with session tags and
 * budgets, and consumers only need to know a copy is present.
 */
export function isAvailableSkillsReminder(text: string): boolean {
  return (
    text.startsWith(SYSTEM_REMINDER_START) &&
    text.includes(`\n${SKILLS_REMINDER_HEADER_PREFIX}`)
  );
}

/**
 * Whether a text block is an append-only skills delta reminder (see
 * {@link buildSkillsDeltaReminder}).
 */
function isSkillsDeltaReminder(text: string): boolean {
  return (
    text.startsWith(SYSTEM_REMINDER_START) &&
    text.includes(`\n${SKILLS_DELTA_REMINDER_HEADER_PREFIX}`)
  );
}

/**
 * Append-only delta reminder for skills that became available mid-session.
 * Additions reuse the baseline's budgeted entry rendering so a delta cannot
 * outgrow the listing contract; production callers go through
 * {@link planSkillsAnnouncement}.
 */
export function buildSkillsDeltaReminder(
  addedSkills: Skill[],
  options: SkillListingOptions = {}
): string {
  if (addedSkills.length === 0) {
    return '';
  }
  return `${SYSTEM_REMINDER_START}
${SKILLS_DELTA_REMINDER_HEADER}
${renderSkillEntriesWithinBudget(addedSkills, options)}
${SYSTEM_REMINDER_END}`;
}

/**
 * Parse the skill names out of a skills-shaped reminder (baseline or delta):
 * one `name: trigger` (or bare `name`) line per skill after the header, so the
 * first ": " ends the name. Reminders persisted by earlier versions carry
 * older header wording, so the header is matched by prefix;
 * {@link formatSkillName} collapses whitespace, so names round-trip.
 */
export function extractSkillReminderNames(reminderText: string): Set<string> {
  const names = new Set<string>();
  const lines = reminderText.split('\n');
  const headerIndex = lines.findIndex(
    (line) =>
      line.startsWith(SKILLS_REMINDER_HEADER_PREFIX) ||
      line.startsWith(SKILLS_DELTA_REMINDER_HEADER_PREFIX)
  );
  if (headerIndex < 0) return names;
  for (const line of lines.slice(headerIndex + 1)) {
    if (line === SYSTEM_REMINDER_END) break;
    if (!line.trim()) continue;
    const separatorIndex = line.indexOf(': ');
    names.add(separatorIndex >= 0 ? line.slice(0, separatorIndex) : line);
  }
  return names;
}

/**
 * Reconstruct the announced-skills ledger from the transcript: retained
 * reminder-scoped blocks are replayed in order (a baseline resets the set, a
 * delta adds to it), seeded from `reattachedBaselineText` (the frozen copy
 * ensureRemindersVisible re-attaches right after a summary) when compaction
 * dropped every persisted copy. `null` means no listing was ever announced.
 * Run once per session load; ordinary turns maintain the set incrementally.
 */
export function deriveAnnouncedSkillNames(params: {
  retainedHistory: readonly FactoryDroidMessage[];
  reattachedBaselineText?: string;
}): Set<string> | null {
  let announced: Set<string> | null = params.reattachedBaselineText
    ? extractSkillReminderNames(params.reattachedBaselineText)
    : null;
  // reminderTextsMatching restricts the fold to CLI-authored blocks
  // (user/system context messages); an assistant reply byte-shaped like a
  // skills reminder is model output and must not seed or mutate the ledger.
  for (const text of reminderTextsMatching(
    params.retainedHistory,
    (candidate) =>
      isAvailableSkillsReminder(candidate) || isSkillsDeltaReminder(candidate)
  )) {
    if (isAvailableSkillsReminder(text)) {
      announced = extractSkillReminderNames(text);
      continue;
    }
    if (announced !== null) {
      for (const name of extractSkillReminderNames(text)) {
        announced.add(name);
      }
    }
  }
  return announced;
}

/**
 * Decide what to persist about the available-skills listing on a mid-session
 * turn: no ledger yet emits the full baseline, otherwise growth ships as a
 * budgeted append-only delta so the persisted baseline (and the cached
 * prefix) is never rewritten. Removals are deliberately not announced; the
 * listing consolidates at the next baseline, and an empty snapshot against a
 * non-empty ledger stays silent (a failed snapshot is far more likely than
 * every skill vanishing at once).
 */
export function planSkillsAnnouncement(params: {
  announcedSkillNames: ReadonlySet<string> | null;
  currentSkills: Skill[];
  currentReminder: string;
  workingTokenLimit?: number;
  priority?: (skill: Skill) => number;
}): SkillsAnnouncement {
  const { announcedSkillNames, currentSkills, currentReminder } = params;
  if (announcedSkillNames === null) {
    return currentReminder === ''
      ? { kind: 'none' }
      : { kind: 'full', text: currentReminder };
  }

  const addedSkills = getModelInvocableSkills(currentSkills).filter(
    (skill) => !announcedSkillNames.has(formatSkillName(skill))
  );
  if (addedSkills.length === 0) {
    return { kind: 'none' };
  }
  return {
    kind: 'delta',
    text: buildSkillsDeltaReminder(addedSkills, {
      workingTokenLimit: params.workingTokenLimit,
      priority: params.priority,
    }),
  };
}
