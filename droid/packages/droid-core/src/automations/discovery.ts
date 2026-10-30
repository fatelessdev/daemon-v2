/**
 * Top-level automation discovery across user and project directories.
 */
import * as path from 'path';

import { getFactoryHome } from '@factory/runtime/cli';
import { getFactoryDirName } from '@factory/utils/environment';

import {
  discoverAutomations,
  discoverAutomationsFromDir,
} from './discoverAutomations';
import { getAutomationsPath } from './getAutomationsPath';

import type { AutomationDiscoveryResult } from '@factory/common/automations';

/**
 * Discover automations from both user-level and project-level directories.
 *
 * User-level: ~/<FACTORY_DIR_NAME>/automations/ (.factory-dev in dev, .factory in prod)
 * Project-level: <cwd>/.factory/automations/ (always .factory, never .factory-dev)
 *
 * This mirrors how skills and droids are discovered from multiple settings levels.
 *
 * @param cwd - The current working directory (project root)
 * @returns Merged discovery result from both user and project locations
 */
export async function discoverAllAutomations(
  cwd: string
): Promise<AutomationDiscoveryResult> {
  const homeDir = getFactoryHome();
  const userAutomationsPath = getAutomationsPath(homeDir, getFactoryDirName());

  const results: AutomationDiscoveryResult['automations'] = [];
  const seen = new Set<string>();

  // Skip project-level discovery when cwd is the home directory. Otherwise
  // the "project" path resolves to ~/.factory/automations/, which is the
  // production user-level directory and would cross-contaminate dev/prod
  // (e.g., the dev daemon would surface prod automations as "project" ones).
  // This matches dev-vs-prod dir isolation used by sessions, skills, plugins,
  // and settings (user dirs use getFactoryDirName(); project dirs always use
  // .factory and are only meaningful inside a real project).
  const isCwdHome = path.resolve(cwd) === path.resolve(homeDir);
  const projectAutomationsPath = getAutomationsPath(cwd);
  const isUserSameAsProject =
    path.resolve(userAutomationsPath) === path.resolve(projectAutomationsPath);

  // Project-level is meaningful only when:
  //   - cwd is NOT the home directory, AND
  //   - the project path differs from the user path (otherwise we'd
  //     double-discover the same dir and wrongly attribute it as a project).
  let degraded = false;
  if (!isCwdHome && !isUserSameAsProject) {
    const projectResult = await discoverAutomations(cwd);
    degraded ||= projectResult.degraded === true;
    for (const automation of projectResult.automations) {
      results.push(automation);
      seen.add(automation.id);
    }
  }

  // Discover from user-level (lower priority, skip duplicates). Read
  // unconditionally rather than behind a directoryExists() gate: the gate
  // collapsed every stat failure (EACCES, EIO, unmounted home) into "does
  // not exist", which would silently report an unreadable directory as
  // empty. discoverAutomationsFromDir treats a truly missing directory as
  // empty and flags every other failure as `degraded`.
  const userResult = await discoverAutomationsFromDir(
    userAutomationsPath,
    homeDir
  );
  degraded ||= userResult.degraded === true;
  for (const automation of userResult.automations) {
    if (!seen.has(automation.id)) {
      results.push(automation);
    }
  }

  return {
    basePath: cwd,
    automations: results,
    validCount: results.filter((a) => a.isValid).length,
    invalidCount: results.filter((a) => !a.isValid).length,
    ...(degraded && { degraded }),
  };
}
