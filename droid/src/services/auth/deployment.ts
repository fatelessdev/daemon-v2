import { MetaError } from '@factory/logging/errors';
import {
  AuthDeploymentSelectionStore,
  canonicalizePremOrigin,
  type AuthDeployment,
} from '@factory/runtime/auth';
import { isBunVirtualFilesystemPath } from '@factory/runtime/cli';
import { Updater } from '@factory/updater';

import {
  getRuntimeAuthConfig,
  getRuntimeSettingsPathFromEnv,
} from '@/environment';
import { getI18n } from '@/i18n';
import { getValidatedWholeProcessChildLaunch } from '@/sandbox/wholeProcessSandboxState';
import { rotateTuiDaemonAuthenticationContext } from '@/services/daemon/TuiDaemonAdapter';
import { getExistingSessionService } from '@/services/SessionService';
import { prepareTerminalForProcessHandoff } from '@/utils/interactiveTerminalState';

/** Credential and deployment changes require an unsandboxed, non-airgap host. */
export function assertAuthChangesAllowed(): void {
  if (getValidatedWholeProcessChildLaunch()) {
    throw new MetaError(
      getI18n().t('common:deploymentLogin.sandboxChangesUnavailable')
    );
  }
  if (getRuntimeAuthConfig().airgapEnabled) {
    throw new MetaError(
      getI18n().t('common:deploymentLogin.airgapChangesUnavailable')
    );
  }
}

/** Save the selected deployment after teardown, then restart without replaying a conversation. */
export async function restartForDeployment(
  target: AuthDeployment,
  interruptRun?: () => void | Promise<void>
): Promise<void> {
  assertAuthChangesAllowed();
  const deployment: AuthDeployment =
    target.kind === 'factory'
      ? { kind: 'factory' }
      : {
          kind: 'customer-prem',
          origin: canonicalizePremOrigin(target.origin),
        };
  const selection = new AuthDeploymentSelectionStore();
  const current = getRuntimeAuthConfig().deployment ?? { kind: 'factory' };
  const saved = selection.load().deployment;
  const matches = (value: AuthDeployment) =>
    value.kind === deployment.kind &&
    (value.kind === 'factory' ||
      (deployment.kind === 'customer-prem' &&
        value.origin === deployment.origin));
  if (matches(current) && matches(saved)) return;

  await interruptRun?.();
  const sessionService = getExistingSessionService();
  // Carry restrictions from resolved state, never from prompt-like argv values.
  const disableBuiltinSkills = sessionService?.areBuiltinSkillsDisabled();
  const useSpec = sessionService?.isSpecMode();
  await sessionService?.executeSessionEndHooks({
    reason: 'other',
    owner: 'client',
  });
  await rotateTuiDaemonAuthenticationContext();
  await selection.save({ deployment });
  const args =
    typeof Bun !== 'undefined' && isBunVirtualFilesystemPath(Bun.main)
      ? []
      : [process.argv[1] ?? ''];
  const settingsPath = getRuntimeSettingsPathFromEnv();
  if (settingsPath) args.push('--settings', settingsPath);
  if (disableBuiltinSkills) args.push('--disable-builtin-skills');
  if (useSpec) args.push('--use-spec');
  await prepareTerminalForProcessHandoff('deployment');
  await Updater.launchUpdatedAsChild(args);
}
