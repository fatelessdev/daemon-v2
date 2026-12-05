import { useMemo, useReducer, useRef, useState, type RefObject } from 'react';

import { visibleMessageContent } from '@factory/daemon-sdk';
import { useSessionLoadState } from '@factory/daemon-sdk/messages';
import { SessionLoadState } from '@factory/droid-sdk-core/protocol/daemon';

import {
  getMissionRosterRoots,
  isRosterRoot,
} from '@/components/mission-roster/utils';
import {
  WORKSTREAM_CONTROL_LAGGING_READ_BACKOFF_MS,
  WORKSTREAM_CONTROL_LIVE_LOAD_CONCURRENCY,
  WORKSTREAM_CONTROL_SESSION_LOAD_DELAY_MS,
} from '@/components/workstream-control/constants';
import { WorkstreamSessionStatus } from '@/components/workstream-control/enums';
import type {
  WorkstreamOlderRead,
  WorkstreamKeptTabs,
  WorkstreamParticipant,
  WorkstreamSessionView,
  WorkstreamSyncedEntry,
  WorkstreamSyncedRead,
  WorkstreamSyncedTranscript,
  WorkstreamTranscripts,
} from '@/components/workstream-control/types';
import {
  getWorkstreamSessionStatus,
  planWorkstreamLiveLoads,
} from '@/components/workstream-control/utils';
import type { HistoryMessage, MissionRosterModel } from '@/hooks/types';
import { useMissionRosterWarmup } from '@/hooks/useMissionRosterWarmup';
import { useMountEffect } from '@/hooks/useMountEffect';
import { useSessionMessages } from '@/hooks/useSessionMessages';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import {
  getRemoteDaemonMachineId,
  isDroidActive,
} from '@/services/droids-view/droidState';
import { getLiveRemoteSessionStore } from '@/services/droids-view/LiveRemoteSessionStore';
import { getRemoteSessionWarmer } from '@/services/droids-view/RemoteSessionWarmer';
import type { DroidNode } from '@/services/droids-view/types';
import { MachineState } from '@/services/machines/enums';
import type { MachineEntry } from '@/services/machines/types';
import { canListMissionSessionsElsewhere } from '@/services/mission-v2/mode';
import { deriveCliMessages } from '@/utils/deriveCliMessages';
import { getHistoryMessageSourceId } from '@/utils/messageUtils';
import { isLoadedTaskStateCurrent } from '@/utils/sessionBackedTaskState';
import type { DeriveCliMessagesOptions } from '@/utils/types';

import type { FactoryDroidMessage } from '@factory/droid-sdk-core/protocol/sessionV2';

/**
 * Whether a stored copy is as new as what its session heard live: it holds
 * the newest live message, or its latest page is all newer messages.
 */
function storedCopyCovers(
  messages: WorkstreamSyncedTranscript['messages'],
  newestLive: Pick<FactoryDroidMessage, 'id' | 'createdAt'>
): boolean {
  return (
    messages.some(({ id }) => id === newestLive.id) ||
    (messages.at(-1)?.createdAt ?? 0) > newestLive.createdAt
  );
}

/**
 * A transcript's latest page read again: it replaces the messages it
 * overlaps and keeps the older pages read before; one that doesn't reach
 * back to them replaces the transcript. A failed read changes nothing.
 */
function refreshSyncedTranscript(
  current: WorkstreamSyncedTranscript,
  latest: WorkstreamSyncedTranscript
): WorkstreamSyncedTranscript {
  if (latest.failed) return current;
  const oldestId = latest.messages[0]?.id;
  const overlap = current.messages.findIndex(({ id }) => id === oldestId);
  if (overlap < 0) return latest;
  return {
    messages: [...current.messages.slice(0, overlap), ...latest.messages],
    nextCursor: current.nextCursor,
    failed: false,
  };
}

/**
 * Cloud Sync's copy as transcript messages, each with the content its loaded
 * session shows, and the time each was created.
 */
