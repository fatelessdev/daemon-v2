import { rmSync } from 'node:fs';

import treeKill from 'tree-kill';

import { logWarn } from '@factory/logging';
import { getTelemetryIngestUrl } from '@factory/logging/node';
import {
  answerIdentityFrom,
  getActiveOrganizationId,
  getAuthToken,
} from '@factory/runtime/auth';
import { loadCachedOrgTelemetrySettingsForOrganization } from '@factory/runtime/settings/org-settings-disk-cache';
import { fetch, isNonRetryableHttpStatus } from '@factory/utils/api';
import { assertNever, getErrorKind } from '@factory/utils/errors';
import { getErrorCode } from '@factory/utils/errors/errorCode';
import { sleep } from '@factory/utils/time';

import { readRequestOrganizationId } from '@/api/BackendClient';
import { getAuthHeaders } from '@/api/config';
import { getRuntimeAuthConfig } from '@/environment';
import { getCloudSyncService } from '@/services/CloudSyncService';
import { CloudSyncOperation } from '@/services/enums';
import {
  EXIT_REAP_MAX_AGE_MS,
  EXIT_SPOOL_MAX_AGE_MS,
  EXIT_SPOOL_REQUEUE_MAX_BYTES,
} from '@/services/exitCourier/constants';
import {
  ExitDeliveryOutcome,
  ExitDestination,
  ExitEnvelopeKind,
} from '@/services/exitCourier/enums';
import {
  claimExitSpool,
  isWithinAge,
  listExitSpoolFiles,
  readExitSpool,
  writeExitCourierReport,
  writeSealedSpool,
} from '@/services/exitCourier/ExitSpool';
import type {
  CloudSyncRequest,
  ExitCourierReport,
  ExitEnvelope,
} from '@/services/exitCourier/types';
import {
  getMetricsUrl,
  getTracesUrl,
  resolveCustomerSink,
  resolveFactoryCollectorEndpoint,
} from '@/telemetry/customer/CustomerOtelClient';
import { resolveProductEndpoint } from '@/telemetry/product/productMetrics';
import { getFactoryTracesUrl } from '@/telemetry/system/CliOtelTracingClient';
import { sweepWindowsProcessFamily } from '@/utils/windowsShell';

import type { WhoamiResponse } from '@factory/common/api/cli';
import type { RuntimeAuthConfig } from '@factory/runtime/auth';

type HttpEnvelope = Extract<ExitEnvelope, { kind: ExitEnvelopeKind.Http }>;
type CloudSyncEnvelope = Extract<
  ExitEnvelope,
  { kind: ExitEnvelopeKind.CloudSync }
>;
type ReapEnvelope = Extract<ExitEnvelope, { kind: ExitEnvelopeKind.Reap }>;

const RETRY_BASE_DELAY_MS = 500;
const REQUEST_TIMEOUT_MS = 10_000;
const JSON_HEADERS = { 'Content-Type': 'application/json' };

/** What this courier run did with each envelope kind, for its report. */
class DeliveryTally {
  private readonly counts = new Map<
    string,
    ExitCourierReport['tallies'][number]
  >();

  add(kind: ExitEnvelopeKind, outcome: ExitDeliveryOutcome, count = 1): void {
    if (count === 0) return;
    const key = `${kind}:${outcome}`;
    const tally = this.counts.get(key);
    if (tally) tally.count += count;
    else this.counts.set(key, { kind, outcome, count });
  }

  report(unparseable: number): ExitCourierReport {
    return { unparseable, tallies: [...this.counts.values()] };
  }
}

/**
 * Where `destination` is and what it is sent with, from this process's own
 * configuration: a spool line names no URL or credential of its own.
 * Undefined when the destination is not configured here.
 */
