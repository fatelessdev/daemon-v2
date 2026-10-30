import { useMemo, useRef } from 'react';

import {
  getDroidsListRanks,
  sortDroidsListSections,
} from '@/components/droids-view/utils';
import { compareDroidsByActivity } from '@/services/droids-view/droidState';
import type {
  DroidComparator,
  DroidGroupSection,
  DroidRank,
} from '@/services/droids-view/types';

/**
 * `sections` in the order their rows keep while the list stays open, and the
 * comparator that keeps it. Droids rank newest first once `ranked` says the
 * first listing answered, then keep their places within a group while they
 * work, so rows don't move under the cursor. Changing groups still moves a
 * droid, and droids listed since rank by their own activity. Ranks start
 * empty on each mount, so every visit opens newest first.
 */
export function useStableDroidRanks(
  sections: readonly DroidGroupSection[],
  ranked: boolean
): { sections: DroidGroupSection[]; compare: DroidComparator } {
  const ranksRef = useRef<ReadonlyMap<string, DroidRank>>(new Map());
  const stable = useMemo(() => {
    const ranks = getDroidsListRanks(sections, ranksRef.current);
    const compare = compareDroidsByActivity(ranks);
    return {
      ranks,
      sections: sortDroidsListSections(sections, compare),
      compare,
    };
  }, [sections]);
  if (ranked) ranksRef.current = stable.ranks;
  return { sections: stable.sections, compare: stable.compare };
}
