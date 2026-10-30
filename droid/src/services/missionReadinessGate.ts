import { exec } from 'child_process';
import fs from 'node:fs/promises';
import { promisify } from 'util';

import {
  MissionReadinessGateState,
  ReadinessLevel,
} from '@factory/common/agentReadiness';
import {
  fetchPreviousReadinessReportResult,
  getLocalReadinessReportPath,
} from '@factory/droid-core/api/readiness';
import {
  readMissionReadinessWarningShownFolders,
  recordMissionReadinessWarningShown,
} from '@factory/runtime/mission';
import { findGitRoot } from '@factory/runtime/shell';
import {
  calculateRepoLevel,
  evaluateMissionReadinessGate,
  inspectMissionRepo,
} from '@factory/utils/agentReadiness';

import { isAirgapEnabled } from '@/environment';
import { getAgentWorkingDirectory } from '@/runtime/agent/AgentRuntimeScope';

import type { MissionReadinessGateResult } from '@factory/utils/agentReadiness';

const execAsync = promisify(exec);
const GIT_TIMEOUT_MS = 5000;
/**
 * Upper bound on the readiness-report lookup so Mission entry can never stall
 * on a slow or unresponsive backend. A timeout degrades to Ok, identical to a
 * transient fetch failure.
 */
const REPORT_FETCH_TIMEOUT_MS = 5000;

const REPORT_FETCH_TIMED_OUT = Symbol('report-fetch-timed-out');

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number
): Promise<T | typeof REPORT_FETCH_TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<typeof REPORT_FETCH_TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(REPORT_FETCH_TIMED_OUT), timeoutMs);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function runGitCommand(
  args: string[],
  cwd: string
): Promise<string | null> {
  try {
    const { stdout } = await execAsync(`git ${args.join(' ')}`, {
      cwd,
      timeout: GIT_TIMEOUT_MS,
    });
    return stdout.trim();
  } catch {
    return null;
  }
}

/**
 * Evaluates whether a Mission should be gated behind a readiness warning for
 * the given working directory. Detects git state locally and fetches the
 * latest agent readiness report when a remote is configured.
 */
export async function evaluateMissionReadinessForCwd(
  cwd: string = getAgentWorkingDirectory()
): Promise<MissionReadinessGateResult> {
  const inspection = await inspectMissionRepo(cwd, {
    runGitCommand,
    readDirectory: (dir) => fs.readdir(dir),
  });
  const { repoUrl } = inspection;

  let level: ReadinessLevel | undefined;
  if (repoUrl) {
    const repoRoot = findGitRoot(cwd);
    const result = await withTimeout(
      fetchPreviousReadinessReportResult(repoUrl, {
        ...(repoRoot
          ? { localReportPath: getLocalReadinessReportPath(repoRoot) }
          : {}),
        skipRemote: isAirgapEnabled(),
      }),
      REPORT_FETCH_TIMEOUT_MS
    );
    if (result === REPORT_FETCH_TIMED_OUT || !result.ok) {
      // A timeout or transient fetch failure (network/auth/5xx) is not the
      // same as "no report exists". Degrade to Ok so a detection problem
      // never shows a false "no readiness report" warning or stalls Mission
      // entry, matching the web gate.
      return { state: MissionReadinessGateState.Ok, level: undefined, repoUrl };
    }
    if (result.report) {
      level = calculateRepoLevel(result.report).achievedLevel;
    }
  }

  const state = evaluateMissionReadinessGate(inspection, level);

  return { state, level, repoUrl };
}

export async function evaluateMissionReadinessWarningForCwd(
  cwd: string = getAgentWorkingDirectory()
): Promise<MissionReadinessGateResult | null> {
  const canonicalCwd = await fs.realpath(cwd);
  const shownFolders = await readMissionReadinessWarningShownFolders();
  if (shownFolders.has(canonicalCwd)) {
    return null;
  }

  const gate = await evaluateMissionReadinessForCwd(canonicalCwd);
  return gate.state === MissionReadinessGateState.Ok ? null : gate;
}

/**
 * Records that the user explicitly proceeded past the readiness warning for
 * this folder, suppressing the warning on subsequent Mission entries.
 */
export async function acknowledgeMissionReadinessWarningForCwd(
  cwd: string = getAgentWorkingDirectory()
): Promise<void> {
  await recordMissionReadinessWarningShown(await fs.realpath(cwd));
}
