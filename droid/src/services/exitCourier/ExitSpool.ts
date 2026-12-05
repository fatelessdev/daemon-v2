import { randomUUID } from 'node:crypto';
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';

import { EnvironmentVariable } from '@factory/environment/constants';
import { logException, logInfo, logWarnOnce } from '@factory/logging';
import { getAuthedUser } from '@factory/runtime/auth';
import { getFactoryHome } from '@factory/runtime/cli/home';
import { getFactoryDirName } from '@factory/utils/environment';
import { assertNever, getErrorKind } from '@factory/utils/errors';
import { isTimeoutError, withTimeout } from '@factory/utils/function/timeout';

import { readRequestOrganizationId } from '@/api/BackendClient';
import { getRuntimeAuthConfig } from '@/environment';
import { withEnvironmentVariables } from '@/runtime/agent/AgentRuntimeScope';
import {
  EXIT_COURIER_COMMAND,
  EXIT_SPOOL_CLAIM_LEASE_MS,
  EXIT_SPOOL_DIR_NAME,
} from '@/services/exitCourier/constants';
import {
  ExitEnvelopeKind,
  ExitSpoolOperation,
} from '@/services/exitCourier/enums';
import {
  ExitCourierReportSchema,
  ExitEnvelopeSchema,
} from '@/services/exitCourier/schemas';
import type {
  ExitCourierReport,
  ExitEnvelope,
  ExitEnvelopeInput,
  ExitSpoolRequest,
} from '@/services/exitCourier/types';
import { spawnDetachedDroid } from '@/utils/detachedDroid';

// A spool file is `<id>.ndjson` once sealed, `<id>.<courier pid>.claimed`
// while a courier holds it, and `<id>.tmp` only while it is being written.
// `<id>.report` is a courier's report for the next session. Ids carry no
// dots, so the first dot-separated part is always the id.
const SEALED_SUFFIX = '.ndjson';
const CLAIMED_SUFFIX = '.claimed';
const TEMP_SUFFIX = '.tmp';
const REPORT_SUFFIX = '.report';

/**
 * Where sealed spools wait for a courier. Not an operational subpath: the
 * courier attaches credentials and kills processes on a spool's word, so the
 * directory sits on the sandbox deny-write floor, and a sealed whole-process
 * child hands its spool to its supervisor (see `setExitSpoolHost`).
 */
export function getExitSpoolDir(): string {
  return path.join(getFactoryHome(), getFactoryDirName(), EXIT_SPOOL_DIR_NAME);
}

/** Whether `createdAtMs` is in the past, by less than `maxAgeMs`. */
export function isWithinAge(
  createdAtMs: number,
  nowMs: number,
  maxAgeMs: number
): boolean {
  return createdAtMs <= nowMs && nowMs - createdAtMs < maxAgeMs;
}

/** Writes `content` to `<new id><suffix>`; the rename publishes it whole. */
function writeSpoolFile(suffix: string, content: string): void {
  const dir = getExitSpoolDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const id = `${Date.now()}-${process.pid}-${randomUUID().slice(0, 8)}`;
  const tempPath = path.join(dir, `${id}${TEMP_SUFFIX}`);
  writeFileSync(tempPath, content, { mode: 0o600 });
  renameSync(tempPath, path.join(dir, `${id}${suffix}`));
}

/** Writes `envelopes` as one sealed spool, which a courier never reads partially. */
export function writeSealedSpool(envelopes: readonly ExitEnvelope[]): void {
  writeSpoolFile(
    SEALED_SUFFIX,
    `${envelopes.map((envelope) => JSON.stringify(envelope)).join('\n')}\n`
  );
}

export function writeExitCourierReport(report: ExitCourierReport): void {
  writeSpoolFile(REPORT_SUFFIX, JSON.stringify(report));
}

function readSpoolDir(): { dir: string; names: string[] } {
  const dir = getExitSpoolDir();
  try {
    return { dir, names: readdirSync(dir) };
  } catch {
    return { dir, names: [] };
  }
}

/** What a courier may do with each file in the spool directory. */
export function listExitSpoolFiles(nowMs: number): {
  /** Sealed spools, and claims whose courier outlived its lease. */
  claimable: string[];
  /** Partial writes from a process that died while sealing. */
  abandoned: string[];
} {
  const { dir, names } = readSpoolDir();
  const isExpired = (file: string): boolean => {
    try {
      return nowMs - statSync(file).mtimeMs >= EXIT_SPOOL_CLAIM_LEASE_MS;
    } catch {
      return false;
    }
  };
  const claimable: string[] = [];
  const abandoned: string[] = [];
  for (const name of names) {
    const file = path.join(dir, name);
    if (name.endsWith(SEALED_SUFFIX)) {
      claimable.push(file);
    } else if (name.endsWith(CLAIMED_SUFFIX) && isExpired(file)) {
      claimable.push(file);
    } else if (name.endsWith(TEMP_SUFFIX) && isExpired(file)) {
      abandoned.push(file);
    }
  }
  return { claimable, abandoned };
}

