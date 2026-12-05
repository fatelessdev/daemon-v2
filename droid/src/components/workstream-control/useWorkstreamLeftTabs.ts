import {
  createRef,
  type MutableRefObject,
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';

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
  HeldWorkstreamTabs,
  WorkstreamKeptDraft,
  WorkstreamKeptTabs,
  WorkstreamLeftTabs,
  WorkstreamPaneTab,
  WorkstreamTabDraft,
  WorkstreamTabLayout,
  WorkstreamTabView,
} from '@/components/workstream-control/types';
import {
  describeLeftItem,
  getLeftItemKey,
  parseLeftItemKey,
} from '@/components/workstream-control/utils';
import {
  createComposerStore,
  isComposerDraftEmpty,
} from '@/hooks/composerStore';
import type {
  ComposerState,
  ComposerStore,
  MissionRosterModel,
} from '@/hooks/types';
import { useMountEffect } from '@/hooks/useMountEffect';
import { getI18n } from '@/i18n';
import { getDroidSeenStore } from '@/services/droids-view/DroidSeenStore';
import { DroidGroup } from '@/services/droids-view/enums';
import type { DroidNode } from '@/services/droids-view/types';
import { getImageStorage } from '@/services/imageStorage';
import { usePacedStore } from '@/utils/changeSignal';
import { hasChatDraftAttachments } from '@/utils/chatDraftAttachments';

/** The tab whose chat and draft a tab shows: an item's tab holds the orchestrator's. */
function getTabChatKey(key: string, leadId: string): string {
  return parseLeftItemKey(key) ? leadId : key;
}

const EMPTY_TAB_VIEW: WorkstreamTabView = {
  chat: { scroll: null, folds: TRANSCRIPT_ALL_FOLDED },
  draftEmpty: true,
  draftUntouched: true,
  parked: false,
  sends: 0,
};

/**
 * Deletes the stored images of a dropped draft and the drafts parked with
 * it, as clearing the chat's draft does. A sent image is out of the draft by
 * then, the agent having its own copy.
 */
function discardDraftImages({ active, shelf }: ComposerState) {
  const storage = getImageStorage();
  for (const draft of [active, ...shelf]) {
    for (const image of draft.attachments.images) {
      void storage.removeImage(image.id);
    }
  }
}

/**
 * Ends a tab's draft for good: deletes its stored images and empties its
 * store, so what is still on its way to the draft finds none, such as a
 * pulled prompt's take-back, or a paste still loading, whose image is then
 * deleted.
 */
function endTabDraft(store: ComposerStore) {
  discardDraftImages(store.getState());
  store.load();
}

/** Ends the drafts Workstream Control kept, keeping its tabs and chat views. */
function endKeptDrafts(keptTabsRef: RefObject<WorkstreamKeptTabs | undefined>) {
  const kept = keptTabsRef.current;
  if (!kept || kept.drafts.size === 0) return;
  for (const { store } of kept.drafts.values()) endTabDraft(store);
  keptTabsRef.current = { ...kept, drafts: new Map() };
}

/**
 * Whether the chat on `sessionId` is still in the workstream the drafts were
 * kept in: one of its sessions as Workstream Control closed, or one whose
 * tags name it (`workstreamId`), such as an agent spawned since.
 */
function isInKeptWorkstream(
  kept: WorkstreamKeptTabs,
  sessionId: string | null,
  workstreamId: string | null
) {
  return (
    workstreamId === kept.leadId ||
    (sessionId !== null && kept.sessionIds.has(sessionId))
  );
}

/**
 * The workstream's sessions `model` lists: the lead's, and each agent's,
 * archived ones included.
 */
function getWorkstreamSessionIds(model: MissionRosterModel): Set<string> {
  return new Set([
    model.roster.lead.droid.sessionId,
    ...model.listedAgents.keys(),
    ...getListedDroidNodes(model.roster.sections).map(
      ({ droid }) => droid.sessionId
    ),
  ]);
}

const draftFlagsOf = ({ active, shelf }: ComposerState) => ({
  draftEmpty: isComposerDraftEmpty(active),
  draftUntouched:
    active.text === '' && !hasChatDraftAttachments(active.attachments),
  parked: shelf.length > 0,
});

// Draft ids only tell a closed tab's draft from its reopened tab's.
let lastDraftId = 0;