function useSyncedMessages(
  synced: WorkstreamSyncedTranscript | undefined,
  renameNoun: DeriveCliMessagesOptions['renameNoun']
) {
  return useMemo(() => {
    if (!synced || synced.failed) return undefined;
    const createdAt = new Map(
      synced.messages.map((message) => [message.id, message.createdAt])
    );
    return {
      // Not through `filterMessagesForUI`, as the loaded session's messages
      // are: it drops a message left with no content, and a reply that is
      // only reasoning draws its Thinking row from other fields. This copy
      // has always drawn that row and keeps it, so the row leaves on load.
      messages: deriveCliMessages(
        synced.messages.map((message) => ({
          ...message,
          content: visibleMessageContent(message),
        })),
        { renameNoun }
      ),
      getTime: (message: Pick<HistoryMessage, 'id' | 'sourceMessageId'>) =>
        createdAt.get(getHistoryMessageSourceId(message)),
      complete: synced.nextCursor === null,
    };
  }, [synced, renameNoun]);
}

/**
 * Follows a participant's live transcript while its session is loaded and
 * that copy is current, and shows its stored copy (`synced`) otherwise;
 * nothing for a null session. `readsSynced`: a copy is being read when none
 * has arrived yet.
 */
function useWorkstreamSession(
  sessionId: string | null,
  machineId: string | undefined,
  {
    machinesById,
    failed,
    synced,
    readsSynced,
    archived,
    renameNoun,
  }: {
    machinesById: ReadonlyMap<string, MachineEntry>;
    /** Its last live load failed. */
    failed: boolean;
    synced: WorkstreamSyncedTranscript | undefined;
    readsSynced: boolean;
    archived: boolean;
    /** Live copies read it from the session's tags; a stored copy has none. */
    renameNoun: DeriveCliMessagesOptions['renameNoun'];
  }
): WorkstreamSessionView {
  const remoteMachineId =
    machineId === undefined ? undefined : getRemoteDaemonMachineId(machineId);
  const machineState =
    remoteMachineId === undefined
      ? undefined
      : machinesById.get(remoteMachineId)?.state;
  const ssm = getTuiDaemonAdapter().getSessionStateManager();
  const loadState = useSessionLoadState(ssm, sessionId);
  // Another client's daemon can finish a Task this one keeps loaded; the
  // stored transcript then holds the reply the loaded copy never hears.
  const loaded =
    loadState === SessionLoadState.Loaded &&
    sessionId !== null &&
    isLoadedTaskStateCurrent(ssm, sessionId);
  const liveMessages = useSessionMessages(sessionId);
  const syncedMessages = useSyncedMessages(synced, renameNoun);
  return useMemo(() => {
    const store =
      sessionId === null
        ? undefined
        : ssm.getSessionManager(sessionId)?.getStore();
    const getLiveTime = (
      message: Pick<HistoryMessage, 'id' | 'sourceMessageId'>
    ) => store?.getMessage(getHistoryMessageSourceId(message))?.createdAt;
    // A session no longer loaded keeps the messages it heard live; a stored
    // copy without the newest of them (read before it loaded, read before
    // Cloud Sync caught up, or not read again) is older than they are,
    // unless its latest page is all newer messages.
    const newestLive = store?.getLastMessage();
    const showsSynced =
      !loaded &&
      synced !== undefined &&
      syncedMessages !== undefined &&
      (loadState === SessionLoadState.Loaded ||
        newestLive === undefined ||
        storedCopyCovers(synced.messages, newestLive));
    const messages: HistoryMessage[] = showsSynced
      ? syncedMessages.messages
      : liveMessages;
    const getTime = showsSynced ? syncedMessages.getTime : getLiveTime;
    const first = messages[0];
    return {
      messages,
      // A synced copy read only in part doesn't start at the beginning.
      startedAt:
        first && (!showsSynced || syncedMessages.complete)
          ? getTime(first)
          : undefined,
      status:
        sessionId === null
          ? WorkstreamSessionStatus.Ready
          : getWorkstreamSessionStatus({
              loaded,
              synced: showsSynced,
              syncing: readsSynced && synced === undefined,
              failed,
              remote: remoteMachineId !== undefined,
              machineState,
              archived,
            }),
      synced: showsSynced,
    };
  }, [
    liveMessages,
    syncedMessages,
    loaded,
    loadState,
    sessionId,
    ssm,
    failed,
    synced,
    readsSynced,
    remoteMachineId,
    machineState,
    archived,
  ]);
}

