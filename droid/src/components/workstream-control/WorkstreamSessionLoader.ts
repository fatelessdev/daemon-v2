import { BackendRoute } from '@factory/common/api/backend';
import { SessionLoadState } from '@factory/droid-sdk-core/protocol/daemon';
import { logWarn } from '@factory/logging';

import { readBackendSessionMessagePage } from '@/api/sessions';
import { WORKSTREAM_CONTROL_SYNCED_PAGE_SIZE } from '@/components/workstream-control/constants';
import type {
  WorkstreamSessionLoad,
  WorkstreamSyncedTranscript,
} from '@/components/workstream-control/types';
import { useMountEffect } from '@/hooks/useMountEffect';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import { logRemoteCall } from '@/services/droids-view/droidState';
import {
  RemoteCallSource,
  RemoteCallTarget,
} from '@/services/droids-view/enums';
import { getRemoteSessionWarmer } from '@/services/droids-view/RemoteSessionWarmer';
import { getMachineInventory } from '@/services/machines/MachineInventory';
import { getRoutableMachines } from '@/services/machines/utils';
import { MissionRosterCallReason } from '@/services/mission-v2/enums';

import type { FactoryDroidMessage } from '@factory/droid-sdk-core/protocol/sessionV2';

function loadParticipant(sessionId: string): Promise<boolean> {
  return getTuiDaemonAdapter()
    .loadSession({
      sessionId,
      sessionOriginHint: undefined,
      background: true,
    })
    .then(
      () => true,
      (error: unknown) => {
        logWarn('[WorkstreamControl] Could not load a participant', {
          sessionId,
          cause: error,
        });
        return false;
      }
    );
}

/**
 * Loads a participant's live session, after `delayMs`, and reports when the
 * load starts and whether it loaded. Unmounting before the delay ends skips
 * the load; one already started runs on. On a computer it loads through the
 * roster's warmer, which shares its loads and never wakes the computer; a
 * load there starts a worker if its daemon closed the session. Either way it
 * loads as the warmer does, in the background: a participant keeps asking
 * the user for permissions and keeps its attribution.
 */
export function WorkstreamSessionLoader({
  load: { sessionId, remoteMachineId, delayMs },
  onStart,
  onSettled,
}: {
  load: WorkstreamSessionLoad;
  onStart: (startedId: string) => void;
  onSettled: (settledId: string, loaded: boolean) => void;
}): null {
  useMountEffect(() => {
    const start = () => {
      onStart(sessionId);
      const done =
        remoteMachineId === undefined
          ? loadParticipant(sessionId)
          : getRemoteSessionWarmer().load(
              sessionId,
              remoteMachineId,
              RemoteCallSource.MissionRoster
            ).done;
      void done.then((loaded) => onSettled(sessionId, loaded));
    };
    if (delayMs <= 0) {
      start();
      return undefined;
    }
    const timer = setTimeout(start, delayMs);
    return () => clearTimeout(timer);
  });
  return null;
}

/** Older pages of loaded sessions in flight, so a pane shown again shares one. */
const olderLiveReads = new Map<string, Promise<void>>();

/**
 * Reads the page of a loaded session's history older than `cursor`, from
 * the daemon that owns it, into its store, as desktop does when its chat
 * scrolls up. A page that lands after another read moved the store's cursor
 * is dropped, and one that lands after the session loaded again is read again.
 */
function readOlderLivePage(sessionId: string, cursor: string): Promise<void> {
  const adapter = getTuiDaemonAdapter();
  const ssm = adapter.getSessionStateManager();
  const loadRevision = ssm.getLoadStateRevision(sessionId);
  const key = `${sessionId}\n${cursor}\n${loadRevision}`;
  const running = olderLiveReads.get(key);
  if (running) return running;
  const readPage = (pageCursor: string | undefined) =>
    adapter.getOlderMessagesPage({
      sessionId,
      cursor: pageCursor,
      limit: WORKSTREAM_CONTROL_SYNCED_PAGE_SIZE,
    });
  const read = (async () => {
    const first = await readPage(cursor);
    // The transcript doesn't hold the cursor's row (not saved yet, or gone),
    // so its newest saved page is read instead.
    const page = first.cursorUnplaced ? await readPage(undefined) : first;
    const manager = ssm.getSessionManager(sessionId);
    if (
      !manager ||
      ssm.getSessionLoadState(sessionId) !== SessionLoadState.Loaded ||
      manager.getOlderMessagesCursor() !== cursor
    ) {
      return;
    }
    if (ssm.getLoadStateRevision(sessionId) !== loadRevision) {
      return readOlderLivePage(sessionId, cursor);
    }
    ssm.loadSession(
      sessionId,
      manager.getMachineId(),
      page.messages.toReversed(),
      { hasOlderMessages: page.hasMore }
    );
  })()
    .catch((error: unknown) => {
      logWarn('[WorkstreamControl] Could not read older loaded messages', {
        sessionId,
        cause: error,
      });
    })
    .finally(() => olderLiveReads.delete(key));
  olderLiveReads.set(key, read);
  return read;
}

