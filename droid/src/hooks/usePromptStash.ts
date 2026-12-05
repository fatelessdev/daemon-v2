import { useCallback, useMemo, useRef, useState } from 'react';

import { isComposerDraftEmpty } from '@/hooks/composerStore';
import type { ComposerStore, PromptStashController } from '@/hooks/types';
import { useMountEffect } from '@/hooks/useMountEffect';
import { getI18n } from '@/i18n';
import { getSettingsService } from '@/services/SettingsService';

const NOTICE_DURATION_MS = 5000;
const TIP_MIN_DRAFT_LENGTH = 20;

interface UsePromptStashParams {
  composerStore: ComposerStore;
}

/** A send's stash, waiting for that send to settle before it comes back. */
interface PendingRestore {
  parkedId: number;
  /** Set while only a pulled prompt in the composer stands in the way */
  retry?: () => void;
  /** Set once a pulled prompt is seen in the composer, until it empties */
  pulled?: boolean;
}

interface RestoreWatch {
  pending: Set<PendingRestore>;
  unsubscribe: () => void;
}

// Kept by store, not by composer: a store outlives the composer showing it
// (a Workstream Control tab's comes back with the tab), and so do its
// waiting restores. One listener serves them all, so sends whose
// conversation is away add none, and it goes with the last of them.
const restoreWatches = new WeakMap<ComposerStore, RestoreWatch>();

function finishRestore(store: ComposerStore, pending: PendingRestore): void {
  const watch = restoreWatches.get(store);
  if (!watch?.pending.delete(pending) || watch.pending.size > 0) return;
  watch.unsubscribe();
  restoreWatches.delete(store);
}

// Text in the composer while a stash waits on this conversation's shelf
// means the user moved on: it stays parked. A pulled prompt is not typing
// until the user changes it. Once the composer is empty again, the restore
// goes on only if taking the pull back emptied it, as when the queue refuses
// the pull; sending or deleting the prompt ends it.
function watchRestore(store: ComposerStore, pending: PendingRestore): void {
  const existing = restoreWatches.get(store);
  if (existing) {
    existing.pending.add(pending);
    return;
  }
  const watch: RestoreWatch = { pending: new Set([pending]), unsubscribe() {} };
  restoreWatches.set(store, watch);
  watch.unsubscribe = store.subscribe(() => {
    const empty = isComposerDraftEmpty(store.getState().active);
    const onlyPulled = store.holdsOnlyPulled();
    if (!empty && onlyPulled) {
      for (const waiting of watch.pending) {
        if (store.parkedInPlaceOf(waiting.parkedId) !== undefined) {
          waiting.pulled = true;
        }
      }
      return;
    }
    for (const waiting of watch.pending) {
      if (store.parkedInPlaceOf(waiting.parkedId) === undefined) continue;
      if (!empty || ((waiting.retry || waiting.pulled) && !onlyPulled)) {
        finishRestore(store, waiting);
        continue;
      }
      waiting.pulled = false;
      const { retry } = waiting;
      waiting.retry = undefined;
      retry?.();
    }
  });
}

/**
 * Ctrl+S parks drafts on the composer store's shelf. This hook owns the
 * rules for moving them, the footer notice about them, and whether this
 * session has offered the tip yet.
 */
