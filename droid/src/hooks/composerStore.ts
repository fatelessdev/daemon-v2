import { useState, useSyncExternalStore, type SetStateAction } from 'react';

import type { TextRange } from '@/components/chat/types';
import type {
  ComposerDraft,
  ComposerState,
  ComposerStore,
  NewComposerDraft,
  PasteLabelRange,
  SentComposerText,
} from '@/hooks/types';
import type { ChatDraftAttachments } from '@/types/types';
import {
  buildChatDraftAttachments,
  createEmptyChatDraftAttachments,
  hasChatDraftAttachments,
} from '@/utils/chatDraftAttachments';
import { TAG_WORD_CHAR } from '@/utils/constants';
import { readTags, tagScanContext } from '@/utils/extractTaggedFiles';

const clampCursor = (cursor: number, text: string) =>
  Math.max(0, Math.min(cursor, text.length));

export function emptyComposerDraft(): NewComposerDraft {
  return {
    text: '',
    cursor: 0,
    pastes: new Map(),
    attachments: createEmptyChatDraftAttachments(),
    isBashMode: false,
  };
}

/** No text but whitespace, and no attachments. */
export function isComposerDraftEmpty(draft: ComposerDraft): boolean {
  return (
    draft.text.trim() === '' && !hasChatDraftAttachments(draft.attachments)
  );
}

// Every write path normalizes here, so callers can pass attachments as they
// have them.
const normalizeAttachments = ({
  images,
  files,
}: ChatDraftAttachments): ChatDraftAttachments =>
  buildChatDraftAttachments({ images, files });

const resolveAttachments = (
  previous: ChatDraftAttachments,
  value: SetStateAction<ChatDraftAttachments>
): ChatDraftAttachments => {
  const next = typeof value === 'function' ? value(previous) : value;
  return next === previous ? previous : normalizeAttachments(next);
};

// Shared by every composer: drafts move between them, a Workstream tab's into
// a conversation's, and keep their ids.
let nextId = 1;

