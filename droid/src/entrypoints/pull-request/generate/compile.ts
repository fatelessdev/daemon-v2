import {
  PULL_REQUEST_WALKTHROUGH_LIMITS,
  PullRequestArchitectureEdgeKind,
  PullRequestArchitectureNodeChange,
  PullRequestArchitectureNodeKind,
  PullRequestInternalChangeCategory,
  PullRequestWalkthroughChangeImpact,
} from '@factory/common/api/pull-requests';
import { isRecord } from '@factory/utils/json';

import {
  CoverageUniverse,
  expandClaim,
  normalizeClaims,
} from '@/entrypoints/pull-request/generate/claims';
import {
  MAX_REFS_READ,
  WALKTHROUGH_ITEM_KEYS,
} from '@/entrypoints/pull-request/generate/constants';
import {
  CoverageSide,
  FileCategory,
} from '@/entrypoints/pull-request/generate/enums';
import type { RevisionFiles } from '@/entrypoints/pull-request/generate/files';
import {
  fixRefs,
  normalizeRefPath,
  RefFixer,
} from '@/entrypoints/pull-request/generate/refs';
import type {
  CompiledManifest,
  CompileNotes,
  FlaggedLabel,
  InventoryFile,
  JsonObject,
  RefMap,
} from '@/entrypoints/pull-request/generate/types';
import {
  asArray,
  asRecords,
  commonPrefixLength,
  firstValue,
  hasValue,
  mostCommon,
  parentPath,
  parseUnitKey,
  toText,
  truncate,
  unitKey,
} from '@/entrypoints/pull-request/generate/utils';
import type { PullRequestWalkthroughInsightIssue } from '@/entrypoints/pull-request/types';

import type { PullRequestArchitectureNode } from '@factory/common/api/pull-requests';

const IMPACTS = new Set<string>(
  Object.values(PullRequestWalkthroughChangeImpact)
);
const CATEGORIES = new Set<string>(
  Object.values(PullRequestInternalChangeCategory)
);
const NODE_KINDS = new Set<string>(
  Object.values(PullRequestArchitectureNodeKind)
);
const NODE_CHANGES = new Set<string>(
  Object.values(PullRequestArchitectureNodeChange)
);
const EDGE_KINDS = new Set<string>(
  Object.values(PullRequestArchitectureEdgeKind)
);
const CONTEXT = PullRequestArchitectureNodeChange.Context;
const EXTERNAL = PullRequestArchitectureNodeKind.External;
const LIMITS = PULL_REQUEST_WALKTHROUGH_LIMITS;

function slug(text: string, limit: number): string {
  const slugged = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return (slugged || 'section').slice(0, limit);
}

/** A model-chosen ID made schema-safe and unique within `used`. */
function uniqueId(value: unknown, used: Set<string>, limit: number): string {
  const text = toText(value);
  const base = /^[A-Za-z0-9][\w.-]*$/.test(text)
    ? text.slice(0, limit)
    : slug(text, limit);
  let candidate = base;
  for (let suffix = 2; used.has(candidate); suffix += 1) {
    candidate = `${base.slice(0, limit - 4)}-${suffix}`;
  }
  used.add(candidate);
  return candidate;
}

/**
 * A code span, which closes at the next run of as many backticks as opened
 * it, or double-quoted text, such as copy the product shows, kept as
 * written, or a semicolon that joins two clauses, with the next clause's
 * first letter when its first word is a lowercase prose word. A word joined
 * to more of its token, such as `droid.update_session_settings` or
 * `fetch()`, is code, whose case matters.
 */
