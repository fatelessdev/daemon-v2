import { type RefObject, useCallback, useMemo, useRef, useState } from 'react';

import type { ChatInputApi } from '@/components/chat/types';
import {
  getDroidTitle,
  getListedDroidNodes,
} from '@/components/droids-view/utils';
import { TRANSCRIPT_ALL_FOLDED } from '@/components/transcript-rows/constants';
import {
  LeftTabCloseResult,
  PaneTabDot,
} from '@/components/workstream-control/enums';
import type {
  LeadComposerDraftState,
  WorkstreamLeftTabs,
  WorkstreamPaneTab,
} from '@/components/workstream-control/types';
import { createComposerStore } from '@/hooks/composerStore';
import type { ComposerStore, MissionRosterModel } from '@/hooks/types';
import { useMountEffect } from '@/hooks/useMountEffect';
import { getI18n } from '@/i18n';
import { getDroidSeenStore } from '@/services/droids-view/DroidSeenStore';
import { DroidGroup } from '@/services/droids-view/enums';
import type { DroidNode } from '@/services/droids-view/types';
import { getImageStorage } from '@/services/imageStorage';
import type { ChatDraftAttachments } from '@/types/types';
import { usePacedStore } from '@/utils/changeSignal';
import { hasChatDraftAttachments } from '@/utils/chatDraftAttachments';

/** A tab's draft, and the end of its watch on its store and its hand-backs. */
interface TabDraft extends LeadComposerDraftState {
  release: () => void;
  /**
   * Its text or attachments, or a send in flight beyond `ownSends`, as of
   * now.
   */
  isUnsent: (ownSends?: number) => boolean;
}

/** What a tab keeps that its redraws read. */
interface TabView {
  chat: WorkstreamLeftTabs['chatView'];
  draftEmpty: boolean;
  draftUntouched: boolean;
  /** Sends from the draft in flight. */
  sends: number;
}

const EMPTY_TAB_VIEW: TabView = {
  chat: { scroll: null, folds: TRANSCRIPT_ALL_FOLDED },
  draftEmpty: true,
  draftUntouched: true,
  sends: 0,
};

/**
 * Deletes a dropped draft's stored images, as clearing the chat's draft
 * does. A sent image is out of the draft by then, the agent having its own
 * copy.
 */
function discardDraftImages({ images }: ChatDraftAttachments) {
  const storage = getImageStorage();
  for (const image of images) void storage.removeImage(image.id);
}

/**
 * The left pane's tabs: the orchestrator's, then one for each agent the
 * user opened while the roster lists it, each keyed by its session id. Each
 * tab keeps its chat's view and its draft while another shows, until it
 * closes. An inactive tab's dot says it waits on the user, or has had
 * activity since the user last had it on screen, as the Droids view counts
 * that.
 * `onShow` runs whenever another tab shows.
 */
