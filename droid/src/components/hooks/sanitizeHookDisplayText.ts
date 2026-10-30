import { sanitizeTerminalDisplayText } from '@/utils/sanitizeTerminalDisplayText';

const HOOK_DISPLAY_SANITIZE_OPTIONS = { stripSgr: true } as const;

export function sanitizeHookDisplayText(text: string): string {
  return sanitizeTerminalDisplayText(text, HOOK_DISPLAY_SANITIZE_OPTIONS);
}
