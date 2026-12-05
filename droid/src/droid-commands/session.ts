import {
  SESSION_COMPRESS_GUARDS,
  sessionCommandInputs,
  sessionCommandResults,
} from '@factory/droid-core/tools/definitions/cli';
import { DROID_COMMAND_NAMES } from '@factory/droid-sdk-core/protocol/tools';

import { requestSessionCompress } from '@/core/sessionCompress';
import { noSessionFailure } from '@/droid-commands/runner';
import type { DroidCommand } from '@/droid-commands/types';

const compress: DroidCommand<
  typeof sessionCommandInputs.compress,
  typeof sessionCommandResults.compress
> = {
  name: DROID_COMMAND_NAMES.SessionCompress,
  description: `Compress this session's context. Compression runs after the current tool batch finishes, unless the run is stopped or ends first. It is rejected when the last recorded usage is below ${SESSION_COMPRESS_GUARDS.floorPercent}% of the limit.`,
  input: sessionCommandInputs.compress,
  result: sessionCommandResults.compress,
  sideEffects: [],
  // Like TodoWrite, it changes only the harness's own record of the session.
  readOnly: true,
  sessionOnly: true,
  async run(_input, { sessionId }) {
    if (!sessionId) throw noSessionFailure();
    return requestSessionCompress(sessionId);
  },
};

export const SESSION_COMMANDS: readonly DroidCommand[] = Object.freeze([
  compress,
]);
