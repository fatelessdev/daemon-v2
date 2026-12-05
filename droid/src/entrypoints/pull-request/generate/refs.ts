import { PULL_REQUEST_WALKTHROUGH_LIMITS } from '@factory/common/api/pull-requests';
import { isRecord } from '@factory/utils/json';

import { MAX_REFS_READ } from '@/entrypoints/pull-request/generate/constants';
import {
  CoverageSide,
  FileStatus,
} from '@/entrypoints/pull-request/generate/enums';
import type { RevisionFiles } from '@/entrypoints/pull-request/generate/files';
import type {
  ChangeSide,
  InventoryFile,
  JsonObject,
  RefMap,
  RefStats,
} from '@/entrypoints/pull-request/generate/types';
import {
  asArray,
  baseName,
  commonPrefixLength,
  hasValue,
  toText,
} from '@/entrypoints/pull-request/generate/utils';
import { symbolMatcher } from '@/entrypoints/pull-request/grounding';

const DEFINITION_LINE =
  /\b(function|class|interface|type|enum|const|let|var|def|func|struct|export|module|resource)\b/;

/** Strips the `./` and `/` prefixes models add to repository paths. */
export function normalizeRefPath(path: string): string {
  return path.trim().replace(/^(?:\.\/|\/)+/, '');
}

function positiveInteger(value: unknown): number | undefined {
  let number: number | undefined;
  if (typeof value === 'number') number = Math.trunc(value);
  else if (typeof value === 'string' && /^\s*[+-]?\d+\s*$/.test(value)) {
    number = Number(value);
  }
  return number !== undefined && Number.isFinite(number) && number >= 1
    ? number
    : undefined;
}

/**
 * A ref written at the previous walkthrough's revisions, moved to the
 * current ones: its file's current path, and the first and last lines of its
 * range that remain. A ref whose lines were all removed keeps only its file
 * and symbol.
 */
export function moveRef(ref: JsonObject, refMap: RefMap): JsonObject {
  const side =
    ref.side === CoverageSide.Old ? CoverageSide.Old : CoverageSide.New;
  const moved = refMap(normalizeRefPath(toText(ref.path)), side);
  const line = positiveInteger(ref.line);
  if (line === undefined) return { ...ref, path: moved.path };
  const end = positiveInteger(ref.endLine);
  const last = Math.max(line, end ?? line);
  const survivor = (from: number, step: 1 | -1): number | undefined => {
    for (let at = from; at >= line && at <= last; at += step) {
      const mapped = moved.line(at);
      if (mapped !== undefined) return mapped;
    }
    return undefined;
  };
  const start = survivor(line, 1);
  if (start === undefined) {
    const { line: _line, endLine: _endLine, ...rest } = ref;
    return { ...rest, path: moved.path };
  }
  const stop = end === undefined ? undefined : survivor(last, -1);
  // Assigning in place keeps the ref's key order, as the model wrote it.
  const placed = { ...ref, path: moved.path, line: start, endLine: stop };
  if (stop !== undefined) return placed;
  const { endLine: _endLine, ...withoutEnd } = placed;
  return withoutEnd;
}

/** Changed paths with the same file name as `path`, or else the same stem. */
function closestCandidates(path: string, pool: readonly string[]): string[] {
  const name = baseName(path);
  const sameName = pool.filter((candidate) => baseName(candidate) === name);
  if (sameName.length > 0) return sameName;
  const stem = (value: string) =>
    value.includes('.') ? value.slice(0, value.lastIndexOf('.')) : value;
  return pool.filter((candidate) => stem(baseName(candidate)) === stem(name));
}

/**
 * Repairs model-written code refs against the files: a missing path moves
 * to its other side or the closest changed path with its name, a symbol
 * moves the line to its nearest definition, and lines past the end drop.
 * A file too large to read is cited whole, as the validator asks.
 */
export class RefFixer {
  readonly stats: RefStats = { refsIn: 0, refsFixed: 0, refsDropped: 0 };

  private readonly paths: Record<ChangeSide, string[]>;

  private readonly pathSets: Record<ChangeSide, Set<string>>;

  private readonly files: RevisionFiles;

  constructor(files: RevisionFiles, inventory: readonly InventoryFile[]) {
    this.files = files;
    this.paths = {
      [CoverageSide.New]: inventory
        .filter((file) => file.status !== FileStatus.Deleted)
        .map((file) => file.path),
      [CoverageSide.Old]: inventory
        .filter((file) => file.status !== FileStatus.Added)
        .map((file) => file.oldPath ?? file.path),
    };
    this.pathSets = {
      [CoverageSide.New]: new Set(this.paths[CoverageSide.New]),
      [CoverageSide.Old]: new Set(this.paths[CoverageSide.Old]),
    };
  }

  /** The changed paths `fix` may move a ref to when no revision has its path. */
  candidatePaths(path: string): string[] {
    return Object.values(this.paths).flatMap((pool) =>
      closestCandidates(path, pool)
    );
  }

