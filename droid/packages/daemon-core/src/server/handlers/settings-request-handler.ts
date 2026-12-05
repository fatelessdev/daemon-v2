import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import {
  DAEMON_TEST_CUSTOM_MODEL_DEFAULT_TIMEOUT_MS,
  DaemonApplyUserPreferencesRequestSchema,
  DaemonConfigItemsRequestSchema,
  DaemonWaitForConfigPullRequestSchema,
  DaemonGetUserPreferencesStateRequestSchema,
  DaemonResolveUserPreferencesRequestSchema,
  DaemonUserPreferencesStateStatus,
  DaemonDeleteCustomModelRequestSchema,
  DaemonGetDefaultSettingsRequestSchema,
  DaemonListCustomModelsRequestSchema,
  DaemonModelProviderRequestSchema,
  DaemonSettingsMethod,
  DaemonSyncConnectedModelProvidersRequestSchema,
  DaemonTestCustomModelRequestSchema,
  DaemonUserPreferencesApplyStatus,
  DaemonUpdateSessionDefaultsRequestSchema,
  DaemonUpsertCustomModelRequestSchema,
} from '@factory/droid-sdk-core/protocol/daemon';
import {
  JsonRpcBaseRequest,
  JsonRpcErrorCode,
} from '@factory/droid-sdk-core/protocol/shared';
import { logInfo, logWarn } from '@factory/logging';
import {
  ResponseError400BadRequest,
  ResponseError403Forbidden,
  ResponseError404NotFound,
} from '@factory/logging/errors';
import { getFlag } from '@factory/runtime/feature-flags';
import {
  applyUserPreferences,
  bindUserPreferencesOperation,
  isInvalidSettingsFileError,
  PublicationIntentKind,
  readUserPreferencesState,
  resolveUserPreferences,
  SettingsManager,
  createUserConfigItems,
  ConfigSyncFailureReason,
  ConfigPreviewPurpose,
  getConfigSyncFailure,
  syncConnectedModelProviders,
  waitForCloudOperation,
} from '@factory/runtime/settings';
import { assertNever } from '@factory/utils/errors';
import { getErrorKind } from '@factory/utils/errors/errorCode';

import { CUSTOM_MODEL_BASE_URL_INVALID_REASON } from '../../utils/constants';
import {
  deleteCustomModel,
  listCustomModels,
  resolveCustomModelForTest,
  upsertCustomModel,
  manageModelProviders,
} from '../../utils/custom-models';
import {
  getDefaultSettings,
  updateSessionDefaults,
} from '../../utils/settings';
import { validateWorkingDirectory } from '../../utils/validate-working-directory';
import { BaseRequestHandler } from './base-request-handler';
import { CustomModelsConflictError } from './errors';

import type { SettingsCapabilityOptions } from '../../capabilities/settings/types';
import type { IAuthedDaemonConnection } from '../types';
import type { BaseResponse } from './types';
import type {
  DaemonConfigItemsAction,
  DaemonConfigItemsResult,
} from '@factory/droid-sdk-core/protocol/daemon';
import type { RuntimeAuthConfig } from '@factory/runtime/auth';
import type {
  ConfigItemManager,
  ConfigItemPreview,
} from '@factory/runtime/settings';

