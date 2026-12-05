import { MachineType } from './enums';

const MACHINE_TYPES = new Set<string>(Object.values(MachineType));

/** The machine type `value` names, or undefined when it names none. */
export function parseMachineType(
  value: string | undefined
): MachineType | undefined {
  return value !== undefined && MACHINE_TYPES.has(value)
    ? (value as MachineType)
    : undefined;
}

/**
 * The machine type a process runs as, from its `FACTORY_MACHINE_TYPE` and
 * `REMOTE_MACHINE_ID`: the declared type, else a workspace sandbox when the
 * machine has a remote id, else a local machine.
 */
export function resolveMachineType({
  machineType,
  remoteMachineId,
}: {
  machineType: string | undefined;
  remoteMachineId: string | undefined;
}): MachineType {
  return (
    parseMachineType(machineType) ??
    (remoteMachineId ? MachineType.Ephemeral : MachineType.Local)
  );
}
