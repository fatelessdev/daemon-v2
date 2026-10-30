import { ServiceAccountStatus } from '@factory/common/api/service-accounts';
import { ToolExecutionErrorType } from '@factory/common/session';
import {
  listComputersCliTool,
  listServiceAccountsCliTool,
  pickSlackChannelsCliTool,
} from '@factory/droid-core/tools/definitions';
import { MISSION_V2_LOCAL_TASK_GUIDANCE } from '@factory/droid-core/tools/definitions/cli/constants';
import { DraftToolFeedbackType } from '@factory/droid-core/tools/enums';
import { logWarn } from '@factory/logging';
import { FetchError, ToolAbortError } from '@factory/logging/errors';
import { isSandboxEnvironmentLaunchable } from '@factory/utils/computers';
import { isInMissionV2Session } from '@factory/utils/session';

import { listComputers } from '@/api/computer';
import { listSandboxEnvironments } from '@/api/sandboxEnvironment';
import {
  listServiceAccounts,
  resolveServiceAccount,
} from '@/api/serviceAccount';
import type { ServiceAccountSummary } from '@/api/types';
import { getSessionService } from '@/services/SessionService';
import { getTUIToolRegistry } from '@/tools/registry';
import type {
  CliClientSpecificToolDependencies,
  CliClientToolDependencies,
} from '@/tools/types';

