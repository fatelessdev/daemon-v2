import { Box, Text } from 'ink';
import { createContext, useContext, useMemo } from 'react';

import { isFailedHookResult } from '@factory/droid-sdk-core/protocol/sessionV2';
import { DroidInteractionMode } from '@factory/droid-sdk-core/protocol/shared';
import {
  parseAskUserAnswerMessageId,
  parseQueuedAskUserRecords,
  QueuedAskUserResolution,
} from '@factory/droid-sdk-core/protocol/tools';
import { Metrics } from '@factory/logging';
import { Metric } from '@factory/logging/metrics/enums';

import { QueuedAskUserRecordMessage } from '@/components/askUser/QueuedAskUserRecordMessage';
import { BashResultDisplay } from '@/components/BashResultDisplay';
import {
  getAbortNoticeDisplayText,
  isAbortNoticeMessage,
} from '@/components/chat/abortNotice';
import { AssistantMessageBody } from '@/components/chat/AssistantMessageBody';
import {
  ASSISTANT_MESSAGE_MARKER,
  USER_BUBBLE_INSET,
} from '@/components/chat/constants';
import { PromptTokenText } from '@/components/chat/promptTokenHighlight';
import { COLORS } from '@/components/chat/themedColors';
import { HorizontalLine } from '@/components/common/HorizontalLine';
import { HookDisplay } from '@/components/HookDisplay';
import {
  drawsHookMessage,
  getVisibleHookIndicesForChatView,
  shouldHideHookMessageFromChatView,
  shouldHideHookMessageFromUserViews,
} from '@/components/hookDisplayUtils';
import { InlineImages } from '@/components/InlineImages';
import { MarkdownText } from '@/components/MarkdownText';
import { OverflowHintText } from '@/components/OverflowHintText';
import { ParallelHooksDisplay } from '@/components/ParallelHooksDisplay';
import { measureMarkdownRows } from '@/components/renderMarkdown';
import {
  highlightSlashCommands,
  TerminalSetupNudgeRow,
} from '@/components/TerminalSetupNudgeRow';
import { ThinkingDisplay } from '@/components/ThinkingDisplay';
import { withoutAgentProfileConnectLinks } from '@/components/tools/implementations/ConnectAppTool';
import { getDetailedViewWindow } from '@/components/tools/implementations/DefaultTool';
import { getMissionMessageHeading } from '@/components/tools/implementations/MissionAgentTools';
import {
  HookEventName,
  HookExecutionStatus,
  MessageRole,
  MessageType,
} from '@/hooks/enums';
import type { HistoryMessage } from '@/hooks/types';
import { useMountEffect } from '@/hooks/useMountEffect';
import { getI18n } from '@/i18n';
import { getSessionService } from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';
import { getThemeEngine } from '@/theme/ThemeEngine';
import { isBashResult } from '@/utils/bash-formatting';
import {
  SPEC_APPROVAL_NOTIFICATION_ID_SUFFIX,
  TOOL_RESULT_INDENT,
} from '@/utils/constants';
import { isScriptOutputImagesMessage } from '@/utils/deriveCliMessages';
import { displayWidth } from '@/utils/displayWidth';
import { parseMarkdown } from '@/utils/markdown/parser';
import {
  getCurrentDocsRoot,
  getThemedMarkdownConfig,
} from '@/utils/markdown/themedConfig';
import { assistantMarkdownText } from '@/utils/mentionedImages';
import {
  getCompactionNoticeLabel,
  getHistoryCompactionNotice,
  getHistoryMessageSourceId,
  getUserMessageImagesMarker,
} from '@/utils/messageUtils';
import { sanitizeTerminalDisplayText } from '@/utils/sanitizeTerminalDisplayText';

interface MessageItemProps {
  message: HistoryMessage;
  contentWidth: number;
  showThinking?: boolean; // Default false
  isDetailedView?: boolean;
}

/**
 * Whether rendered replies count toward the current session's onboarding
 * observation. A surface drawing another session's chat provides false.
 */
export const ObserveOnboardingContext = createContext(true);

function OnboardingResponseRendered({ messageId }: { messageId: string }) {
  useMountEffect(() => {
    const sessionId = getSessionService().getCurrentSessionId();
    if (!sessionId) return;
    Metrics.addToCounter(
      Metric.ONBOARDING_TURN_OBSERVATION_V1,
      1,
      {
        action: 'response-rendered',
        outcome: 'observed',
        source: 'cli_tui',
        sessionId,
        messageId,
      },
      { skipDiskLogging: true }
    );
  });
  return null;
}