export function createComposerStore(
  initial: Partial<NewComposerDraft> = {}
): ComposerStore {
  const withId = (draft: NewComposerDraft, id = nextId++): ComposerDraft => ({
    ...draft,
    id,
    cursor: clampCursor(draft.cursor, draft.text),
    attachments: normalizeAttachments(draft.attachments),
  });
  const emptyDraft = () => withId(emptyComposerDraft());

  const text = initial.text ?? '';
  let state: ComposerState = {
    active: withId({
      text,
      cursor: initial.cursor ?? text.length,
      pastes: initial.pastes ?? new Map(),
      attachments: initial.attachments ?? createEmptyChatDraftAttachments(),
      isBashMode: initial.isBashMode ?? false,
    }),
    shelf: [],
  };
  const listeners = new Set<() => void>();
  // One per attachment load still in flight, under the id of the draft it
  // lands on; a renamed draft takes its loads along.
  const loadHolds = new Set<{ id: number }>();
  // Run once the draft they are under has no load left and is back in the
  // composer or on its shelf; renamed like holds.
  const afterLoads = new Set<{ id: number; run: () => void }>();
  // Draft id -> the id it went by next
  const renewed = new Map<number, number>();
  // Sent drafts that will not come back, whose updates are not kept
  const retired = new Set<number>();
  // Parked draft id -> the one parked below it when it left the shelf empty
  const parkedBelow = new Map<number, number>();
  // What pulled prompts alone have left in the composer's draft since
  // something else last emptied it
  let pulled: Pick<ComposerDraft, 'id' | 'text' | 'attachments'> | undefined;
  // Compared by image id: loading a draft back rebuilds its images, keeping
  // their ids and its files.
  const onlyPulled = (draft: ComposerDraft) => {
    const { images, files } = draft.attachments;
    return (
      pulled?.id === draft.id &&
      pulled.text === draft.text &&
      pulled.attachments.files === files &&
      pulled.attachments.images.length === images.length &&
      pulled.attachments.images.every(
        (image, index) => image.id === images[index]?.id
      )
    );
  };
  // A send empties its draft before renewing it, so the session a prompt
  // came back from is noted as the draft empties, kept by the sent id at the
  // renewal, and given back with the draft if the send fails.
  let emptiedHandBack: { id: number; from: string } | undefined;
  const sentHandBacks = new Map<number, string>();
  const withSentHandBack = <
    T extends NewComposerDraft & { readonly id?: number },
  >(
    draft: T
  ): T => {
    const from =
      draft.id === undefined ? undefined : sentHandBacks.get(draft.id);
    if (draft.id === undefined || from === undefined) return draft;
    sentHandBacks.delete(draft.id);
    return { handedBackFrom: from, ...draft };
  };
  // Draft id -> updates waiting for a draft with that id to be back
  const waiting = new Map<
    number,
    ((draft: ComposerDraft) => ComposerDraft)[]
  >();
  const holds = (id: number) =>
    state.active.id === id || state.shelf.some((draft) => draft.id === id);
  const isLoading = (id: number) => {
    for (const hold of loadHolds) if (hold.id === id) return true;
    return false;
  };
  const hasContent = (draft: ComposerDraft) =>
    !isComposerDraftEmpty(draft) || isLoading(draft.id);

  const commit = (next: ComposerState) => {
    state = next;
    for (const listener of Array.from(listeners)) {
      listener();
    }
  };

  const write = (draft: ComposerDraft) => {
    const previous = state.active;
    if (isComposerDraftEmpty(draft)) {
      if (!onlyPulled(draft)) pulled = undefined;
      if (draft.handedBackFrom !== undefined) {
        emptiedHandBack = { id: draft.id, from: draft.handedBackFrom };
      }
    } else {
      emptiedHandBack = undefined;
    }
    const next = {
      ...draft,
      cursor: clampCursor(draft.cursor, draft.text),
      ...(draft.handedBackFrom !== undefined &&
        isComposerDraftEmpty(draft) && { handedBackFrom: undefined }),
    };
    if (
      next.id === previous.id &&
      next.text === previous.text &&
      next.cursor === previous.cursor &&
      next.pastes === previous.pastes &&
      next.attachments === previous.attachments &&
      next.isBashMode === previous.isBashMode
    ) {
      return;
    }
    commit({ ...state, active: next });
  };

  const updateDraftOf = (
    id: number,
    update: (draft: ComposerDraft) => ComposerDraft
  ): boolean => {
    if (state.active.id === id) {
      write({ ...update(state.active), id });
      return true;
    }
    const index = state.shelf.findIndex((draft) => draft.id === id);
    if (index === -1) {
      return false;
    }
    const parked = state.shelf[index];
    const updated = update(parked);
    if (updated !== parked) {
      const next = { ...updated, id };
      const below = state.shelf[index - 1];
      if (!hasContent(next) && below) parkedBelow.set(id, below.id);
      commit({
        ...state,
        shelf: hasContent(next)
          ? state.shelf.with(index, next)
          : state.shelf.toSpliced(index, 1),
      });
    }
    return true;
  };

  const updateDraftWhenHeld = (
    id: number,
    update: (draft: ComposerDraft) => ComposerDraft
  ) => {
    if (!updateDraftOf(id, update) && !retired.has(id)) {
      waiting.set(id, [...(waiting.get(id) ?? []), update]);
    }
  };

  // The composer's draft goes by `to` from now on, and so do its loads.
  const renameActive = (to: number) => {
    const from = state.active.id;
    renewed.set(from, to);
    for (const hold of loadHolds) if (hold.id === from) hold.id = to;
    for (const after of afterLoads) if (after.id === from) after.id = to;
  };

  // A parked draft with neither content nor a load was parked only for a load
  // that brought nothing: it leaves, and what waited on it runs as if it had
  // stayed.
  const settle = (removed: ReadonlySet<number> = new Set()) => {
    const dropped = new Set(removed);
    state.shelf.forEach((draft, index) => {
      if (hasContent(draft)) return;
      dropped.add(draft.id);
      const below = state.shelf[index - 1];
      if (below) parkedBelow.set(draft.id, below.id);
    });
    if (dropped.size > 0) {
      commit({
        ...state,
        shelf: state.shelf.filter(({ id }) => !dropped.has(id)),
      });
    }
    // Picked before any runs: a callback may move the draft the next one
    // waited on, which must still run.
    const ready = Array.from(afterLoads).filter(
      ({ id }) => dropped.has(id) || (holds(id) && !isLoading(id))
    );
    for (const after of ready) {
      if (afterLoads.delete(after)) after.run();
    }
  };

  // Called wherever a draft can come back to the composer: applies its
  // waiting updates and runs what waited for its loads, including on parked
  // drafts those updates emptied and removed.
  const applyWaiting = () => {
    const removed = new Set<number>();
    for (const [id, updates] of waiting) {
      if (!holds(id)) continue;
      waiting.delete(id);
      for (const update of updates) updateDraftOf(id, update);
      if (!holds(id)) removed.add(id);
    }
    settle(removed);
  };

  return {
    getState: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setText: (nextText, cursor) => {
      write({
        ...state.active,
        text: nextText,
        cursor: cursor ?? state.active.cursor,
      });
    },
    setCursor: (cursor) => {
      write({ ...state.active, cursor });
    },
    setPastes: (value) => {
      const pastes =
        typeof value === 'function' ? value(state.active.pastes) : value;
      write({ ...state.active, pastes });
    },
    setAttachments: (value) => {
      write({
        ...state.active,
        attachments: resolveAttachments(state.active.attachments, value),
      });
    },
    setBashMode: (isBashMode) => {
      write({ ...state.active, isBashMode });
    },
    hasContent: () => hasContent(state.active),
    updateDraftOf,
    updatePulled: (id, update) => {
      updateDraftWhenHeld(id, (draft) => {
        const next = update(draft);
        if (
          draft.id === state.active.id &&
          (isComposerDraftEmpty(draft) || onlyPulled(draft))
        ) {
          pulled = { id, text: next.text, attachments: next.attachments };
        }
        return next;
      });
    },
    holdsOnlyPulled: () => onlyPulled(state.active),
    setAttachmentsOf: (id, value) =>
      updateDraftOf(id, (draft) => {
        const attachments = resolveAttachments(draft.attachments, value);
        return attachments === draft.attachments
          ? draft
          : { ...draft, attachments };
      }),
    renew: () => {
      // A draft sent with images still holds them here, so it has not
      // emptied and still names the session it came back from.
      const from =
        emptiedHandBack?.id === state.active.id
          ? emptiedHandBack.from
          : state.active.handedBackFrom;
      if (from !== undefined) sentHandBacks.set(state.active.id, from);
      emptiedHandBack = undefined;
      const id = nextId++;
      renameActive(id);
      commit({
        ...state,
        active: { ...state.active, id, handedBackFrom: undefined },
      });
    },
    restoreUnsent: (draft) => {
      if (!isComposerDraftEmpty(state.active)) return false;
      renameActive(draft.id);
      commit({ ...state, active: withId(withSentHandBack(draft), draft.id) });
      applyWaiting();
      return true;
    },
    retire: (id) => {
      retired.add(id);
      waiting.delete(id);
      sentHandBacks.delete(id);
    },
    liveIdOf: (id) => {
      let live = id;
      const seen = new Set<number>();
      while (!holds(live) && !seen.has(live)) {
        seen.add(live);
        const next = renewed.get(live);
        if (next === undefined) break;
        live = next;
      }
      return live;
    },
    parkedInPlaceOf: (id) => {
      const parkedIds = new Set(state.shelf.map((draft) => draft.id));
      let parked: number | undefined = id;
      const seen = new Set<number>();
      while (parked !== undefined && !parkedIds.has(parked)) {
        if (seen.has(parked)) return undefined;
        seen.add(parked);
        parked = parkedBelow.get(parked);
      }
      return parked;
    },
    load: (saved) => {
      commit({
        active: saved ? withId(saved.active, saved.active.id) : emptyDraft(),
        shelf: saved?.shelf ?? [],
      });
      applyWaiting();
    },
    holdForLoad: (id) => {
      const hold = { id };
      loadHolds.add(hold);
      return () => {
        if (!loadHolds.delete(hold) || isLoading(hold.id)) {
          return;
        }
        settle();
      };
    },
    whenLoaded: (id, run) => {
      if (isLoading(id)) afterLoads.add({ id, run });
    },
    park: () => {
      if (!hasContent(state.active)) {
        return false;
      }
      commit({
        active: emptyDraft(),
        shelf: [...state.shelf, state.active],
      });
      return true;
    },
    setAside: () => {
      const saved = state;
      if (!hasContent(saved.active) && saved.shelf.length === 0) {
        return undefined;
      }
      commit({ active: emptyDraft(), shelf: [] });
      return saved;
    },
    putBack: (saved) => {
      const occupant = state.active;
      const takesComposer = hasContent(saved.active);
      commit({
        active: takesComposer ? saved.active : occupant,
        shelf: [
          ...saved.shelf,
          ...state.shelf,
          ...(takesComposer && hasContent(occupant) ? [occupant] : []),
        ],
      });
      // An emptied draft leaves; what waited on it waits on the composer's.
      for (const after of afterLoads) {
        if (!takesComposer && after.id === saved.active.id)
          after.id = occupant.id;
      }
      applyWaiting();
    },
    unpark: () => {
      const parked = state.shelf.at(-1);
      if (!parked || hasContent(state.active)) {
        return undefined;
      }
      commit({ active: parked, shelf: state.shelf.slice(0, -1) });
      return parked;
    },
    present: (draft) => {
      const parksOccupant = hasContent(state.active);
      commit({
        active: withId(withSentHandBack(draft), draft.id),
        shelf: parksOccupant ? [...state.shelf, state.active] : state.shelf,
      });
      applyWaiting();
      return parksOccupant;
    },
  };
}

