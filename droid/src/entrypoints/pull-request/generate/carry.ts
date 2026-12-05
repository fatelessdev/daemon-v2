import { isRecord } from '@factory/utils/json';
import { toRanges } from '@factory/utils/pull-requests';

import { CoverageUniverse } from '@/entrypoints/pull-request/generate/claims';
import {
  CATEGORY_RANK,
  CURRENT_PATCH_BUDGET_TOKENS,
  DELTA_MAX_CHARS,
  DELTA_PATCH_BUDGET_TOKENS,
  PACK_MAX_CHARS,
  PATCH_LEGEND,
  WALKTHROUGH_ITEM_KEYS,
} from '@/entrypoints/pull-request/generate/constants';
import {
  buildInventory,
  categoryOf,
  parseDiff,
} from '@/entrypoints/pull-request/generate/diff';
import {
  CoverageSide,
  FileCategory,
  FileStatus,
} from '@/entrypoints/pull-request/generate/enums';
import {
  findEntryPointHints,
  fitFiles,
  inventoryTable,
  patchKey,
  readPatches,
  renderEntryPointHints,
  renderPatch,
  renderPatches,
  trimLine,
} from '@/entrypoints/pull-request/generate/pack';
import { moveRef } from '@/entrypoints/pull-request/generate/refs';
import type {
  CarryStats,
  ChangeBlock,
  ChangeSide,
  DiffFile,
  InventoryFile,
  JsonObject,
  ModelPack,
  PullRequestGit,
  RefMap,
} from '@/entrypoints/pull-request/generate/types';
import {
  asArray,
  asRecords,
  charLength,
  estimateTokens,
  hasValue,
  parseUnitKey,
  rightAlign,
  toText,
  unitKey,
} from '@/entrypoints/pull-request/generate/utils';

type LineMap = (line: number) => number | undefined;

/** Line maps through one file's diff; undefined marks a line it removed. */
interface LineMaps {
  newToOld: LineMap;
  oldToNew: LineMap;
}

interface MappedFile {
  maps: LineMaps;
  /** The path on the diff's old side. */
  oldPath: string;
  /** The path on the diff's new side. */
  path: string;
}

const CHANGED = 'CHANGED IN THIS PUSH';

/** Leaf sections (sublayers, or layers without them) and their segments. */
function leafSegments(manifest: JsonObject): Array<[string, JsonObject[]]> {
  const leaves: Array<[string, JsonObject[]]> = [];
  for (const layer of asRecords(manifest.primaryLayers)) {
    const sublayers = asRecords(layer.sublayers);
    if (hasValue(layer.sublayers)) {
      for (const sublayer of sublayers) {
        leaves.push([toText(sublayer.id), asRecords(sublayer.segments)]);
      }
    } else {
      leaves.push([toText(layer.id), asRecords(layer.segments)]);
    }
  }
  return leaves;
}

/** Which leaf section owns each changed line, first claim winning. */
function ownership(
  manifest: JsonObject,
  universe: CoverageUniverse
): Map<string, string> {
  const owners = new Map<string, string>();
  for (const [leafId, segments] of leafSegments(manifest)) {
    for (const segment of segments) {
      const file = universe.byPath.get(toText(segment.path));
      if (!file) continue;
      const side =
        segment.side === CoverageSide.Old || segment.side === CoverageSide.New
          ? segment.side
          : undefined;
      let units: string[];
      if (typeof segment.startLine !== 'number') {
        units = universe.fileUnits(file);
        if (hasValue(segment.side)) {
          units = units.filter((unit) => parseUnitKey(unit).side === side);
        }
      } else {
        const start = segment.startLine;
        const end =
          typeof segment.endLine === 'number' ? segment.endLine : start;
        const sides: ChangeSide[] = side
          ? [side]
          : [CoverageSide.Old, CoverageSide.New];
        units = sides.flatMap((s) =>
          universe
            .lines(file.id, s)
            .filter((line) => line >= start && line <= end)
            .map((line) => unitKey(file.id, s, line))
        );
      }
      for (const unit of units) {
        if (!owners.has(unit)) owners.set(unit, leafId);
      }
    }
  }
  return owners;
}