const CLAUSE_JOIN =
  /((?<!`)(`+)(?!`)[^\n]*?(?<!`)\2(?!`)|"[^"\n]*"|“[^”\n]*”)|\s*;\s+(?:([a-z])(?=[a-z'’]*(?:-[a-z'’]+)*[,.;:!?)]*(?:[\s—–]|$))|(?=\S))/g;

interface PlanItem {
  item: JsonObject;
  /**
   * Fields the item keeps from the previous walkthrough as published. Kept
   * refs use its numbering; refs a plan writes use current numbering, as
   * the pack shows previous refs.
   */
  inherited: ReadonlySet<string>;
}

/**
 * A change's `before`, `after`, `summary`, or `whyItMatters`, else the
 * first of `fallbacks` with a value, with each clause a semicolon joins
 * ending as its own sentence, outside code spans and quotations. Change
 * cards show this text as plain prose, and models join clauses with
 * semicolons to fit more limits into a sentence budget. Text a kept item
 * inherits stays as published, since the plan asked for no rewrite.
 */
function changeText(
  { item, inherited }: PlanItem,
  field: string,
  ...fallbacks: unknown[]
): string {
  const text = toText(firstValue(item[field], ...fallbacks));
  const published = inherited.has(field) && hasValue(item[field]);
  return truncate(
    published
      ? text
      : text.replace(
          CLAUSE_JOIN,
          (
            _match: string,
            kept: string | undefined,
            _backticks: string | undefined,
            letter: string | undefined
          ) => kept ?? `. ${letter?.toUpperCase() ?? ''}`
        ),
    LIMITS.changeText
  );
}

/** A plan's items with `keep` entries filled in from the previous ones. */
function mergeItems(
  value: unknown,
  previousItems: readonly JsonObject[] | undefined,
  notes: CompileNotes
): PlanItem[] | undefined {
  const byId = new Map<unknown, JsonObject>(
    (previousItems ?? []).map((item) => [item.id, item])
  );
  let items = value;
  if (items === 'keep' && previousItems) {
    items = [...byId.keys()].map((id) => ({ id, keep: true }));
  }
  if (!Array.isArray(items)) {
    return items === undefined || items === null ? undefined : [];
  }
  const merged: PlanItem[] = [];
  for (const entry of items) {
    if (!isRecord(entry)) continue;
    const previous = byId.get(entry.id);
    let item = entry;
    let inherited = new Set<string>();
    if (hasValue(entry.keep) && previous) {
      const { keep: _keep, ...given } = entry;
      item = { ...previous, ...given };
      inherited = new Set(
        Object.keys(previous).filter((field) => !(field in given))
      );
      notes.keptItems += 1;
    }
    merged.push({ item, inherited });
  }
  return merged;
}

function refsOf(
  fixer: RefFixer,
  { item, inherited }: PlanItem,
  refMap: RefMap | undefined
): JsonObject[] {
  return fixRefs(fixer, item.refs, inherited.has('refs') ? refMap : undefined);
}

interface ArchitectureNode extends JsonObject {
  id: string;
  change: string;
  group?: string;
}

interface ArchitectureEdge extends JsonObject {
  from: string;
  to: string;
}

const CUT_OFF = /(?:…|\.\.\.)$/;
/** A label's trailing members in parentheses, closed or cut off. */
const LABEL_MEMBERS = /\s*\([^()]*(?:\)|…|\.\.\.)$/;

/**
 * A node label within the label limit. A family label whose members in
 * parentheses do not fit, or are cut off, keeps only the family's shared
 * name, so a cut is left only for a single name over the limit.
 */
function fitLabel(value: unknown): string {
  const label = toText(value).trim();
  const name = label.replace(LABEL_MEMBERS, '');
  const tooLong =
    label.length > LIMITS.architectureNodeLabel || CUT_OFF.test(label);
  return truncate(
    name !== '' && tooLong ? name : label,
    LIMITS.architectureNodeLabel
  );
}

/** A label's closed list of two or more trailing members in parentheses. */
const LABEL_MEMBER_LIST = /\s*\(([^()]*,[^()]*)\)$/;

/**
 * A node's members within the schema's limits: each once, none repeating
 * the label, and at most eight.
 */
function fitMembers(
  values: readonly unknown[],
  label: string
): string[] | undefined {
  const members = [
    ...new Set(
      values.map((value) => truncate(value, LIMITS.architectureNodeMember))
    ),
  ].filter((member) => member !== '' && member !== label);
  return members.length === 0
    ? undefined
    : members.slice(0, LIMITS.architectureNodeMembers);
}

/**
 * A node's label and members. When a node gives no `members` and its label
 * lists them in parentheses, the label keeps the family's shared name and
 * the list becomes its members, which the review page shows under it.
 */
function fitNames(
  label: unknown,
  members: unknown
): { label: string; members?: string[] } {
  const text = toText(label).trim();
  const listed = LABEL_MEMBER_LIST.exec(text);
  const name = listed ? text.slice(0, listed.index) : '';
  if (!hasValue(members) && listed && name !== '') {
    const fromLabel = fitMembers(listed[1].split(','), name);
    if (fromLabel) return { label: fitLabel(name), members: fromLabel };
  }
  const fitted = fitLabel(text);
  const given = fitMembers(asArray(members), fitted);
  return given ? { label: fitted, members: given } : { label: fitted };
}

/**
 * Fits the diagram to the schema: valid kinds and changes, no unknown edge
 * kinds, at most four groups of eight nodes, twenty nodes, thirty edges, and
 * no unconnected nodes. A changed node with no ref in the diff becomes
 * context. A diagram left with fewer than two nodes or no changed node is
 * dropped.
 */
function normalizeArchitecture(
  architecture: JsonObject,
  fixer: RefFixer,
  notes: CompileNotes,
  refMap: RefMap | undefined
): JsonObject | undefined {
  let nodes: ArchitectureNode[] = [];
  const ids = new Set<string>();
  for (const node of asArray(architecture.nodes)) {
    if (!isRecord(node) || !hasValue(node.id)) continue;
    const id = toText(node.id).slice(0, LIMITS.architectureNodeId);
    if (ids.has(id)) continue;
    ids.add(id);
    const kind =
      typeof node.kind === 'string' && NODE_KINDS.has(node.kind)
        ? node.kind
        : PullRequestArchitectureNodeKind.Module;
    let change =
      typeof node.change === 'string' && NODE_CHANGES.has(node.change)
        ? node.change
        : PullRequestArchitectureNodeChange.Modified;
    const refs = fixRefs(fixer, node.refs, refMap);
    if (
      change !== CONTEXT &&
      kind !== EXTERNAL &&
      !refs.some((ref) => fixer.inDiff(ref))
    ) {
      change = CONTEXT;
      notes.archNodesToContext += 1;
    }
    const names = fitNames(firstValue(node.label, id), node.members);
    nodes.push({
      id,
      label: names.label,
      kind,
      change,
      ...(hasValue(node.group)
        ? { group: truncate(node.group, LIMITS.architectureNodeGroup) }
        : {}),
      ...(hasValue(node.description)
        ? {
            description: truncate(
              node.description,
              LIMITS.architectureNodeDescription
            ),
          }
        : {}),
      ...(names.members ? { members: names.members } : {}),
      ...(refs.length > 0 ? { refs } : {}),
    });
  }
  let edges: ArchitectureEdge[] = [];
  const seen = new Set<string>();
  for (const edge of asArray(architecture.edges)) {
    if (!isRecord(edge)) continue;
    const from = toText(edge.from).slice(0, LIMITS.architectureNodeId);
    const to = toText(edge.to).slice(0, LIMITS.architectureNodeId);
    const key = JSON.stringify([from, to]);
    if (!ids.has(from) || !ids.has(to) || from === to || seen.has(key)) {
      continue;
    }
    seen.add(key);
    edges.push({
      from,
      to,
      ...(typeof edge.kind === 'string' && EDGE_KINDS.has(edge.kind)
        ? { kind: edge.kind }
        : {}),
      label: truncate(
        firstValue(edge.label, 'uses'),
        LIMITS.architectureEdgeLabel
      ),
    });
  }
  const groupsOf = () => {
    const groups = new Map<string | undefined, ArchitectureNode[]>();
    for (const node of nodes) {
      const members = groups.get(node.group) ?? [];
      members.push(node);
      groups.set(node.group, members);
    }
    return groups;
  };
  // Ungrouped nodes count as one group.
  for (let round = 0; round < 3; round += 1) {
    const groups = groupsOf();
    const named = [...groups.keys()].filter(
      (group): group is string => group !== undefined
    );
    const limit = groups.has(undefined)
      ? LIMITS.architectureGroups - 1
      : LIMITS.architectureGroups;
    if (named.length <= limit) break;
    const keep = new Set(
      [...named]
        .sort(
          (a, b) => (groups.get(b)?.length ?? 0) - (groups.get(a)?.length ?? 0)
        )
        .slice(0, limit)
    );
    for (const node of nodes) {
      if (node.group !== undefined && !keep.has(node.group)) {
        delete node.group;
      }
    }
    notes.archGroupsMerged = true;
  }
  const dropped = new Set<string>();
  const perGroup = LIMITS.architectureNodesPerGroup;
  for (const members of groupsOf().values()) {
    if (members.length <= perGroup) continue;
    // Context nodes go first.
    const extra = [...members]
      .sort(
        (a, b) => Number(a.change !== CONTEXT) - Number(b.change !== CONTEXT)
      )
      .slice(0, members.length - perGroup);
    for (const node of extra) dropped.add(node.id);
  }
  const keepNodes = (keep: (node: ArchitectureNode) => boolean) => {
    nodes = nodes.filter(keep);
    const remaining = new Set(nodes.map((node) => node.id));
    edges = edges.filter(
      (edge) => remaining.has(edge.from) && remaining.has(edge.to)
    );
  };
  keepNodes((node) => !dropped.has(node.id));
  for (let round = 0; round < 5; round += 1) {
    const connected = new Set(edges.flatMap((edge) => [edge.from, edge.to]));
    if (nodes.every((node) => connected.has(node.id))) break;
    keepNodes((node) => connected.has(node.id));
  }
  if (nodes.length > LIMITS.architectureNodes) {
    const kept = new Set(
      [...nodes]
        .sort(
          (a, b) => Number(a.change === CONTEXT) - Number(b.change === CONTEXT)
        )
        .slice(0, LIMITS.architectureNodes)
        .map((node) => node.id)
    );
    keepNodes((node) => kept.has(node.id));
  }
  edges = edges.slice(0, LIMITS.architectureEdges);
  const connected = new Set(edges.flatMap((edge) => [edge.from, edge.to]));
  nodes = nodes.filter((node) => connected.has(node.id));
  if (nodes.length < 2 || edges.length === 0) return undefined;
  if (nodes.every((node) => node.change === CONTEXT)) return undefined;
  return { nodes, edges };
}

function normalizeInsights(
  plan: JsonObject,
  previous: JsonObject | undefined,
  fixer: RefFixer,
  notes: CompileNotes,
  refMap: RefMap | undefined
): JsonObject {
  const out: JsonObject = {};
  const used = new Set<string>();
  const previousList = (key: string) =>
    previous ? asRecords(previous[key]) : undefined;
  const productChanges = mergeItems(
    plan.productChanges,
    previousList('productChanges'),
    notes
  );
  if (productChanges) {
    const changes: JsonObject[] = [];
    for (const entry of productChanges) {
      const { item } = entry;
      const refs = refsOf(fixer, entry, refMap);
      if (!refs.some((ref) => fixer.inDiff(ref))) {
        notes.droppedItems += 1;
        continue;
      }
      const title = truncate(
        firstValue(item.title, item.id),
        LIMITS.changeTitle
      );
      changes.push({
        id: uniqueId(firstValue(item.id, item.title), used, LIMITS.changeId),
        title,
        impact:
          typeof item.impact === 'string' && IMPACTS.has(item.impact)
            ? item.impact
            : PullRequestWalkthroughChangeImpact.Minor,
        surface: truncate(
          firstValue(item.surface, 'Product'),
          LIMITS.changeSurface
        ),
        ...(hasValue(item.before)
          ? { before: changeText(entry, 'before') }
          : {}),
        after: changeText(entry, 'after', item.summary, title),
        refs,
      });
    }
    out.productChanges = changes.slice(0, LIMITS.productChanges);
  }
  const internalChanges = mergeItems(
    plan.internalChanges,
    previousList('internalChanges'),
    notes
  );
  if (internalChanges) {
    const changes: JsonObject[] = [];
    for (const entry of internalChanges) {
      const { item } = entry;
      const refs = refsOf(fixer, entry, refMap);
      if (!refs.some((ref) => fixer.inDiff(ref))) {
        notes.droppedItems += 1;
        continue;
      }
      changes.push({
        id: uniqueId(firstValue(item.id, item.title), used, LIMITS.changeId),
        title: truncate(firstValue(item.title, item.id), LIMITS.changeTitle),
        category:
          typeof item.category === 'string' && CATEGORIES.has(item.category)
            ? item.category
            : PullRequestInternalChangeCategory.Contract,
        impact:
          typeof item.impact === 'string' && IMPACTS.has(item.impact)
            ? item.impact
            : PullRequestWalkthroughChangeImpact.Minor,
        summary: changeText(entry, 'summary', item.title),
        whyItMatters: changeText(
          entry,
          'whyItMatters',
          item.summary,
          item.title
        ),
        refs,
      });
    }
    out.internalChanges = changes.slice(0, LIMITS.internalChanges);
  }
  let architecture = plan.architecture;
  let fromPrevious = false;
  if (architecture === 'keep' && previous && hasValue(previous.architecture)) {
    architecture = previous.architecture;
    fromPrevious = true;
  }
  if (isRecord(architecture) && Array.isArray(architecture.nodes)) {
    const normalized = normalizeArchitecture(
      architecture,
      fixer,
      notes,
      fromPrevious ? refMap : undefined
    );
    if (normalized) out.architecture = normalized;
    else notes.droppedArchitecture = true;
  }
  return out;
}

interface PlannedLeaf {
  id: string;
  name: string;
  claims: string[];
}

interface PlannedLayer extends PlannedLeaf {
  summary: string;
  sublayers: PlannedLeaf[];
}

/** The paths refs name, as `fix` reads them. */
function refPaths(sources: ReadonlyArray<JsonObject | undefined>): string[] {
  const paths = new Set<string>();
  const add = (refs: unknown) => {
    for (const ref of asArray(refs).slice(0, MAX_REFS_READ)) {
      if (!isRecord(ref) || !hasValue(ref.path)) continue;
      paths.add(normalizeRefPath(toText(ref.path)));
    }
  };
  for (const source of sources) {
    if (!source) continue;
    for (const key of WALKTHROUGH_ITEM_KEYS) {
      for (const item of asRecords(source[key])) add(item.refs);
    }
    const architecture = source.architecture;
    if (isRecord(architecture)) {
      for (const node of asRecords(architecture.nodes)) add(node.refs);
    }
  }
  // Relative paths that leave the repository cannot name a revision's file.
  return [...paths].filter(
    (path) => path !== '' && !/(^|\/)\.\.(\/|$)/.test(path)
  );
}

function planLayers(
  plan: JsonObject,
  previous: JsonObject | undefined,
  carried: ReadonlyMap<string, string> | undefined,
  notes: CompileNotes
): PlannedLayer[] {
  const previousLayers = new Map<unknown, JsonObject>(
    asRecords(previous?.primaryLayers).map((layer) => [layer.id, layer])
  );
  const previousSublayers = new Map<unknown, JsonObject>();
  for (const layer of previousLayers.values()) {
    for (const sublayer of asRecords(layer.sublayers)) {
      previousSublayers.set(sublayer.id, sublayer);
    }
  }
  const layersIn = [...asArray(plan.layers)];
  const removed = new Set(asArray(plan.removeLayers));
  const listed = new Set(layersIn.filter(isRecord).map((layer) => layer.id));
  if (previous) {
    // Previous layers the plan leaves out but that still own carried lines
    // stay, after the listed ones.
    const owners = new Set(carried?.values() ?? []);
    for (const [id, layer] of previousLayers) {
      if (listed.has(id) || removed.has(id)) continue;
      const ownsLines =
        owners.has(toText(id)) ||
        asRecords(layer.sublayers).some((sublayer) =>
          owners.has(toText(sublayer.id))
        );
      if (ownsLines) {
        layersIn.push({ id, keep: true });
        notes.autoKeptLayers += 1;
      }
    }
  }
  const used = new Set<string>();
  // A previous section keeps its ID as written, which carried lines name.
  const sectionId = (
    value: unknown,
    fallback: unknown,
    previousIds: ReadonlyMap<unknown, unknown>
  ): string => {
    const id = toText(value);
    if (previousIds.has(value) && !used.has(id)) {
      used.add(id);
      return id;
    }
    return uniqueId(firstValue(value, fallback), used, LIMITS.sectionId);
  };
  const layers: PlannedLayer[] = [];
  for (const layer of layersIn) {
    if (!isRecord(layer)) continue;
    const kept = hasValue(layer.keep)
      ? previousLayers.get(layer.id)
      : undefined;
    const keptSublayers = asRecords(kept?.sublayers).map((sublayer) => ({
      id: sublayer.id,
      name: sublayer.name,
      keep: true,
    }));
    const name = firstValue(layer.name, kept?.name, layer.id, 'Section');
    const planned: PlannedLayer = {
      id: sectionId(layer.id, name, previousLayers),
      name: truncate(name, LIMITS.sectionName),
      summary: truncate(
        firstValue(layer.summary, kept?.summary, name),
        LIMITS.layerSummary
      ),
      claims: normalizeClaims(firstValue(layer.claims, layer.segments)),
      sublayers: [],
    };
    let sublayersIn: unknown = layer.sublayers;
    if (
      (sublayersIn === undefined || sublayersIn === null) &&
      keptSublayers.length > 0
    ) {
      sublayersIn = keptSublayers;
    } else if (keptSublayers.length > 0 && Array.isArray(sublayersIn)) {
      const have = new Set(
        sublayersIn.filter(isRecord).map((sublayer) => sublayer.id)
      );
      sublayersIn = [
        ...sublayersIn,
        ...keptSublayers.filter((sublayer) => !have.has(sublayer.id)),
      ];
    }
    for (const sublayer of asArray(sublayersIn)) {
      if (!isRecord(sublayer)) continue;
      const keptName = hasValue(sublayer.keep)
        ? previousSublayers.get(sublayer.id)?.name
        : undefined;
      const sublayerName = firstValue(
        sublayer.name,
        keptName,
        sublayer.id,
        'Part'
      );
      planned.sublayers.push({
        id: sectionId(sublayer.id, sublayerName, previousSublayers),
        name: truncate(sublayerName, LIMITS.sectionName),
        claims: normalizeClaims(firstValue(sublayer.claims, sublayer.segments)),
      });
    }
    layers.push(planned);
  }
  return layers;
}

function nearestLeafForFile(
  file: InventoryFile,
  owner: ReadonlyMap<string, string>,
  universe: CoverageUniverse,
  leaves: readonly PlannedLeaf[],
  layers: readonly PlannedLayer[]
): string | undefined {
  const isTest = file.cat === FileCategory.Test;
  const directory = parentPath(file.path);
  const scores = new Map<string, number>();
  const seen = new Set<string>();
  for (const [unit, leaf] of owner) {
    const { fileId } = parseUnitKey(unit);
    const pair = `${fileId}|${leaf}`;
    if (seen.has(pair)) continue;
    seen.add(pair);
    const other = universe.byId.get(fileId);
    if (!other || (other.cat === FileCategory.Test) !== isTest) continue;
    const score = commonPrefixLength(parentPath(other.path), directory);
    scores.set(leaf, Math.max(scores.get(leaf) ?? -1, score));
  }
  let best: string | undefined;
  let bestScore = -1;
  for (const [leaf, score] of scores) {
    if (score > bestScore) {
      best = leaf;
      bestScore = score;
    }
  }
  if (best !== undefined) return best;
  if (isTest) {
    const tests = layers.find((layer) => layer.name.toLowerCase() === 'tests');
    if (tests) return tests.sublayers[0]?.id ?? tests.id;
  }
  return leaves[0]?.id;
}

/**
 * Gives every changed line an owner: the leaf that claims it, a carried
 * owner, or for lines nobody placed, the owner of the rest of their block,
 * the nearest owned block in the file, or the closest leaf by directory.
 */
function assignLines(
  layers: readonly PlannedLayer[],
  universe: CoverageUniverse,
  carried: ReadonlyMap<string, string> | undefined,
  notes: CompileNotes
): { owner: Map<string, string>; leaves: PlannedLeaf[] } {
  const leaves = layers.flatMap((layer) =>
    layer.sublayers.length > 0 ? layer.sublayers : [layer]
  );
  const leafIds = new Set(leaves.map((leaf) => leaf.id));
  const owner = new Map<string, string>();
  for (const leaf of leaves) {
    for (const claim of leaf.claims) {
      for (const unit of expandClaim(universe, claim, notes.claimErrors)) {
        const current = owner.get(unit);
        if (current !== undefined) {
          if (current !== leaf.id) notes.conflicts += 1;
          continue;
        }
        owner.set(unit, leaf.id);
      }
    }
  }
  // A parent's own claims go to the sublayer already owning most of that
  // file, else its first sublayer.
  const fileCounts = new Map<string, Map<string, number>>();
  const countOwner = (unit: string, leaf: string) => {
    const { fileId } = parseUnitKey(unit);
    const counts = fileCounts.get(fileId) ?? new Map<string, number>();
    counts.set(leaf, (counts.get(leaf) ?? 0) + 1);
    fileCounts.set(fileId, counts);
  };
  for (const [unit, leaf] of owner) countOwner(unit, leaf);
  for (const layer of layers) {
    if (layer.sublayers.length === 0 || layer.claims.length === 0) continue;
    const sublayerIds = new Set(layer.sublayers.map((sublayer) => sublayer.id));
    for (const claim of layer.claims) {
      for (const unit of expandClaim(universe, claim, notes.claimErrors)) {
        if (owner.has(unit)) continue;
        let chosen = layer.sublayers[0]?.id;
        let best = 0;
        for (const [leaf, count] of fileCounts.get(parseUnitKey(unit).fileId) ??
          []) {
          if (sublayerIds.has(leaf) && count > best) {
            chosen = leaf;
            best = count;
          }
        }
        if (chosen === undefined) continue;
        owner.set(unit, chosen);
        countOwner(unit, chosen);
      }
    }
  }
  for (const [unit, leaf] of carried ?? []) {
    if (!owner.has(unit) && leafIds.has(leaf)) {
      owner.set(unit, leaf);
      notes.carriedLines += 1;
    }
  }
  const missing = universe.inventory.flatMap((file) =>
    universe.fileUnits(file).filter((unit) => !owner.has(unit))
  );
  if (missing.length === 0 || leaves.length === 0) return { owner, leaves };
  notes.autoAssignedLines = missing.filter(
    (unit) => parseUnitKey(unit).side !== CoverageSide.Header
  ).length;
  const missingSet = new Set(missing);
  for (const file of universe.inventory) {
    if (!universe.fileUnits(file).some((unit) => missingSet.has(unit))) {
      continue;
    }
    const blocks = file.headerOnly
      ? [universe.fileUnits(file)]
      : file.blocks.map((block) => universe.blockUnits(file, block));
    const blockOwners = blocks.map((units) =>
      mostCommon(
        units.flatMap((unit) => {
          const leaf = owner.get(unit);
          return leaf === undefined ? [] : [leaf];
        })
      )
    );
    // Once a block of the file takes the nearest leaf, the file's own lines
    // make that leaf the nearest for its other blocks too.
    let nearest: string | undefined;
    for (const [index, units] of blocks.entries()) {
      if (units.every((unit) => owner.has(unit))) continue;
      let chosen = blockOwners[index];
      for (
        let distance = 1;
        chosen === undefined && distance < blocks.length;
        distance += 1
      ) {
        chosen = blockOwners[index - distance] ?? blockOwners[index + distance];
      }
      if (chosen === undefined) {
        nearest ??= nearestLeafForFile(file, owner, universe, leaves, layers);
        chosen = nearest;
      }
      notes.autoAssignedBlocks += 1;
      if (chosen === undefined) continue;
      for (const unit of units) {
        if (!owner.has(unit)) owner.set(unit, chosen);
      }
    }
  }
  return { owner, leaves };
}

/** Each leaf's segments: whole files it owns alone, else runs of its lines. */
function segmentsByLeaf(
  owner: ReadonlyMap<string, string>,
  leaves: readonly PlannedLeaf[],
  universe: CoverageUniverse
): Map<string, JsonObject[]> {
  const segments = new Map<string, JsonObject[]>(
    leaves.map((leaf) => [leaf.id, []])
  );
  for (const file of universe.inventory) {
    const owners = new Set(
      universe.fileUnits(file).map((unit) => owner.get(unit))
    );
    if (owners.size === 1) {
      const [only] = owners;
      if (only !== undefined) segments.get(only)?.push({ path: file.path });
      continue;
    }
    for (const leaf of leaves) {
      if (!owners.has(leaf.id)) continue;
      const leafSegments = segments.get(leaf.id) ?? [];
      for (const side of [CoverageSide.Old, CoverageSide.New] as const) {
        let run: [number, number] | undefined;
        const flush = () => {
          if (run) {
            leafSegments.push({
              path: file.path,
              side,
              startLine: run[0],
              endLine: run[1],
            });
          }
          run = undefined;
        };
        for (const line of universe.lines(file.id, side)) {
          if (owner.get(unitKey(file.id, side, line)) === leaf.id) {
            if (run) run[1] = line;
            else run = [line, line];
          } else {
            flush();
          }
        }
        flush();
      }
    }
  }
  return segments;
}

/**
 * Compiles a model's plan (sections with claims, plus insights) into a
 * manifest with exact segments. In an update, `carried` gives each
 * unchanged line its previous owner and `refMap` moves refs kept from the
 * previous walkthrough.
 */
export async function compilePlan({
  plan,
  universe,
  files,
  prUrl,
  baseSha,
  headSha,
  previous,
  carried,
  refMap,
}: {
  plan: JsonObject;
  universe: CoverageUniverse;
  files: RevisionFiles;
  prUrl: string;
  baseSha: string;
  headSha: string;
  previous?: JsonObject;
  carried?: ReadonlyMap<string, string>;
  refMap?: RefMap;
}): Promise<CompiledManifest> {
  const notes: CompileNotes = {
    claimErrors: [],
    conflicts: 0,
    carriedLines: 0,
    autoAssignedLines: 0,
    autoAssignedBlocks: 0,
    autoKeptLayers: 0,
    flattened: 0,
    emptyLayersDropped: 0,
    keptItems: 0,
    droppedItems: 0,
    droppedArchitecture: false,
    archNodesToContext: 0,
    archGroupsMerged: false,
    refs: { refsIn: 0, refsFixed: 0, refsDropped: 0 },
  };
  const layers = planLayers(plan, previous, carried, notes);
  const { owner, leaves } = assignLines(layers, universe, carried, notes);
  const segments = segmentsByLeaf(owner, leaves, universe);
  let primary: JsonObject[] = [];
  for (const layer of layers) {
    const head = { id: layer.id, name: layer.name, summary: layer.summary };
    if (layer.sublayers.length > 0) {
      const sublayers = layer.sublayers.flatMap((sublayer) => {
        const owned = segments.get(sublayer.id) ?? [];
        return owned.length > 0
          ? [{ id: sublayer.id, name: sublayer.name, segments: owned }]
          : [];
      });
      const [only] = sublayers;
      if (sublayers.length >= 2) primary.push({ ...head, sublayers });
      else if (only) {
        primary.push({ ...head, segments: only.segments });
        notes.flattened += 1;
      }
      continue;
    }
    const owned = segments.get(layer.id) ?? [];
    if (owned.length > 0) primary.push({ ...head, segments: owned });
    else notes.emptyLayersDropped += 1;
  }
  const isTests = (layer: JsonObject) =>
    ['tests', 'test'].includes(toText(layer.name).trim().toLowerCase()) ||
    layer.id === 'tests';
  primary = [
    ...primary.filter((layer) => !isTests(layer)),
    ...primary.filter(isTests),
  ];
  const fixer = new RefFixer(files, universe.inventory);
  const written = refPaths([plan, previous]);
  // Refs from the previous walkthrough also read the paths they move to.
  const paths = refMap
    ? [
        ...new Set(
          written.flatMap((path) => [
            path,
            refMap(path, CoverageSide.New).path,
            refMap(path, CoverageSide.Old).path,
          ])
        ),
      ]
    : written;
  await files.load(paths);
  await files.load(
    paths
      .filter(
        (path) =>
          !files.has(CoverageSide.Old, path) &&
          !files.has(CoverageSide.New, path)
      )
      .flatMap((path) => fixer.candidatePaths(path))
  );
  const insights = normalizeInsights(plan, previous, fixer, notes, refMap);
  notes.refs = fixer.stats;
  let overview = plan.overview;
  if (overview === 'keep') overview = previous?.overview;
  return {
    manifest: {
      prUrl,
      baseSha,
      headSha,
      ...(hasValue(overview)
        ? { overview: truncate(overview, LIMITS.overview) }
        : {}),
      ...insights,
      primaryLayers: primary.slice(0, LIMITS.primaryLayers),
    },
    notes,
  };
}

const INSIGHT_FIELD =
  /^(productChanges|internalChanges|architecture\.nodes)\[(\d+)\](?:\.refs(?:\[(\d+)\])?)?$/;

/**
 * Drops the refs and items the validator's insight issues name; a named
 * architecture node becomes context instead, as does one left without
 * refs, and a diagram left with no changed node is dropped. Returns
 * whether it changed anything.
 */
export function applyInsightIssues(
  manifest: JsonObject,
  issues: readonly unknown[]
): boolean {
  let changed = false;
  const droppedItems = new Set<JsonObject>();
  const droppedRefs = new Set<unknown>();
  for (const issue of issues) {
    if (!isRecord(issue)) continue;
    const match = INSIGHT_FIELD.exec(toText(issue.field));
    if (!match) continue;
    const [, key = '', index = '0', refIndex] = match;
    const architecture = manifest.architecture;
    const collection =
      key === 'architecture.nodes'
        ? isRecord(architecture)
          ? architecture.nodes
          : undefined
        : manifest[key];
    const item = asArray(collection)[Number(index)];
    if (!isRecord(item)) continue;
    const refs = asArray(item.refs);
    if (refIndex !== undefined) {
      if (Number(refIndex) < refs.length) {
        droppedRefs.add(refs[Number(refIndex)]);
        changed = true;
      }
    } else {
      if (key === 'architecture.nodes') item.change = CONTEXT;
      else droppedItems.add(item);
      changed = true;
    }
  }
  for (const key of WALKTHROUGH_ITEM_KEYS) {
    if (!hasValue(manifest[key])) continue;
    const kept: JsonObject[] = [];
    for (const item of asRecords(manifest[key])) {
      item.refs = asArray(item.refs).filter((ref) => !droppedRefs.has(ref));
      if (droppedItems.has(item) || !hasValue(item.refs)) continue;
      kept.push(item);
    }
    manifest[key] = kept;
  }
  const architecture = manifest.architecture;
  if (isRecord(architecture)) {
    const nodes = asRecords(architecture.nodes);
    for (const node of nodes) {
      if ('refs' in node) {
        node.refs = asArray(node.refs).filter((ref) => !droppedRefs.has(ref));
        if (!hasValue(node.refs)) delete node.refs;
      }
      // The schema needs a changed node to cite code; an external one may
      // stand outside the repository.
      if (node.kind !== EXTERNAL && !hasValue(node.refs)) {
        node.change = CONTEXT;
      }
    }
    if (nodes.every((node) => node.change === CONTEXT)) {
      delete manifest.architecture;
    }
  }
  return changed;
}

const LABEL_FIELD = /^architecture\.nodes\[(\d+)\]\.label$/;

/** The architecture nodes that label warnings name, with their messages. */
export function flaggedLabels(
  nodes: readonly PullRequestArchitectureNode[],
  warnings: readonly PullRequestWalkthroughInsightIssue[]
): FlaggedLabel[] {
  return warnings.flatMap(({ field, message }) => {
    const index = LABEL_FIELD.exec(field)?.[1];
    const node = index === undefined ? undefined : nodes[Number(index)];
    return node ? [{ id: node.id, label: node.label, problem: message }] : [];
  });
}

/**
 * Gives the architecture nodes in `ids` the labels `answer` maps their IDs
 * to under `labels`, fitted to the label limit, with members a family
 * label lists in parentheses as the node's members. Returns whether it
 * renamed any.
 */
export function applyLabelRenames(
  manifest: JsonObject,
  answer: unknown,
  ids: ReadonlySet<string>
): boolean {
  const { architecture } = manifest;
  if (!isRecord(answer) || !isRecord(answer.labels)) return false;
  if (!isRecord(architecture)) return false;
  const { labels } = answer;
  let changed = false;
  for (const node of asRecords(architecture.nodes)) {
    const id = toText(node.id);
    const renamed = labels[id];
    if (!ids.has(id) || typeof renamed !== 'string') continue;
    const { label, members } = fitNames(renamed, node.members);
    if (label === '' || label === node.label) continue;
    node.label = label;
    if (members) node.members = members;
    changed = true;
  }
  return changed;
}

/** A paragraph that opens with a bold label and a colon. */
const OVERVIEW_POINT = /^\*\*[^*\n]+(?::\*\*|\*\*:)/;

/**
 * Whether an overview has the shape its rules give: a summary paragraph,
 * then at least one labeled point.
 */
export function hasOverviewPoints(overview: string): boolean {
  const [summary = '', ...rest] = overview.trim().split(/\n\s*\n/);
  return (
    summary !== '' &&
    !OVERVIEW_POINT.test(summary) &&
    rest.some((paragraph) => OVERVIEW_POINT.test(paragraph.trim()))
  );
}

/**
 * Gives the manifest the overview `answer` holds under `overview`, cut to
 * the overview limit, when it has labeled points. Returns whether it did.
 */
export function applyOverview(manifest: JsonObject, answer: unknown): boolean {
  if (!isRecord(answer) || typeof answer.overview !== 'string') return false;
  const overview = truncate(answer.overview.trim(), LIMITS.overview);
  if (!hasOverviewPoints(overview)) return false;
  manifest.overview = overview;
  return true;
}
