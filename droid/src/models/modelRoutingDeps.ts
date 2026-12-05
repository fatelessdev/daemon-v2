import { SessionSurface } from '@factory/common/cli';
import { FACTORY_ROUTER_MODEL_ID } from '@factory/droid-sdk-core/protocol/llm';

import { cliFactoryRouter } from '@/models/factoryRouter';
import { getFactoryRouterCandidates } from '@/models/factoryRouterAvailability';
import { isFactoryRouterCandidateAllowed } from '@/models/factoryRouterByok';
import { getDroidRuntimeService } from '@/services/DroidRuntimeService';
import { isMissionWorkerSession } from '@/services/mission/sessionTags';
import { getSessionService } from '@/services/SessionService';
import { isCompactionContextRow, isHookContextRow } from '@/utils/messageUtils';

import type { EffectiveFactoryRouterModel } from '@factory/common/session/settings';
import type { ModelRoutingDeps } from '@factory/droid-core/llms/client/types';

// Branch order matters: exec dominates; sub-agent / mission worker
// must beat the daemon check so workers aren't lumped into the
// interactive bucket.
function detectSessionSurface(): SessionSurface {
  const runtime = getDroidRuntimeService();
  if (runtime.isNonInteractiveCLIMode()) return SessionSurface.Exec;
  const session = getSessionService();
  if (
    session.isSubAgentSession() ||
    isMissionWorkerSession(session.getCurrentSessionTags())
  ) {
    return SessionSurface.SubAgent;
  }
  if (runtime.isJsonRpcMode()) return SessionSurface.Daemon;
  return SessionSurface.InteractiveTui;
}

export function buildCliModelRoutingDeps(): ModelRoutingDeps {
  return {
    getRouter: () => cliFactoryRouter,
    // Tier-aware so recovery paths see the same slot-resolved pool as
    // classification: `auto-fast` serves each slot's fast variant, so a
    // blocked new fast model degrades to the older fast variant everywhere.
    getCandidates: (routerModelId) =>
      getFactoryRouterCandidates(routerModelId ?? FACTORY_ROUTER_MODEL_ID),
    getSurface: detectSessionSurface,
    isSubAgentSession: () => getSessionService().isSubAgentSession(),
    getEffectiveFactoryRouterModel: () =>
      getSessionService().getEffectiveFactoryRouterModel(),
    setEffectiveFactoryRouterModel: (decision: EffectiveFactoryRouterModel) =>
      getSessionService().setEffectiveFactoryRouterModel(decision),
    clearEffectiveFactoryRouterModel: () =>
      getSessionService().clearEffectiveFactoryRouterModel(),
    isModelAllowed: (modelId: string) =>
      isFactoryRouterCandidateAllowed(modelId),
    isHookContext: (message) =>
      isHookContextRow(message) || isCompactionContextRow(message),
  };
}
