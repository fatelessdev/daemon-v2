import type { BackendSessionRow } from '@/api/types';
import { getMachineInventory } from '@/services/machines/MachineInventory';
import type { SessionPlacement } from '@/services/machines/types';
import {
  createSessionMachineResolver,
  getLocalMachineIdentity,
  isRowOnAnotherMachine,
} from '@/services/machines/utils';

/**
 * Places each backend row on the machine that runs it, in order, by the
 * computer list as it stands. Rows that place their session on this machine
 * or nowhere are left out. The computer list loads only when some row is on
 * another machine. `placed` leaves out a row the list lacks a computer for,
 * as its host may run as another computer than the row records. `lookedUp`,
 * set when the list lacks one, places every row once those computers are
 * looked up: a row whose lookup found none is then placed on the computer
 * it records, and one known only by its host is unreachable.
 */
export async function placeRemoteSessions(
  rows: readonly BackendSessionRow[]
): Promise<{
  placed: SessionPlacement[];
  lookedUp?: Promise<SessionPlacement[]>;
}> {
  if (rows.length === 0) return { placed: [] };
  const identity = await getLocalMachineIdentity();
  // Checked before the inventory loads, so rows on this machine list nothing.
  const elsewhere = rows.filter((row) => isRowOnAnotherMachine(row, identity));
  if (elsewhere.length === 0) return { placed: [] };
  const inventory = getMachineInventory();
  await inventory.ensureLoaded();
  const place = () => {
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
  };
  return {
    placed: place().filter(({ row }) => !inventory.lacksComputers([row])),
    ...(inventory.lacksComputers(elsewhere)
      ? { lookedUp: inventory.lookUpComputers(elsewhere).then(place) }
      : {}),
  };
}

/**
 * Places rows to act on them, as {@link placeRemoteSessions} does once the
 * computers the list lacks for them are looked up.
 */
export async function locateRemoteSessions(
  rows: readonly BackendSessionRow[]
): Promise<SessionPlacement[]> {
  const { placed, lookedUp } = await placeRemoteSessions(rows);
  return (await lookedUp) ?? placed;
}

/**
 * A listed session on the machine the reads of `row`, its backend row,
 * place it on, to act on it. `/missions` lists a session before the lookup
 * of its computer answers, so an action waits for that lookup, joining one
 * already out, as `--resume <id>` does: the row's host may run as another
 * computer than the listing shows, or as one it does not show yet. A
 * session the backend does not list, and one those reads place on no other
 * machine, stay as listed.
 */
export async function locateListedSession<
  Listed extends { row?: BackendSessionRow; machineId?: string },
>(listed: Listed): Promise<Listed> {
  const [placed] = listed.row ? await locateRemoteSessions([listed.row]) : [];
  return placed?.kind === 'remote'
    ? { ...listed, machineId: placed.machineId }
    : listed;
}
