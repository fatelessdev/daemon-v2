import type { BackendSessionRow } from '@/api/types';
import { getMachineInventory } from '@/services/machines/MachineInventory';
import type { SessionPlacement } from '@/services/machines/types';
import {
  createSessionMachineResolver,
  getLocalMachineIdentity,
  isRowOnAnotherMachine,
} from '@/services/machines/utils';

/**
 * Reads this machine's identity once. Each call of the returned function
 * resolves rows against the computer list as it stands then (before the
 * list loads, by a row's recorded computer alone), for a caller that places
 * rows both before and after the list loads.
 */
export async function readSessionMachineResolver(): Promise<
  () => ReturnType<typeof createSessionMachineResolver>
> {
  const identity = await getLocalMachineIdentity();
  const inventory = getMachineInventory();
  return () =>
    createSessionMachineResolver(inventory.getState().machines, identity);
}

/**
 * Places each backend row on the machine that runs it, in order. Rows that
 * place their session on this machine or nowhere are left out. The computer
 * list loads only when some row is on another machine.
 */
export async function locateRemoteSessions(
  rows: readonly BackendSessionRow[]
): Promise<SessionPlacement[]> {
  if (rows.length === 0) return [];
  const identity = await getLocalMachineIdentity();
  // Checked before the inventory loads, so rows on this machine list nothing.
  const elsewhere = rows.filter((row) => isRowOnAnotherMachine(row, identity));
  if (elsewhere.length === 0) return [];
  const inventory = getMachineInventory();
  await inventory.ensureLoaded();
  const resolve = createSessionMachineResolver(
    inventory.getState().machines,
    identity
  );
  return elsewhere.map((row): SessionPlacement => {
    const machineId = resolve(row);
    return machineId
      ? { kind: 'remote', row, machineId }
      : { kind: 'unreachable', row };
  });
}
