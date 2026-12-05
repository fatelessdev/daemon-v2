import os from 'os';

import { z } from 'zod';

import { BackendRoute } from '@factory/common/api/backend';
import {
  AvailableComputerProvider,
  AvailableComputerProvidersResponseSchema,
  Computer,
  ComputerListResponse,
  ComputerListResponseSchema,
  ComputerProviderType,
  ComputerSchema,
  ComputerSource,
  RecordComputerActivityRequest,
  UpdateComputerRequestSchema,
} from '@factory/common/api/v0/computers';
import { ComputerReadSchema } from '@factory/droid-sdk-core/computers';
import {
  AuthenticationError,
  isFetchError,
  MetaError,
} from '@factory/logging/errors';
import {
  ComputerListPhase,
  OtelTracing,
  SpanAttribute,
  SpanName,
} from '@factory/logging/tracing';
import { getCredentialAvailability } from '@factory/runtime/auth';
import { CredentialAvailability, redactedZodIssues } from '@factory/utils/api';

import { BackendClient } from '@/api/BackendClient';
import type { BackendRouteRequest } from '@/api/types';
import { getRuntimeAuthConfig } from '@/environment';

/**
 * Refuses a computer lookup unsent when no Factory credential is stored: it
 * could only be refused, and a refusal is not a missing computer. A credential
 * that cannot be read right now is sent as before.
 */
async function assertFactoryCredentialStored(): Promise<void> {
  if (
    (await getCredentialAvailability(getRuntimeAuthConfig())) ===
    CredentialAvailability.Absent
  ) {
    throw new AuthenticationError('No access token available');
  }
}

/**
 * Reads one computer, or null when the backend has none (404). With no
 * Factory credential stored it throws an AuthenticationError unsent, and a
 * request whose signal aborts during that check is not sent either.
 * `tolerant` reads a status or source this client does not know as absent
 * instead of failing the read.
 */
async function readComputer(
  request: BackendRouteRequest,
  { tolerant = false }: { tolerant?: boolean } = {}
): Promise<Computer | null> {
  await assertFactoryCredentialStored();
  request.init?.signal?.throwIfAborted();
  try {
    const response = await new BackendClient().request(request);
    const result = (tolerant ? ComputerReadSchema : ComputerSchema).safeParse(
      await response.json()
    );
    if (!result.success) {
      throw new MetaError('Invalid computer response', {
        data: { issues: redactedZodIssues(result.error) },
      });
    }
    return result.data;
  } catch (error) {
    if (isFetchError(error) && error.response.status === 404) {
      return null;
    }
    throw error;
  }
}

/**
 * Fetch computer details by ID from the backend API. `sharedSessionId` reads
 * a service account's computer through membership of that shared session.
 * `tolerant` reads a status or source this client does not know as absent.
 */
export function getComputerById(
  computerId: string,
  {
    sharedSessionId,
    signal,
    tolerant = false,
  }: { sharedSessionId?: string; signal?: AbortSignal; tolerant?: boolean } = {}
): Promise<Computer | null> {
  return readComputer(
    {
      route: BackendRoute.GetComputer,
      params: { computerId },
      init: { signal },
      ...(sharedSessionId && {
        query: new URLSearchParams({ sharedSessionId }),
      }),
    },
    { tolerant }
  );
}

/** Fetch computer details by name from the backend API. */
export function getComputerByName(name: string): Promise<Computer | null> {
  return readComputer({
    route: BackendRoute.GetComputerByName,
    params: { computerName: name },
  });
}

interface RegisterByomComputerParams {
  name: string;
  hostId?: string;
}

/** Register a BYOM computer. Returns the created computer with relayClientUrl. */
export async function registerByomComputer({
  name,
  hostId,
}: RegisterByomComputerParams): Promise<Computer> {
  const response = await new BackendClient().request({
    route: BackendRoute.CreateComputer,
    init: {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name,
        provider: ComputerProviderType.Byom,
        ...(hostId ? { hostId } : {}),
        remoteUser: os.userInfo().username,
      }),
    },
  });
  const data = await response.json();
  const result = ComputerSchema.safeParse(data);
  if (!result.success) {
    throw new MetaError('Invalid computer response from register', { data });
  }
  return result.data;
}

/**
 * The request runs inside its phase span, so the backend's spans join this
 * trace.
 */
async function requestComputerList(
  params: URLSearchParams
): Promise<ComputerListResponse> {
  return await OtelTracing.trace(
    SpanName.COMPUTER_LIST,
    async () => {
      const response = await OtelTracing.traceComputerListPhase(
        ComputerListPhase.Request,
        () =>
          new BackendClient().request({
            route: BackendRoute.ListComputers,
            query: params,
          })
      );
      const body = await OtelTracing.traceComputerListPhase(
        ComputerListPhase.Body,
        async (span) => {
          const bytes = new Uint8Array(await response.arrayBuffer());
          span.setAttributes({
            [SpanAttribute.FACTORY_COMPUTER_LIST_BYTES]: bytes.byteLength,
          });
          return bytes;
        }
      );
      return OtelTracing.traceComputerListPhase(
        ComputerListPhase.Validate,
        (span) => {
          const result = ComputerListResponseSchema.safeParse(
            JSON.parse(new TextDecoder().decode(body))
          );
          if (!result.success) {
            throw new MetaError('Invalid computer list response', {
              data: { issues: redactedZodIssues(result.error) },
            });
          }
          const { computers } = result.data;
          span.setAttributes({
            [SpanAttribute.FACTORY_COMPUTER_LIST_RETURNED]: computers.length,
            [SpanAttribute.FACTORY_COMPUTER_LIST_UNLISTED]: computers.filter(
              (computer) => computer.isListed === false
            ).length,
          });
          return result.data;
        }
      );
    },
    {
      sanitizeErrors: true,
      attributes: {
        [SpanAttribute.FACTORY_COMPUTER_LIST_INCLUDE_UNLISTED]:
          params.get('includeUnlisted') === 'true',
      },
    }
  );
}

