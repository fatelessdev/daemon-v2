import { isRecord } from '@factory/utils/json';

import type { Carry } from '@/entrypoints/pull-request/generate/carry';
import { WALKTHROUGH_ITEM_KEYS } from '@/entrypoints/pull-request/generate/constants';
import type {
  JsonObject,
  UpdateReview,
} from '@/entrypoints/pull-request/generate/types';
import {
  asArray,
  asRecords,
  firstValue,
  hasValue,
  toText,
} from '@/entrypoints/pull-request/generate/utils';

const ITEM_TEXT_KEYS = ['title', 'before', 'after', 'summary', 'whyItMatters'];

/** A plan's item list with `"keep"` expanded to keep every previous item. */
function planItems(
  plan: JsonObject,
  key: string,
  previous: JsonObject
): unknown[] {
  const items = plan[key];
  if (items === 'keep') {
    return asRecords(previous[key]).map((item) => ({
      id: item.id,
      keep: true,
    }));
  }
  return asArray(items);
}

/**
 * Flagged previous sections and items that the plan keeps with their
 * previous text, as prompt lines.
 */
function staleKept(
  plan: JsonObject,
  previous: JsonObject,
  carry: Carry
): string[] {
  const { sections, items: flaggedItems } = carry.flaggedIds;
  const listed = new Map<unknown, JsonObject>(
    asRecords(plan.layers).map((layer) => [layer.id, layer])
  );
  const removed = new Set(asArray(plan.removeLayers));
  const owners = new Set(carry.carried.values());
  const lines: string[] = [];
  for (const layer of asRecords(previous.primaryLayers)) {
    const id = toText(layer.id);
    if (!sections.has(id) || removed.has(layer.id)) continue;
    const planned = listed.get(layer.id);
    const sublayerIds = asRecords(layer.sublayers).map((sublayer) =>
      toText(sublayer.id)
    );
    const leaves = sublayerIds.length > 0 ? sublayerIds : [id];
    const keptByOmission =
      planned === undefined && leaves.some((leaf) => owners.has(leaf));
    const keptVerbatim =
      planned !== undefined &&
      hasValue(planned.keep) &&
      !hasValue(planned.summary) &&
      !hasValue(planned.name);
    if (keptByOmission || keptVerbatim) {
      lines.push(
        `- section [${id}] "${toText(layer.name)}": ${toText(layer.summary)}`
      );
    }
  }
  for (const key of WALKTHROUGH_ITEM_KEYS) {
    const previousItems = new Map<unknown, JsonObject>(
      asRecords(previous[key]).map((item) => [item.id, item])
    );
    for (const item of planItems(plan, key, previous)) {
      if (!isRecord(item) || !flaggedItems.has(toText(item.id))) continue;
      const onlyKeeps = Object.keys(item).every((field) =>
        ['id', 'keep', 'refs'].includes(field)
      );
      if (!hasValue(item.keep) || !onlyKeeps) continue;
      const before = previousItems.get(item.id) ?? {};
      const text = ITEM_TEXT_KEYS.filter((field) => hasValue(before[field]))
        .map((field) => `${field}: ${toText(before[field])}`)
        .join(' | ');
      lines.push(`- ${key} item [${toText(item.id)}]: ${text}`);
    }
  }
  return lines;
}

/**
 * What an update review asks about: flagged entries the plan kept
 * verbatim, and product changes it adds beside ones it carried over.
 */
export function reviewUpdate(
  plan: JsonObject,
  previous: JsonObject,
  carry: Carry
): UpdateReview {
  const stale = staleKept(plan, previous, carry);
  const previousChanges = new Map<unknown, JsonObject>(
    asRecords(previous.productChanges).map((item) => [item.id, item])
  );
  const items = planItems(plan, 'productChanges', previous).filter(isRecord);
  const added = items.filter((item) => !previousChanges.has(item.id));
  const kept = items.filter((item) => previousChanges.has(item.id));
  const line = (item: JsonObject) =>
    `- [${toText(item.id)}] ${toText(
      firstValue(item.title, previousChanges.get(item.id)?.title, item.id)
    )}`;
  const reviewAdded = added.length > 0 && kept.length > 0;
  return {
    stale,
    added: reviewAdded ? added.map(line) : [],
    kept: reviewAdded ? kept.map(line) : [],
    droppable: reviewAdded ? added.map((item) => toText(item.id)) : [],
  };
}

/**
 * The plan with the review's rewritten sections and items in place and
 * the product changes it dropped removed, and how many entries changed.
 */
export function mergeReview(
  plan: JsonObject,
  review: unknown,
  previous: JsonObject,
  droppable: readonly string[]
): { plan: JsonObject; changed: number } {
  const fix = isRecord(review) ? review : {};
  const merged: JsonObject = structuredClone(plan);
  const layers = Array.isArray(merged.layers) ? merged.layers : [];
  merged.layers = layers;
  const byId = new Map<unknown, JsonObject>(
    layers.filter(isRecord).map((layer) => [layer.id, layer])
  );
  let changed = 0;
  for (const rewrite of asRecords(fix.layers)) {
    if (!hasValue(rewrite.id) || !hasValue(rewrite.summary)) continue;
    let layer = byId.get(rewrite.id);
    if (!layer) {
      layer = { id: rewrite.id, keep: true };
      layers.push(layer);
      byId.set(rewrite.id, layer);
    }
    layer.summary = rewrite.summary;
    if (hasValue(rewrite.name)) layer.name = rewrite.name;
    changed += 1;
  }
  for (const itemKey of WALKTHROUGH_ITEM_KEYS) {
    const rewrites = new Map<unknown, JsonObject>(
      asRecords(fix[itemKey])
        .filter((item) => hasValue(item.id))
        .map((item) => [item.id, item])
    );
    if (rewrites.size === 0) continue;
    const items: unknown[] = [];
    for (const item of planItems(merged, itemKey, previous)) {
      const rewrite = isRecord(item) ? rewrites.get(item.id) : undefined;
      if (!isRecord(item) || !rewrite) {
        items.push(item);
        continue;
      }
      changed += 1;
      // A rewrite that leaves out refs or other fields keeps the plan's.
      const { keep: _keep, ...fields } = rewrite;
      items.push({ ...item, ...fields, id: item.id, keep: true });
    }
    merged[itemKey] = items;
  }
  const dropIds = new Set(
    asArray(fix.drop).filter(
      (id): id is string => typeof id === 'string' && droppable.includes(id)
    )
  );
  if (dropIds.size > 0 && Array.isArray(merged.productChanges)) {
    merged.productChanges = merged.productChanges.filter(
      (item) => !(isRecord(item) && dropIds.has(toText(item.id)))
    );
    changed += dropIds.size;
  }
  return { plan: merged, changed };
}