function lineMaps(file: DiffFile): LineMaps {
  const newToOld = new Map<number, number | undefined>();
  const oldToNew = new Map<number, number | undefined>();
  const bounds: Array<{ newEnd: number; oldEnd: number }> = [];
  for (const hunk of file.hunks) {
    for (const line of hunk.lines) {
      if (
        line.sign === ' ' &&
        line.oldNo !== undefined &&
        line.newNo !== undefined
      ) {
        newToOld.set(line.newNo, line.oldNo);
        oldToNew.set(line.oldNo, line.newNo);
      } else if (line.sign === '+' && line.newNo !== undefined) {
        newToOld.set(line.newNo, undefined);
      } else if (line.sign === '-' && line.oldNo !== undefined) {
        oldToNew.set(line.oldNo, undefined);
      }
    }
    const newStart = hunk.newStart + (hunk.newCount === 0 ? 1 : 0);
    const oldStart = hunk.oldStart + (hunk.oldCount === 0 ? 1 : 0);
    bounds.push({
      newEnd: newStart + hunk.newCount,
      oldEnd: oldStart + hunk.oldCount,
    });
  }
  return {
    newToOld: (line) => {
      if (newToOld.has(line)) return newToOld.get(line);
      let offset = 0;
      for (const { newEnd, oldEnd } of bounds) {
        if (line >= newEnd) offset = newEnd - oldEnd;
        else break;
      }
      return line - offset;
    },
    oldToNew: (line) => {
      if (oldToNew.has(line)) return oldToNew.get(line);
      let offset = 0;
      for (const { newEnd, oldEnd } of bounds) {
        if (line >= oldEnd) offset = newEnd - oldEnd;
        else break;
      }
      return line + offset;
    },
  };
}

function lineSets(universe: CoverageUniverse) {
  return new Map(
    universe.inventory.map((file) => [
      file.id,
      {
        old: new Set(universe.lines(file.id, CoverageSide.Old)),
        new: new Set(universe.lines(file.id, CoverageSide.New)),
      },
    ])
  );
}

/**
 * The files of a diff limited to `paths`, which reads every file when the
 * paths do not fit one command line.
 */
function withPaths(
  files: readonly DiffFile[],
  paths: ReadonlySet<string>
): DiffFile[] {
  return files.filter(
    (file) =>
      paths.has(file.path) ||
      (file.oldPath !== undefined && paths.has(file.oldPath))
  );
}

/** The first mapped file each path names, as its current or old path. */
function indexByPath(
  maps: ReadonlyMap<string, MappedFile>
): Map<string, MappedFile> {
  const index = new Map<string, MappedFile>();
  for (const [path, mapped] of maps) {
    for (const key of [mapped.oldPath, path]) {
      if (!index.has(key)) index.set(key, mapped);
    }
  }
  return index;
}

function mappedFiles(files: readonly DiffFile[]): Map<string, MappedFile> {
  const mapped = new Map<string, MappedFile>();
  for (const file of files) {
    if (file.status === FileStatus.Deleted) continue;
    mapped.set(file.path, {
      maps: lineMaps(file),
      oldPath: file.oldPath ?? file.path,
      path: file.path,
    });
  }
  return mapped;
}

/**
 * The previous walkthrough's line ownership carried to the current diff:
 * a changed line keeps its section when it is the same line, unchanged
 * since the previous revisions.
 */
export class Carry {
  readonly previousHead: string;

  readonly previousBase: string;

  readonly baseMoved: boolean;

  readonly previous: CoverageUniverse;

  readonly current: CoverageUniverse;

  /** Every path the pull request touches at either revision pair. */
  readonly prPaths: string[];

  readonly carried = new Map<string, string>();

  readonly unassigned: string[];

  readonly stats: CarryStats;

  readonly flaggedIds = {
    sections: new Set<string>(),
    items: new Set<string>(),
  };

  upstreamCommits = 0;

  /** The previous-head..head diff, limited to the pull request's files after a rebase. */
  readonly delta: DiffFile[];

  private readonly previousOwners: Map<string, string>;

  private readonly deltaByOld = new Map<string, DiffFile>();

  private readonly headMaps: Map<string, MappedFile>;

  private readonly baseMaps: Map<string, MappedFile>;

  private readonly refMaps: Record<ChangeSide, Map<string, MappedFile>>;

  private readonly previousHeadToBase = new Map<string, LineMap>();

  private readonly previousSets: ReturnType<typeof lineSets>;

  private readonly currentSets: ReturnType<typeof lineSets>;

