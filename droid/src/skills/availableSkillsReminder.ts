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
  SKILLS_REMOVED_REMINDER_HEADER,
} from '@/skills/constants';
import { SkillStatus } from '@/skills/enums';
import { resolveSkillByName } from '@/skills/resolveEffectiveSkills';
import {
  formatSkillName,
  isShownTriggerCurrent,
  renderSkillEntriesWithinBudget,
} from '@/skills/skillListingRenderer';
import type { SkillListingOptions, SkillsAnnouncement } from '@/skills/types';
import {
  isReminderWithSentinel,
  reminderTextsMatching,
} from '@/utils/systemReminderUtils';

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

export async function getAvailableSkillsForReminder(): Promise<Skill[]> {
  const skills = getTurnToolContext()
    ? await loadTurnSkills()
    : await resolveFreshTurnSkills();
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
 * by the header it opens with rather than full text: the listing drifts with
 * session tags and budgets, and consumers only need to know a copy is present.
 */
export function isAvailableSkillsReminder(text: string): boolean {
  return isReminderWithSentinel(text, SKILLS_REMINDER_HEADER_PREFIX);
}

/**
 * Whether a text block is an append-only skills delta reminder (see
 * {@link buildSkillsDeltaReminder}), which opens with either of its headers.
 */
export function isSkillsDeltaReminder(text: string): boolean {
  return (
    isReminderWithSentinel(text, SKILLS_DELTA_REMINDER_HEADER_PREFIX) ||
    isReminderWithSentinel(text, `${SKILLS_REMOVED_REMINDER_HEADER}\n`)
  );
}

/**
 * Append-only delta reminder for skills that became available, or whose entry
 * changed, mid-session, then for the names the earlier list shows that the
 * Skill tool no longer activates. Entries reuse the baseline's budgeted
 * rendering so a delta cannot outgrow the listing contract; production
 * callers go through {@link planSkillsAnnouncement}.
 */
export function buildSkillsDeltaReminder(
  owedSkills: Skill[],
  removedNames: readonly string[] = [],
  options: SkillListingOptions = {}
): string {
  const sections = [
    ...(owedSkills.length > 0
      ? [
          SKILLS_DELTA_REMINDER_HEADER,
          renderSkillEntriesWithinBudget(owedSkills, options),
        ]
      : []),
    ...(removedNames.length > 0
      ? [SKILLS_REMOVED_REMINDER_HEADER, ...removedNames]
      : []),
  ];
  if (sections.length === 0) {
    return '';
  }
  return `${SYSTEM_REMINDER_START}
${sections.join('\n')}
${SYSTEM_REMINDER_END}`;
}

/**
 * What earlier renderers showed in place of a missing description; it says no
 * more than a bare name.
 */
const LEGACY_MISSING_DESCRIPTION_TRIGGER = 'No description provided';

/**
 * Parse a skills-shaped reminder (baseline or delta): `entries` maps each
 * skill name it lists to the trigger shown for it, `null` for a bare name,
 * and `removed` holds the names a delta's removal section drops. One
 * `name: trigger` (or bare `name`) line per skill after the header, so the
 * first ": " ends the name. Reminders persisted by earlier versions carry
 * older header wording, so the header is matched by prefix;
 * {@link formatSkillName} collapses whitespace, so names round-trip.
 */
export function extractSkillReminderEntries(reminderText: string): {
  entries: Map<string, string | null>;
  removed: string[];
} {
  const entries = new Map<string, string | null>();
  const removed: string[] = [];
  const lines = reminderText.split('\n');
  const headerIndex = lines.findIndex(
    (line) =>
      line.startsWith(SKILLS_REMINDER_HEADER_PREFIX) ||
      line.startsWith(SKILLS_DELTA_REMINDER_HEADER_PREFIX) ||
      line === SKILLS_REMOVED_REMINDER_HEADER
  );
  if (headerIndex < 0) return { entries, removed };
  let removing = lines[headerIndex] === SKILLS_REMOVED_REMINDER_HEADER;
  for (const line of lines.slice(headerIndex + 1)) {
    if (line === SYSTEM_REMINDER_END) break;
    if (!line.trim()) continue;
    if (line === SKILLS_REMOVED_REMINDER_HEADER) {
      removing = true;
      continue;
    }
    if (removing) {
      removed.push(line);
      continue;
    }
    const separatorIndex = line.indexOf(': ');
    if (separatorIndex < 0) {
      entries.set(line, null);
      continue;
    }
    const trigger = line.slice(separatorIndex + 2);
    entries.set(
      line.slice(0, separatorIndex),
      trigger === LEGACY_MISSING_DESCRIPTION_TRIGGER ? null : trigger
    );
  }
  return { entries, removed };
}

/**
 * The trigger the model was last shown for each skill: the reminder-scoped
 * skills blocks of `shownHistory` folded in order (a baseline resets the map,
 * a delta overrides the names it lists and drops the names it removes).
 * `shownHistory` is the history as a request shows it, the projection request
 * assembly's `projectRetainedSkillsReminders` builds. `null` means no listing
 * was ever shown.
 */
export function deriveShownSkillEntries(
  shownHistory: readonly FactoryDroidMessage[]
): Map<string, string | null> | null {
  let shown: Map<string, string | null> | null = null;
  // reminderTextsMatching restricts the fold to CLI-authored blocks
  // (user/system context messages); an assistant reply byte-shaped like a
  // skills reminder is model output and must not seed or mutate the ledger.
  for (const text of reminderTextsMatching(
    shownHistory,
    (candidate) =>
      isAvailableSkillsReminder(candidate) || isSkillsDeltaReminder(candidate)
  )) {
    const { entries, removed } = extractSkillReminderEntries(text);
    if (isAvailableSkillsReminder(text)) {
      shown = entries;
      continue;
    }
    if (shown !== null) {
      for (const [name, trigger] of entries) {
        shown.set(name, trigger);
      }
      for (const name of removed) {
        shown.delete(name);
      }
    }
  }
  return shown;
}

/**
 * Whether the model's last-shown entry for `skill` is out of date: absent, or
 * carrying a trigger the current description no longer bears out. A bare name
 * is never stale: the budget may have dropped the trigger, and re-rendering
 * under the same budget could drop it again, so treating it as stale would
 * re-announce every turn.
 */
function isShownEntryStale(
  skill: Skill,
  shownEntries: ReadonlyMap<string, string | null>
): boolean {
  const shownTrigger = shownEntries.get(formatSkillName(skill));
  if (shownTrigger === undefined) return true;
  return shownTrigger !== null && !isShownTriggerCurrent(skill, shownTrigger);
}

/**
 * Decide what to persist about the available-skills listing on a mid-session
 * turn: nothing shown yet emits the full baseline, otherwise new skills,
 * skills whose shown trigger went stale, and shown names the Skill tool no
 * longer activates ship as a budgeted append-only delta so the persisted
 * baseline (and the cached prefix) is never rewritten. A summary's saved
 * listing outlives the process that read it, so a skill deleted or renamed
 * since is announced gone rather than left to answer not-found. A shown name
 * that is no longer advertised but still activates (a skill that turned off
 * model invocation, a rename `sanitizeSkillName` maps back) stays listed.
 *
 * `currentSkills` is the advertised read, `null` when it failed; a failed
 * read announces nothing. `readSkillToolSkills` returns what the Skill tool
 * resolves names against, `null` when that read failed, and is called only
 * when a shown name is no longer advertised.
 */
export async function planSkillsAnnouncement(params: {
  shownSkillEntries: ReadonlyMap<string, string | null> | null;
  currentSkills: Skill[] | null;
  currentReminder: string;
  readSkillToolSkills: () => Promise<Skill[] | null>;
  workingTokenLimit?: number;
  priority?: (skill: Skill) => number;
}): Promise<SkillsAnnouncement> {
  const { shownSkillEntries, currentSkills, currentReminder } = params;
  if (shownSkillEntries === null) {
    return currentReminder === ''
      ? { kind: 'none' }
      : { kind: 'full', text: currentReminder };
  }
  if (currentSkills === null) {
    return { kind: 'none' };
  }

  const current = getModelInvocableSkills(currentSkills);
  const owedSkills = current.filter((skill) =>
    isShownEntryStale(skill, shownSkillEntries)
  );
  const advertisedNames = new Set(current.map(formatSkillName));
  const unadvertisedNames = [...shownSkillEntries.keys()].filter(
    (name) => !advertisedNames.has(name)
  );
  const skillToolSkills =
    unadvertisedNames.length > 0 ? await params.readSkillToolSkills() : null;
  const removedNames =
    skillToolSkills === null
      ? []
      : unadvertisedNames.filter(
          (name) =>
            resolveSkillByName(skillToolSkills, name)?.status !==
            SkillStatus.Enabled
        );
  if (owedSkills.length === 0 && removedNames.length === 0) {
    return { kind: 'none' };
  }
  return {
    kind: 'delta',
    text: buildSkillsDeltaReminder(owedSkills, removedNames, {
      workingTokenLimit: params.workingTokenLimit,
      priority: params.priority,
    }),
  };
}
