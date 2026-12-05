import { MissionV2SessionKind } from '@factory/common/session';
import { TOOL_LLM_ID_SET_PR_AUTOFIX } from '@factory/droid-sdk-core/protocol/tools';
import { MetaError } from '@factory/logging/errors';
import { normalizePullRequestUrl } from '@factory/utils/sessionArtifacts';

import { BackendClient } from '@/api/BackendClient';
import {
  getPrAutofixMission,
  upsertPrAutofixSubscription,
} from '@/api/prAutofix';
import { listMissionAgentTargets } from '@/services/mission-v2/agents';
import { isTopLevelSessionAgent } from '@/services/mission-v2/session';
import {
  readMissionSessionTags,
  runMissionTool,
} from '@/tools/executors/client/mission-v2/run-mission-tool';
import type {
  CliClientSpecificToolDependencies,
  CliClientToolDependencies,
} from '@/tools/types';

import type { MissionV2SessionTagMetadata } from '@factory/common/session';
import type {
  SetPrAutofixInput,
  SetPrAutofixResult,
} from '@factory/droid-core/tools/definitions';
import type {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';

/**
 * The agent session that owns a pull request, which the caller may change:
 * the caller itself for an agent, any of its agents for the orchestrator. A
 * PR belongs to the session its subscription sends updates to; writing the
 * subscription to any other session would move them there. Only an agent's
 * own trusted PR creation or write subscribes a PR, so a PR without a
 * subscription has no owner this tool can trust.
 */
async function resolvePullRequestOwner(
  identity: MissionV2SessionTagMetadata,
  dependencies: CliClientToolDependencies,
  subscribedSessionId: string | undefined
): Promise<string> {
  if (subscribedSessionId === undefined) {
    throw new MetaError(
      'PR auto-fix was never set up for that pull request, so it cannot be set here. It is set up when a workstream agent opens or works on the pull request.',
      { missionId: identity.missionId, reason: 'pr_not_subscribed' }
    );
  }
  if (identity.kind === MissionV2SessionKind.Agent) {
    if (subscribedSessionId !== dependencies.sessionId) {
      throw new MetaError(
        isTopLevelSessionAgent(identity, readMissionSessionTags(dependencies))
          ? 'Agents may only set PR auto-fix for pull requests they opened or worked on. Say in your turn summary that this one needs changing; the Personal Partner that started you reads it.'
          : 'Workstream agents may only set PR auto-fix for pull requests they opened or worked on. Ask the orchestrator with SendMessage to change it for this one.',
        { missionId: identity.missionId, reason: 'pr_not_owned_by_agent' }
      );
    }
    return subscribedSessionId;
  }
  const agents = await listMissionAgentTargets(identity, {
    requireCompleteRoster: true,
  });
  if (!agents.some((agent) => agent.sessionId === subscribedSessionId)) {
    throw new MetaError(
      "That pull request's PR auto-fix belongs to a session outside this workstream, so it cannot be set here.",
      { missionId: identity.missionId, reason: 'pr_not_in_workstream' }
    );
  }
  return subscribedSessionId;
}
async function setPrAutofix(
  identity: MissionV2SessionTagMetadata,
  dependencies: CliClientToolDependencies,
  parameters: SetPrAutofixInput
): Promise<SetPrAutofixResult> {
  const prUrl = normalizePullRequestUrl(parameters.prUrl);
  const client = new BackendClient();
  const mission = await getPrAutofixMission(client, {
    missionId: identity.missionId,
    prUrls: [prUrl],
  });
  const pullRequest = mission.pullRequests.find(
    (candidate) => candidate.prUrl === prUrl
  );
  if (!pullRequest) {
    throw new MetaError(
      "Couldn't read that pull request's PR auto-fix state. Try again shortly.",
      { missionId: identity.missionId }
    );
  }
  // An agent wrote to a PR someone else opened, so only the user may turn it
  // on, and the server names no session for it until then. Writing it off
  // would also drop that mark, so off changes nothing.
  if (pullRequest.startedOffForWrite) {
    if (parameters.enabled) {
      throw new MetaError(
        'Only the user can turn PR auto-fix on for a pull request an agent worked on but did not open, from the PRs pane.',
        { missionId: identity.missionId, reason: 'pr_started_off_for_write' }
      );
    }
    return {
      prUrl,
      enabled: false,
      paused: pullRequest.paused,
      message: `PR auto-fix is off for ${prUrl}; its updates reach no session.`,
    };
  }
  const sessionId = await resolvePullRequestOwner(
    identity,
    dependencies,
    pullRequest.sessionId
  );
  const isSelf = sessionId === dependencies.sessionId;
  const recipient = isSelf ? 'you' : `agent ${sessionId}`;
  const subscription = await upsertPrAutofixSubscription(client, {
    sessionId,
    prUrl,
    enabled: parameters.enabled,
  });
  dependencies.onSideEffectCommitted?.();
  return {
    prUrl,
    sessionId,
    enabled: subscription.enabled,
    paused: subscription.paused,
    message: !subscription.enabled
      ? `PR auto-fix is off for ${prUrl}; its updates no longer reach ${recipient}.`
      : subscription.paused
        ? `PR auto-fix is on for ${prUrl}, but it is paused at its delivery limit, so nothing reaches ${recipient} until the user turns it off and on again.`
        : subscription.needsRemoteControl
          ? `PR auto-fix is on for ${prUrl}, but ${isSelf ? 'this computer' : 'the computer that agent runs on'} isn't reachable, so nothing reaches ${recipient} until the user turns on Remote Control for it in the Factory desktop app (Settings → Droid Computers → This computer → Remote Control) and keeps Factory open.`
          : `PR auto-fix is on for ${prUrl}; its failed checks, reviews and merge conflicts go to ${recipient}.`,
  };
}

export class SetPrAutofixExecutor implements ClientToolExecutor<
  CliClientSpecificToolDependencies,
  SetPrAutofixResult,
  never,
  SetPrAutofixInput
> {
  execute(
    dependencies: CliClientToolDependencies,
    parameters: SetPrAutofixInput
  ): AsyncGenerator<DraftToolFeedback<SetPrAutofixResult>> {
    return runMissionTool(dependencies, {
      toolName: TOOL_LLM_ID_SET_PR_AUTOFIX,
      action: (identity) => setPrAutofix(identity, dependencies, parameters),
    });
  }
}
