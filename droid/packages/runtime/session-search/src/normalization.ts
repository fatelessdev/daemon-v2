import {
  SYSTEM_REMINDER_END,
  SYSTEM_REMINDER_START,
} from '@factory/droid-sdk-core/protocol/droid';

/**
 * Strip every complete system reminder block from a string, wherever it
 * appears. Used for user/system-authored text, tool results, and documents.
 * Assistant text is never stripped, so a reminder the model itself wrote is
 * preserved.
 */
export function stripSystemReminders(text: string): string {
  if (!text) return text;

  // Remove any system reminder blocks, including the markers.
  let out = '';
  let cursor = 0;
  while (cursor < text.length) {
    const start = text.indexOf(SYSTEM_REMINDER_START, cursor);
    if (start < 0) {
      out += text.slice(cursor);
      break;
    }
    const end = text.indexOf(
      SYSTEM_REMINDER_END,
      start + SYSTEM_REMINDER_START.length
    );
    if (end < 0) {
      // Unclosed start tag: keep the remainder as literal text rather than
      // truncating it. Reminders are always emitted as matched pairs, so an
      // unmatched start tag can only come from legitimate content.
      out += text.slice(cursor);
      break;
    }
    out += text.slice(cursor, start);
    cursor = end + SYSTEM_REMINDER_END.length;
  }
  return out;
}

export function normalizeForIndex(text: string): string {
  return stripSystemReminders(text).trim();
}