  private constructor(
    readonly git: PullRequestGit,
    readonly base: string,
    readonly head: string,
    readonly previousManifest: JsonObject,
    loaded: {
      previousInventory: InventoryFile[];
      currentInventory: InventoryFile[];
      delta: DiffFile[];
      baseDelta: DiffFile[];
      previousDiff: DiffFile[];
      prPaths: string[];
    }
  ) {
    this.previousHead = toText(previousManifest.headSha);
    this.previousBase = toText(previousManifest.baseSha);
    this.baseMoved = this.previousBase !== base;
    this.previous = new CoverageUniverse(loaded.previousInventory);
    this.previousOwners = ownership(previousManifest, this.previous);
    this.current = new CoverageUniverse(loaded.currentInventory);
    this.prPaths = loaded.prPaths;
    this.delta = loaded.delta;
    this.baseMaps = mappedFiles(loaded.baseDelta);
    for (const file of this.delta) {
      if (file.status !== FileStatus.Added)
        this.deltaByOld.set(file.oldPath ?? file.path, file);
    }
    this.headMaps = mappedFiles(this.delta);
    this.refMaps = {
      [CoverageSide.New]: indexByPath(this.headMaps),
      [CoverageSide.Old]: indexByPath(this.baseMaps),
    };
    this.previousSets = lineSets(this.previous);
    this.currentSets = lineSets(this.current);
    for (const file of loaded.previousDiff) {
      if (file.status !== FileStatus.Deleted) {
        this.previousHeadToBase.set(file.path, lineMaps(file).newToOld);
      }
    }
    this.carryOwnership();
    const units = this.current.inventory.flatMap((file) =>
      this.current.fileUnits(file)
    );
    this.unassigned = units.filter((unit) => !this.carried.has(unit));
    const lineCount = (keys: Iterable<string>) =>
      [...keys].filter(
        (unit) => parseUnitKey(unit).side !== CoverageSide.Header
      ).length;
    this.stats = {
      linesTotal: lineCount(units),
      carried: lineCount(this.carried.keys()),
      unassigned: lineCount(this.unassigned),
      flaggedSections: 0,
      flaggedItems: 0,
    };
  }

  static async create({
    git,
    base,
    head,
    previousManifest,
  }: {
    git: PullRequestGit;
    base: string;
    head: string;
    previousManifest: JsonObject;
  }): Promise<Carry> {
    const previousHead = toText(previousManifest.headSha);
    const previousBase = toText(previousManifest.baseSha);
    const baseMoved = previousBase !== base;
    const readFiles = async (from: string, to: string, paths?: string[]) => {
      const files = parseDiff(
        await git.diff(from, to, {
          contextLines: 1,
          ...(paths ? { paths } : {}),
        })
      );
      return paths ? withPaths(files, new Set(paths)) : files;
    };
    const [previousFiles, currentInventory] = await Promise.all([
      readFiles(previousBase, previousHead),
      readFiles(base, head).then((files) => buildInventory(files)),
    ]);
    const previousInventory = buildInventory(previousFiles);
    const all = [...previousInventory, ...currentInventory];
    const prPaths = [
      ...new Set([
        ...all.map((file) => file.path),
        ...all.flatMap((file) => (file.oldPath ? [file.oldPath] : [])),
      ]),
    ].sort();
    const oldPaths = [
      ...new Set(all.map((file) => file.oldPath ?? file.path)),
    ].sort();
    // After a rebase, previous-head..head also holds every upstream change,
    // so the delta reads only the pull request's files.
    const [delta, baseDelta, upstreamCommits] = await Promise.all([
      readFiles(previousHead, head, baseMoved ? prPaths : undefined),
      baseMoved ? readFiles(previousBase, base, oldPaths) : [],
      baseMoved ? git.countCommits(previousBase, base) : 0,
    ]);
    const carry = new Carry(git, base, head, previousManifest, {
      previousInventory,
      currentInventory,
      delta,
      baseDelta,
      // prPaths holds every path of the previous diff.
      previousDiff: baseMoved ? previousFiles : [],
      prPaths,
    });
    carry.upstreamCommits = upstreamCommits;
    return carry;
  }

  private carryOwnership(): void {
    for (const file of this.current.inventory) {
      const mapped = this.headMaps.get(file.path);
      const previousPath = mapped?.oldPath ?? file.path;
      const previousFile =
        this.previous.byPath.get(previousPath) ??
        this.previous.byPath.get(file.path);
      if (!previousFile) continue;
      for (const unit of this.current.fileUnits(file)) {
        const { side, line } = parseUnitKey(unit);
        let key: string;
        if (side === CoverageSide.Header) {
          key = unitKey(previousFile.id, CoverageSide.Header, 0);
        } else if (side === CoverageSide.Old) {
          const baseMap = this.baseMaps.get(file.oldPath ?? file.path);
          const previousLine = baseMap ? baseMap.maps.newToOld(line) : line;
          if (previousLine === undefined) continue;
          key = unitKey(previousFile.id, CoverageSide.Old, previousLine);
        } else {
          const previousLine = mapped ? mapped.maps.newToOld(line) : line;
          if (previousLine === undefined) continue;
          key = unitKey(previousFile.id, CoverageSide.New, previousLine);
        }
        const owner = this.previousOwners.get(key);
        if (owner !== undefined) this.carried.set(unit, owner);
      }
    }
  }

