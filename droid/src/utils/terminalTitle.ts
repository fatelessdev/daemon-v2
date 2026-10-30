import { getAgentProcessHost } from '@/runtime/agent/AgentRuntimeScope';
import type { AgentTerminalStream } from '@/runtime/agent/types';
import { sanitizeInlineText } from '@/utils/sanitizeInlineText';

const DEFAULT_TAB_TITLE = 'Droid';

let sessionTabTitle: string | null | undefined;
let screenTabTitle: string | null = null;

/**
 * The host terminal's stdout, or null when there is none to title: a
 * renderless or piped run, or an in-process agent, whose session must not
 * touch the host's tab or the title it remembers.
 */
function getTitledStdout(): AgentTerminalStream | null {
  const { stdout } = getAgentProcessHost();
  return stdout.isTTY ? stdout : null;
}

function sanitizeTitle(title: string | null | undefined): string {
  return sanitizeInlineText(title ?? '').trim();
}

function writeTabTitle(stdout: AgentTerminalStream): void {
  const title =
    sanitizeTitle(screenTabTitle) ||
    sanitizeTitle(sessionTabTitle) ||
    DEFAULT_TAB_TITLE;
  stdout.write(`\x1b]0;⛬ ${title}\x07`);
}

/**
 * Sets the terminal tab/window title (OSC 0, prefixed with ⛬) to the title
 * of the session on screen. A session without a title shows the default, so
 * it never keeps the previous session's title. While a screen title is set,
 * the tab keeps showing it and switches to this title once the screen closes.
 */
export function setTerminalTabTitle(title: string | null | undefined): void {
  const stdout = getTitledStdout();
  if (!stdout) {
    return;
  }
  sessionTabTitle = title;
  writeTabTitle(stdout);
}

/**
 * Shows `title` in the terminal tab in place of the session title while a
 * full-screen view is open; null shows the session title again.
 */
export function setTerminalTabScreenTitle(title: string | null): void {
  const stdout = getTitledStdout();
  if (!stdout) {
    return;
  }
  screenTabTitle = title;
  writeTabTitle(stdout);
}