/**
 * Takes `file` for this process. The rename is the lease: of two couriers
 * racing for one file, only the first rename succeeds. Undefined when another
 * courier got there first.
 */
export function claimExitSpool(file: string): string | undefined {
  const id = path.basename(file).split('.')[0];
  const claimed = path.join(
    path.dirname(file),
    `${id}.${process.pid}${CLAIMED_SUFFIX}`
  );
  try {
    renameSync(file, claimed);
  } catch {
    return undefined;
  }
  // A reclaimed file keeps its old mtime through the rename; the lease runs
  // from now.
  const now = new Date();
  try {
    utimesSync(claimed, now, now);
  } catch {
    // The lease then starts from the old mtime, so another courier may
    // reclaim early, which only risks a duplicate delivery.
  }
  return claimed;
}

/**
 * The envelopes of a claimed spool, and how many lines did not parse (a
 * spool from a newer or older CLI).
 */
export function readExitSpool(file: string): {
  envelopes: ExitEnvelope[];
  unparseable: number;
} {
  let content: string;
  try {
    content = readFileSync(file, 'utf8');
  } catch {
    return { envelopes: [], unparseable: 0 };
  }
  const envelopes: ExitEnvelope[] = [];
  let unparseable = 0;
  for (const line of content.split('\n')) {
    if (!line) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      unparseable += 1;
      continue;
    }
    const result = ExitEnvelopeSchema.safeParse(parsed);
    if (result.success) envelopes.push(result.data);
    else unparseable += 1;
  }
  return { envelopes, unparseable };
}

/** Removes every courier report, returning those that parse. */
function takeExitCourierReports(): ExitCourierReport[] {
  const { dir, names } = readSpoolDir();
  return names
    .filter((name) => name.endsWith(REPORT_SUFFIX))
    .flatMap((name) => {
      const file = path.join(dir, name);
      try {
        return [
          ExitCourierReportSchema.parse(JSON.parse(readFileSync(file, 'utf8'))),
        ];
      } catch {
        return [];
      } finally {
        rmSync(file, { force: true });
      }
    });
}

function spawnExitCourier(): void {
  // The courier delivers what every launch in this home queued, and a launch
  // queues Factory telemetry only while its own consent allows it, so this
  // launch's opt-out is not the courier's to apply to the others' batches.
  const env = withEnvironmentVariables(process.env, [
    [EnvironmentVariable.FACTORY_LAUNCH_TELEMETRY_OFF, undefined],
  ]);
  spawnDetachedDroid(EXIT_COURIER_COMMAND, env).once('error', (error) => {
    // The kind only: a spawn error names the executable's path.
    logWarnOnce(
      'exit-courier-spawn-failed',
      'Could not start the exit courier process',
      {
        source: 'exit-courier',
        state: 'spawn-failed',
        reason: getErrorKind(error),
      }
    );
  });
}

/**
 * Logs what earlier couriers reported and what no courier holds, so a
 * delivery regression shows up in this session's telemetry, then starts a
 * courier for the orphans.
 */
function dispatchOrphans(): void {
  for (const { unparseable, tallies } of takeExitCourierReports()) {
    if (unparseable > 0) {
      logInfo('[ExitCourier] Courier run skipped unparseable spools', {
        source: 'exit-courier',
        state: 'unparseable',
        count: unparseable,
      });
    }
    for (const { kind, outcome, count } of tallies) {
      logInfo('[ExitCourier] Courier run outcome', {
        source: 'exit-courier',
        state: kind,
        outcome,
        count,
      });
    }
  }
  const { claimable } = listExitSpoolFiles(Date.now());
  if (claimable.length === 0) return;
  logInfo('[ExitSpool] Orphaned exit spools', {
    source: 'exit-courier',
    state: 'orphaned',
    count: claimable.length,
  });
  spawnExitCourier();
}

/** Carries out `request` in this process, which can write the spool. */
export function applyExitSpoolRequest(request: ExitSpoolRequest): void {
  switch (request.operation) {
    case ExitSpoolOperation.Seal:
      writeSealedSpool(request.envelopes);
      // Telemetry waits for the next session's courier; a process still
      // running or a write the backend never acknowledged does not.
      if (
        request.envelopes.some(
          ({ kind }) =>
            kind !== ExitEnvelopeKind.Http &&
            kind !== ExitEnvelopeKind.CustomerHttp
        )
      ) {
        spawnExitCourier();
      }
      return;
    case ExitSpoolOperation.DispatchOrphans:
      dispatchOrphans();
      return;
    default:
      assertNever(request);
  }
}

