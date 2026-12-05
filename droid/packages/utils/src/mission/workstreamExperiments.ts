import {
  EXPERIMENTS_DIRECTORY,
  TASK_ID_PATTERN,
} from '@factory/common/session';

/** An experiment's id is its file name, so it is one safe path segment. */
const EXPERIMENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

const EXPERIMENT_FILE_EXTENSION = '.json';

/**
 * The experiment id when `path` is an experiment's file, flat in
 * `experiments/` (`experiments/E-06.json`) or in its task's folder there
 * (`experiments/task-1/E-06.json`), otherwise undefined.
 */
export function getExperimentIdFromPath(path: string): string | undefined {
  const segments = path.split('/');
  if (
    segments[0] !== EXPERIMENTS_DIRECTORY ||
    (segments.length !== 2 && segments.length !== 3)
  ) {
    return undefined;
  }
  if (segments.length === 3 && !TASK_ID_PATTERN.test(segments[1] ?? '')) {
    return undefined;
  }
  const name = segments.at(-1) ?? '';
  if (!name.endsWith(EXPERIMENT_FILE_EXTENSION)) return undefined;
  const id = name.slice(0, -EXPERIMENT_FILE_EXTENSION.length);
  return EXPERIMENT_ID_PATTERN.test(id) ? id : undefined;
}
