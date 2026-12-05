import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

import {
  CronRecordSchema,
  type CronRecord,
  type CronScope,
  type DaemonCreateCronRequestParams,
  type DaemonCronStateChangedNotificationParams,
} from '@factory/droid-sdk-core/protocol/daemon';
import { logWarn, Metrics } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { withFileLockSync } from '@factory/runtime/file-lock';
import { sanitizePathToDirectoryName } from '@factory/runtime/session-paths';
import { isRunnableCron, isUserVisibleCron } from '@factory/utils/crons';

import type { CronLifetimeFacts, CronRecordPatch } from './types';

interface CronRegistryOptions {
  cronsDir: string;
  /**
   * How long a recurring session cron lives from its creation or the user's
   * last change before it expires. Absent, session crons run until stopped.
   */
  sessionCronLifetimeMs?: number;
  onChange?: (event: DaemonCronStateChangedNotificationParams) => void;
}

interface ListCronsOptions {
  sessionId?: string;
  includeInactive?: boolean;
}

/**
 * One cron file as last read. `raw` is undefined when the file could not be
 * read; `record` is absent when the bytes did not parse as a cron.
 */
type CronFileEntry = { raw: string | undefined; record?: CronRecord };

const CRON_DAEMON_METRIC = 'daemon_cron_operation_count';

/** When a cron expires; one without a lifetime never does. */
export function cronExpiryMs(cron: CronRecord): number {
  return cron.expiresAt === undefined ? Infinity : Date.parse(cron.expiresAt);
}

/**
 * A recurring automation stands until its automation is cancelled, so no
 * session lifetime bounds it the way it bounds a forgotten loop.
 */
export function isStandingCron(cron: CronLifetimeFacts): boolean {
  return cron.schedule.recurring && cron.source === 'automation';
}

function createCronId(): string {
  return crypto.randomUUID().replace(/-/g, '').slice(0, 8);
}

function logCronOperation(
  method: string,
  labels: {
    source?: string;
    status?: string;
    type?: string;
  } = {}
): void {
  Metrics.addToCounter(CRON_DAEMON_METRIC, 1, { method, ...labels });
}

function ensureDirectory(dirPath: string): void {
  fs.mkdirSync(dirPath, { recursive: true });
  if (process.platform !== 'win32') {
    fs.chmodSync(dirPath, 0o700);
  }
}

function assertSafeCronSessionId(sessionId: string): void {
  if (
    !sessionId ||
    sessionId.includes('/') ||
    sessionId.includes('\\') ||
    sessionId.includes('..') ||
    sessionId.includes('\0')
  ) {
    throw new MetaError('Invalid cron session ID', {
      reason: 'invalid_cron_session_id',
    });
  }
}

