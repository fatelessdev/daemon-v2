import {
  SYSTEM_NOTIFICATION_END,
  SYSTEM_NOTIFICATION_START,
  SYSTEM_REMINDER_END,
  SYSTEM_REMINDER_START,
} from '@factory/droid-sdk-core/protocol/droid';

const SYSTEM_TAG_REPLACEMENTS: ReadonlyMap<string, string> = new Map([
  [SYSTEM_REMINDER_START, '&lt;system-reminder&gt;'],
  [SYSTEM_REMINDER_END, '&lt;/system-reminder&gt;'],
  [SYSTEM_NOTIFICATION_START, '&lt;system-notification&gt;'],
  [SYSTEM_NOTIFICATION_END, '&lt;/system-notification&gt;'],
]);

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// One combined pattern so escaping is a single pass over the text instead of
// a split/join round-trip per tag.
const SYSTEM_TAG_PATTERN = new RegExp(
  [...SYSTEM_TAG_REPLACEMENTS.keys()].map(escapeRegExp).join('|'),
  'g'
);

export function escapeUserMessageSystemTags(text: string): string {
  return text.replace(
    SYSTEM_TAG_PATTERN,
    (tag) => SYSTEM_TAG_REPLACEMENTS.get(tag) ?? tag
  );
}

const SYSTEM_BLOCK_PATTERN = new RegExp(
  [
    [SYSTEM_REMINDER_START, SYSTEM_REMINDER_END],
    [SYSTEM_NOTIFICATION_START, SYSTEM_NOTIFICATION_END],
  ]
    .map(
      ([start, end]) => `${escapeRegExp(start)}[\\s\\S]*?${escapeRegExp(end)}`
    )
    .join('|'),
  'g'
);

/**
 * Untrusted text as one line that cannot open or close a system block inside
 * the reminder it is written into.
 */
export function toSafeReminderLine(text: string): string {
  return escapeUserMessageSystemTags(text).replace(/\s+/g, ' ').trim();
}

/** Recovers what the user typed from a persisted user message. */
export function stripUserMessageSystemBlocks(text: string): string {
  return text.replace(SYSTEM_BLOCK_PATTERN, '');
}
