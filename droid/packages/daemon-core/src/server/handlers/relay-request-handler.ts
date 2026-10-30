import os from 'os';

import { BackendRoute } from '@factory/common/api/backend';
import {
  Computer,
  ComputerSchema,
  UpdateComputerRequestSchema,
} from '@factory/common/api/v0/computers';
import {
  DaemonRelayMethod,
  DaemonRelayStartRequestSchema,
  DaemonRelayStartResultSchema,
  DaemonRelayStopResultSchema,
  DaemonRelayGetStatusResultSchema,
} from '@factory/droid-sdk-core/protocol/daemon';
import {
  JsonRpcBaseRequest,
  JsonRpcErrorCode,
} from '@factory/droid-sdk-core/protocol/shared';
import { logInfo, logWarn } from '@factory/logging';
import {
  getActiveOrganizationId,
  getFreshTokenWithSourceOrThrowTransient,
  TokenSourceType,
} from '@factory/runtime/auth';
import { isByomProvider } from '@factory/utils/computers';

import { BaseRequestHandler } from './base-request-handler';
import { getApiClient } from '../../services/ApiClient';

import type { IAuthedDaemonConnection } from '../types';
import type { BaseResponse, RelayControl } from './types';
import type { AuthCredential } from '@factory/common/api/shared';
import type { RuntimeAuthConfig } from '@factory/runtime/auth';

function getErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

/**
 * How much of the caller's `relay.start` timeout is left for the reply to
 * reach it. A reply that arrives after the caller gave up is lost, and the
 * relay would come up after the client rolled back its own state.
 */
const RELAY_START_REPLY_MARGIN_MS = 2_000;

export class RelayRequestHandler extends BaseRequestHandler {
  private readonly relayControl: RelayControl;

  private readonly runtimeAuthConfig: RuntimeAuthConfig;

  constructor(
    relayControl: RelayControl,
    runtimeAuthConfig: RuntimeAuthConfig
  ) {
    super();
    this.relayControl = relayControl;
    this.runtimeAuthConfig = runtimeAuthConfig;
  }

  /** No-op: owns no core-lifetime resources. */
  shutdown(): void {}

  protected async dispatch(
    context: IAuthedDaemonConnection,
    request: JsonRpcBaseRequest
  ): Promise<BaseResponse> {
    const requestId = String(request.id ?? '');

    switch (request.method) {
      case DaemonRelayMethod.START:
        return this.handleStart(requestId, context, request);
      case DaemonRelayMethod.STOP:
        return this.handleStop(requestId);
      case DaemonRelayMethod.GET_STATUS:
        return this.handleGetStatus(requestId);
      default:
        return {
          type: 'response',
          id: requestId,
          error: {
            code: JsonRpcErrorCode.METHOD_NOT_FOUND,
            message: `Unknown relay method: ${request.method}`,
          },
        };
    }
  }

  private async handleStart(
    requestId: string,
    context: IAuthedDaemonConnection,
    request: JsonRpcBaseRequest
  ): Promise<BaseResponse> {
    const parsed = DaemonRelayStartRequestSchema.safeParse(request);
    if (!parsed.success) {
      return {
        type: 'response',
        id: requestId,
        error: {
          code: JsonRpcErrorCode.INVALID_PARAMS,
          message: 'Invalid relay start request',
        },
      };
    }
    const { timeoutMs } = parsed.data.params;
    const signal =
      timeoutMs === undefined
        ? undefined
        : AbortSignal.timeout(
            Math.max(timeoutMs - RELAY_START_REPLY_MARGIN_MS, 0)
          );
    try {
      const computerRegistration =
        await this.relayControl.getComputerRegistration();
      if (!computerRegistration) {
        return {
          type: 'response',
          id: requestId,
          error: {
            code: JsonRpcErrorCode.INVALID_REQUEST,
            message:
              'No computer registered. Run `droid computer register` first.',
          },
        };
      }
      const { computerId } = computerRegistration;

      const relayUrl = await RelayRequestHandler.resolveRelayUrl(computerId);
      if (!relayUrl) {
        return {
          type: 'response',
          id: requestId,
          error: {
            code: JsonRpcErrorCode.INTERNAL_ERROR,
            message: 'No relay URL available for this computer.',
          },
        };
      }

      const status = this.relayControl.getStatus();
      if (status.connected && status.url === relayUrl) {
        logInfo('[Relay] RPC already connected to same relay URL, no-op');
        const result = DaemonRelayStartResultSchema.parse({
          relayUrl,
          computerId,
        });
        return { type: 'response', id: requestId, result };
      }

      await this.relayControl.start({
        relayUrl,
        computerId,
        resolveCredential: () =>
          RelayRequestHandler.resolveAuthCredential(
            context,
            this.runtimeAuthConfig
          ),
        signal,
      });
      logInfo('[Relay] Relay started by RPC', {
        url: relayUrl,
        computerId,
      });

      const result = DaemonRelayStartResultSchema.parse({
        relayUrl,
        computerId,
      });
      return { type: 'response', id: requestId, result };
    } catch (error) {
      logWarn('[Relay] RPC failed to start relay connection', { cause: error });
      return {
        type: 'response',
        id: requestId,
        error: {
          code: JsonRpcErrorCode.INTERNAL_ERROR,
          message: getErrorMessage(error, 'Failed to start relay connection'),
        },
      };
    }
  }