async function resolveDestination(
  destination: ExitDestination,
  organizationId: string | null
): Promise<{ url: string; headers: Record<string, string> } | undefined> {
  switch (destination) {
    case ExitDestination.FactoryEvents: {
      const token = await getAuthToken(getRuntimeAuthConfig());
      return {
        url: getTelemetryIngestUrl(),
        headers: token
          ? { ...JSON_HEADERS, Authorization: `Bearer ${token}` }
          : JSON_HEADERS,
      };
    }
    case ExitDestination.FactoryTraces:
      return {
        url: getFactoryTracesUrl(),
        headers: { ...JSON_HEADERS, ...(await getAuthHeaders()) },
      };
    case ExitDestination.FactoryMetrics:
      return {
        url: getMetricsUrl(resolveFactoryCollectorEndpoint()),
        headers: JSON_HEADERS,
      };
    case ExitDestination.ProductMetrics:
      return {
        url: getMetricsUrl(resolveProductEndpoint()),
        headers: JSON_HEADERS,
      };
    case ExitDestination.CustomerTraces:
    case ExitDestination.CustomerMetrics: {
      const managed =
        organizationId === null
          ? null
          : loadCachedOrgTelemetrySettingsForOrganization(organizationId);
      const sink = resolveCustomerSink(managed ?? undefined);
      if (!sink) return undefined;
      return {
        url:
          destination === ExitDestination.CustomerTraces
            ? getTracesUrl(sink.endpoint)
            : getMetricsUrl(sink.endpoint),
        headers: { ...JSON_HEADERS, ...sink.headers },
      };
    }
    default:
      return assertNever(destination);
  }
}

/**
 * Posts one envelope, retrying transient failures until `deadlineMs`. A
 * request the server rejects outright is dropped, as the live path drops it.
 */
async function deliverHttp(
  envelope: HttpEnvelope,
  deadlineMs: number
): Promise<ExitDeliveryOutcome> {
  const target = await resolveDestination(
    envelope.destination,
    envelope.organizationId
  );
  if (!target) return ExitDeliveryOutcome.Dropped;
  const body = Buffer.from(envelope.bodyBase64, 'base64');
  for (let attempt = 0; ; attempt += 1) {
    const remainingMs = deadlineMs - Date.now();
    if (remainingMs <= 0) return ExitDeliveryOutcome.Requeued;
    try {
      const response = await fetch(target.url, {
        method: 'POST',
        headers: target.headers,
        body,
        signal: AbortSignal.timeout(Math.min(REQUEST_TIMEOUT_MS, remainingMs)),
        requestType: 'external',
        throwOnHttpError: false,
      });
      if (response.ok) return ExitDeliveryOutcome.Delivered;
      if (isNonRetryableHttpStatus(response.status)) {
        return ExitDeliveryOutcome.Dropped;
      }
    } catch (error) {
      // The kind only: the URL can name a customer's collector.
      logWarn('[ExitCourier] Delivery attempt failed', {
        reason: getErrorKind(error),
        state: envelope.destination,
        attempt,
      });
    }
    const delayMs = RETRY_BASE_DELAY_MS * 2 ** attempt;
    if (Date.now() + delayMs >= deadlineMs) return ExitDeliveryOutcome.Requeued;
    await sleep(delayMs);
  }
}

function isSessionCreate({ operation }: CloudSyncRequest): boolean {
  return operation === CloudSyncOperation.SessionCreate;
}

/**
 * Every handed-off cloud sync write still worth sending, from every spool:
 * each write ages out on its own clock, and of the writes to one session's
 * state only the newest is kept, so an older write never lands after a
 * newer one. Messages are each their own write.
 */
function mergeCloudSync(
  envelopes: readonly CloudSyncEnvelope[],
  nowMs: number,
  tally: DeliveryTally
): { requests: CloudSyncRequest[]; whoami: WhoamiResponse | undefined } {
  const messages: CloudSyncRequest[] = [];
  const lanes = new Map<string, CloudSyncRequest>();
  let whoami: { createdAtMs: number; answer: WhoamiResponse } | undefined;
  for (const envelope of envelopes) {
    if (
      envelope.whoami &&
      envelope.createdAtMs >= (whoami?.createdAtMs ?? -Infinity)
    ) {
      whoami = { createdAtMs: envelope.createdAtMs, answer: envelope.whoami };
    }
    for (const request of envelope.requests) {
      if (!isWithinAge(request.createdAtMs, nowMs, EXIT_SPOOL_MAX_AGE_MS)) {
        tally.add(ExitEnvelopeKind.CloudSync, ExitDeliveryOutcome.Dropped);
        continue;
      }
      if (request.operation === CloudSyncOperation.Message) {
        messages.push(request);
        continue;
      }
      const lane = `${request.sessionId}:${request.operation}`;
      const current = lanes.get(lane);
      if (current) {
        tally.add(ExitEnvelopeKind.CloudSync, ExitDeliveryOutcome.Superseded);
      }
      if (!current || current.createdAtMs <= request.createdAtMs) {
        lanes.set(lane, request);
      }
    }
  }
  const states = [...lanes.values()];
  return {
    // Creates first: replay orders a session's writes behind a create it
    // has already started.
    requests: [
      ...states.filter(isSessionCreate),
      ...messages,
      ...states.filter((request) => !isSessionCreate(request)),
    ],
    whoami: whoami?.answer,
  };
}

