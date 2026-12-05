import {
  CreatedSharedSessionGrantResponseSchema,
  ReleaseSharedSessionReservationResponseSchema,
} from '@factory/common/api/act-as-grants';
import { CompactionStateEventSchema } from '@factory/common/session';
import {
  DaemonSendSessionBlockedReason,
  DaemonSessionCodeStatus,
  DaemonSessionTransferEvent,
  DaemonSessionTransferFailureReason,
  DaemonSessionTransferHistory,
  DaemonSessionTransferRefusalReason,
  DaemonSessionTransferStatus,
} from '@factory/droid-sdk-core/protocol/daemon';
import {
  FACTORY_PROTOCOL_VERSION,
  JSONRPC_VERSION,
  LEGACY_FACTORY_API_VERSION,
} from '@factory/droid-sdk-core/protocol/droid';
import { MessageVisibility } from '@factory/droid-sdk-core/protocol/sessionV2';
import { JsonRpcErrorCode } from '@factory/droid-sdk-core/protocol/shared';
import { logInfo, logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { formatRemoteDelegationInstructions } from '@factory/utils/session';

import { getApiErrorStatusCode } from '../../services/ApiClient';
import {
  SESSION_COPY_RELEASE_TIMEOUT_MS,
  SESSION_COPY_RESERVATION_TIMEOUT_MS,
  SESSION_TRANSFER_MAX_COUNT,
  SESSION_TRANSFER_TTL_MS,
} from '../constants/constants';
import { CopyableHistory } from './enums';
import {
  ForwardedDroidRpcError,
  SessionTransferFailure,
  SessionTransferPeerError,
  SessionTransferRefusalError,
} from './errors';
import { readSessionCode } from './session-code';
import {
  buildSummaryHistory,
  emptySessionHistory,
  readCopyableHistory,
  readSessionHistory,
} from './session-history';

import type {
  SessionSendOptions,
  SessionSenderDeps,
  SharedSessionPeer,
} from './types';
import type {
  CreateSharedSessionGrantRequest,
  CreatedSharedSessionGrantResponse,
  ReleaseSharedSessionReservationRequest,
  SharedSessionModelPick,
} from '@factory/common/api/act-as-grants';
import type {
  DaemonCheckSessionCopyRequestParams,
  DaemonCheckSessionCopyResult,
  DaemonImportSessionHeader,
  DaemonSendSessionRequestParams,
  DaemonSendSessionResult,
  DaemonSessionCodeManifest,
  DaemonSessionCodeReadyManifest,
  DaemonSessionTransferProgressNotification,
  DaemonSessionTransferProgressNotificationParams,
} from '@factory/droid-sdk-core/protocol/daemon';

const SHARED_SESSION_GRANTS_PATH = '/api/sessions/shared/grants';
const SHARED_SESSION_RELEASE_PATH = '/api/sessions/shared/grants/release';

/** Copies that ended are remembered this long, for clients that reconnect. */
const ENDED_TRANSFER_RETENTION_MS = SESSION_TRANSFER_TTL_MS;
const MAX_ENDED_TRANSFERS = 32;

type Progress = DaemonSessionTransferProgressNotificationParams;
type Failure = NonNullable<Progress['failure']>;

/** A session read and checked for copying. */
interface PackagedSession {
  pieces: string[];
  header: DaemonImportSessionHeader;
}

/** Why a session will not be copied, with its code when that is why. */
interface BlockedSession {
  blockedReason: DaemonSendSessionBlockedReason;
  code?: DaemonSessionCodeManifest;
}

/** A session's code packed for copying. */
interface ReadyCode {
  manifest: DaemonSessionCodeReadyManifest;
  pieces: string[];
}

/**
 * A session checked for copying: refused, or read with its code's manifest.
 * A copy made from a summary has no history yet; it is summarized after the
 * answer, while the copy runs.
 */
type CheckedSession =
  | { blocked: BlockedSession }
  | {
      code: DaemonSessionCodeManifest | undefined;
      readyCode: ReadyCode | undefined;
      historyPieces: string[] | undefined;
    };

function packSession(
  readyCode: ReadyCode | undefined,
  historyPieces: string[]
): PackagedSession {
  return {
    pieces: [...(readyCode?.pieces ?? []), ...historyPieces],
    header: {
      historyPieceCount: historyPieces.length,
      ...(readyCode && {
        code: {
          manifest: readyCode.manifest,
          pieceCount: readyCode.pieces.length,
        },
      }),
    },
  };
}

/** A shared session's delegation instructions, with where copied code came from. */
function sessionCopyInstructions(
  settings: NonNullable<CreatedSharedSessionGrantResponse['sessionSettings']>,
  code: DaemonSessionCodeReadyManifest | undefined
): string | undefined {
  return formatRemoteDelegationInstructions(
    settings,
    code
      ? [
          `Your working directory holds a copy of the original session's code from ${code.repository}, on a new branch cut from ${code.branch ? `branch ${code.branch}` : 'a detached HEAD'}${code.changedFileCount > 0 ? ', with its uncommitted changes' : ''}.`,
          ...(code.emptySubmodules.length > 0
            ? [
                `These submodules were not copied and are empty: ${code.emptySubmodules.join(', ')}. Run \`git submodule update --init\` if you need them.`,
              ]
            : []),
        ]
      : []
  );
}

function toProgressNotification(
  params: Progress
): DaemonSessionTransferProgressNotification {
  return {
    type: 'notification',
    jsonrpc: JSONRPC_VERSION,
    factoryApiVersion: LEGACY_FACTORY_API_VERSION,
    factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
    method: DaemonSessionTransferEvent.PROGRESS,
    params,
  };
}

/**
 * Copies sessions into new shared sessions on agent profiles' Computers,
 * daemon to daemon. A copy is checked and packaged before anything is
 * reserved, then reserved with this daemon's own credential and sent, piece
 * by piece, over a connection the copy's create grant authenticates. Each
 * step is broadcast as progress, and a client that connects is sent the
 * latest step of every copy still running or recently ended.
 */
export class SessionSender {
  private readonly deps: SessionSenderDeps;

  /** The latest progress of each copy, by copy id, in start order. */
  private readonly transfers = new Map<
    string,
    { progress: Progress; endedAt?: number }
  >();

  constructor(deps: SessionSenderDeps) {
    this.deps = deps;
  }

  /** Runs the checks of a send, without a pack and reserving nothing. */
  async check(
    params: DaemonCheckSessionCopyRequestParams
  ): Promise<DaemonCheckSessionCopyResult> {
    const checked = await this.package(params, { checkOnly: true });
    if ('blocked' in checked) return checked.blocked;
    return checked.code ? { code: checked.code } : {};
  }

  async send(
    params: DaemonSendSessionRequestParams,
    options: SessionSendOptions = {}
  ): Promise<DaemonSendSessionResult> {
    const { sessionId } = params;
    const fromSummary = params.history === DaemonSessionTransferHistory.Summary;
    if (!this.deps.connectPeer) {
      throw new MetaError('This Droid cannot send sessions to other Computers');
    }
    if (this.inFlightCount() >= SESSION_TRANSFER_MAX_COUNT) {
      return { blockedReason: DaemonSendSessionBlockedReason.Busy };
    }
    const { copySessionId } = params;
    if (this.transfers.has(copySessionId)) {
      throw new MetaError('A session copy with this id was already sent', {
        sessionId: copySessionId,
      });
    }
    // Reported before the slow reads, so a client whose answer is lost
    // still finds the copy in its replay, and it holds an in-flight slot.
    this.report({
      copySessionId,
      sourceSessionId: sessionId,
      status: fromSummary
        ? DaemonSessionTransferStatus.Summarizing
        : DaemonSessionTransferStatus.Reserving,
    });
    // Ends a copy that stopped before reserving, for a client that lost the
    // answer and follows the copy instead.
    const endUnsent = () =>
      this.report({
        copySessionId,
        sourceSessionId: sessionId,
        status: DaemonSessionTransferStatus.Failed,
        failure: { reason: DaemonSessionTransferFailureReason.Unknown },
      });
    let packaged: CheckedSession;
    try {
      packaged = await this.package(params, { checkOnly: false });
    } catch (error) {
      endUnsent();
      throw error;
    }
    if ('blocked' in packaged) {
      endUnsent();
      return packaged.blocked;
    }
    void this.copy(copySessionId, params, packaged, options);
    return {
      ...(packaged.code && { code: packaged.code }),
      copySessionId,
    };
  }

  /**
   * Reads and checks a session for copying: the answer for a session it
   * would not copy, or the read session, without a pack for `checkOnly`.
   * A copy made from a summary never reads the transcript here, so the
   * history size limit does not apply to it.
   */
  private async package(
    {
      sessionId,
      includeCode,
      history: historyMode,
    }: DaemonCheckSessionCopyRequestParams &
      Pick<DaemonSendSessionRequestParams, 'history'>,
    { checkOnly }: { checkOnly: boolean }
  ): Promise<CheckedSession> {
    const code = includeCode
      ? await readSessionCode(sessionId, this.deps.codeSource, { checkOnly })
      : undefined;
    if (code?.manifest.status === DaemonSessionCodeStatus.Blocked) {
      return {
        blocked: {
          code: code.manifest,
          blockedReason: DaemonSendSessionBlockedReason.Code,
        },
      };
    }
    const readyCode =
      code?.manifest.status === DaemonSessionCodeStatus.Ready && code.pieces
        ? { manifest: code.manifest, pieces: code.pieces }
        : undefined;
    if (historyMode === DaemonSessionTransferHistory.Summary) {
      const copyable = await readCopyableHistory(sessionId);
      switch (copyable) {
        case CopyableHistory.Unanswered:
          return {
            blocked: {
              ...(code && { code: code.manifest }),
              blockedReason: DaemonSendSessionBlockedReason.NoHistory,
            },
          };
        // A session no one has sent a message in has nothing to summarize.
        case CopyableHistory.Empty:
          return {
            code: code?.manifest,
            readyCode,
            historyPieces: emptySessionHistory(),
          };
        case CopyableHistory.Turns:
          return { code: code?.manifest, readyCode, historyPieces: undefined };
        default:
          return copyable satisfies never;
      }
    }
    const history = await readSessionHistory(sessionId).then(
      (pieces) => ({ pieces }),
      (error: unknown) => {
        if (!(error instanceof SessionTransferRefusalError)) throw error;
        return { refusal: error.reason };
      }
    );
    if ('refusal' in history) {
      return {
        blocked: {
          ...(code && { code: code.manifest }),
          blockedReason:
            history.refusal === DaemonSessionTransferRefusalReason.TooLarge
              ? DaemonSendSessionBlockedReason.HistoryTooLarge
              : DaemonSendSessionBlockedReason.NoHistory,
        },
      };
    }
    return {
      code: code?.manifest,
      readyCode,
      historyPieces: history.pieces,
    };
  }

  /** Sends the latest progress of every copy a reconnecting client may follow. */
  replay(send: (message: DaemonSessionTransferProgressNotification) => void) {
    this.pruneEnded();
    for (const { progress } of this.transfers.values()) {
      send(toProgressNotification(progress));
    }
  }

  private inFlightCount(): number {
    let count = 0;
    for (const transfer of this.transfers.values()) {
      if (transfer.endedAt === undefined) count++;
    }
    return count;
  }

  private pruneEnded(): void {
    const cutoff = Date.now() - ENDED_TRANSFER_RETENTION_MS;
    const ended = [...this.transfers].filter(
      ([, transfer]) => transfer.endedAt !== undefined
    );
    ended.forEach(([copySessionId, transfer], index) => {
      if (
        (transfer.endedAt ?? 0) <= cutoff ||
        index < ended.length - MAX_ENDED_TRANSFERS
      ) {
        this.transfers.delete(copySessionId);
      }
    });
  }

  private report(progress: Progress): void {
    const ended =
      progress.status === DaemonSessionTransferStatus.Done ||
      progress.status === DaemonSessionTransferStatus.Failed;
    this.transfers.set(progress.copySessionId, {
      progress,
      ...(ended && { endedAt: Date.now() }),
    });
    if (ended) this.pruneEnded();
    this.deps.broadcast(toProgressNotification(progress));
  }

  private async copy(
    copySessionId: string,
    params: DaemonSendSessionRequestParams,
    {
      readyCode,
      historyPieces,
    }: Extract<CheckedSession, { readyCode: unknown }>,
    options: SessionSendOptions
  ): Promise<void> {
    const sourceSessionId = params.sessionId;
    let reserved = false;
    let releaseReservation = false;
    let peer: SharedSessionPeer | undefined;
    try {
      let packaged: PackagedSession;
      if (historyPieces) {
        packaged = packSession(readyCode, historyPieces);
      } else {
        // Summarized before reserving, so a failed summary never reserves
        // a session or wakes the profile Computer.
        packaged = packSession(
          readyCode,
          await SessionSender.summarize(options)
        );
        this.report({
          copySessionId,
          sourceSessionId,
          status: DaemonSessionTransferStatus.Reserving,
        });
      }
      const reservation = await this.reserve(
        copySessionId,
        params,
        options.modelPick
      );
      reserved = true;
      const { relayClientUrl, providerType } = reservation;
      if (!relayClientUrl || !providerType) {
        throw new SessionTransferFailure({
          reason: DaemonSessionTransferFailureReason.ProfileComputerUnreachable,
        });
      }
      this.report({
        copySessionId,
        sourceSessionId,
        status: DaemonSessionTransferStatus.Connecting,
      });
      peer = await this.connect({
        ...reservation,
        relayClientUrl,
        providerType,
      });
      await this.sendPieces(peer, copySessionId, params, packaged);
      const instructions = sessionCopyInstructions(
        reservation.sessionSettings ?? {},
        packaged.header.code?.manifest
      );
      if (instructions) {
        // The copy already started, so a failed send leaves it running
        // without them rather than failing it.
        try {
          await peer.addUserMessage({
            sessionId: copySessionId,
            text: instructions,
            visibility: MessageVisibility.LLMOnly,
            skipAgentLoop: true,
          });
        } catch (error) {
          logWarn('[Daemon] Failed to give a session copy its instructions', {
            sessionId: copySessionId,
            cause: error,
          });
        }
      }
      logInfo('[Daemon] Session copy started', {
        sessionId: sourceSessionId,
        newSessionId: copySessionId,
      });
      this.report({
        copySessionId,
        sourceSessionId,
        status: DaemonSessionTransferStatus.Done,
        target: {
          computerId: reservation.computerId,
          relayClientUrl,
          providerType,
          ...(reservation.computerIdentity && {
            computerIdentity: reservation.computerIdentity,
          }),
        },
      });
    } catch (error) {
      const failure =
        error instanceof SessionTransferFailure
          ? error.failure
          : { reason: DaemonSessionTransferFailureReason.Unknown };
      logWarn('[Daemon] Session copy failed', {
        sessionId: sourceSessionId,
        newSessionId: copySessionId,
        reason: failure.reason,
        cause: error instanceof SessionTransferFailure ? error.cause : error,
      });
      // A last piece that went unanswered may still be starting the copy on
      // the profile Computer, so its reservation is left to the backend's
      // stale-allocation prune rather than freed under it.
      const mayStillStart =
        failure.reason === DaemonSessionTransferFailureReason.StartFailed &&
        !(
          error instanceof SessionTransferFailure &&
          error.cause instanceof SessionTransferPeerError
        );
      releaseReservation = reserved && !mayStillStart;
      this.report({
        copySessionId,
        sourceSessionId,
        status: DaemonSessionTransferStatus.Failed,
        failure,
      });
    } finally {
      peer?.close();
    }
    if (releaseReservation) await this.release(copySessionId);
  }

  /**
   * The history of a copy made from a summary: the session's `/handoff`
   * summary for the copy's Droid, then a short summary of it for the
   * people who join. The transcript itself is never sent, and no summary
   * text is logged.
   */
  private static async summarize({
    openSummarySource,
  }: SessionSendOptions): Promise<string[]> {
    try {
      if (!openSummarySource) {
        throw new MetaError('No way to summarize this session is configured');
      }
      const source = await openSummarySource();
      const { compactionState } = await source.getHandoffSummary();
      const parsed = CompactionStateEventSchema.safeParse(compactionState);
      if (!parsed.success) {
        throw new MetaError('The handoff summary is not a compaction state');
      }
      const { text } = await source.summarizeForMembers({
        handoffSummary: parsed.data.summaryText,
      });
      if (!text.trim()) {
        throw new MetaError('The summary for members is empty');
      }
      return buildSummaryHistory(parsed.data, text);
    } catch (error) {
      throw new SessionTransferFailure(
        {
          reason:
            error instanceof ForwardedDroidRpcError &&
            error.code === JsonRpcErrorCode.CONFLICT
              ? DaemonSessionTransferFailureReason.TurnInProgress
              : DaemonSessionTransferFailureReason.SummaryFailed,
        },
        { cause: error }
      );
    }
  }

  /**
   * Reserves the copy with the source's model. A model the backend refuses
   * for the copy's agent profile (a 400, which holds no slot) is dropped and
   * the profile's default model is used instead, so the copy still starts.
   */
  private async reserve(
    copySessionId: string,
    { agentProfileId, supersedesSessionId }: DaemonSendSessionRequestParams,
    modelPick: SharedSessionModelPick | undefined
  ): Promise<CreatedSharedSessionGrantResponse> {
    const apiClient = this.deps.getApiClient();
    let response: unknown;
    try {
      if (!apiClient) {
        throw new MetaError('API client is not initialized');
      }
      const body: CreateSharedSessionGrantRequest = {
        create: true,
        requestedSessionId: copySessionId,
        ...(agentProfileId && { agentProfileId }),
        ...(supersedesSessionId && { supersedesSessionId }),
      };
      const post = async (request: CreateSharedSessionGrantRequest) =>
        (
          await apiClient.post(
            SHARED_SESSION_GRANTS_PATH,
            request,
            undefined,
            AbortSignal.timeout(SESSION_COPY_RESERVATION_TIMEOUT_MS)
          )
        ).data;
      if (modelPick?.model) {
        try {
          response = await post({ ...body, ...modelPick });
        } catch (error) {
          if (getApiErrorStatusCode(error) !== 400) throw error;
          // The refusal names the model, and a custom model's name is
          // customer-defined, so the error is kept out of the log.
          logWarn(
            "[Daemon] The copy's agent profile refused the source session's model; using the profile default",
            { sessionId: copySessionId, statusCode: 400 }
          );
          response = await post(body);
        }
      } else {
        response = await post(body);
      }
    } catch (error) {
      throw new SessionTransferFailure(
        { reason: DaemonSessionTransferFailureReason.ReservationFailed },
        { cause: error }
      );
    }
    const reservation =
      CreatedSharedSessionGrantResponseSchema.safeParse(response);
    if (!reservation.success) {
      throw new SessionTransferFailure({
        reason: DaemonSessionTransferFailureReason.ReservationFailed,
      });
    }
    if (reservation.data.sessionId !== copySessionId) {
      // A backend that ignores the requested id reserved another session,
      // which the client was never told about; it is released unused.
      void this.release(reservation.data.sessionId);
      throw new SessionTransferFailure({
        reason: DaemonSessionTransferFailureReason.ReservationFailed,
      });
    }
    return reservation.data;
  }

  private async connect(
    reservation: CreatedSharedSessionGrantResponse & { relayClientUrl: string }
  ): Promise<SharedSessionPeer> {
    const { connectPeer } = this.deps;
    try {
      if (!connectPeer) {
        throw new MetaError('No way to reach other Computers is configured');
      }
      return await connectPeer(reservation);
    } catch (error) {
      throw new SessionTransferFailure(
        {
          reason: DaemonSessionTransferFailureReason.ProfileComputerUnreachable,
        },
        { cause: error }
      );
    }
  }

  /**
   * Sends every piece in order; the last one starts the copy, and its answer
   * waits for the start.
   */
  private async sendPieces(
    peer: SharedSessionPeer,
    copySessionId: string,
    { sessionId: sourceSessionId, title }: DaemonSendSessionRequestParams,
    { pieces, header }: PackagedSession
  ): Promise<void> {
    const pieceCount = pieces.length;
    for (const [pieceIndex, data] of pieces.entries()) {
      const isLast = pieceIndex === pieceCount - 1;
      this.report({
        copySessionId,
        sourceSessionId,
        status: isLast
          ? DaemonSessionTransferStatus.Starting
          : DaemonSessionTransferStatus.Sending,
      });
      try {
        await peer.importSession({
          sessionId: copySessionId,
          sourceSessionId,
          pieceIndex,
          pieceCount,
          ...(pieceIndex === 0 && { header }),
          data,
          ...(isLast && title !== undefined && { title }),
        });
      } catch (error) {
        throw new SessionTransferFailure(
          SessionSender.pieceFailure(error, {
            isLast,
            isEmptyHistory: header.historyPieceCount === 1 && data === '',
          }),
          {
            cause: error,
          }
        );
      }
    }
  }

  private static pieceFailure(
    error: unknown,
    { isLast, isEmptyHistory }: { isLast: boolean; isEmptyHistory: boolean }
  ): Failure {
    if (error instanceof SessionTransferPeerError) {
      // A Droid that predates empty copies refuses their one empty piece as
      // invalid history; only an update lets it take one.
      if (
        error.unsupported ||
        (isEmptyHistory &&
          error.refusalReason ===
            DaemonSessionTransferRefusalReason.InvalidHistory)
      ) {
        return {
          reason: DaemonSessionTransferFailureReason.ProfileComputerOutdated,
        };
      }
      if (error.refusalReason) {
        return {
          reason: DaemonSessionTransferFailureReason.Refused,
          refusalReason: error.refusalReason,
        };
      }
    }
    return {
      reason: isLast
        ? DaemonSessionTransferFailureReason.StartFailed
        : DaemonSessionTransferFailureReason.Unknown,
    };
  }

  /**
   * Frees a reservation whose session never started; the backend refuses
   * one that did, and its stale-allocation prune reclaims one this misses.
   */
  private async release(sessionId: string): Promise<void> {
    try {
      const apiClient = this.deps.getApiClient();
      if (!apiClient) return;
      const body: ReleaseSharedSessionReservationRequest = { sessionId };
      const response = await apiClient.post(
        SHARED_SESSION_RELEASE_PATH,
        body,
        undefined,
        AbortSignal.timeout(SESSION_COPY_RELEASE_TIMEOUT_MS)
      );
      const parsed = ReleaseSharedSessionReservationResponseSchema.safeParse(
        response.data
      );
      logInfo('[Daemon] Released a session copy reservation', {
        sessionId,
        success: parsed.success && parsed.data.released,
      });
    } catch (error) {
      logWarn('[Daemon] Failed to release a session copy reservation', {
        sessionId,
        cause: error,
      });
    }
  }
}
