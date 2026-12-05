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
import {
  isStandaloneSystemReminderText,
  SYSTEM_REMINDER_MESSAGE_ID_PREFIX,
} from '@factory/utils/session';

import { IdeContextState, type IdeFileInfo } from '@/hooks/types';
import { getFileTimestampTracker } from '@/services/FileTimestampTracker';
import { OpenFileReminderSource } from '@/utils/enums';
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
 * The last notice among `history`'s messages whose id starts with `prefix`,
 * and the key it told. A notice id is the prefix, its state's key, a colon
 * and a unique suffix; the key may itself contain colons. With `isKey`, an
 * id without a suffix or whose key it rejects is skipped, so a malformed
 * later id doesn't hide an earlier notice.
 */
export function findLatestNotice<T extends { id: string }>(
  history: readonly T[],
  prefix: string,
  isKey?: (key: string) => boolean
): { key: string; message: T } | undefined {
  for (let index = history.length - 1; index >= 0; index--) {
    const message = history[index];
    if (!message?.id.startsWith(prefix)) continue;
    const rest = message.id.slice(prefix.length);
    const colon = rest.lastIndexOf(':');
    const key = rest.slice(0, colon);
    if (!isKey) return { key, message };
    if (colon >= 0 && colon < rest.length - 1 && isKey(key)) {
      return { key, message };
    }
  }
  return undefined;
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
 * Whether a message has a role the CLI ever authors system reminders on
 * (user, plus system defensively). Role only: a visible user message that
 * quotes a reminder passes too. Assistant/tool text byte-shaped like a
 * reminder is model output and never passes. To act on a reminder or to
 * recognize one as the CLI's own, use {@link isTrustedReminderMessage}.
 */
export function isReminderScopedMessage(
  message: Pick<FactoryDroidMessage, 'role'>
): boolean {
  return (
    message.role === MessageRole.User || message.role === MessageRole.System
  );
}

/**
 * Whether this message's metadata marks it as a reminder row: an LLM-only
 * user/system row, or a system row persisted under
 * {@link SYSTEM_REMINDER_MESSAGE_ID_PREFIX}. This is metadata, not
 * provenance: a client can add an LLM-only user message too. Use it for any
 * scan that removes, rewrites, re-sends, dedupes or collapses reminder text,
 * or that reads a reminder as announced state: a visible user message can
 * quote a reminder byte for byte, and it must stay verbatim and never count
 * as announced.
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
 * Every text block in `messages` matched by `matches`, in transcript order,
 * with the id of the row that holds it, from rows whose metadata marks them
 * as reminders ({@link isTrustedReminderMessage}): a visible prompt that
 * quotes a reminder, or model or tool text shaped like one, is not announced
 * state.
 */
export function reminderBlocksMatching(
  messages: readonly FactoryDroidMessage[],
  matches: (text: string) => boolean
): Array<{ text: string; messageId: string }> {
  const blocks: Array<{ text: string; messageId: string }> = [];
  for (const message of messages) {
    if (!isTrustedReminderMessage(message)) continue;
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (block.type === MessageContentBlockType.Text && matches(block.text)) {
        blocks.push({ text: block.text, messageId: message.id });
      }
    }
  }
  return blocks;
}

/** The texts of {@link reminderBlocksMatching}. */
export function reminderTextsMatching(
  messages: readonly FactoryDroidMessage[],
  matches: (text: string) => boolean
): string[] {
  return reminderBlocksMatching(messages, matches).map(({ text }) => text);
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
    text.startsWith(
      `${SYSTEM_REMINDER_START}IMPORTANT - Current date for web search relevance:`
    )
  );
}

