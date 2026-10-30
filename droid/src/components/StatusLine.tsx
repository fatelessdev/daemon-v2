import { Box, Text } from 'ink';
import { useEffect, useState, useRef, useCallback, useMemo } from 'react';

import { assertNever } from '@factory/utils/errors';

import { getI18n } from '@/i18n';
import { StatusLineFailureReason } from '@/services/enums';
import { getSettingsService } from '@/services/SettingsService';
import { getStatusLineService } from '@/services/StatusLineService';
import type { PrState, StatusLineFailure } from '@/services/types';
import {
  renderTerminalLine,
  sanitizeTerminalText,
  textSegment,
  wrapTerminalText,
} from '@/utils/terminalSegments';
import { TerminalTruncationPosition } from '@/utils/terminalSegments/enums';

import type { StatusLineConfig } from '@factory/common/cli';

interface StatusLineProps {
  sessionId: string | null;
  modelId: string;
  reasoningEffort: string;
  width: number;
  lastTokenUsage: number | null;
  prState: PrState;
}

/**
 * Text shown in place of the status line when the command fails. An empty row
 * is indistinguishable from "no statusline configured", so this row is the
 * user's only signal, and it has to name both the failure and the way out.
 */
function buildFailureText(failure: StatusLineFailure): string {
  const t = getI18n().t;
  const hint = t('common:statusLine.fixHint');

  switch (failure.reason) {
    case StatusLineFailureReason.Timeout:
      return `${t('common:statusLine.timedOut', {
        seconds: Math.round(failure.budgetMs / 1000),
      })} · ${hint}`;
    case StatusLineFailureReason.ExitCode:
      return `${t('common:statusLine.exitCode', {
        exitCode: failure.exitCode ?? '?',
      })} · ${hint}`;
    case StatusLineFailureReason.EmptyOutput:
      return `${t('common:statusLine.emptyOutput')} · ${hint}`;
    case StatusLineFailureReason.SpawnError:
      return `${t('common:statusLine.spawnError')} · ${hint}`;
    default:
      return assertNever(failure.reason);
  }
}

/**
 * Identity of the configured status line, used to notice edits made while the
 * session runs. It has to cover the config's contents, not just its presence:
 * repairing a broken `command` leaves `statusLine` present, and that edit is
 * the one this row exists to pick up. Serializing covers later fields too.
 */
function configIdentity(
  config: StatusLineConfig | null | undefined
): string | null {
  return config ? JSON.stringify(config) : null;
}

function wrapStatusLineText(
  text: string,
  width: number,
  maxRows: number
): string[] {
  const rows: string[] = [];
  const rawLines = text.split(/\r\n|\n|\r/);

  for (const rawLine of rawLines) {
    if (rows.length >= maxRows) break;

    rows.push(
      ...wrapTerminalText(
        sanitizeTerminalText(rawLine, { preserveSgr: true }),
        width,
        maxRows - rows.length
      )
    );
  }

  return rows.slice(0, maxRows);
}

export function StatusLine({
  sessionId,
  modelId,
  reasoningEffort,
  width,
  lastTokenUsage,
  prState,
}: StatusLineProps) {
  const [statusText, setStatusText] = useState<string | null>(null);
  const [configKey, setConfigKey] = useState<string | null>(null);
  const configCheckIntervalRef = useRef<NodeJS.Timeout | null>(null);
  const normalizedLastTokenUsage =
    lastTokenUsage !== null && lastTokenUsage > 0 ? lastTokenUsage : null;
  const runtimeSnapshot = useMemo(
    () => ({ lastTokenUsage: normalizedLastTokenUsage, prState }),
    [
      normalizedLastTokenUsage,
      prState.status,
      prState.prUrl,
      prState.prNumber,
      prState.provider,
      prState.additions,
      prState.deletions,
    ]
  );
  const snapshotRef = useRef(runtimeSnapshot);
  snapshotRef.current = runtimeSnapshot;

  const checkAndUpdate = useCallback(async () => {
    const config = getSettingsService().getStatusLine();
    setConfigKey(configIdentity(config));

    if (!config) {
      setStatusText(null);
      return;
    }

    const result = await getStatusLineService().execute(snapshotRef.current);
    setStatusText(
      result?.kind === 'failure'
        ? buildFailureText(result.failure)
        : (result?.text ?? null)
    );
  }, []);

  // Update on mount and when dependencies change
  useEffect(() => {
    void checkAndUpdate();
  }, [checkAndUpdate, sessionId, modelId, reasoningEffort, runtimeSnapshot]);

  // Periodically check for config changes (e.g., after /statusline completes)
  useEffect(() => {
    configCheckIntervalRef.current = setInterval(() => {
      if (configIdentity(getSettingsService().getStatusLine()) !== configKey) {
        void checkAndUpdate();
      }
    }, 1000);

    return () => {
      if (configCheckIntervalRef.current) {
        clearInterval(configCheckIntervalRef.current);
      }
    };
  }, [configKey, checkAndUpdate]);

  // Don't render anything if no config or no output
  if (configKey === null || !statusText) {
    return null;
  }

  const config = getSettingsService().getStatusLine();
  const boundedWidth = Math.max(1, Math.floor(width));
  const requestedPadding = Math.max(0, Math.floor(config?.padding ?? 0));
  const horizontalPadding = Math.min(
    requestedPadding,
    Math.max(0, Math.floor((boundedWidth - 1) / 2))
  );
  const maxRows = Math.min(3, Math.max(1, Math.floor(config?.maxRows ?? 1)));
  const contentWidth = Math.max(1, boundedWidth - horizontalPadding * 2);
  const statusLines = wrapStatusLineText(statusText, contentWidth, maxRows);

  return (
    <Box flexDirection="column">
      {statusLines.map((line, index) => (
        <Box
          key={`statusline-${index}`}
          width={boundedWidth}
          paddingLeft={horizontalPadding}
          paddingRight={horizontalPadding}
        >
          <Text>
            {renderTerminalLine(
              [
                textSegment(
                  line,
                  { dim: true },
                  {
                    preserveSgr: true,
                  }
                ),
              ],
              contentWidth,
              TerminalTruncationPosition.Middle
            )}
          </Text>
        </Box>
      ))}
    </Box>
  );
}