function writeJsonFile(filePath: string, value: unknown): void {
  ensureDirectory(path.dirname(filePath));
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(value, null, 2)}\n`, 'utf-8');
  if (process.platform !== 'win32') {
    fs.chmodSync(tmpPath, 0o600);
  }
  fs.renameSync(tmpPath, filePath);
}

function normalizeCronRecord(cron: CronRecord): CronRecord {
  return {
    ...cron,
    scope: {
      ...cron.scope,
      storageDir: sanitizePathToDirectoryName(cron.scope.sessionCwd),
    },
  };
}

export class CronRegistry {
  private readonly cronsDir: string;

  private readonly sessionCronLifetimeMs: number | undefined;

  private readonly onChange?: (
    event: DaemonCronStateChangedNotificationParams
  ) => void;

  /**
   * Every cron file present on the most recent read, keyed by path. Each
   * query still reads every file, because other daemon processes write the
   * same directory and stat identity cannot prove the bytes are unchanged:
   * equal-size writes inside one timestamp tick keep mtime, and rename-based
   * writes recycle inodes. Only files whose bytes differ from the last read
   * are parsed again. An unchanged invalid file therefore reports once: it is
   * reported again only when its bytes change or it disappears and comes
   * back.
   */
  private cronFiles = new Map<string, CronFileEntry>();

  /** False when the most recent read could not open a directory or file. */
  private lastReadComplete = true;

  constructor(options: CronRegistryOptions) {
    this.cronsDir = options.cronsDir;
    this.sessionCronLifetimeMs = options.sessionCronLifetimeMs;
    this.onChange = options.onChange;
    ensureDirectory(this.cronsDir);
  }

  /**
   * When a session cron created or touched by the user now expires. A
   * one-shot ends with its only fire and a standing cron runs until it is
   * cancelled, so only the other recurring crons get a lifetime.
   */
  sessionCronExpiresAt(cron: CronLifetimeFacts): string | undefined {
    if (
      this.sessionCronLifetimeMs === undefined ||
      !cron.schedule.recurring ||
      isStandingCron(cron)
    ) {
      return undefined;
    }
    return new Date(Date.now() + this.sessionCronLifetimeMs).toISOString();
  }

  /**
   * A loop written without an expiry (by a core with no lifetime, or by an
   * older daemon) still expires here, counted from its creation, because this
   * registry's daemon is the one that fires it and keeps the computer waking.
   * A standing cron an older daemon gave a loop's lifetime loses it instead,
   * unless it already ended: an expired or cancelled cron stays ended.
   */
  private boundLifetime(cron: CronRecord): CronRecord {
    if (isStandingCron(cron)) {
      if (cron.expiresAt === undefined || !isUserVisibleCron(cron)) {
        return cron;
      }
      const { expiresAt: _lifetime, ...standing } = cron;
      return standing;
    }
    if (
      this.sessionCronLifetimeMs === undefined ||
      !cron.schedule.recurring ||
      cron.expiresAt !== undefined
    ) {
      return cron;
    }
    const expiresAt = Date.parse(cron.createdAt) + this.sessionCronLifetimeMs;
    return { ...cron, expiresAt: new Date(expiresAt).toISOString() };
  }

  createCron(params: DaemonCreateCronRequestParams): CronRecord {
    const timestamp = new Date().toISOString();
    const baseCron = {
      version: 1,
      id: createCronId(),
      status: 'active',
      source: params.source,
      schedule: {
        expression: params.schedule.expression,
        recurring: params.schedule.recurring,
        timezone: 'UTC',
      },
      stats: { fireCount: 0 },
      createdAt: timestamp,
      updatedAt: timestamp,
    } as const;
    const cron = CronRecordSchema.parse({
      ...baseCron,
      kind: 'session_prompt',
      scope: {
        ...params.scope,
        storageDir: sanitizePathToDirectoryName(params.scope.sessionCwd),
      },
      runPolicy: params.runPolicy ?? { whenSessionInactive: 'hold' },
      payload: params.payload,
      expiresAt: this.sessionCronExpiresAt(params),
    });

    this.withWriteLock(() => this.writeCron(cron));
    this.emitChange('created', [cron.id], [cron]);
    logCronOperation('create', {
      source: cron.source,
      status: cron.status,
      type: cron.kind,
    });
    return cron;
  }

  listCrons(options: ListCronsOptions = {}): CronRecord[] {
    logCronOperation('list');
    const crons = this.readAllCrons();
    return crons
      .filter((cron) => {
        if (!options.includeInactive && !isUserVisibleCron(cron)) {
          return false;
        }
        return !options.sessionId || cron.scope.sessionId === options.sessionId;
      })
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  }

  listRuntimeCrons(): CronRecord[] {
    return this.readAllCrons().filter(isRunnableCron);
  }

  /**
   * Next session boundary for the computer wake alarm, independent of loaded
   * workers. A boundary at or after the cron's expiry is not fired, so it
   * does not wake the computer either. Undefined when no boundary was found
   * but a cron directory or file could not be read: the unread file may hold
   * the alarm, so the caller must not report it as cleared.
   */
  getWakeInMs(): number | null | undefined {
    let earliest: number | undefined;
    const now = Date.now();
    for (const cron of this.listRuntimeCrons()) {
      try {
        const next = Bun.cron.parse(cron.schedule.expression);
        if (next && next.getTime() < cronExpiryMs(cron)) {
          earliest = Math.min(earliest ?? Infinity, next.getTime());
        }
      } catch (error) {
        logWarn('[Automation] Could not compute cron wake boundary', {
          externalId: cron.id,
          cause: error,
        });
      }
    }
    if (earliest === undefined) return this.lastReadComplete ? null : undefined;
    return Math.max(0, earliest - now);
  }

  /** Records an older daemon left in the retired `held` status. */
  listHeldSessionCrons(): CronRecord[] {
    return this.readAllCrons().filter((cron) => cron.status === 'held');
  }

  getCron(cronId: string, sessionId?: string): CronRecord | null {
    return (
      this.readAllCrons().find(
        (cron) =>
          cron.id === cronId &&
          (!sessionId || cron.scope.sessionId === sessionId)
      ) ?? null
    );
  }

  /**
   * Merges a patch onto the record as it is on disk under the write lock. A
   * function `change` decides the patch from that record; when it returns
   * undefined nothing is written and the result is null. It must not call
   * this registry, because the lock is not reentrant.
   */
  updateCron(
    cronId: string,
    change:
      | CronRecordPatch
      | ((current: CronRecord) => CronRecordPatch | undefined),
    sessionId?: string
  ): CronRecord | null {
    const updated = this.withWriteLock(() => {
      const cron = this.getCron(cronId, sessionId);
      if (!cron) return null;
      const patch = typeof change === 'function' ? change(cron) : change;
      if (!patch) return null;

      const updatedAt = new Date().toISOString();
      const status = patch.status ?? cron.status;
      const merged = CronRecordSchema.parse(
        normalizeCronRecord({
          ...cron,
          status,
          schedule: patch.schedule
            ? { ...cron.schedule, ...patch.schedule }
            : cron.schedule,
          stats: patch.stats ? { ...cron.stats, ...patch.stats } : cron.stats,
          payload: patch.payload ?? cron.payload,
          expiresAt: patch.expiresAt ?? cron.expiresAt,
          // Retired hold fields written by older daemons drop on the next
          // write.
          heldAt: undefined,
          holdReason: undefined,
          updatedAt,
        })
      );
      this.writeCron(merged);
      return merged;
    });
    if (!updated) return null;
    this.emitChange('updated', [updated.id], [updated]);
    logCronOperation('update', {
      source: updated.source,
      status: updated.status,
      type: updated.kind,
    });
    return updated;
  }

  deleteCron(cronId: string, sessionId?: string): boolean {
    const cancelled = this.withWriteLock(() => {
      const cron = this.getCron(cronId, sessionId);
      if (!cron) return null;
      const record = CronRecordSchema.parse(
        normalizeCronRecord({
          ...cron,
          status: 'cancelled',
          updatedAt: new Date().toISOString(),
        })
      );
      this.writeCron(record);
      return record;
    });
    if (!cancelled) return false;
    this.emitChange('deleted', [cancelled.id], [cancelled]);
    logCronOperation('delete', {
      source: cancelled.source,
      status: cancelled.status,
      type: cancelled.kind,
    });
    return true;
  }

  /**
   * Every daemon and CLI process on the machine writes this directory, so
   * each write's read and rewrite run under one cross-process lock; otherwise
   * a write decided from an older read lands over a newer one. The lock sits
   * beside the directory so the cron file walk never sees it.
   */
  private withWriteLock<T>(fn: () => T): T {
    return withFileLockSync(`${this.cronsDir}.lock`, fn, {
      waitMs: 2_000,
      // Every critical section is synchronous and takes milliseconds, and the
      // synchronous wait parks the event loop, so the wait stays short and a
      // lock older than the stale horizon is wedged even when its pid lives.
      reclaimStaleWhileAlive: true,
    });
  }

  private readAllCrons(): CronRecord[] {
    const records: CronRecord[] = [];
    const cronFiles = new Map<string, CronFileEntry>();
    let complete = true;
    if (!fs.existsSync(this.cronsDir)) {
      this.cronFiles = cronFiles;
      this.lastReadComplete = complete;
      return records;
    }

    const visit = (dirPath: string): void => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dirPath, { withFileTypes: true });
      } catch (error) {
        complete = false;
        logWarn('[Automation] Failed to read cron directory', {
          cause: error,
        });
        return;
      }

      for (const entry of entries) {
        const entryPath = path.join(dirPath, entry.name);
        if (entry.isDirectory()) {
          visit(entryPath);
          continue;
        }
        if (!entry.isFile() || !entry.name.endsWith('.json')) {
          continue;
        }
        const previous = this.cronFiles.get(entryPath);
        let raw: string | undefined;
        try {
          raw = fs.readFileSync(entryPath, 'utf-8');
          if (previous && previous.raw === raw) {
            cronFiles.set(entryPath, previous);
            if (previous.record) {
              records.push(previous.record);
            }
            continue;
          }
          const record = this.boundLifetime(
            CronRecordSchema.parse(JSON.parse(raw))
          );
          cronFiles.set(entryPath, { raw, record });
          records.push(record);
        } catch (error) {
          // Bytes that do not parse never fire; only an unread file is unknown.
          if (raw === undefined) complete = false;
          cronFiles.set(entryPath, { raw });
          if (!previous || previous.record || previous.raw !== raw) {
            logWarn('[Automation] Skipping invalid cron file', {
              cause: error,
            });
          }
        }
      }
    };

    visit(this.cronsDir);
    this.cronFiles = cronFiles;
    this.lastReadComplete = complete;
    return records;
  }

  private writeCron(cron: CronRecord): void {
    const normalized = normalizeCronRecord(cron);
    writeJsonFile(
      this.getCronPath(normalized.scope, normalized.id),
      normalized
    );
  }

  private getCronPath(scope: CronScope, cronId: string): string {
    assertSafeCronSessionId(scope.sessionId);
    return path.join(
      this.cronsDir,
      sanitizePathToDirectoryName(scope.sessionCwd),
      scope.sessionId,
      `${cronId}.json`
    );
  }

  private emitChange(
    reason: DaemonCronStateChangedNotificationParams['reason'],
    cronIds: string[],
    crons?: CronRecord[]
  ): void {
    this.onChange?.({
      reason,
      cronIds,
      ...(crons ? { crons } : {}),
    });
  }
}