/**
 * The store a composer runs on: `store` when its parent owns the draft,
 * otherwise one of its own, created once from `seed`. Picked on mount and
 * kept for the composer's lifetime; its handlers hold on to it.
 */
export function useComposerStore(
  store: ComposerStore | undefined,
  seed: () => Partial<NewComposerDraft>
): ComposerStore {
  const [composerStore] = useState(() => store ?? createComposerStore(seed()));
  return composerStore;
}

/**
 * Re-renders when the selected part of the draft changes. `select` must
 * return a field or a primitive derived from it, never a new object.
 */
export function useComposerDraftField<T>(
  store: ComposerStore,
  select: (draft: ComposerDraft) => T
): T {
  const getSnapshot = () => select(store.getState().active);
  return useSyncExternalStore(store.subscribe, getSnapshot, getSnapshot);
}

export function selectComposerText(draft: ComposerDraft): string {
  return draft.text;
}

export function selectComposerCursor(draft: ComposerDraft): number {
  return draft.cursor;
}

export function selectComposerPastes(
  draft: ComposerDraft
): ReadonlyMap<string, string> {
  return draft.pastes;
}

/**
 * `text` with each paste label, leftmost first, replaced by `pasteText` of
 * its paste and the text so far. Label text inside a paste stays.
 */
