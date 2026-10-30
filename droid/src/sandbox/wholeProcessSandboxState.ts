import type { RecordedWholeProcessChildValidation } from '@/sandbox/types';

let validatedWholeProcessChildLaunch:
  | RecordedWholeProcessChildValidation
  | undefined;

/**
 * Returns the child validation recorded by `ensureWholeProcessSandbox()` (or
 * SandboxService's fallback validation), including the launch-independent
 * hash of the policy it validated. `undefined` means this process never
 * proved it is a sealed whole-process child.
 */
export function getValidatedWholeProcessChildLaunch():
  | RecordedWholeProcessChildValidation
  | undefined {
  return validatedWholeProcessChildLaunch;
}

/**
 * Records the authoritative child validation once per process so later
 * consumers (SandboxService init, trusted-descendant control channels) can
 * reuse it instead of re-running probes through the patched network runtime.
 */
export function recordValidatedWholeProcessChildLaunch(
  validation: RecordedWholeProcessChildValidation
): void {
  validatedWholeProcessChildLaunch = {
    launchId: validation.launchId,
    configHash: validation.configHash,
    policyHash: validation.policyHash,
  };
}