export function usePromptStash({ composerStore }: UsePromptStashParams): {
  promptStash: PromptStashController;
  notice: string | null;
} {
  const tipShownRef = useRef(false);
  const [notice, setNotice] = useState<string | null>(null);
  const noticeTimerRef = useRef<NodeJS.Timeout | undefined>(undefined);
  useMountEffect(() => () => clearTimeout(noticeTimerRef.current));

  const showNotice = useCallback((next: string | null): void => {
    clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = undefined;
    setNotice(next);
    if (next === null) {
      return;
    }
    noticeTimerRef.current = setTimeout(() => {
      noticeTimerRef.current = undefined;
      setNotice(null);
    }, NOTICE_DURATION_MS);
    noticeTimerRef.current.unref?.();
  }, []);

  const promptStash = useMemo<PromptStashController>(() => {
    const announceParked = () => {
      showNotice(getI18n().t('common:chatInput.draftStashed'));
    };
    // A blank draft parked only for a paste still loading leaves the shelf
    // if the paste brings nothing, so it is announced once the paste keeps it.
    const announceParkedOnceKept = () => {
      const parked = composerStore.getState().shelf.at(-1);
      if (!parked || !isComposerDraftEmpty(parked)) {
        announceParked();
        return;
      }
      composerStore.whenLoaded(parked.id, () => {
        if (composerStore.getState().shelf.some(({ id }) => id === parked.id)) {
          announceParked();
        }
      });
    };
    const unpark = (announce: boolean): boolean => {
      if (!composerStore.unpark()) {
        return false;
      }
      showNotice(
        announce ? getI18n().t('common:chatInput.draftRestored') : null
      );
      return true;
    };
    return {
      toggle: () => {
        if (unpark(false)) {
          return true;
        }
        if (!composerStore.park()) {
          return false;
        }
        const settings = getSettingsService();
        if (!settings.getHasUsedPromptStash()) {
          settings.setHasUsedPromptStash(true);
        }
        announceParked();
        return true;
      },
      startSend: () => {
        // A paste still loading, parked with Ctrl+S, is not the stash unless
        // it lands with text; the restore waits for it.
        const parked = composerStore.getState().shelf;
        const stashIndex = parked.findLastIndex(
          (draft) => !isComposerDraftEmpty(draft)
        );
        const parkedId = (parked[stashIndex] ?? parked.at(-1))?.id;
        // One of these that lands with text is the stash instead.
        const loadingAbove = new Set(
          parked.slice(stashIndex + 1).map(({ id }) => id)
        );
        return () => {
          if (parkedId === undefined) return;
          const pending: PendingRestore = { parkedId };
          const stop = () => finishRestore(composerStore, pending);
          watchRestore(composerStore, pending);
          // Only pastes still loading may stand in the way, in the composer
          // or parked above the stash (Ctrl+S during the paste); one more try
          // once the one in the way lands.
          const restore = () => {
            if (!restoreWatches.get(composerStore)?.pending.has(pending))
              return;
            const { active, shelf } = composerStore.getState();
            // A refused pull taken back out of the stash leaves the draft
            // below it as the stash.
            const stashId =
              shelf.findLast(
                (draft) =>
                  loadingAbove.has(draft.id) && !isComposerDraftEmpty(draft)
              )?.id ?? composerStore.parkedInPlaceOf(parkedId);
            const stash = shelf.findIndex(({ id }) => id === stashId);
            const above = shelf.slice(stash + 1);
            if (stash === -1 || !above.every(isComposerDraftEmpty)) {
              stop();
              return;
            }
            if (!isComposerDraftEmpty(active)) {
              if (composerStore.holdsOnlyPulled()) pending.retry = restore;
              else stop();
              return;
            }
            // An empty draft on the shelf is parked only for a paste, and is
            // the stash once that lands with text.
            const top = above.at(-1) ?? shelf[stash];
            if (isComposerDraftEmpty(top))
              composerStore.whenLoaded(top.id, restore);
            else if (unpark(true)) stop();
            else composerStore.whenLoaded(active.id, restore);
          };
          restore();
        };
      },
      handBack: ({ text, attachments, pastes = new Map(), id }) => {
        const parkedOccupant = composerStore.present({
          id,
          text,
          cursor: text.length,
          pastes,
          attachments,
          isBashMode: false,
        });
        if (parkedOccupant) {
          announceParkedOnceKept();
        }
      },
      offerTip: (clearedText) => {
        if (
          tipShownRef.current ||
          clearedText.trim().length < TIP_MIN_DRAFT_LENGTH ||
          getSettingsService().getHasUsedPromptStash()
        ) {
          return;
        }
        tipShownRef.current = true;
        showNotice(getI18n().t('common:chatInput.stashTip'));
      },
      announceParked: announceParkedOnceKept,
    };
  }, [composerStore, showNotice]);

  return { promptStash, notice };
}
