import { z } from 'zod';

import {
  SYSTEM_REMINDER_END,
  SYSTEM_REMINDER_START,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  MessageContentBlockType,
  MessageRole,
  MessageVisibility,
  type FactoryDroidMessage,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { isStandaloneSystemReminderText } from '@factory/utils/session';

import { SYSTEM_REMINDER_MESSAGE_ID_PREFIX } from '@/constants/constants';
import { IdeContextState } from '@/hooks/types';
import { getFileTimestampTracker } from '@/services/FileTimestampTracker';
import { escapeUserMessageSystemTags } from '@/utils/escapeUserMessageSystemTags';
import type {
  AnnouncedSetSentinels,
  PlanAnnouncedSetReminderOptions,
} from '@/utils/types';

import type { WorktreeSessionInfo } from '@factory/runtime/git';

/**
 * Wraps text in system reminder tags.
 * @param text - The text to wrap
 * @returns Text wrapped in SYSTEM_REMINDER_START and SYSTEM_REMINDER_END tags
 */
export function wrapInSystemReminder(text: string): string {
  return `${SYSTEM_REMINDER_START}${text}${SYSTEM_REMINDER_END}`;
}

/**
 * Whether text is exactly one system-reminder block authored by the CLI.
 *
 * The rule itself lives in `@factory/utils/session` because the daemon reads
 * the same persisted transcripts without access to CLI-only modules; both
 * sides must agree on what counts as a reminder or a turn's boundary moves
 * depending on who reads it.
 */
export function isStandaloneSystemReminder(text: string): boolean {
  return isStandaloneSystemReminderText(text);
}

/**
 * Whether a text block is a system reminder opening with the given stable
 * sentinel first line. First-line matching (never a mid-text phrase search)
 * ensures a block that merely quotes a reminder is not mistaken for one.
 */
export function isReminderWithSentinel(
  text: string,
  sentinel: string
): boolean {
  return text.startsWith(`${SYSTEM_REMINDER_START}\n${sentinel}`);
}

/**
 * Canonical (deduped, sorted) form of an announced item set. Canonicalizing
 * before announcing or comparing makes the set order-insensitive, so source
 * reordering or duplicate emissions cannot masquerade as a state change.
 */
export function canonicalizeAnnouncedSet(items: readonly string[]): string[] {
  return [...new Set(items)].sort((a, b) => a.localeCompare(b));
}

/**
 * Sentinel line carrying the canonical announced set as JSON, e.g.
 * `MCP authentication status: ["github","linear"]`. JSON keeps the set
 * machine-parseable whatever the items contain; the set is for later turns'
 * planners, the body below it is for the model.
 */
export function formatAnnouncedSetLine(
  sentinel: string,
  items: readonly string[]
): string {
  return `${sentinel} ${JSON.stringify(items)}`;
}

/**
 * Parse the canonical item set from a persisted announced-state reminder.
 * Null when the set cannot be recovered (legacy status blocks carried no set
 * on the sentinel line); a bare update sentinel parses as the empty set,
 * because legacy updates only ever announced a full resolution.
 */
export function parseAnnouncedSetLine(
  text: string,
  sentinels: AnnouncedSetSentinels
): string[] | null {
  const sentinelLine = text.split('\n')[1] ?? '';
  const sentinel = sentinelLine.startsWith(sentinels.status)
    ? sentinels.status
    : sentinelLine.startsWith(sentinels.update)
      ? sentinels.update
      : null;
  if (sentinel === null) {
    return null;
  }
  const remainder = sentinelLine.slice(sentinel.length).trim();
  if (remainder === '') {
    return sentinel === sentinels.update ? [] : null;
  }
  try {
    const parsed = z.array(z.string()).safeParse(JSON.parse(remainder));
    if (!parsed.success) {
      return null;
    }
    return canonicalizeAnnouncedSet(parsed.data);
  } catch {
    return null;
  }
}

/**
 * Generic planner for an append-only announced-set reminder: given the last
 * announced block in the retained transcript and the canonical set of items
 * currently in that state, decide what to append.
 *
 * Diffed per item set, not per rendered text: a change appends an update
 * naming the transition, an unchanged set appends nothing, and oscillations
 * that net out collapse to silence. Legacy blocks without a parseable set
 * fall back to a one-time full-state re-announcement (or a resolution when
 * the set is now empty). `formatStatus` must return null for an empty set;
 * `formatUpdate([], [])` must render the full-resolution notice.
 *
 * Latest-state-wins variant: the last announced block is the whole baseline.
 * Consumers with sets too large to restate (the unified tool catalog) keep a
 * ledger-fold planner instead and share only the line-level helpers.
 */
export function planAnnouncedSetReminder({
  lastAnnouncedState,
  currentItems,
  sentinels,
  format,
}: PlanAnnouncedSetReminderOptions): string | null {
  const current = canonicalizeAnnouncedSet(currentItems);
  if (lastAnnouncedState === null) {
    return format.formatStatus(current);
  }
  const last = parseAnnouncedSetLine(lastAnnouncedState, sentinels);
  if (last === null) {
    if (current.length === 0) {
      return isReminderWithSentinel(lastAnnouncedState, sentinels.status)
        ? format.formatUpdate([], [])
        : null;
    }
    return format.formatStatus(current);
  }
  if (
    last.length === current.length &&
    last.every((item, index) => item === current[index])
  ) {
    return null;
  }
  const currentSet = new Set(current);
  return format.formatUpdate(
    last.filter((item) => !currentSet.has(item)),
    current
  );
}

/**
 * Whether a message is a surface the CLI ever authors system reminders on
 * (user-role context messages; system role included defensively). Every
 * reminder fold, prune, dedupe, and collapse scan restricts itself to these:
 * assistant/tool text byte-shaped like a reminder is model output and must
 * not pose as, suppress, or delete a real one.
 */
export function isReminderScopedMessage(
  message: Pick<FactoryDroidMessage, 'role'>
): boolean {
  return (
    message.role === MessageRole.User || message.role === MessageRole.System
  );
}

/**
 * Whether the CLI authored this message as a reminder carrier: an LLM-only
 * user/system row, or a system row persisted under
 * {@link SYSTEM_REMINDER_MESSAGE_ID_PREFIX}. Scans that act on a reminder's
 * text (rewrite, dedupe, collapse) restrict themselves to these: a visible
 * user message can quote a reminder byte for byte and must stay verbatim.
 */
export function isTrustedReminderMessage(
  message: Pick<FactoryDroidMessage, 'id' | 'role' | 'visibility'>
): boolean {
  return (
    isReminderScopedMessage(message) &&
    (message.visibility === MessageVisibility.LLMOnly ||
      (message.role === MessageRole.System &&
        message.id.startsWith(SYSTEM_REMINDER_MESSAGE_ID_PREFIX)))
  );
}

/**
 * Every text block in `messages` matched by `matches`, in transcript order.
 * Only user/system messages are considered ({@link isReminderScopedMessage}):
 * model/tool text must not pose as announced reminder state. Used by
 * planners that fold announced state across all retained blocks.
 */
export function reminderTextsMatching(
  messages: readonly FactoryDroidMessage[],
  matches: (text: string) => boolean
): string[] {
  const texts: string[] = [];
  for (const message of messages) {
    if (!isReminderScopedMessage(message)) continue;
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (block.type === MessageContentBlockType.Text && matches(block.text)) {
        texts.push(block.text);
      }
    }
  }
  return texts;
}

