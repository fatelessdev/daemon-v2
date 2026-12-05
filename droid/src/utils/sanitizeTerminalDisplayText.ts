import { logError } from '@factory/logging';
import { sanitizeTerminalText } from '@factory/utils/text';

/**
 * Sanitizes text for terminal display. Set `stripSgr` for security-sensitive
 * surfaces where styling could conceal content.
 */
export function sanitizeTerminalDisplayText(
  text: string,
  options: { stripSgr?: boolean; preserveTabs?: boolean } = {}
): string {
  if (typeof text !== 'string') {
    logError('Expected string input for sanitizeTerminalDisplayText', {
      value: typeof text,
    });
    return sanitizeTerminalText(String(text ?? ''), options);
  }

  return sanitizeTerminalText(text, options);
}
