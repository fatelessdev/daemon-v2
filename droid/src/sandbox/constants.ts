/**
 * Constants for the Droid sandbox system.
 */

import { EnvironmentVariable } from '@factory/environment/constants';
import {
  SETTINGS_FILE_NAME,
  SETTINGS_LOCAL_FILE_NAME,
} from '@factory/runtime/settings/constants';

export const DROID_SANDBOXED_ENV = EnvironmentVariable.DROID_SANDBOXED;

/** The mediated network scope for reading session history through Factory. */
export const SESSION_HISTORY_NETWORK_SCOPE_URL =
  'factory-mediated-search://session-search';

/** The files in each settings folder the seal reads sandbox policy from. */
export const SANDBOX_POLICY_FILE_NAMES = [
  SETTINGS_FILE_NAME,
  SETTINGS_LOCAL_FILE_NAME,
] as const;

export const DROID_WHOLE_PROCESS_SANDBOX_GUARD_PATH_ENV =
  'DROID_WHOLE_PROCESS_SANDBOX_GUARD_PATH';

// File descriptor number of the inherited duplex control channel the supervisor
// hands to the sandboxed child. Possession of the fd (not any string value) is
// the capability: the number itself is not a secret and the fd is not inherited
// by the child's own tool descendants, so a leaked env value is useless without
// the kernel-handed descriptor. Replaces the prior guard-token + FIFO bridge.
export const DROID_WHOLE_PROCESS_SANDBOX_CONTROL_FD_ENV =
  'DROID_WHOLE_PROCESS_SANDBOX_CONTROL_FD';

// Factory-home directory holding materialized sandbox helpers (the seccomp
// filter installer). On the trusted-config deny-write floor with `bin`/`tools`.
export const SANDBOX_RUNTIME_FACTORY_DIR_NAME = 'sandbox-runtime';

/**
 * Windows sandbox requests, under {@link SANDBOX_RUNTIME_FACTORY_DIR_NAME}.
 * Each holds a launch's environment.
 */
export const MXC_REQUESTS_DIR_NAME = 'mxc-requests';

/** MXC's executor, which runs each Windows sandboxed command. */
export const WXC_EXEC_FILE_NAME = 'wxc-exec.exe';

// Set on a droid process that was spawned solely to prove a denied network
// target is unreachable from a descendant of the whole-process sandbox child.
// The value is a JSON-encoded WholeProcessNetworkProbeSpec. index.ts dispatches
// to the probe entrypoint before Commander parsing so the probe never boots the
// TUI or triggers the sandbox re-exec. Packaged release builds are Bun-compiled,
// so `process.execPath -e <script>` is unavailable; this env-driven entrypoint
// runs the probe inside the real droid binary instead.
export const DROID_WHOLE_PROCESS_NET_PROBE_ENV =
  'DROID_WHOLE_PROCESS_NET_PROBE';

// Exit-code contract for the whole-process network probe entrypoint:
//   0  -> the connection was blocked (the sandbox denied it, as expected)
//   42 -> a denied connection succeeded (a network leak was observed)
// Any other exit (crash, malformed spec, signal) is treated by the parent as a
// failure to prove denial, which fails closed.
export const WHOLE_PROCESS_NET_PROBE_BLOCKED_EXIT = 0;
export const WHOLE_PROCESS_NET_PROBE_LEAKED_EXIT = 42;