import type { Computer } from '@factory/common/api/v0/computers';
import type { SandboxEnvironment } from '@factory/common/api/v0/environments';
import type {
  ListComputersParams,
  ListServiceAccountsParams,
  PickSlackChannelsParams,
} from '@factory/droid-core/tools/definitions/cli';
import type {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';

function formatComputer(
  computer: Computer,
  options: { includeId?: boolean } = {}
): string {
  const status = computer.status ?? 'unknown';
  const id = options.includeId ? ` · id:${computer.id}` : '';
  return `${computer.name}${id} · ${status} · provider:${computer.providerType}`;
}

function formatSandboxEnvironment(
  sandboxEnvironment: SandboxEnvironment
): string {
  return `${sandboxEnvironment.name} · id:${sandboxEnvironment.id} · ${sandboxEnvironment.status} · scope:${sandboxEnvironment.scope} · launchable:${isSandboxEnvironmentLaunchable(sandboxEnvironment)}`;
}

// Supplementary to the computer list, so a failed lookup is reported inline
// instead of failing the tool. An empty section would read as "no environments"
// and send the agent away from environmentName.
async function describeSandboxEnvironments(
  serviceAccount: ServiceAccountSummary | undefined
): Promise<string> {
  try {
    const sandboxEnvironments = await listSandboxEnvironments(
      serviceAccount ? { serviceAccountId: serviceAccount.id } : {}
    );
    const provisionedAs = serviceAccount
      ? `, provisioned as service account ${serviceAccount.name}`
      : '';
    return sandboxEnvironments.length > 0
      ? `\n\nFactory Environments (choose only launchable:true entries; pass a name as CreateAutomation's environmentName so each run of a remote automation starts on a fresh computer built from it${provisionedAs}):\n${sandboxEnvironments.map(formatSandboxEnvironment).join('\n')}`
      : '';
  } catch (error) {
    const statusCode =
      error instanceof FetchError ? error.response.status : undefined;
    logWarn('[Tool] Failed to list Factory Environments for ListComputers', {
      errorName: error instanceof Error ? error.name : typeof error,
      ...(statusCode !== undefined ? { statusCode } : {}),
    });
    const status = statusCode !== undefined ? ` (HTTP ${statusCode})` : '';
    return `\n\nFactory Environments could not be listed${status}. CreateAutomation still accepts environmentName and lists the available environments if the name does not match.`;
  }
}

function formatServiceAccount(account: ServiceAccountSummary): string {
  return `${account.name} · id:${account.id} · ${account.status}`;
}

function toolErrorMessage(message: string): DraftToolFeedback<string> {
  return {
    type: DraftToolFeedbackType.Result,
    isError: true,
    errorType: ToolExecutionErrorType.InvalidParameterLLMError,
    userError: message,
    llmError: message,
  };
}

function toolError(error: unknown): DraftToolFeedback<string> {
  return toolErrorMessage(
    error instanceof Error ? error.message : String(error)
  );
}

function createListComputersExecutor(): ClientToolExecutor<
  CliClientSpecificToolDependencies,
  string
> {
  return {
    async *execute(
      dependencies: CliClientToolDependencies,
      parameters: ListComputersParams
    ): AsyncGenerator<DraftToolFeedback<string>> {
      if (dependencies.abortSignal?.aborted) {
        throw new ToolAbortError();
      }
      try {
        const serviceAccount =
          parameters.serviceAccountId?.trim() ||
          parameters.serviceAccountName?.trim()
            ? await resolveServiceAccount({
                serviceAccountId: parameters.serviceAccountId,
                serviceAccountName: parameters.serviceAccountName,
              })
            : undefined;
        // Both lists follow the chosen identity: a service-account automation
        // runs on one of the account's computers or on an Environment the
        // account can launch.
        const [{ computers }, sandboxEnvironmentSection] = await Promise.all([
          listComputers(
            serviceAccount ? { serviceAccountId: serviceAccount.id } : {}
          ),
          describeSandboxEnvironments(serviceAccount),
        ]);
        const accountLabel = serviceAccount
          ? `${serviceAccount.name} (${serviceAccount.id})`
          : undefined;
        if (computers.length === 0) {
          yield {
            type: DraftToolFeedbackType.Result,
            isError: false,
            value:
              (accountLabel
                ? `Service account ${accountLabel} owns no cloud computers.`
                : 'No cloud computers are available in this organization.') +
              sandboxEnvironmentSection,
          };
          return;
        }
        // Ids ride along on the service-account listing: names are not
        // unique, and CreateAutomation's ownership error names the id.
        const lines = computers.map((computer) =>
          formatComputer(computer, { includeId: Boolean(serviceAccount) })
        );
        // The Task tool resolves machine_name against the caller's own
        // computers, so its hint is wrong for a service account's list; those
        // are only useful here as automation run targets.
        let header: string;
        if (accountLabel) {
          header = `Cloud computers owned by service account ${accountLabel} (pass a name or id as CreateAutomation's computerName/computerId together with runAsServiceAccountName or runAsServiceAccountId):`;
        } else if (
          isInMissionV2Session(
            dependencies.sessionExecutionContext?.sessionTags ??
              getSessionService().getCurrentSessionTags()
          )
        ) {
          header = `Cloud computers (${MISSION_V2_LOCAL_TASK_GUIDANCE}):`;
        } else {
          header =
            "Cloud computers (pass a name as the Task tool's machine_name to run a subagent there):";
        }
        yield {
          type: DraftToolFeedbackType.Result,
          isError: false,
          value: `${header}\n${lines.join('\n')}${sandboxEnvironmentSection}`,
        };
      } catch (error) {
        yield toolError(error);
      }
    },
  };
}

function createListServiceAccountsExecutor(): ClientToolExecutor<
  CliClientSpecificToolDependencies,
  string
> {
  return {
    async *execute(
      dependencies: CliClientToolDependencies,
      _parameters: ListServiceAccountsParams
    ): AsyncGenerator<DraftToolFeedback<string>> {
      if (dependencies.abortSignal?.aborted) {
        throw new ToolAbortError();
      }
      try {
        // Deleted accounts stay in the backend list for audit history; a
        // user choosing who to run as has no use for them. Inactive ones are
        // kept so "why can't I use X" has an answer.
        const accounts = (await listServiceAccounts()).filter(
          (account) => account.status !== ServiceAccountStatus.Deleted
        );
        if (accounts.length === 0) {
          yield {
            type: DraftToolFeedbackType.Result,
            isError: false,
            value: 'This organization has no service accounts.',
          };
          return;
        }
        const header =
          'Service accounts (pass a name or id to ListComputers as serviceAccountName/serviceAccountId to see its computers, and to CreateAutomation as runAsServiceAccountName/runAsServiceAccountId; only active accounts can run automations):';
        yield {
          type: DraftToolFeedbackType.Result,
          isError: false,
          value: `${header}\n${accounts.map(formatServiceAccount).join('\n')}`,
        };
      } catch (error) {
        yield toolError(error);
      }
    },
  };
}

// The tool is never offered (see its definition) and stays registered only so
// earlier sessions' calls still render; the registry requires an executor,
// and this one just names the replacement.
function createPickSlackChannelsExecutor(): ClientToolExecutor<
  CliClientSpecificToolDependencies,
  string
> {
  return {
    async *execute(
      _dependencies: CliClientToolDependencies,
      _parameters: PickSlackChannelsParams
    ): AsyncGenerator<DraftToolFeedback<string>> {
      yield toolErrorMessage(
        'PickSlackChannels is retired. Call CreateAutomation or EditAutomation with chooseSlackChannels: true to have the user choose Slack channels.'
      );
    },
  };
}

export function registerComputerTools(): void {
  const registry = getTUIToolRegistry();
  registry.register({
    tool: listComputersCliTool,
    executorFactory: createListComputersExecutor,
  });
  registry.register({
    tool: listServiceAccountsCliTool,
    executorFactory: createListServiceAccountsExecutor,
  });
  registry.register({
    tool: pickSlackChannelsCliTool,
    executorFactory: createPickSlackChannelsExecutor,
  });
}

export function unregisterComputerTools(): void {
  const registry = getTUIToolRegistry();
  registry.unregisterTool(listComputersCliTool.id);
  registry.unregisterTool(listServiceAccountsCliTool.id);
  registry.unregisterTool(pickSlackChannelsCliTool.id);
}
