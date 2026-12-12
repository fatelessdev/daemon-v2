import { rmSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';

import { FactoryTelemetryConsent } from '@factory/common/shared';
import { logWarn } from '@factory/logging';
import { getTelemetryIngestUrl } from '@factory/logging/node';
import {
  answerIdentityFrom,
  getActiveOrganizationId,
  getAuthToken,
} from '@factory/runtime/auth';
import { SettingsManager } from '@factory/runtime/settings';
import { fetch, isNonRetryableHttpStatus } from '@factory/utils/api';
import { assertNever, getErrorKind } from '@factory/utils/errors';
import { getErrorCode } from '@factory/utils/errors/errorCode';
import { isTimeoutError, withTimeout } from '@factory/utils/function';
import { sleep } from '@factory/utils/time';

import { readRequestOrganizationId } from '@/api/BackendClient';
import { getAuthHeaders } from '@/api/config';
import { getRuntimeAuthConfig } from '@/environment';
import { getCloudSyncService } from '@/services/CloudSyncService';
import { CloudSyncOperation, OwnedFamilyReapOutcome } from '@/services/enums';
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
import { CustomerSinkSourceSchema } from '@/services/exitCourier/schemas';
import type {
  CloudSyncRequest,
  CustomerEnvelope,
  ExitCourierReport,
  ExitEnvelope,
} from '@/services/exitCourier/types';
import {
  getFactoryTelemetryConsent,
  refreshFactoryTelemetryConsentFrom,
  waitForFactoryTelemetryConsent,
} from '@/telemetry/consent';
import {
  getMetricsUrl,
  getTracesUrl,
  resolveCustomerExportSink,
  resolveCustomerSinkSource,
  resolveFactoryCollectorEndpoint,
} from '@/telemetry/customer/CustomerOtelClient';
import { filterFactorySkillMetricBody } from '@/telemetry/customer/FactorySkillMetricExporter';
import { resolveProductEndpoint } from '@/telemetry/product/productMetrics';
import { getFactoryTracesUrl } from '@/telemetry/system/CliOtelTracingClient';
import { WindowsFamilySweepOutcome } from '@/utils/enums';
import { indexProcessTable, readProcessTable } from '@/utils/processTable';
import { endTree, reconcileFamily } from '@/utils/processTree';
import type {
  OwnedTree,
  ProcessIdentity,
  ProcessTableIndex,
} from '@/utils/types';
import { sweepWindowsProcessFamily } from '@/utils/windowsShell';

import type { WhoamiResponse } from '@factory/common/api/cli';
import type { RuntimeAuthConfig } from '@factory/runtime/auth';

type HttpEnvelope = Extract<ExitEnvelope, { kind: ExitEnvelopeKind.Http }>;
/** One HTTP POST, to a Factory collector or the customer's. */
type RequestEnvelope = HttpEnvelope | CustomerEnvelope;
type CloudSyncEnvelope = Extract<
  ExitEnvelope,
  { kind: ExitEnvelopeKind.CloudSync }
>;
type ReapEnvelope = Extract<ExitEnvelope, { kind: ExitEnvelopeKind.Reap }>;

/**
 * Every `http` line goes to one of Factory's collectors, which Factory
 * telemetry consent governs.
 */
function isFactoryTelemetry(envelope: Readonly<ExitEnvelope>): boolean {
  return envelope.kind === ExitEnvelopeKind.Http;
}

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
 */
async function resolveDestination(
  destination: HttpEnvelope['destination']
): Promise<{ url: string; headers: Record<string, string> }> {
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
    default:
      return assertNever(destination);
  }
}

/**
 * Posts one envelope, retrying transient failures until `deadlineMs`. A
 * request the server rejects outright is dropped, as the live path drops it.
 */