function spliceComposerPastes(
  text: string,
  pastes: ReadonlyMap<string, string>,
  pasteText: (label: string, paste: string, before: string) => string
): SentComposerText {
  const labels: PasteLabelRange[] = [];
  let sent = '';
  let from = 0;
  for (;;) {
    let next: { start: number; label: string; paste: string } | undefined;
    for (const [label, paste] of pastes) {
      const start = text.indexOf(label, from);
      if (
        start !== -1 &&
        (!next ||
          start < next.start ||
          (start === next.start && label.length > next.label.length))
      ) {
        next = { start, label, paste };
      }
    }
    if (!next) return { draft: text, text: sent + text.slice(from), labels };
    sent += text.slice(from, next.start);
    const spliced = pasteText(next.label, next.paste, sent);
    labels.push({
      start: next.start,
      end: next.start + next.label.length,
      sentStart: sent.length,
      sentEnd: sent.length + spliced.length,
    });
    sent += spliced;
    from = next.start + next.label.length;
  }
}

/** `text` as submission sends it: each paste label replaced by its paste. */
export function expandComposerPastes(
  text: string,
  pastes: ReadonlyMap<string, string>
): SentComposerText {
  return spliceComposerPastes(text, pastes, (_label, paste) => paste);
}

const WHITESPACE = /\s/;

/** Where a cut may start or end: just after a match of `char`, when `accepts`. */
interface CutEdge {
  char: RegExp;
  accepts: (index: number) => boolean;
}

/**
 * The widest span of `paste` between two `edge` indices that the tag scan
 * reads no tag across, as `[start, end]`, or `[0, 0]` when there is none.
 * Edges are found by native search: the first from the start, and the last
 * in windows that double back from the end.
 */
function widestCut(
  paste: string,
  reads: readonly { start: number; end: number }[],
  edge: CutEdge
): [number, number] {
  const readAcross = (index: number) => {
    let low = 0;
    let high = reads.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (reads[middle].start < index) low = middle + 1;
      else high = middle;
    }
    const read = reads[low - 1];
    return read && read.end >= index ? read : undefined;
  };
  function* cuts(low: number, high: number) {
    const part = paste.slice(low, high);
    const pattern = new RegExp(edge.char.source, 'g');
    while (pattern.exec(part)) {
      const index = low + pattern.lastIndex;
      const read = readAcross(index);
      // No index up to the read's end is a cut, so skip past it.
      if (read) pattern.lastIndex = read.end - low;
      else if (edge.accepts(index)) yield index;
    }
  }
  const [start] = cuts(0, paste.length);
  if (start === undefined) return [0, 0];
  for (
    let high = paste.length, width = 1024, low = high;
    high > start;
    high = low, width *= 2
  ) {
    low = Math.max(start, high - width);
    let end = start;
    for (const index of cuts(low, high)) end = index;
    if (end > start) return [start, end];
  }
  return [0, 0];
}