  /**
   * Whether a `+`/`-` line of the previous-head..head delta is the pull
   * request's own edit. False means it came from the base branch, which
   * only happens when the base moved.
   */
  prLine(
    sign: '+' | '-',
    file: DiffFile,
    oldNo: number | undefined,
    newNo: number | undefined
  ): boolean {
    if (!this.baseMoved) return true;
    const current = this.current.byPath.get(file.path);
    if (sign === '+') {
      return (
        current !== undefined &&
        newNo !== undefined &&
        (this.currentSets.get(current.id)?.new.has(newNo) ?? false)
      );
    }
    if (oldNo === undefined) return false;
    const previousPath = file.oldPath ?? file.path;
    const previous = this.previous.byPath.get(previousPath);
    if (previous && this.previousSets.get(previous.id)?.new.has(oldNo)) {
      return true;
    }
    // Base content at the previous head is the pull request's edit only
    // when the current diff deletes that base line.
    const toBase = this.previousHeadToBase.get(previousPath);
    const previousBaseLine = toBase ? toBase(oldNo) : oldNo;
    if (previousBaseLine === undefined) return true;
    const key = current ? (current.oldPath ?? current.path) : previousPath;
    const baseMap = this.baseMaps.get(key);
    const baseLine = baseMap
      ? baseMap.maps.oldToNew(previousBaseLine)
      : previousBaseLine;
    if (baseLine === undefined) return false;
    return (
      current !== undefined &&
      (this.currentSets.get(current.id)?.old.has(baseLine) ?? false)
    );
  }

  private prRemoved(previousPath: string, line: number): boolean {
    const file = this.deltaByOld.get(previousPath);
    if (!file) return false;
    if (
      file.status !== FileStatus.Deleted &&
      this.headMaps.get(file.path)?.maps.oldToNew(line) !== undefined
    ) {
      return false;
    }
    return this.prLine('-', file, line, undefined);
  }

  private prAddedBetween(previousPath: string, a: number, z: number): boolean {
    const file = this.deltaByOld.get(previousPath);
    if (!file || file.status === FileStatus.Deleted) return false;
    const maps = this.headMaps.get(file.path)?.maps;
    const start = maps?.oldToNew(a);
    const end = maps?.oldToNew(z);
    if (start === undefined || end === undefined) return false;
    return file.hunks.some((hunk) =>
      hunk.lines.some(
        (line) =>
          line.sign === '+' &&
          line.newNo !== undefined &&
          line.newNo >= start &&
          line.newNo <= end &&
          this.prLine('+', file, line.oldNo, line.newNo)
      )
    );
  }

  /**
   * Per previous leaf: lines it owned that this push rewrote or removed, and
   * new lines this push added inside blocks it still owns part of.
   */
  pushChanges(): {
    rewritten: Map<string, number>;
    added: Map<string, number>;
  } {
    const rewritten = new Map<string, number>();
    const added = new Map<string, number>();
    for (const [unit, leaf] of this.previousOwners) {
      const { fileId, side, line } = parseUnitKey(unit);
      const path = this.previous.byId.get(fileId)?.path;
      if (
        side === CoverageSide.New &&
        path !== undefined &&
        this.prRemoved(path, line)
      ) {
        rewritten.set(leaf, (rewritten.get(leaf) ?? 0) + 1);
      }
    }
    for (const file of this.current.inventory) {
      for (const block of file.blocks) {
        const units = this.current.blockUnits(file, block);
        const owners = new Set(units.map((unit) => this.carried.get(unit)));
        if (owners.has(undefined) && owners.size > 1) {
          const count = units.filter((unit) => !this.carried.has(unit)).length;
          for (const owner of owners) {
            if (owner !== undefined) {
              added.set(owner, (added.get(owner) ?? 0) + count);
            }
          }
        }
      }
    }
    return { rewritten, added };
  }

  /** Whether this push rewrote, removed, or added code inside an item's refs. */
  itemChanged(item: JsonObject): boolean {
    for (const ref of asRecords(item.refs)) {
      const path = typeof ref.path === 'string' ? ref.path : '';
      if (!path || ref.side === CoverageSide.Old) continue;
      const file = this.deltaByOld.get(path);
      if (!file) continue;
      if (ref.line === undefined || ref.line === null) {
        const touched = file.hunks.some((hunk) =>
          hunk.lines.some(
            (line) =>
              line.sign !== ' ' &&
              this.prLine(line.sign, file, line.oldNo, line.newNo)
          )
        );
        if (touched) return true;
        continue;
      }
      const a = Math.trunc(Number(ref.line));
      const z = Math.max(a, Math.trunc(Number(ref.endLine ?? a) || a));
      for (let line = a; line <= z; line += 1) {
        if (this.prRemoved(path, line)) return true;
      }
      if (this.prAddedBetween(path, a, z)) return true;
    }
    return false;
  }

