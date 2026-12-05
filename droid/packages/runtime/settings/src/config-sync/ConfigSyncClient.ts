import {
  ConfigBatchReadRequestSchema,
  ConfigBatchReadResponseSchema,
  ConfigBatchPublishRequestSchema,
  ConfigBatchPublishResponseSchema,
  ConfigConflictResponseSchema,
  ConfigCreateRequestSchema,
  ConfigDeleteRequestSchema,
  ConfigHistoryQuerySchema,
  ConfigHistoryResponseSchema,
  ConfigItemIdSchema,
  ConfigListQuerySchema,
  ConfigListResponseSchema,
  ConfigPublishRequestSchema,
  ConfigReadResponseSchema,
  ConfigRestoreRequestSchema,
  ConfigRevisionSchema,
  ConfigWriteResponseSchema,
  CONFIG_SYNC_API_PATH,
} from '@factory/common/api/config-sync';
import { MetaError } from '@factory/common/errors';
import { DaemonConfigSyncFailureReason } from '@factory/droid-sdk-core/protocol/daemon';
import { FetchError } from '@factory/logging/errors';
import { getFactoryApiConfig } from '@factory/utils/api';
import { fetch } from '@factory/utils/api/fetch';
import { withTimeout } from '@factory/utils/function';

import { ConfigSyncApiError, ConfigSyncError } from './errors';

import type {
  ConfigBatchReadRequest,
  ConfigBatchPublishRequest,
  ConfigCreateRequest,
  ConfigDeleteRequest,
  ConfigHistoryQuery,
  ConfigPublishRequest,
  ConfigRestoreRequest,
} from '@factory/common/api/config-sync';
import type { FactoryApiConfig } from '@factory/utils/api';
import type { z } from 'zod';

const REQUEST_TIMEOUT_MS = 30_000;

/** Explicit sync transport. No background writes, automatic replay, or SaaS fallback. */
export class ConfigSyncClient {
  private readonly config?: FactoryApiConfig;

  private readonly signal?: AbortSignal;

  private readonly onAccessDenied?: (statusCode: number) => void;

  constructor(
    config?: FactoryApiConfig,
    signal?: AbortSignal,
    onAccessDenied?: (statusCode: number) => void
  ) {
    this.config = config;
    this.signal = signal;
    this.onAccessDenied = onAccessDenied;
  }

  /** Preserve the bound transport and parent cancellation while shortening a request's lifetime. */
  withSignal(signal: AbortSignal): ConfigSyncClient {
    return new ConfigSyncClient(
      this.config,
      AbortSignal.any([signal, ...(this.signal ? [this.signal] : [])]),
      this.onAccessDenied
    );
  }

  private async request<TSchema extends z.ZodTypeAny>(
    path: string,
    init: { method: 'GET' | 'POST' | 'DELETE'; body?: string },
    schema: TSchema
  ): Promise<z.output<TSchema>> {
    const controller = new AbortController();
    const deadline = Date.now() + REQUEST_TIMEOUT_MS;
    const signal = AbortSignal.any([
      controller.signal,
      ...(this.signal ? [this.signal] : []),
    ]);
    try {
      return await withTimeout(
        this.requestOnce(path, init, schema, signal, deadline),
        Math.max(0, deadline - Date.now())
      );
    } catch (cause) {
      if (cause instanceof ConfigSyncApiError) throw cause;
      if (cause instanceof FetchError) {
        if (cause.response.status === 401 || cause.response.status === 403)
          this.onAccessDenied?.(cause.response.status);
        // Batch endpoints return missing items inside a successful response.
        // A route-level refusal means batches are unavailable, either because
        // this Prem predates the endpoints or feature admission is disabled.
        if (
          (path === '/items/read-batch' || path === '/items/publish-batch') &&
          [404, 405, 501].includes(cause.response.status)
        )
          throw new ConfigSyncError(
            'Configuration batch endpoints are unavailable',
            DaemonConfigSyncFailureReason.ServerUpgradeRequired
          );
        const raw = cause.metadata?.errorMessage;
        if (cause.response.status === 409 && typeof raw === 'string') {
          let body: unknown;
          try {
            body = JSON.parse(raw);
          } catch (parseError) {
            throw new ConfigSyncApiError(
              409,
              undefined,
              parseError instanceof Error ? parseError.name : typeof parseError
            );
          }
          const parsed = ConfigConflictResponseSchema.safeParse(body);
          throw new ConfigSyncApiError(
            409,
            parsed.success ? parsed.data.conflict : undefined
          );
        }
        throw new ConfigSyncApiError(cause.response.status);
      }
      // A timeout or lost connection may have followed a commit. The caller
      // must reread the same UUID, not retry with a newly observed revision.
      throw new ConfigSyncApiError();
    } finally {
      controller.abort();
    }
  }

