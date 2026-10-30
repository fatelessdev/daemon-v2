import {
  PullRequestArchitectureNodeChange,
  PullRequestArchitectureNodeKind,
  PullRequestDiffSide,
} from '@factory/common/api/pull-requests';
import {
  getPullRequestCodeRefSide,
  validatePullRequestLayerManifest,
} from '@factory/utils/pull-requests';

import { escapeRegex } from '@/commands/contextUtils';

import type {
  PullRequestCodeRef,
  PullRequestDiffCoverage,
  PullRequestDiffCoverageFile,
  PullRequestDiffSegment,
  PullRequestLayerManifest,
  PullRequestLayerValidation,
  PullRequestWalkthroughInsights,
} from '@factory/common/api/pull-requests';
import type {
  PullRequestParsedDiffFile,
  PullRequestParsedDiffHunk,
} from '@factory/utils/pull-requests';

/** A file at one revision that a walkthrough insight cites. */
interface PullRequestCodeRefFile {
  path: string;
  side: PullRequestDiffSide;
  /** Whether a ref cites lines or a symbol in it, so checking it reads it. */
  citesLines: boolean;
}

/** An insight problem the agent can repair, addressed by its JSON field path. */
interface PullRequestWalkthroughInsightIssue {
  field: string;
  message: string;
}

// ── Walkthrough insights ─────────────────────────────────────────────────────

/**
 * The insights with each code ref replaced by `map`'s result, which also
 * receives the ref's JSON field path: product-change refs, internal-change
 * refs, then architecture-node refs.
 */
export function mapPullRequestWalkthroughRefs<
  T extends PullRequestWalkthroughInsights,
>(
  manifest: T,
  map: (ref: PullRequestCodeRef, field: string) => PullRequestCodeRef
): T {
  const mapRefs = (field: string, refs: readonly PullRequestCodeRef[]) =>
    refs.map((ref, index) => map(ref, `${field}.refs[${index}]`));
  const { productChanges, internalChanges, architecture } = manifest;
  return {
    ...manifest,
    ...(productChanges
      ? {
          productChanges: productChanges.map((change, index) => ({
            ...change,
            refs: mapRefs(`productChanges[${index}]`, change.refs),
          })),
        }
      : {}),
    ...(internalChanges
      ? {
          internalChanges: internalChanges.map((change, index) => ({
            ...change,
            refs: mapRefs(`internalChanges[${index}]`, change.refs),
          })),
        }
      : {}),
    ...(architecture
      ? {
          architecture: {
            ...architecture,
            nodes: architecture.nodes.map((node, index) =>
              node.refs
                ? {
                    ...node,
                    refs: mapRefs(`architecture.nodes[${index}]`, node.refs),
                  }
                : node
            ),
          },
        }
      : {}),
  };
}

function walkthroughRefs(
  manifest: PullRequestWalkthroughInsights
): Array<{ field: string; ref: PullRequestCodeRef }> {
  const refs: Array<{ field: string; ref: PullRequestCodeRef }> = [];
  mapPullRequestWalkthroughRefs(manifest, (ref, field) => {
    refs.push({ field, ref });
    return ref;
  });
  return refs;
}

/**
 * Unique files the insights cite, so callers can check that each exists and
 * read only those cited by line or symbol.
 */
export function collectPullRequestCodeRefFiles(
  manifest: PullRequestWalkthroughInsights
): PullRequestCodeRefFile[] {
  const files = new Map<string, PullRequestCodeRefFile>();
  for (const { ref } of walkthroughRefs(manifest)) {
    const side = getPullRequestCodeRefSide(ref);
    const key = `${side}:${ref.path}`;
    files.set(key, {
      path: ref.path,
      side,
      citesLines:
        (files.get(key)?.citesLines ?? false) ||
        ref.line !== undefined ||
        ref.symbol !== undefined,
    });
  }
  return [...files.values()];
}

/** The path a changed file has on `side`, or undefined when it is absent there. */
function changedPathOnSide(
  file: Pick<
    PullRequestDiffCoverageFile,
    'path' | 'previousPath' | 'changeKind'
  >,
  side: PullRequestDiffSide
): string | undefined {
  if (side === PullRequestDiffSide.New) {
    return file.changeKind === 'deleted' ? undefined : file.path;
  }
  return file.changeKind === 'added'
    ? undefined
    : (file.previousPath ?? file.path);
}