  /**
   * A previous-revision file and its lines at the current revision, for refs
   * kept from the previous walkthrough: previous head to head on the new
   * side, previous base to base on the old side. Renames move the path.
   */
  readonly refMap: RefMap = (path, side) => {
    const mapped = this.refMaps[side].get(path);
    return mapped
      ? { path: mapped.path, line: mapped.maps.oldToNew }
      : { path, line: (line) => line };
  };

  /** Each leaf's claims that name exactly the current lines it carries. */
  describeClaims(): Map<string, string[]> {
    const claims = new Map<string, string[]>();
    for (const file of this.current.inventory) {
      const units = this.current.fileUnits(file);
      const byLeaf = new Map<string, Set<string>>();
      for (const unit of units) {
        const leaf = this.carried.get(unit);
        if (leaf === undefined) continue;
        const owned = byLeaf.get(leaf) ?? new Set<string>();
        owned.add(unit);
        byLeaf.set(leaf, owned);
      }
      for (const [leaf, owned] of byLeaf) {
        const parts = claims.get(leaf) ?? [];
        claims.set(leaf, parts);
        if (owned.size === units.length) {
          parts.push(file.id);
          continue;
        }
        const wholeBlocks: number[] = [];
        const rest: string[] = [];
        for (const block of file.blocks) {
          const blockUnits = this.current.blockUnits(file, block);
          if (blockUnits.every((unit) => owned.has(unit))) {
            wholeBlocks.push(Number(block.id.split('.')[1]));
            continue;
          }
          for (const unit of blockUnits) {
            if (owned.has(unit)) rest.push(unit);
          }
        }
        for (const [a, z] of toRanges(wholeBlocks)) {
          parts.push(a === z ? `${file.id}.${a}` : `${file.id}.${a}-${z}`);
        }
        for (const side of [CoverageSide.Old, CoverageSide.New] as const) {
          const lines = rest
            .map(parseUnitKey)
            .filter((unit) => unit.side === side)
            .map((unit) => unit.line);
          for (const [a, z] of toRanges(lines)) {
            parts.push(`${file.id}@${side}:${a}-${z}`);
          }
        }
      }
    }
    return claims;
  }

  private blockLabel(file: InventoryFile, block: ChangeBlock): string {
    const blockId = block.id;
    const owners = new Set(
      this.current.blockUnits(file, block).map((unit) => this.carried.get(unit))
    );
    const named = [...owners]
      .filter((owner): owner is string => owner !== undefined && owner !== '')
      .sort();
    if (owners.size === 1 && owners.has(undefined)) {
      return `${blockId} UNASSIGNED`;
    }
    if (owners.has(undefined)) {
      return `${blockId} partly carried -> ${named.join(', ')}; rest UNASSIGNED`;
    }
    return `${blockId} carried -> ${[...owners]
      .filter((owner) => owner !== undefined)
      .sort()
      .join(', ')}`;
  }

  /** A patch with each block label annotated with its carried owners. */
  labelPatch(file: InventoryFile, patch: string): string {
    const labels = new Map(
      file.blocks.map((block) => [block.id, this.blockLabel(file, block)])
    );
    return patch.replace(/\[(F\d+\.\d+)\]/g, (match, id: string) => {
      const label = labels.get(id);
      return label === undefined ? match : `[${label}]`;
    });
  }
}

function jsonLine(value: unknown): string {
  return JSON.stringify(value);
}

/**
 * An item or architecture node with its refs moved to the current revisions,
 * so every ref the model sees or writes uses one numbering.
 */
function withCurrentRefs(carry: Carry, value: unknown): unknown {
  if (!isRecord(value) || !Array.isArray(value.refs)) return value;
  return {
    ...value,
    refs: value.refs.map((ref) =>
      isRecord(ref) && hasValue(ref.path) ? moveRef(ref, carry.refMap) : ref
    ),
  };
}

