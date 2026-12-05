import { z } from 'zod';

import {
  AGENT_PROFILE_ACCESS_ROLES,
  AGENT_PROFILE_DEFAULT_NAME,
  AGENT_PROFILE_DEFAULT_SERVICE_ACCOUNT_NAME,
  AGENT_PROFILE_IDS,
  AgentProfileGroupSource,
  AgentProfileMachineType,
  DEFAULT_AGENT_PROFILE_ID,
} from '@factory/common/api/organization/agent-profiles';
import {
  SLACK_APPROVAL_REQUEST_ID_MAX_LENGTH,
  SLACK_APPROVAL_URL_HOST,
  SLACK_APPROVAL_URL_MAX_LENGTH,
  SLACK_PROFILE_APP_HANDLE_MAX_LENGTH,
  SLACK_PROFILE_APP_NAME_MAX_LENGTH,
  SLACK_PROFILE_APP_NAME_PREFIX,
  SlackProfileAppApprovalStatus,
} from '@factory/common/api/organization/agent-profiles/slack-app';

import { truncateString } from '../../text/unicode';
import { JIRA_AGENT_PROFILE_DIRECTIVE } from './constants';
import { AgentProfileWorkstreamMachineKind } from './enums';

import type { AgentProfileWorkstreamMachine } from './types';
import type {
  AgentProfile,
  AgentProfileAccess,
  AgentProfileAccessDeniedDetails,
  BuiltInAgentProfileId,
} from '@factory/common/api/organization/agent-profiles';
import type { SlackProfileAppApproval } from '@factory/common/api/organization/agent-profiles/slack-app';
import type { WorkosMembershipRole } from '@factory/common/organization';

export { JIRA_AGENT_PROFILE_DIRECTIVE } from './constants';
export { AgentProfileWorkstreamMachineKind } from './enums';
export type { AgentProfileWorkstreamMachine } from './types';

export function isBuiltInAgentProfileId(
  profileId: string
): profileId is BuiltInAgentProfileId {
  return AGENT_PROFILE_IDS.some((id) => id === profileId);
}

/**
 * The custom instructions an agent profile gives every session that runs on
 * it: its stored text without surrounding whitespace, or undefined when it
 * sets none.
 */
export function getAgentProfileCustomInstructions(
  profile: Pick<AgentProfile, 'instructions'>
): string | undefined {
  return profile.instructions?.trim() || undefined;
}

/**
 * Whether people may pick the profile for their own work, such as a shared
 * session or the source of a copy: Org Default and every custom profile.
 * The other built-in profiles each serve one Factory feature, the Software
 * Factory chat or GitHub automations, and are never offered.
 */
export function isOfferedAgentProfileId(profileId: string): boolean {
  return (
    profileId === DEFAULT_AGENT_PROFILE_ID ||
    !isBuiltInAgentProfileId(profileId)
  );
}

/**
 * The label of the service account a custom agent profile runs as. The
 * backend stores it as the account's `displayName` and keeps it in step
 * with the profile's name; clients build it to find the account from the
 * name a user says.
 */
export function agentProfileServiceAccountDisplayName(
  profileName: string
): string {
  return `${profileName.replace(/[\u200B-\u200D\uFEFF]/g, '').trim()} Agent Profile`;
}

/**
 * Whether a custom agent profile owns the service account, which then
 * stands for that profile wherever accounts are picked or named. Of the
 * built-in profiles' accounts only Org Default's stands for its profile
 * (`isOrgDefaultAgentProfileServiceAccount`); the others are regular ones.
 */
export function isCustomAgentProfileServiceAccount({
  agentProfileId,
}: {
  agentProfileId?: string | undefined;
}): boolean {
  return !!agentProfileId && !isBuiltInAgentProfileId(agentProfileId);
}

/**
 * Whether Org Default runs as the service account. A marker settles it. An
 * older organization's account stays unmarked until bootstrap repairs it or
 * the marking org migration runs; it is then the account the stored profile
 * `orgDefault` runs as, whatever its name. A caller without the stored
 * profile, or one whose profile names no account, goes by the name reserved
 * for that account, which another account can still carry once Org Default
 * has moved off it.
 */
