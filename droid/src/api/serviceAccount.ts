import { z } from 'zod';

import {
  ServiceAccountConfigSchema,
  ServiceAccountStatus,
} from '@factory/common/api/service-accounts';
import { fetch } from '@factory/droid-core/api/fetch';
import { MetaError } from '@factory/logging/errors';

import type { ServiceAccountSummary } from '@/api/types';

// Only the fields discovery needs. The full config schema is strict and
// carries server-side bookkeeping; parsing each item leniently keeps a new or
// legacy field on one account from failing the whole list.
const ServiceAccountSummarySchema: z.ZodType<ServiceAccountSummary> =
  ServiceAccountConfigSchema.pick({
    id: true,
    name: true,
    status: true,
  }).strip();

const ServiceAccountListSchema = z.object({
  serviceAccounts: z.array(z.unknown()),
});

/**
 * List the organization's service accounts. The backend admits this only for
 * a human Manager+; anyone else gets a 403.
 */
export async function listServiceAccounts(): Promise<ServiceAccountSummary[]> {
  const response = await fetch('/api/service-accounts');
  const data = await response.json();
  const result = ServiceAccountListSchema.safeParse(data);
  if (!result.success) {
    throw new MetaError('Invalid service account list response', { data });
  }
  return result.data.serviceAccounts.flatMap((item) => {
    const parsed = ServiceAccountSummarySchema.safeParse(item);
    return parsed.success ? [parsed.data] : [];
  });
}

function describeServiceAccountCandidates(
  accounts: ServiceAccountSummary[]
): string {
  const active = accounts.filter(
    (account) => account.status === ServiceAccountStatus.Active
  );
  return active.length === 0
    ? 'none'
    : active.map((account) => `${account.name} (${account.id})`).join(', ');
}

/**
 * Resolve a service account the user referred to by id or by name. Names are
 * unique within an organization (the backend refuses reuse, even of a deleted
 * account's name), so a name match is never ambiguous; ids are looked up too
 * so a mistyped id fails here with the list of real accounts instead of as a
 * bare backend 403/404 later. Only an active account can run anything.
 */
export async function resolveServiceAccount(input: {
  serviceAccountId?: string;
  serviceAccountName?: string;
}): Promise<ServiceAccountSummary> {
  const id = input.serviceAccountId?.trim();
  const name = input.serviceAccountName?.trim();
  if (!id && !name) {
    throw new MetaError('serviceAccountId or serviceAccountName is required', {
      reason: 'service_account_reference_missing',
    });
  }
  if (id && name) {
    throw new MetaError(
      'Provide either serviceAccountId or serviceAccountName, not both',
      { reason: 'service_account_reference_ambiguous' }
    );
  }
  const accounts = await listServiceAccounts();
  const match = id
    ? accounts.find((account) => account.id === id)
    : (accounts.find((account) => account.name === name) ??
      accounts.find(
        (account) => account.name.toLowerCase() === name?.toLowerCase()
      ));
  if (!match) {
    const reference = id ? `with id ${id}` : `named "${name}"`;
    throw new MetaError(
      `No service account ${reference} was found. Active service accounts: ${describeServiceAccountCandidates(accounts)}.`,
      { reason: 'service_account_not_found' }
    );
  }
  if (match.status !== ServiceAccountStatus.Active) {
    throw new MetaError(
      `Service account ${match.name} (${match.id}) is ${match.status} and cannot run automations. Active service accounts: ${describeServiceAccountCandidates(accounts)}.`,
      { reason: 'service_account_not_active' }
    );
  }
  return match;
}