const APPROVAL_COMMENT_LABEL_KEY =
  'common:toolDisplay.permission.commentPrefix';

/** A mission message shows this many rendered body rows until Ctrl+O. */
const MISSION_MESSAGE_PREVIEW_ROWS = 8;

interface MissionMessageBubbleProps {
  /** Who sent it: "From mission orchestrator" or "Received message from api". */
  heading: string;
  content: string;
  contentWidth: number;
  isDetailedView: boolean;
}

function MissionMessageBubble({
  heading,
  content,
  contentWidth,
  isDetailedView,
}: MissionMessageBubbleProps) {
  const activeThemeName = getThemeEngine().getActiveThemeName();
  const docsRoot = getCurrentDocsRoot();
  // A peer's message has no length limit, and the preview clips rows only
  // after they are laid out, so both views keep to the Ctrl+O budget.
  const body = useMemo(() => getDetailedViewWindow(content), [content]);
  const bodyRows = useMemo(
    () =>
      measureMarkdownRows(parseMarkdown(body.displayText), {
        ...getThemedMarkdownConfig(),
        maxWidth: contentWidth,
      }),
    [activeThemeName, docsRoot, body, contentWidth]
  );
  const hiddenRows = isDetailedView
    ? 0
    : Math.max(0, bodyRows - MISSION_MESSAGE_PREVIEW_ROWS);
  // A fixed width (not flexGrow) keeps every row short of the last terminal
  // column, so narrowing the terminal never soft-wraps the tint into a
  // second row.
  return (
    <Box flexDirection="row">
      <Box backgroundColor={COLORS.missionV2} flexShrink={0}>
        <Text backgroundColor={COLORS.missionV2}> </Text>
      </Box>
      <Box
        paddingLeft={2}
        flexDirection="column"
        backgroundColor={COLORS.text.userBg}
        width={contentWidth + 2}
        flexShrink={0}
      >
        <Text color={COLORS.missionV2} bold>
          {heading}
        </Text>
        {/* The clip cuts whole rendered rows; the inner box must not shrink,
            or Yoga squeezes the Markdown rows into the clipped height. */}
        <Box
          flexDirection="column"
          flexShrink={0}
          height={hiddenRows > 0 ? MISSION_MESSAGE_PREVIEW_ROWS : undefined}
          overflow={hiddenRows > 0 ? 'hidden' : 'visible'}
        >
          <Box flexDirection="column" flexShrink={0}>
            <MarkdownText maxWidth={contentWidth} color={COLORS.text.userText}>
              {body.displayText}
            </MarkdownText>
          </Box>
        </Box>
        {/* With rows hidden, the hint below already says there is more. */}
        {hiddenRows === 0 && body.truncationNotice !== undefined ? (
          <Text color={COLORS.text.muted}>{body.truncationNotice}</Text>
        ) : null}
        {hiddenRows > 0 ? (
          <Text color={COLORS.text.muted}>
            <OverflowHintText
              hintKey="common:toolDisplay.moreLines"
              count={hiddenRows}
            />
          </Text>
        ) : null}
      </Box>
    </Box>
  );
}

function getHookStatusForResult(
  result: NonNullable<HistoryMessage['hookResults']>[number] | undefined,
  fallbackStatus: HookExecutionStatus
): HookExecutionStatus {
  if (result) {
    return isFailedHookResult(result)
      ? HookExecutionStatus.Error
      : HookExecutionStatus.Completed;
  }
  return fallbackStatus;
}

/** The rule a compaction notice draws, labeled as in the desktop transcript. */
function CompactionNoticeRule({
  compactedTokens,
  contentWidth,
}: {
  compactedTokens: number | undefined;
  contentWidth: number;
}) {
  const label = getCompactionNoticeLabel(compactedTokens);
  const ruleWidth = Math.max(0, contentWidth - displayWidth(label) - 2);
  const leftWidth = Math.floor(ruleWidth / 2);
  return (
    <Box flexDirection="row" width={contentWidth}>
      <HorizontalLine width={leftWidth} />
      <Text color={COLORS.text.muted}> {label} </Text>
      <HorizontalLine width={ruleWidth - leftWidth} />
    </Box>
  );
}

