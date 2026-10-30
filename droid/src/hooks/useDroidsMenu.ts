import { useCallback, useEffect, useRef, useState } from 'react';

import { logException } from '@factory/logging';

import { DroidsFlow } from '@/hooks/enums';
import type { UseDroidsMenu } from '@/hooks/types';
import { getI18n } from '@/i18n/index';
import { getDroidLoaderSingleton } from '@/services/droids/CustomDroidRegistry';
import type { DroidConfig } from '@/services/droids/types';

import type { CustomDroid } from '@factory/common/settings';

export function useDroidsMenu(): UseDroidsMenu {
  const [show, setShow] = useState(false);
  const [flow, setFlowState] = useState<DroidsFlow>(DroidsFlow.Menu);
  const [selected, setSelected] = useState<DroidConfig | null>(null);
  const [droids, setDroids] = useState<CustomDroid[] | null>(null);
  const [droidsLoading, setDroidsLoading] = useState(false);
  const [droidsError, setDroidsError] = useState<string | null>(null);
  // Menu sub-view selection, lifted here (out of DroidsMenu local state) so the
  // host can size the pane to the open detail's line count. Reset whenever the
  // flow changes or the manager closes, matching the pre-lift behavior where
  // DroidsMenu remounted fresh on every open / sub-flow return.
  const [detailDroid, setDetailDroid] = useState<CustomDroid | null>(null);
  const [showDetail, setShowDetail] = useState(false);
  // Monotonic reload counter so a slow in-flight reload cannot apply its result
  // over a newer reload's result (e.g. rapid reopen or a post-CRUD refresh).
  const reloadGenerationRef = useRef(0);

  const reloadDroids = useCallback(async () => {
    reloadGenerationRef.current += 1;
    const generation = reloadGenerationRef.current;
    const isCurrent = () => reloadGenerationRef.current === generation;
    try {
      setDroidsLoading(true);
      setDroidsError(null);
      const loaded = await getDroidLoaderSingleton().loadAllDroidsFresh();
      if (isCurrent()) {
        setDroids(loaded);
      }
    } catch (err) {
      logException(err, 'Failed to load droids in menu');
      if (isCurrent()) {
        setDroidsError(getI18n().t('common:droids.failedToLoadDroids'));
        setDroids([]);
      }
    } finally {
      if (isCurrent()) {
        setDroidsLoading(false);
      }
    }
  }, []);

  // Load (and reload) the list whenever the manager is showing its menu view.
  // This matches the pre-pane behavior where DroidsMenu reloaded on every mount
  // (open + return from a create/edit/delete/import sub-flow), so CRUD changes
  // are reflected, while keeping the records owned by the controller so the host
  // can size the pane to the raw record count.
  useEffect(() => {
    if (show && flow === DroidsFlow.Menu) {
      void reloadDroids();
    }
  }, [show, flow, reloadDroids]);

  const resetMenuSelection = useCallback(() => {
    setDetailDroid(null);
    setShowDetail(false);
  }, []);

  const open = useCallback(() => {
    setShow(true);
  }, []);

  const close = useCallback(() => {
    setShow(false);
    setFlowState(DroidsFlow.Menu);
    setSelected(null);
    resetMenuSelection();
  }, [resetMenuSelection]);

  const setFlow = useCallback(
    (next: DroidsFlow) => {
      resetMenuSelection();
      setFlowState(next);
    },
    [resetMenuSelection]
  );

  const triggerReload = useCallback(() => {
    void reloadDroids();
  }, [reloadDroids]);

  return {
    show,
    open,
    close,
    flow,
    setFlow,
    selected,
    setSelected,
    droids,
    droidsLoading,
    droidsError,
    reloadDroids: triggerReload,
    detailDroid,
    setDetailDroid,
    showDetail,
    setShowDetail,
  };
}