interface RequeueableRequest {
  createdAtMs: number;
  bytes: number;
  request: CloudSyncRequest;
}

/** Undelivered work as one spool would hold it, with its size on disk. */
type Requeueable =
  | { createdAtMs: number; bytes: number; envelope: HttpEnvelope }
  | RequeueableRequest;

/** The newest of `items` that fit the requeue budget. */
function withinRequeueBudget(items: readonly Requeueable[]): Requeueable[] {
  const kept: Requeueable[] = [];
  let bytes = 0;
  for (const item of [...items].sort((a, b) => b.createdAtMs - a.createdAtMs)) {
    bytes += item.bytes;
    if (bytes > EXIT_SPOOL_REQUEUE_MAX_BYTES) break;
    kept.push(item);
  }
  return kept;
}

function signalsGroup({ processGroup }: ReapEnvelope): boolean {
  return processGroup && process.platform !== 'win32';
}

/** EPERM means the pid now belongs to someone else, which is never ours. */
function isRunning(envelope: ReapEnvelope): boolean {
  try {
    process.kill(signalsGroup(envelope) ? -envelope.pid : envelope.pid, 0);
    return true;
  } catch {
    return false;
  }
}

function signalTree(
  envelope: ReapEnvelope,
  signal: NodeJS.Signals
): Promise<void> {
  if (signalsGroup(envelope)) {
    try {
      process.kill(-envelope.pid, signal);
    } catch (error) {
      if (getErrorCode(error) !== 'ESRCH') {
        logWarn('[ExitCourier] Could not signal a process group', {
          signal,
          errnoCode: getErrorCode(error),
        });
      }
    }
    return Promise.resolve();
  }
  // The tree, not just its root: once the root is gone its children are
  // reparented and can no longer be found from it.
  return new Promise((resolve) => {
    treeKill(envelope.pid, signal, () => resolve());
  });
}

async function signalTreeWithGrace(envelope: ReapEnvelope): Promise<void> {
  if (!isRunning(envelope)) return;
  await signalTree(envelope, 'SIGTERM');
  await sleep(envelope.graceMs);
  if (isRunning(envelope)) await signalTree(envelope, 'SIGKILL');
}

/**
 * Windows kills are forced either way, and Windows never reparents: children
 * of a root that already died, often in a kill its owner did not live to
 * finish, still name it as their parent where a tree kill from its pid
 * cannot reach them. The family sweep adopts those created between the
 * root's start and now. Now is the only exit bound the courier has, so a
 * pid reused and released again within the reap's short life would have its
 * children adopted too: a stray command outliving its session is the worse
 * failure.
 */
async function sweepWindowsTree(envelope: ReapEnvelope): Promise<void> {
  const rootExited = !isRunning(envelope);
  await sweepWindowsProcessFamily(envelope.pid, {
    startedAtMs: envelope.startedAtMs,
    rootExited,
    rootExitedAtMs: rootExited ? Date.now() : undefined,
  });
}

/**
 * Ends each handed-off process tree as its owner would have: SIGTERM, then
 * SIGKILL once its grace has passed. A reap old enough that its pid may have
 * been reused, or stamped in the future, is dropped; a reap is never
 * requeued.
 */
