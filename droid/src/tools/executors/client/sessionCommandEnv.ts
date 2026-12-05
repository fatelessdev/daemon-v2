import * as fs from 'fs';
import * as path from 'path';

import { AUTOMATION_MEMORY_DIR } from '@factory/common/automations';
import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import { FactoryEnv } from '@factory/environment';
import { resolveDroidCommand } from '@factory/runtime/cli';
import { getFlag } from '@factory/runtime/feature-flags';
import { getAutomationRunContext } from '@factory/utils/session';

import { getEnv } from '@/environment';
import {
  applyAgentEnvironmentOverrides,
  getAgentEnvironmentVariable,
  getAgentWorkingDirectory,
} from '@/runtime/agent/AgentRuntimeScope';
import { getOwnedProcessHost } from '@/runtime/agent/OwnedProcessHost';
import {
  AUTOMATION_RUN_ENV_AUTOMATION_ID,
  AUTOMATION_RUN_ENV_AUTOMATION_PATH,
  AUTOMATION_RUN_ENV_AUTOMATION_UUID,
  AUTOMATION_RUN_ENV_NAMES,
  AUTOMATION_RUN_ENV_RUN_SESSION_ID,
} from '@/services/automations/constants';
import type { CliClientToolDependencies, CommandEnvEntry } from '@/tools/types';
import {
  resolveToolAutomationRunDirs,
  soleAutomationRunDir,
} from '@/utils/automationFileProtection';

import type { AutomationRunContextTagMetadata } from '@factory/common/session';
import type { SessionTag } from '@factory/droid-sdk-core/protocol/session';

/**
 * How the inherited `FACTORY_DROID_BINARY` reaches a run's child. The value
 * is read as the child would inherit it: through the agent scope's
 * overrides, over the process environment. A bare command name (a dev
 * wrapper's) is kept: whoever runs it looks it up on PATH. An existing
 * absolute path is kept too. An existing relative path is exported made
 * absolute against the directory it names its file from, since a command
 * may run from another directory, where `./bin/droid` names nothing: a
 * scope's own value from the session's working directory, the process
 * environment's from the process's, where the resolver reads it too. No
 * value, or a path whose file is gone, is replaced by the resolved droid.
 */
function inheritedDroidBinaryForChild():
  | { kind: 'keep' }
  | { kind: 'export'; value: string }
  | { kind: 'replace' } {
  const inherited = getAgentEnvironmentVariable('FACTORY_DROID_BINARY');
  if (inherited === undefined || inherited === '') return { kind: 'replace' };
  if (path.basename(inherited) === inherited) return { kind: 'keep' };
  // The scope's overrides projected onto an empty environment hold exactly
  // the variables the scope sets, with no process value passed through.
  const base =
    'FACTORY_DROID_BINARY' in applyAgentEnvironmentOverrides({})
      ? getAgentWorkingDirectory()
      : getOwnedProcessHost().cwd();
  const absolute = path.resolve(base, inherited);
  if (!fs.existsSync(absolute)) return { kind: 'replace' };
  return path.isAbsolute(inherited)
    ? { kind: 'keep' }
    : { kind: 'export', value: absolute };
}

/**
 * What a run's child processes need to write memory with
 * `droid automation memory` instead of a direct file write: the run context
 * the command attributes the write to (so it counts as the run's, not a
 * user's), the run's own automation directory when one is tied to the run
 * (`automationDir`, so the command finds it from any working directory),
 * and the droid that started the run, so a script invokes the same build.
 * The binary is named as `FACTORY_DROID_BINARY`, the variable droid's
 * own child spawns honour; a value already in the environment (the
 * updater's preserved copy, a dev wrapper's name) is left as it is, unless
 * it names a file that is gone: the updater's preserved copy can be swept
 * mid-session, and the resolver then falls back to the running binary, so
 * the child is given that binary rather than a path it cannot run. An
 * existing relative value is exported as an absolute path (see
 * {@link inheritedDroidBinaryForChild}). From a source checkout (a runtime
 * plus an entry file) or a bare PATH name there is no single file to name,
 * and the script decides what to do without one. PATH itself is left as the
 * session has it: a script names the droid through the variable, so the
 * directory the binary lives in (a shared one like `/usr/bin`, or a
 * version manager's) never displaces the executables a hook or the project
 * put ahead of it.
 */
