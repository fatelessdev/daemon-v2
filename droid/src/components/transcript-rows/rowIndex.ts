import { LeadChatRowKind } from '@/components/transcript-rows/enums';
import type {
  LeadChatRow,
  LeadChatRowIndex,
  LeadChatUnit,
} from '@/components/transcript-rows/types';

/** The rows `unit` takes, the blank row before it included. */
export function getLeadChatUnitRowCount(
  unit: LeadChatUnit,
  rowsOf: (measured: LeadChatUnit) => number
): number {
  return (unit.gapBefore ? 1 : 0) + Math.max(1, rowsOf(unit));
}

/** Row `offset` of the rows `unit` takes, the blank row before it first. */
export function getLeadChatUnitRow(
  unit: LeadChatUnit,
  offset: number
): LeadChatRow {
  if (unit.gapBefore && offset === 0) {
    return { key: `${unit.key}:gap`, kind: LeadChatRowKind.Gap, unit, row: 0 };
  }
  const row = unit.gapBefore ? offset - 1 : offset;
  return { key: `${unit.key}:${row}`, kind: LeadChatRowKind.Unit, unit, row };
}

/** Row key `key`'s unit key and row: a number, or the blank row before the unit. */
export function parseLeadChatRowKey(
  key: string
): { unitKey: string; row: number | 'gap' } | undefined {
  const split = key.lastIndexOf(':');
  if (split < 0) return undefined;
  const row = key.slice(split + 1);
  if (row !== 'gap' && !/^\d+$/.test(row)) return undefined;
  return {
    unitKey: key.slice(0, split),
    row: row === 'gap' ? row : Number(row),
  };
}

/** The rows of a chat's units, as `buildLeadChatRows` builds them, indexed. */
export function indexLeadChatRows({
  units,
  rowsOf,
}: {
  units: readonly LeadChatUnit[];
  rowsOf: (unit: LeadChatUnit) => number;
}): LeadChatRowIndex {
  // The index of each unit's first row, then the count of every row.
  const starts = [0];
  units.forEach((unit, index) => {
    starts.push(starts[index]! + getLeadChatUnitRowCount(unit, rowsOf));
  });
  const unitIndexes = new Map(units.map((unit, index) => [unit.key, index]));
  const length = starts[units.length]!;
  const unitAt = (index: number) => {
    let low = 0;
    let high = units.length - 1;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (starts[middle]! <= index) low = middle;
      else high = middle - 1;
    }
    return low;
  };
  const rowAt = (index: number) => {
    const unit = unitAt(index);
    return getLeadChatUnitRow(units[unit]!, index - starts[unit]!);
  };
  const slice = (start: number, end: number) => {
    const sliced: LeadChatRow[] = [];
    const from = Math.max(0, start);
    let unit = from < length ? unitAt(from) : 0;
    for (let index = from; index < Math.min(end, length); index++) {
      // Every unit takes a row at least, so the next row is in this unit or the next.
      if (index >= starts[unit + 1]!) unit++;
      sliced.push(getLeadChatUnitRow(units[unit]!, index - starts[unit]!));
    }
    return sliced;
  };
  let rows: LeadChatRow[] | undefined;
  let keys: string[] | undefined;
  const builtUnitRows = new Map<string, LeadChatRow[]>();
  const getRows = () => {
    rows ??= slice(0, length);
    return rows;
  };
  return {
    length,
    at: (index) =>
      index >= 0 && index < length ? rowAt(index).key : undefined,
    findRow: (key) => {
      const parsed = parseLeadChatRowKey(key);
      const unit = parsed ? unitIndexes.get(parsed.unitKey) : undefined;
      if (parsed === undefined || unit === undefined) return -1;
      const start = starts[unit]!;
      const gap = units[unit]!.gapBefore ? 1 : 0;
      // A unit that lost its blank row, as a call that came to keep its
      // full row does, holds the place at its first row.
      if (parsed.row === 'gap') return start;
      // A unit that draws shorter than its estimate loses its last rows.
      return Math.min(start + gap + parsed.row, starts[unit + 1]! - 1);
    },
    slice,
    unitRows: (key) => {
      const unitKey = parseLeadChatRowKey(key)?.unitKey;
      const unit = unitKey === undefined ? undefined : unitIndexes.get(unitKey);
      if (unitKey === undefined || unit === undefined) return [];
      let built = builtUnitRows.get(unitKey);
      if (!built) {
        built = slice(starts[unit]!, starts[unit + 1]!);
        builtUnitRows.set(unitKey, built);
      }
      return built;
    },
    rows: getRows,
    keys: () => {
      keys ??= getRows().map((row) => row.key);
      return keys;
    },
  };
}