function createHeldWorkstreamTabs(
  leadId: string,
  layout: WorkstreamTabLayout,
  initialViews: ReadonlyMap<string, WorkstreamTabView>,
  keptDrafts: Map<string, WorkstreamKeptDraft>
): HeldWorkstreamTabs {
  const listeners = new Set<() => void>();
  let views = initialViews;
  return {
    leadId,
    drafts: new Map(),
    keptDrafts,
    layout,
    leave: () => {},
    getViews: () => views,
    setViews: (update) => {
      const next = update(views);
      if (next === views) return;
      views = next;
      for (const listener of listeners) listener();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/** Leaves Workstream Control for the tabs it kept, as it closes. */
function closeWorkstreamTabs(
  heldTabs: MutableRefObject<HeldWorkstreamTabs | null>
) {
  const held = heldTabs.current;
  heldTabs.current = null;
  held?.leave();
}

/**
 * Where the left pane's tabs outlast the overlay, from when Workstream
 * Control opens until it closes or the app unmounts, which drops them.
 * The chat leaving the workstream, for a session `sessionId` that is not one
 * of its own and whose tags (`workstreamId`) name no workstream or another,
 * ends the drafts Workstream Control kept, with their images. Moving between
 * the workstream's sessions keeps them.
 */
export function useHeldWorkstreamTabs(
  open: boolean,
  keptTabsRef: RefObject<WorkstreamKeptTabs | undefined>,
  sessionId: string | null,
  workstreamId: string | null
): MutableRefObject<HeldWorkstreamTabs | null> {
  const heldTabs = useRef<HeldWorkstreamTabs>(null);
  useEffect(() => {
    if (!open) return undefined;
    return () => closeWorkstreamTabs(heldTabs);
  }, [open]);
  // After the close above in the same commit, for a workstream left while
  // Workstream Control was open.
  useEffect(() => {
    const kept = keptTabsRef.current;
    if (open || !kept || isInKeptWorkstream(kept, sessionId, workstreamId)) {
      return;
    }
    endKeptDrafts(keptTabsRef);
  }, [open, keptTabsRef, sessionId, workstreamId]);
  return heldTabs;
}

/**
 * The left pane's tabs: the orchestrator's, then one for each agent the
 * user opened while the roster lists it, each keyed by its session id, and
 * one for each item opened, a task or a shared file, in the order opened. Each
 * tab keeps its chat's view and its draft while another shows, until it
 * closes. An inactive tab's dot says it waits on the user, or has had
 * activity since the user last had it on screen, as the Droids view counts
 * that. The tabs, their chat views and their drafts also outlive Workstream
 * Control, in `keptTabsRef`, for the next one opened from the same
 * workstream.
 * `onShow` runs whenever another tab shows.
 */
export function useWorkstreamLeftTabs({
  model,
  heldTabs,
  onShow,
  initialSessionId,
  chatSessionId,
  routeHandBack,
  keepHandedBackDraft,
  keepTabDraft,
  keptTabsRef,
}: {
  model: MissionRosterModel;
  /** Where the tabs outlast the overlay while Workstream Control is open. */
  heldTabs: MutableRefObject<HeldWorkstreamTabs | null>;
  onShow: (key: string) => void;
  /** An agent whose tab opens and shows first, once the roster lists it. */
  initialSessionId: string | null;
  /**
   * The session on screen: Workstream Control opens with the kept drafts
   * only from one of the workstream's sessions.
   */
  chatSessionId: string | null;
  /**
   * Sends a prompt handed back for `requestId` to `store` instead of the
   * chat's draft, until the returned function is called.
   */
  routeHandBack: (
    requestId: string,
    store: ComposerStore,
    onParked?: () => void
  ) => () => void;
  /**
   * Takes the drafts in `store` that prompts came back to, parked or not,
   * to the chat's, leaving the tab's own.
   */
  keepHandedBackDraft: (store: ComposerStore) => void;
  /** Keeps the draft of an agent's tab that will not open again as the chat's for its session. */
  keepTabDraft: (sessionId: string, drafts: ComposerState) => void;
  /** Where the tabs Workstream Control closed on wait for the next one. */
  keptTabsRef: RefObject<WorkstreamKeptTabs | undefined>;
}): WorkstreamLeftTabs {
  const t = getI18n().t;
  const { lead } = model.roster;
  const leadId = lead.droid.sessionId;
  // What another workstream's Workstream Control kept is not this one's.
  const keptHere = () =>
    keptTabsRef.current?.leadId === leadId ? keptTabsRef.current : undefined;
  // Leaving the workstream ends the drafts, so only Workstream Control opened
  // from one of its sessions, an agent listed since included, opens with them.
  const draftsKeptFor = (kept: WorkstreamKeptTabs | undefined) =>
    kept &&
    (isInKeptWorkstream(kept, chatSessionId, null) ||
      (chatSessionId !== null &&
        getWorkstreamSessionIds(model).has(chatSessionId)))
      ? kept.drafts
      : undefined;
  // The app stops drawing the overlay while Workstream Control stays open,
  // as while an external editor holds the terminal; mounting again, it shows
  // the tabs it had.
  const [held] = useState(() => {
    const current = heldTabs.current;
    if (current?.leadId === leadId) return current;
    // The roster's first listing may not have arrived yet: the agent's tab
    // waits for it, until the user shows another tab or a listing leaves the
    // agent out.
    const pendingId =
      initialSessionId !== null && initialSessionId !== leadId
        ? initialSessionId
        : null;
    const kept = keptHere();
    const keptIds = kept?.openIds ?? [];
    const keptDrafts = new Map(draftsKeptFor(kept));
    const initialViews = new Map(
      Array.from(kept?.chatViews ?? [], ([key, chat]) => [
        key,
        { ...EMPTY_TAB_VIEW, chat },
      ])
    );
    for (const [key, { store }] of keptDrafts) {
      initialViews.set(key, {
        ...(initialViews.get(key) ?? EMPTY_TAB_VIEW),
        ...draftFlagsOf(store.getState()),
      });
    }
    return createHeldWorkstreamTabs(
      leadId,
      {
        openIds:
          pendingId === null || keptIds.includes(pendingId)
            ? keptIds
            : [...keptIds, pendingId],
        shownKey: pendingId ?? leadId,
        pendingId,
      },
      initialViews,
      keptDrafts
    );
  });
  useMountEffect(() => {
    if (heldTabs.current === held) return;
    // Another orchestrator's tabs close as this one's open.
    closeWorkstreamTabs(heldTabs);
    heldTabs.current = held;
    // The tabs own the drafts they opened with from here; the rest end.
    const kept = keptTabsRef.current;
    if (!kept || kept.drafts.size === 0) return;
    if (draftsKeptFor(keptHere())) {
      keptTabsRef.current = { ...kept, drafts: new Map() };
    } else {
      endKeptDrafts(keptTabsRef);
    }
  });
  const { setViews } = held;
  const views = useSyncExternalStore(held.subscribe, held.getViews);
  const [pendingId, setPendingId] = useState(held.layout.pendingId);
  const [openIds, setOpenIds] = useState(held.layout.openIds);
  const [shownKey, setShownKey] = useState(held.layout.shownKey);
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
  const item = useMemo(
    () => (openIds.includes(shownKey) ? parseLeftItemKey(shownKey) : undefined),
    [openIds, shownKey]
  );
  const activeKey = node || item ? shownKey : leadId;
  const chatKey = getTabChatKey(activeKey, leadId);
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
    const nodeById = new Map(
      nodes.map((tabNode) => [tabNode.droid.sessionId, tabNode])
    );
    return [
      {
        key: leadId,
        icon: '⛬',
        label: t('common:workstreamControl.orchestrator'),
        dot: dotOf(lead),
      },
      ...openIds.flatMap((key): WorkstreamPaneTab[] => {
        const tabNode = nodeById.get(key);
        if (tabNode) {
          return [
            {
              key,
              label: getDroidTitle(tabNode.droid),
              dot: dotOf(tabNode),
              closable: true,
            },
          ];
        }
        const tabItem = parseLeftItemKey(key);
        return tabItem
          ? [{ key, ...describeLeftItem(tabItem), closable: true }]
          : [];
      }),
    ];
  }, [lead, leadId, nodes, openIds, activeKey, seen, t]);

  const updateView = useCallback(
    (key: string, update: (view: WorkstreamTabView) => WorkstreamTabView) => {
      setViews((current) => {
        const view = current.get(key) ?? EMPTY_TAB_VIEW;
        const next = update(view);
        return next === view ? current : new Map(current).set(key, next);
      });
    },
    [setViews]
  );
  const getDraft = useCallback(
    (key: string): WorkstreamTabDraft => {
      const known = held.drafts.get(key);
      if (known) return known;
      // A kept draft's own store, parked drafts included, which what was
      // still on its way to the draft as Workstream Control closed has
      // reached since, and the failed sends an unchanged resend takes the
      // IDs of.
      const kept = held.keptDrafts.get(key);
      held.keptDrafts.delete(key);
      const store = kept?.store ?? createComposerStore();
      const unsentRef: WorkstreamTabDraft['unsentRef'] = kept?.unsentRef ?? {
        current: [],
      };
      const announceParked: WorkstreamTabDraft['announceParked'] = {
        current: undefined,
      };
      let text = store.getState().active.text;
      let clearedId: number | undefined;
      const unsubscribe = store.subscribe(() => {
        const { active, shelf } = store.getState();
        if (active.text === '') clearedId = active.id;
        if (active.text !== text) {
          text = active.text;
          // A send empties the draft before it goes, and renews its id before
          // any typing; other edits, clearing and typing the text again
          // included, make the text a new message.
          if (text !== '' && unsentRef.current.length > 0) {
            const retyped = clearedId === active.id;
            unsentRef.current = unsentRef.current.filter(
              (unsent) =>
                !(retyped && unsent.draftId === active.id) &&
                [active, ...shelf].find(({ id }) => id === unsent.draftId)
                  ?.text === unsent.text
            );
          }
        }
        if (active.text !== '') clearedId = undefined;
        const { draftEmpty, draftUntouched, parked } = draftFlagsOf(
          store.getState()
        );
        updateView(key, (view) =>
          view.draftEmpty === draftEmpty &&
          view.draftUntouched === draftUntouched &&
          view.parked === parked
            ? view
            : { ...view, draftEmpty, draftUntouched, parked }
        );
      });
      const handBackReleases: (() => void)[] = [];
      const id = ++lastDraftId;
      let sends = 0;
      // A closed tab's draft no longer counts, nor gives its tab a view.
      const countSends = (delta: 1 | -1) => {
        if (held.drafts.get(key)?.id !== id) return;
        sends += delta;
        updateView(key, (view) => ({ ...view, sends: view.sends + delta }));
      };
      const created: WorkstreamTabDraft = {
        id,
        store,
        composerApiRef: createRef(),
        unsentRef,
        announceParked,
        routeHandBack: (requestId) => {
          handBackReleases.push(
            routeHandBack(requestId, store, () => announceParked.current?.())
          );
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
          const { active, shelf } = store.getState();
          return (
            sends > ownSends ||
            shelf.length > 0 ||
            !isComposerDraftEmpty(active)
          );
        },
        restoreText: (restored) => {
          // The tab may have closed since the send went out, or reopened
          // with a draft of its own, which only a blank one gives way to.
          const live = held.drafts.get(key);
          if (!live || live.store.getState().active.text.trim() !== '') {
            return undefined;
          }
          live.store.setText(restored, restored.length);
          return live;
        },
      };
      held.drafts.set(key, created);
      return created;
    },
    [held, routeHandBack, updateView]
  );
  // Each tab Workstream Control opened with a kept draft takes it at once,
  // so its view follows the draft, as a paste lands, before the tab shows.
  for (const key of [...held.keptDrafts.keys()]) getDraft(key);

  const view = views.get(chatKey) ?? EMPTY_TAB_VIEW;
  const activeDraft = getDraft(chatKey);
  const activeDraftId = activeDraft.id;
  const setChatView = useCallback<WorkstreamLeftTabs['setChatView']>(
    (action) => {
      // A burst of input can act on a tab's painted chat after it closed,
      // which must not give the closed tab its view back.
      if (held.drafts.get(chatKey)?.id !== activeDraftId) return;
      updateView(chatKey, (current) => {
        const chat =
          typeof action === 'function' ? action(current.chat) : action;
        return chat === current.chat ? current : { ...current, chat };
      });
    },
    [chatKey, activeDraftId, held, updateView]
  );
  const clearDraft = useCallback(() => {
    // A draft the composer isn't showing survives, as the chat's does while
    // its composer is unmounted.
    const composerApi = activeDraft.composerApiRef.current;
    if (!composerApi) return;
    composerApi.closeSuggestions();
    const selected = getTabChatKey(activeKeyRef.current, leadId);
    // The composer's own clear also drops the pastes the draft no longer shows.
    if (selected === chatKey) {
      composerApi.setInput('');
      return;
    }
    // A tab picked in the same input batch is selected before its composer
    // mounts, so the mounted composer is still the previous tab's.
    const { store } = getDraft(selected);
    store.setText('', 0);
    store.setPastes(new Map());
  }, [chatKey, leadId, activeDraft, getDraft]);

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
  const listed = new Set(nodes.map((tabNode) => tabNode.droid.sessionId));
  // A tab the roster stopped listing hides its draft, which the chat keeps
  // as Workstream Control closes, so it holds nothing up; until the first
  // listing, every tab's draft counts.
  const countsDraft = (key: string) =>
    !model.loaded || key === leadId || listed.has(key);
  // A tab closed in the same burst of input as Workstream Control is still
  // in the last redraw's tabs, which `leave` reads.
  const closedIdsRef = useRef(new Set<string>());
  // Workstream Control keeps every tab's drafts, parked ones included, with
  // their images, for the next one opened from the same workstream as it
  // closes, but for the ones prompts were handed back to, which the queue
  // held before: the chat keeps those.
  // A tab the roster stopped listing does not open again, so the chat keeps
  // its drafts too.
  const leave = () => {
    markShownSeen();
    // Tabs the roster stopped listing go, though not before its first listing.
    const keptIds = openIds.filter(
      (id) =>
        !closedIdsRef.current.has(id) &&
        (listed.has(id) || !model.loaded || parseLeftItemKey(id) !== undefined)
    );
    const keptKeys = new Set([leadId, ...keptIds]);
    const chatViews: WorkstreamKeptTabs['chatViews'] = new Map();
    for (const key of keptKeys) {
      const chat = views.get(key)?.chat;
      if (chat) chatViews.set(key, chat);
    }
    const drafts = new Map<string, WorkstreamKeptDraft>();
    for (const [key, draft] of held.drafts) {
      draft.release();
      const { store, unsentRef } = draft;
      keepHandedBackDraft(store);
      if (keptKeys.has(key)) {
        // A paste still loading counts: it lands in the kept draft.
        if (store.hasContent() || store.getState().shelf.length > 0) {
          drafts.set(key, { store, unsentRef });
        }
        continue;
      }
      const state = store.getState();
      if (!isComposerDraftEmpty(state.active) || state.shelf.length > 0) {
        keepTabDraft(key, state);
      }
      // What lands late finds no draft, a paste's image deleted.
      store.load();
    }
    // The transcripts save their copies apart, before or after this.
    keptTabsRef.current = {
      leadId,
      openIds: keptIds,
      chatViews,
      drafts,
      sessionIds: getWorkstreamSessionIds(model),
      synced: keptHere()?.synced ?? new Map(),
    };
  };
  // What the next mount starts from, and what closing Workstream Control
  // does, as of this render.
  held.layout = { openIds, shownKey, pendingId };
  held.leave = leave;

  const show = (key: string) => {
    setPendingId(null);
    if (key === activeKeyRef.current) return false;
    markShownSeen();
    activeKeyRef.current = key;
    setShownKey(key);
    onShow(key);
    return true;
  };
  const open = (key: string) => {
    if (key !== leadId) {
      closedIdsRef.current.delete(key);
      setOpenIds((ids) => (ids.includes(key) ? ids : [...ids, key]));
    }
    show(key);
  };
  return {
    composerApiRef: activeDraft.composerApiRef,
    tabs,
    activeKey,
    node,
    item,
    chatView: view.chat,
    setChatView,
    draft: activeDraft,
    draftOf: (key) =>
      tabs.some((tab) => tab.key === key) ? getDraft(key) : undefined,
    draftEmpty: view.draftEmpty,
    draftUntouched: view.draftUntouched,
    unsentDraft: [...views].some(
      ([key, tabView]) =>
        countsDraft(key) &&
        (!tabView.draftEmpty || tabView.parked || tabView.sends > 0)
    ),
    hasUnsentDraft: (sendingKey) =>
      [...held.drafts].some(
        ([key, tabDraft]) =>
          countsDraft(key) && tabDraft.isUnsent(key === sendingKey ? 1 : 0)
      ),
    show,
    open,
    openItem: (opened) => open(getLeftItemKey(opened)),
    close: (key) => {
      const index = tabs.findIndex((tab) => tab.key === key);
      if (index < 0) return LeftTabCloseResult.Unknown;
      // The orchestrator's tab, first, never closes.
      if (index === 0) return LeftTabCloseResult.Pinned;
      // As on desktop, the tab after it shows, else the one before.
      if (key === activeKeyRef.current) {
        show(tabs[index + 1]?.key ?? tabs[index - 1]?.key ?? leadId);
      }
      setOpenIds((ids) => ids.filter((id) => id !== key));
      closedIdsRef.current.add(key);
      const closed = held.drafts.get(key);
      held.drafts.delete(key);
      if (closed) {
        closed.release();
        keepHandedBackDraft(closed.store);
        endTabDraft(closed.store);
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
