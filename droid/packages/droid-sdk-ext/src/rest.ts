import { createFactoryApi } from '@factory/droid-sdk-api';
import {
  DroidClientError,
  ProtocolError,
  TimeoutError,
} from '@factory/droid-sdk-core/errors';
import {
  FACTORY_CLIENT_HEADER,
  FACTORY_SDK_HEADER,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  ClientType,
  readableListSchema,
} from '@factory/droid-sdk-core/protocol/shared';
import {
  AnswerSessionElicitationRequestSchema,
  AnswerSessionElicitationResponseSchema,
  ListSessionElicitationsResponseSchema,
  SessionElicitationSchema,
  type AnswerSessionElicitationResponse,
  type ListSessionElicitationsResponse,
} from '@factory/droid-sdk-core/sessions';

import { SDK_IDENTITY } from './constants.js';
import { ConnectionError } from './errors.js';
import {
  ComputerListResponseSchema,
  ComputerMetricsResponseSchema,
  ComputerSchema,
  EnvironmentListResponseSchema,
  MachineTemplateListResponseSchema,
  MachineTemplateSchema,
  RefreshComputerResponseSchema,
  RemoteSessionListResponseSchema,
} from './rest-types.js';
import { apiKeyAsSent, isRecord } from './utils.js';

import type {
  AnswerRemoteSessionElicitationOptions,
  Computer,
  ComputerListResponse,
  ComputerMetricsResponse,
  CreateComputerOptions,
  DeleteComputerOptions,
  FactoryApiOptions,
  GetComputerByNameOptions,
  GetComputerMetricsOptions,
  GetComputerOptions,
  GetMachineTemplateOptions,
  ListComputersOptions,
  ListEnvironmentsOptions,
  EnvironmentListResponse,
  ListMachineTemplatesOptions,
  ListRemoteSessionElicitationsOptions,
  ListRemoteSessionsOptions,
  MachineTemplate,
  MachineTemplateListResponse,
  RefreshComputerOptions,
  RefreshComputerResponse,
  RemoteSessionListResponse,
  RestartComputerOptions,
  RetryInstallDepsOptions,
  UpdateComputerOptions,
} from './rest-types.js';
import type {
  CreateComputerRequestBody,
  UpdateComputerRequestBody,
} from '@factory/api';
import type { FactoryApiRequest } from '@factory/droid-sdk-api';
import type { z } from 'zod';

const DEFAULT_BASE_URL = 'https://api.factory.ai';

interface FetchOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: Record<string, unknown>;
  /** Raw request bytes, sent as `application/octet-stream` instead of a JSON body. */
  rawBody?: Uint8Array;
  /** Merged over the default auth and attribution headers. */
  headers?: Record<string, string>;
  /** Builds the error thrown for a non-2xx response; the default treats 401/403 as auth failures. */
  toError?: (status: number, body: unknown) => Error;
  /** Aborts the request; an `AbortSignal.timeout` abort surfaces as `TimeoutError`. */
  signal?: AbortSignal;
  redirect?: 'error' | 'follow' | 'manual';
}

function abortError(signal: AbortSignal | undefined): Error | undefined {
  if (!signal?.aborted) return undefined;
  const reason: unknown = signal.reason;
  if (reason instanceof Error && reason.name === 'TimeoutError') {
    return new TimeoutError('Factory API request timed out');
  }
  return new ConnectionError('Factory API request was aborted');
}

function extractErrorMessage(body: unknown, status: number): string {
  if (isRecord(body) && typeof body.error === 'string') {
    return body.error;
  }
  return `Factory API error (status ${status})`;
}

function defaultApiError(status: number, body: unknown): Error {
  const message = extractErrorMessage(body, status);
  if (status === 401 || status === 403) {
    return new ProtocolError(`Invalid or expired API key: ${message}`, {
      code: status,
    });
  }
  return new ProtocolError(message, { code: status });
}

function requestBody(options: FetchOptions | undefined): {
  body?: string | Uint8Array<ArrayBuffer>;
} {
  if (options?.body) return { body: JSON.stringify(options.body) };
  // fetch's BodyInit takes only ArrayBuffer-backed views; a Buffer may not be one.
  if (options?.rawBody) return { body: new Uint8Array(options.rawBody) };
  return {};
}

