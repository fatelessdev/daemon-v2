import { join } from 'node:path';

import { ExternalImportReasonCode } from '@factory/droid-sdk-core/protocol/daemon';
import { logWarn } from '@factory/logging';
import { tryParseJson } from '@factory/utils/json';

import { isProcessAlive } from '../../../../host/src/hostProcess';
import { SourceReadRefusal } from '../../errors';
import { MAX_SIDE_FILE_BYTES } from './constants';
import { DesktopManifestFileSchema, RegistryFileSchema } from './schemas';

import type { ImporterHost, SourceRoot } from '../../types';
import type { DesktopManifest, RegistryEntry } from './types';

const PID_FILE = /^(\d+)\.json$/;
const MANIFEST_FILE = /^local_[^/]+\.json$/;

/**
 * A read of a side file or folder that may fail without failing the caller:
 * a refusal gives undefined (logged unless the path is simply missing);
 * cancellation is rethrown.
 */
export async function attemptRead<T>(work: Promise<T>): Promise<T | undefined> {
  try {
    return await work;
  } catch (error) {
    if (!(error instanceof SourceReadRefusal)) throw error;
    if (error.reason === ExternalImportReasonCode.Cancelled) throw error;
    if (error.reason !== ExternalImportReasonCode.NotFound) {
      logWarn('[ExternalImport] Claude Code side file not read', {
        reason: error.reason,
      });
    }
    return undefined;
  }
}

async function readJson(
  host: ImporterHost,
  root: SourceRoot,
  path: string
): Promise<unknown> {
  const bytes = await attemptRead(
    host.readSource.readFile(root, path, { maxBytes: MAX_SIDE_FILE_BYTES })
  );
  if (bytes === undefined) return undefined;
  const value = tryParseJson(bytes.toString('utf8'));
  if (value === undefined) {
    logWarn('[ExternalImport] Claude Code side file is not JSON', {
      reason: 'syntax_error',
    });
  }
  return value;
}

/**
 * The process registry `<root>/sessions/<pid>.json`. Only `sessionId`,
 * `cwd`, `status` and `kind` are kept; the other keys are private.
 */
export async function readRegistry(
  host: ImporterHost,
  root: SourceRoot
): Promise<RegistryEntry[]> {
  const folder = join(root.path, 'sessions');
  const names =
    (await attemptRead(host.readSource.readDir(root, folder))) ?? [];
  const entries: RegistryEntry[] = [];
  for (const name of names) {
    const pidText = PID_FILE.exec(name)?.[1];
    if (pidText === undefined) continue;
    const parsed = RegistryFileSchema.safeParse(
      await readJson(host, root, join(folder, name))
    );
    if (!parsed.success) continue;
    const pid = Number(pidText);
    const { sessionId, cwd, status, kind } = parsed.data;
    entries.push({
      pid,
      sessionId,
      ...(cwd === undefined ? {} : { cwd }),
      ...(status === undefined ? {} : { status }),
      ...(kind === undefined ? {} : { kind }),
      alive: Number.isSafeInteger(pid) && pid > 0 && isProcessAlive(pid),
    });
  }
  return entries;
}

/**
 * Claude Desktop's session manifests below each root's
 * `claude-code-sessions/<org>/<user>/local_*.json`, by `cliSessionId`.
 * Absence is normal.
 */
export async function readDesktopManifests(
  host: ImporterHost,
  roots: readonly SourceRoot[]
): Promise<Map<string, DesktopManifest>> {
  const manifests = new Map<string, DesktopManifest>();
  for (const root of roots) {
    const base = join(root.path, 'claude-code-sessions');
    for (const org of (await attemptRead(
      host.readSource.readDir(root, base)
    )) ?? []) {
      const orgFolder = join(base, org);
      for (const user of (await attemptRead(
        host.readSource.readDir(root, orgFolder)
      )) ?? []) {
        const userFolder = join(orgFolder, user);
        for (const name of (await attemptRead(
          host.readSource.readDir(root, userFolder)
        )) ?? []) {
          if (!MANIFEST_FILE.test(name)) continue;
          const parsed = DesktopManifestFileSchema.safeParse(
            await readJson(host, root, join(userFolder, name))
          );
          if (!parsed.success) continue;
          const { cliSessionId, cwd, originCwd, isArchived } = parsed.data;
          manifests.set(cliSessionId, {
            cliSessionId,
            ...(cwd === undefined ? {} : { cwd }),
            ...(originCwd === undefined ? {} : { originCwd }),
            ...(isArchived === undefined ? {} : { isArchived }),
          });
        }
      }
    }
  }
  return manifests;
}
