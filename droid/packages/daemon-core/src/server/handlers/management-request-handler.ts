import {
  DaemonDiskPressureRequestSchema,
  DaemonInstallSshKeyRequestSchema,
  DaemonListListeningPortsRequestSchema,
  DaemonManagementMethod,
  DaemonReclaimDiskRequestSchema,
  DaemonReverifySharedSessionRequestSchema,
  DaemonTriggerUpdateRequestSchema,
} from '@factory/droid-sdk-core/protocol/daemon';
import {
  JsonRpcBaseRequest,
  JsonRpcErrorCode,
} from '@factory/droid-sdk-core/protocol/shared';
import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { isErrnoException } from '@factory/utils/errors';

import { INVALID_SSH_PUBLIC_KEY_MESSAGE } from '../../utils/constants';
import { installSshKey } from '../../utils/ssh-keys';
import { BaseRequestHandler } from './base-request-handler';

import type { ManagementCapabilityDeps } from '../../capabilities/management/types';
import type { IAuthedDaemonConnection } from '../types';
import type { BaseResponse } from './types';
import type {
  DaemonDiskPressureResult,
  DaemonListListeningPortsResult,
  DaemonReclaimDiskResult,
  DaemonReverifySharedSessionResult,
  DaemonTriggerUpdateResult,
} from '@factory/droid-sdk-core/protocol/daemon';

export class ManagementHandler extends BaseRequestHandler {
  constructor(
    private readonly host: Omit<ManagementCapabilityDeps, 'env'> = {}
  ) {
    super();
  }

  shutdown(): void {}

  protected async dispatch(
    context: IAuthedDaemonConnection,
    request: JsonRpcBaseRequest
  ): Promise<BaseResponse> {
    const requestId = String(request.id);
    try {
      switch (request.method) {
        case DaemonManagementMethod.TRIGGER_UPDATE: {
          DaemonTriggerUpdateRequestSchema.parse(request);
          return {
            type: 'response',
            id: requestId,
            result: await this.handleTriggerUpdate(),
          };
        }
        case DaemonManagementMethod.INSTALL_SSH_KEY: {
          const parsed = DaemonInstallSshKeyRequestSchema.parse(request);
          return {
            type: 'response',
            id: requestId,
            result: this.handleInstallSshKey(parsed.params.publicKey),
          };
        }
        case DaemonManagementMethod.DISK_PRESSURE: {
          DaemonDiskPressureRequestSchema.parse(request);
          return {
            type: 'response',
            id: requestId,
            result: this.handleDiskPressure(),
          };
        }
        case DaemonManagementMethod.RECLAIM_DISK: {
          DaemonReclaimDiskRequestSchema.parse(request);
          return {
            type: 'response',
            id: requestId,
            result: await this.handleReclaimDisk(),
          };
        }
        case DaemonManagementMethod.REVERIFY_SHARED_SESSION: {
          // Each call costs a backend round trip per member connection, so
          // only the daemon's own principal may ask: a connection that acts
          // through a grant, a member's or an operator's, is refused.
          if (context.user.operator) {
            return {
              type: 'response',
              id: requestId,
              error: {
                code: JsonRpcErrorCode.INVALID_REQUEST,
                message:
                  'Only the daemon owner may re-verify shared session connections',
              },
            };
          }
          const parsed =
            DaemonReverifySharedSessionRequestSchema.parse(request);
          return {
            type: 'response',
            id: requestId,
            result: {
              connections:
                this.host.reverifySharedSession?.(parsed.params.sessionId) ?? 0,
            } satisfies DaemonReverifySharedSessionResult,
          };
        }
        case DaemonManagementMethod.LIST_LISTENING_PORTS: {
          // Process names say what the owner is running, so a connection
          // that acts through a grant is refused.
          if (context.user.operator) {
            return {
              type: 'response',
              id: requestId,
              error: {
                code: JsonRpcErrorCode.INVALID_REQUEST,
                message: 'Only the daemon owner may list listening ports',
              },
            };
          }
          DaemonListListeningPortsRequestSchema.parse(request);
          return {
            type: 'response',
            id: requestId,
            result: await this.handleListListeningPorts(),
          };
        }
        default:
          return {
            type: 'response',
            id: requestId,
            error: {
              code: JsonRpcErrorCode.METHOD_NOT_FOUND,
              message: `Method not found: ${request.method}`,
            },
          };
      }
    } catch (error) {
      logWarn('[Daemon] Management request failed', {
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

  private async handleTriggerUpdate(): Promise<DaemonTriggerUpdateResult> {
    const { onUpdate } = this.host;
    if (!onUpdate) {
      return {
        triggered: false,
        message: 'Update not available on this daemon',
      };
    }
    void onUpdate().catch((err) => {
      logWarn('[Daemon] Failed to trigger update', {
        cause: err instanceof Error ? err : new Error(String(err)),
      });
    });
    return { triggered: true };
  }

  private handleInstallSshKey(publicKey: string): { installed: boolean } {
    try {
      installSshKey(publicKey);
      return { installed: true };
    } catch (error) {
      if (
        error instanceof MetaError &&
        error.message === INVALID_SSH_PUBLIC_KEY_MESSAGE
      ) {
        throw error;
      }
      // The message is all the remote caller sees, so a filesystem failure
      // (commonly a root-owned ~/.ssh) names its errno, syscall and path.
      const detail = isErrnoException(error)
        ? `: ${error.code}${error.syscall ? ` (${error.syscall}${error.path ? ` ${error.path}` : ''})` : ''}`
        : '';
      throw new MetaError(`Failed to install SSH key${detail}`, {
        cause: error,
      });
    }
  }

  private handleDiskPressure(): DaemonDiskPressureResult {
    return this.host.getDiskPressure?.() ?? {};
  }

  private async handleListListeningPorts(): Promise<DaemonListListeningPortsResult> {
    return (
      (await this.host.listListeningPorts?.()) ?? {
        supported: false,
        ports: [],
      }
    );
  }

  private async handleReclaimDisk(): Promise<DaemonReclaimDiskResult> {
    const { reclaimDisk } = this.host;
    if (!reclaimDisk) {
      throw new MetaError('Disk reclaim not available on this daemon');
    }
    return { bytesFreed: await reclaimDisk() };
  }
}
