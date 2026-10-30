import { useMemo, useSyncExternalStore } from 'react';

import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';

const noopUnsubscribe = (): void => {};

/**
 * The branch checked out in a folder on another machine, kept current while
 * mounted. `null` is a detached HEAD; `undefined` is unknown.
 */
export function useRemoteCheckoutBranch(
  machineId: string | undefined,
  cwd: string | undefined
): string | null | undefined {
  const store = useMemo(() => {
    let branch: string | null | undefined;
    return {
      subscribe: (onStoreChange: () => void): (() => void) =>
        machineId && cwd
          ? getTuiDaemonAdapter().observeRemoteCheckoutBranch(
              machineId,
              cwd,
              (next) => {
                if (next === branch) return;
                branch = next;
                onStoreChange();
              }
            )
          : noopUnsubscribe,
      getSnapshot: () => branch,
    };
  }, [machineId, cwd]);
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
}
