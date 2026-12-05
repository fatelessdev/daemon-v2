import { Box, Text } from 'ink';
import { useMemo, type ReactNode } from 'react';

import {
  useSessionDisplayMessages,
  useSubagentInvocationSummary,
  useSubagentSessionId,
} from '@factory/daemon-sdk/messages';
import { TaskInvocationStatus } from '@factory/droid-sdk-core/protocol/droid';
import { toolResultDisplayText } from '@factory/utils/messages';
import {
  buildSessionToolProgressUpdates,
  formatToolProgressDetails,
  isBackgroundTaskLaunchResult,
  newestFirstMessages,
  summarizeSessionToolUsage,
  summarizeSubagentToolUsage,
} from '@factory/utils/session';

import { COLORS } from '@/components/chat/themedColors';
import { getFileChangeToolLabel } from '@/components/tools/file-change/utils';
import {
  getOriginalTaskMeta,
  truncateTaskDescription,
} from '@/components/tools/implementations/originalTaskMeta';
import {
  getSubagentBadge,
  getSubagentPlaceholderBadge,
} from '@/components/tools/implementations/subagentBadge';
import {
  ToolComponent,
  ToolComponentProps,
  ToolHeaderBadge,
} from '@/components/tools/registry/types';
import { getI18n } from '@/i18n';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import { getSessionService } from '@/services/SessionService';
import {
  getTaskInvocation,
  getTaskInvocationByChildSessionId,
} from '@/services/task-invocations/taskInvocationStore';
import { displayWidth } from '@/utils/displayWidth';
import {
  isCancelLikeToolResult,
  isUserCancellationMessage,
} from '@/utils/error-messages';
import { truncateLongLine } from '@/utils/truncate';

import type { ToolStreamingUpdate } from '@factory/droid-sdk-core/protocol/droid';

const MAX_DETAILED_VIEW_LINES = 200;
// Cap on how many subagent progress rows we render at once. The tool-use count
// is derived separately (directly from the SSM transcript), so this only bounds
// the visible window and never the reported total.
const MAX_SUBAGENT_PROGRESS_ROWS = 10;
const PROGRESS_LABEL_PREFIX = '↳ ';
const MAX_PROGRESS_LABEL_WIDTH = 80;

function getProgressToolName(update: ToolStreamingUpdate): string {
  const toolName = update.toolName ?? '';
  return (
    getFileChangeToolLabel({
      toolName,
      input: update.parameters ?? {},
      result:
        update.type === 'tool_result'
          ? (update.fullOutput ?? update.details ?? update.text)
          : undefined,
      isError: update.status === 'error',
    }) ?? toolName
  );
}

type TimelineItem = {
  key: string;
  node: ReactNode;
};

type ResolveTaskChildSessionIdParams = Pick<
  ToolComponentProps,
  'input' | 'progressUpdates' | 'result' | 'toolUseId'
> & {
  // Child session id resolved from the shared SSM calling-metadata resolver.
  ssmChildSessionId?: string;
};

function getSessionIdFromTaskResult(result: ToolComponentProps['result']) {
  const match = toolResultDisplayText(result).match(/^session_id:\s*(\S+)/m);
  return match?.[1];
}

function getSessionIdFromProgress(
  progressUpdates: ToolStreamingUpdate[] | undefined
) {
  for (let index = (progressUpdates?.length ?? 0) - 1; index >= 0; index--) {
    const sessionId = progressUpdates?.[index]?.subagentSessionId;
    if (sessionId) {
      return sessionId;
    }
  }
  return undefined;
}

// Resolve the subagent's child session id from the live progress stream, the
// final result text, a resume input, the shared SSM calling-metadata resolver,
// or the persisted invocation store. This is intentionally not gated on
// subagents-v2 so the persisted tool-use count can be shown on resume/reload
// even when live SSM streaming is unavailable.
function resolveTaskChildSessionId({
  input,
  progressUpdates,
  result,
  toolUseId,
  ssmChildSessionId,
}: ResolveTaskChildSessionIdParams) {
  const progressSessionId = getSessionIdFromProgress(progressUpdates);
  if (progressSessionId) return progressSessionId;

  const resultSessionId = getSessionIdFromTaskResult(result);
  if (resultSessionId) return resultSessionId;

  if (typeof input.resume === 'string' && input.resume.trim()) {
    return input.resume.trim();
  }

  // Shared SSM-backed resolver (calling metadata of the spawned child session).
  if (ssmChildSessionId) return ssmChildSessionId;

  if (!toolUseId) return undefined;

  const parentSessionId = getSessionService().getCurrentSessionId();
  if (!parentSessionId) return undefined;

  // Fallback for sessions not registered in the SSM (e.g. after a parent
  // reload): the CLI-only persisted invocation store.
  return getTaskInvocation({
    parentSessionId,
    parentToolUseId: toolUseId,
  })?.childSessionId;
}