export function MessageItem({
  message,
  contentWidth,
  showThinking = false,
  isDetailedView = false,
}: MessageItemProps) {
  const observeOnboarding = useContext(ObserveOnboardingContext);

  // Handle hook execution messages
  if (message.messageType === MessageType.HookExecution) {
    if (!drawsHookMessage(message, getSettingsService().getShowHookOutput())) {
      return null;
    }

    if (shouldHideHookMessageFromUserViews(message)) {
      return null;
    }

    // Hide successful suppressed hook rows from chat while keeping them in the
    // Ctrl+O detailed transcript, which passes isDetailedView.
    if (!isDetailedView && shouldHideHookMessageFromChatView(message)) {
      return null;
    }

    // For partially-visible batches in the chat view, filter out the
    // individually-hideable hooks (e.g. successful suppressOutput hooks running
    // alongside a failing sibling) so users only see the hooks that need their
    // attention. The detailed transcript keeps everything.
    const visibleHookCommands = message.hookCommands;
    const visibleHookResults = message.hookResults;
    let visibleCommands = visibleHookCommands;
    let visibleResults = visibleHookResults;
    if (!isDetailedView) {
      const indices = getVisibleHookIndicesForChatView(message);
      if (indices.length !== visibleHookCommands.length) {
        visibleCommands = indices.map((i) => visibleHookCommands[i]!);
        visibleResults = visibleHookResults
          ? indices.map((i) => visibleHookResults[i]!)
          : visibleHookResults;
      }
    }

    // Use parallel display if multiple hooks are executing
    if (message.isParallelExecution && visibleCommands.length > 1) {
      const fallbackStatus =
        message.hookStatus || HookExecutionStatus.Executing;
      const hooks = visibleCommands.map((cmd, index) => ({
        id: `${message.id}-${index}`,
        command: cmd.command,
        timeout: cmd.timeout,
        status: getHookStatusForResult(visibleResults?.[index], fallbackStatus),
        result: visibleResults?.[index],
        startTime: message.startTime,
        endTime: message.endTime,
      }));

      return (
        <ParallelHooksDisplay
          hookEventName={message.hookEventName}
          hookMatcher={message.hookMatcher}
          hooks={hooks}
          contentWidth={contentWidth}
        />
      );
    }

    // Use standard single hook display
    return (
      <HookDisplay
        hookEventName={message.hookEventName}
        hookMatcher={message.hookMatcher}
        hookCommands={visibleCommands}
        hookStatus={message.hookStatus}
        hookResults={visibleResults}
        contentWidth={contentWidth}
        compactOutputOnly={
          !isDetailedView &&
          message.hookEventName === HookEventName.UserPromptSubmit
        }
      />
    );
  }

  // Handle thinking messages (first-class thinking blocks)
  if (message.messageType === MessageType.Thinking && message.thinkingBlock) {
    // Only render when thinking is enabled for this view.
    if (!showThinking) {
      return null;
    }
    return (
      <ThinkingDisplay
        thinking={{ thinkingBlocks: [message.thinkingBlock] }}
        contentWidth={contentWidth}
        hideLabel={message.streamingSegment === 'continuation'}
      />
    );
  }

  if (isScriptOutputImagesMessage(message)) {
    // Indented like a tool result, under the rows of the Script's calls.
    return (
      <Box marginLeft={TOOL_RESULT_INDENT}>
        <InlineImages
          images={message.images}
          maxCols={contentWidth - TOOL_RESULT_INDENT}
        />
      </Box>
    );
  }

  const queuedAskUserCallId = parseAskUserAnswerMessageId(
    getHistoryMessageSourceId(message)
  );
  if (
    typeof message.content === 'string' &&
    queuedAskUserCallId !== undefined
  ) {
    // Any other record in the message is an empty one that settles another
    // call of the same set (withQueuedAskUserCallsSettled).
    const record = parseQueuedAskUserRecords(message.content).find(
      ({ toolCallId }) => toolCallId === queuedAskUserCallId
    );
    // A superseded set is recorded only by its receipt, which renders nothing.
    return record &&
      record.resolution !== QueuedAskUserResolution.Superseded ? (
      <QueuedAskUserRecordMessage record={record} contentWidth={contentWidth} />
    ) : null;
  }

  const compactionNotice = getHistoryCompactionNotice(message);
  if (compactionNotice) {
    return (
      <CompactionNoticeRule
        compactedTokens={compactionNotice.compactedTokens}
        contentWidth={contentWidth}
      />
    );
  }

  const isSystemError =
    message.role === MessageRole.System &&
    typeof message.content === 'string' &&
    (message.content.startsWith('Error:') ||
      message.content.startsWith('API Validation Error:'));

  const isAbortNotice = isAbortNoticeMessage(message);

  const isSystemWarning =
    message.role === MessageRole.System &&
    typeof message.content === 'string' &&
    message.content.startsWith('Warning:');

  const systemWarningPrefix = isSystemWarning ? 'Warning:' : null;
  const bodyCopyColor = isAbortNotice
    ? COLORS.text.muted
    : isSystemError
      ? COLORS.error
      : COLORS.text.primary;

  // The planner claims image paths from this same text.
  const markdownText = assistantMarkdownText(message);
  // Trim leading whitespace for assistant messages
  // Trim trailing whitespace for user messages (prevents double newlines in UI)
  const baseContent =
    message.role === MessageRole.Assistant &&
    typeof message.content === 'string'
      ? isDetailedView
        ? message.content.trimStart()
        : withoutAgentProfileConnectLinks(message.content.trimStart())
      : message.role === MessageRole.User && typeof message.content === 'string'
        ? message.content.trimEnd()
        : message.content;

  // Image count indicator for user messages (compact format, prepended to content)
  const imagePrefix =
    message.role === MessageRole.User
      ? getUserMessageImagesMarker(message.images?.length ?? 0)
      : '';
  const displayContent =
    typeof baseContent === 'string'
      ? imagePrefix +
        (isAbortNotice ? getAbortNoticeDisplayText(baseContent) : baseContent)
      : imagePrefix + baseContent;
  const isBashResultMessage =
    typeof displayContent === 'string' && isBashResult(displayContent);

  const isUser = message.role === MessageRole.User && !isAbortNotice;

  if (message.messageType === MessageType.SessionRename) {
    return (
      <Box flexDirection="row" width="100%">
        <Box marginRight={1.5}>
          <Text color={COLORS.missionV2} bold>
            ✎
          </Text>
        </Box>
        <Box width={contentWidth}>
          <Text wrap="wrap" color={COLORS.missionV2}>
            {sanitizeTerminalDisplayText(message.content, { stripSgr: true })}
          </Text>
        </Box>
      </Box>
    );
  }

  if (
    message.role === MessageRole.System &&
    message.messageType === MessageType.TerminalSetupNudge &&
    typeof displayContent === 'string' &&
    !isSystemError
  ) {
    return (
      <TerminalSetupNudgeRow
        content={displayContent}
        contentWidth={contentWidth}
      />
    );
  }

  // Messages another mission session sent: the mission color and who sent it,
  // so they never read as something the user typed.
  if (isUser && message.sender && typeof displayContent === 'string') {
    return (
      <MissionMessageBubble
        heading={getMissionMessageHeading(message.sender)}
        content={displayContent}
        contentWidth={contentWidth}
        isDetailedView={isDetailedView}
      />
    );
  }

  // User messages: colored left bar + bg highlight + near-white text (Variation G)
  // Uses a background-colored column instead of Ink border so the bar copies as
  // spaces rather than ┃ box-drawing characters.
  if (isUser && !isBashResultMessage) {
    // Send-time mode is stamped on the message itself, so the accent survives
    // static repaints and session resumes regardless of the current mode.
    const accentColor =
      message.interactionMode === DroidInteractionMode.Spec
        ? COLORS.spec
        : COLORS.text.userSymbol;
    return (
      <Box flexDirection="column" width="100%">
        <Box flexDirection="row" width="100%">
          <Box backgroundColor={accentColor} flexShrink={0}>
            <Text backgroundColor={accentColor}> </Text>
          </Box>
          <Box
            flexDirection="column"
            paddingLeft={2}
            backgroundColor={COLORS.text.userBg}
            flexGrow={1}
          >
            <Text
              wrap="wrap"
              color={COLORS.text.userText}
              backgroundColor={COLORS.text.userBg}
            >
              {typeof displayContent === 'string' ? (
                <PromptTokenText text={displayContent} />
              ) : (
                displayContent
              )}{' '}
            </Text>
            {message.images && (
              <InlineImages
                images={message.images}
                maxCols={contentWidth - USER_BUBBLE_INSET}
              />
            )}
          </Box>
        </Box>
      </Box>
    );
  }

  if (message.messageType === MessageType.ApprovalComment) {
    return (
      <Box flexDirection="column" width="100%" paddingLeft={3}>
        <Box width={contentWidth - 3} flexWrap="wrap">
          <Text color={COLORS.primary}>
            {getI18n().t(APPROVAL_COMMENT_LABEL_KEY)}{' '}
          </Text>
          <Text color={COLORS.success} wrap="wrap">
            {displayContent}
          </Text>
        </Box>
      </Box>
    );
  }

  if (
    message.messageType === MessageType.SystemNotification &&
    message.id.endsWith(SPEC_APPROVAL_NOTIFICATION_ID_SUFFIX)
  ) {
    return (
      <Box flexDirection="column" width="100%">
        <Box width={contentWidth}>
          <Text color={COLORS.spec} wrap="wrap">
            {displayContent}
          </Text>
        </Box>
      </Box>
    );
  }

  return (
    <Box flexDirection="column" width="100%">
      {observeOnboarding &&
      message.role === MessageRole.Assistant &&
      message.messageType === MessageType.Markdown &&
      typeof displayContent === 'string' &&
      displayContent.trim() ? (
        <OnboardingResponseRendered
          key={message.id}
          messageId={getHistoryMessageSourceId(message)}
        />
      ) : null}
      {/* Main message content */}
      <Box flexDirection="row" width="100%">
        <Box marginRight={1.5}>
          <Text
            color={
              isAbortNotice
                ? COLORS.text.muted
                : isBashResultMessage
                  ? COLORS.text.primary
                  : message.role === MessageRole.User
                    ? COLORS.text.userText
                    : message.role === MessageRole.Assistant
                      ? COLORS.primary
                      : message.role === MessageRole.Tool
                        ? COLORS.text.primary
                        : message.role === MessageRole.System
                          ? COLORS.text.muted
                          : COLORS.error
            }
            bold
          >
            {isAbortNotice || message.streamingSegment === 'continuation'
              ? ' '
              : isBashResultMessage
                ? '●'
                : message.role === MessageRole.User
                  ? '>'
                  : message.role === MessageRole.Assistant
                    ? ASSISTANT_MESSAGE_MARKER
                    : message.role === MessageRole.Tool
                      ? '●'
                      : '●'}
          </Text>
        </Box>
        <Box width={contentWidth}>
          {/* Check if this is a bash result */}
          {isBashResult(displayContent) ? (
            <BashResultDisplay
              content={displayContent}
              maxWidth={contentWidth}
              isDetailedView={isDetailedView}
            />
          ) : message.messageType === MessageType.Markdown &&
            message.role === MessageRole.Assistant ? (
            <AssistantMessageBody
              // The only assistant Markdown rows with no Markdown text are
              // completed <json-render> specs.
              jsonRender={markdownText === undefined}
              width={contentWidth}
              claims={message.mentionClaims}
            >
              {displayContent}
            </AssistantMessageBody>
          ) : message.messageType === MessageType.Markdown ? (
            <MarkdownText
              maxWidth={contentWidth}
              color={
                message.role === MessageRole.Tool
                  ? COLORS.toolName
                  : bodyCopyColor
              }
            >
              {displayContent}
            </MarkdownText>
          ) : (
            <Text wrap="wrap" color={bodyCopyColor}>
              {systemWarningPrefix && typeof displayContent === 'string' ? (
                <>
                  <Text color={COLORS.warning}>{systemWarningPrefix}</Text>
                  {highlightSlashCommands(
                    sanitizeTerminalDisplayText(
                      displayContent.slice(systemWarningPrefix.length),
                      { stripSgr: true }
                    )
                  )}
                </>
              ) : message.role === MessageRole.System &&
                typeof displayContent === 'string' ? (
                highlightSlashCommands(
                  sanitizeTerminalDisplayText(displayContent, {
                    stripSgr: true,
                  })
                )
              ) : (
                displayContent
              )}
            </Text>
          )}
        </Box>
      </Box>
    </Box>
  );
}
