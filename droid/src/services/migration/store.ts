import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { logWarnOnce } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { getFactoryHome } from '@factory/runtime/cli';
import { getFactoryDirName } from '@factory/utils/environment';

import { MigrationRecordSchema } from '@/services/migration/schema';
import type { MigrationRecord } from '@/services/migration/schema';
import type { MigrationPaths } from '@/services/migration/types';
import { getBuiltinSkillDefinitions } from '@/skills/builtin/builtinSkillDefinitions';

/** Cap on an activation record read, so a corrupt file cannot balloon memory. */
const MIGRATION_RECORD_MAX_BYTES = 256 * 1024;

const recordCache = new Map<
  string,
  { fingerprint: string; record: MigrationRecord }
>();

export function getMigrationPaths(sessionId: string): MigrationPaths {
  if (!/^[A-Za-z0-9_-]+$/.test(sessionId)) {
    throw new MetaError('Invalid mission session identifier');
  }
  const directory = path.join(
    getFactoryHome(),
    getFactoryDirName(),
    'missions-m',
    sessionId
  );
  return {
    directory,
    // Dot-prefixed so file trees and searches treat it as hidden internal state.
    record: path.join(directory, '.activation.json'),
    legacyRecord: path.join(directory, 'activation.json'),
    evidence: path.join(directory, 'evidence'),
  };
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

function optionalOpenFlag(name: 'O_NOFOLLOW' | 'O_NONBLOCK'): number {
  // POSIX-only flags are absent on Windows.
  return typeof fs.constants[name] === 'number' ? fs.constants[name] : 0;
}

function readText(file: string): string | undefined {
  const maxBytes = MIGRATION_RECORD_MAX_BYTES;
  let fd: number;
  try {
    fd = fs.openSync(
      file,
      fs.constants.O_RDONLY +
        optionalOpenFlag('O_NOFOLLOW') +
        optionalOpenFlag('O_NONBLOCK')
    );
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw new MetaError('Cannot open mission record', { cause: error });
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) {
      throw new MetaError('Mission record exceeds the supported file size');
    }
    const buffer = Buffer.alloc(Math.min(stat.size + 1, maxBytes + 1));
    const size = fs.readSync(fd, buffer, 0, buffer.length, 0);
    if (size > maxBytes) {
      throw new MetaError('Mission record exceeds the supported file size');
    }
    return buffer.subarray(0, size).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function readRecordFile(
  recordPath: string,
  sessionId: string
): MigrationRecord | undefined {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(recordPath);
  } catch (error) {
    if (!isMissing(error)) {
      throw new MetaError('Cannot inspect mission activation', {
        cause: error,
      });
    }
    recordCache.delete(recordPath);
    return undefined;
  }
  if (!stat.isFile()) {
    throw new MetaError('Mission activation record must be a regular file');
  }
  // Activation can originate in another CLI process. Only stat the fixed
  // session file; reuse its parsed record until it changes.
  const fingerprint = `${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`;
  const cached = recordCache.get(recordPath);
  if (cached?.fingerprint === fingerprint) return cached.record;
  let content: unknown;
  try {
    content = JSON.parse(readText(recordPath) ?? '');
  } catch (error) {
    throw new MetaError('Invalid mission activation record', {
      cause: error,
    });
  }
  const parsed = MigrationRecordSchema.safeParse(content);
  if (!parsed.success || parsed.data.sessionId !== sessionId) {
    throw new MetaError('Invalid mission activation record');
  }
  recordCache.set(recordPath, { fingerprint, record: parsed.data });
  return parsed.data;
}

export function getMigrationRecord(
  sessionId: string
): MigrationRecord | undefined {
  const { record, legacyRecord } = getMigrationPaths(sessionId);
  return (
    readRecordFile(record, sessionId) ?? readRecordFile(legacyRecord, sessionId)
  );
}

/** The built-in migrate skill, bound to this session's mission directory. */
export function getMigrationInstructions(sessionId: string): string {
  return getBuiltinSkillDefinitions().migrate.systemPrompt.replaceAll(
    '{{MISSION_DIR}}',
    getMigrationPaths(sessionId).directory
  );
}

export function activateMigration(sessionId: string): MigrationRecord {
  const existing = getMigrationRecord(sessionId);
  if (existing) return existing;
  const paths = getMigrationPaths(sessionId);
  fs.mkdirSync(paths.evidence, { recursive: true });
  const record: MigrationRecord = {
    sessionId,
    activatedAt: new Date().toISOString(),
  };
  // Other CLI processes poll this file, so it must appear complete or not at
  // all, and a concurrent activation must not be overwritten.
  const tempPath = `${paths.record}.${process.pid}-${randomUUID()}.tmp`;
  fs.writeFileSync(tempPath, JSON.stringify(record), {
    flag: 'wx',
    mode: 0o600,
  });
  try {
    fs.linkSync(tempPath, paths.record);
  } catch (error) {
    const winner =
      error instanceof Error && 'code' in error && error.code === 'EEXIST'
        ? getMigrationRecord(sessionId)
        : undefined;
    if (!winner) throw error;
    return winner;
  } finally {
    fs.rmSync(tempPath, { force: true });
  }
  return record;
}

/**
 * Prompt assembly runs on every turn, so an unreadable or invalid record is
 * treated as inactive (with one warning) instead of failing the session.
 */
export function getActiveMigrationRecord(
  sessionId: string
): MigrationRecord | undefined {
  try {
    return getMigrationRecord(sessionId);
  } catch (error) {
    logWarnOnce(
      `migration-activation-unreadable:${sessionId}`,
      '[Mission] Ignoring unreadable activation record',
      { sessionId, cause: error }
    );
    return undefined;
  }
}
