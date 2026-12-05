import { join } from 'node:path';

import { sha256Hex } from '../ids';
import { NO_ORGANIZATION_SEGMENT } from './constants';

import type { ImporterHost } from '../types';
import type { LedgerScope } from './types';
import type { ExternalImportSource } from '@factory/droid-sdk-core/protocol/daemon';

// Starts with a letter or digit, so it is never `.`, `..` or `_none`.
const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * An id as one path segment. An id that could leave its folder or collide
 * with `_none` is replaced by its SHA-256, which no safe id can equal.
 */
function pathSegment(value: string): string {
  if (SAFE_SEGMENT.test(value)) return value;
  return `_${sha256Hex(value)}`;
}

/** `~/.factory/state/external-import`. */
function externalImportStateDir(host: ImporterHost): string {
  return join(host.factoryHome(), 'state', 'external-import');
}

/** Every state file has its backup beside it. */
export function backupPathFor(storePath: string): string {
  return `${storePath}.bak`;
}

export function leasePath(host: ImporterHost): string {
  return join(externalImportStateDir(host), 'lease.json');
}

/** One ledger per organisation (`_none` when none is active) and user. */
export function ledgerPath(host: ImporterHost, scope: LedgerScope): string {
  return join(
    externalImportStateDir(host),
    'ledger',
    scope.organizationId === undefined
      ? NO_ORGANIZATION_SEGMENT
      : pathSegment(scope.organizationId),
    `${pathSegment(scope.userId)}.json`
  );
}

export function jobsDir(host: ImporterHost): string {
  return join(externalImportStateDir(host), 'jobs');
}

export function jobFilePath(host: ImporterHost, importId: string): string {
  return join(jobsDir(host), `${pathSegment(importId)}.json`);
}

export function journalPath(host: ImporterHost, importId: string): string {
  return join(jobsDir(host), `${pathSegment(importId)}.journal.jsonl`);
}

/** Setup written by one run; never pruned. */
export function manifestPath(host: ImporterHost, importId: string): string {
  return join(
    externalImportStateDir(host),
    'manifests',
    `${pathSegment(importId)}.json`
  );
}

export function scanCachePath(
  host: ImporterHost,
  source: ExternalImportSource
): string {
  return join(
    externalImportStateDir(host),
    'scan-cache',
    `${pathSegment(source)}.json`
  );
}