/** The previous walkthrough with its current ownership and push flags. */
function renderPrevious(carry: Carry): string {
  const previous = carry.previousManifest;
  const { rewritten, added } = carry.pushChanges();
  const claimsByLeaf = carry.describeClaims();
  let flaggedSections = 0;
  let flaggedItems = 0;
  const flag = (ids: readonly string[]): string => {
    const r = ids.reduce((sum, id) => sum + (rewritten.get(id) ?? 0), 0);
    const a = ids.reduce((sum, id) => sum + (added.get(id) ?? 0), 0);
    if (!r && !a) return '';
    const bits = [
      ...(r ? [`${r} of its lines were rewritten or removed`] : []),
      ...(a ? [`${a} new lines were added inside its blocks`] : []),
    ];
    return `${CHANGED}: ${bits.join(' and ')}. Check its summary against the current code.`;
  };
  const lines = [
    '# Previous walkthrough',
    `It described baseSha ${toText(previous.baseSha)}..headSha ${toText(previous.headSha)}.`,
    `Sections and items marked "${CHANGED}" had their own code rewritten, removed, or extended by this push.`,
    '',
    '## overview',
    hasValue(previous.overview) ? toText(previous.overview) : '(none)',
    '',
  ];
  for (const key of WALKTHROUGH_ITEM_KEYS) {
    lines.push(
      `## ${key} (one JSON item per line; refs use baseSha..headSha numbering)`
    );
    const items = previous[key];
    if (items === undefined || items === null) {
      lines.push('(missing: derive this list for the whole pull request)');
    } else if (!hasValue(items)) {
      lines.push('[]');
    }
    for (const item of asArray(items)) {
      const changed = isRecord(item) && carry.itemChanged(item);
      if (changed) {
        flaggedItems += 1;
        carry.flaggedIds.items.add(toText(item.id));
      }
      lines.push(
        `${changed ? `${CHANGED} ` : ''}${jsonLine(withCurrentRefs(carry, item))}`
      );
    }
    lines.push('');
  }
  lines.push('## architecture (JSON; refs use baseSha..headSha numbering)');
  const architecture = previous.architecture;
  lines.push(
    !hasValue(architecture)
      ? '(none)'
      : jsonLine(
          isRecord(architecture) && Array.isArray(architecture.nodes)
            ? {
                ...architecture,
                nodes: architecture.nodes.map((node) =>
                  withCurrentRefs(carry, node)
                ),
              }
            : architecture
        )
  );
  lines.push('');
  lines.push(
    '## layers, with the current-diff lines each section owns after carrying unchanged lines forward'
  );
  for (const layer of asRecords(previous.primaryLayers)) {
    const id = toText(layer.id);
    const summary = toText(layer.summary);
    const sublayers = asRecords(layer.sublayers);
    if (hasValue(layer.sublayers)) {
      const flagText = flag(sublayers.map((sublayer) => toText(sublayer.id)));
      if (flagText) {
        flaggedSections += 1;
        carry.flaggedIds.sections.add(id);
      }
      lines.push(
        `- [${id}] ${toText(layer.name)}: ${summary}${flagText ? `\n    ${flagText}` : ''}`
      );
      for (const sublayer of sublayers) {
        const subId = toText(sublayer.id);
        const claims = claimsByLeaf.get(subId) ?? [];
        lines.push(
          `    - [${subId}] ${toText(sublayer.name)}  owns: ${claims.length > 0 ? claims.join(', ') : '(nothing left)'}${flag([subId]) ? ' (changed in this push)' : ''}`
        );
      }
    } else {
      const claims = claimsByLeaf.get(id) ?? [];
      const flagText = flag([id]);
      if (flagText) {
        flaggedSections += 1;
        carry.flaggedIds.sections.add(id);
      }
      lines.push(
        `- [${id}] ${toText(layer.name)}: ${summary}\n    owns: ${claims.length > 0 ? claims.join(', ') : '(nothing left)'}${flagText ? `\n    ${flagText}` : ''}`
      );
    }
  }
  carry.stats.flaggedSections = flaggedSections;
  carry.stats.flaggedItems = flaggedItems;
  return lines.join('\n');
}

interface PrDeltaFile {
  path: string;
  oldPath?: string;
  adds: number;
  dels: number;
  text: string;
  cat: FileCategory;
}

/**
 * After a rebase: the previous-head..head delta without base-branch edits.
 * Base additions show as context and base deletions are hidden.
 */