export function isOrgDefaultAgentProfileServiceAccount(
  account: {
    id?: string | undefined;
    name: string;
    agentProfileId?: string | undefined;
  },
  orgDefault?: { serviceAccountId?: string | undefined }
): boolean {
  if (account.agentProfileId) {
    return account.agentProfileId === DEFAULT_AGENT_PROFILE_ID;
  }
  if (orgDefault?.serviceAccountId && account.id !== undefined) {
    return orgDefault.serviceAccountId === account.id;
  }
  return account.name === AGENT_PROFILE_DEFAULT_SERVICE_ACCOUNT_NAME;
}

/**
 * Whether the service account stands for an agent profile people may pick
 * (`isOfferedAgentProfileId`): a custom profile's account or Org Default's.
 */
export function isOfferedAgentProfileServiceAccount(account: {
  name: string;
  agentProfileId?: string | undefined;
}): boolean {
  return account.agentProfileId
    ? isOfferedAgentProfileId(account.agentProfileId)
    : isOrgDefaultAgentProfileServiceAccount(account);
}

/**
 * The name a service account reads as: its profile's label for an account
 * that stands for an agent profile, whose own name nobody chose, and its
 * name otherwise. Org Default's account stores no label, so it reads as the
 * label of the profile's fixed name.
 */
export function getServiceAccountReadableName(account: {
  name: string;
  displayName?: string | undefined;
  agentProfileId?: string | undefined;
}): string {
  if (isOrgDefaultAgentProfileServiceAccount(account)) {
    return agentProfileServiceAccountDisplayName(AGENT_PROFILE_DEFAULT_NAME);
  }
  return isCustomAgentProfileServiceAccount(account)
    ? (account.displayName ?? account.name)
    : account.name;
}
/**
 * Folds text to the form agent profile handles are compared in: lowercase
 * letters and digits of any script, everything else collapsed to single
 * dashes. Empty when the text has no letter or digit.
 *
 * Accents come off Latin letters only. In other scripts a combining mark
 * makes a different letter (Japanese バ from ハ, Cyrillic й from и), so
 * dropping it would give two distinct names the same handle.
 *
 * Greek writes sigma differently at the end of a word (ς for σ), and
 * lowercasing picks the form by position, so both fold to σ: otherwise `ΟΣ`
 * would not match `οσ`.
 */
export function normalizeAgentProfileHandle(text: string): string {
  const handle = text
    .normalize('NFKD')
    .replace(/(\p{Script=Latin})\p{M}+/gu, '$1')
    .toLowerCase()
    .replaceAll('\u03C2', '\u03C3')
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .normalize('NFC');
  return /[\p{L}\p{N}]/u.test(handle) ? handle : '';
}

/**
 * The handle people type to name a profile, as in Jira's
 * `getJiraAgentProfileCommand`. A custom profile's handle comes from its
 * name; a built-in profile's is its id, so Org Default is `default`.
 */
export function getAgentProfileHandle({
  id,
  name,
}: {
  id: string;
  name: string;
}): string {
  return isBuiltInAgentProfileId(id) ? id : normalizeAgentProfileHandle(name);
}

/**
 * Whether saving a custom profile as `name` gives it a handle it does not
 * already have. Only then is the handle checked against other profiles, so
 * profiles whose names collided before handles had to be unique stay
 * saveable until a rename moves them to a different handle.
 */
export function isAgentProfileHandleChanged({
  name,
  storedName,
}: {
  name: string;
  /** Undefined for a profile that is not stored yet. */
  storedName: string | undefined;
}): boolean {
  return (
    storedName === undefined ||
    normalizeAgentProfileHandle(storedName) !==
      normalizeAgentProfileHandle(name)
  );
}

/**
 * Whether `handle` is unavailable to a custom profile: a built-in profile
 * has it, whether or not that profile is stored yet, or one of `others`
 * does. `others` leaves out the profile being saved.
 */
export function isAgentProfileHandleTaken({
  handle,
  others,
}: {
  handle: string;
  others: ReadonlyArray<{ id: string; name: string }>;
}): boolean {
  return (
    isBuiltInAgentProfileId(handle) ||
    others.some((other) => getAgentProfileHandle(other) === handle)
  );
}

/**
 * What to write in a Jira comment to run its task on the profile with
 * `handle`; the task follows.
 */
