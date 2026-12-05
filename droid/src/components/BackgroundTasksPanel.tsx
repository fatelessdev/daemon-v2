import fs from 'fs';

import { Box, Text } from 'ink';
import { useState, useCallback, useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';

import { logWarn } from '@factory/logging';

import { COLORS } from '@/components/chat/themedColors';
import { useMenuListSelection } from '@/components/common/menuListSelection';
import { BackgroundTasksFocusReturn } from '@/components/enums';
import type {
  BackgroundTaskItem,
  UseBackgroundTasksParams,
} from '@/hooks/types';
import { useBackgroundTasks } from '@/hooks/useBackgroundTasks';
import { useKeypressHandler } from '@/hooks/useKeypressHandler';
import { getI18n } from '@/i18n/index';
import { matchKeyboardChord } from '@/keyboard/keyboardChords';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import { getSessionService } from '@/services/SessionService';
import { truncateLine } from '@/utils/text-utils';

type PanelView = 'collapsed' | 'expanded' | 'detail';

interface ParsedOutputLine {
  prefix: string;
  prefixColor: string;
  text: string;
}

function parseOutputLine(raw: string): ParsedOutputLine {
  try {
    const event = JSON.parse(raw) as Record<string, unknown>;
    const type = event.type as string | undefined;

    if (type === 'tool_call') {
      const toolName = (event.toolName as string) ?? 'unknown';
      const status = event.status as string | undefined;
      const params = event.parameters as Record<string, unknown> | undefined;
      let detail = '';
      if (params) {
        const key =
          ['file_path', 'path', 'command', 'description', 'pattern'].find(
            (k) => typeof params[k] === 'string'
          ) ?? Object.keys(params)[0];
        if (key && params[key] !== undefined) {
          const val = String(params[key]);
          detail = val.length > 80 ? `${val.slice(0, 77)}...` : val;
        }
      }
      const statusStr =
        status === 'completed' || status === 'error' ? ` (${status})` : '';
      return {
        prefix: `[tool] ${toolName}${statusStr}`,
        prefixColor: COLORS.primary,
        text: detail,
      };
    }

    if (type === 'tool_result') {
      const toolName =
        (event.toolName as string) ?? (event.toolId as string) ?? 'Tool: N/A';
      const isError = event.isError === true;
      let details = (event.text as string) ?? (event.message as string) ?? '';
      if (!details && typeof event.value === 'string') {
        details = event.value;
      }
      const snippet =
        details.length > 100 ? `${details.slice(0, 97)}...` : details;
      return {
        prefix: `[result] ${toolName}`,
        prefixColor: isError ? COLORS.error : COLORS.success,
        text: snippet,
      };
    }

    if (type === 'message') {
      const role = (event.role as string) ?? '';
      const text = (event.text as string) ?? '';
      const snippet = text.length > 100 ? `${text.slice(0, 97)}...` : text;
      if (role === 'assistant') {
        return {
          prefix: '[assistant]',
          prefixColor: COLORS.primary,
          text: snippet,
        };
      }
      if (role === 'user') {
        return {
          prefix: '[user]',
          prefixColor: COLORS.text.userText,
          text: snippet,
        };
      }
      return {
        prefix: `[${role || 'message'}]`,
        prefixColor: COLORS.text.muted,
        text: snippet,
      };
    }

    if (type === 'error') {
      const msg = (event.message as string) ?? '';
      return { prefix: '[error]', prefixColor: COLORS.error, text: msg };
    }

    if (type === 'system') {
      return { prefix: '[system]', prefixColor: COLORS.text.muted, text: '' };
    }

    return { prefix: '', prefixColor: COLORS.text.secondary, text: raw };
  } catch {
    return { prefix: '', prefixColor: COLORS.text.secondary, text: raw };
  }
}

interface BackgroundTasksPanelProps {
  getCalls: UseBackgroundTasksParams['getCalls'];
  isFocused: boolean;
  onFocusReturn: (reason: BackgroundTasksFocusReturn) => void;
  onCancelTool?: (toolId: string) => void;
  onProcessKilled?: (label: string, pid?: number) => void;
  /** Called when the panel gets its first task or loses its last one. */
  onHasTasksChange?: (hasTasks: boolean) => void;
  width: number;
}

const DETAIL_MAX_UPDATES = 10;

function formatAge(startTime?: number): string {
  if (!startTime) return '';
  const seconds = Math.floor((Date.now() - startTime) / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h${minutes % 60}m`;
}

function CollapsedView({ processCount }: { processCount: number }) {
  const t = getI18n().t.bind(getI18n());
  const runningText = t('common:backgroundTasks.runningInBackground', {
    description: '',
  }).trimStart();

  return (
    <Box marginLeft={1}>
      <Text color={COLORS.subagent.panelBg}>
        <Text bold>
          {t('common:backgroundTasks.processCount', { count: processCount })}
        </Text>
        {` ${runningText}`}
      </Text>
      <Text color={COLORS.text.muted}>
        {' '}
        {t('common:backgroundTasks.viewHint')}
      </Text>
    </Box>
  );
}

function DetailView({
  item,
  width,
  onBack,
  onKill,
  isKilling,
}: {
  item: BackgroundTaskItem;
  width: number;
  onBack: () => void;
  onKill: () => void;
  isKilling: boolean;
}) {
  const { t } = useTranslation('common');
  const [outputLines, setOutputLines] = useState<string[]>([]);

  useKeypressHandler((event) => {
    if (matchKeyboardChord(event, 'escape')) {
      onBack();
      return true;
    }
    if (matchKeyboardChord(event, 'kill-task')) {
      if (!isKilling) onKill();
      return true;
    }
    return false;
  });

  // Poll output file for live process output
  useEffect(() => {
    if (!item.outputFile) return undefined;

    const readOutput = () => {
      try {
        if (!fs.existsSync(item.outputFile!)) return;
        const stat = fs.statSync(item.outputFile!);
        const readSize = Math.min(stat.size, 4096);
        const fd = fs.openSync(item.outputFile!, 'r');
        const buffer = Buffer.alloc(readSize);
        fs.readSync(fd, buffer, 0, readSize, stat.size - readSize);
        fs.closeSync(fd);
        const content = buffer.toString('utf-8');
        const lines = content.split('\n').filter((l) => l.length > 0);
        setOutputLines(lines.slice(-DETAIL_MAX_UPDATES));
      } catch {
        // File may not exist yet or be inaccessible
      }
    };

    readOutput();
    const interval = setInterval(readOutput, 2000);
    return () => clearInterval(interval);
  }, [item.outputFile]);

  const age = formatAge(item.startTime);

  return (
    <Box flexDirection="column" marginLeft={1} width={width - 2}>
      <Box>
        <Text color={COLORS.primary} bold>
          {item.label}
        </Text>
        {item.pid && (
          <Text color={COLORS.text.muted}>
            {' '}
            {t('common:backgroundTasks.pidLabel', { pid: item.pid })}
          </Text>
        )}
      </Box>
      {(age || item.detail) && (
        <Box>
          <Text color={COLORS.text.muted}>
            {age ? t('backgroundTasks.startedAgo', { age }) : ''}
            {age && item.detail ? ' | ' : ''}
            {item.detail || ''}
          </Text>
        </Box>
      )}

      {outputLines.length > 0 && (
        <Box flexDirection="column" marginTop={1}>
          <Text color={COLORS.text.muted}>
            {t('backgroundTasks.latestOutput')}
          </Text>
          {outputLines.map((line, i) => {
            const parsed = parseOutputLine(line);
            return (
              <Box key={`out-${i}`}>
                {parsed.prefix ? (
                  <>
                    <Text color={parsed.prefixColor} bold>
                      {parsed.prefix}
                    </Text>
                    {parsed.text ? (
                      <Text color={COLORS.text.secondary}>
                        {' '}
                        {truncateLine(
                          parsed.text,
                          width - 4 - parsed.prefix.length - 1
                        )}
                      </Text>
                    ) : null}
                  </>
                ) : (
                  <Text color={COLORS.text.secondary}>
                    {truncateLine(parsed.text, width - 4)}
                  </Text>
                )}
              </Box>
            );
          })}
        </Box>
      )}

      {!item.outputFile &&
        item.progressUpdates &&
        item.progressUpdates.length > 0 && (
          <Box flexDirection="column" marginTop={1}>
            <Text color={COLORS.text.muted}>
              {t('backgroundTasks.latestOutput')}
            </Text>
            {item.progressUpdates
              .slice(-DETAIL_MAX_UPDATES)
              .map((update, i) => {
                const uType = 'type' in update ? (update.type as string) : '';
                const toolName =
                  'toolName' in update ? (update.toolName as string) : '';
                const details =
                  ('details' in update
                    ? (update.details as string)
                    : undefined) ??
                  ('text' in update ? (update.text as string) : undefined) ??
                  ('error' in update ? (update.error as string) : undefined) ??
                  '';

                let prefix = '';
                let prefixColor = COLORS.text.muted;

                if (uType === 'tool_call' && toolName) {
                  prefix = `[tool] ${toolName}`;
                  prefixColor = COLORS.primary;
                } else if (uType === 'tool_result' && toolName) {
                  const isErr = 'error' in update && update.error;
                  prefix = `[result] ${toolName}`;
                  prefixColor = isErr ? COLORS.error : COLORS.success;
                } else if (uType === 'message') {
                  prefix = '[assistant]';
                  prefixColor = COLORS.primary;
                } else if (uType === 'error') {
                  prefix = '[error]';
                  prefixColor = COLORS.error;
                }

                return (
                  <Box key={`update-${i}`}>
                    {prefix ? (
                      <>
                        <Text color={prefixColor} bold>
                          {prefix}
                        </Text>
                        {details ? (
                          <Text color={COLORS.text.secondary}>
                            {' '}
                            {truncateLine(
                              details,
                              width - 4 - prefix.length - 1
                            )}
                          </Text>
                        ) : null}
                      </>
                    ) : (
                      <Text color={COLORS.text.secondary}>
                        {truncateLine(details, width - 4)}
                      </Text>
                    )}
                  </Box>
                );
              })}
          </Box>
        )}

      <Box marginTop={1}>
        {isKilling ? (
          <Text color={COLORS.warning}>
            {t('backgroundTasks.sendingKillSignal')}
          </Text>
        ) : (
          <Text color={COLORS.text.muted}>
            {t('backgroundTasks.detailControls')}
          </Text>
        )}
      </Box>
    </Box>
  );
}

export function BackgroundTasksPanel({
  getCalls,
  isFocused,
  onFocusReturn,
  onCancelTool,
  onProcessKilled,
  onHasTasksChange,
  width,
}: BackgroundTasksPanelProps) {
  const { t } = useTranslation('common');
  const { items, refresh } = useBackgroundTasks({ getCalls });
  const hasTasks = items.length > 0;
  useEffect(() => {
    onHasTasksChange?.(hasTasks);
  }, [hasTasks, onHasTasksChange]);
  const [view, setView] = useState<PanelView>('collapsed');
  const [detailId, setDetailId] = useState<string | null>(null);
  const prevFocusedRef = useRef(false);

  // Canonical menu-list selection for the expanded task list. Identity-based,
  // so a task list refresh never jumps the highlight; when the selected task
  // disappears (killed/finished) the selection falls back to the first row.
  const { selectedIndex, selectKey } = useMenuListSelection<BackgroundTaskItem>(
    {
      rows: items,
      rowKey: (item) => item.id,
      // Re-anchor to the first row whenever focus changes (the old
      // setSelectedIndex(0) on focus gain).
      epoch: isFocused,
      onSelect: (item) => {
        setDetailId(item.id);
        setView('detail');
      },
      onCancel: () => {
        setView('collapsed');
        onFocusReturn(BackgroundTasksFocusReturn.Escape);
      },
      enableCharKeys: false,
      isActive: isFocused && view === 'expanded',
    }
  );

  // Render-time state derivation: auto-expand on focus gain (own state only)
  if (isFocused !== prevFocusedRef.current) {
    if (isFocused && items.length > 0) {
      setView('expanded');
    }
    prevFocusedRef.current = isFocused;
  }

  // Parent callback must go in useEffect to avoid updating parent state during render
  useEffect(() => {
    // Nothing to focus: hand focus back to the row it came from.
    if (isFocused && items.length === 0) {
      setView('collapsed');
      onFocusReturn(BackgroundTasksFocusReturn.Up);
    }
  }, [isFocused, items.length, onFocusReturn]);

  // The detail view shows one task by its identity. When that task ends, the
  // panel returns to the list rather than showing the next task with its kill
  // key armed.
  const detailItem =
    view === 'detail' ? items.find((item) => item.id === detailId) : undefined;
  if (view === 'detail' && !detailItem) {
    setView('expanded');
  }

  // The rows whose stop the session has not answered yet.
  const [stoppingIds, setStoppingIds] = useState<ReadonlySet<string>>(
    () => new Set()
  );

  const handleGracefulKill = useCallback(
    (item: BackgroundTaskItem) => {
      const sessionId = getSessionService().getCurrentSessionId();
      if (item.processId && sessionId) {
        setStoppingIds((ids) => new Set(ids).add(item.id));
        void getTuiDaemonAdapter()
          .killBackgroundProcess(sessionId, item.processId)
          .then(({ killed }) => {
            if (killed) onProcessKilled?.(item.label, item.pid);
          })
          .catch((error: unknown) => {
            logWarn('[BackgroundTasks] Failed to stop background process', {
              cause: error,
            });
          })
          .finally(() => {
            setStoppingIds((ids) => {
              const rest = new Set(ids);
              rest.delete(item.id);
              return rest;
            });
          });
      } else if (item.toolId && onCancelTool) {
        onCancelTool(item.toolId);
        onProcessKilled?.(item.label);
        refresh();
        setView('expanded');
      } else {
        setView('expanded');
      }
    },
    [onCancelTool, onProcessKilled, refresh]
  );

  // Keyboard handling for the collapsed view, plus the expanded view's
  // up-arrow boundary: the selection hook owns Escape/arrows/Enter while
  // expanded and lets an up-arrow on the first row fall through (it cannot
  // move the selection), which collapses the panel back to the input here.
  useKeypressHandler(
    (event) => {
      if (view === 'collapsed') {
        if (
          matchKeyboardChord(event, 'enter') ||
          matchKeyboardChord(event, 'down-arrow')
        ) {
          setView('expanded');
          selectKey(null);
          return true;
        }
        if (matchKeyboardChord(event, 'escape')) {
          onFocusReturn(BackgroundTasksFocusReturn.Escape);
          return true;
        }
        if (matchKeyboardChord(event, 'up-arrow')) {
          onFocusReturn(BackgroundTasksFocusReturn.Up);
          return true;
        }
        return false;
      }

      if (
        view === 'expanded' &&
        selectedIndex === 0 &&
        matchKeyboardChord(event, 'up-arrow')
      ) {
        setView('collapsed');
        onFocusReturn(BackgroundTasksFocusReturn.Up);
        return true;
      }

      return false;
    },
    { isActive: isFocused && view !== 'detail' }
  );

  if (items.length === 0) {
    return null;
  }

  if (detailItem) {
    return (
      <DetailView
        item={detailItem}
        width={width}
        onBack={() => setView('expanded')}
        onKill={() => handleGracefulKill(detailItem)}
        isKilling={stoppingIds.has(detailItem.id)}
      />
    );
  }

  if (view === 'collapsed' || !isFocused) {
    return <CollapsedView processCount={items.length} />;
  }

  // expanded view
  return (
    <Box flexDirection="column" marginLeft={1}>
      {items.map((item, index) => {
        const isSelected = index === selectedIndex;
        const prefix = isSelected ? '> ' : '  ';
        const pidStr = item.pid
          ? ` ${t('common:backgroundTasks.pidLabel', { pid: item.pid })}`
          : '';
        const detailStr = item.detail ? `: ${item.detail}` : '';
        // A line break is drawn as a space, so it cannot put the row on a
        // second screen line. Wide characters still can: the cut counts
        // UTF-16 units.
        const label = truncateLine(
          `${item.label}${detailStr}${pidStr}`.replaceAll('\n', ' '),
          width - 6
        );

        return (
          <Box key={item.id}>
            <Text
              color={isSelected ? COLORS.primary : COLORS.text.secondary}
              bold={isSelected}
            >
              {prefix}
              {label}
            </Text>
          </Box>
        );
      })}
      <Text color={COLORS.text.muted}>{t('backgroundTasks.enterHint')}</Text>
    </Box>
  );
}