export function useWorkstreamLeftTabs({
  model,
  composerApiRef,
  onShow,
  initialSessionId,
  routeHandBack,
  keepHandedBackDraft,
}: {
  model: MissionRosterModel;
  /** The mounted composer, which shows the active tab's draft. */
  composerApiRef: RefObject<ChatInputApi | null>;
  onShow: (key: string) => void;
  /** An agent whose tab opens and shows first, once the roster lists it. */
  initialSessionId: string | null;
  /**
   * Sends a prompt handed back for `requestId` to `store` instead of the
   * chat's draft, until the returned function is called.
   */
  routeHandBack: (requestId: string, store: ComposerStore) => () => void;
  /** Takes `store`'s draft to the chat's where a prompt came back to it. */
  keepHandedBackDraft: (store: ComposerStore) => void;
}): WorkstreamLeftTabs {
  const t = getI18n().t;
  const { lead } = model.roster;
  const leadId = lead.droid.sessionId;
  // The roster's first listing may not have arrived yet: the agent's tab
  // waits for it, until the user shows another tab or a listing leaves the
  // agent out.
  const [pendingId, setPendingId] = useState(() =>
    initialSessionId !== null && initialSessionId !== leadId
      ? initialSessionId
      : null
  );
  const [openIds, setOpenIds] = useState<readonly string[]>(() =>
    pendingId === null ? [] : [pendingId]
  );
  const [shownKey, setShownKey] = useState(() => pendingId ?? leadId);
  const nodes = useMemo(() => {
    const listed = new Map(
      getListedDroidNodes(model.roster.sections).map((node) => [
        node.droid.sessionId,
        node,
      ])
    );
    return openIds.flatMap((id) => listed.get(id) ?? []);
  }, [model.roster.sections, openIds]);
  const node = nodes.find(
    (candidate) => candidate.droid.sessionId === shownKey
  );
  const activeKey = node ? shownKey : leadId;
  if (pendingId !== null && (node || model.loaded)) setPendingId(null);
  // A tab whose agent the roster stops listing gives way to the
  // orchestrator's, and comes back behind it if the agent does.
  if (shownKey !== activeKey && pendingId === null) setShownKey(activeKey);
  // One burst of mouse reports runs before a redraw, so a second click in
  // it reads the tab the first one showed from here.
  const activeKeyRef = useRef(activeKey);
  activeKeyRef.current = activeKey;

  const seenStore = getDroidSeenStore();
  const seen = usePacedStore(seenStore.subscribe, seenStore.getSnapshot);
  const tabs = useMemo((): WorkstreamPaneTab[] => {
    const dotOf = ({ droid, group }: DroidNode) => {
      if (droid.sessionId === activeKey) return undefined;
      if (group === DroidGroup.NeedsAttention) return PaneTabDot.Waiting;
      return droid.lastActivityAt >
        (seen.seen.get(droid.sessionId) ?? seen.baselineAt)
        ? PaneTabDot.Activity
        : undefined;
    };
    return [
      {
        key: leadId,
        icon: '⛬',
        label: t('common:workstreamControl.orchestrator'),
        dot: dotOf(lead),
      },
      ...nodes.map((tabNode) => ({
        key: tabNode.droid.sessionId,
        label: getDroidTitle(tabNode.droid),
        dot: dotOf(tabNode),
        closable: true,
      })),
    ];
  }, [lead, leadId, nodes, activeKey, seen, t]);

  const [views, setViews] = useState<ReadonlyMap<string, TabView>>(
    () => new Map()
  );
  const updateView = useCallback(
    (key: string, update: (view: TabView) => TabView) => {
      setViews((current) => {
        const view = current.get(key) ?? EMPTY_TAB_VIEW;
        const next = update(view);
        return next === view ? current : new Map(current).set(key, next);
      });
    },
    []
  );
  const draftsRef = useRef(new Map<string, TabDraft>());
  const lastDraftIdRef = useRef(0);
  const getDraft = useCallback(
    (key: string): TabDraft => {
      const known = draftsRef.current.get(key);
      if (known) return known;
      const store = createComposerStore();
      const unsentRef: TabDraft['unsentRef'] = { current: undefined };
      let text = '';
      const unsubscribe = store.subscribe(() => {
        const { active } = store.getState();
        if (active.text !== text) {
          text = active.text;
          // A send empties the draft before it goes; other edits make the
          // text a new message.
          if (text !== '' && text !== unsentRef.current?.text) {
            unsentRef.current = undefined;
          }
        }
        const attached = hasChatDraftAttachments(active.attachments);
        const draftEmpty = text.trim() === '' && !attached;
        const draftUntouched = text === '' && !attached;
        updateView(key, (view) =>
          view.draftEmpty === draftEmpty &&
          view.draftUntouched === draftUntouched
            ? view
            : { ...view, draftEmpty, draftUntouched }
        );
      });
      const handBackReleases: (() => void)[] = [];
      const id = ++lastDraftIdRef.current;
      let sends = 0;
      // A closed tab's draft no longer counts, nor gives its tab a view.
      const countSends = (delta: 1 | -1) => {
        if (draftsRef.current.get(key)?.id !== id) return;
        sends += delta;
        updateView(key, (view) => ({ ...view, sends: view.sends + delta }));
      };
      const created: TabDraft = {
        id,
        store,
        unsentRef,
        routeHandBack: (requestId) => {
          handBackReleases.push(routeHandBack(requestId, store));
        },
        release: () => {
          unsubscribe();
          for (const releaseHandBack of handBackReleases) releaseHandBack();
        },
        beginSend: () => {
          countSends(1);
          let ended = false;
          return () => {
            if (ended) return;
            ended = true;
            countSends(-1);
          };
        },
        isUnsent: (ownSends = 0) => {
          const { active } = store.getState();
          return (
            sends > ownSends ||
            active.text.trim() !== '' ||
            hasChatDraftAttachments(active.attachments)
          );
        },
        restoreText: (restored) => {
          // The tab may have closed since the send went out, or reopened
          // with a draft of its own, which only a blank one gives way to.
          const live = draftsRef.current.get(key);
          if (!live || live.store.getState().active.text.trim() !== '') return;
          live.store.setText(restored, restored.length);
        },
      };
      draftsRef.current.set(key, created);
      return created;
    },
    [routeHandBack, updateView]
  );

  const view = views.get(activeKey) ?? EMPTY_TAB_VIEW;
  const activeDraftId = getDraft(activeKey).id;
  const setChatView = useCallback<WorkstreamLeftTabs['setChatView']>(
    (action) => {
      // A burst of input can act on a tab's painted chat after it closed,
      // which must not give the closed tab its view back.
      if (draftsRef.current.get(activeKey)?.id !== activeDraftId) return;
      updateView(activeKey, (current) => {
        const chat =
          typeof action === 'function' ? action(current.chat) : action;
        return chat === current.chat ? current : { ...current, chat };
      });
    },
    [activeKey, activeDraftId, updateView]
  );
  const clearDraft = useCallback(() => {
    // A draft the composer isn't showing survives, as the chat's does while
    // its composer is unmounted.
    const composerApi = composerApiRef.current;
    if (!composerApi) return;
    composerApi.closeSuggestions();
    const selected = activeKeyRef.current;
    // The composer's own clear also drops the pastes the draft no longer shows.
    if (selected === activeKey) {
      composerApi.setInput('');
      return;
    }
    // A tab picked in the same input batch is selected before its composer
    // mounts, so the mounted composer is still the previous tab's.
    const { store } = getDraft(selected);
    store.setText('', 0);
    store.setPastes(new Map());
  }, [activeKey, composerApiRef, getDraft]);

  // Leaving a tab, or Workstream Control, counts what it showed as seen.
  const markShownSeen = () => {
    const shown = activeKeyRef.current;
    const shownDroid =
      shown === leadId
        ? lead.droid
        : nodes.find((tabNode) => tabNode.droid.sessionId === shown)?.droid;
    if (shownDroid) {
      seenStore.markSeen(shownDroid.sessionId, shownDroid.lastActivityAt);
    }
  };
  // Workstream Control drops every tab's draft as it closes, as closing a tab
  // drops its draft, but for one a prompt was handed back to, which the queue
  // held before: the chat keeps that one, with its images.
  const leave = () => {
    markShownSeen();
    for (const draft of draftsRef.current.values()) {
      draft.release();
      keepHandedBackDraft(draft.store);
      discardDraftImages(draft.store.getState().active.attachments);
    }
  };
  const leaveRef = useRef(leave);
  leaveRef.current = leave;
  useMountEffect(() => () => leaveRef.current());

  const show = (key: string) => {
    setPendingId(null);
    if (key === activeKeyRef.current) return false;
    markShownSeen();
    activeKeyRef.current = key;
    setShownKey(key);
    onShow(key);
    return true;
  };
  return {
    tabs,
    activeKey,
    node,
    chatView: view.chat,
    setChatView,
    draft: getDraft(activeKey),
    draftOf: (key) =>
      tabs.some((tab) => tab.key === key) ? getDraft(key) : undefined,
    draftEmpty: view.draftEmpty,
    draftUntouched: view.draftUntouched,
    unsentDraft: [...views.values()].some(
      (tabView) => !tabView.draftEmpty || tabView.sends > 0
    ),
    hasUnsentDraft: (sendingKey) =>
      [...draftsRef.current].some(([key, tabDraft]) =>
        tabDraft.isUnsent(key === sendingKey ? 1 : 0)
      ),
    show,
    open: (sessionId) => {
      if (sessionId !== leadId) {
        setOpenIds((ids) =>
          ids.includes(sessionId) ? ids : [...ids, sessionId]
        );
      }
      show(sessionId);
    },
    close: (key) => {
      const index = tabs.findIndex((tab) => tab.key === key);
      if (index < 0) return LeftTabCloseResult.Unknown;
      // The orchestrator's tab, first, never closes.
      if (index === 0) return LeftTabCloseResult.Pinned;
      if (key === activeKeyRef.current) show(tabs[index - 1]?.key ?? leadId);
      setOpenIds((ids) => ids.filter((id) => id !== key));
      const closed = draftsRef.current.get(key);
      draftsRef.current.delete(key);
      if (closed) {
        closed.release();
        keepHandedBackDraft(closed.store);
        discardDraftImages(closed.store.getState().active.attachments);
      }
      setViews((current) => {
        if (!current.has(key)) return current;
        const next = new Map(current);
        next.delete(key);
        return next;
      });
      return LeftTabCloseResult.Closed;
    },
    clearDraft,
  };
}