/**
 * `paste` without a middle that no scan of the draft around it can tell
 * apart, where the tag scan entering the paste after `context` (see
 * {@link tagScanContext}) reads no tag across either end. Both ends follow
 * whitespace past the paste's first word, or a `/` inside a word, or a word
 * character inside the paste's first word, unless the word it belongs to
 * starts with `/` (`inSlashWord`). So the scan meets the same kind of character
 * before the rest and reads the same tags. The whitespace-bounded scans
 * (skills, the mention at the cursor, the leading command) see the same
 * words beside a whitespace cut, a word with a `/` inside across a slash
 * cut, and a word that does not start with `/` across a word cut, and none
 * of those names a skill or command; tags and words inside a paste are
 * never shown.
 */
function condensePaste(
  paste: string,
  context: string,
  inSlashWord: boolean
): string {
  const reads = readTags(context + paste).map(({ start, end }) => ({
    start: start - context.length,
    end: end - context.length,
  }));
  const firstWordEnd = paste.search(/\S\s/) + 2;
  const firstSpace = paste.search(/\s/);
  const [start, end] = [
    widestCut(paste, reads, {
      char: WHITESPACE,
      accepts: (index) => index >= firstWordEnd,
    }),
    widestCut(paste, reads, {
      char: /\//,
      accepts: (index) => index >= 2 && !WHITESPACE.test(paste[index - 2]),
    }),
    inSlashWord
      ? [0, 0]
      : widestCut(
          firstSpace === -1 ? paste : paste.slice(0, firstSpace),
          reads,
          { char: TAG_WORD_CHAR, accepts: () => true }
        ),
  ].reduce((wider, cut) =>
    cut[1] - cut[0] > wider[1] - wider[0] ? cut : wider
  );
  return paste.slice(0, start) + paste.slice(end);
}

/** Whether the word `paste` starts, or continues from `before`, starts with `/`. */
function startsSlashWord(before: string, paste: string): boolean {
  let start = before.length;
  while (start > 0 && !WHITESPACE.test(before[start - 1])) start -= 1;
  return (before[start] ?? paste[0]) === '/';
}

const condensedPastes = new WeakMap<
  ReadonlyMap<string, string>,
  Map<string, string>
>();

/**
 * `text` as the composer scans it, which reads like the sent text outside
 * every paste: each paste condensed to the parts that can change how the
 * draft around it reads. A paste is fixed once made, so each is condensed
 * once per way the scan can enter it, not on every edit.
 */
export function condenseComposerPastes(
  text: string,
  pastes: ReadonlyMap<string, string>
): SentComposerText {
  const memo = condensedPastes.get(pastes) ?? new Map<string, string>();
  condensedPastes.set(pastes, memo);
  return spliceComposerPastes(text, pastes, (label, paste, before) => {
    const context = tagScanContext(before);
    const inSlashWord = startsSlashWord(before, paste);
    const key = `${context}\n${inSlashWord}\n${label}`;
    let result = memo.get(key);
    if (result === undefined) {
      result = condensePaste(paste, context, inSlashWord);
      memo.set(key, result);
    }
    return result;
  });
}

/** The sent-text index of a draft index, or `undefined` inside a label. */
export function toSentIndex(
  { labels }: SentComposerText,
  index: number
): number | undefined {
  let shift = 0;
  for (const label of labels) {
    if (index <= label.start) break;
    if (index < label.end) return undefined;
    shift = label.sentEnd - label.end;
  }
  return index + shift;
}

/**
 * The draft range that shows a sent range. A bound strictly inside a paste
 * moves to its label's outer edge, so no range cuts a label, and a range
 * within one paste has none.
 */
export function toDraftRange(
  { labels }: SentComposerText,
  { start, end }: TextRange
): TextRange | undefined {
  let draftStart = start;
  let draftEnd = end;
  for (const label of labels) {
    const shift = label.sentEnd - label.end;
    if (start >= label.sentEnd) draftStart = start - shift;
    else if (start > label.sentStart) draftStart = label.end;
    if (end >= label.sentEnd) draftEnd = end - shift;
    else if (end > label.sentStart) draftEnd = label.start;
  }
  return draftStart < draftEnd
    ? { start: draftStart, end: draftEnd }
    : undefined;
}

export function selectComposerAttachments(
  draft: ComposerDraft
): ChatDraftAttachments {
  return draft.attachments;
}

export function selectComposerTextEmpty(draft: ComposerDraft): boolean {
  return draft.text === '';
}

export function selectComposerBashMode(draft: ComposerDraft): boolean {
  return draft.isBashMode;
}