export function getJiraAgentProfileCommand(handle: string): string {
  return `@Factory ${JIRA_AGENT_PROFILE_DIRECTIVE} ${handle}`;
}

/**
 * Whether `userId` is one of a custom profile's owners. Built-in profiles
 * have no owners, and an unknown user or a missing profile owns nothing.
 */
export function isAgentProfileOwner({
  profileId,
  profile,
  userId,
}: {
  profileId: string;
  profile: Pick<AgentProfile, 'ownerUserIds'> | null | undefined;
  userId: string | undefined;
}): boolean {
  return (
    userId !== undefined &&
    !isBuiltInAgentProfileId(profileId) &&
    (profile?.ownerUserIds?.includes(userId) ?? false)
  );
}

/**
 * Whether the member `userId`, in `directoryGroups`, may use a profile with
 * `access`: no access means everyone, otherwise the member must be listed
 * individually, belong to a listed group, hold a listed organization role,
 * or be one of `ownerUserIds` while
 * `ownersEnabled`. A group from a source the caller cannot match grants
 * nothing, so an unknown source fails closed.
 */
export function canUseAgentProfile({
  access,
  userId,
  directoryGroups,
  memberRole,
  ownerUserIds,
  ownersEnabled = false,
}: {
  access:
    | {
        userIds?: readonly string[];
        groups: ReadonlyArray<{ source: string; id: string }>;
      }
    | undefined;
  userId: string;
  directoryGroups: readonly string[] | undefined;
  memberRole?: WorkosMembershipRole | undefined;
  ownerUserIds?: readonly string[];
  /** Whether the organization has owners on. */
  ownersEnabled?: boolean;
}): boolean {
  if (!access) return true;
  if (access.userIds?.includes(userId)) return true;
  if (ownersEnabled && ownerUserIds?.includes(userId)) return true;
  const memberGroups = new Set(directoryGroups ?? []);
  return access.groups.some(({ source, id }) => {
    if (source === AgentProfileGroupSource.Directory)
      return memberGroups.has(id);
    return (
      source === AgentProfileGroupSource.Role &&
      id === memberRole &&
      AGENT_PROFILE_ACCESS_ROLES.some((role) => role.id === id)
    );
  });
}

/**
 * Whether two access lists admit the same people: the same groups and the
 * same individual users, in any order. Absent and null both mean everyone,
 * so they match each other and no list.
 */
export function isSameAgentProfileAccess(
  a: AgentProfileAccess | null | undefined,
  b: AgentProfileAccess | null | undefined
): boolean {
  if (!a || !b) return !a && !b;
  const sameSet = (left: readonly string[], right: readonly string[]) => {
    const rightSet = new Set(right);
    return (
      new Set(left).size === rightSet.size &&
      left.every((value) => rightSet.has(value))
    );
  };
  const groupKeys = (access: AgentProfileAccess) =>
    access.groups.map(({ source, id }) => `${source}:${id}`);
  return (
    sameSet(groupKeys(a), groupKeys(b)) &&
    sameSet(a.userIds ?? [], b.userIds ?? [])
  );
}

/**
 * Where a workstream started as an agent profile runs its orchestrator and
 * every agent: the profile's Environment when it has one, whatever computers
 * it also owns, otherwise one of its computers: its one Remote Control
 * computer, or for a Persistent profile, which may run it on any computer in
 * its pool, the first one. Clients and the backend both decide it here, so a
 * start the setup offers is one the backend records.
 */
export function resolveAgentProfileWorkstreamMachine<TComputer>({
  environmentId,
  computers,
  machineType,
}: {
  environmentId: string | null | undefined;
  /**
   * The profile's live Remote Control computers, or for a Persistent profile
   * every computer in its pool, the one to pick first.
   */
  computers: readonly TComputer[];
  machineType?: AgentProfileMachineType;
}): AgentProfileWorkstreamMachine<TComputer> {
  if (environmentId) {
    return {
      kind: AgentProfileWorkstreamMachineKind.Environment,
      environmentId,
    };
  }
  const [computer, ...others] = computers;
  if (computer === undefined) {
    return { kind: AgentProfileWorkstreamMachineKind.None };
  }
  return others.length > 0 && machineType !== AgentProfileMachineType.Persistent
    ? { kind: AgentProfileWorkstreamMachineKind.SeveralComputers }
    : { kind: AgentProfileWorkstreamMachineKind.Computer, computer };
}

