import {
  SOFTWARE_FACTORY_PORTABLE_STATE_TOO_LARGE_CODE,
  SoftwareFactoryPortableStateTooLargeResponseSchema,
} from '@factory/common/api/software-factory';
import {
  DaemonSfCreateWorkstreamRequestSchema,
  DaemonSfDeleteWorkstreamRequestSchema,
  DaemonSfGetWorkstreamRequestSchema,
  DaemonSfListActivitiesRequestSchema,
  DaemonSfListChangesRequestSchema,
  DaemonSfListEventsRequestSchema,
  DaemonSfListSignalsRequestSchema,
  DaemonSfListWorkstreamsRequestSchema,
  DaemonSfMarkEventsReadRequestSchema,
  DaemonSfMarkEventsUnreadRequestSchema,
  DaemonSfHydrateWorkstreamContentRequestSchema,
  DaemonSfPublishWorkstreamContentRequestSchema,
  DaemonSfResolveActivityReviewRequestSchema,
  DaemonSfUpdateWorkstreamRequestSchema,
  DaemonSoftwareFactoryMethod,
} from '@factory/droid-sdk-core/protocol/daemon';
import {
  encodeLegacySandboxEnvironmentTarget,
  JsonRpcBaseRequest,
  JsonRpcErrorCode,
} from '@factory/droid-sdk-core/protocol/shared';
import { logWarn } from '@factory/logging';
import { PortableWorkstreamStateTooLargeError } from '@factory/software-factory-db';

import { BaseRequestHandler } from './base-request-handler';
import {
  handleSfCreateWorkstream,
  handleSfDeleteWorkstream,
  handleSfGetWorkstream,
  handleSfListActivities,
  handleSfListChanges,
  handleSfListEvents,
  handleSfListSignals,
  handleSfListWorkstreams,
  handleSfMarkEventsRead,
  handleSfMarkEventsUnread,
  handleSfHydrateWorkstreamContent,
  handleSfPublishWorkstreamContent,
  handleSfResolveActivityReview,
  handleSfUpdateWorkstream,
} from '../../software-factory/requests';
import {
  createDaemonSfStoreFetch,
  createDaemonSfStoreHandle,
} from '../../software-factory/store';

import type {
  BaseResponse,
  SoftwareFactoryRequestHandlerOptions,
} from './types';
import type { SfStoreHandleFactory } from '../../software-factory/types';
import type { IAuthedDaemonConnection } from '../types';
import type { SfStoreFetch } from '@factory/software-factory-db';
import type { z } from 'zod';

/**
 * Handles the `DaemonSoftwareFactoryMethod` RPCs by opening a short-lived
 * handle onto the org-scoped backend workstream store, signed with the
 * daemon's runtime auth.
 */
export class SoftwareFactoryRequestHandler extends BaseRequestHandler {
  private readonly storeHandleFactory: SfStoreHandleFactory;

  private readonly machineId: string;

  private readonly remoteAutomationsFetch: SfStoreFetch;

  constructor(options: SoftwareFactoryRequestHandlerOptions) {
    super();
    this.machineId = options.machineId;
    this.storeHandleFactory =
      options.storeHandleFactory ??
      (() =>
        createDaemonSfStoreHandle({
          apiBaseUrl: options.apiBaseUrl,
          runtimeAuthConfig: options.runtimeAuthConfig,
        }));
    this.remoteAutomationsFetch =
      options.remoteAutomationsFetch ??
      createDaemonSfStoreFetch({
        apiBaseUrl: options.apiBaseUrl,
        runtimeAuthConfig: options.runtimeAuthConfig,
      });
  }

  shutdown(): void {}