async function renderPrOnlyDelta(
  carry: Carry,
  budget: number
): Promise<string> {
  const patches = await readPatches(
    carry.git,
    carry.previousHead,
    carry.head,
    carry.prPaths
  );
  const files: PrDeltaFile[] = [];
  const upstreamOnly: string[] = [];
  let hidden = 0;
  for (const file of withPaths([...patches.values()], new Set(carry.prPaths))) {
    const out: string[] = [];
    let adds = 0;
    let dels = 0;
    for (const hunk of file.hunks) {
      const hunkLines: string[] = [];
      let prLines = 0;
      for (const line of hunk.lines) {
        if (line.sign === '+') {
          if (carry.prLine('+', file, line.oldNo, line.newNo)) {
            hunkLines.push(
              `+${rightAlign(line.newNo ?? '', 5)}| ${trimLine(line.text)}`
            );
            prLines += 1;
            adds += 1;
          } else {
            hunkLines.push(
              ` ${rightAlign(line.newNo ?? '', 5)}| ${trimLine(line.text)}`
            );
            hidden += 1;
          }
        } else if (line.sign === '-') {
          if (carry.prLine('-', file, line.oldNo, line.newNo)) {
            hunkLines.push(
              `-${rightAlign(line.oldNo ?? '', 5)}| ${trimLine(line.text)}`
            );
            prLines += 1;
            dels += 1;
          } else {
            hidden += 1;
          }
        } else {
          hunkLines.push(
            ` ${rightAlign(line.newNo ?? '', 5)}| ${trimLine(line.text)}`
          );
        }
      }
      if (prLines > 0) {
        out.push(
          `@@ previous ${hunk.oldStart} / current ${hunk.newStart} @@ ${hunk.context}`.trimEnd()
        );
        // One by one: a hunk can hold more lines than a call takes arguments.
        for (const hunkLine of hunkLines) out.push(hunkLine);
      }
    }
    if (out.length > 0) {
      files.push({
        path: file.path,
        ...(file.oldPath !== undefined ? { oldPath: file.oldPath } : {}),
        adds,
        dels,
        text: out.join('\n'),
        cat: categoryOf(file.path),
      });
    } else if (file.hunks.length > 0) {
      upstreamOnly.push(file.path);
    }
  }
  const full = new Set<number>();
  let spent = 0;
  const order = files
    .map((file, index) => ({ file, index, cost: estimateTokens(file.text) }))
    .sort(
      (a, b) =>
        CATEGORY_RANK[a.file.cat] - CATEGORY_RANK[b.file.cat] || a.cost - b.cost
    );
  for (const { file, index, cost } of order) {
    if (file.cat !== FileCategory.Generated && spent + cost <= budget) {
      full.add(index);
      spent += cost;
    }
  }
  const parts: string[] = [];
  files.forEach((file, index) => {
    const name =
      file.oldPath && file.oldPath !== file.path
        ? `${file.oldPath} -> ${file.path}`
        : file.path;
    parts.push(
      `## D${index + 1} ${name} (+${file.adds} -${file.dels} pull request lines, ${file.cat})`
    );
    parts.push(full.has(index) ? file.text : '(patch omitted for size)');
    parts.push('');
  });
  carry.stats.deltaHiddenUpstreamLines = hidden;
  carry.stats.deltaPrLines = files.reduce(
    (sum, file) => sum + file.adds + file.dels,
    0
  );
  carry.stats.deltaUpstreamOnlyFiles = upstreamOnly.length;
  const head = [
    '# Changes since the previous walkthrough (pull request edits only)',
    `The base moved from ${carry.previousBase} to ${carry.base} (${carry.upstreamCommits} upstream commits). This is git diff ${carry.previousHead}..${carry.head} limited to the pull request's files, with the ${hidden} changed lines that came from the base branch removed: base-branch additions appear as unmarked context and base-branch deletions are hidden. Every \`+\`/\`-\` line left is the pull request's own edit since the previous walkthrough. \`-\` lines carry previous-head numbers and \`+\`/context lines current-head numbers. D-labels are for orientation only; never claim them.`,
  ];
  if (upstreamOnly.length > 0) {
    head.push(
      `These pull request files changed only through the base branch since the previous walkthrough: ${upstreamOnly.slice(0, 30).join(', ')}.`
    );
  }
  return `${head.join('\n')}\n\n${parts.join('\n')}`;
}

async function renderDelta(carry: Carry, budget: number): Promise<string> {
  if (carry.baseMoved) return await renderPrOnlyDelta(carry, budget);
  const inventory = buildInventory(carry.delta, 'D');
  const fit = await renderPatches({
    git: carry.git,
    from: carry.previousHead,
    to: carry.head,
    inventory,
    budgetTokens: budget,
    maxChars: DELTA_MAX_CHARS,
  });
  const head = [
    '# Changes since the previous walkthrough',
    `git diff ${carry.previousHead}..${carry.head}. In this section \`-\` lines carry previous-head numbers and \`+\`/context lines current-head numbers. D-labels are for orientation only; never claim them.`,
    '',
  ];
  return `${head.join('\n')}\n${fit.text}`;
}