const defaultExitSpoolHost = async (
  request: ExitSpoolRequest
): Promise<void> => {
  applyExitSpoolRequest(request);
};

let exitSpoolHost = defaultExitSpoolHost;

/**
 * Routes this process's spool requests to `host`: a sealed whole-process
 * child cannot write the spool, so its supervisor carries them out.
 */
export function setExitSpoolHost(
  host: (request: ExitSpoolRequest) => Promise<void>
): void {
  exitSpoolHost = host;
}

/**
 * Carries out `request` wherever this process's spool host is. Every
 * failure, a host's synchronous throw included, rejects the returned promise.
 */
export async function submitExitSpoolRequest(
  request: ExitSpoolRequest
): Promise<void> {
  await exitSpoolHost(request);
}

/**
 * How long sealing waits for the signed-in account: the read can wait on a
 * whoami request, and exit waits on the seal.
 */
const SEAL_ACCOUNT_READ_BUDGET_MS = 50;

/**
 * The organization this process's requests go out as, as the courier reads
 * it back. Null when it cannot be read, which no courier delivers under. An
 * API key's account is read within the seal's budget.
 */
async function readOrganizationId(): Promise<string | null> {
  const config = getRuntimeAuthConfig();
  try {
    return await readRequestOrganizationId(config, () =>
      withTimeout(getAuthedUser(config), SEAL_ACCOUNT_READ_BUDGET_MS)
    );
  } catch (error) {
    logWarnOnce(
      'exit-spool-organization-unreadable',
      'Could not read the active organization for the exit spool',
      { source: 'exit-courier', reason: getErrorKind(error) }
    );
    return null;
  }
}

/** The account read did not settle within the seal's budget. */
const ACCOUNT_UNSETTLED = Symbol('account-unsettled');

/** The account this process is signed into; undefined when unreadable. */
async function readUserId(): Promise<string | undefined> {
  try {
    return (await getAuthedUser(getRuntimeAuthConfig()))?.userId;
  } catch (error) {
    logWarnOnce(
      'exit-spool-account-unreadable',
      'Could not read the active account for the exit spool',
      { source: 'exit-courier', reason: getErrorKind(error) }
    );
    return undefined;
  }
}

async function readSealUserId(): Promise<
  string | undefined | typeof ACCOUNT_UNSETTLED
> {
  try {
    return await withTimeout(readUserId(), SEAL_ACCOUNT_READ_BUDGET_MS);
  } catch (error) {
    if (!isTimeoutError(error)) throw error;
    return ACCOUNT_UNSETTLED;
  }
}

/**
 * Cloud sync work handed off before its sessions were bound is sealed under
 * this process's organization, so it is bound to this process's account too:
 * replay sends a write only as the account it names. A write naming no
 * account is left out when the account read did not settle in time, since
 * it cannot be bound to the account it was written as.
 */
function bindUnboundAccount(
  envelope: ExitEnvelopeInput,
  userId: string | undefined | typeof ACCOUNT_UNSETTLED
): ExitEnvelopeInput {
  if (
    userId === undefined ||
    envelope.kind !== ExitEnvelopeKind.CloudSync ||
    envelope.organizationId !== undefined
  ) {
    return envelope;
  }
  if (userId === ACCOUNT_UNSETTLED) {
    return {
      ...envelope,
      requests: envelope.requests.filter(
        (request) => request.userId !== undefined
      ),
    };
  }
  return {
    ...envelope,
    requests: envelope.requests.map((request) =>
      request.userId === undefined ? { ...request, userId } : request
    ),
  };
}

function requestCount(envelope: ExitEnvelopeInput): number {
  return envelope.kind === ExitEnvelopeKind.CloudSync
    ? envelope.requests.length
    : 0;
}