/**
 * The lead's and the focused agent's transcripts, and the reads and live
 * loads that fill them; the focused agent is the one whose tab shows, or
 * the Task subagent nested under an agent when the tab is that one's. A
 * live load waits for its computer, which this dials without waking. Idle
 * participants show the backend's synced copy, read without reaching their
 * machines; active ones load live (desktop does the same). The roster
 * reads previews from the same source under the same condition. Archived
 * participants never load live: a daemon refuses them. One that ran on
 * this machine is read from its transcript file instead, and so is a Task
 * there whose loaded copy is no longer current.
 */
export function useWorkstreamTranscripts({
  model,
  focusedNode,
  selectedSessionId,
  composerSessionId,
  keptTabsRef,
}: {
  model: MissionRosterModel;
  focusedNode: DroidNode | undefined;
  /** The Agents tab's selection, whose computer is dialed first. */
  selectedSessionId: string | undefined;
  /** The session an open composer messages, which needs it live. */
  composerSessionId: string | null;
  /** Where the copies read for the tabs Workstream Control kept wait for the next one. */
  keptTabsRef: RefObject<WorkstreamKeptTabs | undefined>;
}): WorkstreamTranscripts {
  const lead = model.roster.lead;
  const leadId = lead.droid.sessionId;
  const focusedId = focusedNode?.droid.sessionId ?? null;
  const ssm = getTuiDaemonAdapter().getSessionStateManager();

  const [readsSynced] = useState(canListMissionSessionsElsewhere);
  // What another workstream's Workstream Control kept is not this one's.
  const keptHere = () =>
    keptTabsRef.current?.leadId === leadId ? keptTabsRef.current : undefined;
  // Only the tabs kept get their copies back, which the tabs saved apart. A
  // copy read with Cloud Sync on may be Cloud Sync's, which is not read once
  // it is off. The rest show at once and read their latest page again when
  // they show, as no listed activity covers what a session heard from
  // another client while Workstream Control was closed.
  const [synced, setSynced] = useState<
    ReadonlyMap<string, WorkstreamSyncedEntry>
  >(() => {
    const kept = keptHere();
    return new Map(
      Array.from(kept?.synced ?? [])
        .filter(
          ([sessionId, entry]) =>
            (sessionId === leadId || kept?.openIds.includes(sessionId)) &&
            (readsSynced || !entry.readWithCloudSync)
        )
        .map(([sessionId, entry]) => [
          sessionId,
          {
            ...entry,
            coversActivityAt: Number.NEGATIVE_INFINITY,
            nextCursor: entry.nextCursor ?? entry.failedOlderCursor,
            failedOlderCursor: null,
          },
        ])
    );
  });
  const syncedRef = useRef(synced);
  syncedRef.current = synced;
  // The tabs save theirs apart, before or after this; a failed read is read
  // again.
  useMountEffect(() => () => {
    const keptSynced = new Map(
      Array.from(syncedRef.current).filter(([, entry]) => !entry.failed)
    );
    keptTabsRef.current = {
      ...(keptHere() ?? {
        leadId,
        openIds: [],
        chatViews: new Map(),
        drafts: new Map(),
        sessionIds: new Set([leadId]),
      }),
      synced: keptSynced,
    };
  });
  const shownActivity = useRef<ReadonlyMap<string, number>>(new Map());
  const onSyncedRead = (
    sessionId: string,
    transcript: WorkstreamSyncedTranscript
  ) => {
    // A reader reads once and stays mounted while its read is wanted, so
    // the page covers the activity listed when it arrives; were it taken to
    // cover only what was listed when asked, activity during the read would
    // keep a reader mounted that never reads again.
    const coversActivityAt = shownActivity.current.get(sessionId) ?? 0;
    const newestLive = ssm.getSessionManager(sessionId)?.getLastMessage();
    const unloaded =
      ssm.getSessionLoadState(sessionId) !== SessionLoadState.Loaded;
    setSynced((previous) => {
      const current = previous.get(sessionId);
      const next = current
        ? refreshSyncedTranscript(current, transcript)
        : transcript;
      // Cloud Sync uploads a moment after the session hears a message, so a
      // page read then lags the live copy the pane keeps; it is read again
      // until it catches up, as nothing else would read it. A failed read
      // keeps the copy read before, which lags the same way; with none read
      // before, the pane has only what it heard live, which lags too.
      const lags =
        unloaded &&
        newestLive !== undefined &&
        (next.failed || !storedCopyCovers(next.messages, newestLive));
      const coversSameActivity =
        current !== undefined && current.coversActivityAt >= coversActivityAt;
      return new Map(previous).set(sessionId, {
        ...next,
        coversActivityAt,
        laggingReads: lags
          ? coversSameActivity
            ? current.laggingReads + 1
            : 1
          : 0,
        reads: (current?.reads ?? 0) + 1,
        readWithCloudSync: readsSynced,
        // A latest page that replaced the copy has a cursor of its own.
        failedOlderCursor:
          next === transcript ? null : (current?.failedOlderCursor ?? null),
      });
    });
  };
  // A page that fails or comes back empty ends the reads of older pages.
  const onOlderSyncedRead = (
    sessionId: string,
    page: WorkstreamSyncedTranscript
  ) => {
    setSynced((previous) => {
      const current = previous.get(sessionId);
      if (!current) return previous;
      return new Map(previous).set(sessionId, {
        messages: [...page.messages, ...current.messages],
        nextCursor: page.failed ? null : page.nextCursor,
        failed: false,
        coversActivityAt: current.coversActivityAt,
        laggingReads: current.laggingReads,
        reads: current.reads,
        readWithCloudSync: current.readWithCloudSync,
        failedOlderCursor: page.failed ? current.nextCursor : null,
      });
    });
  };
  const [loading, setLoading] = useState<ReadonlySet<string>>(() => new Set());
  const [failedLoads, setFailedLoads] = useState<ReadonlySet<string>>(
    () => new Set()
  );
  const onLoadStart = (sessionId: string) => {
    setLoading((previous) => new Set(previous).add(sessionId));
  };
  const onLoadSettled = (sessionId: string, loaded: boolean) => {
    setLoading((previous) => {
      const next = new Set(previous);
      next.delete(sessionId);
      return next;
    });
    setFailedLoads((previous) => {
      if (previous.has(sessionId) !== loaded) return previous;
      const next = new Set(previous);
      if (loaded) next.delete(sessionId);
      else next.add(sessionId);
      return next;
    });
  };
  // A listing that finds a participant opened changes no roster row.
  const [, relisted] = useReducer((count: number) => count + 1, 0);
  useMountEffect(() => getLiveRemoteSessionStore().subscribe(relisted));

  // A session on this machine that a load can't show is read from its file,
  // whether or not Cloud Sync holds a copy: the file is always complete, and
  // the read reaches no other machine. An archived session never loads, and
  // a loaded one is read only once its copy is no longer current.
  const readsLocally = (droid: DroidNode['droid']) =>
    (droid.archived !== undefined ||
      ssm.getSessionLoadState(droid.sessionId) === SessionLoadState.Loaded) &&
    getRemoteDaemonMachineId(droid.machineId) === undefined;
  // The roster counts the messages a session heard live only while it is
  // loaded (and lists none for the lead otherwise), yet the session keeps
  // them after a close or disconnect, and a page read before then lacks them.
  const activityOf = ({ sessionId, lastActivityAt }: DroidNode['droid']) =>
    Math.max(
      lastActivityAt,
      ssm.getSessionManager(sessionId)?.getLastMessage()?.updatedAt ?? 0
    );
  // Moving through the agents passes many; only one the user stays on is read.
  const shown: (WorkstreamSyncedRead & {
    delayMs: number;
    lastActivityAt: number;
    local: boolean;
  })[] = [
    {
      sessionId: leadId,
      machineId: lead.droid.machineId,
      delayMs: 0,
      lastActivityAt: activityOf(lead.droid),
      local: readsLocally(lead.droid),
    },
    ...(focusedNode === undefined
      ? []
      : [
          {
            sessionId: focusedNode.droid.sessionId,
            machineId: focusedNode.droid.machineId,
            delayMs: WORKSTREAM_CONTROL_SESSION_LOAD_DELAY_MS,
            lastActivityAt: activityOf(focusedNode.droid),
            local: readsLocally(focusedNode.droid),
          },
        ]),
  ];
  shownActivity.current = new Map(
    shown.map(({ sessionId, lastActivityAt }) => [sessionId, lastActivityAt])
  );
  // The latest page is read again once newer activity than it covers shows,
  // or once its session is no longer loaded and the page lacks what it heard
  // live, and after each backoff while it lags the live copy, the last backoff
  // repeating until it catches up: older pages are read only while the stored
  // copy shows, so a pane that stopped reading would never reach them. A
  // reader reads once on mount, so each read arrived and each switch
  // between waiting out a backoff and reading for new activity mounts a new
  // one: a key reused would keep the reader that already read, or its timer.
  const syncedReads = shown.flatMap(
    ({ sessionId, machineId, delayMs, lastActivityAt, local }) => {
      if (!readsSynced && !local) return [];
      if (isLoadedTaskStateCurrent(ssm, sessionId)) return [];
      const entry = synced.get(sessionId);
      const read = { sessionId, machineId, local };
      const reads = entry?.reads ?? 0;
      const forActivity = { ...read, delayMs, key: `${sessionId}:${reads}` };
      if (entry === undefined) return [forActivity];
      const newestLive = ssm.getSessionManager(sessionId)?.getLastMessage();
      const lagsLive =
        ssm.getSessionLoadState(sessionId) !== SessionLoadState.Loaded &&
        newestLive !== undefined &&
        !storedCopyCovers(entry.messages, newestLive);
      // A read that failed, or found no messages, is final unless the session
      // is unloaded and has since heard something live the stored copy lacks.
      if (entry.failed && !lagsLive) return [];
      if (lastActivityAt > entry.coversActivityAt) return [forActivity];
      // A page read before the session heard anything live, or while it was
      // loaded, was not found to lag, and the roster's activity may already
      // cover what it heard live: nothing else would read it again.
      if (entry.laggingReads === 0 && lagsLive) return [forActivity];
      const backoffMs =
        entry.laggingReads === 0
          ? undefined
          : WORKSTREAM_CONTROL_LAGGING_READ_BACKOFF_MS[
              Math.min(
                entry.laggingReads,
                WORKSTREAM_CONTROL_LAGGING_READ_BACKOFF_MS.length
              ) - 1
            ];
      return backoffMs === undefined
        ? []
        : [
            {
              ...read,
              delayMs: backoffMs,
              key: `${sessionId}:${reads}:backoff`,
            },
          ];
    }
  );
  // The sessions that may load live, and so the ones whose computers are
  // dialed: a load waits for its computer and never wakes it.
  const sessions = useMemo(
    () => [
      ...getMissionRosterRoots({ roster: model.roster }),
      // The tab that shows may be a Task subagent's, nested under an agent.
      ...(focusedNode && !isRosterRoot(focusedNode) ? [focusedNode] : []),
    ],
    [model.roster, focusedNode]
  );
  useMissionRosterWarmup(sessions, model.machinesById, selectedSessionId, {
    dialOnly: true,
  });
  const loadCandidates = useMemo(
    (): WorkstreamParticipant[] =>
      sessions
        .filter(({ droid }) => !droid.archived)
        .map(({ droid, prompt }) => ({
          sessionId: droid.sessionId,
          machineId: droid.machineId,
          active: isDroidActive(droid.workingState, prompt),
          lastActivityAt: droid.lastActivityAt,
        })),
    [sessions]
  );
  const candidateMachineIds = new Map(
    loadCandidates.map(({ sessionId, machineId }) => [sessionId, machineId])
  );
  const activeIds = new Set(
    loadCandidates
      .filter(({ active }) => active)
      .map(({ sessionId }) => sessionId)
  );
  // A computer's warmer forgets a failed load once the computer drops, so
  // the load is tried again when it connects again.
  const hasFailedLoad = (sessionId: string, machineId: string | undefined) =>
    failedLoads.has(sessionId) &&
    (machineId === undefined ||
      getRemoteDaemonMachineId(machineId) === undefined ||
      getRemoteSessionWarmer().getLoad(sessionId) !== undefined);
  const fallsBackToLive = (sessionId: string) =>
    sessionId === composerSessionId ||
    (shown.some((entry) => entry.sessionId === sessionId) &&
      (!readsSynced || synced.get(sessionId)?.failed === true));
  // A computer keeps listing a session its daemon closed for inactivity as
  // opened until it lists again; loading every such idle one again would
  // restart its worker at each timeout. Only one the user watches reloads:
  // the lead, whose pane always shows, the focused one, or a working one.
  const closedSinceLoad = (sessionId: string) =>
    getRemoteSessionWarmer().getLoad(sessionId)?.loaded === true &&
    sessionId !== leadId &&
    sessionId !== focusedId &&
    !activeIds.has(sessionId) &&
    !fallsBackToLive(sessionId);
  const loads = planWorkstreamLiveLoads({
    participants: loadCandidates,
    focusedId,
    slots: WORKSTREAM_CONTROL_LIVE_LOAD_CONCURRENCY - loading.size,
    fallsBackToLive,
    isSettled: (sessionId) =>
      loading.has(sessionId) ||
      hasFailedLoad(sessionId, candidateMachineIds.get(sessionId)) ||
      ssm.getSessionLoadState(sessionId) !== SessionLoadState.NotLoaded ||
      closedSinceLoad(sessionId),
    isConnected: (machineId) =>
      model.machinesById.get(machineId)?.state === MachineState.Connected,
    isOpened: (sessionId, machineId) =>
      getLiveRemoteSessionStore().isOpened(sessionId, machineId),
  });

  const leadView = useWorkstreamSession(leadId, lead.droid.machineId, {
    machinesById: model.machinesById,
    failed: hasFailedLoad(leadId, lead.droid.machineId),
    synced: synced.get(leadId),
    readsSynced: readsSynced || readsLocally(lead.droid),
    archived: lead.droid.archived !== undefined,
    renameNoun: 'workstream',
  });
  const focusedView = useWorkstreamSession(
    focusedId,
    focusedNode?.droid.machineId,
    {
      machinesById: model.machinesById,
      failed:
        focusedId !== null &&
        hasFailedLoad(focusedId, focusedNode?.droid.machineId),
      synced: focusedId === null ? undefined : synced.get(focusedId),
      readsSynced:
        readsSynced ||
        (focusedNode !== undefined && readsLocally(focusedNode.droid)),
      archived: focusedNode?.droid.archived !== undefined,
      renameNoun: 'session',
    }
  );

  // A stored copy is read a page at a time: an older page is read when a
  // pane reaches the top of what was read, or doesn't fill. A loaded session
  // holds its newest page and what streamed after, and reads on the same
  // way from its store's cursor. A store hiding history behind a compaction
  // drops older rows as they arrive, so it reads none.
  const getOlderReads = (atTop: { lead: boolean; focused: boolean }) =>
    shown.flatMap(({ sessionId, machineId, local }): WorkstreamOlderRead[] => {
      const isLead = sessionId === leadId;
      if (!(isLead ? atTop.lead : atTop.focused)) return [];
      if ((isLead ? leadView : focusedView).synced) {
        if (!readsSynced && !local) return [];
        const cursor = synced.get(sessionId)?.nextCursor;
        return cursor
          ? [{ sessionId, machineId, cursor, local, live: false }]
          : [];
      }
      const manager =
        ssm.getSessionLoadState(sessionId) === SessionLoadState.Loaded
          ? ssm.getSessionManager(sessionId)
          : undefined;
      const cursor = manager?.hasHiddenHistory()
        ? undefined
        : manager?.getOlderMessagesCursor();
      return cursor
        ? [{ sessionId, machineId, cursor, local, live: true }]
        : [];
    });

  return {
    lead: leadView,
    focused: focusedView,
    loads,
    syncedReads,
    getOlderReads,
    onLoadStart,
    onLoadSettled,
    onSyncedRead,
    onOlderSyncedRead,
  };
}
