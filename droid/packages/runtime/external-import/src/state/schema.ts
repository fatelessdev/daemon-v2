import { z } from 'zod';

import {
  ExternalImportFidelity,
  ExternalImportItemKind,
  ExternalImportItemStage,
  ExternalImportItemState,
  ExternalImportReasonCode,
  ExternalImportSessionClass,
  ExternalImportSessionFlag,
  ExternalImportSessionGroup,
  ExternalImportSource,
  ExternalImportSourceState,
  type ExternalImportJobState,
} from '@factory/droid-sdk-core/protocol/daemon';
import { isRecord } from '@factory/utils/json';

import {
  CloudRecordState,
  LedgerEntryState,
  SessionLinkRelation,
} from '../enums';
import { parseSessionKey } from '../ids';
import {
  STATE_FILE_VERSION,
  UNREAD_JOB_SELECTION,
  UNREAD_LEDGER_ENTRIES,
  UNREAD_SOURCE_PROGRESS,
} from './constants';

import type {
  ItemResult,
  JobSourceProgress,
  LedgerEntry,
  SessionFacts,
  SessionKey,
  SessionLink,
  SessionRef,
  Sighting,
  SourceFingerprint,
} from '../types';
import type {
  JobFile,
  JobItem,
  JournalLine,
  LeaseFile,
  LedgerFile,
  ScanCacheEntry,
  UnreadItem,
  UnreadJobSelection,
} from './types';

// Persisted reads: no `.strict()`, and every object passes unknown keys
// through, so a field a newer importer added at the same version survives a
// rewrite by this one. An entry of a ledger, or a result, source, filter
// source or selected session of a job, that this build cannot read is kept
// aside as it was read and written back unchanged, so one such entry never
// makes the whole file unreadable.

const SESSION_FLAGS: ReadonlySet<string> = new Set(
  Object.values(ExternalImportSessionFlag)
);
const SESSION_GROUPS: ReadonlySet<string> = new Set(
  Object.values(ExternalImportSessionGroup)
);
const ITEM_KINDS: ReadonlySet<string> = new Set(
  Object.values(ExternalImportItemKind)
);

/** A persisted key also needs a source session id. */
function isSessionKey(value: unknown): value is SessionKey {
  if (typeof value !== 'string') return false;
  const id = parseSessionKey(value)?.id;
  return id !== undefined && id !== '';
}

function isSessionFlag(value: unknown): value is ExternalImportSessionFlag {
  return typeof value === 'string' && SESSION_FLAGS.has(value);
}

function isSessionGroup(value: unknown): value is ExternalImportSessionGroup {
  return typeof value === 'string' && SESSION_GROUPS.has(value);
}

// Unread items are carried by reference from the read to the write, so a
// mark on the object itself is enough.
const unreadItems = new WeakSet<object>();

/** Whether this build can read the item; a read checked every such item whole. */
export function isKnownItem(item: JobItem): item is ItemResult {
  return ITEM_KINDS.has(item.kind) && !unreadItems.has(item);
}

const SessionKeySchema = z.custom<SessionKey>(isSessionKey);

/** A reason code this build does not know is dropped rather than failing the file. */
const ReasonSchema = z
  .nativeEnum(ExternalImportReasonCode)
  .optional()
  .catch(undefined);

/** Flags this build does not know are dropped. */
const SessionFlagsSchema = z
  .array(z.unknown())
  .transform((values) => values.filter(isSessionFlag));

/** Groups this build does not know are dropped, so their sessions stay out. */
const SessionGroupsSchema = z
  .array(z.unknown())
  .transform((values) => values.filter(isSessionGroup));

/**
 * A job state this build does not know is kept as it is. A state added later
 * is never final, so the run is never pruned or removed, and recovery leaves
 * it, and its journal, as they are for the newer importer that wrote them.
 */
const JobStateSchema = z.custom<ExternalImportJobState>(
  (value) => typeof value === 'string' && value.length > 0
);

const LossSchema = z.record(z.string(), z.number());

