import { DaemonSessionTransferRefusalReason } from '@factory/droid-sdk-core/protocol/daemon';
import { JsonRpcErrorCode } from '@factory/droid-sdk-core/protocol/shared';

import {
  SESSION_CODE_MAX_BASE64_BYTES,
  SESSION_HISTORY_MAX_BYTES,
  SESSION_TRANSFER_MAX_COUNT,
  SESSION_TRANSFER_TTL_MS,
} from '../constants/constants';
import { SessionTransferRefusalError } from './errors';
import { BoundedExpiringMap } from './expiring-map';
import { staysInRepository } from './session-code';
import { assembleSessionHistory } from './session-history';

import type { IAuthedDaemonConnection } from '../types';
import type {
  ConnectionPrincipal,
  ImportedSession,
  StagedSessionImport,
} from './types';
import type { DaemonImportSessionRequestParams } from '@factory/droid-sdk-core/protocol/daemon';

export function connectionPrincipal(
  context: IAuthedDaemonConnection
): ConnectionPrincipal {
  return {
    userId: context.user.userId,
    orgId: context.user.orgId,
    operatorUserId: context.user.operator?.userId,
  };
}

export function isSamePrincipal(
  a: ConnectionPrincipal,
  b: ConnectionPrincipal
): boolean {
  return (
    a.userId === b.userId &&
    a.orgId === b.orgId &&
    a.operatorUserId === b.operatorUserId
  );
}

function refuse(
  message: string,
  reason: DaemonSessionTransferRefusalReason,
  sessionId: string
): SessionTransferRefusalError {
  return new SessionTransferRefusalError(message, {
    code: JsonRpcErrorCode.INVALID_PARAMS,
    reason,
    sessionId,
  });
}

/**
 * Stages the pieces another daemon sends of a session to copy, each small
 * enough for one frame: piece 0's header says how many code pieces come
 * first and how many transcript pieces follow. Stagings are capped in size
 * and count, and expire.
 */
export class SessionImports {
  private readonly staged = new BoundedExpiringMap<StagedSessionImport>(
    SESSION_TRANSFER_MAX_COUNT
  );

  /**
   * Stages one piece for the session `sessionId` will be, and once the last
   * one has arrived returns the whole import, validated and no longer
   * staged.
   */
  stagePiece(
    params: DaemonImportSessionRequestParams,
    principal: ConnectionPrincipal
  ): ImportedSession | undefined {
    const { sessionId, sourceSessionId, pieceIndex, pieceCount, data } = params;
    if (pieceIndex === 0) {
      this.startStaging(params, principal);
    }
    const staged = this.staged.get(sessionId);
    if (
      !staged ||
      pieceIndex >= pieceCount ||
      staged.pieces.length !== pieceIndex ||
      staged.pieceCount !== pieceCount ||
      staged.sourceSessionId !== sourceSessionId ||
      !isSamePrincipal(staged.principal, principal)
    ) {
      throw refuse(
        'Session piece does not follow the previous one',
        DaemonSessionTransferRefusalReason.ChunkOutOfOrder,
        sessionId
      );
    }
    const codePieceCount = staged.header.code?.pieceCount ?? 0;
    const bytes = Buffer.byteLength(data, 'utf8');
    if (pieceIndex < codePieceCount) {
      staged.codeBytes += bytes;
    } else {
      staged.historyBytes += bytes;
    }
    if (
      staged.codeBytes > SESSION_CODE_MAX_BASE64_BYTES ||
      staged.historyBytes > SESSION_HISTORY_MAX_BYTES
    ) {
      this.staged.delete(sessionId);
      throw refuse(
        'Session is too large to import',
        DaemonSessionTransferRefusalReason.TooLarge,
        sessionId
      );
    }
    staged.pieces.push(data);
    if (staged.pieces.length < pieceCount) return undefined;

    this.staged.delete(sessionId);
    const { code } = staged.header;
    return {
      sourceSessionId,
      history: assembleSessionHistory(
        staged.pieces.slice(codePieceCount),
        sessionId
      ),
      ...(code && {
        code: {
          manifest: code.manifest,
          pack: Buffer.concat(
            staged.pieces
              .slice(0, codePieceCount)
              .map((piece) => Buffer.from(piece, 'base64'))
          ),
        },
      }),
    };
  }

  /** Piece 0 replaces any staging of `sessionId`, with its header checked. */
  private startStaging(
    params: DaemonImportSessionRequestParams,
    principal: ConnectionPrincipal
  ): void {
    const { sessionId, sourceSessionId, pieceCount, header } = params;
    if (
      !header ||
      header.historyPieceCount + (header.code?.pieceCount ?? 0) !== pieceCount
    ) {
      throw refuse(
        'A session import starts with a header that counts its pieces',
        DaemonSessionTransferRefusalReason.ChunkOutOfOrder,
        sessionId
      );
    }
    // Only its own sender may restart a staging, or anyone could cut short a
    // copy in progress.
    const existing = this.staged.get(sessionId);
    if (existing && !isSamePrincipal(existing.principal, principal)) {
      throw refuse(
        'Another sender is importing this session',
        DaemonSessionTransferRefusalReason.ChunkOutOfOrder,
        sessionId
      );
    }
    if (header.code && !staysInRepository(header.code.manifest)) {
      throw refuse(
        'Session code does not match its manifest',
        DaemonSessionTransferRefusalReason.InvalidCode,
        sessionId
      );
    }
    // Every copy one user sends here shares a principal, so its stagings may
    // run side by side. Once the slots every member shares are full, the
    // member's own oldest staging gives way, so its abandoned copies never
    // lock other members out; another principal's staging never does, as its
    // sender would see the rest of its pieces refused.
    if (!this.staged.hasRoomFor(sessionId)) {
      const ownStagedId = [...this.staged.keys()].find((stagedId) => {
        const other = this.staged.get(stagedId);
        return (
          stagedId !== sessionId &&
          other !== undefined &&
          isSamePrincipal(other.principal, principal)
        );
      });
      if (ownStagedId !== undefined) this.staged.delete(ownStagedId);
    }
    if (!this.staged.hasRoomFor(sessionId)) {
      throw refuse(
        'Too many session imports are in progress',
        DaemonSessionTransferRefusalReason.Busy,
        sessionId
      );
    }
    // Later pieces update this entry in place, so they cannot extend its
    // deadline.
    this.staged.set(
      sessionId,
      {
        sourceSessionId,
        principal,
        pieceCount,
        header,
        pieces: [],
        codeBytes: 0,
        historyBytes: 0,
      },
      Date.now() + SESSION_TRANSFER_TTL_MS
    );
  }
}
