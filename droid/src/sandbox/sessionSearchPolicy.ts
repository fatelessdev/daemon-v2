import { SandboxOperationType } from '@factory/droid-sdk-core/protocol/droid';

import { SESSION_HISTORY_NETWORK_SCOPE_URL } from '@/sandbox/constants';
import type { SandboxViolation } from '@/sandbox/types';
import type { SandboxService } from '@/services/SandboxService';
import { getSessionService } from '@/services/SessionService';

/** Whole-store read policy and independent mediated-network denial for session search. */
export function checkSessionSearchSandboxPolicy(
  sandbox: Pick<
    SandboxService,
    'checkFileAccess' | 'getReadSubtreeGlobs' | 'checkNetworkAccess'
  >,
  createReadViolation: (message: string) => SandboxViolation
): SandboxViolation[] {
  const root = getSessionService().getSessionsRootDirectory();
  const { deny, denyFloor } = sandbox.getReadSubtreeGlobs(root);
  const readViolation =
    sandbox.checkFileAccess(root, SandboxOperationType.Read) ??
    (deny.length || denyFloor.length
      ? createReadViolation(
          'Sandbox: SearchSessions contains read-denied history'
        )
      : null);
  const networkViolation = sandbox.checkNetworkAccess(
    SESSION_HISTORY_NETWORK_SCOPE_URL
  );
  return [readViolation, networkViolation].filter(
    (violation) => violation !== null
  );
}
