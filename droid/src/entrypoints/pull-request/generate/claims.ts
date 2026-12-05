import { isRecord } from '@factory/utils/json';

import { CoverageSide } from '@/entrypoints/pull-request/generate/enums';
import type {
  ChangeBlock,
  ChangeSide,
  InventoryFile,
} from '@/entrypoints/pull-request/generate/types';
import {
  asArray,
  toText,
  unitKey,
} from '@/entrypoints/pull-request/generate/utils';

/**
 * Every changed line of a diff as coverage units (`F<n>|<side>|<line>`), with
 * a single `hdr` unit standing for a file that has no changed lines.
 */
export class CoverageUniverse {
  readonly byId = new Map<string, InventoryFile>();

  readonly byPath = new Map<string, InventoryFile>();

  private readonly changed = new Map<string, Record<ChangeSide, number[]>>();

  constructor(readonly inventory: readonly InventoryFile[]) {
    for (const file of inventory) {
      this.byId.set(file.id, file);
      this.byPath.set(file.path, file);
      const sides: Record<ChangeSide, Set<number>> = {
        old: new Set(),
        new: new Set(),
      };
      for (const block of file.blocks) {
        if (block.oldRange) {
          for (let l = block.oldRange[0]; l <= block.oldRange[1]; l += 1) {
            sides.old.add(l);
          }
        }
        if (block.newRange) {
          for (let l = block.newRange[0]; l <= block.newRange[1]; l += 1) {
            sides.new.add(l);
          }
        }
      }
      this.changed.set(file.id, {
        old: [...sides.old].sort((a, b) => a - b),
        new: [...sides.new].sort((a, b) => a - b),
      });
    }
  }

  /** A file's changed line numbers on one side, ascending. */
  lines(fileId: string, side: ChangeSide): readonly number[] {
    return this.changed.get(fileId)?.[side] ?? [];
  }

  blockUnits(file: InventoryFile, block: ChangeBlock): string[] {
    const units: string[] = [];
    if (block.oldRange) {
      for (let l = block.oldRange[0]; l <= block.oldRange[1]; l += 1) {
        units.push(unitKey(file.id, CoverageSide.Old, l));
      }
    }
    if (block.newRange) {
      for (let l = block.newRange[0]; l <= block.newRange[1]; l += 1) {
        units.push(unitKey(file.id, CoverageSide.New, l));
      }
    }
    return units;
  }

  fileUnits(file: InventoryFile): string[] {
    if (file.headerOnly) return [unitKey(file.id, CoverageSide.Header, 0)];
    return ([CoverageSide.Old, CoverageSide.New] as const).flatMap((side) =>
      this.lines(file.id, side).map((line) => unitKey(file.id, side, line))
    );
  }
}

const FILE_CLAIM = /^F(\d+)$/;
const BLOCK_CLAIM = /^F(\d+)\.(\d+)$/;
const BLOCK_RANGE_CLAIM = /^F(\d+)\.(\d+)\s*(?:-|\.\.|–)\s*(?:F(\d+)\.)?(\d+)$/;
const LINE_RANGE_CLAIM =
  /^F(\d+)\s*[@:]\s*(old|new)\s*[:@ ]\s*(\d+)\s*(?:-|\.\.|–)\s*(\d+)$/;

/**
 * The units a claim names: `F3` (a whole file), `F3.2` or `F3.2-5` (blocks),
 * or `F3@new:120-260` (changed lines on one side). A claim that names
 * nothing is reported in `errors`.
 */
export function expandClaim(
  universe: CoverageUniverse,
  rawClaim: string,
  errors: string[]
): string[] {
  const claim = rawClaim.trim().replace(/^`+|`+$/g, '');
  const fileOf = (match: RegExpExecArray) => universe.byId.get(`F${match[1]}`);

  const fileMatch = FILE_CLAIM.exec(claim);
  const wholeFile = fileMatch ? fileOf(fileMatch) : undefined;
  if (wholeFile) return universe.fileUnits(wholeFile);

  const blockMatch = BLOCK_CLAIM.exec(claim);
  const blockFile = blockMatch ? fileOf(blockMatch) : undefined;
  if (blockMatch && blockFile) {
    const index = Number(blockMatch[2]);
    const block = blockFile.blocks[index - 1];
    if (index >= 1 && block) return universe.blockUnits(blockFile, block);
    if (blockFile.headerOnly) return universe.fileUnits(blockFile);
  }

  const rangeMatch = BLOCK_RANGE_CLAIM.exec(claim);
  const rangeFile = rangeMatch ? fileOf(rangeMatch) : undefined;
  if (rangeMatch?.[3] !== undefined && rangeMatch[3] !== rangeMatch[1]) {
    errors.push(`block range spans files: ${claim.slice(0, 80)}`);
    return [];
  }
  if (rangeMatch && rangeFile) {
    const a = Number(rangeMatch[2]);
    const b = Number(rangeMatch[4]);
    const units: string[] = [];
    // Endpoints come from the model, so only the file's blocks are visited.
    const last = Math.min(rangeFile.blocks.length, Math.max(a, b));
    for (let index = Math.max(1, Math.min(a, b)); index <= last; index += 1) {
      const block = rangeFile.blocks[index - 1];
      if (!block) continue;
      // Pushed one by one: a block can hold more lines than a call takes
      // arguments.
      for (const unit of universe.blockUnits(rangeFile, block)) {
        units.push(unit);
      }
    }
    if (units.length > 0) return units;
  }

  const linesMatch = LINE_RANGE_CLAIM.exec(claim);
  const linesFile = linesMatch ? fileOf(linesMatch) : undefined;
  if (linesMatch && linesFile) {
    const side: ChangeSide =
      linesMatch[2] === CoverageSide.Old ? CoverageSide.Old : CoverageSide.New;
    const a = Number(linesMatch[3]);
    const b = Number(linesMatch[4]);
    const low = Math.min(a, b);
    const high = Math.max(a, b);
    const units = universe
      .lines(linesFile.id, side)
      .filter((line) => line >= low && line <= high)
      .map((line) => unitKey(linesFile.id, side, line));
    if (units.length > 0) return units;
  }

  const byPath = universe.byPath.get(claim);
  if (byPath) return universe.fileUnits(byPath);
  errors.push(`unparseable or empty claim: ${claim.slice(0, 80)}`);
  return [];
}

/**
 * A section's claims as strings. Models also send one comma-separated
 * string, or `{file, side, start, end}` and `{id}` objects.
 */
export function normalizeClaims(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (typeof value === 'string') {
    return value.split(/[,\s]+(?=F\d)/).filter((part) => part.trim());
  }
  const items = isRecord(value) ? Object.keys(value) : asArray(value);
  const claims: string[] = [];
  for (const item of items) {
    if (typeof item === 'string') {
      claims.push(item);
    } else if (isRecord(item)) {
      if ('file' in item && ('side' in item || 'start' in item)) {
        claims.push(
          `${toText(item.file)}@${'side' in item ? toText(item.side) : CoverageSide.New}:${toText(item.start)}-${toText(item.end)}`
        );
      } else if ('id' in item) {
        claims.push(toText(item.id));
      }
    }
  }
  return claims;
}
