import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { MetaError } from '@factory/logging/errors';
import { getFactoryDirName } from '@factory/utils/environment';
import { getErrorCode } from '@factory/utils/errors/errorCode';
import { WORKSTREAM_SHARED_FOLDER_DIR_NAMES } from '@factory/utils/session';

import { getFactoryHomeOverride } from '../environment';

import type {
  FactoryHomeOperationalSubpath,
  WorkstreamSharedFolder,
  WorkstreamSharedFolderQuery,
} from './types';

export {
  FACTORY_HOME_OPERATIONAL_SUBPATHS,
  SESSION_HOSTS_SUBPATH,
} from './constants';
export type {
  FactoryHomeOperationalSubpath,
  WorkstreamSharedFolder,
} from './types';

/**
 * Returns the Factory home directory with the configured test/runtime
 * override applied.
 *
 * Use for local Factory paths that must honor `FACTORY_HOME_OVERRIDE`.
 */
export function getFactoryHome(): string {
  return getFactoryHomeOverride() || homedir();
}

/** Absolute path under one of the always-writable operational roots. */
export function getFactoryHomeOperationalPath(
  subpath: FactoryHomeOperationalSubpath,
  ...segments: string[]
): string {
  return join(getFactoryHome(), getFactoryDirName(), subpath, ...segments);
}

/**
 * Where workstream sessions save their outcome evidence, one folder per
 * session: outside every repository, so nothing commits it, and an
 * operational root, so the sandbox lets the session write there.
 */
export function getFactoryEvidenceDir(): string {
  return getFactoryHomeOperationalPath('evidence');
}

/**
 * The shared folder of a workstream whose organization keeps shared folders
 * off Prem: a plain directory on the orchestrator's machine, named after the
 * orchestrator's session id. Every agent runs on that machine.
 */
export function getWorkstreamSharedFolderPath(
  orchestratorSessionId: string
): string {
  // The id becomes a directory name, so it must not reach outside the root.
  if (!/^[A-Za-z0-9-]+$/.test(orchestratorSessionId)) {
    throw new MetaError('Invalid workstream orchestrator session id');
  }
  return getFactoryHomeOperationalPath(
    WORKSTREAM_SHARED_FOLDER_DIR_NAMES.workstreams,
    orchestratorSessionId,
    WORKSTREAM_SHARED_FOLDER_DIR_NAMES.sharedFolder
  );
}

/**
 * {@link resolveWorkstreamSharedFolder} for callers that can't wait, such as
 * the shared folder notice built for each request.
 */
export function resolveWorkstreamSharedFolderSync({
  orchestratorSessionId,
  spaceId,
}: WorkstreamSharedFolderQuery): WorkstreamSharedFolder {
  if (spaceId) return { kind: 'prem', spaceId };
  const path = getWorkstreamSharedFolderPath(orchestratorSessionId);
  try {
    // Bun throws ENOTDIR even with throwIfNoEntry: false, so errors are
    // classified here instead.
    return statSync(path).isDirectory()
      ? { kind: 'local', path }
      : { kind: 'none' };
  } catch (error) {
    // A missing directory means the folder isn't set up yet.
    const code = getErrorCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') return { kind: 'none' };
    throw error;
  }
}

/**
 * Where a workstream's shared folder lives, as seen from the orchestrator's
 * machine. A Prem space recorded on the orchestrator's tag wins; otherwise
 * the local directory, once the orchestrator's first turn created it.
 */
export async function resolveWorkstreamSharedFolder(
  query: WorkstreamSharedFolderQuery
): Promise<WorkstreamSharedFolder> {
  return resolveWorkstreamSharedFolderSync(query);
}
