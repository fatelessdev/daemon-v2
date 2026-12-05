import { isRecord } from '@factory/utils/json';

import { CHAIN_ROW_TYPES } from './constants';
import { TipChoice } from './enums';
import { truthy } from './parse';

import type { SourceRow, TipResult, TreeRow } from './types';

// Flattening steps 1 to 3 of the Claude Code rule. Where the plan text and
// the reference flattening script differ in these steps, the script is
// right, so this follows it line by line.

export function messageOf(row: TreeRow | SourceRow): Record<string, unknown> {
  const message = row.data.message;
  return isRecord(message) ? message : {};
}

/** A row's content blocks; a string content is one text block. */
export function blocksOf(row: TreeRow | SourceRow): Record<string, unknown>[] {
  const content = messageOf(row).content;
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  if (Array.isArray(content)) return content.filter(isRecord);
  return [];
}

export function hasBlock(row: TreeRow, kind: string): boolean {
  return blocksOf(row).some((block) => block.type === kind);
}

export function isBoundary(row: TreeRow): boolean {
  return row.type === 'system' && row.data.subtype === 'compact_boundary';
}

function isSnapshot(row: TreeRow): boolean {
  return row.type === 'system' && row.data.subtype === 'file_snapshot';
}

function isForkBriefing(row: TreeRow): boolean {
  const attachment = row.data.attachment;
  return (
    row.type === 'attachment' &&
    isRecord(attachment) &&
    attachment.type === 'fork_briefing'
  );
}

/** Rows a checkpoint is read through: attachments, most system rows, meta user rows. */
function isPassThrough(row: TreeRow): boolean {
  if (row.type === 'attachment') return true;
  if (row.type === 'system') return row.data.subtype !== 'compact_boundary';
  return (
    row.type === 'user' &&
    row.data.isMeta === true &&
    !hasBlock(row, 'tool_result')
  );
}

/** Whether a row belongs to the response with message id `mid`. */
function inBatch(row: TreeRow, mid: unknown): boolean {
  switch (row.type) {
    case 'assistant':
      return mid !== undefined && mid !== null && messageOf(row).id === mid;
    case 'user':
      return row.data.isMeta === true || hasBlock(row, 'tool_result');
    case 'attachment':
      return true;
    case 'system':
      return row.data.subtype !== 'compact_boundary';
    default:
      return false;
  }
}

function callIds(row: TreeRow): unknown[] {
  if (row.type !== 'assistant') return [];
  return blocksOf(row)
    .filter((block) => block.type === 'tool_use')
    .map((block) => block.id);
}

function resultIds(row: TreeRow): unknown[] {
  if (row.type !== 'user') return [];
  return blocksOf(row)
    .filter((block) => block.type === 'tool_result')
    .map((block) => block.tool_use_id);
}

