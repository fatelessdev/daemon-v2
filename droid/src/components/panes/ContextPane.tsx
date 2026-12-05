import { useEffect, useState } from 'react';

import { DaemonClient } from '@factory/daemon-sdk';
import { logException } from '@factory/logging';

import {
  CONTEXT_MAP_REFRESH_MS,
  CONTEXT_PANE_CHROME_COLUMNS,
  CONTEXT_PANE_CHROME_ROWS,
} from '@/components/context-map/constants';
import { ContextMap } from '@/components/context-map/ContextMap';
import { ContextMapPhase, MapDirection } from '@/components/context-map/enums';
import {
  contextMapGeometry,
  findNeighbor,
} from '@/components/context-map/layout';
import {
  advanceFeed,
  buildContextMapView,
} from '@/components/context-map/model';
import type { ContextFeed } from '@/components/context-map/types';
import { InfoPane } from '@/components/panes/InfoPane';
import { useKeypressHandler } from '@/hooks/useKeypressHandler';
import { getI18n } from '@/i18n';
import { NamedKey } from '@/keyboard/enums';
import { isKey, plainChar } from '@/keyboard/keyEventMatcher';
import type { KeyPress } from '@/keyboard/types';
import { PaneCloseReason, PaneKind } from '@/panes/enums';
import type { PaneComponentProps } from '@/panes/types';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';

import type { ReactElement } from 'react';

function arrowDirection(event: KeyPress): MapDirection | undefined {
  if (isKey(event, NamedKey.UpArrow)) return MapDirection.Up;
  if (isKey(event, NamedKey.DownArrow)) return MapDirection.Down;
  if (isKey(event, NamedKey.LeftArrow)) return MapDirection.Left;
  if (isKey(event, NamedKey.RightArrow)) return MapDirection.Right;
  return undefined;
}

/**
 * Pane for `/context`: a live treemap of the session's context window. It
 * re-fetches the breakdown every {@link CONTEXT_MAP_REFRESH_MS} while open, so
 * the map grows as the session does; arrows move between tiles, Enter drills
 * into one, Esc climbs back out and finally closes. Once a breakdown has
 * arrived it stays on screen through failing refreshes, marked stale; a
 * daemon that does not support the request stops the polling until r.
 */
export function ContextPane({
  payload,
  width,
  height,
  footerVisible,
  onClose,
}: PaneComponentProps<PaneKind.Context>): ReactElement {
  const sessionId = payload?.sessionId;
  const [feed, setFeed] = useState<ContextFeed>();
  const [failed, setFailed] = useState(false);
  const [reloads, setReloads] = useState(0);
  const [phase, setPhase] = useState(ContextMapPhase.After);
  const [trail, setTrail] = useState<readonly string[]>([]);
  const [selectedId, setSelectedId] = useState<string>();
  const [listPreferred, setListPreferred] = useState(false);

  useEffect(() => {
    if (!sessionId) return undefined;
    let cancelled = false;
    let failing = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      try {
        const next = await getTuiDaemonAdapter().getContextBreakdown(sessionId);
        if (cancelled) return;
        failing = false;
        setFeed((previous) => advanceFeed(previous, next));
        setFailed(false);
      } catch (error) {
        if (cancelled) return;
        // Polling would otherwise log the same outage every refresh.
        if (!failing) logException(error, 'Error loading context breakdown');
        failing = true;
        setFailed(true);
        // A daemon without the method rejects every poll the same way, so
        // polling waits for an explicit retry (r) instead.
        if (DaemonClient.isUnsupportedMethodFailure(error)) return;
      }
      if (!cancelled) {
        timer = setTimeout(() => {
          void load();
        }, CONTEXT_MAP_REFRESH_MS);
      }
    };
    void load();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [sessionId, reloads]);

  const view =
    feed &&
    buildContextMapView({
      feed,
      phase,
      trail,
      selectedId,
      geometry: contextMapGeometry({
        cols: width - CONTEXT_PANE_CHROME_COLUMNS,
        rows: height - CONTEXT_PANE_CHROME_ROWS,
        footerVisible,
        listPreferred,
      }),
      stale: failed,
    });

  useKeypressHandler((event) => {
    const char = plainChar(event);
    const path = view?.trail.slice(1).map((node) => node.id) ?? [];
    const back = () => {
      setTrail(path.slice(0, -1));
      setSelectedId(path[path.length - 1]);
    };
    const escape = isKey(event, NamedKey.Escape);
    if (
      escape ||
      isKey(event, NamedKey.Backspace) ||
      isKey(event, NamedKey.Delete)
    ) {
      if (path.length > 0) back();
      else if (escape) onClose(PaneCloseReason.User);
      return true;
    }
    if (char === 'r') {
      setReloads((count) => count + 1);
      return true;
    }
    if (!view) return false;
    const { geometry, tiles, selected } = view;
    const direction = arrowDirection(event);
    if (
      isKey(event, NamedKey.Return) ||
      (geometry.list && direction === MapDirection.Right)
    ) {
      const tile = selected === undefined ? undefined : tiles[selected];
      if (tile && tile.children.length > 0) {
        setTrail([...path, tile.id]);
        setSelectedId(undefined);
      }
      return true;
    }
    if (geometry.list && direction === MapDirection.Left) {
      if (path.length > 0) back();
      return true;
    }
    if (isKey(event, NamedKey.Tab)) {
      if (view.compaction) {
        setPhase((shown) =>
          shown === ContextMapPhase.After
            ? ContextMapPhase.Before
            : ContextMapPhase.After
        );
      }
      return true;
    }
    if (char === 'l') {
      if (geometry.mapFits) setListPreferred((preferred) => !preferred);
      return true;
    }
    if (!direction) return false;
    if (selected === undefined) return true;
    const next = geometry.list
      ? selected + (direction === MapDirection.Down ? 1 : -1)
      : findNeighbor(view.rects, selected, direction);
    const tile = tiles[next];
    if (tile) setSelectedId(tile.id);
    return true;
  });

  if (!view) {
    const t = getI18n().t;
    return (
      <InfoPane
        title={t('common:contextMap.title')}
        lines={
          failed
            ? [t('common:infoPane.loadError'), t('common:contextMap.retry')]
            : [t('common:infoPane.loading')]
        }
        width={width}
        height={height}
        footerVisible={footerVisible}
        isActive={false}
      />
    );
  }
  return <ContextMap view={view} width={width} height={height} />;
}
