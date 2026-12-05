import { z } from 'zod';

import { BackendRoute } from '@factory/common/api/backend';
import {
  SERVICE_ACCOUNTS_INCLUDE_AGENT_PROFILE_OWNED_PARAM,
  ServiceAccountRunAsOptionSchema,
  ServiceAccountStatus,
} from '@factory/common/api/service-accounts';
import { MetaError } from '@factory/logging/errors';
import {
  agentProfileServiceAccountDisplayName,
  getServiceAccountReadableName,
  isOfferedAgentProfileServiceAccount,
  isOrgDefaultAgentProfileServiceAccount,
} from '@factory/utils/organization/agentProfiles';
import { sanitizeTerminalText } from '@factory/utils/text';

import { BackendClient } from '@/api/BackendClient';
import type { ServiceAccountSummary } from '@/api/types';
import { InvalidInputError } from '@/utils/errors';

// What the commands print for an account. Agents read this shape as the
// commands' result type, so it states what the CLI always sets rather than
// what a response may leave out.
export const ServiceAccountSummarySchema: z.ZodType<ServiceAccountSummary> =
  z.object({
    id: z.string(),
    name: z.string(),
    status: z.nativeEnum(ServiceAccountStatus),
    agentProfileId: z.string().optional(),
    displayName: z.string().optional(),
  });

// The run-as list's own item, less its description, so a status this version
// does not know reads as inactive instead of dropping the account. An item
// without an id or a name is no account to pick.
const RunAsListItemSchema = ServiceAccountRunAsOptionSchema.omit({
  description: true,
}).extend({
  id: z.string().min(1),
  name: z.string().trim().min(1),
});

const ServiceAccountListSchema = z.object({
  serviceAccounts: z.array(z.unknown()),
});

/**
 * Org Default's account under the label of the profile it stands for, which
 * the backend does not store. An older organization's account has no
 * profile marker either and is known by its reserved name alone. This list
 * cannot check that name against the stored profile, so the marker stays
 * the backend's to report.
 */
function withOrgDefaultLabel(
  account: ServiceAccountSummary
): ServiceAccountSummary {
  return { ...account, displayName: getServiceAccountReadableName(account) };
}

/**
 * List the service accounts the caller may run as. An agent profile the
 * caller may use, Org Default included, is listed as the account it runs
 * as, labelled by `displayName`. The backend admits every human member and
 * leaves out the accounts and profiles whose access rules exclude the
 * caller.
 */
export async function listRunAsServiceAccounts(): Promise<
  ServiceAccountSummary[]
> {
  const response = await new BackendClient().request({
    route: BackendRoute.ListRunAsServiceAccounts,
    query: new URLSearchParams({
      [SERVICE_ACCOUNTS_INCLUDE_AGENT_PROFILE_OWNED_PARAM]: 'true',
    }),
  });
  const data = await response.json();
  const result = ServiceAccountListSchema.safeParse(data);
  if (!result.success) {
    throw new MetaError('Invalid service account list response', { data });
  }
  return result.data.serviceAccounts.flatMap((item) => {
    const parsed = RunAsListItemSchema.safeParse(item);
    if (!parsed.success) return [];
    return [
      isOrgDefaultAgentProfileServiceAccount(parsed.data)
        ? withOrgDefaultLabel(parsed.data)
        : parsed.data,
    ];
  });
}

// A profile's name is free text that ends up in terminal output, so it is
// printed without terminal controls and on one line.
function printable(text: string): string {
  return sanitizeTerminalText(text, { stripSgr: true })
    .replace(/\s+/gu, ' ')
    .trim();
}

/** What users call the account, safe to print. */
export function serviceAccountLabel(account: ServiceAccountSummary): string {
  return printable(getServiceAccountReadableName(account));
}

function isActive(account: ServiceAccountSummary): boolean {
  return account.status === ServiceAccountStatus.Active;
}

function describeCandidates(accounts: ServiceAccountSummary[]): string {
  return (
    accounts
      .map((account) => `${serviceAccountLabel(account)} (${account.id})`)
      .join(', ') || 'none'
  );
}

/**
 * The accounts a name refers to: the account of that name, and the accounts
 * of the agent profiles of that name. Service account names are unique
 * within an organization (the backend refuses reuse, even of a deleted
 * account's name). An agent profile's account has a name nobody chose, an
 * opaque id or Org Default's reserved one, so it is also matched by its
 * label as printed: the profile's name, with or without the label's suffix.
 * Profiles can share a name with each other or with an account, and deleted
 * ones keep theirs, so the active matches are preferred and more than one
 * is left for the caller to refuse.
 */
function findByName(
  accounts: ServiceAccountSummary[],
  name: string
): ServiceAccountSummary[] {
  const lowerName = name.toLowerCase();
  const named =
    accounts.find((account) => account.name === name) ??
    accounts.find((account) => account.name.toLowerCase() === lowerName);
  const labels = new Set(
    [name, agentProfileServiceAccountDisplayName(name)].map((label) =>
      printable(label).toLowerCase()
    )
  );
  const matches = accounts.filter(
    (account) =>
      account === named ||
      (isOfferedAgentProfileServiceAccount(account) &&
        labels.has(serviceAccountLabel(account).toLowerCase()))
  );
  const active = matches.filter(isActive);
  return active.length > 0 ? active : matches.slice(0, 1);
}

/**
 * Resolve the service account the user referred to by id, by name, or by the
 * name of the agent profile that runs as it, among those the caller may run
 * as. Ids are looked up too so a mistyped id fails here with the list of real
 * accounts instead of as a bare backend 403/404 later. Only an active account
 * can run anything.
 */
export async function resolveServiceAccount(input: {
  serviceAccountId?: string;
  serviceAccountName?: string;
}): Promise<ServiceAccountSummary> {
  const id = input.serviceAccountId?.trim();
  const name = input.serviceAccountName?.trim();
  if (!id && !name) {
    throw new InvalidInputError(
      'serviceAccountId or serviceAccountName is required',
      { reason: 'service_account_reference_missing' }
    );
  }
  if (id && name) {
    throw new InvalidInputError(
      'Provide either serviceAccountId or serviceAccountName, not both',
      { reason: 'service_account_reference_ambiguous' }
    );
  }
  const accounts = await listRunAsServiceAccounts();
  const candidates = describeCandidates(accounts.filter(isActive));
  const matches = id
    ? accounts.filter((account) => account.id === id)
    : findByName(accounts, name ?? '');
  if (matches.length === 0) {
    const reference = id
      ? `service account with id ${id}`
      : `service account or agent profile named "${name}"`;
    throw new InvalidInputError(
      `No ${reference} was found among those you may run as. Active ones: ${candidates}.`,
      { reason: 'service_account_not_found' }
    );
  }
  if (matches.length > 1) {
    throw new InvalidInputError(
      `More than one service account or agent profile is named "${name}": ${describeCandidates(matches)}. Ask the user which one to use, then retry with its service account id.`,
      { reason: 'service_account_name_ambiguous' }
    );
  }
  const [match] = matches;
  if (!isActive(match)) {
    throw new InvalidInputError(
      `Service account ${serviceAccountLabel(match)} (${match.id}) is ${match.status} and cannot run automations. Active ones: ${candidates}.`,
      { reason: 'service_account_not_active' }
    );
  }
  return match;
}