  private handleStop(requestId: string): BaseResponse {
    try {
      this.relayControl.stop();
      logInfo('[Relay] Relay stopped by RPC');
      const result = DaemonRelayStopResultSchema.parse({});
      return { type: 'response', id: requestId, result };
    } catch (error) {
      logWarn('[Relay] RPC failed to stop relay connection', { cause: error });
      return {
        type: 'response',
        id: requestId,
        error: {
          code: JsonRpcErrorCode.INTERNAL_ERROR,
          message: getErrorMessage(error, 'Failed to stop relay connection'),
        },
      };
    }
  }

  private handleGetStatus(requestId: string): BaseResponse {
    const status = this.relayControl.getStatus();
    const result = DaemonRelayGetStatusResultSchema.parse(status);
    return { type: 'response', id: requestId, result };
  }

  private static async resolveRelayUrl(
    computerId: string
  ): Promise<string | undefined> {
    const computer = await RelayRequestHandler.getComputer(computerId);
    return computer?.relayAgentUrl;
  }

  private static async backfillRemoteUserIfNeeded(
    computer: Computer,
    apiClient: NonNullable<ReturnType<typeof getApiClient>>
  ): Promise<void> {
    if (!isByomProvider(computer.providerType) || computer.remoteUser) {
      return;
    }

    const remoteUser = os.userInfo().username;
    const body = UpdateComputerRequestSchema.parse({ remoteUser });
    const response = await apiClient.requestRoute<Computer>(
      {
        route: BackendRoute.UpdateComputer,
        params: { computerId: computer.id },
      },
      { body }
    );
    if (!response.ok) {
      logWarn(
        '[Relay] Failed to backfill remoteUser on computer while fetching computer',
        {
          computerId: computer.id,
        }
      );
    }
  }

  private static async getComputer(
    computerId: string
  ): Promise<Computer | undefined> {
    const apiClient = getApiClient();
    if (!apiClient) {
      return undefined;
    }

    const response = await apiClient.requestRoute<Computer>({
      route: BackendRoute.GetComputer,
      params: { computerId },
    });
    const parsed = ComputerSchema.safeParse(response.data);
    if (!parsed.success) {
      return undefined;
    }

    if (!parsed.data.remoteUser) {
      // Backfill remoteUser for existing computers that don't have it
      await RelayRequestHandler.backfillRemoteUserIfNeeded(
        parsed.data,
        apiClient
      );
    }

    return parsed.data;
  }

  private static async resolveAuthCredential(
    context: IAuthedDaemonConnection,
    runtimeAuthConfig: RuntimeAuthConfig
  ): Promise<AuthCredential | null> {
    // API keys have org context baked in, so skip activeOrganizationId
    if (context.user.apiKey) {
      return { apiKey: context.user.apiKey } satisfies AuthCredential;
    }

    if (context.user.token) {
      // A WorkOS outage rejects instead of resolving null, so startup retries
      // it rather than failing as signed out.
      const freshToken =
        await getFreshTokenWithSourceOrThrowTransient(runtimeAuthConfig);
      if (!freshToken) {
        return null;
      }

      // API keys have org context baked in, so skip activeOrganizationId
      if (freshToken.type === TokenSourceType.ApiKey) {
        return { apiKey: freshToken.token } satisfies AuthCredential;
      }

      if (freshToken.type === TokenSourceType.WorkOS) {
        // JWT tokens need activeOrganizationId to identify the sub-org context
        const activeOrganizationId =
          (await getActiveOrganizationId(runtimeAuthConfig)) ?? undefined;
        return {
          token: freshToken.token,
          activeOrganizationId,
        } satisfies AuthCredential;
      }
    }

    return null;
  }
}
