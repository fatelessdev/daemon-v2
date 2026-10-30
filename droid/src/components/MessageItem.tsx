import { Box, Text } from 'ink';
import { useMemo } from 'react';

import { MissionV2SessionKind } from '@factory/common/session';
import { DroidInteractionMode } from '@factory/droid-sdk-core/protocol/shared';
import { Metrics } from '@factory/logging';
import { Metric } from '@factory/logging/metrics/enums';
import { hasJsonRenderTags } from '@factory/utils/jsonRender';

import {
  BashResultDisplay,
  isBashResult,
} from '@/components/BashResultDisplay';
import {
  getAbortNoticeDisplayText,
  isAbortNoticeText,
} from '@/components/chat/abortNotice';
import { SkillTokenText } from '@/components/chat/skillTokenHighlight';
import { COLORS } from '@/components/chat/themedColors';
import { HookDisplay } from '@/components/HookDisplay';
import {
  getVisibleHookIndicesForChatView,
  shouldHideHookMessageFromChatView,
  shouldHideHookMessageFromUserViews,
} from '@/components/hookDisplayUtils';
import { JsonRenderContent } from '@/components/JsonRenderContent';
import { MarkdownText } from '@/components/MarkdownText';
import { ParallelHooksDisplay } from '@/components/ParallelHooksDisplay';
import { measureMarkdownRows } from '@/components/renderMarkdown';
import {
  highlightSlashCommands,
  TerminalSetupNudgeRow,
} from '@/components/TerminalSetupNudgeRow';
import { ThinkingDisplay } from '@/components/ThinkingDisplay';
import { getDetailedViewWindow } from '@/components/tools/implementations/DefaultTool';
import { sanitizeMissionLabel } from '@/components/tools/implementations/MissionAgentTools';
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
import { SPEC_APPROVAL_NOTIFICATION_ID_SUFFIX } from '@/utils/constants';
import { parseMarkdown } from '@/utils/markdown/parser';
import { getThemedMarkdownConfig } from '@/utils/markdown/themedConfig';

interface MessageItemProps {
  message: HistoryMessage;
  contentWidth: number;
  showThinking?: boolean; // Default false
  isDetailedView?: boolean;
}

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
  // A peer's message has no length limit, and the preview clips rows only
  // after they are laid out, so both views keep to the Ctrl+O budget.
  const body = useMemo(() => getDetailedViewWindow(content), [content]);
  const bodyRows = useMemo(
    () =>
      measureMarkdownRows(parseMarkdown(body.displayText).root.children, {
        ...getThemedMarkdownConfig(),
        maxWidth: contentWidth,
      }),
    [activeThemeName, body, contentWidth]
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
        {isDetailedView && body.truncationNotice !== undefined ? (
          <Text color={COLORS.text.muted}>{body.truncationNotice}</Text>
        ) : null}
        {hiddenRows > 0 ? (
          <Text color={COLORS.text.muted}>
            {getI18n().t('common:toolDisplay.moreLines', {
              count: hiddenRows,
            })}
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
    return result.exitCode === 0
      ? HookExecutionStatus.Completed
      : HookExecutionStatus.Error;
  }
  return fallbackStatus;
}

export function MessageItem({
  message,
  contentWidth,
  showThinking = false,
  isDetailedView = false,
}: MessageItemProps) {
  // Handle hook execution messages
  if (message.messageType === MessageType.HookExecution) {
    if (
      !message.hookEventName ||
      !message.hookCommands ||
      !message.hookStatus
    ) {
      return null;
    }

    if (!getSettingsService().getShowHookOutput()) {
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

  const isSystemError =
    message.role === MessageRole.System &&
    typeof message.content === 'string' &&
    (message.content.startsWith('Error:') ||
      message.content.startsWith('API Validation Error:'));

  // A mission peer's message is never the CLI's own abort notice, even when
  // its text is the same.
  const isAbortNotice =
    !message.sender &&
    typeof message.content === 'string' &&
    isAbortNoticeText(message.content);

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

  // Trim leading whitespace for assistant messages
  // Trim trailing whitespace for user messages (prevents double newlines in UI)
  const baseContent =
    message.role === MessageRole.Assistant &&
    typeof message.content === 'string'
      ? message.content.trimStart()
      : message.role === MessageRole.User && typeof message.content === 'string'
        ? message.content.trimEnd()
        : message.content;

  // Image count indicator for user messages (compact format, prepended to content)
  const imageCount = message.images?.length || 0;
  const imagePrefix =
    message.role === MessageRole.User && imageCount > 0
      ? `[${imageCount} ${imageCount === 1 ? 'image' : 'images'}] `
      : '';
  const displayContent =
    typeof baseContent === 'string'
      ? imagePrefix +
        (message.sender ? baseContent : getAbortNoticeDisplayText(baseContent))
      : imagePrefix + baseContent;
  const isBashResultMessage =
    typeof displayContent === 'string' && isBashResult(displayContent);

  const isUser = message.role === MessageRole.User && !isAbortNotice;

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
    const heading =
      message.sender.kind === MissionV2SessionKind.Agent
        ? getI18n().t('common:missionTools.receivedFrom', {
            name: sanitizeMissionLabel(message.sender.title),
          })
        : getI18n().t('common:missionTools.fromOrchestrator');
    return (
      <MissionMessageBubble
        heading={heading}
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
                <SkillTokenText text={displayContent} />
              ) : (
                displayContent
              )}{' '}
            </Text>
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
      {message.role === MessageRole.Assistant &&
      message.messageType === MessageType.Markdown &&
      typeof displayContent === 'string' &&
      displayContent.trim() ? (
        <OnboardingResponseRendered
          key={message.id}
          messageId={message.sourceMessageId ?? message.id}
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
                    ? '⛬'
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
            message.role === MessageRole.Assistant &&
            // A partially streamed <json-render> spec is not parseable yet;
            // render as markdown until the block completes.
            message.isStreaming !== true &&
            typeof displayContent === 'string' &&
            hasJsonRenderTags(displayContent) ? (
            <JsonRenderContent
              color={COLORS.markdown.heading}
              maxWidth={contentWidth}
            >
              {displayContent}
            </JsonRenderContent>
          ) : message.messageType === MessageType.Markdown ? (
            <MarkdownText
              maxWidth={contentWidth}
              color={
                message.role === MessageRole.Assistant
                  ? COLORS.markdown.heading
                  : message.role === MessageRole.Tool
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
                    displayContent.slice(systemWarningPrefix.length)
                  )}
                </>
              ) : message.role === MessageRole.System &&
                typeof displayContent === 'string' ? (
                highlightSlashCommands(displayContent)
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
