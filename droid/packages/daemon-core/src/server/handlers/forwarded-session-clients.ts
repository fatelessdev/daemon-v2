import { isDeepStrictEqual } from 'node:util';

import { z } from 'zod';

import {
  ClientCapabilitiesSchema,
  type ClientCapabilities,
} from '@factory/droid-sdk-core/protocol/droid';
import { SessionOrigin } from '@factory/droid-sdk-core/protocol/session';
import { logWarn } from '@factory/logging';
import {
  loadJsonFileWithBackup,
  mutateJsonFileAtomic,
} from '@factory/runtime/json-store';
import { getErrorKind } from '@factory/utils/errors/errorCode';

import type { ForwardedSessionClient } from './types';

const DEFAULT_CAPACITY = 1000;

/**
 * Least recently forwarded first, one entry per session, under the key the
 * file was first written with. Entries are read one at a time and written
 * back untouched unless their own session changes, so an entry this build
 * cannot read survives its writes, and fields a newer build adds to an entry
 * are ignored.
 */
const ForwardedSessionClientsFileSchema = z.object({
  origins: z.array(z.unknown()),
});

const ForwardedSessionClientEntrySchema = z.object({
  sessionId: z.string(),
  // Builds of different versions share one Factory home. An origin a newer
  // one added reads as none here, so this build still replays the
  // declaration saved beside it.
  origin: z.nativeEnum(SessionOrigin).optional().catch(undefined),
  clientCapabilities: ClientCapabilitiesSchema.optional(),
});

/**
 * The origins whose clients held a non-blocking (async) AskUser set before
 * clients declared it. A build from then saved the origin alone, and its
 * workers offered such sets by that origin. An entry with one of these
 * origins and no declaration is therefore read as that build meant it, and
 * this build never saves one: a client of such an origin that is saved
 * without a declaration is saved as having declared nothing.
 */
const ORIGINS_HOLDING_ASK_USER_SETS_UNDECLARED: ReadonlySet<SessionOrigin> =
  new Set([SessionOrigin.Desktop, SessionOrigin.Web, SessionOrigin.CliTui]);

function heldAskUserSetsUndeclared(origin: SessionOrigin | undefined): boolean {
  return (
    origin !== undefined && ORIGINS_HOLDING_ASK_USER_SETS_UNDECLARED.has(origin)
  );
}

type ForwardedSessionClientsFile = z.infer<
  typeof ForwardedSessionClientsFileSchema
>;

type ForwardedSessionClientEntry = z.infer<
  typeof ForwardedSessionClientEntrySchema
>;

function isForwardedSessionClientsFile(
  data: unknown
): data is ForwardedSessionClientsFile {
  return ForwardedSessionClientsFileSchema.safeParse(data).success;
}

function emptyForwardedSessionClientsFile(): ForwardedSessionClientsFile {
  return { origins: [] };
}

function isEntryFor(entry: unknown, sessionId: string): boolean {
  return (
    typeof entry === 'object' &&
    entry !== null &&
    'sessionId' in entry &&
    entry.sessionId === sessionId
  );
}

/**
 * What the daemon last told each session's worker about the session's
 * clients: the origin of the last load that named one, and what the clients
 * connected at the last load declared together. A load that names no client
 * (see `DroidRequestHandler.namesNoClient`) replays the origin, and a load
 * made while no connected client has declared replays the declaration, so
 * neither reads as an unknown client, or as one that cannot hold a
 * non-blocking (async) AskUser set, to the worker's gate.
 *
 * The file is the only copy. Every change is applied to it under its lock,
 * waiting for the lock without parking the event loop, and every recall reads
 * it, so a restart does not turn the gate off for every session it reopens
 * unattended, and every core sharing the Factory home replays the same
 * client whichever of them recorded it last. A recall never writes, so it
 * cannot race a locked change; the next change repairs a damaged file. The
 * write side is bounded so a long-lived home does not grow with every session
 * it ever loaded: the least recently forwarded session goes first.
 */
export class ForwardedSessionClients {
  private readonly backupPath: string;

  constructor(
    private readonly storePath: string,
    private readonly capacity = DEFAULT_CAPACITY
  ) {
    this.backupPath = `${storePath}.bak`;
  }

  /** What a load told the worker; one that told it nothing leaves the session with none. */
  remember(
    sessionId: string,
    { sessionOriginHint, clientCapabilities }: ForwardedSessionClient
  ): Promise<void> {
    if (sessionOriginHint === undefined && clientCapabilities === undefined) {
      return this.forget(sessionId);
    }
    const declared: ClientCapabilities | undefined =
      clientCapabilities ??
      (heldAskUserSetsUndeclared(sessionOriginHint) ? {} : undefined);
    const entry: ForwardedSessionClientEntry = {
      sessionId,
      ...(sessionOriginHint !== undefined && { origin: sessionOriginHint }),
      ...(declared !== undefined && { clientCapabilities: declared }),
    };
    return this.update((origins) => {
      const last = ForwardedSessionClientEntrySchema.safeParse(origins.at(-1));
      if (last.success && isDeepStrictEqual(last.data, entry)) {
        return undefined;
      }
      return [
        ...origins.filter((each) => !isEntryFor(each, sessionId)),
        entry,
      ].slice(-this.capacity);
    });
  }

  recall(sessionId: string): ForwardedSessionClient {
    const { origins } = loadJsonFileWithBackup(
      this.storePath,
      this.backupPath,
      isForwardedSessionClientsFile,
      emptyForwardedSessionClientsFile,
      { readOnly: true }
    );
    const parsed = ForwardedSessionClientEntrySchema.safeParse(
      origins.find((entry) => isEntryFor(entry, sessionId))
    );
    const { origin, clientCapabilities } = parsed.data ?? {};
    // Read as no declaration, an earlier build's entry would turn its
    // session to blocking (sync) AskUser at the first load made after the
    // update with no client connected, for as long as that worker runs.
    const declared: ClientCapabilities | undefined =
      clientCapabilities ??
      (heldAskUserSetsUndeclared(origin)
        ? { nonBlockingAskUser: true }
        : undefined);
    // Both members are always named, so two recalls, or a recall and a
    // load's own client, compare equal exactly when they say the same.
    return { sessionOriginHint: origin, clientCapabilities: declared };
  }

  forget(sessionId: string): Promise<void> {
    return this.update((origins) => {
      const kept = origins.filter((entry) => !isEntryFor(entry, sessionId));
      return kept.length === origins.length ? undefined : kept;
    });
  }

  /** Saves `next` of the file's current entries; undefined changes nothing. */
  private async update(
    next: (origins: readonly unknown[]) => unknown[] | undefined
  ): Promise<void> {
    try {
      await mutateJsonFileAtomic(
        this.storePath,
        this.backupPath,
        isForwardedSessionClientsFile,
        emptyForwardedSessionClientsFile,
        (file) => {
          const origins = next(file.origins);
          if (origins === undefined) return false;
          file.origins = origins;
          return true;
        }
      );
    } catch (error) {
      logWarn('[Daemon] Could not save forwarded session clients', {
        reason: getErrorKind(error),
      });
    }
  }
}
