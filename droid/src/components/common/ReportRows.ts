import { type DOMElement, useBoxMetrics } from 'ink';
import { memo, type RefObject, useLayoutEffect } from 'react';

/**
 * Reports the rows `target` lays out to as they change, also when only its
 * contents or siblings do. A memoized leaf, so the component drawing
 * `target` doesn't schedule a measuring commit on each redraw, which back to
 * back trips React's nested update limit (error #185). `onRows` must be
 * stable. Mount it only while the box shows: a hidden one measures NaN, and
 * Ink's hook would measure it again on every render.
 */
export const ReportRows = memo(function ReportRows({
  target,
  onRows,
}: {
  target: RefObject<DOMElement | null>;
  onRows: (rows: number) => void;
}) {
  const { height, hasMeasured } = useBoxMetrics(target);
  useLayoutEffect(() => {
    if (hasMeasured) onRows(height);
  }, [hasMeasured, height, onRows]);
  return null;
});
