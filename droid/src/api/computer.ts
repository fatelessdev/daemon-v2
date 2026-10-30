import os from 'os';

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
} from '@factory/common/api/v0/computers';
import { isFetchError, MetaError } from '@factory/logging/errors';

import { BackendClient } from '@/api/BackendClient';

/**
 * Fetch computer details by ID from the backend API.
 * Returns null if computer is not found (404).
 */
export async function getComputerById(
  computerId: string
): Promise<Computer | null> {
  try {
    const response = await new BackendClient().request({
      route: BackendRoute.GetComputer,
      params: { computerId },
    });
    const data = await response.json();
    const result = ComputerSchema.safeParse(data);
    if (!result.success) {
      throw new MetaError('Invalid computer response:', {
        data,
        serializedErrors: result.error.issues,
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
 * Fetch computer details by name from the backend API.
 * Returns null if computer is not found (404).
 */
export async function getComputerByName(
  name: string
): Promise<Computer | null> {
  try {
    const response = await new BackendClient().request({
      route: BackendRoute.GetComputerByName,
      params: { computerName: name },
    });
    const data = await response.json();
    const result = ComputerSchema.safeParse(data);
    if (!result.success) {
      throw new MetaError('Invalid computer response:', {
        data,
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

interface ListComputersOptions {
  /**
   * List a service account's computers instead of the caller's own. The
   * backend admits this only for a human Manager+ (`resolveEffectiveOwner`);
   * anyone else gets a 403.
   */
  serviceAccountId?: string;
  /** Also list unlisted computers, such as those created from a template. */
  includeUnlisted?: boolean;
}

/** List the caller's computers, or a service account's when asked. */
export async function listComputers(
  options: ListComputersOptions = {}
): Promise<ComputerListResponse> {
  const params = new URLSearchParams();
  if (options.serviceAccountId) {
    params.set('serviceAccountId', options.serviceAccountId);
  }
  if (options.includeUnlisted) params.set('includeUnlisted', 'true');
  const response = await new BackendClient().request({
    route: BackendRoute.ListComputers,
    query: params,
  });
  const data = await response.json();
  const result = ComputerListResponseSchema.safeParse(data);
  if (!result.success) {
    throw new MetaError('Invalid computer list response', { data });
  }
  return result.data;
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
 * GC reclaims it unless `keepWhenIdle`.
 */
export async function createTemplateComputer({
  templateId,
  name,
  keepWhenIdle,
}: {
  templateId: string;
  name: string;
  keepWhenIdle?: boolean;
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
          ...(keepWhenIdle !== undefined && { keepWhenIdle }),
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

/** Delete a computer by ID. */
export async function deleteComputer(computerId: string): Promise<void> {
  await new BackendClient().request({
    route: BackendRoute.DeleteComputer,
    params: { computerId },
  });
}