async function deliverReaps(
  envelopes: readonly ReapEnvelope[],
  nowMs: number,
  tally: DeliveryTally
): Promise<void> {
  const live = envelopes.filter(({ createdAtMs }) =>
    isWithinAge(createdAtMs, nowMs, EXIT_REAP_MAX_AGE_MS)
  );
  tally.add(
    ExitEnvelopeKind.Reap,
    ExitDeliveryOutcome.Dropped,
    envelopes.length - live.length
  );
  await Promise.all(
    live.map(
      process.platform === 'win32' ? sweepWindowsTree : signalTreeWithGrace
    )
  );
  tally.add(ExitEnvelopeKind.Reap, ExitDeliveryOutcome.Delivered, live.length);
}

/**
 * The organization requests go out as; undefined when it cannot be read, as
 * when an API key's account cannot be.
 */
async function readDeliveryOrganizationId(
  config: RuntimeAuthConfig
): Promise<string | null | undefined> {
  try {
    return await readRequestOrganizationId(config);
  } catch (error) {
    logWarn('[ExitCourier] Could not read the organization to deliver under', {
      reason: getErrorKind(error),
    });
    return undefined;
  }
}

/**
 * Delivers every spool no live courier holds, until `deadlineMs`. Work
 * bound to an account (requests and cloud sync writes) is delivered only
 * under the organization it was spooled under, and held for the next
 * courier while the organization requests go out as cannot be read. What
 * the deadline leaves undelivered is sealed into a new spool for the next
 * courier; the claimed files are removed only after that, so a courier that
 * dies midway loses nothing and at worst delivers twice. The run's tallies
 * are left for the next session to log.
 */