function useTaskSessionProgress({
  input,
  progressUpdates,
  result,
  toolUseId,
}: Pick<
  ToolComponentProps,
  'input' | 'progressUpdates' | 'result' | 'toolUseId'
>): {
  updates: ToolStreamingUpdate[];
  liveSummary?: { toolUseCount: number; durationMs?: number };
  invocationSummary?: {
    toolUseCount?: number;
    durationMs?: number;
    status?: TaskInvocationStatus;
  };
} {
  const lookupSsm = useMemo(
    () => getTuiDaemonAdapter().getSessionStateManager(),
    []
  );
  // Shared SSM-backed resolver: maps (parentSessionId, toolUseId) -> child id.
  const ssmChildSessionId = useSubagentSessionId({
    ssm: lookupSsm,
    parentSessionId: getSessionService().getCurrentSessionId(),
    toolUseId,
  });
  const childSessionId = useMemo(
    () =>
      resolveTaskChildSessionId({
        input,
        progressUpdates,
        result,
        toolUseId,
        ssmChildSessionId,
      }),
    [input, progressUpdates, result, toolUseId, ssmChildSessionId]
  );
  const ssm = childSessionId ? lookupSsm : null;
  const messages = useSessionDisplayMessages({
    ssm,
    sessionId: childSessionId ?? null,
    updateMode: 'store',
  });
  // Only render the last N progress rows; earlier entries are dropped from the
  // display. The reported tool-use count comes from `liveSummary` below, which
  // queries the full SSM transcript, so capping the visible window never
  // undercounts.
  const sessionUpdates = useMemo(
    () =>
      buildSessionToolProgressUpdates(newestFirstMessages(messages), {
        maxUpdates: MAX_SUBAGENT_PROGRESS_ROWS,
        includeResultParameters: true,
        includeResultFullOutput: true,
      }).map((update) => ({
        ...update,
        subagentSessionId: update.subagentSessionId ?? childSessionId,
      })),
    [childSessionId, messages]
  );

  const updates =
    sessionUpdates.length > 0 ? sessionUpdates : (progressUpdates ?? []);

  // Tool-use count/duration inferred directly from the SSM session transcript
  // (assistant tool_use blocks), independent of the capped display window above.
  const liveSummary = useMemo(
    () =>
      messages.length > 0 ? summarizeSessionToolUsage(messages) : undefined,
    [messages]
  );

  // Lifecycle status remains authoritative after the child transcript detaches.
  const ssmSummary = useSubagentInvocationSummary({ ssm, childSessionId });
  const invocationSummary = useMemo(() => {
    if (!childSessionId || ssmSummary) return ssmSummary;
    const persisted = getTaskInvocationByChildSessionId(childSessionId);
    if (persisted) {
      return {
        ...(persisted.toolUseCount !== undefined && {
          toolUseCount: persisted.toolUseCount,
        }),
        ...(persisted.durationMs !== undefined && {
          durationMs: persisted.durationMs,
        }),
        status: persisted.status,
      };
    }

    return undefined;
  }, [childSessionId, ssmSummary]);

  return { updates, liveSummary, invocationSummary };
}