/** The pack for an incremental update of a previous walkthrough. */
export async function buildUpdatePack({
  carry,
  prUrl,
}: {
  carry: Carry;
  prUrl: string;
}): Promise<ModelPack> {
  const inventory = carry.current.inventory;
  const unassignedFiles = [
    ...new Set(carry.unassigned.map((unit) => parseUnitKey(unit).fileId)),
  ].sort();
  const unassignedSet = new Set(unassignedFiles);
  const [patches, delta] = await Promise.all([
    readPatches(carry.git, carry.base, carry.head),
    renderDelta(carry, DELTA_PATCH_BUDGET_TOKENS),
  ]);
  const order = inventory
    .filter((file) => unassignedSet.has(file.id))
    .sort(
      (a, b) =>
        CATEGORY_RANK[a.cat] - CATEGORY_RANK[b.cat] ||
        a.adds + a.dels - (b.adds + b.dels)
    );
  const full = new Set<string>();
  const budgeted: string[] = [];
  const rendered = new Map<string, string>();
  let spent = 0;
  for (const file of order) {
    const patch = patches.get(patchKey(file));
    // Generated files never get a full patch.
    const text =
      patch && file.blocks.length > 0 && file.cat !== FileCategory.Generated
        ? carry.labelPatch(file, renderPatch(patch, file))
        : '';
    rendered.set(file.id, text);
    const cost = estimateTokens(text);
    if (
      spent + cost <= CURRENT_PATCH_BUDGET_TOKENS &&
      file.cat !== FileCategory.Generated
    ) {
      full.add(file.id);
      spent += cost;
      budgeted.push(file.id);
    }
  }
  const unassignedUnits = new Set(carry.unassigned);
  const unassignedCounts = new Map<string, number>();
  for (const unit of carry.unassigned) {
    const { fileId } = parseUnitKey(unit);
    unassignedCounts.set(fileId, (unassignedCounts.get(fileId) ?? 0) + 1);
  }
  const unassignedList = unassignedFiles.map((fileId) => {
    const file = carry.current.byId.get(fileId);
    if (!file) return fileId;
    if (
      file.headerOnly ||
      unassignedCounts.get(fileId) === carry.current.fileUnits(file).length
    ) {
      return `${fileId} (whole file, ${file.path})`;
    }
    const parts: string[] = [];
    for (const block of file.blocks) {
      const blockUnits = carry.current.blockUnits(file, block);
      if (blockUnits.every((unit) => unassignedUnits.has(unit))) {
        parts.push(block.id);
        continue;
      }
      for (const side of [CoverageSide.Old, CoverageSide.New] as const) {
        const lines = blockUnits
          .filter((unit) => unassignedUnits.has(unit))
          .map(parseUnitKey)
          .filter((unit) => unit.side === side)
          .map((unit) => unit.line);
        for (const [a, z] of toRanges(lines)) {
          parts.push(`${fileId}@${side}:${a}-${z}`);
        }
      }
    }
    return `${fileId} (${file.path}): ${parts.join(', ')}`;
  });
  const carriedIds = new Set<string>();
  for (const unit of carry.carried.keys()) {
    const { fileId, side } = parseUnitKey(unit);
    if (side === CoverageSide.Header) carriedIds.add(fileId);
  }
  for (const file of inventory) {
    for (const block of file.blocks) {
      if (
        carry.current
          .blockUnits(file, block)
          .every((unit) => carry.carried.has(unit))
      ) {
        carriedIds.add(block.id);
      }
    }
  }
  const { stats } = carry;
  const hints = findEntryPointHints(inventory);
  const pre = [
    '# Pull request (incremental update)',
    `prUrl: ${prUrl}`,
    carry.baseMoved
      ? `baseSha: ${carry.base} (moved from ${carry.previousBase}; old-side line numbers below use the new base)`
      : `baseSha: ${carry.base} (unchanged)`,
    `headSha: ${carry.head}`,
    `previous headSha: ${carry.previousHead}`,
    `Current diff: ${inventory.length} files, ${stats.linesTotal} changed lines. ${stats.carried} lines are carried forward to their previous sections; ${stats.unassigned} lines are unassigned.`,
    '',
    renderPrevious(carry),
    '',
    delta,
    '',
    renderEntryPointHints(hints),
    '# Current pull request files',
    inventoryTable(inventory, carriedIds),
    '',
    '# Unassigned changes you must place',
    ...(unassignedList.length > 0 ? unassignedList : ['(none)']),
    '',
    '# Current patches of files with unassigned lines (baseSha..headSha numbering)',
    PATCH_LEGEND,
    '',
  ].join('\n');
  const fit = fitFiles({
    files: inventory.filter((file) => unassignedSet.has(file.id)),
    full,
    renderFull: (file) => rendered.get(file.id) ?? '',
    headerOnlyNote: '(no line changes; claim it as a whole file)',
    maxChars: PACK_MAX_CHARS - charLength(pre) - 1,
    dropOrder: budgeted,
  });
  return { text: `${pre}\n${fit.text}`, inventory, fit, hints };
}
