import { DroidCommandFailureCode } from '@/droid-commands/enums';
import { DroidCommandError } from '@/droid-commands/errors';

import type { OutputConfiguration } from 'commander';

/**
 * Whether the caller of a droid command reads its output as JSON: one that
 * passed `--json`, or anything in a session's shell, whose caller is a droid.
 */
export function readsJson(jsonFlag: boolean): boolean {
  return jsonFlag || Boolean(process.env.FACTORY_SESSION_ID);
}

/**
 * Commander parse errors of droid commands: a failed result for a caller that
 * reads JSON, Commander's own line for a person. `jsonFlag` reads `--json`
 * where the command takes it.
 */
export function commanderErrors(
  jsonFlag: () => boolean = () => false
): OutputConfiguration {
  return {
    outputError: (message, write) => {
      if (!readsJson(jsonFlag())) {
        write(message);
        return;
      }
      write(
        `${JSON.stringify(
          new DroidCommandError(
            DroidCommandFailureCode.InvalidInput,
            message.replace(/^error: /, '').trim()
          )
        )}\n`
      );
    },
  };
}