function isCodeRefInDiff(
  ref: PullRequestCodeRef,
  coverage: PullRequestDiffCoverage
): boolean {
  const side = getPullRequestCodeRefSide(ref);
  return coverage.files.some(
    (file) => changedPathOnSide(file, side) === ref.path
  );
}

const IDENTIFIER_PATTERN = /^[A-Za-z_$][\w$]*$/;
/** Lines a symbol issue lists before counting the rest. */
const MAX_LISTED_SYMBOL_LINES = 8;

/**
 * Whether a line names `symbol`. An identifier, the last part of a qualified
 * name such as `Store.restore`, a call such as `restore()`, or a JSX tag such
 * as `<Restore />` counts as a whole word; other text, such as a CLI flag,
 * counts as written.
 */
function symbolMatcher(symbol: string): (line: string) => boolean {
  const trimmed = symbol.trim();
  const names = trimmed
    .replace(/^<|\/?>$/g, '')
    .trim()
    .replace(/\(\)$/, '')
    .split(/\.|::|#/)
    .filter((part) => part !== '');
  const name = names.at(-1);
  if (name && names.every((part) => IDENTIFIER_PATTERN.test(part))) {
    const word = new RegExp(`(?<![\\w$])${escapeRegex(name)}(?![\\w$])`);
    return (line) => word.test(line);
  }
  return (line) => line.includes(trimmed);
}

/**
 * `line 3`, `lines 3 and 9`, or `lines 3, 9, and 12`, counting the lines
 * past the limit.
 */
function describeLineNumbers(lineNumbers: readonly number[]): string {
  const listed = lineNumbers.slice(0, MAX_LISTED_SYMBOL_LINES).map(String);
  const more = lineNumbers.length - listed.length;
  if (more > 0) listed.push(`${more} more`);
  const last = listed.pop();
  if (listed.length === 0) return `line ${last}`;
  return `lines ${listed.join(', ')}${listed.length > 1 ? ',' : ''} and ${last}`;
}

/**
 * Why a ref's `line` does not cite its `symbol`, or undefined when that line
 * names it. The message lists the lines that do, so the agent picks the
 * definition among them instead of validation guessing it.
 */
function describeSymbolMismatch({
  ref,
  symbol,
  lines,
  revision,
}: {
  ref: PullRequestCodeRef;
  symbol: string;
  lines: readonly string[];
  revision: string;
}): string | undefined {
  const names = symbolMatcher(symbol);
  if (ref.line !== undefined && names(lines[ref.line - 1] ?? '')) {
    return undefined;
  }
  const named = lines.flatMap((text, index) =>
    names(text) ? [index + 1] : []
  );
  if (named.length === 0) {
    return `${ref.path} at ${revision} never names \`${symbol}\`; correct \`symbol\` or \`path\`, or drop \`symbol\``;
  }
  const where = `${ref.path} at ${revision} names it on ${describeLineNumbers(named)}`;
  return ref.line === undefined
    ? `give the \`line\` that defines \`${symbol}\`; ${where}`
    : `line ${ref.line} does not name \`${symbol}\`; ${where}`;
}

function longestCommonSubsequence(left: string[], right: string[]): number {
  let previous = new Array<number>(right.length + 1).fill(0);
  for (const item of left) {
    const current = [0];
    for (const [index, other] of right.entries()) {
      current.push(
        item === other
          ? (previous[index] ?? 0) + 1
          : Math.max(previous[index + 1] ?? 0, current[index] ?? 0)
      );
    }
    previous = current;
  }
  return previous[right.length] ?? 0;
}

/**
 * Explains a cited path missing on its side: the file is in the diff on the
 * other side, or a changed file with the same name is the likely target.
 */
function describeMissingCodeRefPath(
  ref: PullRequestCodeRef,
  coverage: PullRequestDiffCoverage
): string {
  const side = getPullRequestCodeRefSide(ref);
  for (const file of coverage.files) {
    if (side === PullRequestDiffSide.New && file.previousPath === ref.path) {
      return `it was renamed to ${file.path}; cite that path on side "new"`;
    }
    if (file.path !== ref.path) continue;
    if (side === PullRequestDiffSide.New && file.changeKind === 'deleted') {
      return 'this pull request deletes it; cite it with "side": "old"';
    }
    if (side === PullRequestDiffSide.Old && file.changeKind === 'added') {
      return 'this pull request adds it; cite it on side "new"';
    }
    if (side === PullRequestDiffSide.Old && file.previousPath) {
      return `it was renamed from ${file.previousPath}; cite that path on side "old"`;
    }
  }
  const stem = (name: string) => name.replace(/\.[^.]*$/, '');
  const cited = ref.path.split('/');
  const citedName = cited.at(-1) ?? '';
  let best: { path: string; score: number; extra: number } | undefined;
  for (const file of coverage.files) {
    const path = changedPathOnSide(file, side);
    if (!path) continue;
    const candidate = path.split('/');
    const name = candidate.at(-1) ?? '';
    if (name !== citedName && stem(name) !== stem(citedName)) continue;
    const score = longestCommonSubsequence(cited, candidate);
    const extra = Math.abs(candidate.length - cited.length);
    if (
      !best ||
      score > best.score ||
      (score === best.score && extra < best.extra)
    ) {
      best = { path, score, extra };
    }
  }
  return best
    ? `did you mean ${best.path}? It is the closest path this pull request changes on side "${side}"`
    : `cite the path as it exists on side "${side}"`;
}

/**
 * Checks that every insight claim is grounded in code at the manifest's
 * revisions: cited files exist on the cited side, cited lines exist, a ref
 * with a `symbol` gives a `line` that names it, and each product change,
 * internal change, and changed in-repo architecture node cites at least one
 * file the diff touches so the walkthrough can link it to a layer.
 * Structural rules (ids, edges, limits) live in the submission schema.
 */
export function validatePullRequestWalkthroughInsights({
  manifest,
  coverage,
  fileLines,
}: {
  manifest: PullRequestWalkthroughInsights;
  coverage: PullRequestDiffCoverage;
  /**
   * Cited files' lines per side. A missing path does not exist there, and a
   * file that was not read, such as one too large to read, maps to
   * undefined.
   */
  fileLines: Record<
    PullRequestDiffSide,
    ReadonlyMap<string, readonly string[] | undefined>
  >;
}): PullRequestWalkthroughInsightIssue[] {
  const issues: PullRequestWalkthroughInsightIssue[] = [];
  for (const { field, ref } of walkthroughRefs(manifest)) {
    const side = getPullRequestCodeRefSide(ref);
    const revision = side === PullRequestDiffSide.New ? 'headSha' : 'baseSha';
    if (!fileLines[side].has(ref.path)) {
      issues.push({
        field,
        message: `${ref.path} does not exist at ${revision}; ${describeMissingCodeRefPath(ref, coverage)}`,
      });
      continue;
    }
    const lines = fileLines[side].get(ref.path);
    const lastLine = ref.endLine ?? ref.line;
    if (lastLine === undefined && ref.symbol === undefined) continue;
    let message: string | undefined;
    if (lines === undefined) {
      message = `${ref.path} at ${revision} is too large to check its lines; cite the whole file without lines${ref.symbol === undefined ? '' : ' or `symbol`'}`;
    } else if (lastLine !== undefined && lastLine > lines.length) {
      message = `line ${lastLine} is past the end of ${ref.path} at ${revision} (${lines.length} lines)`;
    } else if (ref.symbol !== undefined) {
      message = describeSymbolMismatch({
        ref,
        symbol: ref.symbol,
        lines,
        revision,
      });
    }
    if (message !== undefined) issues.push({ field, message });
  }
  for (const [field, noun] of [
    ['productChanges', 'product change'],
    ['internalChanges', 'internal change'],
  ] as const) {
    for (const [index, change] of (manifest[field] ?? []).entries()) {
      if (!change.refs.some((ref) => isCodeRefInDiff(ref, coverage))) {
        issues.push({
          field: `${field}[${index}].refs`,
          message: `${noun} ${change.id} cites no file changed by this pull request`,
        });
      }
    }
  }
  for (const [index, node] of (manifest.architecture?.nodes ?? []).entries()) {
    // An external system is never in the diff, so its refs may cite the
    // unchanged code that calls it.
    if (
      node.change !== PullRequestArchitectureNodeChange.Context &&
      node.kind !== PullRequestArchitectureNodeKind.External &&
      node.refs?.length &&
      !node.refs.some((ref) => isCodeRefInDiff(ref, coverage))
    ) {
      issues.push({
        field: `architecture.nodes[${index}].refs`,
        message: `${node.change} node ${node.id} cites no file changed by this pull request; cite its changed file or mark it "context"`,
      });
    }
  }
  return issues;
}

// ── Incremental updates ─────────────────────────────────────────────────────

type LineRangeSegment = PullRequestDiffSegment & {
  side: PullRequestDiffSide;
  startLine: number;
  endLine: number;
};

type RangeEdge = 'start' | 'end';

function hasLineRange(
  segment: PullRequestDiffSegment
): segment is LineRangeSegment {
  return (
    segment.side !== undefined &&
    segment.startLine !== undefined &&
    segment.endLine !== undefined
  );
}

function layerSegmentOwners(
  manifest: Pick<PullRequestLayerManifest, 'primaryLayers'>
): Array<{ id: string; segments: PullRequestDiffSegment[] }> {
  return manifest.primaryLayers.flatMap((layer) => [
    layer,
    ...(layer.sublayers ?? []),
  ]);
}

function rangeEdgeKey(
  layerId: string,
  segment: LineRangeSegment,
  edge: RangeEdge
): string {
  return JSON.stringify([
    layerId,
    segment.path,
    segment.side,
    edge,
    edge === 'start' ? segment.startLine : segment.endLine,
  ]);
}

/**
 * Where an unchanged line of the earlier revision lands after a change
 * described by zero-context hunks. A line inside a rewritten or removed
 * block has no counterpart, and an edge there may already be where the
 * update meant it, so it stays put.
 */
function moveRangeEdge(
  hunks: readonly PullRequestParsedDiffHunk[],
  line: number
): number {
  let offset = 0;
  for (const hunk of hunks) {
    // Zero-context headers name the line before an empty side.
    const oldFirst = hunk.oldCount === 0 ? hunk.oldStart + 1 : hunk.oldStart;
    if (line < oldFirst) break;
    if (line < oldFirst + hunk.oldCount) return line;
    offset += hunk.newCount - hunk.oldCount;
  }
  return line + offset;
}

function inPlaceChanges(
  files: readonly PullRequestParsedDiffFile[]
): Map<string, PullRequestParsedDiffHunk[]> {
  return new Map(
    files
      .filter((file) => file.changeKind === 'modified')
      .map((file) => [file.path, file.hunks])
  );
}

function validationIssuePaths(
  validation: PullRequestLayerValidation
): Set<string> {
  return new Set(
    [
      ...validation.uncovered,
      ...validation.overlaps,
      ...validation.sublayerIssues.flatMap((issues) => [
        ...issues.uncovered,
        ...issues.overlaps,
        ...issues.outsideParent,
      ]),
      ...(validation.emptySegments ?? []).map(({ segment }) => segment),
    ].map(({ path }) => path)
  );
}

/**
 * Maps a ranged segment to its file's path at its side's revision, which is
 * how that side's changes since the previous manifest name the file.
 * Segments name a renamed file by its new path on both sides. A segment
 * whose file the pull request diff lacks on that side maps to undefined:
 * validation rejects it, so it has no range to move.
 */
function segmentRevisionPaths(
  files: readonly PullRequestParsedDiffFile[]
): (segment: LineRangeSegment) => string | undefined {
  const paths = {
    [PullRequestDiffSide.New]: new Map<string, string>(),
    [PullRequestDiffSide.Old]: new Map<string, string>(),
  };
  for (const file of files) {
    for (const side of [PullRequestDiffSide.New, PullRequestDiffSide.Old]) {
      const path = changedPathOnSide(file, side);
      if (path !== undefined) paths[side].set(file.path, path);
    }
  }
  return (segment) => paths[segment.side].get(segment.path);
}

/**
 * The files whose changes since the previous manifest's revisions can move
 * `manifest`'s ranges: head paths for `new` ranges and base paths for
 * `old` ones. Diffs of those changes can leave out every other file.
 */
export function getPriorLayerRangePaths({
  manifest,
  files,
}: {
  manifest: Pick<PullRequestLayerManifest, 'primaryLayers'>;
  /** The current pull request diff the manifest must cover. */
  files: readonly PullRequestParsedDiffFile[];
}): Record<PullRequestDiffSide, string[]> {
  const pathAtRevision = segmentRevisionPaths(files);
  const paths = {
    [PullRequestDiffSide.New]: new Set<string>(),
    [PullRequestDiffSide.Old]: new Set<string>(),
  };
  for (const layer of layerSegmentOwners(manifest)) {
    for (const segment of layer.segments) {
      if (!hasLineRange(segment)) continue;
      const path = pathAtRevision(segment);
      if (path !== undefined) paths[segment.side].add(path);
    }
  }
  return {
    [PullRequestDiffSide.New]: [...paths[PullRequestDiffSide.New]],
    [PullRequestDiffSide.Old]: [...paths[PullRequestDiffSide.Old]],
  };
}

/**
 * Moves range edges an update left where the previous manifest had them for
 * the same section through the changes since that manifest's revisions.
 * Such edges still address the previous revisions, and validation alone
 * cannot tell when they happen to cover the current changed lines anyway.
 * Edges match one at a time because updates often fix only the edge a
 * validation error pointed at. `new` edges move through the head's changes
 * and `old` edges through the base's; files those changes renamed, added, or
 * deleted keep their ranges, and edges inside a block the changes rewrote or
 * removed stay put because they may already be where the update meant. A
 * file keeps its moves only when it still validates, so a section an update
 * deliberately redrew at matching coordinates cannot break the manifest.
 */
export function movePriorLayerRanges<T extends PullRequestLayerManifest>({
  manifest,
  previousManifest,
  files,
  headChanges,
  baseChanges,
}: {
  manifest: T;
  previousManifest: Pick<PullRequestLayerManifest, 'primaryLayers'>;
  /** The current pull request diff the manifest must cover. */
  files: PullRequestParsedDiffFile[];
  /**
   * Zero-context diff from the previous head to the current head. It needs
   * only the `new` files `getPriorLayerRangePaths` lists.
   */
  headChanges: readonly PullRequestParsedDiffFile[];
  /**
   * Zero-context diff from the previous base to the current base. It needs
   * only the `old` files `getPriorLayerRangePaths` lists.
   */
  baseChanges: readonly PullRequestParsedDiffFile[];
}): { manifest: T; movedRanges: number } {
  const previousEdges = new Set<string>();
  for (const layer of layerSegmentOwners(previousManifest)) {
    for (const segment of layer.segments) {
      if (!hasLineRange(segment)) continue;
      previousEdges.add(rangeEdgeKey(layer.id, segment, 'start'));
      previousEdges.add(rangeEdgeKey(layer.id, segment, 'end'));
    }
  }
  const changes = {
    [PullRequestDiffSide.New]: inPlaceChanges(headChanges),
    [PullRequestDiffSide.Old]: inPlaceChanges(baseChanges),
  };
  const pathAtRevision = segmentRevisionPaths(files);

  const moved = structuredClone(manifest);
  // A parent whose segments were derived from its sublayers shares their
  // segment objects, so each object collects its edges from every owner and
  // moves once.
  const keptEdges = new Map<
    LineRangeSegment,
    { moveStart: boolean; moveEnd: boolean }
  >();
  for (const layer of layerSegmentOwners(moved)) {
    for (const segment of layer.segments) {
      if (!hasLineRange(segment)) continue;
      const kept = keptEdges.get(segment);
      keptEdges.set(segment, {
        moveStart:
          (kept?.moveStart ?? false) ||
          previousEdges.has(rangeEdgeKey(layer.id, segment, 'start')),
        moveEnd:
          (kept?.moveEnd ?? false) ||
          previousEdges.has(rangeEdgeKey(layer.id, segment, 'end')),
      });
    }
  }
  const moves: Array<{
    segment: LineRangeSegment;
    startLine: number;
    endLine: number;
  }> = [];
  for (const [segment, { moveStart, moveEnd }] of keptEdges) {
    const path = pathAtRevision(segment);
    const hunks =
      path === undefined ? undefined : changes[segment.side].get(path);
    if ((!moveStart && !moveEnd) || !hunks?.length) continue;
    const startLine = moveStart
      ? moveRangeEdge(hunks, segment.startLine)
      : segment.startLine;
    const endLine = moveEnd
      ? moveRangeEdge(hunks, segment.endLine)
      : segment.endLine;
    if (
      endLine < startLine ||
      (startLine === segment.startLine && endLine === segment.endLine)
    ) {
      continue;
    }
    moves.push({
      segment,
      startLine: segment.startLine,
      endLine: segment.endLine,
    });
    segment.startLine = startLine;
    segment.endLine = endLine;
  }
  if (moves.length === 0) return { manifest: moved, movedRanges: 0 };

  // Every validation issue stays within one file, so undoing one file's
  // moves cannot disturb another's.
  const issuePaths = validationIssuePaths(
    validatePullRequestLayerManifest({ manifest: moved, files, strict: true })
  );
  let movedRanges = 0;
  for (const { segment, startLine, endLine } of moves) {
    if (issuePaths.has(segment.path)) {
      segment.startLine = startLine;
      segment.endLine = endLine;
    } else {
      movedRanges += 1;
    }
  }
  return { manifest: moved, movedRanges };
}
