import * as fs from 'fs';
import * as path from 'path';

import { AUTOMATION_SCAFFOLD_BUILD_DIR_PREFIX } from '@factory/common/automations';
import { logWarn } from '@factory/logging';

import { getAutomationsPath } from './getAutomationsPath';
import {
  directoryExists,
  hasErrnoCode,
  loadAutomation,
} from './loadAutomation';

import type { AutomationDiscoveryResult } from '@factory/common/automations';

/**
 * The one empty discovery shape. `degraded: true` marks "contents unknown"
 * (unreadable directory) as opposed to a genuinely automation-less base
 * path; keeping both spellings behind one constructor stops the two empty
 * cases from drifting apart.
 */
function emptyDiscoveryResult(
  basePath: string,
  options?: { degraded: true }
): AutomationDiscoveryResult {
  return {
    basePath,
    automations: [],
    validCount: 0,
    invalidCount: 0,
    ...(options?.degraded && { degraded: true }),
  };
}

/**
 * Discover automations from a specific automations directory path.
 *
 * This is the low-level function that scans a single directory for automation
 * subdirectories. Used internally by discoverAutomations and discoverAllAutomations.
 *
 * @param automationsPath - Direct path to the automations directory (e.g., /path/.factory/automations)
 * @param basePath - The base path for the result (used in AutomationDiscoveryResult)
 * @returns Discovery result with all found automations and counts
 */
export async function discoverAutomationsFromDir(
  automationsPath: string,
  basePath: string
): Promise<AutomationDiscoveryResult> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(automationsPath, {
      withFileTypes: true,
    });
  } catch (err) {
    // A missing directory legitimately means "no automations here". Any
    // other failure (EIO, EACCES, ENOTDIR, ...) means the directory's real
    // contents are unknown, which must never masquerade as emptiness: the
    // daemon's full-discovery snapshot infers cloud deletions from absence,
    // so an unreadable directory reported as empty would tombstone every
    // automation on the machine. `degraded` tells that consumer to withhold
    // its marker until the directory reads again.
    if (hasErrnoCode(err) && err.code === 'ENOENT') {
      return emptyDiscoveryResult(basePath);
    }
    logWarn('[Automation] Failed to read automations directory', {
      cause: err,
    });
    return emptyDiscoveryResult(basePath, { degraded: true });
  }

  // A scaffold is built inside this directory and renamed into place once
  // whole; until then (or for good, when its process died) it is a build
  // directory, not an automation.
  const automationDirs = entries.filter(
    (entry) =>
      entry.isDirectory() &&
      !entry.name.startsWith(AUTOMATION_SCAFFOLD_BUILD_DIR_PREFIX)
  );

  const automations = await Promise.all(
    automationDirs.map((dir) =>
      loadAutomation(path.join(automationsPath, dir.name))
    )
  );

  const validCount = automations.filter((a) => a.isValid).length;
  const invalidCount = automations.filter((a) => !a.isValid).length;

  return {
    basePath,
    automations,
    validCount,
    invalidCount,
  };
}

/**
 * Discover all automations in a directory.
 *
 * This function implements tolerant discovery - it will return all found
 * automations, both valid and invalid, allowing callers to handle invalid
 * automations appropriately (e.g., display warnings) without failing entirely.
 *
 * @param basePath - The base path containing .factory/automations/
 * @returns Discovery result with all found automations and counts
 */
export async function discoverAutomations(
  basePath: string
): Promise<AutomationDiscoveryResult> {
  const automationsPath = getAutomationsPath(basePath);

  if (!(await directoryExists(automationsPath))) {
    return emptyDiscoveryResult(basePath);
  }

  return discoverAutomationsFromDir(automationsPath, basePath);
}