function parentOf(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

/** The tree of one file's chain rows, seen from one side. */
export class Transcript {
  readonly rows: readonly SourceRow[];

  readonly side: boolean;

  /** uuid to row; a repeated uuid keeps its first position and the latest content. */
  readonly byUuid = new Map<string, TreeRow>();

  private readonly ignoreExplicit: boolean;

  constructor(
    rows: readonly SourceRow[],
    side: boolean,
    options: { ignoreExplicit?: boolean } = {}
  ) {
    this.rows = rows;
    this.side = side;
    this.ignoreExplicit = options.ignoreExplicit === true;
    // A row may name a progress row written later in the file, so every
    // progress link is known before any parent is bridged.
    const progressParent = new Map<string, string | null>();
    for (const { data } of rows) {
      if (data.type === 'progress' && typeof data.uuid === 'string') {
        progressParent.set(data.uuid, parentOf(data.parentUuid));
      }
    }
    const bridged = new Map<string, string | null>();
    const bridge = (parent: string | null): string | null => {
      const path: string[] = [];
      const onPath = new Set<string>();
      let current = parent;
      while (current !== null && progressParent.has(current)) {
        const known = bridged.get(current);
        if (known !== undefined) {
          current = known;
          break;
        }
        if (onPath.has(current)) {
          current = null;
          break;
        }
        path.push(current);
        onPath.add(current);
        current = progressParent.get(current) ?? null;
      }
      for (const entry of path) bridged.set(entry, current);
      return current;
    };
    const dropped = new Map<string, string | null>();
    for (const { line, data } of rows) {
      const type = data.type;
      const uuid = data.uuid;
      if (typeof type !== 'string' || !CHAIN_ROW_TYPES.has(type)) continue;
      if (typeof uuid !== 'string') continue;
      if (type === 'progress') continue;
      const parent = bridge(parentOf(data.parentUuid));
      if (
        (type === 'user' || type === 'assistant') &&
        !isRecord(data.message)
      ) {
        dropped.set(uuid, parent);
        continue;
      }
      this.byUuid.set(uuid, { uuid, parent, type, line, data });
    }
    if (dropped.size === 0) return;
    for (const row of this.byUuid.values()) {
      let parent = row.parent;
      const seen = new Set<string>();
      while (
        parent !== null &&
        !this.byUuid.has(parent) &&
        dropped.has(parent) &&
        !seen.has(parent)
      ) {
        seen.add(parent);
        parent = dropped.get(parent)!;
      }
      if (parent !== row.parent) {
        this.byUuid.set(row.uuid, { ...row, parent });
      }
    }
  }

  onSide(row: TreeRow): boolean {
    return truthy(row.data.isSidechain) === this.side;
  }

  /** Whether a row can end the active branch: own side, and not snapshot or briefing metadata. */
  private countsForTip(row: TreeRow): boolean {
    return this.onSide(row) && !isSnapshot(row) && !isForkBriefing(row);
  }

  private row(uuid: unknown): TreeRow | undefined {
    return typeof uuid === 'string' ? this.byUuid.get(uuid) : undefined;
  }

  /** Rows above `row` that belong to the same tool batch. */
  private sameMessageAbove(row: TreeRow, mid: unknown): TreeRow[] {
    const out: TreeRow[] = [];
    const seen = new Set([row.uuid]);
    let current = this.row(row.parent);
    while (current && !seen.has(current.uuid) && inBatch(current, mid)) {
      seen.add(current.uuid);
      out.push(current);
      current = this.row(current.parent);
    }
    return out;
  }

  /**
   * Whether row `e` continues the conversation that checkpoint `c` names:
   * `c` is an ancestor of `e`, or, with `throughBatch`, `e` runs through
   * another call of the parallel tool batch `c` belongs to.
   */
  descends(e: string, c: string, throughBatch: boolean): boolean {
    let y: TreeRow | undefined;
    let answered: unknown[] = [];
    let byAttachment = false;
    if (throughBatch) {
      const seen = new Set<string>();
      let below: TreeRow | undefined;
      let head = this.row(c);
      while (head && isPassThrough(head) && !seen.has(head.uuid)) {
        seen.add(head.uuid);
        below = head;
        head = this.row(head.parent);
      }
      if (head && head.type === 'user' && hasBlock(head, 'tool_result')) {
        answered = resultIds(head);
        y = this.row(head.parent);
      } else if (below) {
        const attachment =
          below.type === 'attachment' ? below.data.attachment : undefined;
        const toolUseId = isRecord(attachment)
          ? attachment.toolUseID
          : undefined;
        const mid =
          head && head.type === 'assistant' ? messageOf(head).id : undefined;
        if (head && truthy(mid) && typeof toolUseId === 'string') {
          y = [head, ...this.sameMessageAbove(head, mid)].find((row) =>
            callIds(row).includes(toolUseId)
          );
        }
        answered = y && typeof toolUseId === 'string' ? [toolUseId] : [];
        byAttachment = answered.length > 0;
      } else {
        y = head;
      }
    }
    const calls = y ? callIds(y) : [];
    const mid =
      y && y.type === 'assistant' && calls.length > 0
        ? messageOf(y).id
        : undefined;
    const above = new Set(
      y && truthy(mid)
        ? this.sameMessageAbove(y, mid).map((row) => row.uuid)
        : []
    );
    const seen = new Set<string>();
    let child: TreeRow | undefined;
    let inRun = false;
    let current: string | null = e;
    while (current !== null && current !== '' && !seen.has(current)) {
      if (current === c) return true;
      seen.add(current);
      const row = this.byUuid.get(current);
      if (y && truthy(mid) && row) {
        if (inRun && row.uuid === y.uuid) return true;
        if (
          row.type === 'assistant' &&
          row.uuid !== y.uuid &&
          messageOf(row).id === mid &&
          hasBlock(row, 'tool_use')
        ) {
          if (above.has(row.uuid)) return true;
          inRun = true;
        } else if (!inBatch(row, mid)) {
          inRun = false;
        }
      }
      if (
        y &&
        row &&
        row.uuid === y.uuid &&
        child &&
        answered.some((id) => calls.includes(id)) &&
        resultIds(child).some(
          (id) =>
            calls.includes(id) &&
            (byAttachment ? calls.length > 1 : !answered.includes(id))
        )
      ) {
        return true;
      }
      child = row;
      current = row ? row.parent : null;
    }
    return false;
  }

  /** Flattening step 2: the row the active branch ends on. */
  tip(): TipResult {
    let lastRow: string | undefined;
    let newest: string | undefined;
    let newestTs = '';
    let checkpoint: unknown;
    let explicitCurrent = false;
    let everExplicit = false;
    let cleared = false;
    let everCheckpoint = false;
    for (const { data } of this.rows) {
      const type = data.type;
      const row = this.row(data.uuid);
      if (
        typeof type === 'string' &&
        CHAIN_ROW_TYPES.has(type) &&
        type !== 'progress' &&
        row
      ) {
        if (this.countsForTip(row)) {
          lastRow = row.uuid;
          explicitCurrent = false;
          cleared = false;
          const ts = row.data.timestamp;
          if (typeof ts === 'string' && ts > newestTs) {
            newest = row.uuid;
            newestTs = ts;
          }
        }
        if (isBoundary(row)) {
          checkpoint = undefined;
          explicitCurrent = false;
          everExplicit = false;
        }
      } else if (type === 'last-prompt') {
        const hasKey = 'leafUuid' in data;
        if (hasKey) everCheckpoint = true;
        const leaf = data.leafUuid;
        const explicit = !this.ignoreExplicit && data.explicit === true;
        if (truthy(leaf)) {
          explicitCurrent =
            explicit || (explicitCurrent && leaf === checkpoint);
          everExplicit = explicit || (everExplicit && leaf === checkpoint);
          checkpoint = leaf;
          cleared = false;
        } else if (hasKey && leaf === null && explicit) {
          cleared = true;
          checkpoint = undefined;
          explicitCurrent = false;
          everExplicit = false;
        }
      }
    }
    // A checkpoint on the other side names another conversation of the file.
    const named = this.row(checkpoint);
    const c = named && this.onSide(named) ? named : undefined;
    const base = {
      checkpoint: cleared || !c ? undefined : c.uuid,
      lastRow,
      explicit: explicitCurrent,
    };
    if (cleared) {
      return { ...base, tip: undefined, choice: TipChoice.ClearedToEmpty };
    }
    if (c) {
      if (explicitCurrent) {
        return { ...base, tip: c.uuid, choice: TipChoice.CheckpointExplicit };
      }
      if (
        lastRow !== undefined &&
        lastRow !== c.uuid &&
        this.descends(lastRow, c.uuid, !everExplicit)
      ) {
        return { ...base, tip: lastRow, choice: TipChoice.LastRow };
      }
      return { ...base, tip: c.uuid, choice: TipChoice.Checkpoint };
    }
    if (lastRow === undefined) {
      return { ...base, tip: undefined, choice: TipChoice.NoRows };
    }
    if (!everCheckpoint && newest !== undefined && newest !== lastRow) {
      const best = this.newestDescendant(lastRow);
      return {
        ...base,
        tip: best,
        choice:
          best === lastRow ? TipChoice.LastRow : TipChoice.NewestDescendant,
      };
    }
    return { ...base, tip: lastRow, choice: TipChoice.LastRow };
  }

  /**
   * Whether a row is `e` or lies below it, memoised across calls of the
   * returned test.
   */
  belowTest(e: string): (uuid: string) => boolean {
    const below = new Map<string, boolean>();
    return (uuid: string): boolean => {
      const path: string[] = [];
      const onPath = new Set<string>();
      let current: TreeRow | undefined = this.byUuid.get(uuid);
      let result = false;
      while (current && !onPath.has(current.uuid)) {
        if (current.uuid === e) {
          result = true;
          break;
        }
        const known = below.get(current.uuid);
        if (known !== undefined) {
          result = known;
          break;
        }
        path.push(current.uuid);
        onPath.add(current.uuid);
        current = this.row(current.parent);
      }
      for (const entry of path) below.set(entry, result);
      return result;
    };
  }

  /** The own-side row with the latest time among the rows below `e`, else `e`. */
  private newestDescendant(e: string): string {
    const isBelow = this.belowTest(e);
    let best = e;
    let bestTs = '';
    for (const row of this.byUuid.values()) {
      const ts = row.data.timestamp;
      if (
        this.countsForTip(row) &&
        row.uuid !== e &&
        typeof ts === 'string' &&
        ts >= bestTs &&
        isBelow(row.uuid)
      ) {
        best = row.uuid;
        bestTs = ts;
      }
    }
    return best;
  }

  /**
   * Flattening step 3: parent links from the tip to the root, oldest first,
   * continuing at a compaction boundary's `logicalParentUuid`.
   */
  walk(tip: string): TreeRow[] {
    const out: TreeRow[] = [];
    const seen = new Set<string>();
    let current = this.byUuid.get(tip);
    while (current && !seen.has(current.uuid)) {
      seen.add(current.uuid);
      out.push(current);
      const parent = this.row(current.parent);
      if (parent) {
        current = parent;
      } else if (isBoundary(current)) {
        current = this.row(current.data.logicalParentUuid);
      } else {
        current = undefined;
      }
    }
    return out.reverse();
  }
}