function plural(count: number, singular: string, pluralForm: string): string {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

/**
 * The curated `detail` of an access-denied error shown to a Manager, e.g.
 * "You don't have access to Agent Profile Eng. It is restricted to groups
 * A, B and 3 individuals. Add yourself in Settings > Agent Profiles."
 */
export function formatAgentProfileAccessDeniedMessage({
  profileName,
  roleNames = [],
  groupNames,
  unnamedGroupCount,
  userCount,
}: AgentProfileAccessDeniedDetails): string {
  const parts = [
    ...roleNames,
    ...(groupNames.length > 0
      ? [
          `${groupNames.length === 1 ? 'group' : 'groups'} ${groupNames.join(', ')}`,
        ]
      : []),
    ...(unnamedGroupCount > 0
      ? [
          plural(
            unnamedGroupCount,
            groupNames.length > 0 ? 'other group' : 'group',
            groupNames.length > 0 ? 'other groups' : 'groups'
          ),
        ]
      : []),
    ...(userCount > 0 ? [plural(userCount, 'individual', 'individuals')] : []),
  ];
  const audience =
    parts.length > 1
      ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`
      : (parts[0] ?? 'specific people');
  return `You don't have access to Agent Profile ${profileName}. It is restricted to ${audience}. Add yourself in Settings > Agent Profiles.`;
}

/**
 * The name Slack shows for a profile's app, cut to Slack's limit (in UTF-16
 * units) between whole graphemes, so no emoji is split.
 */
export function slackProfileAppName(profileName: string): string {
  return truncateString(
    `${SLACK_PROFILE_APP_NAME_PREFIX} ${profileName.trim()}`,
    SLACK_PROFILE_APP_NAME_MAX_LENGTH
  ).trimEnd();
}

/**
 * The handle a new app is offered: the app name as a slug that keeps the
 * profile name's capitals, such as `Factory-Code-Review`.
 */
export function defaultSlackProfileAppHandle(profileName: string): string {
  const slug = slackProfileAppName(profileName)
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[^A-Za-z0-9]+/, '')
    .slice(0, SLACK_PROFILE_APP_HANDLE_MAX_LENGTH)
    .replace(/-+$/, '');
  return slug || SLACK_PROFILE_APP_NAME_PREFIX;
}

/**
 * Whether `value` is a link Factory may show for a Slack approval or
 * install: `https` on Slack's own host, with no credentials or port. Slack
 * sends these links in its answers, so every reader checks them before use.
 */
export function isSlackApprovalUrl(value: unknown): value is string {
  if (
    typeof value !== 'string' ||
    value.length > SLACK_APPROVAL_URL_MAX_LENGTH ||
    !URL.canParse(value)
  ) {
    return false;
  }
  const url = new URL(value);
  return (
    url.protocol === 'https:' &&
    url.username === '' &&
    url.password === '' &&
    url.port === '' &&
    (url.hostname === SLACK_APPROVAL_URL_HOST ||
      url.hostname.endsWith(`.${SLACK_APPROVAL_URL_HOST}`))
  );
}

/** A Slack approval request id, or null for anything else. */
export function readSlackApprovalRequestId(value: unknown): string | null {
  return typeof value === 'string' &&
    value.length > 0 &&
    value.length <= SLACK_APPROVAL_REQUEST_ID_MAX_LENGTH
    ? value
    : null;
}

const SlackProfileAppApprovalReadSchema = z.object({
  status: z.nativeEnum(SlackProfileAppApprovalStatus),
  url: z
    .unknown()
    .transform((value) => (isSlackApprovalUrl(value) ? value : null)),
  requestId: z.unknown().transform(readSlackApprovalRequestId),
});

/**
 * A stored or received approval, or null when it is missing or its status
 * is one this version does not know. A link that is not a Slack link, and a
 * malformed request id, read as none.
 */
export function readSlackProfileAppApproval(
  value: unknown
): SlackProfileAppApproval | null {
  const approval = SlackProfileAppApprovalReadSchema.safeParse(value);
  return approval.success ? approval.data : null;
}
