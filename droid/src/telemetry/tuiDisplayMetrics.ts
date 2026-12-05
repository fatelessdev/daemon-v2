import { Metrics } from '@factory/logging';
import { Metric } from '@factory/logging/metrics/enums';
import { getProcessEnvironment } from '@factory/runtime/environment';
import { assertNever } from '@factory/utils/errors';

import type { MouseSelectionGesture } from '@/components/mouse/enums';
import {
  TuiCopyOutcome,
  type TuiCopySurface,
  TuiDisplayLimit,
  type TuiDisplaySource,
} from '@/telemetry/enums';
import { setTuiDisplayTag } from '@/utils/cliTelemetryClient';
import { SelectionCopyKind } from '@/utils/enums';
import { getMouseReportingBlock } from '@/utils/interactiveTerminalState';
import type {
  SelectionCopyResult,
  TranscriptReplayReason,
} from '@/utils/types';

import type { TuiDisplay } from '@factory/common/cli';
import type { SettingsLevel } from '@factory/droid-sdk-core/protocol/settings';

let shown: { display: TuiDisplay; since: number } | undefined;

function show(display: TuiDisplay): void {
  shown = { display, since: Date.now() };
  setTuiDisplayTag(display);
}

function recordShownTime(): void {
  if (!shown) return;
  Metrics.recordHistogram(
    Metric.CLI_TUI_DISPLAY_TIME_MS,
    Math.max(0, Date.now() - shown.since),
    { type: shown.display }
  );
}

/** Counts the display a launch opens in, by the level or flag that chose it. */
export function recordTuiDisplayStartup(
  display: TuiDisplay,
  source: SettingsLevel | TuiDisplaySource.Flag
): void {
  show(display);
  Metrics.addToCounter(Metric.CLI_TUI_DISPLAY_STARTUP, 1, {
    type: display,
    source,
  });
}

/** Counts a mid-session switch, and the time spent in the display it left. */
export function recordTuiDisplaySwitch(
  display: TuiDisplay,
  source: TuiDisplaySource.Command | TuiDisplaySource.Settings
): void {
  recordShownTime();
  show(display);
  Metrics.addToCounter(Metric.CLI_TUI_DISPLAY_SWITCH, 1, {
    type: display,
    source,
  });
}

/** Records the time spent in the display the session exits from. */
export function recordTuiDisplayExit(): void {
  recordShownTime();
  shown = undefined;
}

export function recordTuiDisplayLimit(limit: TuiDisplayLimit): void {
  Metrics.addToCounter(Metric.CLI_TUI_DISPLAY_LIMIT, 1, {
    kind: limit,
    ...(limit === TuiDisplayLimit.NoMouse && {
      data: { cause: getMouseReportingBlock() },
    }),
  });
}

/** Counts a clear and reprint of the printed transcript, by its reason. */
export function recordTranscriptReplay(reason: TranscriptReplayReason): void {
  Metrics.addToCounter(Metric.CLI_TUI_TRANSCRIPT_REPLAY, 1, { kind: reason });
}

function getCopyOutcome(result: SelectionCopyResult): TuiCopyOutcome {
  switch (result.kind) {
    case SelectionCopyKind.Copied:
      return TuiCopyOutcome.Native;
    case SelectionCopyKind.SentToTerminal:
      // Under tmux, copies go through tmux's buffer or its passthrough.
      return getProcessEnvironment().TMUX
        ? TuiCopyOutcome.Tmux
        : TuiCopyOutcome.Osc52;
    case SelectionCopyKind.TerminalDrops:
    case SelectionCopyKind.BrowserVscode:
      return TuiCopyOutcome.Limit;
    case SelectionCopyKind.Failed:
      return TuiCopyOutcome.Failed;
    default:
      return assertNever(result);
  }
}

export function recordTuiCopy({
  result,
  gesture,
  surface,
}: {
  result: SelectionCopyResult;
  gesture: MouseSelectionGesture;
  surface: TuiCopySurface;
}): void {
  Metrics.addToCounter(Metric.CLI_TUI_COPY, 1, {
    outcome: getCopyOutcome(result),
    kind: gesture,
    surface,
  });
}
