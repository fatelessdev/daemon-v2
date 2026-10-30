import type { FactoryDroidMessage } from './types';

type Sequenced = Pick<FactoryDroidMessage, 'seq'>;

function effectiveSeqs(
  messages: readonly Sequenced[],
  previousSeq: number
): number[] {
  let previousEffectiveSeq = previousSeq;
  return messages.map((message) => {
    previousEffectiveSeq = message.seq ?? previousEffectiveSeq + 1;
    return previousEffectiveSeq;
  });
}

/**
 * Materializes every message's effective `seq`: its stamped value, or the
 * previous effective seq + 1. This is the same value the JSONL writer would
 * have stamped, so applying it to a whole transcript read (or to a suffix,
 * given the effective seq of the row before it) makes rows persisted before
 * the field existed indistinguishable from stamped ones. Every reader that
 * hands transcript rows to a client store or the cloud applies it, so
 * partial reads of one transcript merge in file order.
 */
export function withEffectiveSeq<T extends Sequenced>(
  messages: readonly T[],
  previousSeq = -1
): T[] {
  const seqs = effectiveSeqs(messages, previousSeq);
  return messages.map((message, index) =>
    message.seq === undefined ? { ...message, seq: seqs[index]! } : message
  );
}

/**
 * Sorts transcript messages into canonical presentation order: ascending
 * `seq`, with seq-less messages ordering by where the caller placed them.
 *
 * `seq` is stamped once at the daemon's JSONL persistence boundary and
 * backfilled by transcript readers through {@link withEffectiveSeq}; it is
 * the only signal presentation order consults. Messages still without one
 * (unconfirmed optimistic rows, legacy cloud documents) inherit
 * `previous effectiveSeq + 1`, so a stable sort keeps them exactly where the
 * input put them: after the persisted chain when a merge appends unconfirmed
 * rows last. No wall-clock time and no parent graph participate.
 */
export function sortMessagesBySeq<T extends Sequenced>(
  messages: readonly T[]
): T[] {
  const seqs = effectiveSeqs(messages, -1);
  // File reads and in-order deliveries arrive sorted; one O(n) pass skips
  // the sort and its per-element allocations on that dominant path.
  if (seqs.every((seq, index) => index === 0 || seq >= seqs[index - 1]!)) {
    return messages.slice();
  }
  return messages
    .map((message, index) => ({ message, effectiveSeq: seqs[index]! }))
    .sort((left, right) => left.effectiveSeq - right.effectiveSeq)
    .map((entry) => entry.message);
}
