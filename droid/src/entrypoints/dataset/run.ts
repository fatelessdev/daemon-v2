import { evaluationErrorMessage } from '@/tools/executors/client/evaluations/shared';
import {
  checkTasks,
  verifyTask,
} from '@/tools/executors/client/evaluations/task-verification';
import { exitWithCode } from '@/utils/exitWithCode';

// Output is JSON for the dataset skills, so it is not localized.
async function report(action: () => Promise<{ ok: boolean }>): Promise<void> {
  const result = await action().catch((error: unknown) => ({
    ok: false,
    error: evaluationErrorMessage(error),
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
  options: Parameters<typeof verifyTask>[0]
): Promise<void> {
  await report(async () => {
    const { verified, ...result } = await verifyTask(options);
    return { ok: verified, ...result };
  });
}
