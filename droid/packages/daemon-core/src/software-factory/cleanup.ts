/**
 * Local-artifact cleanup for Software Factory workstreams: the workstream
 * directory plus every local automation linked to it (primarily by the stamped
 * workstreamId, falling back to working directory or a HEARTBEAT.md path
 * reference). Used by the DELETE_WORKSTREAM handler when
 * the deletion runs on the host machine, and by the worker pool's lazy GC
 * when a workstream row was deleted while this host was offline.
 */

import * as fs from 'fs';
import * as path from 'path';

import { AUTOMATION_HEARTBEAT_FILE } from '@factory/common/automations';
import { SOFTWARE_FACTORY_WORKSTREAMS_DIRECTORY } from '@factory/common/software-factory';
import { discoverAllAutomations } from '@factory/droid-core/automations';
import { logWarn } from '@factory/logging';
import { readWorkstreamDirMarker } from '@factory/software-factory-db';
import { isErrnoException } from '@factory/utils/errors';

import { getWorkstreamDir, getWorkstreamsRootDir } from './paths';

import type { RemoveWorkstreamArtifactsResult } from './types';
import type { AutomationDescriptor } from '@factory/common/automations';

function expandTilde(value: string, homeDir: string): string {
  if (value === '~') return homeDir;
  if (value.startsWith('~/')) return path.join(homeDir, value.slice(2));
  return value;
}

function isPathInside(candidate: string, parent: string): boolean {
  const resolvedCandidate = path.resolve(candidate);
  const resolvedParent = path.resolve(parent);
  return (
    resolvedCandidate === resolvedParent ||
    resolvedCandidate.startsWith(`${resolvedParent}${path.sep}`)
  );
}

/**
 * True when `content` mentions the workstream path (`software-factory/
 * workstreams/<slug>`) as a whole path segment, so `workstreams/foo` does not
 * match `workstreams/foo-bar`.
 */
function referencesWorkstreamPath(content: string, slug: string): boolean {
  const needle = `${SOFTWARE_FACTORY_WORKSTREAMS_DIRECTORY}/${slug}`;
  let index = content.indexOf(needle);
  while (index !== -1) {
    const nextChar = content[index + needle.length];
    if (nextChar === undefined || !/[\w-]/.test(nextChar)) return true;
    index = content.indexOf(needle, index + 1);
  }
  return false;
}

async function automationBelongsToWorkstream(
  descriptor: AutomationDescriptor,
  workstreamId: string,
  workstreamDir: string,
  slug: string,
  homeDir: string
): Promise<boolean> {
  // Primary signal (AUT-1096): the workstreamId stamped into the automation at
  // create time. Never inferred from the working directory, so it survives a
  // user moving/renaming the working directory.
  if (workstreamId && descriptor.config?.workstreamId === workstreamId) {
    return true;
  }
  // Legacy fallback for automations created before workstreamId existed: match
  // by working directory or a HEARTBEAT.md path reference to the workstream.
  const workingDirectory = descriptor.config?.workingDirectory;
  if (
    workingDirectory &&
    isPathInside(expandTilde(workingDirectory.trim(), homeDir), workstreamDir)
  ) {
    return true;
  }
  try {
    const heartbeat = await fs.promises.readFile(
      path.join(descriptor.path, AUTOMATION_HEARTBEAT_FILE),
      'utf-8'
    );
    return referencesWorkstreamPath(heartbeat, slug);
  } catch (error) {
    // Discovery also returns invalid automations, including directories that
    // have no HEARTBEAT.md, so a missing file is expected here.
    if (isErrnoException(error) && error.code === 'ENOENT') {
      return false;
    }
    logWarn('[sf] Failed to read automation HEARTBEAT.md during cleanup', {
      value: descriptor.id,
      cause: error,
    });
    return false;
  }
}

export async function defaultDiscoverAutomations(
  homeDir: string
): Promise<AutomationDescriptor[]> {
  const result = await discoverAllAutomations(homeDir);
  return result.automations;
}

export async function removeWorkstreamLocalArtifacts(params: {
  homeDir: string;
  slug: string;
  /** Primary automation-to-workstream match key; also used for log correlation. */
  workstreamId: string;
  discoverAutomations?: (homeDir: string) => Promise<AutomationDescriptor[]>;
}): Promise<RemoveWorkstreamArtifactsResult> {
  const { homeDir, slug, workstreamId } = params;
  const discover = params.discoverAutomations ?? defaultDiscoverAutomations;
  const workstreamDir = getWorkstreamDir(homeDir, slug);

  let automationsDeleted = 0;
  try {
    const automations = await discover(homeDir);
    for (const descriptor of automations) {
      if (
        !(await automationBelongsToWorkstream(
          descriptor,
          workstreamId,
          workstreamDir,
          slug,
          homeDir
        ))
      ) {
        continue;
      }
      try {
        await fs.promises.rm(descriptor.path, { recursive: true, force: true });
        automationsDeleted += 1;
      } catch (error) {
        logWarn('[sf] Failed to remove automation during workstream cleanup', {
          workstreamId,
          value: descriptor.id,
          cause: error,
        });
      }
    }
  } catch (error) {
    logWarn('[sf] Automation discovery failed during workstream cleanup', {
      workstreamId,
      cause: error,
    });
  }

  let workstreamDirDeleted = false;
  if (fs.existsSync(workstreamDir)) {
    // Slug reuse guard: a directory stamped for a different workstream id
    // belongs to that other workstream (the slug was recreated after this
    // one was deleted, or vice versa); leave it alone.
    const marker = readWorkstreamDirMarker(workstreamDir);
    if (marker !== undefined && marker.workstreamId !== workstreamId) {
      logWarn(
        '[sf] Skipped workstream directory deletion, owned by another workstream',
        { workstreamId }
      );
    } else {
      await fs.promises.rm(workstreamDir, { recursive: true, force: true });
      workstreamDirDeleted = true;
    }
  }

  return { automationsDeleted, workstreamDirDeleted };
}

/**
 * Local workstream directory names under this host's workstreams root.
 * Returns an empty list when the root does not exist.
 */
export function listLocalWorkstreamSlugs(homeDir: string): string[] {
  const root = getWorkstreamsRootDir(homeDir);
  try {
    return fs
      .readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch (error) {
    const code =
      error !== null && typeof error === 'object' && 'code' in error
        ? error.code
        : undefined;
    if (code !== 'ENOENT') {
      logWarn('[sf] Failed to list local workstream directories', {
        cause: error,
      });
    }
    return [];
  }
}
