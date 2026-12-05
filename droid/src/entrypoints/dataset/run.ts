import { toError } from '@factory/utils/errors';

import {
  checkTasks,
  verifyTasks,
} from '@/tools/executors/client/evaluations/task-verification';
import { exitWithCode } from '@/utils/exitWithCode';

// Output is JSON for the dataset skills, so it is not localized.
async function report(action: () => Promise<{ ok: boolean }>): Promise<void> {
  const result = await action().catch((error: unknown) => ({
    ok: false,
    error: toError(error).message,
  }));
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  await exitWithCode(result.ok ? 0 : 1);
}

export async function runCheck(
  options: Parameters<typeof checkTasks>[0]
): Promise<void> {
  await report(async () => {
    const tasks = await checkTasks(options);
    return {
      ok: tasks.every((task) => !task.problems.length),
      tasks: tasks.map(({ problems, warnings, ...task }) => ({
        ...task,
        ...(problems.length && { problems }),
        ...(warnings.length && { warnings }),
      })),
    };
  });
}

export async function runVerify(
  options: Parameters<typeof verifyTasks>[0]
): Promise<void> {
  await report(async () => {
    const results = await verifyTasks(options);
    const { tasks, all, sample } = options.selection;
    // One named task keeps the single-task shape the dataset skills read.
    if (tasks.length === 1 && !all && sample === undefined) {
      const [{ verified, ...result }] = results;
      return { ok: verified, ...result };
    }
    return {
      ok: results.every((result) => result.verified),
      tasks: results,
    };
  });
}
