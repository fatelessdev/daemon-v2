import z from 'zod';

import {
  DaemonDesktopEnsureRequestSchema,
  DaemonDesktopInputRequestSchema,
  DaemonDesktopMethod,
  DaemonDesktopStatusRequestSchema,
} from '@factory/droid-sdk-core/protocol/daemon';
import {
  JsonRpcBaseRequest,
  JsonRpcErrorCode,
} from '@factory/droid-sdk-core/protocol/shared';
import { logWarn } from '@factory/logging';
import { assertNever } from '@factory/utils/errors';

import { BaseRequestHandler } from './base-request-handler';

import type { BaseResponse } from './types';
import type { RemoteDesktopController } from '../../desktop/remote-desktop';
import type { IAuthedDaemonConnection } from '../types';

const DesktopMethodSchema = z.nativeEnum(DaemonDesktopMethod);

export class DesktopRequestHandler extends BaseRequestHandler {
  constructor(private readonly desktop: RemoteDesktopController) {
    super();
  }

  shutdown(): void {}

  protected async dispatch(
    _context: IAuthedDaemonConnection,
    request: JsonRpcBaseRequest
  ): Promise<BaseResponse> {
    const requestId = String(request.id);
    const parsedMethod = DesktopMethodSchema.safeParse(request.method);
    if (!parsedMethod.success) {
      return {
        type: 'response',
        id: requestId,
        error: {
          code: JsonRpcErrorCode.METHOD_NOT_FOUND,
          message: `Method not found: ${request.method}`,
        },
      };
    }
    try {
      const method = parsedMethod.data;
      switch (method) {
        case DaemonDesktopMethod.INPUT: {
          DaemonDesktopInputRequestSchema.parse(request);
          // The authenticated RPC transport already recorded activity on
          // receipt. Acknowledging input must not start or probe the desktop.
          return { type: 'response', id: requestId, result: {} };
        }
        case DaemonDesktopMethod.ENSURE: {
          DaemonDesktopEnsureRequestSchema.parse(request);
          return {
            type: 'response',
            id: requestId,
            result: await this.desktop.ensure(),
          };
        }
        case DaemonDesktopMethod.STATUS: {
          DaemonDesktopStatusRequestSchema.parse(request);
          return {
            type: 'response',
            id: requestId,
            result: await this.desktop.status(),
          };
        }
        default:
          return assertNever(method);
      }
    } catch (error) {
      logWarn('[Daemon] Desktop request failed', {
        cause: error,
        method: request.method,
      });
      return {
        type: 'response',
        id: requestId,
        error: {
          code: JsonRpcErrorCode.INTERNAL_ERROR,
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
  }
}