async function sealExitEnvelopes(
  envelopes: readonly (ExitEnvelopeInput & { createdAtMs: number })[]
): Promise<void> {
  if (envelopes.length === 0) return;
  // A reap is bound to no account, and its seal cannot wait on a read: on
  // Windows a child dies with its parent.
  const [organizationId, userId] = await Promise.all([
    envelopes.every(({ kind }) => kind === ExitEnvelopeKind.Reap)
      ? null
      : readOrganizationId(),
    envelopes.some(
      (envelope) =>
        envelope.kind === ExitEnvelopeKind.CloudSync &&
        envelope.organizationId === undefined
    )
      ? readSealUserId()
      : undefined,
  ]);
  const inOrganization = envelopes.filter(
    (envelope) =>
      envelope.organizationId === undefined ||
      envelope.organizationId === organizationId
  );
  if (inOrganization.length < envelopes.length) {
    logWarnOnce(
      'exit-spool-other-organization',
      'Dropped exit work bound to another organization',
      {
        source: 'exit-courier',
        count: envelopes.length - inOrganization.length,
      }
    );
  }
  const sealed: ExitEnvelope[] = [];
  let unbindable = 0;
  let unnamed = 0;
  for (const envelope of inOrganization) {
    const bound = bindUnboundAccount(envelope, userId);
    const dropped = requestCount(envelope) - requestCount(bound);
    unbindable += dropped;
    if (dropped > 0 && requestCount(bound) === 0) continue;
    const { createdAtMs } = envelope;
    if (bound.kind !== ExitEnvelopeKind.CustomerHttp) {
      sealed.push({ ...bound, createdAtMs, organizationId });
    } else if (bound.source) {
      const { source } = bound;
      sealed.push({ ...bound, source, createdAtMs, organizationId });
    } else {
      unnamed += 1;
    }
  }
  if (unnamed > 0) {
    logWarnOnce(
      'exit-spool-source-unnamed',
      'Dropped customer telemetry whose collector came from managed settings with no named source',
      { source: 'exit-courier', count: unnamed }
    );
  }
  if (unbindable > 0) {
    logWarnOnce(
      'exit-spool-account-unsettled',
      'Dropped cloud sync writes whose account could not be read in time',
      { source: 'exit-courier', count: unbindable }
    );
  }
  if (sealed.length === 0) return;
  await submitExitSpoolRequest({
    operation: ExitSpoolOperation.Seal,
    envelopes: sealed,
  });
}

/**
 * The work an exiting process still owes (network requests, child processes
 * to end), collected so the process can exit without waiting on it. While the
 * spool is open, owners append to it instead of waiting; `dispatch` seals it
 * once for a detached courier that finishes it after this process is gone.
 */
export class ExitSpool {
  private static readonly sources = new Set<(spool: ExitSpool) => void>();

  /**
   * Runs `source` whenever a spool dispatches, so its owner hands over what
   * it still owes at the moment of exit, however far shutdown got. Returns
   * the function that unregisters it.
   */
  static addSource(source: (spool: ExitSpool) => void): () => void {
    ExitSpool.sources.add(source);
    return () => {
      ExitSpool.sources.delete(source);
    };
  }

  private readonly envelopes: (ExitEnvelopeInput & { createdAtMs: number })[] =
    [];

  private dispatched = false;

  append(envelope: ExitEnvelopeInput): void {
    // The process exits right after dispatch; nothing appended later can
    // still be delivered.
    if (this.dispatched) return;
    this.envelopes.push({ ...envelope, createdAtMs: Date.now() });
  }

  /** Seals what was appended, through the spool host. Runs once. */
  async dispatch(): Promise<void> {
    if (this.dispatched) return;
    for (const source of ExitSpool.sources) {
      try {
        source(this);
      } catch (error) {
        logException(error, '[ExitSpool] Exit spool source failed');
      }
    }
    this.dispatched = true;
    await sealExitEnvelopes(this.envelopes);
  }
}

/**
 * Hands `envelopes` to a courier now, apart from the exit spool, for work
 * that cannot wait for this process's own exit to dispatch it.
 */
export async function dispatchExitEnvelopes(
  envelopes: readonly ExitEnvelopeInput[]
): Promise<void> {
  const createdAtMs = Date.now();
  await sealExitEnvelopes(
    envelopes.map((envelope) => ({ ...envelope, createdAtMs }))
  );
}

let openSpool: ExitSpool | undefined;

/** Resets the open spool and host; source owners unregister their own sources. */
export function _resetExitSpoolForTests(): void {
  openSpool = undefined;
  exitSpoolHost = defaultExitSpoolHost;
}

/** Starts the handoff: from here on, owners spool instead of awaiting. */
export function openExitSpool(): ExitSpool {
  openSpool ??= new ExitSpool();
  return openSpool;
}

/** The open spool while this process hands off its exit work. */
export function getExitSpool(): ExitSpool | undefined {
  return openSpool;
}

/**
 * Starts a courier for work no courier holds: a spool of telemetry only, a
 * process that crashed after sealing, a courier killed mid-delivery, or a
 * courier that failed to spawn.
 */
export async function dispatchOrphanedExitSpools(): Promise<void> {
  await submitExitSpoolRequest({
    operation: ExitSpoolOperation.DispatchOrphans,
  });
}
