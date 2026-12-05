import {
  PULL_REQUEST_WALKTHROUGH_LIMITS,
  PullRequestArchitectureNodeChange,
  PullRequestArchitectureNodeKind,
  PullRequestDiffSide,
} from '@factory/common/api/pull-requests';
import {
  getPullRequestCodeRefSide,
  validatePullRequestLayerManifest,
} from '@factory/utils/pull-requests';

import { escapeRegex } from '@/commands/contextUtils';
import type { PullRequestWalkthroughInsightIssue } from '@/entrypoints/pull-request/types';

import type {
  PullRequestArchitectureNode,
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
  /**
   * Whether checking the insights reads it: a ref cites lines or a symbol
   * in it, or a node that lists members cites it, so their definitions can
   * be found there.
   */
  read: boolean;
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
 * read only those whose lines matter.
 */
export function collectPullRequestCodeRefFiles(
  manifest: PullRequestWalkthroughInsights
): PullRequestCodeRefFile[] {
  const files = new Map<string, PullRequestCodeRefFile>();
  const add = (ref: PullRequestCodeRef, read: boolean) => {
    const side = getPullRequestCodeRefSide(ref);
    const key = `${side}:${ref.path}`;
    files.set(key, {
      path: ref.path,
      side,
      read: (files.get(key)?.read ?? false) || read,
    });
  };
  for (const { ref } of walkthroughRefs(manifest)) {
    add(ref, ref.line !== undefined || ref.symbol !== undefined);
  }
  for (const node of manifest.architecture?.nodes ?? []) {
    if (!node.members?.length) continue;
    for (const ref of node.refs ?? []) add(ref, true);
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
 * The name `symbol` gives: an identifier, the last part of a qualified name
 * such as `Store.restore`, a call such as `restore()`, or a JSX tag such as
 * `<Restore />`. Undefined for other text, such as a CLI flag.
 */
function symbolName(symbol: string): string | undefined {
  const names = symbol
    .trim()
    .replace(/^<|\/?>$/g, '')
    .trim()
    .replace(/\(\)$/, '')
    .split(/\.|::|#/)
    .filter((part) => part !== '');
  const name = names.at(-1);
  return name && names.every((part) => IDENTIFIER_PATTERN.test(part))
    ? name
    : undefined;
}

/**
 * Whether a line names `symbol`: its name as a whole word, or other text,
 * such as a CLI flag, as written.
 */
export function symbolMatcher(symbol: string): (line: string) => boolean {
  const name = symbolName(symbol);
  if (name !== undefined) {
    const word = new RegExp(`(?<![\\w$])${escapeRegex(name)}(?![\\w$])`);
    return (line) => word.test(line);
  }
  const trimmed = symbol.trim();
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

/** A file an architecture node cites, its lines, and the ranges it cites. */
interface NodeCitedFile {
  path: string;
  side: PullRequestDiffSide;
  lines: readonly string[];
  ranges: Array<[number, number]>;
}

/** Modifiers that may come before a declared member's name. */
const MEMBER_MODIFIERS =
  '(?:(?:export|public|private|protected|static|readonly|override|abstract|declare|async|get|set)\\s+)*';

/**
 * Patterns for a line that declares `name`, most certain first: a keyword
 * declaration, such as `export function retrySync(` or `class SyncClient`;
 * a function-valued field or property, such as `retryLater = async (`; then
 * a method, such as `async cancel(id) {`. A line ending in `;` is a call or
 * a signature, not a method.
 */
function declarationPatterns(name: string): RegExp[] {
  const escaped = escapeRegex(name);
  return [
    new RegExp(
      `(?<![\\w$])(?:function\\*?|class|interface|type|enum|namespace|const|let|var|def|func|fn|struct|trait)\\s+(?:\\([^)]*\\)\\s*)?${escaped}(?![\\w$])`
    ),
    new RegExp(
      `^\\s*${MEMBER_MODIFIERS}#?${escaped}\\s*\\??\\s*[:=]\\s*(?:async\\s*)?(?:\\(|function\\b)`
    ),
    new RegExp(
      `^\\s*${MEMBER_MODIFIERS}\\*?#?${escaped}\\s*(?:<[^>]*>)?\\s*\\((?!.*;\\s*$)`
    ),
  ];
}

/**
 * Where `member` is declared in `files`: within a cited range when a line
 * there declares it, else the first line that does, trying each pattern of
 * `declarationPatterns` in turn.
 */
function findMemberDeclaration(
  member: string,
  files: readonly NodeCitedFile[]
): { path: string; side: PullRequestDiffSide; line: number } | undefined {
  const name = symbolName(member);
  if (name === undefined) return undefined;
  for (const pattern of declarationPatterns(name)) {
    let first:
      | { path: string; side: PullRequestDiffSide; line: number }
      | undefined;
    for (const { path, side, lines, ranges } of files) {
      for (const [index, text] of lines.entries()) {
        if (!text.includes(name) || !pattern.test(text)) continue;
        const found = { path, side, line: index + 1 };
        if (
          ranges.some(
            ([start, end]) => start <= found.line && found.line <= end
          )
        ) {
          return found;
        }
        first ??= found;
      }
    }
    if (first) return first;
  }
  return undefined;
}

function citeNodeMembers(
  node: PullRequestArchitectureNode,
  fileLines: Record<
    PullRequestDiffSide,
    ReadonlyMap<string, readonly string[] | undefined>
  >
): PullRequestArchitectureNode {
  if (!node.members?.length) return node;
  const files = new Map<string, NodeCitedFile>();
  for (const ref of node.refs ?? []) {
    const side = getPullRequestCodeRefSide(ref);
    const lines = fileLines[side].get(ref.path);
    if (lines === undefined) continue;
    const key = `${side}:${ref.path}`;
    const file = files.get(key) ?? { path: ref.path, side, lines, ranges: [] };
    if (ref.line !== undefined) {
      file.ranges.push([ref.line, ref.endLine ?? ref.line]);
    }
    files.set(key, file);
  }
  const refs = [...(node.refs ?? [])];
  for (const member of new Set(node.members)) {
    if (refs.length >= PULL_REQUEST_WALKTHROUGH_LIMITS.refsPerItem) break;
    if (refs.some((ref) => ref.symbol === member)) continue;
    const found = findMemberDeclaration(member, [...files.values()]);
    if (found === undefined) continue;
    refs.push({
      path: found.path,
      ...(found.side === PullRequestDiffSide.Old ? { side: found.side } : {}),
      line: found.line,
      symbol: member,
    });
  }
  return refs.length === (node.refs?.length ?? 0) ? node : { ...node, refs };
}

/**
 * The insights with a ref added for each architecture member that no ref of
 * its node names as `symbol`, at the line that declares the member in a file
 * the node cites. The review page links a member only to the sections of
 * refs that name it, and models often cite a member's file without naming
 * it. A member that no cited file declares, one that is not a name, such as
 * a route family's operation, and a node at its ref limit stay as they are.
 */
export function citeArchitectureMembers<
  T extends PullRequestWalkthroughInsights,
>({
  manifest,
  fileLines,
}: {
  manifest: T;
  /** Cited files' lines per side, as `validatePullRequestWalkthroughInsights` takes them. */
  fileLines: Record<
    PullRequestDiffSide,
    ReadonlyMap<string, readonly string[] | undefined>
  >;
}): T {
  const { architecture } = manifest;
  if (!architecture?.nodes.some((node) => node.members?.length)) {
    return manifest;
  }
  return {
    ...manifest,
    architecture: {
      ...architecture,
      nodes: architecture.nodes.map((node) => citeNodeMembers(node, fileLines)),
    },
  };
}

const HTTP_METHOD = '(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|TRACE|CONNECT)';
/** `METHOD /path`, several methods on one path, or a route family's bare path. */
const HTTP_ROUTE_LABEL = new RegExp(
  `^(?:${HTTP_METHOD}(?:\\s*[,/|]\\s*${HTTP_METHOD})*\\s+)?/\\S*$`
);
/**
 * Methods joined to their path without a space, such as `POST/api/sessions`
 * or `POST:/api/sessions`. Only an uppercase method before the slash marks
 * one, so an RPC name with a slash, such as `tools/call`, still passes.
 */
const JOINED_ROUTE_LABEL = new RegExp(`^(?:${HTTP_METHOD}[^\\s\\w]*)+/`);
/**
 * A family node's label: its members' shared name, then two or more
 * members in parentheses, such as "Session hooks (useSession, useSessions)".
 */
const FAMILY_LABEL =
  /^[^()]*[^\s()]\s+\(\s*[^\s(),][^(),]*(?:,\s*[^\s(),][^(),]*)+\)$/;
/** A label cut short at its length limit. */
const CUT_LABEL = /(?:…|\.\.\.)$/;
const PROMPT_LABEL =
  /^(?:System prompt|System reminder|Tool description|Skill):\s*\S/;
/**
 * Kinds whose label is an exact name, so the kind as a word of its own in
 * it describes the block, and the review page already shows the kind. A
 * code block, such as a component or service, takes a teammate's name for
 * it instead, which may name the kind.
 */
const EXACT_NAME_KINDS: ReadonlySet<PullRequestArchitectureNodeKind> = new Set([
  PullRequestArchitectureNodeKind.Tool,
  PullRequestArchitectureNodeKind.Migration,
  PullRequestArchitectureNodeKind.Job,
  PullRequestArchitectureNodeKind.Workflow,
  PullRequestArchitectureNodeKind.Package,
]);

function describeLabelProblem({
  id,
  kind,
  label,
}: PullRequestArchitectureNode): string | undefined {
  if (CUT_LABEL.test(label.trim())) {
    return `${kind} node ${id}: the label is cut short. Use a whole name of at most ${PULL_REQUEST_WALKTHROUGH_LIMITS.architectureNodeLabel} characters, such as a code block's short name, with its declarations in \`members\``;
  }
  if (kind === PullRequestArchitectureNodeKind.Prompt) {
    return PROMPT_LABEL.test(label)
      ? undefined
      : `prompt node ${id}: start the label with "System prompt:", "System reminder:", "Tool description:", or "Skill:", then the name the code gives it`;
  }
  const words = label
    .toLowerCase()
    .split(/\s+/)
    .map((word) => word.replace(/[^a-z]/g, ''));
  // A family node may describe its members: it names them in parentheses,
  // or ends its shared name with their plural kind, such as "Deploy workflows".
  if (
    FAMILY_LABEL.test(label) ||
    (words.length > 1 && words.at(-1) === `${kind}s`)
  ) {
    return undefined;
  }
  if (
    kind === PullRequestArchitectureNodeKind.Route &&
    (/\s/.test(label) || JOINED_ROUTE_LABEL.test(label)) &&
    !HTTP_ROUTE_LABEL.test(label)
  ) {
    return `route node ${id}: use the method and path, such as "POST /api/sessions", a route family's path, such as "/api/sessions/*", or an RPC method's name as callers send it`;
  }
  if (
    EXACT_NAME_KINDS.has(kind) &&
    words.length > 1 &&
    words.some((word) => word === kind || word === `${kind}s`)
  ) {
    return `${kind} node ${id}: the review page shows the kind beside the label, so use the exact name without "${kind}"`;
  }
  return undefined;
}

/**
 * Architecture labels that break their kind's format in the skill manual,
 * where code can tell: a prompt without its prefix, a route that is
 * neither a method and path nor one RPC name, an exact name that repeats
 * its kind, and a label cut short. A label is the model's wording with no
 * deterministic repair, so these only warn and never make a manifest
 * invalid.
 */
export function describeArchitectureLabelProblems(
  architecture: PullRequestWalkthroughInsights['architecture']
): PullRequestWalkthroughInsightIssue[] {
  const issues: PullRequestWalkthroughInsightIssue[] = [];
  for (const [index, node] of (architecture?.nodes ?? []).entries()) {
    const message = describeLabelProblem(node);
    if (message !== undefined) {
      issues.push({ field: `architecture.nodes[${index}].label`, message });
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
