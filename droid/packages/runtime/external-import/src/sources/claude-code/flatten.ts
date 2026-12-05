import { isRecord } from '@factory/utils/json';

import { FlatMessageKind, TipChoice } from './enums';
import { truthy } from './parse';
import { blocksOf, hasBlock, isBoundary, messageOf, Transcript } from './tree';

import type {
  FlatMessage,
  Flattened,
  FoundResult,
  SourceRow,
  TreeRow,
} from './types';

function timestampOf(row: TreeRow): string | undefined {
  const ts = row.data.timestamp;
  return typeof ts === 'string' ? ts : undefined;
}

function isSynthetic(row: TreeRow): boolean {
  return (
    messageOf(row).model === '<synthetic>' || truthy(row.data.isApiErrorMessage)
  );
}

function queuedPrompt(row: TreeRow): Record<string, unknown>[] | undefined {
  const attachment = row.data.attachment;
  if (!isRecord(attachment) || attachment.type !== 'queued_command') {
    return undefined;
  }
  const mode = 'commandMode' in attachment ? attachment.commandMode : 'prompt';
  if (mode !== 'prompt') return undefined;
  const prompt = attachment.prompt;
  if (typeof prompt === 'string') return [{ type: 'text', text: prompt }];
  if (Array.isArray(prompt)) return prompt.filter(isRecord);
  return undefined;
}

/**
 * Flattening steps 0 to 6 for a file's main side: the tip, the walk, and
 * the messages in emission order, before the row mapping. Differs from the
 * reference script on purpose in three shapes no sample has: a boundary on
 * the walked chain gives a marker even with no summary row under it, a
 * compaction summary never gives a message of its own, and a row that mixes
 * results with other blocks gives its other blocks as a user message.
 */