/**
 * Reads the page of a loaded participant's history older than `cursor` into
 * its store, once; a read that fails is tried again when the pane next
 * reaches the top.
 */
export function WorkstreamOlderLiveReader({
  sessionId,
  cursor,
}: {
  sessionId: string;
  cursor: string;
}): null {
  useMountEffect(() => {
    void readOlderLivePage(sessionId, cursor);
  });
  return null;
}
interface SyncedPage {
  /** Newest first. */
  messages: FactoryDroidMessage[];
  nextCursor: string | null;
}

/** Reads in flight, so a pane shown again while its read runs shares it. */
const syncedReads = new Map<string, Promise<SyncedPage | null>>();

/**
 * A page of this machine's transcript file, read by its daemon straight from
 * disk: it starts no worker and changes nothing.
 */
async function readLocalPage(
  sessionId: string,
  cursor: string | undefined
): Promise<SyncedPage> {
  const page = await getTuiDaemonAdapter().getSessionMessages({
    sessionId,
    limit: WORKSTREAM_CONTROL_SYNCED_PAGE_SIZE,
    cursor,
  });
  return { messages: page.messages, nextCursor: page.nextCursor ?? null };
}

function readBackendPage(
  sessionId: string,
  machineId: string,
  cursor: string | undefined
): Promise<SyncedPage> {
  logRemoteCall({
    source: RemoteCallSource.MissionRoster,
    target: RemoteCallTarget.Backend,
    method: BackendRoute.ListSessionMessages,
    machine: {
      id: machineId,
      machines: getRoutableMachines(getMachineInventory().getState()),
    },
    reason: MissionRosterCallReason.SyncedTranscript,
  });
  return readBackendSessionMessagePage({
    sessionId,
    limit: WORKSTREAM_CONTROL_SYNCED_PAGE_SIZE,
    cursor,
  });
}

/**
 * A page of a participant's stored transcript, newest first, from `cursor`
 * (the latest without one): Cloud Sync's copy, read from the backend without
 * reaching its machine, or with `local`, this machine's transcript file.
 * Resolves null when the read fails.
 */
function readWorkstreamSyncedPage(
  sessionId: string,
  machineId: string,
  cursor: string | undefined,
  local: boolean
): Promise<SyncedPage | null> {
  const key = `${sessionId}\n${cursor ?? ''}\n${local}`;
  const running = syncedReads.get(key);
  if (running) return running;
  const read = (
    local
      ? readLocalPage(sessionId, cursor)
      : readBackendPage(sessionId, machineId, cursor)
  )
    .catch((error: unknown) => {
      logWarn(
        local
          ? '[WorkstreamControl] Could not read a local transcript'
          : '[WorkstreamControl] Could not read a synced transcript',
        { sessionId, cause: error }
      );
      return null;
    })
    .finally(() => syncedReads.delete(key));
  syncedReads.set(key, read);
  return read;
}

/**
 * Reads one page of a participant's stored transcript once (Cloud Sync's
 * copy, or with `local` this machine's file), after `delayMs`, the latest
 * or the one older than `cursor`, and reports it; one it can't read, or
 * that has no messages, is reported failed. Unmounting before the delay ends
 * skips the read, and after it, the report.
 */
export function WorkstreamSyncedReader({
  sessionId,
  machineId,
  cursor,
  delayMs = 0,
  local = false,
  onRead,
}: {
  sessionId: string;
  machineId: string;
  cursor?: string;
  delayMs?: number;
  local?: boolean;
  onRead: (readId: string, transcript: WorkstreamSyncedTranscript) => void;
}): null {
  useMountEffect(() => {
    // A pane shown again while its read runs shares the read, so the reader
    // it replaced must not report the same page a second time.
    let mounted = true;
    const read = () => {
      void readWorkstreamSyncedPage(sessionId, machineId, cursor, local).then(
        (page) => {
          if (!mounted) return;
          onRead(
            sessionId,
            page && page.messages.length > 0
              ? {
                  messages: page.messages.toReversed(),
                  nextCursor: page.nextCursor,
                  failed: false,
                }
              : { messages: [], nextCursor: null, failed: true }
          );
        }
      );
    };
    if (delayMs <= 0) {
      read();
      return () => {
        mounted = false;
      };
    }
    const timer = setTimeout(read, delayMs);
    return () => {
      mounted = false;
      clearTimeout(timer);
    };
  });
  return null;
}