  protected async dispatch(
    context: IAuthedDaemonConnection,
    request: JsonRpcBaseRequest
  ): Promise<BaseResponse> {
    const requestId = String(request.id);
    try {
      switch (request.method) {
        case DaemonSoftwareFactoryMethod.LIST_WORKSTREAMS: {
          const parsed = DaemonSfListWorkstreamsRequestSchema.parse(request);
          return {
            type: 'response',
            id: requestId,
            result: await handleSfListWorkstreams(
              parsed.params,
              this.storeHandleFactory
            ),
          };
        }
        case DaemonSoftwareFactoryMethod.GET_WORKSTREAM: {
          const parsed = DaemonSfGetWorkstreamRequestSchema.parse(request);
          return {
            type: 'response',
            id: requestId,
            result: await handleSfGetWorkstream(
              parsed.params,
              this.storeHandleFactory
            ),
          };
        }
        case DaemonSoftwareFactoryMethod.CREATE_WORKSTREAM: {
          const parsed = DaemonSfCreateWorkstreamRequestSchema.parse(request);
          return {
            type: 'response',
            id: requestId,
            result: await handleSfCreateWorkstream(
              // LEGACY_TEMPLATE_WIRE(SBX-1533): preserve the retained backend/store write contract.
              encodeLegacySandboxEnvironmentTarget(parsed.params),
              this.storeHandleFactory,
              this.machineId,
              {
                userId: context.user.userId,
                operatorUserId: context.user.operator?.userId,
              }
            ),
          };
        }
        case DaemonSoftwareFactoryMethod.UPDATE_WORKSTREAM: {
          const parsed = DaemonSfUpdateWorkstreamRequestSchema.parse(request);
          return {
            type: 'response',
            id: requestId,
            result: await handleSfUpdateWorkstream(
              parsed.params,
              this.storeHandleFactory
            ),
          };
        }
        case DaemonSoftwareFactoryMethod.DELETE_WORKSTREAM: {
          const parsed = DaemonSfDeleteWorkstreamRequestSchema.parse(request);
          return {
            type: 'response',
            id: requestId,
            result: await handleSfDeleteWorkstream(parsed.params, {
              storeHandleFactory: this.storeHandleFactory,
              remoteAutomationsFetch: this.remoteAutomationsFetch,
            }),
          };
        }
        case DaemonSoftwareFactoryMethod.PUBLISH_WORKSTREAM_CONTENT: {
          const parsed =
            DaemonSfPublishWorkstreamContentRequestSchema.parse(request);
          return {
            type: 'response',
            id: requestId,
            result: await handleSfPublishWorkstreamContent(parsed.params, {
              storeHandleFactory: this.storeHandleFactory,
              remoteFetch: this.remoteAutomationsFetch,
              machineId: this.machineId,
            }),
          };
        }
        case DaemonSoftwareFactoryMethod.HYDRATE_WORKSTREAM_CONTENT: {
          const parsed =
            DaemonSfHydrateWorkstreamContentRequestSchema.parse(request);
          return {
            type: 'response',
            id: requestId,
            result: await handleSfHydrateWorkstreamContent(parsed.params, {
              storeHandleFactory: this.storeHandleFactory,
              remoteFetch: this.remoteAutomationsFetch,
            }),
          };
        }
        case DaemonSoftwareFactoryMethod.LIST_SIGNALS: {
          const parsed = DaemonSfListSignalsRequestSchema.parse(request);
          return {
            type: 'response',
            id: requestId,
            result: await handleSfListSignals(
              parsed.params,
              this.storeHandleFactory
            ),
          };
        }
        case DaemonSoftwareFactoryMethod.LIST_CHANGES: {
          const parsed = DaemonSfListChangesRequestSchema.parse(request);
          return {
            type: 'response',
            id: requestId,
            result: await handleSfListChanges(
              parsed.params,
              this.storeHandleFactory
            ),
          };
        }
        case DaemonSoftwareFactoryMethod.LIST_ACTIVITIES: {
          const parsed = DaemonSfListActivitiesRequestSchema.parse(request);
          return {
            type: 'response',
            id: requestId,
            result: await handleSfListActivities(
              parsed.params,
              this.storeHandleFactory
            ),
          };
        }
        case DaemonSoftwareFactoryMethod.RESOLVE_ACTIVITY_REVIEW: {
          const parsed =
            DaemonSfResolveActivityReviewRequestSchema.parse(request);
          return {
            type: 'response',
            id: requestId,
            result: await handleSfResolveActivityReview(
              parsed.params,
              this.storeHandleFactory
            ),
          };
        }
        case DaemonSoftwareFactoryMethod.LIST_EVENTS: {
          const parsed = DaemonSfListEventsRequestSchema.parse(request);
          return {
            type: 'response',
            id: requestId,
            result: await handleSfListEvents(
              parsed.params,
              this.storeHandleFactory
            ),
          };
        }
        case DaemonSoftwareFactoryMethod.MARK_EVENTS_READ: {
          const parsed = DaemonSfMarkEventsReadRequestSchema.parse(request);
          return {
            type: 'response',
            id: requestId,
            result: await handleSfMarkEventsRead(
              parsed.params,
              this.storeHandleFactory
            ),
          };
        }
        case DaemonSoftwareFactoryMethod.MARK_EVENTS_UNREAD: {
          const parsed = DaemonSfMarkEventsUnreadRequestSchema.parse(request);
          return {
            type: 'response',
            id: requestId,
            result: await handleSfMarkEventsUnread(
              parsed.params,
              this.storeHandleFactory
            ),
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
      logWarn('[Daemon] Software Factory request failed', {
        cause: error,
        method: request.method,
      });
      return {
        type: 'response',
        id: requestId,
        error: {
          code: JsonRpcErrorCode.INTERNAL_ERROR,
          message: error instanceof Error ? error.message : String(error),
          ...(error instanceof PortableWorkstreamStateTooLargeError
            ? {
                data: {
                  code: SOFTWARE_FACTORY_PORTABLE_STATE_TOO_LARGE_CODE,
                  metadata: { paths: error.largestPaths },
                } satisfies z.infer<
                  typeof SoftwareFactoryPortableStateTooLargeResponseSchema
                >,
              }
            : {}),
        },
      };
    }
  }
}
