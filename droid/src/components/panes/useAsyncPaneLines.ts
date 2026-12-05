import { useContext, useEffect, useState } from 'react';

import { logException } from '@factory/logging';

import { PaneContentReportContext } from '@/panes/PaneContentReportContext';

import type { DependencyList } from 'react';

/**
 * Shared loading→content effect for the read-only info panes (`StatsPane`,
 * `ExperimentsPane`). Opens on the fixed-size `initialLines`, and when `enabled` runs
 * `loadLines` and swaps in its result — or logs via `logException` and shows
 * `errorLines` on failure. Every state write is guarded by a cancelled flag so a
 * pane that closes before the async work settles never sets state after unmount.
 * `deps` drives re-runs exactly like a hand-written effect dependency array.
 *
 * Once the async body settles, the hook reports its row count up to `PaneHost`
 * via `PaneContentReportContext` so the height budget can content-size the pane;
 * while loading (or disabled) it reports `undefined`, keeping the pane at its
 * fixed loading height. With no provider (isolation tests) reporting is a no-op.
 */
export function useAsyncPaneLines({
  initialLines,
  enabled,
  loadLines,
  errorLines,
  errorLogMessage,
  deps,
}: {
  initialLines: string[];
  enabled: boolean;
  loadLines: () => Promise<string[]>;
  errorLines: string[];
  errorLogMessage: string;
  deps: DependencyList;
}): string[] {
  const [lines, setLines] = useState<string[]>(initialLines);
  const [settled, setSettled] = useState(false);
  const report = useContext(PaneContentReportContext);

  useEffect(() => {
    if (!enabled) {
      return;
    }
    let cancelled = false;
    // A deps change means a fresh load: drop back to the unsettled (loading)
    // state so the pane reports `undefined` and keeps its fixed loading height
    // until this run resolves.
    setSettled(false);
    void (async () => {
      try {
        const result = await loadLines();
        if (!cancelled) {
          setLines(result);
          setSettled(true);
        }
      } catch (error) {
        logException(error, errorLogMessage);
        if (!cancelled) {
          setLines(errorLines);
          setSettled(true);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, deps);

  useEffect(() => {
    report?.(settled ? lines.length : undefined);
  }, [report, settled, lines]);

  return lines;
}