function configSyncErrorCode(
  reason: ConfigSyncFailureReason
): JsonRpcErrorCode {
  switch (reason) {
    case ConfigSyncFailureReason.InvalidInput:
    case ConfigSyncFailureReason.InvalidPayload:
    case ConfigSyncFailureReason.UnsafePath:
      return JsonRpcErrorCode.INVALID_PARAMS;
    case ConfigSyncFailureReason.AuthenticationRequired:
      return JsonRpcErrorCode.AUTHENTICATION_ERROR;
    case ConfigSyncFailureReason.LocalChanged:
    case ConfigSyncFailureReason.RemoteChanged:
    case ConfigSyncFailureReason.ScopeChanged:
    case ConfigSyncFailureReason.SettingsChanged:
      return JsonRpcErrorCode.CONFLICT;
    case ConfigSyncFailureReason.RemoteUnavailable:
      return JsonRpcErrorCode.ENTITY_NOT_FOUND;
    case ConfigSyncFailureReason.InvalidRecord:
    case ConfigSyncFailureReason.UpgradeRequired:
    case ConfigSyncFailureReason.ServerUpgradeRequired:
    case ConfigSyncFailureReason.StorageUnavailable:
    case ConfigSyncFailureReason.PolicyDenied:
    case ConfigSyncFailureReason.SettingsUnavailable:
    case ConfigSyncFailureReason.PluginUnavailable:
    case ConfigSyncFailureReason.Disabled:
    case ConfigSyncFailureReason.ConsentRequired:
    case ConfigSyncFailureReason.Expired:
    case ConfigSyncFailureReason.RequestFailed:
    case ConfigSyncFailureReason.OperationFailed:
      return JsonRpcErrorCode.INTERNAL_ERROR;
    default:
      return assertNever(reason);
  }
}

export class SettingsHandler extends BaseRequestHandler {
  private readonly startupWaitAbort = new AbortController();

  constructor(
    private readonly runtimeAuthConfig: RuntimeAuthConfig,
    private readonly options: SettingsCapabilityOptions
  ) {
    super();
  }

  shutdown(): void {
    this.startupWaitAbort.abort();
  }

  private methodNotFound(request: JsonRpcBaseRequest): BaseResponse {
    return {
      type: 'response',
      id: String(request.id),
      error: {
        code: JsonRpcErrorCode.METHOD_NOT_FOUND,
        message: `Method not found: ${request.method}`,
      },
    };
  }

  /** Normalize legacy request shapes here; runtime methods accept only domain operations. */
  private async executeConfigItems(
    manager: ConfigItemManager,
    operation: DaemonConfigItemsAction
  ): Promise<DaemonConfigItemsResult> {
    switch (operation.action) {
      case 'availability':
        return { kind: 'availability', available: await manager.isAvailable() };
      case 'catalog':
        return {
          kind: 'catalog',
          ...(await manager.catalog(operation.cursor)),
        };
      case 'preview': {
        const preview = await manager.preview(
          operation.target,
          operation.purpose === 'resolve'
            ? ConfigPreviewPurpose.Resolve
            : ConfigPreviewPurpose.Publish
        );
        return this.configPreviewResult(preview);
      }
      case 'publication-preview': {
        const page = await manager.publicationPreview(operation.cursor);
        return {
          kind: 'publication-preview',
          ...page,
          entries: page.entries.map(({ preview, ...entry }) => ({
            ...entry,
            ...(preview ? { preview: this.configPreviewResult(preview) } : {}),
          })),
        };
      }
      case 'publish-batch': {
        const approvals = operation.approvals.map((approval) => {
          const { scopeHash } = approval;
          if (!scopeHash)
            throw new ResponseError400BadRequest(
              'Refresh the configuration preview before publishing.'
            );
          return { ...approval, scopeHash };
        });
        return {
          kind: 'publication-results',
          ...(await manager.publishBatch(approvals)),
        };
      }
      case 'publish': {
        const { scopeHash } = operation.approval;
        if (!scopeHash)
          throw new ResponseError400BadRequest(
            'Refresh the configuration preview before publishing.'
          );
        return {
          kind: 'published',
          result: await manager.publish({ ...operation.approval, scopeHash }),
        };
      }
      case 'follow':
        await manager.follow(operation.item, operation.enabled);
        return { kind: 'changed' };
      case 'pull':
        return { kind: 'pulled', ...(await manager.pull()) };
      case 'history':
        return {
          kind: 'history',
          ...(await manager.history(
            operation.itemId,
            operation.beforeRevision
          )),
        };
      case 'revision':
        return {
          kind: 'revision',
          ...(await manager.revision(operation.itemId, operation.revision)),
        };
      case 'restore': {
        const { action: _action, scopeHash, ...request } = operation;
        if (!scopeHash)
          throw new ResponseError400BadRequest(
            'Refresh the configuration revision before restoring.'
          );
        return {
          kind: 'changed',
          ...(await manager.restore({ ...request, scopeHash })),
        };
      }
      case 'remove': {
        const { action: _action, scopeHash, ...request } = operation;
        if (!scopeHash)
          throw new ResponseError400BadRequest(
            'Refresh the configuration revision before removing.'
          );
        return {
          kind: 'changed',
          ...(await manager.remove({ ...request, scopeHash })),
        };
      }
      case 'resolve': {
        const { action: _action, scopeHash, ...request } = operation;
        if (!scopeHash)
          throw new ResponseError400BadRequest(
            'Refresh the configuration preview before resolving.'
          );
        await manager.resolve({ ...request, scopeHash });
        return { kind: 'changed' };
      }
      case 'identity': {
        const { action: _action, ...request } = operation;
        return { kind: 'changed', ...(await manager.changeIdentity(request)) };
      }
      default:
        return assertNever(operation);
    }
  }

