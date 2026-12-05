import { useCallback, useState } from 'react';

import type { MouseRowSources } from '@/components/mouse/types';
import type {
  LeadChatDrawnRowsHandler,
  LeadChatUnit,
} from '@/components/transcript-rows/types';

/**
 * The rows each unit of a chat `width` columns wide counts: those it drew
 * to, once `reportDrawnRows` hears them, else its estimate, and where
 * `rowSources` keeps the lines they last drew.
 */
export function useLeadChatDrawnRows(width: number): {
  reportDrawnRows: LeadChatDrawnRowsHandler;
  rowsOf: (unit: LeadChatUnit) => number;
  rowSources: MouseRowSources;
} {
  const [rowSources] = useState<MouseRowSources>(() => new Map());
  // The rows a shown unit laid out to where they differ from its estimate.
  const [drawnRows, setDrawnRows] = useState<
    ReadonlyMap<string, { signature: string; width: number; rows: number }>
  >(() => new Map());
  const reportDrawnRows = useCallback<LeadChatDrawnRowsHandler>(
    (unit, drawnWidth, rows) => {
      setDrawnRows((drawn) => {
        const known = drawn.get(unit.key);
        const isKnown =
          known?.signature === unit.signature && known.width === drawnWidth;
        if (isKnown && known.rows === rows) return drawn;
        if (!isKnown && rows === unit.estimatedRows) return drawn;
        return new Map(drawn).set(unit.key, {
          signature: unit.signature,
          width: drawnWidth,
          rows,
        });
      });
    },
    []
  );
  const rowsOf = useCallback(
    (unit: LeadChatUnit) => {
      const drawn = drawnRows.get(unit.key);
      return drawn?.signature === unit.signature && drawn.width === width
        ? drawn.rows
        : unit.estimatedRows;
    },
    [drawnRows, width]
  );
  return { reportDrawnRows, rowsOf, rowSources };
}