  private async requestOnce<TSchema extends z.ZodTypeAny>(
    path: string,
    init: { method: 'GET' | 'POST' | 'DELETE'; body?: string },
    schema: TSchema,
    signal: AbortSignal,
    deadline: number
  ): Promise<z.output<TSchema>> {
    const config = this.config ?? getFactoryApiConfig();
    const premBaseUrl = await config?.getPremBaseUrl?.();
    signal.throwIfAborted();
    if (Date.now() >= deadline) throw new ConfigSyncApiError();
    if (!config || !premBaseUrl) throw new ConfigSyncApiError(503);
    const response = await fetch(
      `${CONFIG_SYNC_API_PATH}${path}`,
      {
        ...init,
        headers: { 'Content-Type': 'application/json' },
        signal,
      },
      { ...config, baseUrl: premBaseUrl, getBaseUrl: async () => premBaseUrl }
    );
    const result = schema.safeParse(await response.json());
    if (!result.success) throw new ConfigSyncApiError(502);
    return result.data;
  }

  private parse<TSchema extends z.ZodTypeAny>(
    schema: TSchema,
    input: unknown
  ): z.output<TSchema> {
    const result = schema.safeParse(input);
    if (!result.success)
      throw new MetaError('Invalid configuration sync request');
    return result.data;
  }

  public async list(query: z.input<typeof ConfigListQuerySchema> = {}) {
    const params = this.parse(ConfigListQuerySchema, query);
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined) search.set(key, String(value));
    }
    return await this.request(
      `/items?${search}`,
      { method: 'GET' },
      ConfigListResponseSchema
    );
  }

  public async read(itemId: string, revision?: string) {
    const id = this.parse(ConfigItemIdSchema, itemId);
    const suffix =
      revision === undefined
        ? ''
        : `/revisions/${this.parse(ConfigRevisionSchema, revision)}`;
    return await this.request(
      `/items/${id}${suffix}`,
      { method: 'GET' },
      ConfigReadResponseSchema
    );
  }

  public async readBatch(request: ConfigBatchReadRequest) {
    return await this.request(
      '/items/read-batch',
      {
        method: 'POST',
        body: JSON.stringify(this.parse(ConfigBatchReadRequestSchema, request)),
      },
      ConfigBatchReadResponseSchema
    );
  }

  public async publishBatch(request: ConfigBatchPublishRequest) {
    return await this.request(
      '/items/publish-batch',
      {
        method: 'POST',
        body: JSON.stringify(
          this.parse(ConfigBatchPublishRequestSchema, request)
        ),
      },
      ConfigBatchPublishResponseSchema
    );
  }

  public async history(
    itemId: string,
    query: Partial<ConfigHistoryQuery> = {}
  ) {
    const id = this.parse(ConfigItemIdSchema, itemId);
    const params = this.parse(ConfigHistoryQuerySchema, query);
    const search = new URLSearchParams({ limit: String(params.limit) });
    if (params.beforeRevision)
      search.set('beforeRevision', params.beforeRevision);
    return await this.request(
      `/items/${id}/history?${search}`,
      { method: 'GET' },
      ConfigHistoryResponseSchema
    );
  }

  public async create(request: ConfigCreateRequest) {
    const body = JSON.stringify(this.parse(ConfigCreateRequestSchema, request));
    return await this.request(
      '/items',
      { method: 'POST', body },
      ConfigWriteResponseSchema
    );
  }

  public async publish(itemId: string, request: ConfigPublishRequest) {
    const id = this.parse(ConfigItemIdSchema, itemId);
    const body = JSON.stringify(
      this.parse(ConfigPublishRequestSchema, request)
    );
    return await this.request(
      `/items/${id}/revisions`,
      { method: 'POST', body },
      ConfigWriteResponseSchema
    );
  }

  public async remove(itemId: string, request: ConfigDeleteRequest) {
    const id = this.parse(ConfigItemIdSchema, itemId);
    const body = JSON.stringify(this.parse(ConfigDeleteRequestSchema, request));
    return await this.request(
      `/items/${id}`,
      { method: 'DELETE', body },
      ConfigWriteResponseSchema
    );
  }

  public async restore(itemId: string, request: ConfigRestoreRequest) {
    const id = this.parse(ConfigItemIdSchema, itemId);
    const body = JSON.stringify(
      this.parse(ConfigRestoreRequestSchema, request)
    );
    return await this.request(
      `/items/${id}/restore`,
      { method: 'POST', body },
      ConfigWriteResponseSchema
    );
  }
}