export async function deliverExitSpools(deadlineMs: number): Promise<void> {
  const nowMs = Date.now();
  const { claimable, abandoned } = listExitSpoolFiles(nowMs);
  for (const file of abandoned) rmSync(file, { force: true });
  const claimed = claimable.flatMap((file) => claimExitSpool(file) ?? []);
  if (claimed.length === 0) return;
  const tally = new DeliveryTally();
  let unparseable = 0;
  const envelopes = claimed.flatMap((file) => {
    const spool = readExitSpool(file);
    unparseable += spool.unparseable;
    return spool.envelopes;
  });
  // Reaping needs no account, so it never waits on reading one.
  const reaping = deliverReaps(
    envelopes.filter(
      (envelope): envelope is ReapEnvelope =>
        envelope.kind === ExitEnvelopeKind.Reap
    ),
    nowMs,
    tally
  );
  // Admission goes by the organization requests go out as, which for an API
  // key is its own whatever is selected; the identity answer goes by the
  // selection, as whoami requests do.
  const config = getRuntimeAuthConfig();
  const [organizationId, selectedOrganizationId] = await Promise.all([
    readDeliveryOrganizationId(config),
    getActiveOrganizationId(config),
  ]);
  const http: HttpEnvelope[] = [];
  const cloudSync: CloudSyncEnvelope[] = [];
  const undelivered: Requeueable[] = [];
  // Work held while the organization cannot be read keeps the envelope it
  // was sealed in, and ages out and counts against the budget like the rest.
  const held = new Map<CloudSyncEnvelope, RequeueableRequest[]>();
  for (const envelope of envelopes) {
    if (
      organizationId === undefined &&
      envelope.kind !== ExitEnvelopeKind.Reap
    ) {
      if (envelope.kind === ExitEnvelopeKind.Http) {
        if (isWithinAge(envelope.createdAtMs, nowMs, EXIT_SPOOL_MAX_AGE_MS)) {
          undelivered.push({
            createdAtMs: envelope.createdAtMs,
            bytes: envelope.bodyBase64.length,
            envelope,
          });
        } else {
          tally.add(envelope.kind, ExitDeliveryOutcome.Dropped);
        }
        continue;
      }
      const items: RequeueableRequest[] = [];
      for (const request of envelope.requests) {
        if (isWithinAge(request.createdAtMs, nowMs, EXIT_SPOOL_MAX_AGE_MS)) {
          items.push({
            createdAtMs: request.createdAtMs,
            // deepcode ignore HTTPSourceWithUncheckedType: request is a CloudSyncRequest whose body is a z.string() validated when the spool is read, not HTTP input
            bytes: request.body.length,
            request,
          });
        } else {
          tally.add(envelope.kind, ExitDeliveryOutcome.Dropped);
        }
      }
      held.set(envelope, items);
      undelivered.push(...items);
      continue;
    }
    switch (envelope.kind) {
      case ExitEnvelopeKind.Http:
        if (
          envelope.organizationId === organizationId &&
          isWithinAge(envelope.createdAtMs, nowMs, EXIT_SPOOL_MAX_AGE_MS)
        ) {
          http.push(envelope);
        } else {
          tally.add(envelope.kind, ExitDeliveryOutcome.Dropped);
        }
        break;
      case ExitEnvelopeKind.CloudSync:
        if (envelope.organizationId === organizationId) {
          cloudSync.push(envelope);
        } else {
          tally.add(
            envelope.kind,
            ExitDeliveryOutcome.Dropped,
            envelope.requests.length
          );
        }
        break;
      case ExitEnvelopeKind.Reap:
        break;
      default:
        assertNever(envelope);
    }
  }
  const merged = mergeCloudSync(cloudSync, nowMs, tally);
  // Routing these writes needs the org's region and Prem host, which the
  // exiting process already resolved.
  if (merged.whoami) {
    answerIdentityFrom({
      activeOrganizationId: selectedOrganizationId ?? undefined,
      whoami: merged.whoami,
    });
  }
  const [httpResults, replayed] = await Promise.all([
    Promise.all(
      http.map(async (envelope) => ({
        envelope,
        outcome: await deliverHttp(envelope, deadlineMs),
      }))
    ),
    merged.requests.length > 0
      ? getCloudSyncService().replay(
          merged.requests,
          Math.max(0, deadlineMs - Date.now())
        )
      : { remaining: [], dropped: 0 },
    reaping,
  ]);
  for (const { envelope, outcome } of httpResults) {
    if (outcome === ExitDeliveryOutcome.Requeued) {
      undelivered.push({
        createdAtMs: envelope.createdAtMs,
        bytes: envelope.bodyBase64.length,
        envelope,
      });
    } else {
      tally.add(envelope.kind, outcome);
    }
  }
  tally.add(
    ExitEnvelopeKind.CloudSync,
    ExitDeliveryOutcome.Delivered,
    merged.requests.length - replayed.remaining.length - replayed.dropped
  );
  tally.add(
    ExitEnvelopeKind.CloudSync,
    ExitDeliveryOutcome.Dropped,
    replayed.dropped
  );
  for (const request of replayed.remaining) {
    undelivered.push({
      createdAtMs: request.createdAtMs,
      // deepcode ignore HTTPSourceWithUncheckedType: request is a CloudSyncRequest whose body is a z.string() validated when the spool is read, not HTTP input
      bytes: request.body.length,
      request,
    });
  }
  const requeued = withinRequeueBudget(undelivered);
  const requeuedSet = new Set(requeued);
  for (const item of undelivered) {
    tally.add(
      'envelope' in item ? ExitEnvelopeKind.Http : ExitEnvelopeKind.CloudSync,
      requeuedSet.has(item)
        ? ExitDeliveryOutcome.Requeued
        : ExitDeliveryOutcome.Dropped
    );
  }
  const heldItems = new Set([...held.values()].flat());
  const requeuedCloudSync = requeued.flatMap((item) =>
    'request' in item && !heldItems.has(item) ? [item.request] : []
  );
  const requeue: ExitEnvelope[] = requeued.flatMap((item) =>
    'envelope' in item ? [item.envelope] : []
  );
  for (const [envelope, items] of held) {
    const requests = items
      .filter((item) => requeuedSet.has(item))
      .map(({ request }) => request);
    if (requests.length > 0) requeue.push({ ...envelope, requests });
  }
  if (requeuedCloudSync.length > 0 && organizationId !== undefined) {
    requeue.push({
      kind: ExitEnvelopeKind.CloudSync,
      createdAtMs: nowMs,
      organizationId,
      requests: requeuedCloudSync,
      whoami: merged.whoami,
    });
  }
  if (requeue.length > 0) writeSealedSpool(requeue);
  writeExitCourierReport(tally.report(unparseable));
  for (const file of claimed) rmSync(file, { force: true });
}