  private configPreviewResult(
    preview: ConfigItemPreview
  ): Extract<DaemonConfigItemsResult, { kind: 'preview' }> {
    const { status: _status, approval: _approval, ...display } = preview;
    if (preview.status === 'blocked')
      return { kind: 'preview', ...display, review: { status: 'blocked' } };
    const approval =
      preview.purpose === 'publish'
        ? { purpose: 'publish' as const, ...preview.approval }
        : { purpose: 'resolve' as const, ...preview.approval };
    return {
      kind: 'preview',
      ...display,
      review: { status: 'ready', approval },
    };
  }

  private async resolveCwd(
    cwd: string | undefined
  ): Promise<string | undefined> {
    return cwd === undefined ? undefined : await this.resolveRequiredCwd(cwd);
  }

  private async resolveRequiredCwd(cwd: string): Promise<string> {
    const result = await validateWorkingDirectory(cwd);
    if (!result.isValid || !result.resolvedPath) {
      throw new ResponseError400BadRequest(
        'The settings working directory is invalid.'
      );
    }
    return result.resolvedPath;
  }

  protected async dispatch(
    context: IAuthedDaemonConnection,
    request: JsonRpcBaseRequest
  ): Promise<BaseResponse> {
    const requestId = String(request.id);
    const { userId, orgId } = context.user;
    const isCurrent = () =>
      !this.startupWaitAbort.signal.aborted &&
      context.isOpen() &&
      context.user.userId === userId &&
      context.user.orgId === orgId;
    const providerMethod = DaemonModelProviderRequestSchema.options.some(
      (schema) => schema.shape.method.value === request.method
    );
    try {
      switch (request.method) {
        case DaemonSettingsMethod.WAIT_FOR_CONFIG_PULL: {
          const parsed =
            DaemonWaitForConfigPullRequestSchema.safeParse(request);
          if (!parsed.success)
            throw new ResponseError400BadRequest(
              'Invalid configuration readiness request.'
            );
          if (context.user.operator)
            throw new ResponseError403Forbidden(
              'Configuration readiness is unavailable.'
            );
          const controller = new AbortController();
          const timer = setTimeout(
            () => controller.abort(),
            parsed.data.params.timeoutMs
          );
          const signal = AbortSignal.any([
            controller.signal,
            this.startupWaitAbort.signal,
          ]);
          let ready = false;
          try {
            signal.throwIfAborted();
            if (isCurrent()) {
              const pulled = await waitForCloudOperation(
                this.options.startConfigPull?.() ?? Promise.resolve(true),
                signal
              );
              ready = isCurrent() && pulled;
            }
          } catch (error) {
            logWarn('[Daemon] Configuration readiness wait did not complete', {
              reason: getConfigSyncFailure(error).reason,
            });
          } finally {
            clearTimeout(timer);
          }
          return { type: 'response', id: requestId, result: { ready } };
        }
        case DaemonSettingsMethod.LIST_MODEL_PROVIDERS:
        case DaemonSettingsMethod.PREVIEW_MODEL_PROVIDER:
        case DaemonSettingsMethod.UPSERT_MODEL_PROVIDER:
        case DaemonSettingsMethod.DELETE_MODEL_PROVIDER:
        case DaemonSettingsMethod.DELETE_MODEL_PROVIDER_ENTRY: {
          if (
            !getFlag(FactoryFeatureFlags.ByokProviders) ||
            context.user.operator?.sharedSession
          )
            throw new ResponseError403Forbidden(
              'Provider management is unavailable'
            );
          const parsed = DaemonModelProviderRequestSchema.safeParse(request);
          if (!parsed.success)
            throw new ResponseError400BadRequest('Invalid provider request');
          const principal = context.user;
          const current = () => isCurrent() && context.user === principal;
          return {
            type: 'response',
            id: requestId,
            result: await manageModelProviders({
              request: parsed.data,
              isCurrent: current,
              canWrite: () =>
                current() &&
                !context.user.operator &&
                this.options.areSettingsWritesProhibited?.() === false,
            }),
          };
        }
        case DaemonSettingsMethod.CONFIG_ITEMS: {
          const parsed = DaemonConfigItemsRequestSchema.safeParse(request);
          if (!parsed.success)
            throw new ResponseError400BadRequest(
              'Invalid configuration request.'
            );
          const { level, operation } = parsed.data.params;
          if (level !== 'user')
            throw new ResponseError400BadRequest(
              'Cloud configuration sync supports user-level configurations only. Manage repository configurations with Git.'
            );
          if (!orgId)
            throw new ResponseError400BadRequest(
              'Select an organization before syncing configurations.'
            );
          const cwd = await this.resolveRequiredCwd(parsed.data.params.cwd);
          const settingsManager =
            SettingsManager.createForWorkingDirectory(cwd);
          try {
            const manager = createUserConfigItems({
              settingsManager,
              runtimeAuthConfig: this.runtimeAuthConfig,
              cwd,
              principal: { userId, orgId },
              isCurrent,
              discoverInstructions: this.options.discoverConfigInstructions,
            });
            return {
              type: 'response',
              id: requestId,
              result: await this.executeConfigItems(manager, operation),
            };
          } finally {
            settingsManager.dispose();
          }
        }
        case DaemonSettingsMethod.APPLY_USER_PREFERENCES:
        case DaemonSettingsMethod.GET_USER_PREFERENCES_STATE:
        case DaemonSettingsMethod.RESOLVE_USER_PREFERENCES: {
          const schema =
            request.method === DaemonSettingsMethod.APPLY_USER_PREFERENCES
              ? DaemonApplyUserPreferencesRequestSchema
              : request.method ===
                  DaemonSettingsMethod.GET_USER_PREFERENCES_STATE
                ? DaemonGetUserPreferencesStateRequestSchema
                : DaemonResolveUserPreferencesRequestSchema;
          const parsed = schema.safeParse(request);
          if (!parsed.success) {
            return {
              type: 'response',
              id: requestId,
              error: {
                code: JsonRpcErrorCode.INVALID_PARAMS,
                message:
                  request.method === DaemonSettingsMethod.APPLY_USER_PREFERENCES
                    ? 'Invalid preference Apply request'
                    : 'Invalid preference reconciliation request',
              },
            };
          }
          if (!orgId) {
            return {
              type: 'response',
              id: requestId,
              result: {
                status:
                  request.method === DaemonSettingsMethod.APPLY_USER_PREFERENCES
                    ? DaemonUserPreferencesApplyStatus.Unauthenticated
                    : DaemonUserPreferencesStateStatus.Unauthenticated,
              },
            };
          }
          const stateParams =
            parsed.data.method ===
            DaemonSettingsMethod.GET_USER_PREFERENCES_STATE
              ? parsed.data.params
              : undefined;
          const cwd = await this.resolveCwd(
            parsed.data.method === DaemonSettingsMethod.RESOLVE_USER_PREFERENCES
              ? parsed.data.params.cwd
              : stateParams?.cwd
          );
          const ownerManager = SettingsManager.getInstance();
          const options = {
            settingsManager:
              cwd === undefined
                ? ownerManager
                : SettingsManager.createForWorkingDirectory(cwd),
            runtimeAuthConfig: this.runtimeAuthConfig,
            principal: { userId, orgId },
            isCurrent,
          };
          try {
            const result =
              parsed.data.method === DaemonSettingsMethod.APPLY_USER_PREFERENCES
                ? await applyUserPreferences({
                    ...bindUserPreferencesOperation(ownerManager, options),
                    intent: {
                      kind: PublicationIntentKind.Explicit,
                      conflict: parsed.data.params.conflict,
                    },
                  })
                : parsed.data.method ===
                    DaemonSettingsMethod.GET_USER_PREFERENCES_STATE
                  ? await readUserPreferencesState({
                      ownerManager,
                      access: options,
                      refresh: parsed.data.params.refresh,
                      includeSyncStatus: parsed.data.params.includeSyncStatus,
                    })
                  : await resolveUserPreferences({
                      ...bindUserPreferencesOperation(ownerManager, options),
                      choice: parsed.data.params,
                    });
            return {
              type: 'response',
              id: requestId,
              result,
            };
          } finally {
            if (cwd !== undefined) options.settingsManager.dispose();
          }
        }
        case DaemonSettingsMethod.GET_DEFAULT_SETTINGS: {
          const parsed = DaemonGetDefaultSettingsRequestSchema.parse(request);
          const cwd = await this.resolveCwd(parsed.params.cwd);
          return {
            type: 'response',
            id: requestId,
            result: await getDefaultSettings(cwd),
          };
        }
        case DaemonSettingsMethod.UPDATE_SESSION_DEFAULTS: {
          const parsed =
            DaemonUpdateSessionDefaultsRequestSchema.safeParse(request);
          if (!parsed.success) {
            return {
              type: 'response',
              id: requestId,
              error: {
                code: JsonRpcErrorCode.INVALID_PARAMS,
                message: 'Invalid session defaults request.',
              },
            };
          }
          try {
            return {
              type: 'response',
              id: requestId,
              result: await updateSessionDefaults(parsed.data.params),
            };
          } catch (error) {
            // The kind is an errno code or class name, never a path, so callers
            // can tell a locked file from a permission or validation failure.
            const reason = getErrorKind(error);
            logWarn('[Daemon] Session defaults could not be saved', { reason });
            return {
              type: 'response',
              id: requestId,
              error: {
                code: JsonRpcErrorCode.INTERNAL_ERROR,
                message:
                  'Session defaults could not be saved. Check local settings and permissions, then retry.',
                data: { reason },
              },
            };
          }
        }
        case DaemonSettingsMethod.LIST_CUSTOM_MODELS: {
          DaemonListCustomModelsRequestSchema.parse(request);
          return {
            type: 'response',
            id: requestId,
            result: await listCustomModels(),
          };
        }
        case DaemonSettingsMethod.SYNC_CONNECTED_MODEL_PROVIDERS: {
          DaemonSyncConnectedModelProvidersRequestSchema.parse(request);
          // Operator connections (including shared sessions) act for another user and must not rewrite this user's settings.json.
          if (
            context.user.operator ||
            this.options.areSettingsWritesProhibited?.() !== false
          )
            throw new ResponseError403Forbidden(
              'Connected model providers cannot be synced from this connection'
            );
          await syncConnectedModelProviders();
          return { type: 'response', id: requestId, result: {} };
        }
        case DaemonSettingsMethod.UPSERT_CUSTOM_MODEL: {
          const parsed =
            DaemonUpsertCustomModelRequestSchema.safeParse(request);
          if (!parsed.success) {
            // Zod issues can contain credentials in rejected values or keys.
            return {
              type: 'response',
              id: requestId,
              error: {
                code: JsonRpcErrorCode.INVALID_PARAMS,
                message:
                  'Invalid custom model request; check field names and values',
              },
            };
          }
          return {
            type: 'response',
            id: requestId,
            result: await upsertCustomModel(parsed.data.params),
          };
        }
        case DaemonSettingsMethod.DELETE_CUSTOM_MODEL: {
          const parsed = DaemonDeleteCustomModelRequestSchema.parse(request);
          return {
            type: 'response',
            id: requestId,
            result: await deleteCustomModel(parsed.params),
          };
        }
        case DaemonSettingsMethod.TEST_CUSTOM_MODEL: {
          const { testCustomModel } = this.options;
          if (!testCustomModel) return this.methodNotFound(request);
          // Operators act for another user and must not spend this user's provider credentials.
          if (context.user.operator)
            throw new ResponseError403Forbidden(
              'Custom models cannot be tested from this connection'
            );
          const parsed = DaemonTestCustomModelRequestSchema.safeParse(request);
          if (!parsed.success) {
            return {
              type: 'response',
              id: requestId,
              error: {
                code: JsonRpcErrorCode.INVALID_PARAMS,
                message: 'Invalid custom model test request',
              },
            };
          }
          const model = await resolveCustomModelForTest(parsed.data.params);
          const result = await testCustomModel({
            model,
            timeoutMs:
              parsed.data.params.timeoutMs ??
              DAEMON_TEST_CUSTOM_MODEL_DEFAULT_TIMEOUT_MS,
          });
          logInfo('[Daemon] Custom model test finished', {
            state: result.ok ? 'ok' : result.reason,
            statusCode: result.ok ? undefined : result.status,
            durationMs: result.ok ? result.latencyMs : undefined,
          });
          return { type: 'response', id: requestId, result };
        }
        default:
          return this.methodNotFound(request);
      }
    } catch (error) {
      if (providerMethod) {
        const conflict = error instanceof CustomModelsConflictError;
        const invalid =
          error instanceof ResponseError400BadRequest ||
          error instanceof ResponseError403Forbidden;
        logWarn('[Daemon] Provider settings request failed', {
          method: request.method,
          reason: getErrorKind(error),
        });
        if (error instanceof ResponseError404NotFound)
          return {
            type: 'response',
            id: requestId,
            error: {
              code: JsonRpcErrorCode.ENTITY_NOT_FOUND,
              message: 'Provider not found',
            },
          };
        return {
          type: 'response',
          id: requestId,
          error: {
            code: conflict
              ? JsonRpcErrorCode.CONFLICT
              : invalid
                ? JsonRpcErrorCode.INVALID_PARAMS
                : JsonRpcErrorCode.INTERNAL_ERROR,
            message: conflict
              ? 'Provider settings changed; refresh and try again'
              : invalid
                ? 'Provider request is invalid or unavailable'
                : 'Could not access provider settings',
          },
        };
      }
      if (request.method === DaemonSettingsMethod.CONFIG_ITEMS) {
        const failure =
          error instanceof ResponseError400BadRequest
            ? {
                reason: ConfigSyncFailureReason.InvalidInput,
                message: error.message,
                statusCode: undefined,
              }
            : getConfigSyncFailure(error);
        logWarn('[Daemon] Configuration request could not complete', {
          reason: failure.reason,
          statusCode: failure.statusCode,
          phase: 'request',
        });
        return {
          type: 'response',
          id: requestId,
          error: {
            code: configSyncErrorCode(failure.reason),
            message: failure.message,
            data: {
              reason: failure.reason,
            },
          },
        };
      }
      if (
        error instanceof ResponseError400BadRequest &&
        (request.method !== DaemonSettingsMethod.UPSERT_CUSTOM_MODEL ||
          (request.params !== null &&
            typeof request.params === 'object' &&
            'configuration' in request.params) ||
          error.metadata?.reason === CUSTOM_MODEL_BASE_URL_INVALID_REASON)
      ) {
        return {
          type: 'response',
          id: requestId,
          error: {
            code: JsonRpcErrorCode.INVALID_PARAMS,
            message: error.message,
          },
        };
      }
      if (
        request.method === DaemonSettingsMethod.UPSERT_CUSTOM_MODEL &&
        error instanceof ResponseError403Forbidden
      ) {
        return {
          type: 'response',
          id: requestId,
          error: {
            code: JsonRpcErrorCode.INVALID_PARAMS,
            message: error.message,
          },
        };
      }
      if (
        request.method === DaemonSettingsMethod.TEST_CUSTOM_MODEL &&
        error instanceof ResponseError404NotFound
      ) {
        return {
          type: 'response',
          id: requestId,
          error: {
            code: JsonRpcErrorCode.ENTITY_NOT_FOUND,
            message: error.message,
          },
        };
      }
      if (
        (request.method ===
          DaemonSettingsMethod.SYNC_CONNECTED_MODEL_PROVIDERS ||
          request.method === DaemonSettingsMethod.TEST_CUSTOM_MODEL) &&
        error instanceof ResponseError403Forbidden
      ) {
        return {
          type: 'response',
          id: requestId,
          error: {
            code: JsonRpcErrorCode.INVALID_REQUEST,
            message: error.message,
          },
        };
      }
      if (error instanceof CustomModelsConflictError) {
        return {
          type: 'response',
          id: requestId,
          error: {
            code: JsonRpcErrorCode.CONFLICT,
            message: error.message,
            data: { reason: error.reason },
          },
        };
      }
      if (request.method === DaemonSettingsMethod.APPLY_USER_PREFERENCES) {
        logWarn('[Daemon] Could not confirm preference Apply');
        return {
          type: 'response',
          id: requestId,
          result: { status: DaemonUserPreferencesApplyStatus.Failed },
        };
      }
      if (
        request.method === DaemonSettingsMethod.GET_USER_PREFERENCES_STATE ||
        request.method === DaemonSettingsMethod.RESOLVE_USER_PREFERENCES
      ) {
        logWarn('[Daemon] Could not complete local preference reconciliation');
        return {
          type: 'response',
          id: requestId,
          result: { status: DaemonUserPreferencesStateStatus.Failed },
        };
      }
      if (
        request.method === DaemonSettingsMethod.LIST_CUSTOM_MODELS ||
        request.method === DaemonSettingsMethod.UPSERT_CUSTOM_MODEL ||
        request.method === DaemonSettingsMethod.DELETE_CUSTOM_MODEL ||
        request.method === DaemonSettingsMethod.TEST_CUSTOM_MODEL
      ) {
        const invalidSettingsFile = isInvalidSettingsFileError(error);
        const reason = invalidSettingsFile
          ? 'invalid-settings-file'
          : getErrorKind(error);
        logWarn('[Daemon] Custom model settings request failed', {
          method: request.method,
          reason,
        });
        return {
          type: 'response',
          id: requestId,
          error: {
            code: JsonRpcErrorCode.INTERNAL_ERROR,
            message: invalidSettingsFile
              ? 'settings.json cannot be parsed as a JSON object. Repair the file and try again; your models were not overwritten.'
              : 'Could not access custom models. Check your local settings and try again.',
            data: { reason },
          },
        };
      }
      logWarn('[Daemon] Settings request failed', {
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
