import { MessageVisibility } from '@factory/droid-sdk-core/protocol/sessionV2';
import { logInfo, logWarn } from '@factory/logging';
import { withTimeout } from '@factory/utils/function/timeout';

import { CommandContext, CommandResult, SlashCommand } from '@/commands/types';
import { getRuntimeAuthConfig } from '@/environment';
import { AuthStatus, MessageType } from '@/hooks/enums';
import { getI18n } from '@/i18n';
import { assertAuthChangesAllowed, signOut } from '@/services/auth/deployment';
import {
  getTuiDaemonAdapter,
  rotateTuiDaemonAuthenticationContext,
} from '@/services/daemon/TuiDaemonAdapter';
import { getSessionService } from '@/services/SessionService';

import type { RuntimeAuthConfig } from '@factory/runtime/auth';

const SESSION_CLOSE_DEADLINE_MS = 750;

/**
 * The daemon delivers loop ticks to a session until its close starts, and
 * the SessionEnd hooks can run for a while. Starting the close first stops
 * delivery without touching the loops' persisted state, so they run again
 * once the session is reopened after the next login. A droid on another
 * machine keeps running there. The client-side hooks wait for the close at
 * most until the deadline; the authentication rotation that follows them
 * still waits for the close to finish, so the worker's own SessionEnd hooks
 * complete before its process is torn down. The close keeps the session off
 * screen, so the conversation is not put back as it ends.
 */
function startLocalSessionClose(sessionId: string): Promise<void> {
  const adapter = getTuiDaemonAdapter();
  if (adapter.getRemoteDroidMachineId(sessionId)) return Promise.resolve();
  return withTimeout(
    adapter.screenSwitches.keepOffScreen(
      (id) => id === sessionId,
      () => getSessionService().getCurrentSessionId(),
      () => adapter.closeSession(sessionId)
    ),
    SESSION_CLOSE_DEADLINE_MS
  ).catch((error: unknown) => {
    logWarn('[logout] Failed to close the session', { cause: error });
  });
}

/**
 * A logout that leaves the app signed in says what keeps it so, in the order
 * the credential read takes them. Signed in by anything else, such as a
 * login in a file the removal does not select, it has no reason to name.
 */
function logoutReceipt(
  status: AuthStatus | undefined,
  config: RuntimeAuthConfig
): string {
  const i18n = getI18n();
  if (status === AuthStatus.Authenticated) {
    if (config.airgapEnabled) {
      return i18n.t('commands:slashMessages.loggedOutStillSignedInAirgap');
    }
    if (config.apiKey?.trim()) {
      return i18n.t('commands:slashMessages.loggedOutStillSignedInViaKey');
    }
  }
  return i18n.t('commands:slashMessages.loggedOut');
}

// eslint-disable-next-line factory/constants-file-organization
export const logoutCommand: SlashCommand = {
  name: 'logout',
  description: 'Log out',
  execute: async (
    _args: string[],
    context: CommandContext
  ): Promise<CommandResult> => {
    const {
      addEphemeralSystemMessage,
      confirmScheduledTaskLeave,
      busyInterruptConfirmed,
    } = context;

    try {
      const config = getRuntimeAuthConfig();
      if (config.deployment?.kind === 'customer-prem') {
        assertAuthChangesAllowed();
      }
      // Clearing credentials must not require a successful identity lookup.

      // Logout tears down auth and ends this session's run, so it joins the
      // other conversation-replacing commands (/new, /clear, /fork, /quit) in
      // warning before it abandons scheduled loops scoped to the session. A
      // submit-time confirm-interrupt (§4.1) already got the user's consent to
      // stop the run and leave, so its `busyInterruptConfirmed` folds the two
      // into one confirm: skip the scheduled-loop warning so the interrupted
      // turn is not wasted on a command that would otherwise abort here.
      if (
        !busyInterruptConfirmed &&
        confirmScheduledTaskLeave &&
        !confirmScheduledTaskLeave({
          actionKey: 'logout',
          repeatInstruction: getI18n().t(
            'commands:loop.leaveWarning.repeat.logout'
          ),
        })
      ) {
        return { handled: true };
      }

      const sessionId = getSessionService().getCurrentSessionId();
      const sessionClosed = sessionId
        ? startLocalSessionClose(sessionId)
        : Promise.resolve();

      // Execute SessionEnd hooks before logging out
      await getSessionService().executeSessionEndHooks({
        reason: 'logout',
        owner: 'client',
      });
      await sessionClosed;

      // Close parent/child daemon sessions while the current credentials are
      // still available.
      await rotateTuiDaemonAuthenticationContext();
      await signOut(config);

      logInfo('User logged out successfully');

      // First, so the receipt lands in the session the chat is on after the
      // logout, not in the one closed above.
      const status = await context.onLoggedOut?.();
      addEphemeralSystemMessage(logoutReceipt(status, config), {
        messageType: MessageType.SystemNotification,
        visibility: MessageVisibility.UserOnly,
      });

      return { handled: true };
    } catch (error) {
      logInfo('Error during logout', { error });

      addEphemeralSystemMessage(
        getI18n().t('commands:slashMessages.logoutError'),
        {
          messageType: MessageType.SystemNotification,
          visibility: MessageVisibility.UserOnly,
        }
      );

      return { handled: true };
    }
  },
};