export function isCurrentDateReminderForDate(
  text: string,
  date = new Date()
): boolean {
  if (!isCurrentDateReminderText(text)) return false;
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
 * A path as reminder text. A line break in it, including U+2028 and U+2029,
 * would start text that reads as part of the reminder, so a path holding a
 * control character is shown as a JSON string (JSON.stringify leaves DEL, C1
 * controls, U+2028 and U+2029 raw). A plain path that starts with a quote is
 * quoted too, so no two paths render alike, and ordinary Windows paths keep
 * single backslashes. Reminder tags in it are the caller's to escape.
 */
export function formatReminderPath(path: string): string {
  return /^"|[\p{Cc}\u2028\u2029]/u.test(path)
    ? JSON.stringify(path).replace(
        /[\p{Cc}\u2028\u2029]/gu,
        (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`
      )
    : path;
}

const OPEN_FILE_SOURCE_LABEL: Record<OpenFileReminderSource, string> = {
  [OpenFileReminderSource.Ide]: 'the IDE',
  [OpenFileReminderSource.App]: 'the Factory app',
};

/**
 * Formats the file the user has open (in an IDE or the Factory app) into the
 * body of an open-file system reminder.
 * @param activeFile - The file the user has open
 * @param selection - Optional selection in that file (IDE only)
 * @param source - Where the file is open
 * @returns Reminder body, or empty string if no active file
 *
 * The path and selection are client-supplied bytes and the caller wraps the
 * returned body in reminder tags, so a literal delimiter inside them would
 * open or close that reminder early. Escaping runs after truncation so the
 * character budget still measures the raw selection.
 */
export function formatIdeContextMessage(
  activeFile: Pick<IdeFileInfo, 'path'> | null,
  selection?: IdeContextState['activeFileSelection'],
  source: OpenFileReminderSource = OpenFileReminderSource.Ide
): string {
  if (!activeFile) return '';

  // Embedded tags are escaped with the rest of the body below.
  let message = `The user opened the file ${formatReminderPath(activeFile.path)} in ${OPEN_FILE_SOURCE_LABEL[source]}.`;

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
 * Shape-only match for an open-file reminder block, whatever file, source
 * (IDE or Factory app) or selection it carries. Used to find the latest
 * announced open file, and by cache-pin re-derivation to classify legacy
 * blocks persisted in context messages before these reminders moved out of
 * them.
 */
export function isIdeContextReminderText(text: string): boolean {
  return text.startsWith(`${SYSTEM_REMINDER_START}\nThe user opened the file `);
}

type FileChangeReminder = { text: string; accessSeq: number };

/** Whether `text` is a whole open-file reminder, tags included. */
export function isOpenFileReminderText(text: string): boolean {
  return isIdeContextReminderText(text) && isStandaloneSystemReminder(text);
}

const HOOK_STOP_REMINDER_OPENING = `${SYSTEM_REMINDER_START}A hook ended the previous turn: `;

/** The reminder telling the model that a hook ended its turn, and why. */
export function formatHookStopReminder(reason: string): string {
  return `${HOOK_STOP_REMINDER_OPENING}${reason}${SYSTEM_REMINDER_END}`;
}

/** The stop reason a whole {@link formatHookStopReminder} text carries. */
export function hookStopReminderReason(text: string): string | undefined {
  return text.startsWith(HOOK_STOP_REMINDER_OPENING) &&
    isStandaloneSystemReminder(text)
    ? text.slice(HOOK_STOP_REMINDER_OPENING.length, -SYSTEM_REMINDER_END.length)
    : undefined;
}

/**
 * The open-file reminder a CLI-authored reminder row carries, or null.
 * Requiring the trusted row keeps reminder-shaped text the user typed or
 * quoted from counting as an announcement.
 */
export function getOpenFileReminderRowText(
  message: Pick<FactoryDroidMessage, 'id' | 'role' | 'visibility' | 'content'>
): string | null {
  if (!isTrustedReminderMessage(message) || !Array.isArray(message.content)) {
    return null;
  }
  const [block] = message.content;
  return message.content.length === 1 &&
    block?.type === MessageContentBlockType.Text &&
    isOpenFileReminderText(block.text)
    ? block.text
    : null;
}

/**
 * Plans the reminder for files changed externally since their last tracked
 * access, or undefined if none did. It names paths only, so one text can
 * report a later change; `accessSeq`, the newest of those accesses, tells
 * repeats apart.
 */
export async function planFileChangeReminder(): Promise<
  FileChangeReminder | undefined
> {
  const tracker = getFileTimestampTracker();
  const changedFiles = await tracker.getRecentlyChangedFiles();

  if (changedFiles.length === 0) {
    return undefined;
  }

  const text =
    changedFiles.length === 1
      ? `IMPORTANT: The file ${changedFiles[0]} has been modified externally since you last accessed it. It's strongly advised to use the Read tool to review the latest version before making any edits.`
      : `IMPORTANT: The following files have been modified externally since you last accessed them:\n${changedFiles.map((f) => `  - ${f}`).join('\n')}\nIt's strongly advised to use the Read tool to review the latest versions before making any edits.`;
  return {
    text: escapeUserMessageSystemTags(text),
    accessSeq: Math.max(
      ...changedFiles.map(
        (file) => tracker.getTrackedTimestamp(file)?.accessSeq ?? 0
      )
    ),
  };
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
 * Body of the model-only reminder Edit attaches beside its result
 * (`llmReminders`) when it applied an edit to a file whose modification time
 * changed after it was last read.
 */
export function formatEditChangedSinceReadReminder(): string {
  return "This file's modification time changed after you last read it, so its contents may differ from that Read. old_str still matched exactly once in the current contents, so the edit was applied there. Read the file again before an edit that depends on its other contents.";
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
