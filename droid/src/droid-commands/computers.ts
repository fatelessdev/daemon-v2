import { ServiceAccountStatus } from '@factory/common/api/service-accounts';
import { ComputerStatus } from '@factory/common/api/v0/computers';
import {
  SandboxEnvironmentScope,
  SandboxEnvironmentStatus,
} from '@factory/common/api/v0/environments';
import { SandboxSideEffect } from '@factory/droid-core/tools/enums';
import { DROID_COMMAND_NAMES } from '@factory/droid-sdk-core/protocol/tools';
import { logWarn } from '@factory/logging';
import { isSandboxEnvironmentLaunchable } from '@factory/utils/computers';
import { toError } from '@factory/utils/errors';

import { listComputers } from '@/api/computer';
import { listSandboxEnvironments } from '@/api/sandboxEnvironment';
import { refusalOf } from '@/api/schemas';
import {
  listRunAsServiceAccounts,
  resolveServiceAccount,
  serviceAccountLabel,
} from '@/api/serviceAccount';
import { backendRequest } from '@/droid-commands/runner';
import {
  listComputersResultSchema,
  listComputersSchema,
  listServiceAccountsResultSchema,
  listServiceAccountsSchema,
} from '@/droid-commands/schemas';
import type { DroidCommand } from '@/droid-commands/types';
import { getI18n } from '@/i18n';
import { getMissionLocalComputerId } from '@/services/mission-v2/machines';
import { formatTerminalTable } from '@/utils/terminalSegments';

import type { z } from 'zod';

// Supplementary to the computer list, so a failed lookup is reported inline
// instead of failing the command. An empty list would read as "no
// environments" and send the agent away from environmentName.
async function listEnvironments(
  owner: { serviceAccountId?: string },
  signal: AbortSignal | undefined
): Promise<
  Pick<
    z.output<typeof listComputersResultSchema>,
    'environments' | 'environmentsError'
  >
> {
  try {
    const environments = await listSandboxEnvironments({ ...owner, signal });
    return {
      environments: environments.map((environment) => ({
        id: environment.id,
        name: environment.name,
        status: environment.status,
        scope: environment.scope,
        launchable: isSandboxEnvironmentLaunchable(environment),
      })),
    };
  } catch (error) {
    // A cancelled call is the runner's to end, not a list without
    // environments.
    signal?.throwIfAborted();
    const refusal = refusalOf(error);
    logWarn('[Tool] computer list failed to list Factory Environments', {
      errorName: error instanceof Error ? error.name : typeof error,
      ...(refusal && { statusCode: refusal.status }),
    });
    return {
      environments: [],
      environmentsError: { error: toError(error).message, ...refusal },
    };
  }
}

// Only marks this machine in the list, so a failed lookup (an unreadable host
// config, say) leaves every computer unmarked instead of failing the list.
async function findLocalComputerId(): Promise<string | undefined> {
  try {
    return await getMissionLocalComputerId();
  } catch (error) {
    logWarn('[Tool] computer list could not identify this machine', {
      errorName: error instanceof Error ? error.name : typeof error,
    });
    return undefined;
  }
}

const list: DroidCommand<
  typeof listComputersSchema,
  typeof listComputersResultSchema
