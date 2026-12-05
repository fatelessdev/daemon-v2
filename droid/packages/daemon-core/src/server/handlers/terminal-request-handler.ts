import { InvalidSessionCwdError } from '@factory/droid-sdk';
import {
  DaemonCloseTerminalRequestParamsSchema,
  CloseTerminalResult,
  DaemonCreateTerminalRequestParamsSchema,
  CreateTerminalResult,
  CreateTerminalError,
  DaemonDroidEvent,
  DaemonListTerminalsRequestParamsSchema,
  DaemonTerminalEvent,
  ListTerminalsResult,
  DaemonResizeRequestParamsSchema,
  ResizeResult,
  DaemonTerminalMethod,
  DaemonWriteDataRequestParamsSchema,
  WriteDataResult,
} from '@factory/droid-sdk-core/protocol/daemon';
import {
  FACTORY_PROTOCOL_VERSION,
  JSONRPC_VERSION,
  LEGACY_FACTORY_API_VERSION,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  InvalidCwdReason,
  JsonRpcBaseNotification,
  JsonRpcErrorCode,
  JsonRpcBaseRequest,
} from '@factory/droid-sdk-core/protocol/shared';
import { logException, logInfo, logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';

import { TerminalSpawnFailureReason } from '../../terminal/enums';
import { InvalidTerminalDimensionsError } from '../../terminal/errors';
import {
  getTerminalSpawnFailureReason,
  TerminalManager,
} from '../../terminal/terminal-manager';
import {
  getSharedSessionScope,
  isSharedSessionViewer,
} from '../auth/shared-session';
import {
  createInternalErrorResponse,
  createMethodNotFoundResponse,
} from '../envelope-helpers';
import { BaseRequestHandler } from './base-request-handler';

import type { ConnectionCleanupHook, IAuthedDaemonConnection } from '../types';
import type { BaseResponse } from './types';

const ORPHAN_CLEANUP_INTERVAL_MS = 30 * 60 * 1000;

const TERMINAL_SPAWN_FAILURE_MESSAGES: Record<
  TerminalSpawnFailureReason,
  string
> = {
  [TerminalSpawnFailureReason.MissingShell]:
    'Could not start terminal because the configured shell was not found. Install a supported shell or check your SHELL setting.',
  [TerminalSpawnFailureReason.PtySpawnFailed]:
    'Could not start terminal because the system terminal (PTY) failed to initialize. Check system PTY availability and permissions, then try again.',
};

interface TerminalRequestHandlerOptions {
  /** A loaded session's working directory, where members' shells start. */
  getSessionCwd: (sessionId: string) => string | undefined;
}

export class TerminalRequestHandler extends BaseRequestHandler {
  private readonly terminalManager: TerminalManager;

  private readonly getSessionCwd: TerminalRequestHandlerOptions['getSessionCwd'];

  constructor(
    terminalManager: TerminalManager,
    { getSessionCwd }: TerminalRequestHandlerOptions
  ) {
    super();
    this.terminalManager = terminalManager;
    this.getSessionCwd = getSessionCwd;

    this.terminalManager.on(
      DaemonTerminalEvent.DATA,
      (terminalId: string, data: string) => {
        const sessionId = this.terminalManager.getSessionId(terminalId);
        if (!sessionId) {
          logWarn(
            '[Daemon] Terminal has no associated sessionId (data event)',
            {
              terminalId,
            }
          );
          return;
        }
        this.broadcast(terminalId, {
          factoryApiVersion: LEGACY_FACTORY_API_VERSION,
          factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
          jsonrpc: JSONRPC_VERSION,
          type: 'notification',
          method: DaemonDroidEvent.SESSION_NOTIFICATION,
          params: {
            sessionId,
            notification: {
              type: DaemonTerminalEvent.DATA,
              terminalId,
              data,
            },
          },
        });
      }
    );

    this.terminalManager.on(
      DaemonTerminalEvent.EXIT,
      (terminalId: string, exitCode: number, signal: string) => {
        const sessionId = this.terminalManager.getSessionId(terminalId);
        if (!sessionId) {
          logWarn(
            '[Daemon] Terminal has no associated sessionId (exit event)',
            {
              terminalId,
            }
          );
          this.terminalManager.removeTerminalAssociations(terminalId);
          return;
        }
        this.broadcast(terminalId, {
          factoryApiVersion: LEGACY_FACTORY_API_VERSION,
          factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
          jsonrpc: JSONRPC_VERSION,
          type: 'notification',
          method: DaemonDroidEvent.SESSION_NOTIFICATION,
          params: {
            sessionId,
            notification: {
              type: DaemonTerminalEvent.EXIT,
              terminalId,
              exitCode,
              signal,
            },
          },
        });
        this.terminalManager.removeTerminalAssociations(terminalId);
      }
    );

    this.terminalManager.startOrphanCleanup({
      intervalMs: ORPHAN_CLEANUP_INTERVAL_MS,
      onOrphanFound: (terminalId) => {
        const sessionId = this.terminalManager.getSessionId(terminalId);
        logInfo('[Daemon] Cleaning up orphaned terminal', {
          terminalId,
          sessionId: sessionId ?? 'unknown',
        });
        this.terminalManager.removeTerminalAssociations(terminalId);
        this.terminalManager.closeTerminal(terminalId);
      },
    });
  }

  /**
   * Builds the connection-cleanup hook that releases a daemon connection's
   * terminals when it may no longer hold them. Returned to the capability so
   * it can be registered with the toolbox via `setConnectionCleanup`.
   *
   * A connection that disconnects leaves its PTYs a grace period, in which
   * the client can reconnect and list them. A member connection that a
   * re-verify made a viewer's stays open, and a viewer may not list
   * terminals, so its PTYs are closed at once. They are all its member's:
   * a member connection is attached only to terminals it created or, as an
   * orphan of the same member, adopted.
   */
  buildConnectionCleanup(): ConnectionCleanupHook {
    return (connection) => {
      const terminalIds = this.terminalManager.unregisterClient(connection);
      if (terminalIds.length === 0) {
        return;
      }
      if (TerminalRequestHandler.isViewerConnection(connection)) {
        logInfo(
          '[Daemon] Closing the terminals of a member who is now a viewer',
          {
            count: terminalIds.length,
          }
        );
        for (const terminalId of terminalIds) {
          this.terminalManager.removeTerminalAssociations(terminalId);
          this.terminalManager.closeTerminal(terminalId);
        }
        return;
      }
      logInfo(
        '[Daemon] Daemon connection disconnected, scheduling terminal cleanup',
        {
          count: terminalIds.length,
        }
      );
      for (const terminalId of terminalIds) {
        this.terminalManager.scheduleTerminalCleanup(terminalId, () => {
          const sessionId = this.terminalManager.getSessionId(terminalId);
          logInfo('[Daemon] Closing terminal after disconnect grace period', {
            terminalId,
            sessionId: sessionId ?? 'unknown',
          });
          this.terminalManager.removeTerminalAssociations(terminalId);
          this.terminalManager.closeTerminal(terminalId);
        });
      }
    };
  }

  /**
   * Whether the connection is a shared session viewer's. Read whenever it
   * matters, never stored, because a re-verify changes a member's role in
   * place.
   */
  private static isViewerConnection(
    connection: IAuthedDaemonConnection
  ): boolean {
    const sharedSession = getSharedSessionScope(connection.user);
    return sharedSession !== undefined && isSharedSessionViewer(sharedSession);
  }

  /**
   * Fans out a JSON-RPC notification to every open client associated with the
   * given terminal. Skips clients whose socket is closed, and a viewer's:
   * a shell's output is not a viewer's to read, even in the moment between
   * the re-verify that demoted its member and the release of its terminals.
   * Short-circuits when the terminal has no associated clients.
   */
  private broadcast(
    terminalId: string,
    notification: JsonRpcBaseNotification
  ): void {
    const clients = this.terminalManager.getClientsForTerminal(terminalId);
    if (clients.size === 0) {
      return;
    }

    for (const client of clients) {
      if (
        client.isOpen() &&
        !TerminalRequestHandler.isViewerConnection(client)
      ) {
        client.sendMessage(notification);
      }
    }
  }

  shutdown(): void {
    this.terminalManager.stopOrphanCleanup();
    this.terminalManager.closeAllTerminals();
  }

  protected async dispatch(
    context: IAuthedDaemonConnection,
    request: JsonRpcBaseRequest
  ): Promise<BaseResponse> {
    try {
      switch (request.method) {
        case DaemonTerminalMethod.CREATE:
          return {
            type: 'response',
            id: request.id,
            result: await this.handleCreate(context, request.params),
          };
        case DaemonTerminalMethod.WRITE_DATA:
          return {
            type: 'response',
            id: request.id,
            result: await this.handleWriteData(context, request.params),
          };
        case DaemonTerminalMethod.RESIZE:
          return {
            type: 'response',
            id: request.id,
            result: await this.handleResize(context, request.params),
          };
        case DaemonTerminalMethod.CLOSE:
          return {
            type: 'response',
            id: request.id,
            result: await this.handleClose(context, request.params),
          };
        case DaemonTerminalMethod.LIST:
          return {
            type: 'response',
            id: request.id,
            result: await this.handleList(context, request.params),
          };
        default:
          return createMethodNotFoundResponse(request.id, request.method);
      }
    } catch (error: unknown) {
      if (error instanceof InvalidSessionCwdError) {
        logWarn('[Daemon] Invalid cwd supplied to terminal request', {
          method: request.method,
          requestId: request.id,
          reason: error.message,
          cwd: error.cwd,
        });
        const reason = error.metadata?.reason;
        return {
          type: 'response',
          id: request.id,
          error: {
            code: JsonRpcErrorCode.INVALID_PARAMS,
            message: error.message,
            data: {
              cwd: error.cwd,
              ...(reason === InvalidCwdReason.NotFound ? { reason } : {}),
            },
          },
        };
      }

      if (error instanceof InvalidTerminalDimensionsError) {
        logWarn('[Daemon] Invalid dimensions supplied to terminal request', {
          method: request.method,
          requestId: request.id,
          reason: `${error.cols}x${error.rows}`,
        });
        return {
          type: 'response',
          id: request.id,
          error: {
            code: JsonRpcErrorCode.INVALID_PARAMS,
            message: error.message,
          },
        };
      }

      const spawnFailureReason = getTerminalSpawnFailureReason(error);
      if (spawnFailureReason !== undefined) {
        logException(error, '[Daemon] Failed to start terminal session', {
          method: request.method,
          requestId: request.id,
          code: JsonRpcErrorCode.INTERNAL_ERROR,
        });
        return {
          type: 'response',
          id: request.id,
          error: {
            code: JsonRpcErrorCode.INTERNAL_ERROR,
            message: TERMINAL_SPAWN_FAILURE_MESSAGES[spawnFailureReason],
          },
        };
      }

      logException(
        error,
        '[Daemon] JSON-RPC handler error (terminal request)',
        {
          method: request.method,
          requestId: request.id,
          code: JsonRpcErrorCode.INTERNAL_ERROR,
        }
      );

      return createInternalErrorResponse(request.id);
    }
  }

  private async handleCreate(
    context: IAuthedDaemonConnection,
    params: unknown
  ): Promise<CreateTerminalResult> {
    const parsedParams = DaemonCreateTerminalRequestParamsSchema.parse(params);
    const sharedSession = getSharedSessionScope(context.user);
    const memberCwd = sharedSession
      ? this.getSessionCwd(sharedSession.sessionId)
      : undefined;
    if (sharedSession && !memberCwd) {
      throw new MetaError('Shared session has no loaded working directory', {
        sessionId: sharedSession.sessionId,
      });
    }
    const memberUserId = sharedSession && context.user.operator?.userId;
    const typedParams = memberCwd
      ? {
          ...parsedParams,
          cwd: memberCwd,
          ...(memberUserId && { memberUserId }),
        }
      : parsedParams;

    const created = await this.terminalManager.createTerminal(typedParams);
    if (!created) {
      return {
        success: false,
        error: CreateTerminalError.TerminalIdExists,
      };
    }

    if (!context.isOpen()) {
      this.terminalManager.closeTerminal(typedParams.terminalId);
      throw new MetaError('Connection closed while creating terminal', {
        terminalId: typedParams.terminalId,
      });
    }

    this.terminalManager.associateTerminal(context, typedParams.terminalId);
    return { success: true };
  }

  private async handleWriteData(
    context: IAuthedDaemonConnection,
    params: unknown
  ): Promise<WriteDataResult> {
    const typedParams = DaemonWriteDataRequestParamsSchema.parse(params);

    this.ensureTerminalOwnership(context, typedParams.terminalId);

    const success = this.terminalManager.writeData(
      typedParams.terminalId,
      typedParams.data
    );

    if (!success) {
      this.terminalManager.disassociateTerminal(
        context,
        typedParams.terminalId
      );
      throw new MetaError('Terminal not found', {
        terminalId: typedParams.terminalId,
      });
    }

    return { success };
  }

  private async handleResize(
    context: IAuthedDaemonConnection,
    params: unknown
  ): Promise<ResizeResult> {
    const typedParams = DaemonResizeRequestParamsSchema.parse(params);

    this.ensureTerminalOwnership(context, typedParams.terminalId);

    const success = this.terminalManager.resize(
      typedParams.terminalId,
      typedParams.cols,
      typedParams.rows
    );

    if (!success) {
      this.terminalManager.disassociateTerminal(
        context,
        typedParams.terminalId
      );
      throw new MetaError('Terminal not found', {
        terminalId: typedParams.terminalId,
      });
    }

    return { success };
  }

  private async handleClose(
    context: IAuthedDaemonConnection,
    params: unknown
  ): Promise<CloseTerminalResult> {
    const typedParams = DaemonCloseTerminalRequestParamsSchema.parse(params);

    this.ensureTerminalOwnership(context, typedParams.terminalId);

    const success = this.terminalManager.closeTerminal(typedParams.terminalId);
    this.terminalManager.disassociateTerminal(context, typedParams.terminalId);

    if (!success) {
      throw new MetaError('Terminal not found', {
        terminalId: typedParams.terminalId,
      });
    }

    return { success };
  }

  private async handleList(
    context: IAuthedDaemonConnection,
    params: unknown
  ): Promise<ListTerminalsResult> {
    const typedParams = DaemonListTerminalsRequestParamsSchema.parse(params);

    // When a client reconnects after page refresh, re-associate ALL orphaned terminals
    // with this client. This handles the case where a user has multiple sessions open
    // (e.g., sessions 1, 2, 3) and refreshes the page. When they reconnect to any session,
    // all their terminals across all sessions should be restored. A shared-session
    // member's terminal goes back only to that member, never to the account.
    const sharedSession = getSharedSessionScope(context.user);
    const memberUserId = sharedSession
      ? context.user.operator?.userId
      : undefined;
    const adoptableTerminals = sharedSession
      ? this.terminalManager.listTerminalsForSession(sharedSession.sessionId)
      : this.terminalManager.listTerminals();
    for (const terminal of adoptableTerminals) {
      const terminalMemberUserId = this.terminalManager.getTerminal(
        terminal.id
      )?.memberUserId;
      if (
        terminalMemberUserId !== memberUserId ||
        (sharedSession && memberUserId === undefined)
      ) {
        continue;
      }
      const owners = this.terminalManager.getClientsForTerminal(terminal.id);
      if (owners.size === 0) {
        // Terminal is orphaned (no owners), re-associate it with this client
        // associateTerminal will cancel any pending cleanup
        this.terminalManager.associateTerminal(context, terminal.id);
      }
    }

    // Get terminals for this specific session
    const terminalDetails = this.terminalManager.listTerminalsForSession(
      typedParams.sessionId
    );

    // Filter to only return terminals owned by this client
    const ownedTerminals = terminalDetails.filter((terminal) =>
      this.terminalManager.ownsTerminal(context, terminal.id)
    );

    return { terminals: ownedTerminals };
  }

  private ensureTerminalOwnership(
    context: IAuthedDaemonConnection,
    terminalId: string
  ): void {
    if (!this.terminalManager.ownsTerminal(context, terminalId)) {
      throw new MetaError('Terminal not found:', { terminalId });
    }
  }
}