/** Any file with a numeric `version`, read before its own schema applies. */
export const VersionedFileSchema = z
  .object({ version: z.number().int() })
  .passthrough();

const SessionLinkSchema: z.ZodType<SessionLink, z.ZodTypeDef, unknown> = z
  .object({
    relation: z.nativeEnum(SessionLinkRelation),
    key: SessionKeySchema,
    originPath: z.string().optional(),
  })
  .passthrough();

const SightingSchema: z.ZodType<Sighting, z.ZodTypeDef, unknown> = z
  .object({
    root: z.string(),
    path: z.string(),
    sizeBytes: z.number(),
    mtimeMs: z.number(),
    seenAtMs: z.number(),
    remote: z.boolean().optional(),
  })
  .passthrough();

const SourceFingerprintSchema: z.ZodType<
  SourceFingerprint,
  z.ZodTypeDef,
  unknown
> = z
  .object({
    kind: z.string(),
    value: z.string(),
    messageCount: z.number(),
    extra: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough();

const LedgerEntrySchema: z.ZodType<LedgerEntry, z.ZodTypeDef, unknown> = z
  .object({
    factorySessionId: z.string().min(1),
    state: z.nativeEnum(LedgerEntryState),
    reason: ReasonSchema,
    firstImportRunId: z.string(),
    lastImportRunId: z.string(),
    importedAtMs: z.number(),
    importerVersion: z.string(),
    fidelity: z.string(),
    sourceStore: z.string().optional(),
    readPath: z.string().optional(),
    folderSource: z.string().optional(),
    sourceProjectFolderName: z.string().optional(),
    originalCwd: z.string().optional(),
    filedUnder: z.string(),
    originator: z.string().optional(),
    inProgressMark: z.string().optional(),
    sightings: z.array(SightingSchema),
    sourceFingerprint: SourceFingerprintSchema,
    firstUserMessageSha256: z.string().optional(),
    firstKeySha256: z.string().optional(),
    aliases: z.array(z.string()).optional(),
    links: z.array(SessionLinkSchema).optional(),
    subagents: z
      .array(
        z
          .object({ path: z.string(), agentId: z.string().optional() })
          .passthrough()
      )
      .optional(),
    written: z
      .object({
        transcriptPath: z.string(),
        transcriptSha256: z.string(),
        transcriptBodySha256: z.string(),
        sidecarSha256: z.string(),
        sizeBytes: z.number(),
        mtimeMs: z.number(),
        messageCount: z.number(),
        title: z.string(),
      })
      .passthrough()
      .optional(),
    cloudRecord: z
      .object({
        state: z.nativeEnum(CloudRecordState),
        reason: z.string().optional(),
        reviveDeleted: z.boolean().optional(),
        httpStatus: z.number().optional(),
        attempts: z.number(),
        lastAttemptAtMs: z.number().optional(),
      })
      .passthrough()
      .optional(),
    owedDeletions: z
      .array(
        z
          .object({
            factorySessionId: z.string(),
            attempts: z.number(),
            lastAttemptAtMs: z.number().optional(),
          })
          .passthrough()
      )
      .optional(),
  })
  .passthrough();

const LedgerScopeSchema = z
  .object({
    userId: z.string().min(1),
    organizationId: z.string().min(1).optional(),
  })
  .passthrough();

// An entry under a key this build does not accept (such as one of a source
// added later), or one that does not match `LedgerEntrySchema`, is kept
// aside rather than failing the file or being lost at the next write.
const LedgerEntriesSchema = z
  .record(z.string(), z.unknown())
  .transform((raw) => {
    const entries: Record<SessionKey, LedgerEntry> = {};
    const unread: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(raw)) {
      const parsed = LedgerEntrySchema.safeParse(value);
      if (isSessionKey(key) && parsed.success) entries[key] = parsed.data;
      else unread[key] = value;
    }
    return { entries, unread };
  });

export const LedgerFileSchema: z.ZodType<LedgerFile, z.ZodTypeDef, unknown> = z
  .object({
    version: z.literal(STATE_FILE_VERSION),
    scope: LedgerScopeSchema,
    entries: LedgerEntriesSchema,
  })
  .passthrough()
  .transform(({ entries, ...rest }) => {
    const file: LedgerFile = { ...rest, entries: entries.entries };
    if (Object.keys(entries.unread).length > 0) {
      Reflect.set(file, UNREAD_LEDGER_ENTRIES, entries.unread);
    }
    return file;
  });

/**
 * The ledger entries this build could not read, by their raw key, as they
 * were read; `entries` and every view leave them out.
 */
export function unreadLedgerEntriesOf(
  file: LedgerFile
): Readonly<Record<string, unknown>> {
  const unread: unknown = Reflect.get(file, UNREAD_LEDGER_ENTRIES);
  return isRecord(unread) ? unread : {};
}

export const LeaseFileSchema: z.ZodType<LeaseFile, z.ZodTypeDef, unknown> = z
  .object({
    version: z.literal(STATE_FILE_VERSION),
    importId: z.string().min(1),
    // A kind a newer importer added still names a holder.
    ownerKind: z.string(),
    pid: z.number().int(),
    hostId: z.string(),
    hostname: z.string(),
    startedAtMs: z.number(),
    renewedAtMs: z.number(),
    untilMs: z.number(),
  })
  .passthrough();

const ItemResultSchema: z.ZodType<ItemResult, z.ZodTypeDef, unknown> = z
  .object({
    kind: z.nativeEnum(ExternalImportItemKind),
    source: z.nativeEnum(ExternalImportSource),
    key: SessionKeySchema,
    title: z.string().optional(),
    state: z.nativeEnum(ExternalImportItemState),
    reason: ReasonSchema,
    stage: z.nativeEnum(ExternalImportItemStage).optional(),
    factorySessionId: z.string().optional(),
    filedUnder: z.string().optional(),
    folderSource: z.string().optional(),
    loss: LossSchema.optional(),
    flags: SessionFlagsSchema.optional(),
    detail: z
      .object({
        sizeBytes: z.number().optional(),
        limitBytes: z.number().optional(),
        previousSourceId: z.string().optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

/**
 * A result that does not match `ItemResultSchema`, such as one of a kind or
 * state a newer importer added, is kept whole for the next write and marked
 * so that `isKnownItem` leaves it out.
 */
const UnreadItemSchema: z.ZodType<UnreadItem, z.ZodTypeDef, unknown> = z
  .object({ kind: z.string(), key: z.string().min(1) })
  .passthrough()
  .transform((item) => {
    unreadItems.add(item);
    return item;
  });

const JobItemSchema: z.ZodType<JobItem, z.ZodTypeDef, unknown> = z.union([
  ItemResultSchema,
  UnreadItemSchema,
]);

const SessionRefSchema: z.ZodType<SessionRef, z.ZodTypeDef, unknown> = z
  .object({
    source: z.nativeEnum(ExternalImportSource),
    sourceSessionId: z.string(),
  })
  .passthrough();

const JobSourceProgressSchema: z.ZodType<
  JobSourceProgress,
  z.ZodTypeDef,
  unknown
> = z
  .object({
    source: z.nativeEnum(ExternalImportSource),
    state: z.nativeEnum(ExternalImportSourceState),
    unavailableReason: ReasonSchema,
    sessions: z
      .object({
        total: z.number(),
        imported: z.number(),
        updated: z.number(),
        skipped: z.number(),
        failed: z.number(),
        olderThan30Days: z.number().optional(),
      })
      .passthrough(),
  })
  .passthrough();

/**
 * An array whose items this build cannot read, such as source progress or a
 * selected session of a source a newer importer added, are kept aside as
 * they were read, as ledger entries are, rather than failing the job file.
 */
function keptAside<T>(item: z.ZodType<T, z.ZodTypeDef, unknown>) {
  return z.array(z.unknown()).transform((raw) => {
    const known: T[] = [];
    const unread: unknown[] = [];
    for (const value of raw) {
      const parsed = item.safeParse(value);
      if (parsed.success) known.push(parsed.data);
      else unread.push(value);
    }
    return { known, unread };
  });
}

const ExtraRootSchema = z
  .object({
    source: z.nativeEnum(ExternalImportSource),
    path: z.string(),
  })
  .passthrough();

const JobFileObjectSchema = z
  .object({
    version: z.literal(STATE_FILE_VERSION),
    importId: z.string().min(1),
    planId: z.string().optional(),
    retryOf: z.string().optional(),
    continueOf: z.string().optional(),
    owner: z
      .object({
        kind: z.string(),
        pid: z.number().int(),
        hostId: z.string(),
        hostname: z.string(),
      })
      .passthrough(),
    scope: LedgerScopeSchema,
    createdAtMs: z.number(),
    updatedAtMs: z.number(),
    endedAtMs: z.number().optional(),
    state: JobStateSchema,
    failureReason: ReasonSchema,
    filters: z
      .object({
        sources: keptAside(z.nativeEnum(ExternalImportSource)),
        sinceMs: z.number().optional(),
        projectPath: z.string().optional(),
        extraRoots: keptAside(ExtraRootSchema).optional(),
        groups: SessionGroupsSchema,
      })
      .passthrough(),
    selection: z
      .object({ sessions: keptAside(SessionRefSchema) })
      .passthrough(),
    options: z
      .object({
        includeRemoved: z.boolean().optional(),
        replaceRewritten: z.array(SessionKeySchema).optional(),
      })
      .passthrough()
      .optional(),
    sources: keptAside(JobSourceProgressSchema),
    items: z.array(JobItemSchema),
    journalFoldedThrough: z.number().int().nonnegative(),
    remaining: z.number().optional(),
    continuationExcluded: z.array(SessionKeySchema),
  })
  .passthrough();

export const JobFileSchema: z.ZodType<JobFile, z.ZodTypeDef, unknown> =
  JobFileObjectSchema.transform(({ sources, filters, selection, ...rest }) => {
    const { sources: filterSources, extraRoots, ...otherFilters } = filters;
    const job: JobFile = {
      ...rest,
      filters: {
        ...otherFilters,
        sources: filterSources.known,
        ...(extraRoots === undefined ? {} : { extraRoots: extraRoots.known }),
      },
      selection: { ...selection, sessions: selection.sessions.known },
      sources: sources.known,
    };
    if (sources.unread.length > 0) {
      Reflect.set(job, UNREAD_SOURCE_PROGRESS, sources.unread);
    }
    const unread: UnreadJobSelection = {
      sources: filterSources.unread,
      extraRoots: extraRoots?.unread ?? [],
      sessions: selection.sessions.unread,
    };
    if (
      unread.sources.length > 0 ||
      unread.extraRoots.length > 0 ||
      unread.sessions.length > 0
    ) {
      Reflect.set(job, UNREAD_JOB_SELECTION, unread);
    }
    return job;
  });

/** Whether this build reads the job file field, as opposed to keeping it for a newer one. */
export function isJobFileField(key: string): boolean {
  return Object.hasOwn(JobFileObjectSchema.shape, key);
}

/**
 * The job's source progress this build could not read, as it was read;
 * `sources` and every view leave it out. A copy of the job made by spreading
 * it keeps it.
 */
export function unreadSourceProgressOf(job: JobFile): readonly unknown[] {
  const unread: unknown = Reflect.get(job, UNREAD_SOURCE_PROGRESS);
  return Array.isArray(unread) ? unread : [];
}

/**
 * The job's filter and selection values this build could not read, as they
 * were read; `filters`, `selection` and every view leave them out, and a
 * copy made by spreading the job keeps them. A run that has them is not
 * retried or continued by this build, which would leave them out.
 */
export function unreadJobSelectionOf(
  job: JobFile
): UnreadJobSelection | undefined {
  const unread: unknown = Reflect.get(job, UNREAD_JOB_SELECTION);
  if (!isRecord(unread)) return undefined;
  const { sources, extraRoots, sessions } = unread;
  return Array.isArray(sources) &&
    Array.isArray(extraRoots) &&
    Array.isArray(sessions)
    ? { sources, extraRoots, sessions }
    : undefined;
}

/** A copy of the job that keeps `unread` as its unread filters and selection. */
export function withUnreadJobSelection(
  job: JobFile,
  unread: UnreadJobSelection | undefined
): JobFile {
  const copy = { ...job };
  if (unread) Reflect.set(copy, UNREAD_JOB_SELECTION, unread);
  else Reflect.deleteProperty(copy, UNREAD_JOB_SELECTION);
  return copy;
}

/** A copy of the job that keeps `unread` as its unread source progress. */
export function withUnreadSourceProgress(
  job: JobFile,
  unread: readonly unknown[]
): JobFile {
  const copy = { ...job };
  if (unread.length > 0) Reflect.set(copy, UNREAD_SOURCE_PROGRESS, unread);
  else Reflect.deleteProperty(copy, UNREAD_SOURCE_PROGRESS);
  return copy;
}

const JournalLineUnion = z.discriminatedUnion('t', [
  z
    .object({
      t: z.literal('intent'),
      key: SessionKeySchema,
      factorySessionId: z.string(),
      transcriptPath: z.string(),
      sidecarPath: z.string(),
      transcriptSha256: z.string(),
      sidecarSha256: z.string(),
      tempPaths: z.array(z.string()),
      replacing: z
        .object({ transcriptSha256: z.string(), sidecarSha256: z.string() })
        .passthrough()
        .optional(),
      ledger: LedgerEntrySchema,
      item: ItemResultSchema,
    })
    .passthrough(),
  z
    .object({
      t: z.literal('result'),
      key: SessionKeySchema,
      item: JobItemSchema,
      ledger: LedgerEntrySchema.nullable().optional(),
    })
    .passthrough(),
  z
    .object({
      t: z.literal('state'),
      state: JobStateSchema,
      failureReason: ReasonSchema,
    })
    .passthrough(),
  z.object({ t: z.literal('torn') }).passthrough(),
]);

export const JournalLineSchema: z.ZodType<JournalLine, z.ZodTypeDef, unknown> =
  JournalLineUnion;

/** Whether a journal record's tag is one this build reads. */
export function isKnownJournalTag(tag: unknown): boolean {
  return typeof tag === 'string' && JournalLineUnion.optionsMap.has(tag);
}

const SessionFactsSchema: z.ZodType<SessionFacts, z.ZodTypeDef, unknown> = z
  .object({
    sourceSessionId: z.string(),
    class: z.nativeEnum(ExternalImportSessionClass),
    title: z.string().optional(),
    firstPrompt: z.string().optional(),
    cwd: z.string().optional(),
    createdAtMs: z.number().optional(),
    lastActivityAtMs: z.number().optional(),
    firstRowId: z.string().optional(),
    firstUserMessageSha256: z.string().optional(),
    fidelity: z.nativeEnum(ExternalImportFidelity),
    flags: SessionFlagsSchema,
    links: z.array(SessionLinkSchema).optional(),
    copyListing: z
      .object({ named: z.boolean(), importedAtMs: z.number().optional() })
      .passthrough()
      .optional(),
    skip: z
      .object({ reason: z.nativeEnum(ExternalImportReasonCode) })
      .passthrough()
      .optional(),
    headOnly: z.literal(true).optional(),
    sideFileValues: z.string().optional(),
  })
  .passthrough();

export const ScanCacheEntrySchema: z.ZodType<
  ScanCacheEntry,
  z.ZodTypeDef,
  unknown
> = z
  .object({
    sizeBytes: z.number(),
    mtimeMs: z.number(),
    facts: SessionFactsSchema,
  })
  .passthrough();

/** Entries are checked one at a time, so one bad entry drops only itself. */
export const ScanCacheFileSchema = z
  .object({
    version: z.literal(STATE_FILE_VERSION),
    entries: z.record(z.string(), z.unknown()),
  })
  .passthrough();
