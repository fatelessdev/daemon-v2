import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';

import {
  ExternalImportReasonCode,
  ExternalImportRootKind,
  type ExternalImportSource,
} from '@factory/droid-sdk-core/protocol/daemon';
import { logWarn } from '@factory/logging';
import {
  getErrorCode,
  isMissingPathError,
} from '@factory/utils/errors/errorCode';
import { tryParseJson } from '@factory/utils/json';

import { SourceReadRefusal, TestRootOverrideInvalid } from '../errors';
import { ROOT_PROBE_TIMEOUT_MS, TEST_ROOTS_ENV_VAR } from './constants';
import { errnoReason } from './read-fs';
import { TestRootOverrideSchema } from './schemas';

import type { ImporterHost, SourceRoot } from '../types';
import type { SourceReadRefusalReason } from './types';

interface RootRequest {
  source: ExternalImportSource;
  path: string;
  kind: ExternalImportRootKind;
}

type RootAttempt = SourceRoot | { refused: SourceReadRefusalReason };

const WINDOWS_NETWORK_OR_DEVICE = /^[\\/]{2}/;

/**
 * A Windows UNC or device path (`\\host\share`, `//host/share`, `\\?\`,
 * `\\.\`). Looking one up can open an SMB connection and send the user's
 * Windows credentials to whatever host a source file names.
 */
export function isWindowsNetworkPath(path: string): boolean {
  return process.platform === 'win32' && WINDOWS_NETWORK_OR_DEVICE.test(path);
}

async function probeRoot(
  { source, kind }: RootRequest,
  given: string
): Promise<RootAttempt> {
  try {
    const realPath = await realpath(given);
    if (!(await stat(realPath)).isDirectory()) {
      return { refused: ExternalImportReasonCode.NotFound };
    }
    return { source, path: given, realPath, kind };
  } catch (error) {
    if (!isMissingPathError(error)) {
      logWarn('[ExternalImport] Source root could not be resolved', {
        reason: getErrorCode(error) ?? 'unknown',
      });
    }
    return { refused: errnoReason(error) };
  }
}

/**
 * A root that does not answer in time (a stopped WSL distribution, a
 * network mount) is refused as timed out; its probe is abandoned, not
 * awaited.
 */
async function attemptRoot(request: RootRequest): Promise<RootAttempt> {
  if (!isAbsolute(request.path)) {
    return { refused: ExternalImportReasonCode.NotFound };
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<RootAttempt>((resolveExpired) => {
    timer = setTimeout(() => {
      logWarn('[ExternalImport] Source root did not answer in time', {
        reason: ExternalImportReasonCode.TimedOut,
      });
      resolveExpired({ refused: ExternalImportReasonCode.TimedOut });
    }, ROOT_PROBE_TIMEOUT_MS);
  });
  try {
    return await Promise.race([
      probeRoot(request, resolve(request.path)),
      expired,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Resolves root folders together, and keeps them in the order asked. A
 * missing one is dropped; when none resolves and one could not be reached (a
 * folder above it is not searchable, or it did not answer in time), the
 * source is refused with that reason instead of being reported as not
 * installed.
 */
async function resolveRoots(
  requests: readonly RootRequest[],
  dedupe: boolean
): Promise<SourceRoot[]> {
  const roots: SourceRoot[] = [];
  let refused: SourceReadRefusalReason | undefined;
  for (const root of await Promise.all(requests.map(attemptRoot))) {
    if ('refused' in root) {
      if (root.refused !== ExternalImportReasonCode.NotFound) {
        refused ??= root.refused;
      }
    } else if (
      !dedupe ||
      !roots.some((known) => known.realPath === root.realPath)
    ) {
      roots.push(root);
    }
  }
  if (roots.length === 0 && refused !== undefined) {
    throw new SourceReadRefusal(refused);
  }
  return roots;
}

/**
 * Resolves a root folder before anything below it is read. Returns
 * undefined when the folder is missing, is not a folder or cannot be
 * reached.
 */
export async function resolveSourceRoot(
  request: RootRequest
): Promise<SourceRoot | undefined> {
  const root = await attemptRoot(request);
  return 'refused' in root ? undefined : root;
}

/**
 * Resolves root folders, dropping missing ones; of several that are the
 * same folder, the first asked for is kept.
 */
export async function resolveDedupedRoots(
  source: ExternalImportSource,
  entries: readonly { path: string; kind: ExternalImportRootKind }[]
): Promise<SourceRoot[]> {
  return resolveRoots(
    entries.map(({ path, kind }) => ({ source, path, kind })),
    true
  );
}

/**
 * The roots the test override names for one source, or undefined when the
 * override is not set. When it is set, an adapter reads those roots only and
 * never the real home, and a source it does not name has none. The override
 * is a JSON object of source to a list of folders, such as
 * `{"claude-code":["/tmp/claude"]}`; any other value throws
 * `TestRootOverrideInvalid`. The default host hides the variable in release
 * builds.
 */
export function testRootOverride(
  host: ImporterHost,
  source: ExternalImportSource
): string[] | undefined {
  const raw = host.env(TEST_ROOTS_ENV_VAR);
  if (raw === undefined || raw === '') return undefined;
  const override = TestRootOverrideSchema.safeParse(tryParseJson(raw));
  if (!override.success) throw new TestRootOverrideInvalid();
  return override.data[source] ?? [];
}

/** Resolves the override roots of a source, in order, dropping missing ones. */
export async function resolveTestRoots(
  source: ExternalImportSource,
  paths: readonly string[]
): Promise<SourceRoot[]> {
  return resolveRoots(
    paths.map((path) => ({
      source,
      path,
      kind: ExternalImportRootKind.TestOverride,
    })),
    false
  );
}