async function sendRequest(
  path: string,
  apiKey: string,
  baseUrl: string | undefined,
  options: FetchOptions | undefined,
  accept: string
): Promise<Response> {
  const url = `${baseUrl ?? DEFAULT_BASE_URL}${path}`;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${apiKeyAsSent(apiKey)}`,
    Accept: accept,
    [FACTORY_CLIENT_HEADER]: ClientType.SDK,
    [FACTORY_SDK_HEADER]: SDK_IDENTITY,
    ...options?.headers,
  };
  if (options?.body) {
    headers['Content-Type'] = 'application/json';
  } else if (options?.rawBody) {
    headers['Content-Type'] = 'application/octet-stream';
  }

  try {
    return await fetch(url, {
      method: options?.method ?? 'GET',
      headers,
      ...requestBody(options),
      ...(options?.signal ? { signal: options.signal } : {}),
      ...(options?.redirect ? { redirect: options.redirect } : {}),
    });
  } catch {
    // fetch's message quotes a header value it refuses, the API key included.
    throw (
      abortError(options?.signal) ??
      new ConnectionError('Failed to reach Factory API')
    );
  }
}

export async function factoryFetch(
  path: string,
  apiKey: string,
  baseUrl?: string,
  options?: FetchOptions
): Promise<unknown> {
  const response = await sendRequest(
    path,
    apiKey,
    baseUrl,
    options,
    'application/json'
  );

  if (response.status === 204) {
    return undefined;
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    const aborted = abortError(options?.signal);
    if (aborted) throw aborted;
    // A proxy's non-JSON error page still says the request was refused.
    if (!response.ok) {
      throw (options?.toError ?? defaultApiError)(response.status, undefined);
    }
    throw new ProtocolError(
      `Factory API returned non-JSON response (status ${response.status})`
    );
  }

  if (!response.ok) {
    throw (options?.toError ?? defaultApiError)(response.status, body);
  }

  return body;
}

export function createApiRequest({
  apiKey,
  baseUrl,
}: FactoryApiOptions): FactoryApiRequest {
  return async (path, options) => {
    try {
      return await factoryFetch(path, apiKey, baseUrl, options);
    } catch (error) {
      if (
        error instanceof ProtocolError &&
        typeof error.metadata?.code === 'number'
      )
        Object.assign(error, { status: error.metadata.code });
      throw error;
    }
  };
}

/** Like `factoryFetch`, but resolves the raw bytes of a successful response. */
export async function factoryFetchBytes(
  path: string,
  apiKey: string,
  baseUrl?: string,
  options?: FetchOptions
): Promise<Uint8Array> {
  const response = await sendRequest(
    path,
    apiKey,
    baseUrl,
    options,
    'application/octet-stream'
  );
  if (!response.ok) {
    // Error bodies are JSON; a proxy's non-JSON error page still keeps its status.
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      const aborted = abortError(options?.signal);
      if (aborted) throw aborted;
    }
    throw (options?.toError ?? defaultApiError)(response.status, body);
  }
  try {
    return new Uint8Array(await response.arrayBuffer());
  } catch (error) {
    throw (
      abortError(options?.signal) ??
      new ConnectionError(
        `Failed to read Factory API response: ${error instanceof Error ? error.message : String(error)}`
      )
    );
  }
}

export function parseResponse<T extends z.ZodTypeAny>(
  body: unknown,
  schema: T
): z.output<T> {
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    throw new ProtocolError(
      `Unexpected response format from Factory API: ${parsed.error.message}`
    );
  }
  return parsed.data;
}

export async function listMachineTemplates(
  options: ListMachineTemplatesOptions
): Promise<MachineTemplateListResponse> {
  const body = await createFactoryApi(
    createApiRequest(options)
  ).listMachineTemplates();
  return parseResponse(body, MachineTemplateListResponseSchema);
}

export async function listEnvironments(
  options: ListEnvironmentsOptions
): Promise<EnvironmentListResponse> {
  const body = await createFactoryApi(
    createApiRequest(options)
  ).listEnvironments({ signal: options.signal });
  return parseResponse(body, EnvironmentListResponseSchema);
}

export async function getMachineTemplate(
  options: GetMachineTemplateOptions
): Promise<MachineTemplate> {
  const body = await createFactoryApi(
    createApiRequest(options)
  ).getMachineTemplate({ templateId: options.templateId });
  return parseResponse(body, MachineTemplateSchema);
}

export async function listComputers(
  options: ListComputersOptions
): Promise<ComputerListResponse> {
  const body = await createFactoryApi(
    createApiRequest(options)
  ).listComputers();
  return parseResponse(body, ComputerListResponseSchema);
}

export async function getComputer(
  options: GetComputerOptions
): Promise<Computer> {
  const body = await createFactoryApi(createApiRequest(options)).getComputer(
    options
  );
  return parseResponse(body, ComputerSchema);
}

export async function createComputer(
  options: CreateComputerOptions
): Promise<Computer> {
  const reqBody: CreateComputerRequestBody = {
    name: options.name,
    remoteUser: options.remoteUser,
  };
  if (options.provider != null) reqBody.provider = options.provider;
  if (options.hostId != null) reqBody.hostId = options.hostId;
  if (options.repos != null) reqBody.repos = options.repos;
  if (options.autoInstallDeps != null)
    reqBody.autoInstallDeps = options.autoInstallDeps;
  if (options.serviceAccountId != null)
    reqBody.serviceAccountId = options.serviceAccountId;

  const body = await createFactoryApi(createApiRequest(options)).createComputer(
    reqBody
  );
  return parseResponse(body, ComputerSchema);
}

export async function getComputerByName(
  options: GetComputerByNameOptions
): Promise<Computer> {
  const body = await createFactoryApi(
    createApiRequest(options)
  ).getComputerByName(options);
  return parseResponse(body, ComputerSchema);
}

export async function updateComputer(
  options: UpdateComputerOptions
): Promise<Computer> {
  const reqBody: UpdateComputerRequestBody = {};
  if (options.name != null) reqBody.name = options.name;
  if (options.remoteUser != null) reqBody.remoteUser = options.remoteUser;
  if (options.hostId != null) reqBody.hostId = options.hostId;

  const body = await createFactoryApi(createApiRequest(options)).updateComputer(
    {
      computerId: options.computerId,
      body: reqBody,
    }
  );
  return parseResponse(body, ComputerSchema);
}

export async function deleteComputer(
  options: DeleteComputerOptions
): Promise<void> {
  await createFactoryApi(createApiRequest(options)).deleteComputer(options);
}

export async function restartComputer(
  options: RestartComputerOptions
): Promise<void> {
  await createFactoryApi(createApiRequest(options)).restartComputer(options);
}

export async function refreshComputer(
  options: RefreshComputerOptions
): Promise<RefreshComputerResponse> {
  const body = await createFactoryApi(
    createApiRequest(options)
  ).refreshComputer(options);
  return parseResponse(body, RefreshComputerResponseSchema);
}

export async function getComputerMetrics(
  options: GetComputerMetricsOptions
): Promise<ComputerMetricsResponse> {
  const body = await createFactoryApi(
    createApiRequest(options)
  ).getComputerMetrics({ ...options, start: options.start ?? undefined });
  return parseResponse(body, ComputerMetricsResponseSchema);
}

export async function retryInstallDeps(
  options: RetryInstallDepsOptions
): Promise<Computer> {
  const body = await createFactoryApi(
    createApiRequest(options)
  ).retryInstallDeps(options);
  return parseResponse(body, ComputerSchema);
}

export async function listRemoteSessions(
  options: ListRemoteSessionsOptions
): Promise<RemoteSessionListResponse> {
  const body = await createFactoryApi(createApiRequest(options)).listSessions({
    computerId: options.computerId ?? undefined,
    limit: options.limit ?? undefined,
    cursor: options.cursor ?? undefined,
  });
  return parseResponse(body, RemoteSessionListResponseSchema);
}

// An elicitation a newer server adds, or one this SDK cannot parse, is
// skipped instead of failing the whole list.
const ReadableListSessionElicitationsResponseSchema =
  ListSessionElicitationsResponseSchema.extend({
    elicitations: readableListSchema(SessionElicitationSchema),
  });

/**
 * The permission prompts and AskUser questions a remote session is waiting on.
 * Each item carries the params a `permissionHandler` or `askUserHandler`
 * receives, so the same handler can answer it. Queued AskUser questions, which
 * the agent does not wait on, are not listed; they are answered in Factory's
 * own apps.
 */
export async function listRemoteSessionElicitations(
  options: ListRemoteSessionElicitationsOptions
): Promise<ListSessionElicitationsResponse> {
  const body = await createFactoryApi(
    createApiRequest(options)
  ).listSessionElicitations(options);
  return parseResponse(body, ReadableListSessionElicitationsResponseSchema);
}

/** Answers one pending elicitation from {@link listRemoteSessionElicitations}. */
export async function answerRemoteSessionElicitation(
  options: AnswerRemoteSessionElicitationOptions
): Promise<AnswerSessionElicitationResponse> {
  const { answer } = options;
  // Handler results use the protocol's string literals; parsing narrows them
  // to the request type and drops fields the API does not take.
  const parsed = AnswerSessionElicitationRequestSchema.safeParse(
    typeof answer === 'string' ? { selectedOption: answer } : answer
  );
  if (!parsed.success) {
    throw new DroidClientError('Invalid session elicitation answer', {
      cause: parsed.error,
    });
  }
  const body = await createFactoryApi(
    createApiRequest(options)
  ).answerSessionElicitation({
    sessionId: options.sessionId,
    requestId: options.requestId,
    body: parsed.data,
  });
  return parseResponse(body, AnswerSessionElicitationResponseSchema);
}
