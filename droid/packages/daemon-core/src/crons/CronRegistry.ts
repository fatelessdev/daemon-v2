import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

import {
  CronRecordSchema,
  type CronRecord,
  type CronScope,
  type CronStatus,
  type DaemonCreateCronRequestParams,
  type DaemonCronStateChangedNotificationParams,
} from '@factory/droid-sdk-core/protocol/daemon';
import { logWarn, Metrics } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { sanitizePathToDirectoryName } from '@factory/runtime/session-paths';

interface CronRegistryOptions {
  cronsDir: string;
  onChange?: (event: DaemonCronStateChangedNotificationParams) => void;
}

interface ListCronsOptions {
  sessionId?: string;
  includeInactive?: boolean;
}

type SessionCronRecord = Extract<CronRecord, { kind: 'session_prompt' }>;
type RootCronRecord = Extract<CronRecord, { kind: 'root_prompt' }>;
type CronRecordPatch = {
  status?: CronStatus;
  schedule?: CronRecord['schedule'];
  stats?: CronRecord['stats'];
  payload?: CronRecord['payload'];
};

/**
 * One cron file as last read. `raw` is undefined when the file could not be
 * read; `record` is absent when the bytes did not parse as a cron.
 */
type CronFileEntry = { raw: string | undefined; record?: CronRecord };

function isSessionPromptPayload(
  payload: CronRecord['payload'] | undefined
): payload is SessionCronRecord['payload'] {
  return payload?.target.type === 'same_session';
}

function isRootPromptPayload(
  payload: CronRecord['payload'] | undefined
): payload is RootCronRecord['payload'] {
  return payload?.target.type === 'new_session';
}

const RUNTIME_STATUSES = new Set<CronStatus>(['active', 'running']);
const INACTIVE_STATUSES = new Set<CronStatus>(['cancelled', 'expired']);
const CRON_DAEMON_METRIC = 'daemon_cron_operation_count';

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
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(value, null, 2)}\n`, 'utf-8');
  if (process.platform !== 'win32') {
    fs.chmodSync(tmpPath, 0o600);
  }
  fs.renameSync(tmpPath, filePath);
}

function normalizeCronRecord(cron: CronRecord): CronRecord {
  if (cron.kind === 'root_prompt') {
    return cron;
  }

  return {
    ...cron,
    scope: {
      ...cron.scope,
      storageDir: sanitizePathToDirectoryName(cron.scope.sessionCwd),
    },
  };
}

function getSessionPromptPayload(
  cron: SessionCronRecord,
  patch: CronRecordPatch
): SessionCronRecord['payload'] {
  return isSessionPromptPayload(patch.payload) ? patch.payload : cron.payload;
}

function getRootPromptPayload(
  cron: RootCronRecord,
  patch: CronRecordPatch
): RootCronRecord['payload'] {
  return isRootPromptPayload(patch.payload) ? patch.payload : cron.payload;
}

export class CronRegistry {
  private readonly cronsDir: string;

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

  constructor(options: CronRegistryOptions) {
    this.cronsDir = options.cronsDir;
    this.onChange = options.onChange;
    ensureDirectory(this.cronsDir);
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
    const cron =
      params.kind === 'root_prompt'
        ? CronRecordSchema.parse({
            ...baseCron,
            kind: 'root_prompt',
            scope: params.scope,
            runPolicy: params.runPolicy ?? {
              whenSessionInactive: 'run_in_background',
            },
            payload: params.payload,
          })
        : CronRecordSchema.parse({
            ...baseCron,
            kind: 'session_prompt',
            scope: {
              ...params.scope,
              storageDir: sanitizePathToDirectoryName(params.scope.sessionCwd),
            },
            runPolicy: params.runPolicy ?? { whenSessionInactive: 'hold' },
            payload: params.payload,
          });

    this.writeCron(cron);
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
        if (!options.includeInactive && INACTIVE_STATUSES.has(cron.status)) {
          return false;
        }
        if (options.sessionId) {
          return (
            cron.scope.type === 'session' &&
            cron.scope.sessionId === options.sessionId
          );
        }
        return true;
      })
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  }

  listRuntimeCrons(): CronRecord[] {
    return this.readAllCrons().filter((cron) =>
      RUNTIME_STATUSES.has(cron.status)
    );
  }

  /** Records an older daemon left in the retired `held` status. */
  listHeldSessionCrons(): CronRecord[] {
    return this.readAllCrons().filter(
      (cron) => cron.status === 'held' && cron.scope.type === 'session'
    );
  }

  getCron(cronId: string, sessionId?: string): CronRecord | null {
    return (
      this.readAllCrons().find((cron) => {
        if (cron.id !== cronId) return false;
        if (!sessionId) return true;
        return (
          cron.scope.type === 'session' && cron.scope.sessionId === sessionId
        );
      }) ?? null
    );
  }

  updateCron(
    cronId: string,
    patch: CronRecordPatch,
    sessionId?: string
  ): CronRecord | null {
    const cron = this.getCron(cronId, sessionId);
    if (!cron) return null;

    const updatedAt = new Date().toISOString();
    const status = patch.status ?? cron.status;
    const updated = CronRecordSchema.parse(
      cron.kind === 'root_prompt'
        ? {
            ...cron,
            status,
            schedule: patch.schedule
              ? { ...cron.schedule, ...patch.schedule }
              : cron.schedule,
            stats: patch.stats ? { ...cron.stats, ...patch.stats } : cron.stats,
            payload: getRootPromptPayload(cron, patch),
            updatedAt,
          }
        : normalizeCronRecord({
            ...cron,
            status,
            schedule: patch.schedule
              ? { ...cron.schedule, ...patch.schedule }
              : cron.schedule,
            stats: patch.stats ? { ...cron.stats, ...patch.stats } : cron.stats,
            payload: getSessionPromptPayload(cron, patch),
            // Retired hold fields written by older daemons drop on the next
            // write.
            heldAt: undefined,
            holdReason: undefined,
            updatedAt,
          })
    );
    this.writeCron(updated);
    this.emitChange('updated', [updated.id], [updated]);
    logCronOperation('update', {
      source: updated.source,
      status: updated.status,
      type: updated.kind,
    });
    return updated;
  }

  deleteCron(cronId: string, sessionId?: string): boolean {
    const cron = this.getCron(cronId, sessionId);
    if (!cron) return false;

    const cancelled = CronRecordSchema.parse(
      normalizeCronRecord({
        ...cron,
        status: 'cancelled',
        updatedAt: new Date().toISOString(),
      })
    );
    this.writeCron(cancelled);
    this.emitChange('deleted', [cancelled.id], [cancelled]);
    logCronOperation('delete', {
      source: cancelled.source,
      status: cancelled.status,
      type: cancelled.kind,
    });
    return true;
  }

  private readAllCrons(): CronRecord[] {
    const records: CronRecord[] = [];
    const cronFiles = new Map<string, CronFileEntry>();
    if (!fs.existsSync(this.cronsDir)) {
      this.cronFiles = cronFiles;
      return records;
    }

    const visit = (dirPath: string): void => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dirPath, { withFileTypes: true });
      } catch (error) {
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
          const record = CronRecordSchema.parse(JSON.parse(raw));
          cronFiles.set(entryPath, { raw, record });
          records.push(record);
        } catch (error) {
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
    if (scope.type === 'root') {
      return path.join(this.cronsDir, 'root', `${cronId}.json`);
    }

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
