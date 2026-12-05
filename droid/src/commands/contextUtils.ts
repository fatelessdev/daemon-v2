import {
  ContextMapBlockKind,
  SYSTEM_REMINDER_START,
  SYSTEM_REMINDER_END,
} from '@factory/droid-sdk-core/protocol/droid';
import { splitSystemReminders as splitReminderBlocks } from '@factory/utils/messages';

import { isToolCatalogReminder } from '@/agent/deferredTools';
import {
  SKILLS_DELTA_REMINDER_HEADER_PREFIX,
  SKILLS_REMINDER_HEADER_PREFIX,
  SKILLS_REMOVED_REMINDER_HEADER,
} from '@/skills/constants';
import { isAvailableSubagentsReminder } from '@/tools/descriptions/taskToolDescription';
import {
  DYNAMIC_GUIDELINES_HEADER,
  DYNAMIC_SKILLS_HEADER,
} from '@/utils/constants';
import type { SystemReminder, SystemReminderKind } from '@/utils/types';

// Every CLI-rendered skills catalog opens with its header line. A mixed
// discovery block (guidelines followed by skills) opens with the guidelines
// header instead and keeps counting as instruction-file text.
const SKILLS_CATALOG_HEADERS = [
  SKILLS_REMINDER_HEADER_PREFIX,
  SKILLS_DELTA_REMINDER_HEADER_PREFIX,
  SKILLS_REMOVED_REMINDER_HEADER,
  DYNAMIC_SKILLS_HEADER,
  'Available skills for the Skill tool',
];

export function formatPercent(tokens: number, total: number): string {
  if (total === 0) return '0.0%';
  const pct = (tokens / total) * 100;
  if (pct < 0.1 && tokens > 0) return '<0.1%';
  return `${pct.toFixed(1)}%`;
}

export function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Splits a text block into its system reminders and the text around them. */
export function splitSystemReminders(text: string): {
  reminders: SystemReminder[];
  rest: string;
} {
  const { text: rest, bodies } = splitReminderBlocks(text);
  return {
    rest,
    reminders: bodies.map((body) => ({
      body,
      text: `${SYSTEM_REMINDER_START}${body}${SYSTEM_REMINDER_END}`,
    })),
  };
}

/**
 * The context-map block a system reminder belongs to, read from its opening
 * header. Undefined for deferred-tool listings, which count with the tool
 * schemas they stand in for. The map carves the instruction files out of any
 * reminder that carries them, so only a discovery reminder, whose header just
 * frames its files, opens as instructions.
 */
export function classifySystemReminder(
  body: string
): SystemReminderKind | undefined {
  const trimmed = body.trimStart();
  const text = `${SYSTEM_REMINDER_START}${body}${SYSTEM_REMINDER_END}`;
  if (SKILLS_CATALOG_HEADERS.some((header) => trimmed.startsWith(header))) {
    return ContextMapBlockKind.Skills;
  }
  if (isAvailableSubagentsReminder(text)) {
    return ContextMapBlockKind.Agents;
  }
  if (isToolCatalogReminder(text)) {
    return undefined;
  }
  if (trimmed.startsWith(DYNAMIC_GUIDELINES_HEADER)) {
    return ContextMapBlockKind.Instructions;
  }
  return ContextMapBlockKind.Environment;
}
