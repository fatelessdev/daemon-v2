import * as fs from 'fs';
import * as path from 'path';

import {
  SOFTWARE_FACTORY_REPOS_SUBDIR,
  SOFTWARE_FACTORY_WORKSTREAMS_DIRECTORY,
} from '@factory/common/software-factory';
import { getSoftwareFactoryHomeDir } from '@factory/software-factory-db';
import { getFactoryDirName } from '@factory/utils/environment';

export function getSoftwareFactoryDir(homeDir: string): string {
  return getSoftwareFactoryHomeDir(path.join(homeDir, getFactoryDirName()));
}

export function getWorkstreamsRootDir(homeDir: string): string {
  return path.join(
    homeDir,
    getFactoryDirName(),
    SOFTWARE_FACTORY_WORKSTREAMS_DIRECTORY
  );
}

export function getWorkstreamDir(
  homeDir: string,
  workstreamSlug: string
): string {
  return path.join(getWorkstreamsRootDir(homeDir), workstreamSlug);
}

/**
 * Software Factory is opt-in: daemon services skip all store polling unless a
 * workstream directory exists locally. This keeps daemons from hitting the
 * backend workstream store on machines that never used the feature.
 */
export function isSoftwareFactoryConfigured(homeDir: string): boolean {
  return fs.existsSync(getWorkstreamsRootDir(homeDir));
}

/** Base-clone root: `<workstream>/repos`. */
function getWorkstreamReposDir(
  homeDir: string,
  workstreamSlug: string
): string {
  return path.join(
    getWorkstreamDir(homeDir, workstreamSlug),
    SOFTWARE_FACTORY_REPOS_SUBDIR
  );
}

/**
 * True when the creation agent cloned at least one repo into `repos/`. The
 * worker pool uses this to decide whether to hand workers a slot + worktree
 * recipe; workstreams with no clones behave exactly as before.
 */
export function workstreamHasClonedRepos(
  homeDir: string,
  workstreamSlug: string
): boolean {
  const reposDir = getWorkstreamReposDir(homeDir, workstreamSlug);
  if (!fs.existsSync(reposDir) || !fs.statSync(reposDir).isDirectory()) {
    return false;
  }
  return fs
    .readdirSync(reposDir, { withFileTypes: true })
    .some(
      (entry) =>
        entry.isDirectory() &&
        fs.existsSync(path.join(reposDir, entry.name, '.git'))
    );
}