  inDiff(ref: JsonObject): boolean {
    const side =
      ref.side === CoverageSide.Old ? CoverageSide.Old : CoverageSide.New;
    return this.pathSets[side].has(toText(ref.path));
  }

  private closestPath(path: string, side: ChangeSide): string | undefined {
    const candidates = closestCandidates(path, this.paths[side]);
    let best: string | undefined;
    let bestLength = -1;
    for (const candidate of candidates) {
      const length = commonPrefixLength(candidate, path);
      if (length > bestLength) {
        best = candidate;
        bestLength = length;
      }
    }
    return best;
  }

  /** `refMap` moves a ref written at the previous walkthrough's revisions. */
  fix(written: unknown, refMap?: RefMap): JsonObject | undefined {
    this.stats.refsIn += 1;
    if (!isRecord(written) || !hasValue(written.path)) {
      this.stats.refsDropped += 1;
      return undefined;
    }
    const ref = refMap ? moveRef(written, refMap) : written;
    let path = normalizeRefPath(toText(ref.path));
    let side: ChangeSide =
      ref.side === CoverageSide.Old ? CoverageSide.Old : CoverageSide.New;
    let line = positiveInteger(ref.line);
    let end = positiveInteger(ref.endLine);
    let changed =
      path !== normalizeRefPath(toText(written.path)) ||
      line !== positiveInteger(written.line) ||
      end !== positiveInteger(written.endLine);
    if (!this.files.has(side, path)) {
      const other: ChangeSide =
        side === CoverageSide.New ? CoverageSide.Old : CoverageSide.New;
      const closest = this.closestPath(path, side);
      if (this.files.has(other, path)) {
        side = other;
      } else if (closest !== undefined && this.files.has(side, closest)) {
        path = closest;
      } else {
        this.stats.refsDropped += 1;
        return undefined;
      }
      changed = true;
    }
    const symbolText = toText(ref.symbol).trim();
    let symbol = symbolText === '' ? undefined : symbolText;
    const lines = this.files.lines(side, path);
    if (!lines) {
      if (line !== undefined || end !== undefined || symbol !== undefined) {
        changed = true;
      }
      if (changed) this.stats.refsFixed += 1;
      return {
        path,
        ...(side === CoverageSide.Old ? { side: CoverageSide.Old } : {}),
      };
    }
    if (symbol !== undefined) {
      const matches = symbolMatcher(symbol);
      const hits: number[] = [];
      for (const [index, text] of lines.entries()) {
        if (matches(text)) hits.push(index + 1);
      }
      if (hits.length === 0) {
        symbol = undefined;
        changed = true;
      } else if (line === undefined || !hits.includes(line)) {
        const definitions = hits.filter((hit) =>
          DEFINITION_LINE.test(lines[hit - 1] ?? '')
        );
        const pool = definitions.length > 0 ? definitions : hits;
        const target = line ?? pool[0] ?? 1;
        let nearest = pool[0] ?? 1;
        for (const hit of pool) {
          if (Math.abs(hit - target) < Math.abs(nearest - target)) {
            nearest = hit;
          }
        }
        if (end && line) end += nearest - line;
        line = nearest;
        changed = true;
      }
    }
    if (
      symbol !== undefined &&
      symbol.length > PULL_REQUEST_WALKTHROUGH_LIMITS.refSymbol
    ) {
      symbol = undefined;
      changed = true;
    }
    if (line && line > lines.length) {
      line = undefined;
      end = undefined;
      symbol = undefined;
      changed = true;
    }
    if (end !== undefined) {
      if (line === undefined || end <= line) {
        end = undefined;
        changed = true;
      } else if (end > lines.length) {
        end = lines.length > line ? lines.length : undefined;
        changed = true;
      }
    }
    if (changed) this.stats.refsFixed += 1;
    return {
      path,
      ...(side === CoverageSide.Old ? { side: CoverageSide.Old } : {}),
      ...(line ? { line } : {}),
      ...(end ? { endLine: end } : {}),
      ...(symbol && line ? { symbol } : {}),
    };
  }
}

/**
 * Fixed, deduplicated refs. `refMap` moves refs inherited from the previous
 * walkthrough, which use its numbering.
 */
export function fixRefs(
  fixer: RefFixer,
  refs: unknown,
  refMap?: RefMap
): JsonObject[] {
  const fixed: JsonObject[] = [];
  const seen = new Set<string>();
  for (const ref of asArray(refs).slice(0, MAX_REFS_READ)) {
    const result = fixer.fix(ref, refMap);
    if (!result) continue;
    const identity = JSON.stringify(result);
    if (seen.has(identity)) continue;
    seen.add(identity);
    fixed.push(result);
  }
  return fixed.slice(0, PULL_REQUEST_WALKTHROUGH_LIMITS.refsPerItem);
}