async function deliverHttp(
  envelope: RequestEnvelope,
  target: Awaited<ReturnType<typeof resolveDestination>>,
  deadlineMs: number
): Promise<ExitDeliveryOutcome> {
  const originalBody = Buffer.from(envelope.bodyBase64, 'base64');
  const filteredBody =
    envelope.destination === ExitDestination.FactoryMetrics
      ? filterFactorySkillMetricBody(originalBody)
      : originalBody;
  if (!filteredBody) return ExitDeliveryOutcome.Dropped;
  const body = Buffer.from(filteredBody);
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

/**
 * This process's settings manager, once it has loaded the org policy as for
 * a starting process or `deadlineMs` has passed.
 */
async function hydrateOrgPolicy(deadlineMs: number): Promise<SettingsManager> {
  const manager = SettingsManager.getInstance();
  const timeoutMs = Math.max(0, deadlineMs - Date.now());
  try {
    await withTimeout(manager.waitForOrgSettingsHydration(), timeoutMs);
  } catch (error) {
    if (!isTimeoutError(error)) throw error;
    logWarn(
      '[ExitCourier] Org policy did not load by the run deadline; telemetry waiting on it is not sent',
      { timeout: timeoutMs }
    );
  }
  return manager;
}

/**
 * Whether the org policy `manager` holds settles consent for the lines a
 * run admitted under `organizationId`: it loaded authoritatively, and its
 * source says it can be that organization's. An API answer names the
 * organization it was scoped to, which the load read after admission did,
 * so it shows a login that changed in between; a configured policy (system
 * managed file, local file, custom URL) is the process's own, whoever is
 * signed in. A policy with no named source settles nothing: it is an API
 * answer the load could not scope, which can be another organization's, a
 * signed-out process's empty policy, or a document whose path names no one
 * file. Lines admitted under no organization settle from any authoritative
 * policy.
 */
function settlesConsentFor(
  manager: SettingsManager,
  organizationId: string | null
): boolean {
  if (!manager.isOrgPolicyAuthoritative()) return false;
  if (organizationId === null) return true;
  const source = manager.getOrgAuthoritySnapshot().orgSettingsSource;
  if (source === null) return false;
  switch (source.kind) {
    case 'api':
      return source.identity.orgId === organizationId;
    case 'system-managed':
    case 'local-path':
    case 'custom-url':
      return true;
    default:
      return assertNever(source);
  }
}

/**
 * The consent lines admitted under `organizationId` go out on. `admitted`
 * is the answer admission waited for. One the startup inputs left unknown
 * is settled from the org policy `orgPolicy` loads, as a session settles
 * it, and from nothing else: a policy that did not load by the run's
 * deadline, or that cannot be that organization's, settles nothing.
 */
async function settleFactoryTelemetryConsent(
  admitted: FactoryTelemetryConsent,
  organizationId: string | null,
  orgPolicy: () => Promise<SettingsManager>
): Promise<FactoryTelemetryConsent> {
  if (admitted !== FactoryTelemetryConsent.Unknown) return admitted;
  const manager = await orgPolicy();
  // Only the policy loaded here settles consent. A refresh without one
  // re-reads the startup inputs, whose cached snapshot is confirmed for
  // whoever the process is by then. No await between this check and the
  // refresh: both read one commit.
  if (!settlesConsentFor(manager, organizationId)) return admitted;
  refreshFactoryTelemetryConsentFrom(manager);
  return getFactoryTelemetryConsent();
}

/**
 * Delivers the Factory telemetry one run admitted, all sealed under the
 * one organization admission read; admission already dropped what its
 * consent answer denies. Lines go out only once consent allows them
 * (`settleFactoryTelemetryConsent`), and are dropped once it denies them.
 * Still unknown then, they are requeued unsent: a policy that failed to
 * load, missed the deadline, or is another organization's says nothing
 * about them, so a later run that reads theirs decides. A line consent
 * allows is requeued too when where it goes cannot be resolved, as when
 * its credential cannot be read: a later run can, and the rest of this
 * one goes on.
 */
async function deliverFactoryTelemetry(
  envelopes: readonly HttpEnvelope[],
  admitted: FactoryTelemetryConsent,
  orgPolicy: () => Promise<SettingsManager>,
  deadlineMs: number
): Promise<{ envelope: HttpEnvelope; outcome: ExitDeliveryOutcome }[]> {
  const [first] = envelopes;
  if (first === undefined) return [];
  const consent = settleFactoryTelemetryConsent(
    admitted,
    first.organizationId,
    orgPolicy
  );
  return Promise.all(
    envelopes.map(async (envelope) => {
      // Each line's credential lookup starts beside the policy wait, not
      // after it, so a login that replaces the admitted one while the policy
      // loads is not the one it starts from. That is no snapshot of the
      // admitted login: a token refresh the lookup runs can still adopt a
      // replacing one. Only a line consent allows waits on its lookup, and
      // on no other line's. A lookup's failure is never the run's: a line
      // that is not sent needs no credential, and one consent allows waits
      // for a run that can read its own.
      const target = resolveDestination(envelope.destination);
      void target.catch(() => undefined);
      const settled = await consent;
      switch (settled) {
        case FactoryTelemetryConsent.Allowed:
          return {
            envelope,
            outcome: await target.then(
              (resolved) => deliverHttp(envelope, resolved, deadlineMs),
              (error: unknown) => {
                // The kind only: a failed credential read can name what it
                // read.
                logWarn(
                  '[ExitCourier] Could not resolve a Factory destination; its line is not sent',
                  { reason: getErrorKind(error), state: envelope.destination }
                );
                return ExitDeliveryOutcome.Requeued;
              }
            ),
          };
        case FactoryTelemetryConsent.Denied:
          return { envelope, outcome: ExitDeliveryOutcome.Dropped };
        case FactoryTelemetryConsent.Unknown:
          return { envelope, outcome: ExitDeliveryOutcome.Requeued };
        default:
          return assertNever(settled);
      }
    })
  );
}

/**
 * Delivers the customer telemetry one run admitted, on this process's org
 * policy as `orgPolicy` loads it for a starting process, asked for only
 * when there is some to deliver. The collector is the one
 * `resolveCustomerExportSink` answers for that policy. A line goes there
 * only when it was sealed under the source that configures it; any other
 * is dropped, as all are when there is none, counted in one warning.
 * Every line is requeued while the policy is not authoritative by
 * `deadlineMs`, and while nothing names the source of its telemetry block,
 * as an API answer to a credential whose identity cannot be read names none.
 */
async function deliverCustomerTelemetry(
  envelopes: readonly CustomerEnvelope[],
  orgPolicy: () => Promise<SettingsManager>,
  deadlineMs: number
): Promise<{ envelope: CustomerEnvelope; outcome: ExitDeliveryOutcome }[]> {
  if (envelopes.length === 0) return [];
  const manager = await orgPolicy();
  const { orgSettings, orgSettingsSource } = manager.getOrgAuthoritySnapshot();
  const telemetry = orgSettings?.general?.telemetry;
  const source = resolveCustomerSinkSource(telemetry, orgSettingsSource);
  if (!manager.isOrgPolicyAuthoritative() || !source) {
    return envelopes.map((envelope) => ({
      envelope,
      outcome: ExitDeliveryOutcome.Requeued,
    }));
  }
  const sink = resolveCustomerExportSink(telemetry);
  // A sealed source was read through this schema; this one is compared so.
  const current = CustomerSinkSourceSchema.parse(source);
  const targetOf = (envelope: CustomerEnvelope) =>
    sink && isDeepStrictEqual(envelope.source, current)
      ? {
          url:
            envelope.destination === ExitDestination.CustomerTraces
              ? getTracesUrl(sink.endpoint)
              : getMetricsUrl(sink.endpoint),
          headers: { ...JSON_HEADERS, ...sink.headers },
        }
      : undefined;
  const dropped = envelopes.filter((envelope) => !targetOf(envelope)).length;
  if (dropped > 0) {
    logWarn(
      '[ExitCourier] Dropped customer telemetry sealed under a source that configures no usable collector in this process now',
      { count: dropped }
    );
  }
  return Promise.all(
    envelopes.map(async (envelope) => {
      const target = targetOf(envelope);
      return {
        envelope,
        outcome: target
          ? await deliverHttp(envelope, target, deadlineMs)
          : ExitDeliveryOutcome.Dropped,
      };
    })
  );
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

/**
 * Undelivered work, with the envelope a cloud sync write is resealed in:
 * the one it was held in, or the one shared by the writes replay did not
 * deliver.
 */
type Requeueable =
  | { envelope: RequestEnvelope }
  | { request: CloudSyncRequest; into: CloudSyncEnvelope };

function createdAtOf(item: Requeueable): number {
  return 'envelope' in item
    ? item.envelope.createdAtMs
    : item.request.createdAtMs;
}

/** What `writeSealedSpool` writes for `envelope`: its JSON and line ending. */
function lineBytes(envelope: ExitEnvelope): number {
  return Buffer.byteLength(JSON.stringify(envelope)) + 1;
}

function isFactoryRequeueable(item: Requeueable): boolean {
  return 'envelope' in item && isFactoryTelemetry(item.envelope);
}

/**
 * What of `items` fits the requeue budget, as `writeSealedSpool` writes it.
 * Customer telemetry and cloud sync writes take the budget first, the
 * newest of them that fit; Factory telemetry fills what they leave, its
 * newest that fit. Factory telemetry can wait out most of a run on the org
 * policy and then fail to send, so it never displaces other work. An HTTP
 * envelope is charged its line. A cloud sync write is charged its JSON,
 * plus the comma before it when its envelope already holds a kept write, or
 * else the line of its envelope with no writes.
 */
function withinRequeueBudget(items: readonly Requeueable[]): Set<Requeueable> {
  const kept = new Set<Requeueable>();
  const opened = new Set<CloudSyncEnvelope>();
  let bytes = 0;
  const newestFirst = [...items].sort(
    (a, b) => createdAtOf(b) - createdAtOf(a)
  );
  for (const factory of [false, true]) {
    for (const item of newestFirst) {
      if (isFactoryRequeueable(item) !== factory) continue;
      const cost =
        'envelope' in item
          ? lineBytes(item.envelope)
          : Buffer.byteLength(JSON.stringify(item.request)) +
            (opened.has(item.into)
              ? 1
              : lineBytes({ ...item.into, requests: [] }));
      if (bytes + cost > EXIT_SPOOL_REQUEUE_MAX_BYTES) break;
      bytes += cost;
      kept.add(item);
      if (!('envelope' in item)) opened.add(item.into);
    }
  }
  return kept;
}

/** The envelopes that reseal `kept`, writes in the order `items` holds them. */
function requeueEnvelopes(
  items: readonly Requeueable[],
  kept: ReadonlySet<Requeueable>
): ExitEnvelope[] {
  const http: RequestEnvelope[] = [];
  const writes = new Map<CloudSyncEnvelope, CloudSyncRequest[]>();
  for (const item of items) {
    if (!kept.has(item)) continue;
    if ('envelope' in item) {
      http.push(item.envelope);
      continue;
    }
    const requests = writes.get(item.into) ?? [];
    requests.push(item.request);
    writes.set(item.into, requests);
  }
  return [
    ...http,
    ...[...writes].map(([into, requests]) => ({ ...into, requests })),
  ];
}

function signalsGroup({ processGroup }: ReapEnvelope): boolean {
  return processGroup && process.platform !== 'win32';
}

/** EPERM means the pid now belongs to someone else, which is never ours. */
function isPidHeld({ pid }: ReapEnvelope): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** The process table for a reap, or undefined when it cannot be read. */
async function readTableForReap(): Promise<ProcessTableIndex | undefined> {
  try {
    const rows = await readProcessTable({ memory: false });
    // A machine always has running processes: an empty read is a broken
    // reader, not one that shows every owned process gone.
    return rows.length > 0 ? indexProcessTable(rows) : undefined;
  } catch (error) {
    logWarn('[ExitCourier] Could not read the process table for a reap', {
      errnoCode: getErrorCode(error),
    });
    return undefined;
  }
}

/**
 * The tree a reap hands over: its root, or the group the root leads, and
 * the descendants its owner recorded, of which `endTree` leaves those a read
 * shows in the group to the group signal. Each read also links what runs
 * below a recorded descendant, and below a root of no group while it still
 * runs. A group's members are ended by its signal, so nothing is linked
 * directly below a root that leads one: a member its owner never recorded
 * that leaves the group after its owner is gone, and that no recorded
 * descendant started, is not ended.
 */
function treeOfEnvelope(envelope: ReapEnvelope): OwnedTree {
  const root = { pid: envelope.pid, startToken: envelope.startToken };
  const leadsGroup = signalsGroup(envelope);
  let family: ProcessIdentity[] = [...(envelope.descendants ?? [])];
  return {
    root,
    leadsGroup,
    read: async () => {
      const table = await readTableForReap();
      if (table) {
        family = Array.from(
          reconcileFamily(
            leadsGroup ? undefined : root,
            family,
            table,
            () => false
          ).values()
        );
      }
      return table;
    },
    descendants: () => family,
    spares: () => false,
    stillOwned: () => true,
  };
}

/**
 * Ends a handed-over tree as its owner would have (`endTree`). Delivered
 * once the OS has taken a signal sent to it, or when nothing of it shows
 * running. Otherwise Dropped: a tree no signal to which the OS took and
 * that does not show it has ended, as a root of no group handed over
 * without a start token while its PID answers, or one whose row cannot be
 * read.
 */
async function endHandedOverTree(
  envelope: ReapEnvelope
): Promise<ExitDeliveryOutcome.Delivered | ExitDeliveryOutcome.Dropped> {
  const { outcome, signalled } = await endTree(treeOfEnvelope(envelope), {
    graceMs: envelope.graceMs,
  });
  return signalled || outcome === OwnedFamilyReapOutcome.None
    ? ExitDeliveryOutcome.Delivered
    : ExitDeliveryOutcome.Dropped;
}

/**
 * Windows kills are forced either way, and Windows never reparents: children
 * of a root that already died, often in a kill its owner did not live to
 * finish, still name it as their parent where a tree kill from its pid
 * cannot reach them. The family sweep adopts those created between the
 * root's start and now. Now is the only exit bound the courier has, so a
 * pid reused and released again within the reap's short life would have its
 * children adopted too: a stray command outliving its session is the worse
 * failure. The courier holds no handle to the root, so a running pid may
 * already belong to someone else; the root existed when its reap was
 * written, so a holder created after that is never taken for it.
 */
async function sweepWindowsTree(envelope: ReapEnvelope): Promise<void> {
  const outcome = await sweepWindowsProcessFamily(envelope.pid, {
    startedAtMs: envelope.startedAtMs,
    rootExited: !isPidHeld(envelope),
    rootExitedAtMs: Date.now(),
    rootKnownAtMs: envelope.createdAtMs,
  });
  if (outcome !== WindowsFamilySweepOutcome.Verified) {
    logWarn('[ExitCourier] Could not verify a Windows reap', {
      pid: envelope.pid,
      outcome,
    });
  }
}

/**
 * Ends each handed-off process tree as its owner would have: SIGTERM, then
 * SIGKILL once its grace has passed, each sent only while the tree shows as
 * the one handed over. A reap too old to be worth delivering, or stamped in
 * the future, is dropped, as is one whose tree the OS takes no signal to
 * and that does not show it has ended (`endHandedOverTree`); a reap is never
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
  const outcomes = await Promise.all(
    live.map(async (envelope) => {
      if (process.platform !== 'win32') return endHandedOverTree(envelope);
      await sweepWindowsTree(envelope);
      return ExitDeliveryOutcome.Delivered;
    })
  );
  for (const outcome of outcomes) tally.add(ExitEnvelopeKind.Reap, outcome);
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
 *
 * Factory telemetry is dropped once telemetry consent is denied, on
 * customer-prem deployments, and under Airgap Mode regardless of consent. It
 * was sealed while consent allowed it, but a telemetry-only spool waits for
 * the next session's courier, so an opt-out made in between still applies. An
 * answer still unknown when the courier stops waiting is settled from the
 * org policy the courier loads: the lines go out if it allows them, are
 * dropped if it denies them, and are held for the next courier while it
 * settles nothing (`deliverFactoryTelemetry`).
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
  const factoryTelemetryOff =
    config.deployment?.kind === 'customer-prem' ||
    config.airgapEnabled === true;
  const [organizationId, selectedOrganizationId, factoryConsent] =
    await Promise.all([
      readDeliveryOrganizationId(config),
      getActiveOrganizationId(config),
      // Unknown when there is no Factory telemetry: nothing asked.
      envelopes.some(isFactoryTelemetry)
        ? waitForFactoryTelemetryConsent()
        : FactoryTelemetryConsent.Unknown,
    ]);
  const http: HttpEnvelope[] = [];
  const customer: CustomerEnvelope[] = [];
  const cloudSync: CloudSyncEnvelope[] = [];
  const undelivered: Requeueable[] = [];
  for (const envelope of envelopes) {
    // Customer-hosted (customer-prem) installs and Airgap Mode never send
    // Factory telemetry, so a sealed batch bound for any Factory destination
    // is dropped rather than replayed, whatever consent said when it was
    // sealed. Each source leg already suppresses itself on prem and under
    // Airgap Mode; this replay gate is the backstop for batches sealed before
    // that, or by an older process. The deployment kind and airgap flag are
    // read from the loaded config itself, as CustomerOtelClient does.
    if (
      (factoryConsent === FactoryTelemetryConsent.Denied ||
        factoryTelemetryOff) &&
      isFactoryTelemetry(envelope)
    ) {
      tally.add(envelope.kind, ExitDeliveryOutcome.Dropped);
      continue;
    }
    if (
      organizationId === undefined &&
      envelope.kind !== ExitEnvelopeKind.Reap
    ) {
      if (envelope.kind !== ExitEnvelopeKind.CloudSync) {
        if (isWithinAge(envelope.createdAtMs, nowMs, EXIT_SPOOL_MAX_AGE_MS)) {
          undelivered.push({ envelope });
        } else {
          tally.add(envelope.kind, ExitDeliveryOutcome.Dropped);
        }
        continue;
      }
      // Work held while the organization cannot be read keeps the envelope
      // it was sealed in, and ages out and counts against the budget like
      // the rest.
      for (const request of envelope.requests) {
        if (isWithinAge(request.createdAtMs, nowMs, EXIT_SPOOL_MAX_AGE_MS)) {
          undelivered.push({ request, into: envelope });
        } else {
          tally.add(envelope.kind, ExitDeliveryOutcome.Dropped);
        }
      }
      continue;
    }
    switch (envelope.kind) {
      case ExitEnvelopeKind.Http:
      case ExitEnvelopeKind.CustomerHttp:
        if (
          envelope.organizationId === organizationId &&
          isWithinAge(envelope.createdAtMs, nowMs, EXIT_SPOOL_MAX_AGE_MS)
        ) {
          if (envelope.kind === ExitEnvelopeKind.Http) http.push(envelope);
          else customer.push(envelope);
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
  // Both telemetry legs share one policy wait, so a run the deadline cuts
  // short reports that once.
  let orgPolicyLoad: Promise<SettingsManager> | undefined;
  const orgPolicy = () => {
    orgPolicyLoad ??= hydrateOrgPolicy(deadlineMs);
    return orgPolicyLoad;
  };
  const [httpResults, customerResults, replayed] = await Promise.all([
    deliverFactoryTelemetry(http, factoryConsent, orgPolicy, deadlineMs),
    deliverCustomerTelemetry(customer, orgPolicy, deadlineMs),
    merged.requests.length > 0
      ? getCloudSyncService().replay(
          merged.requests,
          Math.max(0, deadlineMs - Date.now())
        )
      : { remaining: [], dropped: 0 },
    reaping,
  ]);
  for (const { envelope, outcome } of [...httpResults, ...customerResults]) {
    if (outcome === ExitDeliveryOutcome.Requeued) {
      undelivered.push({ envelope });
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
  // Replay ran only under an organization that could be read.
  if (organizationId !== undefined) {
    const into: CloudSyncEnvelope = {
      kind: ExitEnvelopeKind.CloudSync,
      createdAtMs: nowMs,
      organizationId,
      requests: [],
      whoami: merged.whoami,
    };
    for (const request of replayed.remaining) {
      undelivered.push({ request, into });
    }
  }
  const requeued = withinRequeueBudget(undelivered);
  for (const item of undelivered) {
    tally.add(
      'envelope' in item ? item.envelope.kind : ExitEnvelopeKind.CloudSync,
      requeued.has(item)
        ? ExitDeliveryOutcome.Requeued
        : ExitDeliveryOutcome.Dropped
    );
  }
  if (requeued.size > 0) {
    writeSealedSpool(requeueEnvelopes(undelivered, requeued));
  }
  writeExitCourierReport(tally.report(unparseable));
  for (const file of claimed) rmSync(file, { force: true });
}