interface ListComputersOptions {
  /**
   * List a service account's computers instead of the caller's own. The
   * backend admits this only for a human who may use the account
   * (`resolveEffectiveOwner`); anyone else gets a 403.
   */
  serviceAccountId?: string;
  /** Also list unlisted computers, such as those created from a template. */
  includeUnlisted?: boolean;
}

/**
 * List the caller's listed computers, or a service account's when asked.
 * Unlisted ones, such as those created from a template, are read by host
 * ({@link listComputersOnHosts}) or by id.
 */
export async function listComputers(
  options: ListComputersOptions = {}
): Promise<ComputerListResponse> {
  const params = new URLSearchParams();
  if (options.serviceAccountId) {
    params.set('serviceAccountId', options.serviceAccountId);
  }
  if (options.includeUnlisted) params.set('includeUnlisted', 'true');
  return await requestComputerList(params);
}

/**
 * Whether this deployment lists computers: a customer deployment serves one
 * computer's record to its own daemon, and no list.
 */
export function isComputerListAvailable(): boolean {
  return new BackendClient().isRouteAvailable(BackendRoute.ListComputers);
}

/**
 * Every computer the caller owns on these hosts, listed or not; at most
 * `MAX_COMPUTER_LIST_HOST_IDS` hosts, sent as one comma-separated `hostId`.
 * No hosts, no request. The list route has no Prem path, so this reaches
 * only Factory's backend: on a customer deployment it throws unsent.
 */
export async function listComputersOnHosts(
  hostIds: readonly string[]
): Promise<ComputerListResponse> {
  if (hostIds.length === 0) return { computers: [] };
  return await requestComputerList(
    new URLSearchParams({ hostId: hostIds.join(','), includeUnlisted: 'true' })
  );
}

/**
 * Managed providers the caller's organization currently allows, after its
 * admin, plan and region policy. BYOM is never listed.
 */
export async function listAvailableComputerProviders(): Promise<
  AvailableComputerProvider[]
> {
  const response = await new BackendClient().request({
    route: BackendRoute.ListComputerProviders,
  });
  const data = await response.json();
  const result = AvailableComputerProvidersResponseSchema.safeParse(data);
  if (!result.success) {
    throw new MetaError('Invalid available computer providers response', {
      data,
    });
  }
  return result.data.providers;
}

/**
 * One computer per task; never adds it to the durable computer list. The idle
 * GC reclaims it.
 */
export async function createTemplateComputer({
  templateId,
  name,
}: {
  templateId: string;
  name: string;
}): Promise<Computer> {
  const response = await new BackendClient().request({
    route: BackendRoute.CreateComputer,
    init: {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name,
        source: {
          kind: ComputerSource.Template,
          templateId,
          isListed: false,
        },
      }),
    },
  });
  const result = ComputerSchema.safeParse(await response.json());
  if (!result.success)
    throw new MetaError('Invalid template computer response');
  return result.data;
}

interface RepairComputerHostIdParams {
  computerId: string;
  hostId: string;
}

/** Repair a missing backend computer hostId. The backend owns binding attribution. */
export async function repairComputerHostId({
  computerId,
  hostId,
}: RepairComputerHostIdParams): Promise<void> {
  await new BackendClient().request({
    route: BackendRoute.UpdateComputer,
    params: { computerId },
    init: {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hostId }),
    },
  });
}

interface UpdateComputerRemoteUserParams {
  computerId: string;
  remoteUser: string;
}

/** Update a BYOM computer's remoteUser field to match the daemon's current OS account. */
export async function updateComputerRemoteUser({
  computerId,
  remoteUser,
}: UpdateComputerRemoteUserParams): Promise<void> {
  const body = UpdateComputerRequestSchema.parse({ remoteUser });
  await new BackendClient().request({
    route: BackendRoute.UpdateComputer,
    params: { computerId },
    init: {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
  });
}

/**
 * Records activity on a computer at `observedAt` (epoch milliseconds), which
 * keeps the backend from idling it. A Factory Private OpenCompute deployment
 * requires the observation time; hosted ignores the body.
 */
export async function recordComputerActivity(
  computerId: string,
  observedAt: number
): Promise<void> {
  await new BackendClient().request({
    route: BackendRoute.RecordComputerActivity,
    params: { computerId },
    init: {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        observedAt,
      } satisfies RecordComputerActivityRequest),
    },
  });
}

/** The part of a computer's session list that names its sessions. */
const ComputerSessionListSchema = z.object({
  sessions: z.array(z.object({ sessionId: z.string() })),
});

/**
 * The IDs of up to `limit` sessions on a computer, which the backend reads
 * from the computer's daemon. A customer Prem serves no such read, so it is
 * refused there unsent.
 */
export async function listComputerSessionIds(
  computerId: string,
  { limit }: { limit: number }
): Promise<string[]> {
  const response = await new BackendClient().request({
    route: BackendRoute.ListComputerSessions,
    query: new URLSearchParams({ computerId, limit: String(limit) }),
  });
  const result = ComputerSessionListSchema.safeParse(await response.json());
  if (!result.success) {
    throw new MetaError('Invalid computer session list response');
  }
  return result.data.sessions.map(({ sessionId }) => sessionId);
}

/** Delete a computer by ID. */
export async function deleteComputer(computerId: string): Promise<void> {
  await new BackendClient().request({
    route: BackendRoute.DeleteComputer,
    params: { computerId },
  });
}