> = {
  name: DROID_COMMAND_NAMES.ComputerList,
  replaces: ['list-computers-cli', 'ListComputers'],
  description:
    "List cloud computers and the Factory Environments a remote automation can start from. By default lists your own computers: when creating an automation, pass a name as its computerName (or an id as its computerId). With serviceAccountId or serviceAccountName (a service account or agent profile you may run as; computer service-accounts list shows them), lists that account's computers and the Environments it can launch; pass one as the automation's computerName or computerId together with its runAsServiceAccountName or runAsServiceAccountId. Pass an Environment with launchable true as the automation's environmentName so each run starts on a fresh computer built from it. When environmentsError is set the lookup failed: creating the automation still accepts environmentName and lists the available environments if the name does not match.",
  input: listComputersSchema,
  result: listComputersResultSchema,
  sideEffects: [SandboxSideEffect.ExternalService],
  backendOnly: true,
  readOnly: true,
  async run({ serviceAccountId, serviceAccountName }, { signal }) {
    const serviceAccount =
      serviceAccountId || serviceAccountName
        ? await backendRequest(() =>
            resolveServiceAccount({ serviceAccountId, serviceAccountName })
          )
        : null;
    // Both lists follow the chosen identity: a service-account automation
    // runs on one of the account's computers or on an Environment the
    // account can launch.
    const owner = serviceAccount ? { serviceAccountId: serviceAccount.id } : {};
    const [{ computers }, environmentLookup] = await Promise.all([
      backendRequest(() => listComputers(owner)),
      listEnvironments(owner, signal),
    ]);
    // The lookup takes no signal and can create or migrate the host config,
    // so it starts only after the lists and never once the call is stopped,
    // and a stop that lands while it runs ends the call once it has settled.
    signal?.throwIfAborted();
    const localComputerId = await findLocalComputerId();
    signal?.throwIfAborted();
    return {
      serviceAccount,
      computers: computers.map(({ id, name, status, providerType }) => ({
        id,
        name,
        status,
        providerType,
        thisMachine: id === localComputerId,
      })),
      ...environmentLookup,
    };
  },
  render({ serviceAccount, computers, environments, environmentsError }) {
    const { t } = getI18n();
    const statusLabels: Record<ComputerStatus | 'unknown', string> = {
      [ComputerStatus.Active]: t('commands:computer.status.active'),
      [ComputerStatus.Provisioning]: t('commands:computer.status.provisioning'),
      [ComputerStatus.Error]: t('commands:computer.status.error'),
      unknown: t('commands:computer.status.unknown'),
    };
    const sections = [
      computers.length > 0
        ? formatTerminalTable({
            columns: [
              { title: t('commands:listTable.computer') },
              { title: t('commands:listTable.status') },
              { title: t('commands:listTable.provider') },
              { title: t('commands:listTable.id') },
            ],
            rows: computers.map(
              ({ id, name, status, providerType, thisMachine }) => [
                name + (thisMachine ? t('commands:computer.thisMachine') : ''),
                statusLabels[status ?? 'unknown'],
                providerType,
                id,
              ]
            ),
          })
        : serviceAccount
          ? t('commands:computer.noServiceAccountComputers', {
              name: serviceAccountLabel(serviceAccount),
            })
          : t('commands:computer.noComputers'),
    ];
    if (environmentsError) {
      sections.push(
        environmentsError.status === undefined
          ? t('commands:computer.environmentsUnavailable', {
              error: environmentsError.error,
            })
          : t('commands:computer.environmentsUnavailableWithStatus', {
              error: environmentsError.error,
              status: environmentsError.status,
            })
      );
    } else if (environments.length > 0) {
      const environmentStatusLabels: Record<SandboxEnvironmentStatus, string> =
        {
          [SandboxEnvironmentStatus.Building]: t(
            'commands:computer.environmentStatus.building'
          ),
          [SandboxEnvironmentStatus.Ready]: t(
            'commands:computer.environmentStatus.ready'
          ),
          [SandboxEnvironmentStatus.Failed]: t(
            'commands:computer.environmentStatus.failed'
          ),
        };
      const scopeLabels: Record<SandboxEnvironmentScope, string> = {
        [SandboxEnvironmentScope.User]: t(
          'commands:computer.environmentScope.user'
        ),
        [SandboxEnvironmentScope.Organization]: t(
          'commands:computer.environmentScope.organization'
        ),
      };
      sections.push(
        [
          serviceAccount
            ? t('commands:computer.environmentsHeadingServiceAccount', {
                name: serviceAccountLabel(serviceAccount),
              })
            : t('commands:computer.environmentsHeading'),
          formatTerminalTable({
            columns: [
              { title: t('commands:listTable.environment') },
              { title: t('commands:listTable.status') },
              { title: t('commands:listTable.scope') },
              { title: t('commands:listTable.launchable') },
              { title: t('commands:listTable.id') },
            ],
            rows: environments.map(
              ({ id, name, status, scope, launchable }) => [
                name,
                environmentStatusLabels[status],
                scopeLabels[scope],
                launchable
                  ? t('commands:computer.launchable.yes')
                  : t('commands:computer.launchable.no'),
                id,
              ]
            ),
          }),
        ].join('\n')
      );
    }
    return sections.join('\n\n');
  },
};

const serviceAccountsList: DroidCommand<
  typeof listServiceAccountsSchema,
  typeof listServiceAccountsResultSchema
> = {
  name: DROID_COMMAND_NAMES.ComputerServiceAccountsList,
  replaces: ['list-service-accounts-cli', 'ListServiceAccounts'],
  description:
    "List the service accounts and agent profiles you may run automations as (id, name, status). An agent profile is listed as the service account it runs as, with the profile's label in displayName and its id in agentProfileId. Pass an account's name or id, or an agent profile's name, to computer list (serviceAccountName or serviceAccountId) to see its computers, and as an automation's runAsServiceAccountName or runAsServiceAccountId to run the automation as it. Only active accounts can run automations.",
  input: listServiceAccountsSchema,
  result: listServiceAccountsResultSchema,
  sideEffects: [SandboxSideEffect.ExternalService],
  backendOnly: true,
  readOnly: true,
  async run() {
    const serviceAccounts = await backendRequest(listRunAsServiceAccounts);
    return {
      // Deleted accounts stay in the backend list for audit history; a user
      // choosing who to run as has no use for them. Inactive ones are kept
      // so "why can't I use X" has an answer.
      serviceAccounts: serviceAccounts.filter(
        (account) => account.status !== ServiceAccountStatus.Deleted
      ),
    };
  },
};

export const COMPUTER_COMMANDS: readonly DroidCommand[] = Object.freeze([
  list,
  serviceAccountsList,
]);