function buildAutomationRunCommandEnv(
  runContext: AutomationRunContextTagMetadata,
  automationDir: string | undefined
): CommandEnvEntry[] {
  // The uuid and the directory are exported even when the run has none,
  // as empty values, which the command reads as absent: this process may
  // itself serve a run (a `droid exec --session-id` for an older run that
  // another automation's command started), and the overrides can only
  // assign, so an empty value is how the parent run's identity is kept out
  // of a child that must not resolve its memory by it.
  const env: CommandEnvEntry[] = [
    { name: AUTOMATION_RUN_ENV_RUN_SESSION_ID, value: runContext.runSessionId },
    { name: AUTOMATION_RUN_ENV_AUTOMATION_ID, value: runContext.automationId },
    {
      name: AUTOMATION_RUN_ENV_AUTOMATION_UUID,
      value: runContext.automationUuid ?? '',
    },
    { name: AUTOMATION_RUN_ENV_AUTOMATION_PATH, value: automationDir ?? '' },
  ];
  const inherited = inheritedDroidBinaryForChild();
  if (inherited.kind === 'export') {
    env.push({ name: 'FACTORY_DROID_BINARY', value: inherited.value });
    return env;
  }
  if (inherited.kind === 'replace') {
    // A path from the resolver is an existing file: the running executable,
    // or the process environment's FACTORY_DROID_BINARY, which the resolver
    // checked on disk from the process's directory and hands back as
    // spelled; a relative one is exported absolute from there, since the
    // command may run elsewhere. A bare name is left to PATH.
    const droid = resolveDroidCommand(getEnv().env === FactoryEnv.Development);
    if (
      droid.prefixArgs.length === 0 &&
      path.basename(droid.execPath) !== droid.execPath
    ) {
      env.push({
        name: 'FACTORY_DROID_BINARY',
        value: path.resolve(getOwnedProcessHost().cwd(), droid.execPath),
      });
    }
  }
  return env;
}

/**
 * The run variables of a session that serves no run, exported empty, which
 * every reader takes as absent. This process may itself be a run's child:
 * an automation's command can start `droid exec --session-id` for an
 * ordinary session, whose commands would otherwise inherit the parent run's
 * identity from this process's environment and count their memory writes
 * as that run's, while the session's own tools treat it as a user's.
 */
function clearedAutomationRunCommandEnv(): CommandEnvEntry[] {
  return AUTOMATION_RUN_ENV_NAMES.map((name) => ({ name, value: '' }));
}

/**
 * What every command a session runs learns about it: the session (so
 * `droid space attach`, `detach` and `status` default to it) and, while the
 * AutomationMemoryTools flag is on, which run its commands serve, or that
 * they serve none, by the session's tags. Empty outside a session.
 */
export function buildSessionCommandEnv(
  dependencies: Pick<
    CliClientToolDependencies,
    'sessionId' | 'workingDirectoryFullPath'
  > & { sessionTags: SessionTag[] | undefined }
): CommandEnvEntry[] {
  if (!dependencies.sessionId) return [];
  const sessionEnv = {
    name: 'FACTORY_SESSION_ID',
    value: dependencies.sessionId,
  };
  // The run's variables and droid exist for `droid automation memory`, which
  // the same flag ships; with it off a script's bare `droid` keeps resolving
  // as it did before the rollout.
  if (!getFlag(FactoryFeatureFlags.AutomationMemoryTools)) {
    return [sessionEnv];
  }
  const runContext = getAutomationRunContext(
    dependencies.sessionTags,
    dependencies.sessionId
  );
  // The run's scaffold is located the way the run guard locates it, from
  // the command's working directory: a run can execute outside its
  // scaffold's project, where the command's own search would not find it.
  const dirs = runContext
    ? resolveToolAutomationRunDirs(
        runContext,
        AUTOMATION_MEMORY_DIR,
        dependencies
      )
    : undefined;
  const run = runContext
    ? buildAutomationRunCommandEnv(
        runContext,
        dirs === undefined ? undefined : soleAutomationRunDir(dirs)
      )
    : clearedAutomationRunCommandEnv();
  return [sessionEnv, ...run];
}