function renderTaskCompactResult({
  result,
  isError,
  contentWidth,
  progressUpdates,
  liveSummary,
  invocationSummary,
}: ToolComponentProps & {
  liveSummary?: { toolUseCount: number; durationMs?: number };
  invocationSummary?: {
    toolUseCount?: number;
    durationMs?: number;
    status?: TaskInvocationStatus;
  };
}) {
  const updates: ToolStreamingUpdate[] = progressUpdates ?? [];
  const hasFinalResult = result !== undefined;
  const isBackground = isBackgroundTaskLaunchResult(
    toolResultDisplayText(result)
  );

  // Prefer the live SSM-derived count/duration (computed from the full session
  // transcript, not the capped display window); once the child session is gone
  // (parent resumed, or child closed and cleared from the SSM) fall back to the
  // persisted summary so completed subagents don't render "0 tool uses". For the
  // legacy progress-update path (no SSM messages), summarize the updates.
  const resolvedLiveSummary =
    liveSummary ?? summarizeSubagentToolUsage(updates);
  const summary =
    updates.length === 0 && invocationSummary?.toolUseCount !== undefined
      ? {
          toolUseCount: invocationSummary.toolUseCount,
          durationMs: invocationSummary.durationMs,
        }
      : resolvedLiveSummary;
  const toolCount = summary.toolUseCount;
  const duration = summary.durationMs;
  const durationStr =
    duration && duration > 0 ? ` · ${(duration / 1000).toFixed(1)}s` : '';
  const resultText = toolResultDisplayText(result);
  const cancelledByUser =
    isError === true &&
    (isUserCancellationMessage(resultText) ||
      resultText.includes(getI18n().t('common:toolExecution.cancelledByUser')));
  const cancelledLine = (
    <Text color={COLORS.text.muted}>
      ↳{' '}
      {getI18n().t(
        cancelledByUser
          ? 'common:toolDisplay.cancelledByUser'
          : 'common:toolDisplay.task.cancelled'
      )}
    </Text>
  );

  const doneLine = (
    <Text color={COLORS.text.muted}>
      {getI18n().t('common:toolDisplay.task.done')} ({toolCount}{' '}
      {getI18n().t('common:toolDisplay.task.toolUse', {
        count: toolCount,
      })}
      {durationStr})
    </Text>
  );

  if (invocationSummary?.status === TaskInvocationStatus.Completed) {
    return doneLine;
  }
  if (invocationSummary?.status === TaskInvocationStatus.Cancelled) {
    return cancelledLine;
  }
  if (invocationSummary?.status === TaskInvocationStatus.Failed) {
    return (
      <Text color={COLORS.error}>
        {getI18n().t('common:toolDisplay.task.taskFailed')}
      </Text>
    );
  }

  if (hasFinalResult) {
    if (isError) {
      if (cancelledByUser || isCancelLikeToolResult(resultText)) {
        return cancelledLine;
      }
      return (
        <Text color={COLORS.error}>
          {getI18n().t('common:toolDisplay.task.taskFailed')}
        </Text>
      );
    }
    if (isBackground) {
      return (
        <Text color={COLORS.text.muted}>
          {getI18n().t('common:toolDisplay.task.runningInBackground')}
        </Text>
      );
    }
    return doneLine;
  }

  const lastUpdate = updates[updates.length - 1];
  let label: string;
  if (!lastUpdate) {
    label = getI18n().t('common:toolDisplay.task.initializingDetail');
  } else if (lastUpdate.type === 'tool_call' && lastUpdate.toolName) {
    const detailText = formatToolProgressDetails(lastUpdate.details);
    label = detailText
      ? `${getProgressToolName(lastUpdate)} ${detailText}`
      : getProgressToolName(lastUpdate);
  } else {
    label =
      getProgressToolName(lastUpdate) ||
      lastUpdate.text ||
      formatToolProgressDetails(lastUpdate.details) ||
      getI18n().t('common:toolDisplay.task.statusUpdate');
  }

  return (
    <Text color={COLORS.text.muted}>
      {PROGRESS_LABEL_PREFIX}
      {truncateLongLine(
        // A subagent's command or message can hold line breaks.
        label.replace(/\s+/g, ' ').trim(),
        Math.min(
          MAX_PROGRESS_LABEL_WIDTH,
          contentWidth - displayWidth(PROGRESS_LABEL_PREFIX)
        )
      )}
    </Text>
  );
}

function TaskCompactResult(props: ToolComponentProps) {
  const { updates, liveSummary, invocationSummary } =
    useTaskSessionProgress(props);
  return renderTaskCompactResult({
    ...props,
    progressUpdates: updates,
    liveSummary,
    invocationSummary,
  });
}

