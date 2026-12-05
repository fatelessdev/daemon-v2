import { measureElement, type DOMElement } from 'ink';
import {
  createContext,
  useContext,
  useLayoutEffect,
  useRef,
  type RefObject,
} from 'react';

/**
 * Setter a pane calls to report its natural row count up to PaneHost, so the
 * height budget can content-size it. Self-loading info panes
 * (StatsPane/ExperimentsPane, via useAsyncPaneLines) report `undefined` while
 * loading (the pane keeps its fixed loading height) and the settled line count
 * afterward; self-measuring panes report through
 * {@link useMeasuredPaneContent}. Null when no PaneHost provides it (e.g. panes
 * rendered in isolation tests) — reporting is then a no-op and preference
 * sizing governs.
 */
export const PaneContentReportContext = createContext<
  ((rows: number | undefined) => void) | null
>(null);

/**
 * Sizes the pane to its measured content, for a pane whose layout does not
 * depend on its height budget. The returned ref goes on a `flexShrink={0}` box
 * around the whole pane: Yoga squeezes the rows of content taller than its box
 * into each other, so the box has to keep its natural height both to be
 * measured and to stay legible until the pane grows. Reports `undefined` while
 * `enabled` is false, which hands sizing back to the pane's preference.
 */
export function useMeasuredPaneContent(
  enabled = true
): RefObject<DOMElement | null> {
  const report = useContext(PaneContentReportContext);
  const contentRef = useRef<DOMElement | null>(null);

  // Every commit can change the height (a typed newline, a wrapped line); an
  // unchanged report is a no-op state update in PaneHost.
  useLayoutEffect(() => {
    const node = contentRef.current;
    report?.(enabled && node ? measureElement(node).height : undefined);
  });

  return contentRef;
}
