import { CloudSyncSessionIdSchema } from '@factory/common/api/prem';
import { ToolExecutionErrorType } from '@factory/common/session';
import { readSessionCliToolSchema } from '@factory/droid-core/tools/definitions/cli/schema';
import { DraftToolFeedbackType } from '@factory/droid-core/tools/enums';
import { MODEL_TEXT_BUDGET_BYTES } from '@factory/droid-core/tools/utils/constants';
import { SessionArtifactKind } from '@factory/droid-sdk-core/protocol/session';
import {
  MessageContentBlockType,
  MessageRole,
  serializeConversation,
  type ContentBlock,
  type FactoryDroidMessage,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { logInfo } from '@factory/logging';
import {
  HttpStatusCode,
  isFetchErrorWithStatus,
  ToolAbortError,
} from '@factory/logging/errors';
import { assertNever } from '@factory/utils/errors';
import { isRecord } from '@factory/utils/json';
import {
  escapeSystemTags,
  shouldBeVisibleToLLM,
  stripSystemReminders,
  toolResultText,
} from '@factory/utils/messages';
import { scrubSecrets } from '@factory/utils/secretScrubber';
import { truncateString } from '@factory/utils/text';
import { formatTokenCount } from '@factory/utils/usage';

import {
  readBackendSession,
  readBackendSessionMessagePage,
  toSessionId,
} from '@/api/sessions';
import type { BackendSessionRow } from '@/api/types';
import { getI18n } from '@/i18n';
import type {
  CliClientSpecificToolDependencies,
  CliClientToolDependencies,
} from '@/tools/types';
import { sanitizeTerminalDisplayText } from '@/utils/sanitizeTerminalDisplayText';

import type {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';

/** The messages endpoint's largest page. */
const PAGE_MESSAGES = 100;
/**
 * Transcript bytes per result: the tool's result budget less room for the
 * header, cursor line, message separators, and escaping. A fuller page would
 * lose its middle messages to the result seam, behind a cursor that has
 * already passed them.
 */
const PAGE_BYTES = MODEL_TEXT_BUDGET_BYTES - 4 * 1024;
const SERIALIZE_OPTIONS = { neutralLabels: true };
const MAX_TOOL_INPUT_STRING_CHARS = 200;
const MAX_TOOL_RESULT_CHARS = 500;

/**
 * Scrubs the whole string before cutting: a private key is recognized only
 * with its END line, which can sit kilobytes past the cut.
 */
function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  const scrubbed = scrubSecrets(text);
  const kept = truncateString(scrubbed, max);
  return kept.length < scrubbed.length
    ? `${kept}[… ${scrubbed.length - kept.length} more chars]`
    : kept;
}

function cutStrings(record: Record<string, unknown>): Record<string, unknown> {
  const cutValue = (value: unknown): unknown => {
    if (typeof value === 'string') {
      return cut(value, MAX_TOOL_INPUT_STRING_CHARS);
    }
    if (Array.isArray(value)) return value.map(cutValue);
    return isRecord(value) ? cutStrings(value) : value;
  };
  return Object.fromEntries(
    Object.entries(record).map(([key, value]) => [key, cutValue(value)])
  );
}

function condenseBlock(
  role: MessageRole,
  block: ContentBlock
): ContentBlock | null {
  switch (block.type) {
    case MessageContentBlockType.Text: {
      const text = (
        role === MessageRole.User
          ? stripSystemReminders(block.text)
          : block.text
      ).trim();
      return text ? { ...block, text } : null;
    }
    case MessageContentBlockType.ToolUse:
      return { ...block, input: cutStrings(block.input) };
    case MessageContentBlockType.ToolResult:
      return {
        ...block,
        modelContent: cut(
          block.modelContent ?? toolResultText(block.content, 'placeholder'),
          MAX_TOOL_RESULT_CHARS
        ),
      };
    case MessageContentBlockType.Document:
      return { type: MessageContentBlockType.Text, text: '[document]' };
    case MessageContentBlockType.Image:
      return block;
    case MessageContentBlockType.Thinking:
    case MessageContentBlockType.RedactedThinking:
      return null;
    default:
      return assertNever(block);
  }
}

/**
 * The message as the session's model read it, with reminders and reasoning
 * left out and long tool input and output cut. Script runs store their nested
 * calls as user-only rows, so the visibility filter keeps only the outer
 * Script call.
 */
function condenseMessage(
  message: FactoryDroidMessage
): FactoryDroidMessage | null {
  if (message.role === MessageRole.System || !shouldBeVisibleToLLM(message)) {
    return null;
  }
  const content = message.content
    .map((block) => condenseBlock(message.role, block))
    .filter((block) => block !== null);
  return content.length > 0 ? { ...message, content } : null;
}

/**
 * What was read, ahead of the transcript so the cut tool preview a person
 * sees names the session rather than the first message on the page.
 */
function sessionHeader(session: BackendSessionRow): string {
  const facts = [`updated ${new Date(session.updatedAt).toISOString()}`];
  if (session.droidStatus) facts.unshift(session.droidStatus);
  if (session.messagesCount !== undefined) {
    facts.push(`${session.messagesCount} messages`);
  }
  if (session.factoryCredits !== undefined) {
    facts.push(
      `${formatTokenCount(Math.round(session.factoryCredits))} credits`
    );
  }
  const pullRequests = (session.artifacts ?? [])
    .filter((artifact) => artifact.kind === SessionArtifactKind.PullRequest)
    .map((artifact) => artifact.url);
  return [
    // One line, so a title's blank line cannot end the header paragraph.
    `Session ${session.id}: ${session.title ? `"${session.title.replace(/\s+/g, ' ')}"` : 'untitled'}`,
    facts.join(' · '),
    ...(pullRequests.length > 0
      ? [`Pull requests: ${pullRequests.join(', ')}`]
      : []),
  ].join('\n');
}

function errorFeedback(
  errorType: ToolExecutionErrorType,
  llmError: string,
  userError: string
): DraftToolFeedback<string> {
  return {
    type: DraftToolFeedbackType.Result,
    isError: true,
    errorType,
    llmError,
    userError,
  };
}

export class ReadSessionCliExecutor implements ClientToolExecutor<
  CliClientSpecificToolDependencies,
  string
> {
  async *execute(
    dependencies: Pick<CliClientToolDependencies, 'abortSignal'>,
    parameters: Record<string, unknown>
  ): AsyncGenerator<DraftToolFeedback<string>> {
    const signal = dependencies.abortSignal;
    if (signal?.aborted) throw new ToolAbortError('Cancelled');
    const parsed = readSessionCliToolSchema.safeParse(parameters);
    const id = CloudSyncSessionIdSchema.safeParse(
      parsed.success ? toSessionId(parsed.data.session) : undefined
    );
    if (!parsed.success || !id.success) {
      yield errorFeedback(
        ToolExecutionErrorType.InvalidParameterLLMError,
        'session must be a session ID or a Factory session link',
        getI18n().t('common:sessionRead.invalidSession')
      );
      return;
    }
    const sessionId = id.data;

    const startedAt = performance.now();
    const notFound = errorFeedback(
      ToolExecutionErrorType.NoResultsFoundError,
      `Session ${sessionId} was not found, is not synced, or is not shared with you or your organization.`,
      getI18n().t('common:sessionRead.notFound')
    );
    let session: BackendSessionRow | null;
    let page: Awaited<ReturnType<typeof readBackendSessionMessagePage>>;
    try {
      [session, page] = await Promise.all([
        readBackendSession(sessionId, { signal }),
        readBackendSessionMessagePage({
          sessionId,
          limit: PAGE_MESSAGES,
          cursor: parsed.data.cursor,
          signal,
        }),
      ]);
    } catch (error) {
      if (signal?.aborted) throw new ToolAbortError('Cancelled');
      if (isFetchErrorWithStatus(error, [HttpStatusCode.NotFound])) {
        yield notFound;
        return;
      }
      throw error;
    }
    if (session === null) {
      yield notFound;
      return;
    }

    // Pages run newest first. The first message is kept even when it alone
    // exceeds the budget, so paging always moves on.
    const messages: FactoryDroidMessage[] = [];
    let nextCursor = page.nextCursor;
    let bytes = 0;
    for (const stored of page.messages) {
      const message = condenseMessage(stored);
      if (message === null) continue;
      bytes += Buffer.byteLength(
        serializeConversation([message], SERIALIZE_OPTIONS)
      );
      const oldestKept = messages[0];
      if (oldestKept && bytes > PAGE_BYTES) {
        nextCursor = oldestKept.id;
        break;
      }
      messages.unshift(message);
    }
    logInfo('[Tool] ReadSession read a session page', {
      toolName: 'ReadSession',
      count: messages.length,
      durationMs: Math.round(performance.now() - startedAt),
    });
    const transcript = [
      sessionHeader(session),
      messages.length > 0
        ? serializeConversation(messages, SERIALIZE_OPTIONS)
        : 'No messages on this page.',
      nextCursor === null
        ? 'This page reaches the start of the session.'
        : `Older messages: ReadSession with cursor "${nextCursor}".`,
    ].join('\n\n');
    yield {
      type: DraftToolFeedbackType.Result,
      isError: false,
      value: sanitizeTerminalDisplayText(
        escapeSystemTags(scrubSecrets(transcript)),
        { stripSgr: true }
      ),
    };
  }
}