export const TaskTool: ToolComponent = {
  getHeaderBadge(input: Record<string, unknown>): ToolHeaderBadge | undefined {
    const subagentType = input.subagent_type as string | undefined;
    const resume =
      typeof input.resume === 'string' ? input.resume.trim() : undefined;

    if (resume) {
      const meta = getOriginalTaskMeta(resume);
      const resolvedType = meta?.subagentType ?? subagentType;
      const baseBadge = resolvedType
        ? getSubagentBadge(resolvedType)
        : getSubagentPlaceholderBadge();
      return { ...baseBadge, text: `Resume ${baseBadge.text}` };
    }

    if (!subagentType) {
      // Return a muted placeholder while input is still streaming
      // to avoid a flash from "TASK" → "EXPLORER"
      return getSubagentPlaceholderBadge();
    }

    return getSubagentBadge(subagentType);
  },

  getHeaderLabel(input: Record<string, unknown>): string {
    const resume =
      typeof input.resume === 'string' ? input.resume.trim() : undefined;

    // For resumes, surface the original task's name rather than the follow-up
    // description so the header reads "Resume Worker \"<original task>\"".
    if (resume) {
      const original = getOriginalTaskMeta(resume)?.description;
      return original ? `"${truncateTaskDescription(original)}"` : '';
    }

    const description =
      typeof input.description === 'string' ? input.description : '';
    const complexity =
      typeof input.complexity === 'string' ? input.complexity : undefined;

    const shortDescription = description
      ? truncateTaskDescription(description)
      : '';

    const tag = complexity ? ` - ${complexity}` : '';

    const label = shortDescription ? `"${shortDescription}"${tag}` : tag || '';

    return label;
  },

  renderResult({
    toolUseId,
    input,
    result,
    isError,
    contentWidth,
    progressUpdates,
  }: ToolComponentProps) {
    return (
      <TaskCompactResult
        toolUseId={toolUseId}
        input={input}
        result={result}
        isError={isError}
        contentWidth={contentWidth}
        progressUpdates={progressUpdates}
      />
    );
  },

  renderDetailedView({
    input,
    result,
    isError,
    progressUpdates,
  }: ToolComponentProps) {
    const subagentType = input.subagent_type as string;
    const description = input.description as string;
    const prompt = input.prompt as string;
    const resultText = toolResultDisplayText(result);
    const hasFinalResult = result !== undefined;

    // Build timeline of recent updates for in-progress display
    const updates: ToolStreamingUpdate[] = progressUpdates ?? [];
    const progressTimeline: TimelineItem[] = [];
    updates.forEach((update, index) => {
      let item: TimelineItem | null = null;

      switch (update.type) {
        case 'status': {
          const label =
            update.details ||
            update.text ||
            getI18n().t('common:toolDisplay.task.statusUpdate');
          item = {
            key: `status-${index}`,
            node: <Text color={COLORS.text.muted}>↳ {label}</Text>,
          };
          break;
        }
        case 'tool_call': {
          const detailText = formatToolProgressDetails(update.details);
          const suffix = detailText ? ` (${detailText})` : '';
          const label = update.toolName
            ? `${getProgressToolName(update)}${suffix}`
            : update.details;
          item = {
            key: `call-${index}`,
            node: (
              <Text color={COLORS.text.muted}>
                ↳ {label ?? getI18n().t('common:toolDisplay.task.toolCall')}
              </Text>
            ),
          };
          break;
        }
        case 'tool_result': {
          const succeeded = update.status !== 'error';
          const icon = succeeded ? '↳' : '⚠';
          const color = succeeded ? COLORS.text.muted : COLORS.error;
          const detail =
            formatToolProgressDetails(update.details) || update.valueSnippet;
          const label = update.toolName
            ? getProgressToolName(update)
            : getI18n().t('common:toolDisplay.task.toolResult');
          const text = detail ? `${label} · ${detail}` : label;
          item = {
            key: `result-${index}`,
            node: <Text color={color}>{`${icon} ${text}`}</Text>,
          };
          break;
        }
        case 'message': {
          if (update.text) {
            item = {
              key: `message-${index}`,
              node: <Text color={COLORS.text.muted}>↳ {update.text}</Text>,
            };
          }
          break;
        }
        case 'error': {
          if (update.error) {
            item = {
              key: `error-${index}`,
              node: <Text color={COLORS.error}>⚠ {update.error}</Text>,
            };
          }
          break;
        }
        default:
          break;
      }

      if (item) {
        progressTimeline.push(item);
      }
    });

    // Show only the last N updates
    const totalUpdates = progressTimeline.length;
    const isTruncatedUpdates = totalUpdates > MAX_SUBAGENT_PROGRESS_ROWS;
    const displayTimeline = isTruncatedUpdates
      ? progressTimeline.slice(-MAX_SUBAGENT_PROGRESS_ROWS)
      : progressTimeline;

    return (
      <Box flexDirection="column">
        {/* Input section */}
        <Box flexDirection="column" marginBottom={1}>
          <Text color={COLORS.text.muted} bold>
            {getI18n().t('common:toolDisplay.task.inputLabel')}
          </Text>
          {subagentType && (
            <Box marginLeft={2}>
              <Text color={COLORS.text.muted}>
                <Text bold>
                  {getI18n().t('common:toolDisplay.task.subagentTypeLabel')}
                </Text>{' '}
                {subagentType}
              </Text>
            </Box>
          )}
          {description && (
            <Box marginLeft={2}>
              <Text color={COLORS.text.muted}>
                <Text bold>
                  {getI18n().t('common:toolDisplay.task.descriptionLabel')}
                </Text>{' '}
                {description}
              </Text>
            </Box>
          )}
          {prompt && (
            <Box flexDirection="column" marginLeft={2}>
              <Text color={COLORS.text.muted} bold>
                {getI18n().t('common:toolDisplay.task.promptLabel')}
              </Text>
              <Box marginLeft={2}>
                <Text color={COLORS.text.secondary}>{prompt}</Text>
              </Box>
            </Box>
          )}
        </Box>

        {/* Output section */}
        <Box flexDirection="column">
          <Text color={COLORS.text.muted} bold>
            {getI18n().t('common:toolDisplay.task.outputLabel')}
          </Text>
          <Box marginLeft={2} flexDirection="column">
            {!hasFinalResult ? (
              // Show last N tool calls/results when task is in progress
              displayTimeline.length > 0 ? (
                <Box flexDirection="column">
                  {isTruncatedUpdates && (
                    <Text color={COLORS.text.muted}>
                      {getI18n().t('common:toolDisplay.task.earlierUpdates', {
                        count: totalUpdates - MAX_SUBAGENT_PROGRESS_ROWS,
                      })}
                    </Text>
                  )}
                  {displayTimeline.map((item) => (
                    <Box key={item.key}>{item.node}</Box>
                  ))}
                </Box>
              ) : (
                <Text color={COLORS.text.muted}>
                  {getI18n().t('common:toolDisplay.task.initializingDetail')}
                </Text>
              )
            ) : isError ? (
              <Text color={COLORS.error}>{resultText}</Text>
            ) : (
              <>
                {(() => {
                  const lines = resultText.split('\n');
                  const totalLines = lines.length;
                  const isTruncated = totalLines > MAX_DETAILED_VIEW_LINES;
                  const displayText = isTruncated
                    ? lines.slice(-MAX_DETAILED_VIEW_LINES).join('\n')
                    : resultText;

                  return (
                    <>
                      <Text color={COLORS.text.primary}>{displayText}</Text>
                      {isTruncated && (
                        <Box marginTop={1}>
                          <Text color={COLORS.text.muted}>
                            {getI18n().t('common:toolDisplay.showingLast', {
                              shown: MAX_DETAILED_VIEW_LINES,
                              total: totalLines,
                            })}
                          </Text>
                        </Box>
                      )}
                    </>
                  );
                })()}
              </>
            )}
          </Box>
        </Box>
      </Box>
    );
  },

  getSummaryLine(
    input: Record<string, unknown>,
    result: string,
    isError: boolean
  ): string {
    const description = input.description as string;
    const subagentType = input.subagent_type as string;

    if (isError) {
      return `${getI18n().t('common:toolDisplay.task.summaryFailed')}${subagentType ? ` (${subagentType})` : ''}`;
    }

    if (result === undefined) {
      return `${getI18n().t('common:toolDisplay.task.summaryRunning')}${subagentType ? ` (${subagentType})` : ''}...`;
    }

    const summaryMatch = result.match(/Summary:\s*(.*)/);
    if (summaryMatch && summaryMatch[1]) {
      return summaryMatch[1].trim();
    }

    return (
      description ?? getI18n().t('common:toolDisplay.task.summaryCompleted')
    );
  },
};
