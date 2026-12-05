import { MainThreadPhase } from './enums';

/** The closed set of phases, in declaration order; every window reports each. */
export const MAIN_THREAD_PHASES: readonly MainThreadPhase[] =
  Object.values(MainThreadPhase);
