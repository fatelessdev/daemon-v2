import { Box, Text } from 'ink';
import { useEffect, useState, useRef, useCallback, useMemo } from 'react';

import { assertNever } from '@factory/utils/errors';

import { COLORS } from '@/components/chat/themedColors';
import { getContextTokenLimit } from '@/components/FooterStatusRow';
import { getI18n } from '@/i18n';
import { StatusLineFailureReason } from '@/services/enums';
import { getSettingsService } from '@/services/SettingsService';
import { getStatusLineService } from '@/services/StatusLineService';
import type {
  PrState,
  StatusLineFailure,
  StatusLineRemoteSession,
} from '@/services/types';
import { ESC } from '@/utils/constants';
import { ansiRuns } from '@/utils/displayWidth';
import { AnsiRunKind } from '@/utils/enums';
import {
  renderTerminalLine,
  sanitizeTerminalText,
  textSegment,
  wrapTerminalText,
} from '@/utils/terminalSegments';
import { TerminalTruncationPosition } from '@/utils/terminalSegments/enums';
import type { TerminalSegment } from '@/utils/terminalSegments/types';

import type { StatusLineConfig } from '@factory/common/cli';

interface StatusLineProps {
  sessionId: string | null;
  modelId: string;
  reasoningEffort: string;
  width: number;
  lastTokenUsage: number | null;
  contextUsageRatio?: number | null;
  prState: PrState;
  remote?: Omit<StatusLineRemoteSession, 'tokenLimit'>;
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

const DEFAULT_FOREGROUND = `${ESC}[39m`;

interface CommandSgrState {
  faint: boolean;
  foreground: boolean;
}

// Only the parameters that decide whether the muted fallback applies.
function commandSgrStateAfter(
  sgr: string,
  state: CommandSgrState
): CommandSgrState {
  // An SGR run is `ESC [ params m` or the 8-bit `CSI params m`.
  const params = sgr
    .slice(sgr.startsWith('\u009b') ? 1 : 2, sgr.endsWith('m') ? -1 : undefined)
    .split(';');
  let { faint, foreground } = state;
  for (let index = 0; index < params.length; index++) {
    const param = params[index] ?? '';
    const code = param.split(':')[0];
    if (code === '' || code === '0') {
      faint = false;
      foreground = false;
    } else if (code === '2') {
      faint = true;
    } else if (code === '22') {
      faint = false;
    } else if (code === '39') {
      foreground = false;
    } else if (/^(?:3[0-7]|9[0-7])$/.test(code)) {
      foreground = true;
    } else if (code === '38' || code === '48' || code === '58') {
      if (code === '38') foreground = true;
      // 38;5;n and 38;2;r;g;b carry their arguments as separate parameters.
      if (!param.includes(':')) {
        const mode = params[index + 1];
        index += mode === '5' ? 2 : mode === '2' ? 4 : 0;
      }
    }
  }
  return { faint, foreground };
}

// Ink only resets the style it tracks at `ESC[0m`. Across an `ESC[m` it would
// keep the fallback color as still open and not draw it again, so empty
// parameters, which terminals read as 0, are written out as 0.
function withExplicitZeros(sgr: string): string {
  const introducer = sgr.startsWith('\u009b') ? '\u009b' : sgr.slice(0, 2);
  const final = sgr.endsWith('m') ? 'm' : '';
  const params = sgr
    .slice(introducer.length, final ? -1 : undefined)
    .split(';')
    .map((param) => (param === '' ? '0' : param));
  return `${introducer}${params.join(';')}${final}`;
}

/**
 * The muted fallback only colors the command's unstyled text. Text the
 * command draws faint keeps the default foreground (muted under faint is the
 * low-contrast pairing the TUI avoids), and text it colors keeps its color.
 */
function statusLineSegments(line: string): TerminalSegment[] {
  // Runs stay in one segment while the fallback applies, so a grapheme the
  // command styles partway through is still measured whole.
  const groups: { text: string; fallback: boolean }[] = [];
  let state: CommandSgrState = { faint: false, foreground: false };
  let pendingSgr = '';
  for (const run of ansiRuns(line)) {
    if (run.kind === AnsiRunKind.Sgr) {
      state = commandSgrStateAfter(run.text, state);
      pendingSgr += withExplicitZeros(run.text);
      continue;
    }
    const fallback = !state.faint && !state.foreground;
    // The command's foreground is already the default here, so this changes
    // nothing for it, but chalk reopens the fallback color at each default
    // foreground inside the text it colors. A reset in the command's SGR then
    // can't cancel the fallback for the text after it.
    const sgr =
      fallback && pendingSgr
        ? `${pendingSgr}${DEFAULT_FOREGROUND}`
        : pendingSgr;
    const last = groups.at(-1);
    if (last?.fallback === fallback) {
      last.text += sgr + run.text;
    } else {
      groups.push({ text: sgr + run.text, fallback });
    }
    pendingSgr = '';
  }
  const last = groups.at(-1);
  if (last) last.text += pendingSgr;
  return groups.map(({ text, fallback }) =>
    textSegment(text, fallback ? { color: COLORS.text.muted } : undefined, {
      preserveSgr: true,
    })
  );
}

function StatusLineRow({
  sessionId,
  modelId,
  reasoningEffort,
  width,
  lastTokenUsage,
  contextUsageRatio = null,
  prState,
  remote,
}: StatusLineProps) {
  const [statusText, setStatusText] = useState<string | null>(null);
  const [configKey, setConfigKey] = useState<string | null>(null);
  const configCheckIntervalRef = useRef<NodeJS.Timeout | null>(null);
  const normalizedLastTokenUsage =
    lastTokenUsage !== null && lastTokenUsage > 0 ? lastTokenUsage : null;
  const runtimeSnapshot = useMemo(
    () => ({
      remote,
      lastTokenUsage: normalizedLastTokenUsage,
      ...(contextUsageRatio !== null && { contextUsageRatio }),
      prState,
    }),
    [
      remote,
      normalizedLastTokenUsage,
      contextUsageRatio,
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

    const snapshot = snapshotRef.current;
    const result = await getStatusLineService().execute({
      ...snapshot,
      // Read as a run is asked for, not on each render: for an Auto Model
      // the read logs.
      remote: snapshot.remote && {
        ...snapshot.remote,
        tokenLimit:
          snapshot.lastTokenUsage === null &&
          snapshot.contextUsageRatio === undefined
            ? 0
            : getContextTokenLimit(),
      },
    });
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
              statusLineSegments(line),
              contentWidth,
              TerminalTruncationPosition.Middle
            )}
          </Text>
        </Box>
      ))}
    </Box>
  );
}

/**
 * A session another machine runs has a row of its own, so a command still
 * running for one draws nothing on the next chat.
 */
export function StatusLine({ remote, ...row }: StatusLineProps) {
  return <StatusLineRow key={remote?.sessionId} remote={remote} {...row} />;
}