export function flattenTranscript(
  rows: readonly SourceRow[],
  options: { ignoreExplicit?: boolean } = {}
): Flattened {
  const transcript = new Transcript(rows, false, options);
  const tip = transcript.tip();
  const stats = { orphanResults: 0 };
  if (tip.tip === undefined) return { tip, chain: [], messages: [], stats };
  const chain = transcript.walk(tip.tip);
  const onChain = new Set(chain.map((row) => row.uuid));
  // An explicit checkpoint cuts everything written under it, results too; a
  // result of a parallel call on a sibling branch is still recovered.
  const belowCut =
    tip.choice === TipChoice.CheckpointExplicit
      ? transcript.belowTest(tip.tip)
      : undefined;

  // Every assistant response and every tool result on this side of the file.
  const byMessageId = new Map<unknown, TreeRow[]>();
  const results = new Map<string, FoundResult>();
  const compactSummaries = new Map<string, TreeRow>();
  const bypassed = new Map<string, TreeRow[]>();
  for (const row of transcript.byUuid.values()) {
    if (
      row.type === 'user' &&
      truthy(row.data.isCompactSummary) &&
      row.parent !== null &&
      !compactSummaries.has(row.parent)
    ) {
      compactSummaries.set(row.parent, row);
    }
    if (!transcript.onSide(row)) continue;
    if (row.type === 'assistant') {
      const id = messageOf(row).id;
      const mid = truthy(id) ? id : `row:${row.uuid}`;
      const group = byMessageId.get(mid);
      if (group) group.push(row);
      else byMessageId.set(mid, [row]);
    } else if (row.type === 'user') {
      for (const block of blocksOf(row)) {
        const callId = block.tool_use_id;
        if (block.type !== 'tool_result' || typeof callId !== 'string')
          continue;
        if (belowCut?.(row.uuid)) continue;
        const current = results.get(callId);
        if (
          current === undefined ||
          (!onChain.has(current.row.uuid) && onChain.has(row.uuid))
        ) {
          results.set(callId, { callId, row, block });
        }
      }
    }
    const logicalParent = row.data.logicalParentUuid;
    if (
      isBoundary(row) &&
      !onChain.has(row.uuid) &&
      typeof logicalParent === 'string' &&
      onChain.has(logicalParent)
    ) {
      const list = bypassed.get(logicalParent);
      if (list) list.push(row);
      else bypassed.set(logicalParent, [row]);
    }
  }

  const messages: FlatMessage[] = [];
  const emitted = new Set<unknown>();
  const answered = new Set<unknown>();
  const marker = (boundary: TreeRow, timestamp: string | undefined): void => {
    messages.push({
      kind: FlatMessageKind.Marker,
      uuid: boundary.uuid,
      blocks: [],
      rows: [boundary],
      timestamp,
    });
  };

  for (const row of chain) {
    if (row.type === 'assistant' && !isSynthetic(row)) {
      const id = messageOf(row).id;
      const mid = truthy(id) ? id : `row:${row.uuid}`;
      if (!emitted.has(mid)) {
        emitted.add(mid);
        const group = byMessageId.get(mid) ?? [row];
        const blocks: Record<string, unknown>[] = [];
        const seenCalls = new Set<unknown>();
        for (const part of group) {
          for (const block of blocksOf(part)) {
            if (block.type === 'tool_use') {
              if (seenCalls.has(block.id)) continue;
              seenCalls.add(block.id);
            }
            blocks.push(block);
          }
        }
        const first = group[0]!;
        messages.push({
          kind: FlatMessageKind.Assistant,
          uuid: first.uuid,
          blocks,
          rows: group,
          timestamp: timestampOf(first),
        });
        const calls = blocks
          .filter((block) => block.type === 'tool_use')
          .map((block) => block.id);
        if (calls.length > 0) {
          const found: FoundResult[] = [];
          let latest = '';
          for (const callId of calls) {
            const hit =
              typeof callId === 'string' ? results.get(callId) : undefined;
            if (hit === undefined) continue;
            found.push(hit);
            answered.add(callId);
            const ts = timestampOf(hit.row) ?? '';
            if (ts > latest) latest = ts;
          }
          messages.push({
            kind: FlatMessageKind.Result,
            uuid: first.uuid,
            blocks: [],
            rows: found.map((hit) => hit.row),
            timestamp: latest === '' ? timestampOf(group.at(-1)!) : latest,
            callIds: calls,
            results: found,
          });
        }
      }
    } else if (row.type === 'user') {
      if (hasBlock(row, 'tool_result')) {
        const rest: Record<string, unknown>[] = [];
        for (const block of blocksOf(row)) {
          if (block.type !== 'tool_result') rest.push(block);
          else if (!answered.has(block.tool_use_id)) stats.orphanResults++;
        }
        if (rest.length > 0 && row.data.isMeta !== true) {
          messages.push({
            kind: FlatMessageKind.User,
            uuid: row.uuid,
            blocks: rest,
            rows: [row],
            timestamp: timestampOf(row),
            remainder: true,
          });
        }
      } else if (
        !truthy(row.data.isCompactSummary) &&
        !truthy(row.data.isMeta)
      ) {
        messages.push({
          kind: FlatMessageKind.User,
          uuid: row.uuid,
          blocks: blocksOf(row),
          rows: [row],
          timestamp: timestampOf(row),
        });
      }
    } else if (row.type === 'attachment') {
      const prompt = queuedPrompt(row);
      if (prompt) {
        messages.push({
          kind: FlatMessageKind.Queued,
          uuid: row.uuid,
          blocks: prompt,
          rows: [row],
          timestamp: timestampOf(row),
        });
      }
    } else if (isBoundary(row)) {
      marker(row, timestampOf(row));
    }
    for (const boundary of bypassed.get(row.uuid) ?? []) {
      const summary = compactSummaries.get(boundary.uuid);
      marker(boundary, summary ? timestampOf(summary) : timestampOf(boundary));
    }
  }

  return { tip, chain, messages, stats };
}

/** The adapter's message key (section 5.7 form). */
export function messageKey(message: FlatMessage): string {
  switch (message.kind) {
    case FlatMessageKind.Result:
      return `${message.uuid}:result`;
    case FlatMessageKind.Marker:
      return `${message.uuid}:marker`;
    default:
      return message.uuid;
  }
}
