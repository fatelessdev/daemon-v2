import { useRef, useState } from 'react';

import { MAX_SESSION_SEARCH_QUERY_LENGTH } from '@factory/common/session';

import { DroidsSearchStatus } from '@/components/droids-view/enums';
import type {
  DroidsSearch,
  DroidsSearchReader,
} from '@/components/droids-view/types';
import { useMountEffect } from '@/hooks/useMountEffect';
import {
  DROIDS_VIEW_SEARCH_DEBOUNCE_MS,
  DROIDS_VIEW_SEARCH_MIN_CHARS,
} from '@/services/droids-view/constants';
import type { CatalogSearchCursors, Droid } from '@/services/droids-view/types';

const IDLE_SEARCH: DroidsSearch = {
  query: '',
  status: DroidsSearchStatus.Idle,
  droids: [],
  cursors: undefined,
};

/**
 * A droid list's filter and its search of older droids with `read`, which
 * starts once typing pauses and the filter is long enough. A newer filter
 * drops the search before it, and leaving drops the one in flight. Without
 * `read`, the filter only filters.
 */
export function useDroidsSearch(read: DroidsSearchReader | undefined) {
  const [query, setQueryState] = useState('');
  const [search, setSearch] = useState(IDLE_SEARCH);
  // Read by `more`, which can run before the state it follows renders.
  const searchRef = useRef(search);
  const timerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  const requestRef = useRef<AbortController>(undefined);

  const update = (next: DroidsSearch): void => {
    searchRef.current = next;
    setSearch(next);
  };

  const cancel = (): void => {
    clearTimeout(timerRef.current);
    timerRef.current = undefined;
    requestRef.current?.abort();
    requestRef.current = undefined;
  };
  useMountEffect(() => cancel);

  /** Reads the page at `cursors` after the `droids` already read. */
  const readPage = (
    text: string,
    droids: readonly Droid[],
    cursors: CatalogSearchCursors | undefined
  ): void => {
    if (!read) return;
    const request = new AbortController();
    requestRef.current = request;
    read(text, { signal: request.signal, cursors }).then(
      (page) => {
        if (request.signal.aborted) return;
        requestRef.current = undefined;
        const seen = new Set(droids.map((droid) => droid.sessionId));
        // A page's row replaces an earlier one with its id, such as a local
        // match a retry finds on its backend machine.
        const incoming = new Map(
          page.droids.map((droid) => [droid.sessionId, droid])
        );
        const failed = 'failed' in page;
        update({
          query: text,
          status: failed ? DroidsSearchStatus.Failed : DroidsSearchStatus.Done,
          droids: [
            ...droids.map((droid) => incoming.get(droid.sessionId) ?? droid),
            ...page.droids.filter((droid) => !seen.has(droid.sessionId)),
          ],
          cursors: failed ? cursors : page.cursors,
        });
      },
      () => {
        if (request.signal.aborted) return;
        requestRef.current = undefined;
        update({
          query: text,
          status: DroidsSearchStatus.Failed,
          droids,
          cursors,
        });
      }
    );
  };

  const setQuery = (next: string): void => {
    setQueryState(next);
    const text = next.trim();
    if (text === searchRef.current.query) return;
    cancel();
    if (
      !read ||
      text.length < DROIDS_VIEW_SEARCH_MIN_CHARS ||
      text.length > MAX_SESSION_SEARCH_QUERY_LENGTH
    ) {
      update(IDLE_SEARCH);
      return;
    }
    // Searching from the first keystroke keeps "no match" from flashing
    // while typing pauses.
    update({
      query: text,
      status: DroidsSearchStatus.Searching,
      droids: [],
      cursors: undefined,
    });
    timerRef.current = setTimeout(() => {
      timerRef.current = undefined;
      readPage(text, [], undefined);
    }, DROIDS_VIEW_SEARCH_DEBOUNCE_MS);
  };

  /** Retries a failed search, or reads the next page of matches. */
  const more = (): void => {
    const current = searchRef.current;
    if (!read) return;
    const retry = current.status === DroidsSearchStatus.Failed;
    if (
      !retry &&
      !(current.status === DroidsSearchStatus.Done && current.cursors)
    ) {
      return;
    }
    update({ ...current, status: DroidsSearchStatus.Searching });
    readPage(current.query, current.droids, current.cursors);
  };

  // A list that stops searching drops what it found.
  return { query, setQuery, search: read ? search : IDLE_SEARCH, more };
}
