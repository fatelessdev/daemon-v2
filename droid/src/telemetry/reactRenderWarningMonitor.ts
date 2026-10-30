import { logWarn, Metrics } from '@factory/logging';
import { Metric } from '@factory/logging/metrics/enums';

import { setConsoleErrorMonitor } from '@/utils/patch-console';
import { getCliRuntimeMetricLabels } from '@/utils/startupLatency';

/**
 * Forwards React render-loop warnings to telemetry. React reports
 * "Maximum update depth exceeded" and render-phase update violations via
 * console.error, which the CLI patches into a local file sink — so an
 * alive-but-looping TUI session was previously invisible in Axiom unless
 * it crashed startup outright (CLI-1127, bug report 34a90862).
 *
 * Occurrences are counted locally and flushed as an aggregated counter so
 * a sustained loop (hundreds of warnings/second) cannot flood telemetry.
 * Only the classified kind is forwarded, never the console message text.
 */

const FLUSH_INTERVAL_MS = 60_000;

const WARNING_KINDS = [
  { kind: 'max_update_depth', pattern: /Maximum update depth exceeded/ },
  {
    kind: 'render_phase_update',
    pattern: /Cannot update a component .* while rendering/,
  },
] as const;

type WarningKind = (typeof WARNING_KINDS)[number]['kind'];

const pendingCounts = new Map<WarningKind, number>();
const reportedKinds = new Set<WarningKind>();
let flushTimer: ReturnType<typeof setInterval> | null = null;

function flushPendingCounts(): void {
  for (const [kind, count] of pendingCounts) {
    Metrics.addToCounter(Metric.CLI_TUI_REACT_RENDER_WARNING, count, {
      ...getCliRuntimeMetricLabels(),
      reason: kind,
    });
  }
  pendingCounts.clear();
}

function handleConsoleError(message: string): void {
  const match = WARNING_KINDS.find(({ pattern }) => pattern.test(message));
  if (!match) return;

  pendingCounts.set(match.kind, (pendingCounts.get(match.kind) ?? 0) + 1);

  if (!reportedKinds.has(match.kind)) {
    reportedKinds.add(match.kind);
    logWarn('[tui] React render-phase warning detected', {
      reason: match.kind,
    });
    flushPendingCounts();
  }
}

function uninstall(): void {
  setConsoleErrorMonitor(null);
  if (flushTimer) {
    clearInterval(flushTimer);
    flushTimer = null;
  }
  flushPendingCounts();
  reportedKinds.clear();
}

/**
 * Install the monitor on the patched console.error sink. Returns a dispose
 * function that flushes any pending counts and detaches the monitor.
 */
export function installReactRenderWarningTelemetry(): () => void {
  if (flushTimer) {
    return uninstall;
  }
  setConsoleErrorMonitor(handleConsoleError);
  flushTimer = setInterval(flushPendingCounts, FLUSH_INTERVAL_MS);
  flushTimer.unref?.();
  return uninstall;
}
