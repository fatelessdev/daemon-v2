import { useEffect } from 'react';

import { COMPUTER_ACTIVITY_REPORT_INTERVAL_MS } from '@/hooks/constants';
import { getRemoteDaemonMachineId } from '@/services/droids-view/droidState';
import { getMachineInventory } from '@/services/machines/MachineInventory';

/**
 * Keeps machines' computers awake for as long as the caller passes them:
 * reports activity on each now and every
 * {@link COMPUTER_ACTIVITY_REPORT_INTERVAL_MS}, once per computer however
 * many times it is passed. A change to the set reports each computer still
 * in it at once and restarts the interval; a computer left out goes back to
 * the backend's idle policy. This machine, which has no computer to report,
 * and a template launch, whose computer does not exist yet, are left out.
 */
export function useKeepComputersAwake(
  machineIds: readonly (string | undefined)[]
): void {
  // A string key, so a render that passes the same computers in a new array
  // keeps the interval running.
  const key = [
    ...new Set(
      machineIds.flatMap((machineId) => {
        const computerId = machineId && getRemoteDaemonMachineId(machineId);
        return computerId ? [computerId] : [];
      })
    ),
  ]
    .toSorted()
    .join('\n');
  useEffect(() => {
    if (!key) return;
    const computerIds = key.split('\n');
    const report = () => {
      for (const computerId of computerIds) {
        getMachineInventory().recordActivity(computerId);
      }
    };
    report();
    const timer = setInterval(report, COMPUTER_ACTIVITY_REPORT_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [key]);
}
