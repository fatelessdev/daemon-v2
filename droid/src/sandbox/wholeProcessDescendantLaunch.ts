import { SandboxMode } from '@factory/droid-sdk-core/protocol/settings';
import { MetaError } from '@factory/logging/errors';

import {
  DROID_SANDBOXED_ENV,
  DROID_WHOLE_PROCESS_SANDBOX_CONTROL_FD_ENV,
  DROID_WHOLE_PROCESS_SANDBOX_GUARD_PATH_ENV,
} from '@/sandbox/constants';
import type { WholeProcessDescendantLaunch } from '@/sandbox/types';
import { buildSandboxedChildStdio } from '@/sandbox/wholeProcessControlChannel';
import { createTrustedDescendantControlChannel } from '@/sandbox/wholeProcessSandbox';
import { getSandboxService } from '@/services/SandboxService';

import type { Duplex } from 'stream';

/**
 * Builds the launch material for a droid descendant (ACP child, Task
 * subagent, daemon session worker) of a whole-process-sandboxed parent.
 * Returns undefined when the parent is not whole-process sandboxed.
 *
 * The child validates its recomputed config hash against the launch-frozen
 * guard, so no fresh runtime-settings snapshot is written: the descendant
 * inherits the parent's FACTORY_RUNTIME_SETTINGS_PATH overlay and local
 * settings folders and reproduces the same policy.
 */
export function prepareWholeProcessDescendantLaunch({
  enableIpc = false,
}: { enableIpc?: boolean } = {}): WholeProcessDescendantLaunch | undefined {
  const sandboxService = getSandboxService();
  if (
    !sandboxService.isEnabled() ||
    sandboxService.getMode() !== SandboxMode.WholeProcess
  ) {
    return undefined;
  }

  if (!sandboxService.getSandboxSettingsSnapshot()?.enabled) {
    throw new MetaError(
      'Sandbox propagation unavailable: active parent sandbox settings could not be established'
    );
  }
  const guardPath = process.env[DROID_WHOLE_PROCESS_SANDBOX_GUARD_PATH_ENV];
  if (!guardPath) {
    throw new MetaError(
      'Whole-process sandbox propagation unavailable: parent guard path is missing'
    );
  }

  const { stdio, controlFd } = buildSandboxedChildStdio('pipe', enableIpc);

  return {
    env: {
      [DROID_SANDBOXED_ENV]: '1',
      ...sandboxService.getProxyEnv(),
    },
    trustedEnv: {
      [DROID_WHOLE_PROCESS_SANDBOX_GUARD_PATH_ENV]: guardPath,
      [DROID_WHOLE_PROCESS_SANDBOX_CONTROL_FD_ENV]: String(controlFd),
    },
    stdio,
    onSpawned(child) {
      const stream = child.stdio[controlFd] as Duplex | undefined;
      if (!stream) {
        throw new MetaError(
          'Trusted descendant control fd was not created for whole-process child',
          { index: controlFd }
        );
      }
      const channel = createTrustedDescendantControlChannel(stream);
      // A child that errors without ever emitting 'close' would otherwise
      // leak the supervisor-side control fd for the parent's lifetime.
      let closed = false;
      const closeChannel = () => {
        if (closed) return;
        closed = true;
        channel.close();
      };
      child.once('close', closeChannel);
      child.once('error', closeChannel);
    },
  };
}
