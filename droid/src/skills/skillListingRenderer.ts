import { SkillLocation } from '@factory/droid-sdk-core/protocol/settings';

import { SKILL_TRIGGER_MAX_CHARS } from '@/skills/constants';
import type { SkillListingOptions } from '@/skills/types';
import { toSafeReminderLine } from '@/utils/escapeUserMessageSystemTags';

import type { Skill } from '@factory/common/settings';

const SKILL_LISTING_BUDGET_FRACTION = 0.015;
const SKILL_LISTING_CHARS_PER_TOKEN = 4;
const SKILL_LISTING_FALLBACK_BUDGET_CHARS = 8000;

export function formatSkillName(skill: Skill): string {
  return toSafeReminderLine(skill.metadata.name);
}

/** Ends every cut description any version of this renderer has shown. */
const TRIGGER_CUT_MARKER = '\u2026';

/**
 * The description as one safe line in author order, capped at
 * {@link SKILL_TRIGGER_MAX_CHARS} code points (not UTF-16 units, so the cut
 * never splits a surrogate pair) including the ellipsis; undefined when the
 * skill has no description. No sentence detection: an activation cue that
 * follows a short summary stays in as long as it fits.
 */
function formatSkillTrigger(skill: Skill): string | undefined {
  const description = toSafeReminderLine(skill.metadata.description ?? '');
  if (!description) return undefined;
  const chars = Array.from(description);
  return chars.length <= SKILL_TRIGGER_MAX_CHARS
    ? description
    : `${chars.slice(0, SKILL_TRIGGER_MAX_CHARS - 1).join('')}${TRIGGER_CUT_MARKER}`;
}

/**
 * Lengths, marker included, of every cut a version of this renderer produced:
 * the original 1024 cap counted UTF-16 code units; later caps (100, 200, and
 * the current one, kept here so a cap change cannot orphan its cuts) count
 * code points.
 */
const CUT_TRIGGER_CODE_UNITS = 1024;
const CUT_TRIGGER_CODE_POINTS = new Set([100, 200, SKILL_TRIGGER_MAX_CHARS]);

function isCutTrigger(trigger: string): boolean {
  return (
    trigger.endsWith(TRIGGER_CUT_MARKER) &&
    (trigger.length === CUT_TRIGGER_CODE_UNITS ||
      CUT_TRIGGER_CODE_POINTS.has(Array.from(trigger).length))
  );
}

/**
 * Whether a trigger shown by any version of this renderer still says what the
 * skill's description says: the whole normalized description, or a cut whose
 * kept prefix the description still starts with, so a cap that changed
 * between versions never reads as an edit.
 * An edit past a cut is not detected; the shown prefix is still accurate.
 * A complete description ending in the marker at a cut length reads as a cut.
 */
export function isShownTriggerCurrent(
  skill: Skill,
  shownTrigger: string
): boolean {
  const description = toSafeReminderLine(skill.metadata.description ?? '');
  return (
    shownTrigger === description ||
    (isCutTrigger(shownTrigger) &&
      description.startsWith(shownTrigger.slice(0, -TRIGGER_CUT_MARKER.length)))
  );
}

/**
 * `name: trigger`, or the bare name without a description. One shape for every
 * skill and location: the listing rides every request, so entries stay to one
 * line that says when to activate; activation returns the full instructions.
 */
export function formatSkillEntry(skill: Skill): string {
  const trigger = formatSkillTrigger(skill);
  const name = formatSkillName(skill);
  return trigger ? `${name}: ${trigger}` : name;
}

const ALWAYS_FULL_SKILL_LOCATIONS = new Set<SkillLocation>([
  SkillLocation.Builtin,
  SkillLocation.Automation,
]);

const SKILL_LOCATION_RANK: Partial<Record<SkillLocation, number>> = {
  [SkillLocation.Project]: 2,
  [SkillLocation.Personal]: 1,
};

/**
 * Plugin skills rank below every personal skill regardless of the location
 * they load into: the user wrote or chose their personal skills, while an org
 * policy can enable dozens of plugin skills at once.
 */
export function skillReminderPriority(skill: Skill): number {
  return skill.pluginId === undefined
    ? (SKILL_LOCATION_RANK[skill.location] ?? 0)
    : 0;
}

/**
 * Reserve space for every name, then spend the remaining budget on triggers.
 * Builtin and automation skills always keep theirs; the rest are upgraded in
 * priority order until the budget runs out, and rendered in input order.
 */
export function renderSkillEntriesWithinBudget(
  skills: Skill[],
  options: SkillListingOptions = {}
): string {
  const budgetChars =
    options.workingTokenLimit !== undefined &&
    Number.isFinite(options.workingTokenLimit) &&
    options.workingTokenLimit > 0
      ? Math.max(
          1,
          Math.floor(
            options.workingTokenLimit *
              SKILL_LISTING_CHARS_PER_TOKEN *
              SKILL_LISTING_BUDGET_FRACTION
          )
        )
      : SKILL_LISTING_FALLBACK_BUDGET_CHARS;
  const entries = skills.map((skill) => ({
    skill,
    full: formatSkillEntry(skill),
    nameOnly: formatSkillName(skill),
  }));
  let remaining =
    budgetChars -
    entries.reduce((sum, entry) => sum + entry.nameOnly.length, 0) -
    (entries.length - 1);
  const upgradeCost = (index: number): number =>
    entries[index].full.length - entries[index].nameOnly.length;
  const keepFull = new Set<number>();
  const budgeted: number[] = [];
  entries.forEach((entry, index) => {
    if (ALWAYS_FULL_SKILL_LOCATIONS.has(entry.skill.location)) {
      keepFull.add(index);
      remaining -= upgradeCost(index);
    } else {
      budgeted.push(index);
    }
  });
  if (options.priority) {
    budgeted.sort(
      (a, b) =>
        options.priority!(entries[b].skill) -
        options.priority!(entries[a].skill)
    );
  }
  for (const index of budgeted) {
    const cost = upgradeCost(index);
    if (cost <= remaining) {
      keepFull.add(index);
      remaining -= cost;
    }
  }
  return entries
    .map((entry, index) => (keepFull.has(index) ? entry.full : entry.nameOnly))
    .join('\n');
}
