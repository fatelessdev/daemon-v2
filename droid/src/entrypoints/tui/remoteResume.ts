import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { isTimeoutError, withTimeout } from '@factory/utils/function/timeout';

import {
  getDroidMachineName,
  getDroidOpeningText,
  safeErrorText,
} from '@/components/droids-view/utils';
import { RemoteResumeError } from '@/entrypoints/tui/errors';
import type { RemoteStartupResume } from '@/entrypoints/tui/types';
import { getI18n } from '@/i18n';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import {
  connectRemoteMachine,
  prepareDroidToOpen,
  recordDroidOpen,
} from '@/services/droids-view/droidActions';
import {
  DroidExecutionLocation,
  DroidOpenOutcome,
  DroidOpenPhase,
} from '@/services/droids-view/enums';
import { MachineState } from '@/services/machines/enums';
import { getMachineInventory } from '@/services/machines/MachineInventory';
import { primeMissionRoster } from '@/services/mission-v2/rosterStores';

const STILL_WAKING_INTERVAL_MS = 15_000;
const DEADLINE_MS = 3 * 60_000;

// Nothing has listed the templates before the TUI mounts, so a computer
// started from one goes by its own name.
const NO_TEMPLATE_NAMES: ReadonlyMap<string, string> = new Map();

// The TUI entrypoint redirects console.* to the log file, so lines meant for
// the terminal go to stderr directly.
function writeStderr(line: string): void {
  process.stderr.write(`${line}\n`);
}

/**
 * Opens a session resumed at launch on the computer that runs it, before
 * the TUI mounts: connects to that computer, waking it when it is paused,
 * and loads the session there, so the TUI mounts already showing it. Says
 * each step on stderr. When the session doesn't open, rejects with a
 * {@link RemoteResumeError} saying why, for a caller that isn't already
 * exiting to show.
 */
export async function openRemoteResume(
  resume: RemoteStartupResume
): Promise<void> {
  const t = getI18n().t;
  const startedAt = performance.now();
  const { sessionId, machineId } =
    resume.kind === 'remote' ? resume.droid : resume;
  const inventory = getMachineInventory();
  const findMachine = () =>
    inventory.getState().machines.find(({ id }) => id === machineId);
  const machineName = () =>
    getDroidMachineName(machineId, findMachine(), NO_TEMPLATE_NAMES);

  let phase = DroidOpenPhase.Connecting;
  // Each step is said once: the computer passes through Connecting again
  // once it wakes.
  const shownSteps = new Set<string>();
  const showPhase = () => {
    const waking = findMachine()?.state === MachineState.Waking;
    const step =
      phase === DroidOpenPhase.Connecting && waking ? 'waking' : phase;
    if (shownSteps.has(step)) return;
    shownSteps.add(step);
    writeStderr(
      phase === DroidOpenPhase.Connecting && !waking
        ? t('common:newMission.progressConnecting', { machine: machineName() })
        : getDroidOpeningText({ phase }, findMachine(), NO_TEMPLATE_NAMES)
    );
  };
  const stopFollowingMachine = inventory.subscribe(() => {
    if (phase === DroidOpenPhase.Connecting) showPhase();
  });
  const stillWaking = setInterval(() => {
    if (
      phase === DroidOpenPhase.Connecting &&
      findMachine()?.state === MachineState.Waking
    ) {
      writeStderr(
        t('common:droidsView.openingStillWaking', { machine: machineName() })
      );
    }
  }, STILL_WAKING_INTERVAL_MS);
  const deadline = new AbortController();
  let outcome = DroidOpenOutcome.Error;

  // Stops at the first step past the deadline, so a launch already exiting
  // on it doesn't join or load the session.
  const open = async (): Promise<string | undefined> => {
    if (!findMachine()) await inventory.refresh();
    if (deadline.signal.aborted) return undefined;
    if (findMachine()?.state !== MachineState.Connected) showPhase();
    const unreachable = await connectRemoteMachine(
      machineId,
      findMachine(),
      NO_TEMPLATE_NAMES
    );
    if (unreachable) {
      outcome = DroidOpenOutcome.Unreachable;
      return unreachable;
    }
    if (deadline.signal.aborted) return undefined;
    phase = DroidOpenPhase.Loading;
    showPhase();
    const adapter = getTuiDaemonAdapter();
    if (resume.kind === 'remote') {
      prepareDroidToOpen(resume.droid);
    } else {
      adapter.registerMissionSession(sessionId, machineId);
      void primeMissionRoster(sessionId, machineId).catch((error: unknown) => {
        logWarn('[MissionRoster] Could not prime the resumed mission', {
          errorName: error instanceof Error ? error.name : 'UnknownError',
        });
      });
    }
    try {
      // The TUI shows the loaded session when it mounts, and listens for
      // background reloads of it from then on.
      await adapter.loadRemoteDroidSession({
        sessionId,
        machineId,
        connectMachine: () => inventory.getController(machineId),
      });
    } catch (error) {
      return t(
        resume.kind === 'remote'
          ? 'common:droidsView.openFailed'
          : 'common:missionRoster.openFailed',
        { error: safeErrorText(error) }
      );
    }
    outcome = DroidOpenOutcome.Opened;
    return undefined;
  };

  let failure: string | undefined;
  let thrown: unknown;
  try {
    failure = await withTimeout(open(), DEADLINE_MS);
  } catch (error) {
    deadline.abort();
    thrown = error;
    if (isTimeoutError(error)) {
      if (phase === DroidOpenPhase.Connecting) {
        outcome = DroidOpenOutcome.Unreachable;
      }
      failure = t('common:droidsView.openTimedOut', {
        machine: machineName(),
        minutes: DEADLINE_MS / 60_000,
      });
    } else {
      failure = t('common:droidsView.openFailed', {
        error: safeErrorText(error),
      });
    }
  } finally {
    stopFollowingMachine();
    clearInterval(stillWaking);
    // Mission leads never counted as Droids view opens.
    if (resume.kind === 'remote') {
      recordDroidOpen(outcome, DroidExecutionLocation.Remote, startedAt);
    }
  }
  if (failure === undefined) return;
  throw new RemoteResumeError(failure, {
    cause: thrown ?? new MetaError('Resumed remote session did not open'),
  });
}