/**
 * Latest text block in `messages` matched by `matches`, or null. Finds the
 * most recent persisted copy of a live-state reminder so a new state is
 * appended only when it actually changed.
 */
export function lastReminderTextMatching(
  messages: readonly FactoryDroidMessage[],
  matches: (text: string) => boolean
): string | null {
  const texts = reminderTextsMatching(messages, matches);
  return texts.length > 0 ? texts[texts.length - 1] : null;
}

function getLocalDateString(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function getUtcDateString(date: Date): string {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const day = String(date.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function formatCurrentDateReminder(date = new Date()): string {
  const today = getLocalDateString(date);
  return wrapInSystemReminder(
    `Current date: ${today}. Use it for time-sensitive web searches.`
  );
}

/**
 * Shape-only match for a current-date reminder block, whatever date it
 * carries. `isCurrentDateReminderForDate` matches only TODAY's rendering, so
 * a history rebuilt from disk on a later day would misclassify its stale
 * date block as stable content; volatility detection must be date-agnostic.
 */
export function isCurrentDateReminderText(text: string): boolean {
  return (
    text.startsWith(`${SYSTEM_REMINDER_START}Current date: `) ||
    // Legacy format, kept so sessions resumed across the format change
    // still classify their pre-upgrade block as volatile.
    text.includes('IMPORTANT - Current date for web search relevance:')
  );
}

export function isCurrentDateReminderForDate(
  text: string,
  date = new Date()
): boolean {
  const localDate = getLocalDateString(date);
  // Recognize both the current `Current date:` format and the legacy
  // `Today's date is ...` format (which used a UTC date string). A session
  // resumed across the format change would otherwise keep its pre-upgrade
  // block and see two dates until compaction removes the old copy.
  if (text.includes('Current date:')) {
    return text.includes(`Current date: ${localDate}.`);
  }
  if (text.includes('IMPORTANT - Current date for web search relevance:')) {
    return (
      text.includes(`Today's date is ${localDate}.`) ||
      text.includes(`Today's date is ${getUtcDateString(date)}.`)
    );
  }
  return false;
}

/**
 * Formats IDE context information into a system reminder message
 * @param activeFile - The currently active file in the IDE
 * @param selection - Optional selection information for the active file
 * @returns Formatted system reminder message, or empty string if no active file
 *
 * The path and selection are IDE-supplied bytes and the caller wraps the
 * returned body in reminder tags, so a literal delimiter inside them would
 * open or close that reminder early. Escaping runs after truncation so the
 * character budget still measures the raw selection.
 */
export function formatIdeContextMessage(
  activeFile: IdeContextState['activeFile'],
  selection?: IdeContextState['activeFileSelection']
): string {
  if (!activeFile) return '';

  let message = `The user opened the file ${activeFile.path} in the IDE.`;

  // Add selection context if available
  if (selection && selection.selectedText) {
    const lineCount = selection.endLine - selection.startLine + 1;
    const charCount = selection.selectedText.length;
    const MAX_CHARS = 4000;

    let textToShow = selection.selectedText;
    let truncationNote = '';

    if (charCount > MAX_CHARS) {
      textToShow = selection.selectedText.slice(0, MAX_CHARS);
      truncationNote = `\n... (truncated, showing ${MAX_CHARS} of ${charCount} characters)`;
    }

    if (lineCount === 1) {
      message += ` The user has selected text on line ${selection.startLine + 1}:\n${textToShow}${truncationNote}`;
    } else {
      message += ` The user has selected ${lineCount} lines (${selection.startLine + 1}-${selection.endLine + 1}):\n${textToShow}${truncationNote}`;
    }
  }

  message += '\nThis may or may not be related to the current task.';
  return escapeUserMessageSystemTags(message);
}

/**
 * Shape-only match for an IDE opened-file reminder block, whatever file or
 * selection it carries. This remains for histories persisted before IDE
 * reminders moved from context messages onto their associated user turns, so
 * cache-pin re-derivation can classify the legacy block without exact bytes.
 */
export function isIdeContextReminderText(text: string): boolean {
  return text.startsWith(`${SYSTEM_REMINDER_START}\nThe user opened the file `);
}

/**
 * Generates a system reminder for files that have been changed externally
 * @returns Formatted system reminder about external file changes, or empty string if no changes
 */
export async function formatFileChangeReminder(): Promise<string> {
  const tracker = getFileTimestampTracker();
  const changedFiles = await tracker.getRecentlyChangedFiles();

  if (changedFiles.length === 0) {
    return '';
  }

  if (changedFiles.length === 1) {
    return escapeUserMessageSystemTags(
      `IMPORTANT: The file ${changedFiles[0]} has been modified externally since you last accessed it. It's strongly advised to use the Read tool to review the latest version before making any edits.`
    );
  }

  const fileList = changedFiles.map((f) => `  - ${f}`).join('\n');
  return escapeUserMessageSystemTags(
    `IMPORTANT: The following files have been modified externally since you last accessed them:\n${fileList}\nIt's strongly advised to use the Read tool to review the latest versions before making any edits.`
  );
}

/**
 * Formats a system reminder for git worktree sessions.
 * Tells the model it is operating in an isolated worktree and should not
 * navigate back to the original repository root.  When the worktree was
 * freshly created, also hints that project dependencies may need to be
 * installed before builds or tests will work.
 */
export function formatWorktreeReminder(
  worktreeInfo: WorktreeSessionInfo
): string {
  let message =
    `You are working inside a git worktree at ${worktreeInfo.path} (branch: ${worktreeInfo.branch}). ` +
    `This is an isolated working copy of the repository. ` +
    `Always run commands from this directory — do not change into the original repository root at ${worktreeInfo.repoRoot}.`;

  if (worktreeInfo.isNewlyCreated) {
    message +=
      `\nThis worktree was just created and may not have project dependencies installed. ` +
      `If builds, tests, or tooling fail with missing-module errors, install dependencies first.`;
  }

  return escapeUserMessageSystemTags(message);
}

/**
 * Body of the model-only reminder a tool attaches beside its result
 * (`llmReminders`) when the secret scrubber actually modified its output. Tells the model what the asterisks
 * mean, not to infer redacted content, and how to preserve a redaction
 * through edit tools.
 */
export function formatSecretRedactionReminder(): string {
  return [
    'Some `*` characters in this output may be redactions, not literal asterisks.',
    'Do not infer or rewrite redacted content.',
    'To preserve a redaction when editing this content, copy the `*` run verbatim into `old_str` — edit tools match against the redacted view and write the original bytes to disk.',
  ].join(' ');
}

/**
 * Body of the model-only reminder Grep and Glob attach beside their results
 * when the runner's stderr says they may be incomplete: ripgrep's own
 * diagnostics (paths it could not read, ignore files it could not parse,
 * patterns it could not match) and the runner's notices that it cut the
 * output (a buffer overflow, a path cap), as the runner sanitized them. The
 * introduction names neither source: the body carries the cause. Undefined
 * when stderr is empty.
 */
export function formatRipgrepDiagnosticsReminder(
  stderr: string
): string | undefined {
  const diagnostics = stderr.trim();
  if (!diagnostics) {
    return undefined;
  }
  return `These search results may be incomplete; the search reported:\n${diagnostics}`;
}
