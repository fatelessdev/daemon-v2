import * as fs from 'fs';
import * as path from 'path';

import {
  AutomationRunStatus,
  AutomationSetupState,
  AutomationStatus,
  AutomationTriggerType,
  RecordRunDeliveryRequestSchema,
} from '@factory/common/api/v0/automations';
import {
  AUTOMATION_HEARTBEAT_FILE,
  AUTOMATION_MEMORY_DIR,
  AUTOMATION_REPORTS_DIR,
  AUTOMATION_VISUAL_FILE,
  MAX_AUTOMATION_FAILURE_DETAIL_LENGTH,
  AutomationsHeartbeatSchema,
} from '@factory/common/automations';
import {
  DAEMON_SESSION_MESSAGES_MAX_PAGE_SIZE,
  LOCAL_MACHINE_ID,
} from '@factory/droid-sdk-core/protocol/daemon';
import {
  ACTIVE_ORGANIZATION_HEADER,
  AgentTurnCompletionReason,
  DroidWorkingState,
} from '@factory/droid-sdk-core/protocol/droid';
import { MessageRole } from '@factory/droid-sdk-core/protocol/sessionV2';
import { logInfo, logWarn, Metric, Metrics } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { getAuthToken, getCustomerPremOrigin } from '@factory/runtime/auth';
import { getFactoryHome } from '@factory/runtime/cli';
import {
  findSessionFilePath,
  readTurnMessageRecordsFromTail,
} from '@factory/runtime/session-paths';
import {
  isTranscriptTurnAnchor,
  readSessionTurnFromTail,
} from '@factory/runtime/session-paths/turn';
import { readSessionSettings } from '@factory/runtime/session-settings';
import {
  buildAutomationRunFailureLabels,
  buildAutomationRunLabels,
  decideVisualPolicy,
  isAutomationRunFailureReason,
  RUN_TRIGGER_CONTEXT_MAX_CHARS,
  VisualPolicyBranch,
} from '@factory/utils/automations';
import { releaseTripleOf } from '@factory/utils/daemon';
import { getFactoryDirName } from '@factory/utils/environment';
import { parseFrontmatter } from '@factory/utils/frontmatter';
import { getLatestSessionAssistantText } from '@factory/utils/session';

import { ActiveListenerLifecycleEventType } from '../droid/enums';
import { resolveCloudSessionSyncIneligibility } from '../server/handlers/cloud-session-sync';
import { readSessionMessagesPage } from '../server/handlers/session-messages-page';
import { resolveRequestAuth } from '../services/ApiClient';
import {
  describeRunRecordFailure,
  noteRunRecords,
  readAutomationState,
  recordRunOutcome,
  writeAutomationState,
} from './automation-state';
import { setDiscoveredAutomationPaused } from './control-plane';
import {
  AgentTurnRunFailureReason,
  McpRunFailureReason,
  RunReportDelivery,
  RunFailureReportMode,
  RunTranscriptReadMode,
} from './enums';
import {
  isDarkWakeCapabilitySet,
  readHostPowerCapabilities,
} from './host-power-state';
import { sha256Hex } from './memory-files';
import {
  clearOwnedHereAnswer,
  readOwnedHereAnswer,
  writeOwnedHereAnswer,
} from './ownership-state';
import {
  claimRunSessionMarker,
  clearRunSessionMarker,
  getInFlightRunSessions,
  isReportableRunSessionMarker,
  isRunSessionMarkerOwnerAlive,
  markRunSessionInterrupted,
  markRunSessionStarted,
  readRunSessionMarker,
  releaseRunSessionMarker,
} from './run-state';
import { PendingRunReportSchema } from './schemas';
import {
  clearPendingSetup,
  getPendingSetups,
  writePendingSetup,
} from './setup-state';
import {
  getResponseStatus,
  isFinalRunReportRefusal,
  isTerminalRunReportStatus,
  recordRunDeliveryToBackend,
  recordRunFailureToBackend,
  recordRunVerdictToBackend,
  syncAutomationsToBackend,
  uploadVisualToBackend,
} from './sync';
import { collectAutomationSyncContent, resolveSyncModes } from './sync-content';

import type { DroidRegistry } from '../droid/droid-registry';
import type { PendingRunReport } from './schemas';
import type {
  ActiveAutomationRun,
  AutomationDispatchFailureReason,
  AutomationVisualBaseline,
  InFlightRunSessionMarkerRecord,
  PendingSetupEvaluation,
  PendingSetupState,
  SyncResult,
  TrackedSessionInfo,
} from './types';
import type { RecordRunDeliveryRequest } from '@factory/common/api/v0/automations';
import type {
  AutomationDescriptor,
  AutomationDiscoveryResult,
  ValidAutomationDescriptor,
} from '@factory/common/automations';
import type {
  AutomationAdoption,
  AutomationSyncContent,
  AutomationSyncEntry,
  AutomationSyncTargetSession,
} from '@factory/common/backend';
import type { RuntimeAuthConfig } from '@factory/runtime/auth';

/**
 * Attributed reasons for a run session that closed with no idle-boundary
 * outcome and no recorded turn failure (AUT-2068), stamped by the close-time
 * backstop in `finalizeClosedSession` from context the daemon already holds:
 * an explicit client close/delete request, an in-progress daemon shutdown, or
 * a suspend/resume gap observed by the periodic timer.
 * `closed_before_completion` remains the residual (worker crash, OOM,
 * unknown). A hard daemon death (kill -9, power loss) never runs this
 * backstop at all; the next daemon start stamps those runs `daemon_restarted`
 * from their run session markers instead (see `reportInterruptedRuns`).
 */
type ClosedSessionFailureReason =
  | 'closed_before_completion'
  | 'daemon_restarted'
  | 'host_slept'
  | 'session_closed_by_user'
  | 'computer_paused';

type FailureReason =
  | 'workflow_failed'
  | 'workflow_start_failed'
  | AutomationDispatchFailureReason
  | 'visual_missing'
  | 'visual_unchanged'
  | 'visual_non_compliant'
  | 'invalid_session_id'
  | ClosedSessionFailureReason
  | 'no_assistant_response'
  | McpRunFailureReason
  | AgentTurnRunFailureReason;

/**
 * Vercel request ids are `<region><n>::<id>` (`pdx1::…` for the US backend,
 * a different region for `backend-eu`), so the match is on the shape rather
 * than one region's prefix.
 */
const VERCEL_REQUEST_ID_PATTERN = /\b[a-z]{3}\d::/;

/**
 * Whether an error message is the Vercel Firewall's rate-limit envelope
 * (AUT-2354). The WAF rejects over-cap IPs at the edge with its own 429
 * before the LLM proxy is reached, and its body is not Anthropic JSON — it
 * carries a Vercel-scoped request id instead of the provider's
 * `"type":"error"` envelope. That id shape alone distinguishes the edge
 * throttle from a genuine provider 429, so it can be reported as Factory
 * throttling this computer's shared egress IP rather than as a provider
 * problem.
 */
function isVercelWafRateLimitMessage(message: string | undefined): boolean {
  if (!message) return false;
  return VERCEL_REQUEST_ID_PATTERN.test(message) && message.includes('429');
}

/**
 * Map the turn-completion reason the client reported onto the run-record
 * failure reason. Passing the class through is what lets Run History, owner
 * alerts, and the warehouse tell an org usage limit, a dead BYOK credential,
 * or a prompt a `UserPromptSubmit` hook vetoed apart from a provider outage;
 * `agent_error` is only the residual for turn reasons with no mapped class.
 * `errorMessage` (the failure detail surfaced on the run) refines the
 * `ModelRateLimited` class: a body that is the Vercel WAF envelope is
 * `vercel_rate_limited`, everything else stays `provider_rate_limited`.
 */
export function classifyAgentTurnRunFailureReason(
  turnReason: string | undefined,
  errorMessage?: string
): AgentTurnRunFailureReason {
  switch (turnReason) {
    // Both producers of PromptRejected (hook veto, oversized prompt) are the
    // owner's to fix, so they share one class; the detail text tells them
    // apart (the hook's own reason vs. the daemon's no-reason fallback).
    case AgentTurnCompletionReason.PromptRejected:
      return AgentTurnRunFailureReason.PromptRejectedByHook;
    case AgentTurnCompletionReason.ModelUsageExhausted:
      return AgentTurnRunFailureReason.UsageLimitReached;
    case AgentTurnCompletionReason.ModelAuthenticationFailed:
      return AgentTurnRunFailureReason.ProviderAuthFailed;
    case AgentTurnCompletionReason.ModelRateLimited:
      return isVercelWafRateLimitMessage(errorMessage)
        ? AgentTurnRunFailureReason.VercelRateLimited
        : AgentTurnRunFailureReason.ProviderRateLimited;
    case AgentTurnCompletionReason.ModelProviderUnavailable:
      return AgentTurnRunFailureReason.ProviderError;
    case AgentTurnCompletionReason.ModelProviderUnreachable:
      return AgentTurnRunFailureReason.NetworkError;
    default:
      return AgentTurnRunFailureReason.AgentError;
  }
}

const SYNC_COOLDOWN_MS = 30_000;

/**
 * Interval for the background reconcile sync. The daemon otherwise syncs only
 * after an automation run, so without this a delete made from the web (which
 * tombstones Firestore but cannot reach this machine's files) would not be
 * cleaned up until the next run. Paired with an on-startup sync in `start()`.
 * Every running daemon posts it and the backend reconciles each automation it
 * carries, so this cadence sets most of the sync route's load. It also bounds
 * how long a web delete or platform pause takes to reach this machine, except
 * ahead of a scheduled run, which the poller syncs for early (see
 * `syncBeforeRun`); runs, and edits made through this daemon, sync on
 * their own and never wait for it.
 */
const PERIODIC_SYNC_INTERVAL_MS = 5 * 60_000;

/**
 * Longest a run a client or a relay dispatch asks for waits for a first
 * ownership answer (see `ownershipForRun`). A sync answers in seconds; past
 * this the run is refused rather than started on a copy that may be another
 * machine's.
 */
const OWNERSHIP_ANSWER_RUN_WAIT_MS = 20_000;

/**
 * Tick of the background timer. Every tick is a suspend probe (see
 * SUSPEND_GAP_THRESHOLD_MS), which has to run this often to tell a freeze
 * from timer drift; a tick syncs only once PERIODIC_SYNC_INTERVAL_MS is due.
 */
const SUSPEND_PROBE_INTERVAL_MS = 60_000;

const PENDING_RUN_REPORTS_LIMIT = 1000;
const RUN_REPORT_REPLAY_BASE_MS = 30_000;
const RUN_REPORT_REPLAY_MAX_MS = 30 * 60_000;
const DROPPED_RUN_REPORT_NOTE =
  'Not reported to Factory: too many run reports were waiting to be sent.';

function sortRunReportsOldestFirst<T extends PendingRunReport>(
  reports: T[]
): T[] {
  return reports.toSorted((a, b) => a.completedAt - b.completedAt);
}

/**
 * Keep the queue within PENDING_RUN_REPORTS_LIMIT without lengthening a
 * failure streak: the backend counts failed reports since the last delivered
 * one toward auto-pause. A delivered report goes first only when the next
 * newer report is delivered too, so the streak still resets there; failed
 * reports go next, oldest first, since losing one can undercount a streak but
 * never overcount it. Any other delivered report goes last.
 */
function capPendingRunReports(reports: PendingRunReport[]): {
  kept: PendingRunReport[];
  dropped: PendingRunReport[];
} {
  const excess = reports.length - PENDING_RUN_REPORTS_LIMIT;
  if (excess <= 0) {
    return { kept: reports, dropped: [] };
  }
  const oldestFirst = sortRunReportsOldestFirst(reports);
  const isDelivered = (report: PendingRunReport | undefined) =>
    report?.status === 'delivered';
  const isRedundantReset = (report: PendingRunReport, index: number) =>
    isDelivered(report) && isDelivered(oldestFirst[index + 1]);
  const dropIds = new Set(
    [
      ...oldestFirst.filter(isRedundantReset),
      ...oldestFirst.filter((report) => !isDelivered(report)),
      ...oldestFirst.filter(
        (report, index) =>
          isDelivered(report) && !isRedundantReset(report, index)
      ),
    ]
      .slice(0, excess)
      .map((report) => report.runId)
  );
  return {
    kept: reports.filter((report) => !dropIds.has(report.runId)),
    dropped: reports.filter((report) => dropIds.has(report.runId)),
  };
}

/**
 * Sync cadence while the org does not have the Automations product: the
 * backend's last answer withheld a record for every automation this machine
 * reported. The route cannot mint anything for such an org, so a busy
 * machine's 30-60s syncs are pure load (one org posted ~150k syncs in a
 * week). Hourly is the backstop that still picks up a whitelist change
 * without the daemon restarting.
 */
const DISABLED_ORG_SYNC_INTERVAL_MS = 60 * 60_000;

/**
 * Minimum interval between full-discovery snapshot markers. The marker is what
 * lets the backend tombstone a cloud record whose directory has been deleted
 * here, and each one costs the backend a query, while a busy machine syncs
 * every 30s. Ten minutes bounds that cost while keeping the delay between
 * deleting a folder and the record disappearing (and its alert emails
 * stopping) short. Per-process, so a daemon restart re-arms it immediately.
 */
const SNAPSHOT_MARKER_INTERVAL_MS = 10 * 60_000;

/**
 * How long an unchanged snapshot is allowed to go unsent. Re-posting an
 * identical id set cannot change the backend's outcome, so the marker is
 * normally skipped while the set is unchanged — which is what keeps the many
 * machines that have no automations at all from posting a sync every ten
 * minutes forever. This heartbeat is the backstop for the one case where an
 * unchanged set is still stale: another machine restamping a doc's `hostId`
 * onto this host after the files moved.
 */
const SNAPSHOT_HEARTBEAT_INTERVAL_MS = 60 * 60_000;

/**
 * Suspend detection (AUT-2068): the periodic timer doubles as a liveness
 * probe. A gap between consecutive probes far beyond the timer interval means
 * the process was frozen — host sleep for a local daemon, a sandbox
 * pause/stop for a cloud-computer daemon. 2x the interval plus slack keeps
 * ordinary event-loop lag and timer drift from reading as a suspend.
 */
const SUSPEND_GAP_THRESHOLD_MS = 2 * SUSPEND_PROBE_INTERVAL_MS + 30_000;

/**
 * How long after a detected resume from suspend, or after the kernel last
 * reported a dark wake, the host counts as not yet settled. macOS dark wakes
 * (Power Nap, Wi-Fi keepalive offload, USB) bring a sleeping laptop up for
 * well under a minute and put it straight back to sleep; a run dispatched
 * inside one is frozen seconds later. Nothing that starts work should do so
 * until the machine has stayed up well past that, and a lid-open wake is a
 * few minutes' delay nobody notices.
 */
const RESUME_SETTLE_MS = 150_000;

/**
 * Upper bound on how long a graceful shutdown waits for in-flight close-time
 * terminal writes (run outcome records and backend failure reports) before
 * exiting anyway. Bounds a wedged upload; the drain usually resolves in
 * milliseconds.
 */
const SHUTDOWN_DRAIN_TIMEOUT_MS = 5_000;

interface AutomationSyncServiceConfig {
  homeDir: string;
  machineId: string;
  apiBaseUrl: string;
  runtimeAuthConfig: RuntimeAuthConfig;
  registry: DroidRegistry;
  /**
   * This daemon's computer registration id (relay identity), when it has one.
   * Resolved lazily because relay registration completes after the sync
   * service starts. A BYOM machine stamps it on every automation it syncs so
   * the docs carry the reachable-computer identity alongside their local
   * `machineId` (see `isLocalByomAutomation`).
   */
  getComputerId?: () => string | undefined;
  /**
   * Published release version of this build
   * (`DaemonRequestCoreEnv.releaseVersion`); undefined for source checkouts,
   * which therefore report no daemon version. Reduced to its bare semver
   * triple before it is reported.
   */
  releaseVersion?: string;
}

const VISUAL_RETENTION_COUNT = 25;
const RUN_OUTCOME_VISUAL_FILES = Array.from(
  new Set([AUTOMATION_VISUAL_FILE, 'visual.html', 'visual.md', 'VISUAL.md'])
);

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Reduce a session id to a filesystem-safe component for visual snapshot
 * filenames. Real sessions are uuidv4, but treat the id as untrusted input
 * regardless: strip path separators and any non `[A-Za-z0-9._-]` characters,
 * trim leading dots/dashes, and cap the length. Returns an empty string if
 * the result is empty or only consists of `.`/`..` (which would still be
 * unsafe as a filename).
 */
function sanitizeSessionIdForFilename(sessionId: string): string {
  if (UUID_RE.test(sessionId)) {
    return sessionId;
  }
  const cleaned = sessionId
    .replace(/[^A-Za-z0-9._-]+/g, '')
    .replace(/^[.-]+/, '')
    .slice(0, 64);
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return '';
  }
  return cleaned;
}

function truncateDetail(detail: string): string {
  return detail.length > MAX_AUTOMATION_FAILURE_DETAIL_LENGTH
    ? `${detail.slice(0, MAX_AUTOMATION_FAILURE_DETAIL_LENGTH)}…`
    : detail;
}

/**
 * Per-reason base lines for the owner-alert detail of a run session that
 * closed without reporting an outcome. There is no agent error to forward on
 * this path, so the detail is synthesized; without it the alert would fall
 * back to a generic "no additional details" line.
 */
const CLOSED_SESSION_DETAIL_BASES: Record<ClosedSessionFailureReason, string> =
  {
    closed_before_completion:
      'The session closed before the run reported completion, which usually means it was interrupted or its machine became unavailable mid-run.',
    daemon_restarted:
      'The daemon shut down or restarted (for example for an update) while the run was in progress.',
    host_slept:
      'The machine went to sleep or was suspended while the run was in progress.',
    session_closed_by_user:
      'The session was closed or deleted before the run finished.',
    computer_paused:
      'The cloud computer was paused or shut down while the run was in progress.',
  };

/**
 * Build the owner-alert detail for a closed-without-outcome failure. Appends
 * the elapsed run time when the session start is known, which distinguishes
 * an instant startup failure from a run that made progress before its
 * machine dropped.
 */
function buildClosedSessionDetail(
  reason: ClosedSessionFailureReason,
  startedAt?: string
): string {
  const base = CLOSED_SESSION_DETAIL_BASES[reason];
  if (!startedAt) {
    return base;
  }
  const elapsedMs = Date.now() - new Date(startedAt).getTime();
  if (!Number.isFinite(elapsedMs) || elapsedMs < 0) {
    return base;
  }
  const minutes = Math.max(1, Math.round(elapsedMs / 60_000));
  return `${base} The session ran about ${minutes} minute${
    minutes === 1 ? '' : 's'
  } before closing.`;
}

/**
 * Agent-turn failure classes a suspend/resume gap can produce. A frozen
 * process wakes to a dead LLM socket (`ECONNRESET` / "timed out", stamped
 * `model_timed_out` by the client's TIMEOUT_ERROR verdict) and retries that
 * race the network reconnect (`network_error`). Every other class is a
 * definitive answer the suspend cannot fabricate: a provider status
 * (402/401/403/429/5xx) or, in the `agent_error` residual, a user cancel,
 * permission rejection, or 400, so those keep their own reason even on a run
 * that spanned a suspend.
 */
const SUSPEND_ATTRIBUTABLE_TURN_REASONS: ReadonlySet<AgentTurnRunFailureReason> =
  new Set([
    AgentTurnRunFailureReason.ModelTimedOut,
    AgentTurnRunFailureReason.NetworkError,
  ]);

/**
 * Detail for an agent-turn failure re-attributed to a suspend. Leads with the
 * suspend explanation (the transport error alone reads as a model outage) and
 * appends the agent's error text so the owner can still see what the run hit.
 * The caller truncates the combined detail.
 */
function buildSuspendedTurnDetail(
  reason: 'host_slept' | 'computer_paused',
  startedAt: string | undefined,
  errorMessage: string | undefined
): string {
  const base = buildClosedSessionDetail(reason, startedAt);
  return errorMessage
    ? `${base} The agent then failed with: ${errorMessage}`
    : base;
}

/**
 * What one read of a run's transcript yields: the verdict when the
 * transcript was opened, and the output, or the fact that it stays on this
 * machine (see `readRunTranscript`), which the report carries in its place
 * so the backend reads it nowhere else.
 */
interface RunTranscriptRead {
  hadAssistantResponse?: boolean;
  finalOutput?: string;
  finalOutputWithheld?: boolean;
  /**
   * How the run's last turn ended by the receipt the session wrote to the
   * transcript, when that was not a completion: the failure the daemon
   * would have recorded at the idle grace had it lived. Read by the restart
   * sweep alone. A string, as the receipt stores it: a reason this daemon
   * cannot name classifies as the residual agent error, as it would live.
   */
  failedTurnReason?: string;
}

/** The output fields of a read, as a report carries them. */
function runOutputFields(
  read:
    | Pick<RunTranscriptRead, 'finalOutput' | 'finalOutputWithheld'>
    | undefined
): Pick<RunTranscriptRead, 'finalOutput' | 'finalOutputWithheld'> {
  return {
    ...(read?.finalOutput !== undefined
      ? { finalOutput: read.finalOutput }
      : {}),
    ...(read?.finalOutputWithheld ? { finalOutputWithheld: true } : {}),
  };
}

/**
 * What is known of a run's transcript when its terminal outcome is stamped:
 * the live assistant-response verdict (absent when nothing observed the
 * session, as after a daemon death), and the final assistant message when
 * it was already read off the transcript. `transcriptRead` says the caller
 * already went to the transcript, whatever it found, so the stamp does not
 * read (and warn) a second time when the first read failed.
 */
interface RunTranscriptFacts extends Partial<RunTranscriptRead> {
  transcriptRead?: boolean;
}

/**
 * Owner-facing detail for a run found interrupted at daemon start. Distinct
 * from the graceful-shutdown line, whose run the daemon watched end.
 */
const INTERRUPTED_RUN_DETAIL =
  'The daemon stopped without shutting down (for example a crash or a forced quit) while the run was in progress; the run was found interrupted when the daemon started again.';

/**
 * Owner-facing detail for a run whose last turn had already failed when the
 * daemon stopped: the failure stands, the interruption only delayed its
 * report.
 */
function failedTurnBeforeRestartDetail(reason: string): string {
  return `Agent turn ended without completing (${reason}); the daemon stopped before it recorded the failure, which was found when the daemon started again.`;
}

/**
 * Whether a restart-sweep report that ended this way leaves its run's marker
 * nothing to wait for: taken, or never sendable from this deployment, and
 * the marker goes; without a token the next start retries the report, so it
 * stays. Exhaustive over the delivery outcomes, so a new one has to decide
 * whether the durable recovery marker survives it.
 */
function isRunReportSettled(delivery: RunReportDelivery): boolean {
  switch (delivery) {
    case RunReportDelivery.Delivered:
    case RunReportDelivery.Airgapped:
      return true;
    case RunReportDelivery.Unauthenticated:
      return false;
    default:
      return delivery satisfies never;
  }
}

/**
 * Whether a failure report of this mode describes a run the daemon found
 * ended rather than watched end: it then says so (`recovered`) and keeps the
 * run's session marker until the backend took it. Exhaustive over the modes,
 * so a new way to come to report has to decide what becomes of the marker.
 */
function isRecoveredRunReport(mode: RunFailureReportMode): boolean {
  switch (mode) {
    case RunFailureReportMode.Recovered:
    case RunFailureReportMode.RecoveredReplay:
      return true;
    case RunFailureReportMode.Live:
      return false;
    default:
      return mode satisfies never;
  }
}

/**
 * Whether a failure report of this mode books the run on this machine (run
 * status, run history, the failed-run count), or only delivers a report an
 * earlier start already booked. Exhaustive like `isRecoveredRunReport`.
 */
function booksRunLocally(mode: RunFailureReportMode): boolean {
  switch (mode) {
    case RunFailureReportMode.Live:
    case RunFailureReportMode.Recovered:
      return true;
    case RunFailureReportMode.RecoveredReplay:
      return false;
    default:
      return mode satisfies never;
  }
}

/**
 * Whether a read in this mode goes on to open the transcript once the
 * output's leave is decided, or answers with that decision alone.
 */
function opensTranscript(
  mode: RunTranscriptReadMode,
  outputMayLeave: boolean
): boolean {
  switch (mode) {
    case RunTranscriptReadMode.VerdictAndOutput:
      return true;
    case RunTranscriptReadMode.Output:
      return outputMayLeave;
    case RunTranscriptReadMode.Decision:
      return false;
    default:
      return mode satisfies never;
  }
}

function isMissingFileError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    String(error.code) === 'ENOENT'
  );
}

function getChangedVisualFile(
  baseline: AutomationVisualBaseline | undefined,
  current: AutomationVisualBaseline
): string | undefined {
  for (const fileName of RUN_OUTCOME_VISUAL_FILES) {
    const currentFingerprint = current[fileName];
    if (!currentFingerprint) {
      continue;
    }
    const baselineFingerprint = baseline?.[fileName];
    if (
      !baselineFingerprint ||
      baselineFingerprint.sha256 !== currentFingerprint.sha256 ||
      baselineFingerprint.size !== currentFingerprint.size
    ) {
      return fileName;
    }
  }
  return undefined;
}

export class AutomationSyncService {
  private readonly trackedSessions = new Map<string, TrackedSessionInfo>();

  private readonly createOutcomeEvaluated = new Set<string>();

  /**
   * Session ids for which a run failure was already emitted. The close-time
   * success outcome must not overwrite an earlier `failure`, so the close path
   * skips the success write when the session id is present here.
   */
  private readonly runFailedSessions = new Set<string>();

  /**
   * Session ids whose run outcome was already emitted at the idle boundary
   * (evaluateRunOutcome). Guards once-per-session emission: a keepAlive
   * session idles once per turn, and the close event must not emit a second
   * outcome for a run that already reported completion.
   */
  private readonly runOutcomeEmitted = new Set<string>();

  /**
   * Reported ids the backend's last answer named as chain sources (see
   * `SyncResult.chainSources`): their runs' terminal reports carry the run's
   * final assistant message, which the backend hands to the runs chained
   * after them. Only ids a sync carried are ever added or removed, so a
   * tracked-run partial sync cannot drop the flags of automations it did not
   * report.
   */
  private readonly chainSourceAutomationIds = new Set<string>();

  /**
   * The in-flight backend outcome report (failure report or success verdict)
   * per run session, already settled-safe (its rejection is logged, never
   * rethrown). The terminal visual publish waits on it: the backend binds a
   * published visual to the run record, and for orgs whose droid-status
   * reports route to prem (AUT-2228) this report is the write that creates
   * that record. Published ahead of it, the visual is refused as an unknown
   * session, and a run-now session has no later turn to retry on.
   */
  private readonly pendingOutcomeReports = new Map<string, Promise<void>>();

  /**
   * Session ids whose close arrived as an explicit client close/delete
   * request rather than transport loss (see `noteSessionClosedByUser`). Feeds
   * the AUT-2068 close-time attribution.
   */
  private readonly userClosedSessions = new Set<string>();

  /**
   * Set once the daemon enters graceful shutdown, before the registry tears
   * down its sessions, so the close backstop stamps `daemon_restarted`
   * instead of the residual. Never reset: shutdown is terminal for this
   * process.
   */
  private daemonShutdownInProgress = false;

  /**
   * The organization the last sync paired its bearer with
   * (`resolveRequestAuth`), stamped on run session markers so the restart
   * sweep can tell a run of the signed-in organization from another one's.
   */
  private lastResolvedOrganizationId: string | undefined;

  /**
   * In-flight close-time terminal writes: closed-session finalizations and
   * the backend failure reports they spawn. A graceful shutdown drains these
   * (bounded) so the `daemon_restarted` attribution it just stamped is
   * durable before the process exits (AUT-2068).
   */
  private readonly pendingTerminalWrites = new Set<Promise<unknown>>();

  /** Wall-clock time of the last periodic suspend probe (AUT-2068). */
  private lastSuspendProbeAt = Date.now();

  /** Wall-clock time a resume-from-suspend was last detected, if ever. */
  private lastResumeFromSuspendAt: number | undefined;

  /**
   * Wall-clock time the kernel last reported the host in a dark wake, if
   * ever. Kept apart from `lastResumeFromSuspendAt`, which run-failure
   * attribution reads as "when the last freeze ended"; a dark-wake
   * observation only says the host is not settled right now.
   */
  private lastDarkWakeObservedAt: number | undefined;

  /**
   * Last probe that ran before the most recently detected freeze began: the
   * freeze started within one probe interval after it. Anchors "was this run
   * already executing when the machine froze" for failures that surface long
   * after the wake.
   */
  private lastFreezeProbeAt: number | undefined;

  /**
   * Total time this process has spent frozen across every detected suspend,
   * measured as the probe gaps. Lets the run-duration cap charge a run for
   * awake time only: a gap over-counts the freeze by at most one probe
   * interval, which errs toward closing a hung run later, never a sleeping
   * one sooner.
   */
  private suspendedTotalMs = 0;

  /**
   * Wall-clock time of the most recent live assistant message per session
   * id, reported by the outcome tracker's CREATE_MESSAGE watcher. This is
   * deliberately an in-session signal: persisted chat messages can lag or
   * never land for real, working runs (AUT-2072), so deriving the verdict
   * from persistence would falsely fail them. A settled run session absent
   * from this map never produced any output and must not finalize as
   * success; the timestamp tells a run that came back from a host sleep
   * apart from one still dying of it.
   */
  private readonly lastAssistantResponseAt = new Map<string, number>();

  /** Run sessions whose completion-time memory flush reached the backend. */
  private readonly completedRunSyncs = new Set<string>();

  /**
   * Fingerprint (`<sha256>:<byteLength>`) of the VISUAL.html most recently
   * published for a session. Used to re-publish on later idles only when the
   * on-disk visual actually changed, so a single run can keep the dashboard in
   * sync across multiple agent turns without redundant uploads.
   */
  private readonly lastPublishedHtmlFingerprint = new Map<string, string>();

  private readonly visualPublishQueues = new Map<string, Promise<void>>();

  private readonly trackedSyncQueues = new Map<string, Promise<void>>();

  private lastSyncAt = 0;

  private lastSnapshotMarkerAt = 0;

  /** Sorted id set of the last marker the backend acknowledged; see `buildSnapshotAutomationIds`. */
  private lastSnapshotAutomationIds: string | undefined;

  /** Tail of the sync execution chain; see `syncNow` for why syncs serialize. */
  private syncQueue: Promise<unknown> = Promise.resolve();

  /**
   * Automation id last successfully synced per directory path, kept in memory
   * for this daemon's lifetime. Feeds `reportIdentityChanges`: a directory
   * whose id differs from what this daemon previously reported means the
   * identity in state.json was lost and re-minted (or rewritten), which is
   * the seed of a duplicate cloud registration.
   */
  private readonly lastSyncedIdsByPath = new Map<string, string>();

  /** Ids already warned about in `reportOversizedPrompts`. */
  private readonly reportedOversizedPromptIds = new Set<string>();

  /**
   * Ids the backend declined to materialize on the last successful sync
   * that carried them (`skipped`: the org does not have the Automations
   * product). Read by the poller through {@link isDispatchWithheldByBackend};
   * maintained by `applyBackendWithholds`.
   */
  private readonly backendWithheldAutomationIds = new Set<string>();

  /**
   * Ids another machine owns, by the last successful sync that carried them
   * (`ownedByAnotherHost`). Only the owner runs an automation, so this
   * machine neither dispatches these nor replays their queued reports. Kept
   * in memory, never in the automation's folder: two machines can share one
   * folder, and a write there would reach the owner too. Maintained by
   * `applyOwnershipAnswers`.
   */
  private readonly automationIdsOwnedElsewhere = new Set<string>();

  /**
   * Ids a successful sync has carried, so this machine has heard which
   * machine owns them (here, or the ones in `automationIdsOwnedElsewhere`).
   * Maintained by `applyOwnershipAnswers`.
   */
  private readonly automationIdsWithOwnershipAnswer = new Set<string>();

  /** Ids the poller has held for an ownership answer, so later holds wait out the cooldown. */
  private readonly ownershipAnswerRequested = new Set<string>();

  /**
   * Whether the answer kept across restarts (`./ownership-state`) says this
   * host owns each id: read at most once per id and process, and updated as
   * syncs answer (see `wasToldItOwns`).
   */
  private readonly keptOwnedHereAnswers = new Map<string, boolean>();

  /** Whether a sync asked for by `isAwaitingOwnershipAnswer` is still queued. */
  private ownershipAnswerSyncQueued = false;

  /**
   * The backend's last answer on whether this org has the Automations
   * product: `false` when the last successful sync that reported at least
   * one automation had every one of them withheld, `true` when it kept at
   * least one, `null` until a sync has carried something (see
   * {@link isAutomationsProductEnabled}).
   */
  private backendAutomationsEnabled: boolean | null = null;

  /**
   * Whether the first sync attempt has finished (success or failure). Until
   * it has, {@link isAutomationsProductEnabled} reports the org's status as
   * unknown so the poller holds dispatch: `start()` launches the first sync
   * fire-and-forget, and the poller's own first check runs before the
   * backend's answer arrives. Dispatching in that window would emit the
   * unattributed runs this gate exists to prevent whenever the backend
   * withholds the org.
   */
  private initialSyncSettled = false;

  /** When the last sync ran while the org read as gated off; see `deferWhileAutomationsDisabled`. */
  private lastDisabledOrgSyncAt = 0;

  private disabledOrgBackoffLogged = false;

  private lastMemorySnapshotVersion = 0;

  private hostIdPromise: Promise<string | undefined> | undefined;

  /** The host identity once `resolveHostId` has it, for the synchronous ownership checks. */
  private resolvedHostId: string | undefined;

  private periodicSyncTimer: ReturnType<typeof setInterval> | undefined;

  /** Run reports being sent right now, so a replay never doubles one up. */
  private readonly runReportsInFlight = new Set<string>();

  /** The latest report send per automation path; see sendDueRunReports. */
  private readonly runReportSendChains = new Map<string, Promise<void>>();

  /** In-memory replay backoff per run id; a restart replays at once. */
  private readonly runReportBackoff = new Map<
    string,
    { attempts: number; nextAttemptAt: number }
  >();

  private readonly homeDir: string;

  private readonly machineId: string;

  private readonly apiBaseUrl: string;

  private readonly getComputerId: (() => string | undefined) | undefined;

  private readonly daemonVersion: string | undefined;

  private readonly runtimeAuthConfig: RuntimeAuthConfig;

  private readonly registry: DroidRegistry;

  constructor(config: AutomationSyncServiceConfig) {
    this.homeDir = config.homeDir;
    this.machineId = config.machineId;
    this.apiBaseUrl = config.apiBaseUrl;
    this.runtimeAuthConfig = config.runtimeAuthConfig;
    this.getComputerId = config.getComputerId;
    // Release granularity, so a prerelease or `v`-prefixed tag compares
    // against LATEST the same way the connection status reports it.
    this.daemonVersion =
      config.releaseVersion === undefined
        ? undefined
        : releaseTripleOf(config.releaseVersion);
    this.registry = config.registry;
    config.registry.subscribeToActiveListenerLifecycle((event) => {
      if (event.type === ActiveListenerLifecycleEventType.SessionClosed) {
        this.onSessionClosed(event.sessionId);
      }
    });
  }

  /**
   * Begin background syncing: run one sync now (catches deletes that landed
   * while the daemon was offline), then tick every SUSPEND_PROBE_INTERVAL_MS
   * to probe for a suspend and reconcile whenever PERIODIC_SYNC_INTERVAL_MS
   * is due (see those constants for why). Idempotent; call once per daemon.
   * Kept out of the constructor so unit tests can construct without timers.
   */
  start(): void {
    if (this.periodicSyncTimer) {
      return;
    }
    // The restart report follows the startup sync: whether a run's output
    // may ride its report is the backend's call (`chainSources`), and the
    // sync is what carries that answer. The runs it reports are already
    // over, so they lose nothing by waiting one sync.
    this.trackTerminalWrite(
      this.syncNow().then(
        () => this.reportInterruptedRuns(),
        () => this.reportInterruptedRuns()
      )
    );
    this.periodicSyncTimer = setInterval(() => {
      this.probeForSuspendResume();
      if (this.isPeriodicSyncDue(Date.now())) {
        void this.syncNow();
      }
    }, SUSPEND_PROBE_INTERVAL_MS);
    // Don't keep the process alive solely for the reconcile timer.
    this.periodicSyncTimer.unref?.();
  }

  /**
   * Whether a timer tick should run the reconcile sync. Timed from
   * `lastSyncAt`: only syncs that respect the cooldown stamp it (startup, the
   * previous reconcile, a session-close sync), and each of those runs full
   * discovery, so any of them does the reconcile's job. Half a tick of slack
   * keeps timer jitter from pushing a due reconcile to the following tick.
   */
  private isPeriodicSyncDue(nowMs: number): boolean {
    return (
      nowMs - this.lastSyncAt >=
      PERIODIC_SYNC_INTERVAL_MS - SUSPEND_PROBE_INTERVAL_MS / 2
    );
  }

  /** Stop the periodic reconcile timer. */
  dispose(): void {
    if (this.periodicSyncTimer) {
      clearInterval(this.periodicSyncTimer);
      this.periodicSyncTimer = undefined;
    }
  }

  /**
   * Mark a session's upcoming close as an explicit client close/delete
   * request (AUT-2068). Called by the request handler before it unregisters
   * the session, so the close backstop can stamp `session_closed_by_user`
   * instead of the `closed_before_completion` residual. Harmless for
   * non-run/untracked sessions; the marker is dropped at close either way.
   */
  noteSessionClosedByUser(sessionId: string): void {
    this.userClosedSessions.add(sessionId);
  }

  /**
   * Flag that the daemon is gracefully shutting down (auto-update, deploy,
   * quit) so runs torn down by the registry shutdown stamp
   * `daemon_restarted` (AUT-2068). Must be called before the registry closes
   * its sessions. Best-effort by design: the stamp is written locally and
   * posted to the backend without blocking process exit. A hard daemon
   * death never reaches this path; its runs are found by their session
   * markers at the next start (`reportInterruptedRuns`).
   */
  noteDaemonShutdown(): void {
    this.daemonShutdownInProgress = true;
  }

  /**
   * Detect a resume-from-suspend: consecutive probes are one timer interval
   * apart, so a much larger gap means the process was frozen (host sleep or
   * a cloud-computer pause) in between. The gap cannot see a dark wake that
   * follows a sleep shorter than the threshold, so the kernel is asked as
   * well; that answer keeps the settle window open through a chain of them.
   */
  private probeForSuspendResume(): void {
    const now = Date.now();
    if (now - this.lastSuspendProbeAt > SUSPEND_GAP_THRESHOLD_MS) {
      this.lastResumeFromSuspendAt = now;
      this.lastFreezeProbeAt = this.lastSuspendProbeAt;
      this.suspendedTotalMs += now - this.lastSuspendProbeAt;
      logInfo('[Automation] Resume from suspend detected', {
        durationMs: now - this.lastSuspendProbeAt,
      });
    }
    this.lastSuspendProbeAt = now;
    void this.probeForDarkWake();
  }

  /**
   * Ask the kernel whether this is a dark wake rather than inferring it from
   * probe timing (see `host-power-state.ts`). Off darwin, and whenever the
   * read fails, the answer is `false` so the timer-based gate alone decides.
   * A `true` answer also records the sighting, which re-arms the settle
   * window so every caller of {@link getResumeSettleRemainingMs} holds too.
   */
  async probeForDarkWake(): Promise<boolean> {
    const capabilities = await readHostPowerCapabilities();
    if (capabilities === undefined) {
      return false;
    }
    const inDarkWake = isDarkWakeCapabilitySet(capabilities);
    if (inDarkWake) {
      logInfo('[Automation] Host is in a dark wake', {
        state: capabilities.join(' '),
      });
      this.lastDarkWakeObservedAt = Date.now();
    }
    return inDarkWake;
  }

  /**
   * Total time this process has spent frozen across detected suspends so
   * far. Two readings bracket a stretch of wall-clock time; their difference
   * is how much of that stretch the host was asleep. Only current once the
   * probe has recorded the latest resume, so callers check
   * {@link getResumeSettleRemainingMs} first.
   */
  getSuspendedTotalMs(): number {
    return this.suspendedTotalMs;
  }

  /**
   * How much longer the host must stay awake before it can be trusted to
   * stay up: 0 once settled. Positive for a settle window after a detected
   * resume, and the full window while the live probe gap shows the process
   * was just frozen but the periodic probe has not yet run to record the
   * resume: on wake, timers and I/O callbacks routinely run before that probe
   * gets its turn. A dark wake the kernel reported (see
   * {@link probeForDarkWake}) counts the same as a detected resume, so a
   * chain of dark wakes separated by sleeps too short for the gap probe keeps
   * the window open. Consulted before anything that would start work on this
   * machine (the due-run poller) and before
   * the run-duration cap closes a session.
   */
  getResumeSettleRemainingMs(): number {
    const now = Date.now();
    if (now - this.lastSuspendProbeAt > SUSPEND_GAP_THRESHOLD_MS) {
      return RESUME_SETTLE_MS;
    }
    const lastUnsettledAt = Math.max(
      this.lastResumeFromSuspendAt ?? 0,
      this.lastDarkWakeObservedAt ?? 0
    );
    if (lastUnsettledAt === 0) {
      return 0;
    }
    return Math.max(0, lastUnsettledAt + RESUME_SETTLE_MS - now);
  }

  /**
   * Attribute a run-session close that reported no outcome (AUT-2068). Most
   * specific signal wins: an explicit client close/delete request, then an
   * in-progress daemon shutdown, then a suspend/resume gap (host sleep for
   * local runs, sandbox pause for remote ones — the daemon that owns a
   * remote run's session lives on the cloud computer, so a freeze there is
   * the pause itself). Everything else stays in the
   * `closed_before_completion` residual (worker crash, OOM, unknown).
   */
  private classifyClosedSessionFailure(
    sessionId: string,
    executionLocation: 'local' | 'remote',
    startedAt: string | undefined
  ): ClosedSessionFailureReason {
    if (this.userClosedSessions.has(sessionId)) {
      return 'session_closed_by_user';
    }
    if (this.daemonShutdownInProgress) {
      return 'daemon_restarted';
    }
    return (
      this.classifySuspendedRunFailure(
        sessionId,
        executionLocation,
        startedAt
      ) ?? 'closed_before_completion'
    );
  }

  /**
   * Attribute a run failure to a suspend/resume gap: host sleep for local
   * runs, sandbox pause for remote ones (the daemon that owns a remote run's
   * session lives on the cloud computer, so a freeze there is the pause
   * itself). Undefined when the run did not span a suspend, or when it
   * demonstrably came back from the one it spanned.
   */
  private classifySuspendedRunFailure(
    sessionId: string,
    executionLocation: 'local' | 'remote',
    startedAt: string | undefined
  ): 'host_slept' | 'computer_paused' | undefined {
    const now = Date.now();
    // A suspend cause only applies to a run that was already executing when
    // the freeze began. Nothing registers while the process is frozen, so
    // "started before the resume" is exactly "spanned the suspend"; a run
    // dispatched after the machine woke failed on its own merits and keeps
    // its own reason (it must not be excluded from GA or lose its alert).
    // An unparseable start time conservatively keeps its own reason too.
    const startedAtMs = startedAt !== undefined ? Date.parse(startedAt) : NaN;
    // Check the live gap too, not just the last probe result: after a long
    // freeze the transport-close events usually run before the periodic
    // timer callback gets its turn. The freeze began within one probe
    // interval of `lastSuspendProbeAt`, so anything started at most
    // `SUSPEND_GAP_THRESHOLD_MS` after that probe predates the freeze,
    // while a run registered in the wake-up race window is far past it.
    const spannedLiveGap =
      now - this.lastSuspendProbeAt > SUSPEND_GAP_THRESHOLD_MS &&
      startedAtMs <= this.lastSuspendProbeAt + SUSPEND_GAP_THRESHOLD_MS;
    // Once the probe has recorded the resume, the same start-time test runs
    // against the probe that preceded that freeze. There is deliberately no
    // time bound on how long after the wake the failure may surface: a dead
    // socket is only noticed when the client's request or stream-idle
    // timeout fires, each retry that follows can hang as long again while
    // the network reconnects, and the turn reports at its idle boundary. The
    // bound is the run itself instead: the client commits an assistant
    // message only after a model response completes, so one dated after the
    // resume proves the run came back from the freeze, and whatever fails
    // later is its own failure (a genuine crash or model outage hours after
    // a nap must keep its alert). The start-time guard alone is what keeps a
    // run dispatched after the wake on its own reason.
    const recoveredAfterResume =
      this.lastResumeFromSuspendAt !== undefined &&
      (this.lastAssistantResponseAt.get(sessionId) ?? 0) >
        this.lastResumeFromSuspendAt;
    const spannedRecordedSuspend =
      this.lastFreezeProbeAt !== undefined &&
      startedAtMs <= this.lastFreezeProbeAt + SUSPEND_GAP_THRESHOLD_MS &&
      !recoveredAfterResume;
    if (spannedLiveGap || spannedRecordedSuspend) {
      return executionLocation === 'remote' ? 'computer_paused' : 'host_slept';
    }
    return undefined;
  }

  registerAutomationRun(sessionId: string, info: TrackedSessionInfo): void {
    // Stamp the run start once at registration so a session that later closes
    // without reporting an outcome can synthesize a run-duration detail for its
    // `closed_before_completion` alert. Only run sessions fail this way.
    const tracked: TrackedSessionInfo =
      info.outcome.kind === 'run' && info.startedAt === undefined
        ? { ...info, startedAt: new Date().toISOString() }
        : info;
    this.trackedSessions.set(sessionId, tracked);
    if (info.outcome.kind === 'create' && info.automationUuid) {
      // Durable pending-setup marker: the only restart-surviving record that
      // a setup session owns scaffolding this automation. The setup state is
      // evaluated from it lazily (evaluatePendingSetups), so a missed event
      // or daemon restart can never strand the creation screen.
      const marker: PendingSetupState = {
        automationUuid: info.automationUuid,
        sessionId,
        automationPath: info.automationPath,
        startedAt: new Date().toISOString(),
      };
      writePendingSetup(this.homeDir, marker);
      // The session handler scaffolds the directory before registering, so
      // the identity can be stamped now rather than at the next marker
      // evaluation. Left unstamped, the setup agent's HEARTBEAT.md write
      // opens a window in which any discovery pass mints a random id for the
      // directory and syncs it as a second cloud record.
      this.stampSetupIdentity(marker);
    }
    if (info.outcome.kind !== 'run') {
      return;
    }
    if (tracked.automationUuid && tracked.startedAt) {
      // The terminal report needs the uuid; a run without one has no cloud
      // record to report on, so a marker for it would never be reportable.
      markRunSessionStarted(this.homeDir, {
        sessionId,
        automationId: tracked.automationId,
        automationPath: tracked.automationPath,
        automationUuid: tracked.automationUuid,
        pid: process.pid,
        ...(this.lastResolvedOrganizationId !== undefined
          ? { organizationId: this.lastResolvedOrganizationId }
          : {}),
        executionLocation: info.outcome.executionLocation,
        triggerSource: info.outcome.triggerSource,
        ...(info.outcome.chainSource
          ? { chainSource: info.outcome.chainSource }
          : {}),
        ...(info.outcome.reservationId !== undefined
          ? { reservationId: info.outcome.reservationId }
          : {}),
        startedAt: tracked.startedAt,
      });
    }
    // Seed the dispatch-time run metadata here: session registration is the
    // one point every real run session passes through on the daemon that owns
    // state.json, regardless of trigger source or execution location (local
    // poller dispatch, manual run-now, backend-dispatched computer runs). The
    // poller only records dispatch failures that never registered a session,
    // and the completion hook (persistRunStatus) writes the terminal
    // lastRunStatus. Best-effort: a state-write failure must never block run
    // tracking or session startup.
    try {
      const previousRunCount =
        readAutomationState(info.automationPath)?.runCount ?? 0;
      writeAutomationState(info.automationPath, {
        runCount: previousRunCount + 1,
        lastRunAt: new Date().toISOString(),
        lastRunId: sessionId,
        lastRunSessionId: sessionId,
      });
    } catch (error) {
      logWarn('[Automation] Failed to seed dispatch-time run state', {
        automationId: info.automationId,
        ...describeRunRecordFailure(error),
      });
    }
  }

  /**
   * Evaluate every durable pending-setup marker into its current setup state.
   * Level-based: computed from what is true right now (files on disk, session
   * liveness, working state) rather than from events, so a missed
   * notification or a daemon restart cannot wedge the lifecycle.
   *
   * - Scaffold complete: stamp the backend UUID into memory/state.json (the
   *   daemon, not the agent, owns identity, which kills the minted-random-
   *   UUID mismatch class), retire the marker, and report nothing; the
   *   automation now conveys completion by appearing in listings/syncs.
   * - Session live and blocked on AskUser: `needs_input`.
   * - Session live otherwise: `creating`.
   * - Session gone before the scaffold completed: `failed`. Recovers to
   *   complete if a reopened session later finishes the files.
   *
   * Also stamps the UUID as soon as the scaffold directory exists (before
   * completion) so a concurrent discovery cannot mint a mismatched identity
   * mid-scaffold.
   */
  evaluatePendingSetups(): PendingSetupEvaluation[] {
    const markers = getPendingSetups(this.homeDir);
    const results: PendingSetupEvaluation[] = [];

    for (const marker of markers) {
      this.stampSetupIdentity(marker);

      if (this.isScaffoldComplete(marker.automationPath)) {
        clearPendingSetup(this.homeDir, marker.automationUuid);
        continue;
      }

      const sessionLive = this.registry.hasDroidClient(marker.sessionId);
      const waitingForInput =
        sessionLive &&
        this.registry.getSessionState(marker.sessionId)?.workingState ===
          DroidWorkingState.WaitingForToolConfirmation;

      results.push({
        automationUuid: marker.automationUuid,
        sessionId: marker.sessionId,
        state: !sessionLive
          ? AutomationSetupState.Failed
          : waitingForInput
            ? AutomationSetupState.NeedsInput
            : AutomationSetupState.Creating,
        startedAt: marker.startedAt,
      });
    }

    return results;
  }

  /**
   * Trigger a prompt backend mirror of the daemon-evaluated setup states.
   * Called on setup-session working-state transitions (blocked on AskUser /
   * resumed) so doc readers see `needs_input` within seconds instead of at
   * the next periodic sync.
   */
  notifySetupWorkingStateChanged(): void {
    void this.syncNow({ ignoreCooldown: true });
  }

  private stampSetupIdentity(marker: PendingSetupState): void {
    try {
      if (!fs.existsSync(marker.automationPath)) {
        return;
      }
      const state = readAutomationState(marker.automationPath);
      if (state?.id !== marker.automationUuid) {
        writeAutomationState(marker.automationPath, {
          id: marker.automationUuid,
        });
      }
    } catch (error) {
      logWarn('[Automation] Failed to stamp setup identity', {
        automationId: marker.automationUuid,
        cause: error,
      });
    }
  }

  private isScaffoldComplete(automationPath: string): boolean {
    try {
      return (
        fs.existsSync(path.join(automationPath, AUTOMATION_HEARTBEAT_FILE)) &&
        fs.existsSync(path.join(automationPath, AUTOMATION_VISUAL_FILE)) &&
        fs.existsSync(path.join(automationPath, AUTOMATION_MEMORY_DIR)) &&
        fs.existsSync(path.join(automationPath, AUTOMATION_REPORTS_DIR))
      );
    } catch (error) {
      logWarn('[Automation] Failed to probe scaffold structure', {
        path: automationPath,
        cause: error,
      });
      return false;
    }
  }

  /**
   * Return real run sessions that remain registered with this daemon.
   * Tracked create sessions are intentionally excluded: only automation runs
   * consume the scheduled-run concurrency budget.
   */
  getActiveAutomationRuns(): ActiveAutomationRun[] {
    const activeRuns: ActiveAutomationRun[] = [];
    for (const [sessionId, info] of this.trackedSessions) {
      if (info.outcome.kind === 'run') {
        activeRuns.push({ automationId: info.automationId, sessionId });
      }
    }
    return activeRuns;
  }

  /**
   * Whether dispatching this automation could produce a run the backend
   * cannot attribute, because the org does not have the Automations product.
   * True for any id once the backend has withheld the whole org (its record
   * keeps no room for an id this sync has not carried yet: a newly created
   * or re-minted one is not in the per-id set but is still unattributable),
   * and for the ids the backend named on the last sync that carried them.
   * The poller does not dispatch such an automation: its outcome reports
   * would all 404 (no record to attach them to), leaving the run
   * unattributed and unable to alert or auto-pause. An id, or the org, is
   * released once a later sync no longer withholds it. Also true for an
   * automation another machine owns ({@link isOwnedByAnotherHost}), whose
   * runs are that machine's to start.
   */
  isDispatchWithheldByBackend(automationId: string): boolean {
    return (
      this.backendAutomationsEnabled === false ||
      this.backendWithheldAutomationIds.has(automationId) ||
      this.automationIdsOwnedElsewhere.has(automationId)
    );
  }

  /**
   * Whether another machine owns this automation, by the last successful
   * sync that carried it. Only the owner runs it, so nothing starts it here,
   * whether the poller, a client or a relay dispatch asks. Released once a
   * later sync that carries the id no longer names it.
   */
  isOwnedByAnotherHost(automationId: string): boolean {
    return this.automationIdsOwnedElsewhere.has(automationId);
  }

  /**
   * Whether the poller holds a due automation until a sync says which
   * machine owns it: no sync since this daemon started has carried it, and
   * this machine was not last told it owns it (`wasToldItOwns`), as with a
   * folder just copied or shared from another machine, which may be that
   * machine's to run. Held for as long as the backend takes to answer, since
   * a copy that runs unanswered may run on the wrong machine; an owner that
   * restarts during an outage still runs on its kept answer. The first hold
   * of an id asks for a sync at once and later ones on the usual cooldown,
   * one sync at a time however many ids wait.
   */
  isAwaitingOwnershipAnswer(automationId: string): boolean {
    if (this.needsNoOwnershipAnswer(automationId)) return false;
    const firstRequest = !this.ownershipAnswerRequested.has(automationId);
    this.ownershipAnswerRequested.add(automationId);
    if (!this.ownershipAnswerSyncQueued) {
      this.ownershipAnswerSyncQueued = true;
      void this.syncNow({ ignoreCooldown: firstRequest }).finally(() => {
        this.ownershipAnswerSyncQueued = false;
      });
    }
    return true;
  }

  /**
   * Whether a run a client or a relay dispatch asks for may start here now
   * (the poller's hold, `isAwaitingOwnershipAnswer`, covers scheduled runs).
   * With no answer yet, asks for a sync and waits up to
   * OWNERSHIP_ANSWER_RUN_WAIT_MS for it, and is `unanswered` when none
   * arrives, so a copy is never run on a guess.
   */
  async ownershipForRun(
    automationId: string
  ): Promise<'owned_here' | 'owned_elsewhere' | 'unanswered'> {
    if (!this.needsNoOwnershipAnswer(automationId)) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        this.syncNow({ ignoreCooldown: true }),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, OWNERSHIP_ANSWER_RUN_WAIT_MS);
        }),
      ]);
      clearTimeout(timer);
    }
    if (this.automationIdsOwnedElsewhere.has(automationId)) {
      return 'owned_elsewhere';
    }
    return this.needsNoOwnershipAnswer(automationId)
      ? 'owned_here'
      : 'unanswered';
  }

  /**
   * Whether this machine need not wait for a sync to say who owns the
   * automation: a sync since start-up said, or this machine was last told it
   * owns it. Only a local daemon in an org whose automations the backend
   * records ever waits. A computer runs the automations made for it (nothing
   * moves a local automation onto one, and a copy there is still refused once
   * a sync answers), and no record names an owner in airgap mode or in an org
   * without the Automations product, so those run as they always did.
   */
  private needsNoOwnershipAnswer(automationId: string): boolean {
    return (
      this.machineId !== LOCAL_MACHINE_ID ||
      this.runtimeAuthConfig.airgapEnabled ||
      this.backendAutomationsEnabled === false ||
      this.automationIdsWithOwnershipAnswer.has(automationId) ||
      this.wasToldItOwns(automationId)
    );
  }

  /**
   * Whether the answer this machine kept for the automation across restarts
   * is that it owns it (`./ownership-state`), so an owner keeps running
   * through a backend outage after a restart while a copy that was never
   * told it owns the automation waits. No answer until the host identity
   * resolves, nor for an id with no uuid, which is never kept.
   */
  private wasToldItOwns(automationId: string): boolean {
    const hostId = this.resolvedHostId;
    if (hostId === undefined || !UUID_RE.test(automationId)) return false;
    let ownedHere = this.keptOwnedHereAnswers.get(automationId);
    if (ownedHere === undefined) {
      try {
        ownedHere = readOwnedHereAnswer(this.homeDir, automationId, hostId);
      } catch (cause) {
        logWarn('[Automation] Could not read the kept ownership answer', {
          automationId,
          cause,
        });
        ownedHere = false;
      }
      this.keptOwnedHereAnswers.set(automationId, ownedHere);
    }
    return ownedHere;
  }

  /**
   * Reconcile ahead of a run. The poller calls this when a run is due by its
   * next check, and the dispatcher for every run started another way (a
   * client, a relay dispatch), so a delete or pause made where this
   * machine's files are unreachable (the web, another device) lands before
   * the run instead of on the next periodic reconcile, and the run's
   * terminal report knows whether the backend wants its output
   * (`chainSources`). Skips the sync cooldown: a chain edge written just
   * after the previous sync would otherwise stay unknown for the whole run,
   * and the report would leave the output behind. The callers are already
   * rate-limited (one call per dispatch, one per poll cycle while a run is
   * due), so this costs at most one sync per run start.
   */
  syncBeforeRun(): void {
    void this.syncNow({ ignoreCooldown: true });
  }

  /**
   * Whether this org has the Automations product, for the poller's
   * cycle-level gate: the backend's answer from the last sync that carried
   * an automation, else enabled. `undefined` means the daemon does not know
   * yet: the first sync has not finished and the backend has not answered.
   * The poller holds dispatch while it is unknown. Always on in airgap
   * mode: local automations run without a backend to gate them.
   */
  isAutomationsProductEnabled(): boolean | undefined {
    if (this.runtimeAuthConfig.airgapEnabled) return true;
    if (this.backendAutomationsEnabled !== null) {
      return this.backendAutomationsEnabled;
    }
    return this.initialSyncSettled ? true : undefined;
  }

  static async captureVisualBaseline(
    automationPath: string,
    seed?: AutomationVisualBaseline
  ): Promise<AutomationVisualBaseline> {
    const filesToRead = RUN_OUTCOME_VISUAL_FILES.filter(
      (fileName) => !seed || !(fileName in seed)
    );
    const entries = await Promise.all(
      filesToRead.map(async (fileName) => {
        try {
          const filePath = path.join(automationPath, fileName);
          // realpath canonicalizes the entry on case-insensitive filesystems
          // (macOS APFS, Windows NTFS) so e.g. `VISUAL.html` and
          // `visual.html` collapse to a single fingerprint instead of being
          // counted as two separate "changed" candidates.
          let canonicalKey: string;
          try {
            canonicalKey = await fs.promises.realpath(filePath);
          } catch (realpathError) {
            if (!isMissingFileError(realpathError)) {
              logWarn(
                '[Automation] Realpath failed; falling back to literal path',
                { cause: realpathError, name: fileName }
              );
            }
            canonicalKey = filePath;
          }
          const buffer = await fs.promises.readFile(filePath);
          return {
            fileName,
            canonicalKey,
            fingerprint: {
              sha256: sha256Hex(buffer),
              size: buffer.byteLength,
            },
          };
        } catch (error) {
          if (!isMissingFileError(error)) {
            logWarn('[Automation] Failed to fingerprint visual file', {
              cause: error,
              name: fileName,
            });
          }
          return null;
        }
      })
    );
    const fingerprints: AutomationVisualBaseline = { ...(seed ?? {}) };
    const seenCanonical = new Set<string>();
    for (const entry of entries) {
      if (!entry || seenCanonical.has(entry.canonicalKey)) continue;
      seenCanonical.add(entry.canonicalKey);
      fingerprints[entry.fileName] = entry.fingerprint;
    }
    return fingerprints;
  }

  snapshotAutomationVisual(sessionId: string): void {
    const info = this.trackedSessions.get(sessionId);
    if (!info) {
      return;
    }
    void this.enqueueVisualPublish(sessionId, info);
  }

  evaluateCreateOutcome(sessionId: string): void {
    const info = this.trackedSessions.get(sessionId);
    if (!info || info.outcome.kind !== 'create') {
      return;
    }
    if (this.createOutcomeEvaluated.has(sessionId)) {
      return;
    }
    this.createOutcomeEvaluated.add(sessionId);
    void this.emitCreateOutcome(info);
  }

  /**
   * Emit the run outcome (terminal `lastRunStatus` + success/artifact
   * metrics) at the idle boundary. The idle boundary is the completion signal
   * that fires on every dispatch path — keepAlive sessions (manual run-now,
   * backend-dispatched computer runs, Slack/Linear delegation) never tear
   * down promptly, so the close event alone cannot be relied on for
   * completion. Once-per-session: later idles from follow-up turns and the
   * eventual close do not re-emit.
   */
  evaluateRunOutcome(sessionId: string): void {
    const info = this.trackedSessions.get(sessionId);
    if (!info || info.outcome.kind !== 'run') {
      return;
    }
    if (this.runOutcomeEmitted.has(sessionId)) {
      return;
    }
    this.runOutcomeEmitted.add(sessionId);
    void this.emitRunOutcomeThenPublish(sessionId, info);
  }

  /**
   * Persist the terminal run state, then flush the final visual and automation
   * memory. The outcome goes first: its backend report is what the visual
   * publish is bound to (see `pendingOutcomeReports`). Both publishes are
   * change-gated, so repeated idle events do not create redundant writes.
   */
  private async emitRunOutcomeThenPublish(
    sessionId: string,
    info: TrackedSessionInfo
  ): Promise<void> {
    await this.emitRunOutcomeIfTracked(sessionId, info);
    await this.publishVisualAfterOutcomeReport(sessionId, info);
    await this.enqueueTrackedAutomationSync(sessionId, info, true);
  }

  /**
   * Terminal visual publish: waits for the session's in-flight outcome
   * report, if any, so the run record it creates exists before the visual is
   * bound to it. A session without a report (create sessions, runs whose
   * report already settled) publishes at once.
   */
  private async publishVisualAfterOutcomeReport(
    sessionId: string,
    info: TrackedSessionInfo
  ): Promise<void> {
    await this.pendingOutcomeReports.get(sessionId);
    await this.enqueueVisualPublish(sessionId, info);
  }

  syncTrackedAutomation(sessionId: string): void {
    const info = this.trackedSessions.get(sessionId);
    if (!info) {
      return;
    }

    void this.enqueueTrackedAutomationSync(sessionId, info, false);
  }

  syncAutomation(info: TrackedSessionInfo): void {
    void this.enqueueTrackedAutomationSync(
      `manual:${this.getTrackedSyncKey(info)}`,
      info,
      false
    );
  }

  private onSessionClosed(sessionId: string): void {
    const info = this.trackedSessions.get(sessionId);
    if (!info) {
      this.createOutcomeEvaluated.delete(sessionId);
      this.lastPublishedHtmlFingerprint.delete(sessionId);
      this.visualPublishQueues.delete(sessionId);
      this.runFailedSessions.delete(sessionId);
      this.runOutcomeEmitted.delete(sessionId);
      this.pendingOutcomeReports.delete(sessionId);
      this.completedRunSyncs.delete(sessionId);
      this.userClosedSessions.delete(sessionId);
      this.lastAssistantResponseAt.delete(sessionId);
      return;
    }
    const createOutcomeAlreadyEvaluated =
      this.createOutcomeEvaluated.has(sessionId);
    const runOutcomeAlreadyEmitted = this.runOutcomeEmitted.has(sessionId);
    this.trackedSessions.delete(sessionId);
    this.createOutcomeEvaluated.delete(sessionId);

    logInfo('[Automation] Automation session closed, triggering sync', {
      sessionId,
    });

    // The close-time syncs join the shutdown drain alongside the finalize
    // below: for a setup session they are the only writes that carry the
    // completed or failed setup state to the backend.
    if (info.syncRequiresCompleteStructure) {
      this.trackCloseTimeSync(
        sessionId,
        this.enqueueTrackedAutomationSync(sessionId, info, false)
      );
      if (info.outcome.kind === 'create') {
        // The structure-gated sync above is skipped while the scaffold is
        // incomplete, which is exactly when the closed setup session leaves
        // its marker evaluating to `failed`. Sync unconditionally too so the
        // failed state reaches the doc mirror instead of waiting for the
        // next periodic sweep.
        this.trackCloseTimeSync(
          sessionId,
          this.syncNow({ ignoreCooldown: true })
        );
      }
    } else if (info.outcome.kind !== 'run') {
      // An edit session's edits have no later run on its Computer to carry
      // them, so its close syncs even within another sync's cooldown.
      this.trackCloseTimeSync(
        sessionId,
        this.syncNow({ ignoreCooldown: info.editSession === true })
      );
    }

    this.trackTerminalWrite(
      this.finalizeClosedSession(
        sessionId,
        info,
        createOutcomeAlreadyEvaluated,
        runOutcomeAlreadyEmitted
      ).catch((error) => {
        logWarn('[Automation] Failed to finalize closed session', {
          sessionId,
          cause: error,
        });
      })
    );
  }

  /**
   * Register a close-time terminal write for the shutdown drain. The promise
   * must already carry its own rejection handling.
   */
  private trackTerminalWrite(write: Promise<unknown>): void {
    this.pendingTerminalWrites.add(write);
    void write.finally(() => {
      this.pendingTerminalWrites.delete(write);
    });
  }

  /** Register a close-time list sync for the shutdown drain. */
  private trackCloseTimeSync(sessionId: string, sync: Promise<unknown>): void {
    this.trackTerminalWrite(
      sync.catch((error) => {
        logWarn('[Automation] Failed to sync on session close', {
          sessionId,
          cause: error,
        });
      })
    );
  }

  /**
   * Bounded wait for the in-flight close-time terminal writes. Called by the
   * graceful-shutdown path after the registry teardown closed the tracked
   * sessions: `finalizeClosedSession` runs fire-and-forget, so without this
   * drain the process could exit before the `daemon_restarted` outcome
   * records and backend reports it just stamped were written (AUT-2068).
   */
  async drainTerminalWrites(
    timeoutMs: number = SHUTDOWN_DRAIN_TIMEOUT_MS
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (this.pendingTerminalWrites.size > 0) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        logWarn('[Automation] Shutdown drain timed out with writes pending', {
          pendingCount: this.pendingTerminalWrites.size,
        });
        return;
      }
      let timer: NodeJS.Timeout | undefined;
      const timedOut = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, remainingMs);
        timer.unref?.();
      });
      try {
        await Promise.race([
          Promise.allSettled([...this.pendingTerminalWrites]),
          timedOut,
        ]);
      } finally {
        clearTimeout(timer);
      }
    }
  }

  /**
   * Stamp `daemon_restarted` on the runs the previous daemon process died
   * with: every run session marker still on disk at start names a run whose
   * session got no close event (a hard death skips the backstop above), and
   * whose outcome nothing else on this machine will ever report. The backend
   * would otherwise learn of the run's end only from its 24h hung-run
   * watchdog, and for a run others are chained after, those would wait as
   * long. Each run goes through the ordinary failure path (local record,
   * backend report, metric) with what its transcript says about it,
   * whatever the marker's age and wherever the run ran: the backend reads
   * the run's record, which every chain fan-out stamps, and decides from it
   * whether the chain is still owed (a run the hung-run watchdog or the
   * worker's Idle already fanned out is recorded and nothing more). A run
   * this process already tracks is a marker written by this process, one
   * whose writing process is still alive is another core's live run
   * (`isRunSessionMarkerOwnerAlive`), and one from another organization
   * waits for a start signed into it (the startup sync this follows is what
   * resolved the current one). Never throws: a startup chore must not take
   * the daemon down.
   */
  private async reportInterruptedRuns(): Promise<void> {
    let markers: InFlightRunSessionMarkerRecord[];
    try {
      markers = getInFlightRunSessions(this.homeDir);
    } catch (error) {
      logWarn('[Automation] Failed to list interrupted runs', {
        cause: error,
      });
      return;
    }
    for (const marker of markers) {
      const { sessionId } = marker;
      if (this.trackedSessions.has(sessionId)) {
        continue;
      }
      if (isRunSessionMarkerOwnerAlive(marker)) {
        // Another core on this home (a `droid` beside the Desktop daemon,
        // or the reverse) is running this one; its outcome is that core's
        // to report.
        logInfo('[Automation] Leaving a run marker owned by a live process', {
          automationId: marker.automationId,
          sessionId,
          pid: marker.pid,
        });
        continue;
      }
      if (
        marker.organizationId !== undefined &&
        this.lastResolvedOrganizationId !== undefined &&
        marker.organizationId !== this.lastResolvedOrganizationId
      ) {
        // Another organization's run: reported with this one's credentials
        // it would be refused as a final 404 and the marker lost with it.
        // Left for a start signed into that organization.
        logInfo('[Automation] Leaving a run marker from another organization', {
          automationId: marker.automationId,
          sessionId,
        });
        continue;
      }
      if (!isReportableRunSessionMarker(marker)) {
        // A newer daemon's run: the report contract this build knows cannot
        // carry it, so the marker stays for the daemon that wrote it.
        logWarn(
          '[Automation] Leaving a run marker this version cannot report',
          { automationId: marker.automationId, sessionId }
        );
        continue;
      }
      const info: TrackedSessionInfo = {
        automationId: marker.automationId,
        automationPath: marker.automationPath,
        automationUuid: marker.automationUuid,
        startedAt: marker.startedAt,
        outcome: {
          kind: 'run',
          executionLocation: marker.executionLocation,
          triggerSource: marker.triggerSource,
          ...(marker.chainSource ? { chainSource: marker.chainSource } : {}),
          ...(marker.reservationId !== undefined
            ? { reservationId: marker.reservationId }
            : {}),
        },
      };
      logInfo('[Automation] Reporting run interrupted by restart', {
        automationId: marker.automationId,
        sessionId,
      });
      // Every core on this home sweeps the same markers, and two that start
      // after one crash both find this one with its writer dead. The claim
      // makes one of them its reporter; the other leaves it. Taken, the
      // marker is read again: the first may already have booked and stamped
      // the run (replayed below, not booked again), or delivered and cleared
      // the marker (nothing left to do). A marker that is there but cannot
      // be read throws out of the read, to the catch below: it is not
      // settled, and stays for the next start.
      if (!(await claimRunSessionMarker(this.homeDir, sessionId))) {
        logInfo(
          '[Automation] Leaving a run marker another start is reporting',
          {
            automationId: marker.automationId,
            sessionId,
          }
        );
        continue;
      }
      try {
        const current = readRunSessionMarker(this.homeDir, sessionId);
        if (current === undefined) {
          logInfo('[Automation] Run marker was settled before its claim', {
            automationId: marker.automationId,
            sessionId,
          });
          continue;
        }
        // The first start to find the run books it here (run status, run
        // history, the failed-run count) and then stamps the marker, so a
        // start whose report cannot be delivered leaves a marker that says
        // the booking is done: the next one replays the report alone, or one
        // interrupted run would count as a failure at every offline start.
        // The stamp follows the booking, so a daemon stopped between the two
        // books the run again at worst, never leaves it unbooked.
        const mode =
          current.interruptedAt === undefined
            ? RunFailureReportMode.Recovered
            : RunFailureReportMode.RecoveredReplay;
        // Read once for both the verdict and the output; the failure path
        // reads nothing more, and reports without the output when the read
        // found none to hand or failed.
        const facts: RunTranscriptFacts = {
          ...(await this.readRunTranscript(sessionId, info)),
          transcriptRead: true,
        };
        // A transcript with an answer is not a run that succeeded: the live
        // path records a failed final turn only at the idle grace, so a
        // daemon that died inside it left the turn's receipt as the one
        // record of that failure. Reported as that failure, not as an
        // interruption, or the backend keeps the success the worker's Idle
        // settled over it.
        const { failedTurnReason } = facts;
        this.emitRunFailure(
          sessionId,
          info,
          failedTurnReason !== undefined
            ? classifyAgentTurnRunFailureReason(failedTurnReason)
            : 'daemon_restarted',
          failedTurnReason !== undefined
            ? failedTurnBeforeRestartDetail(failedTurnReason)
            : INTERRUPTED_RUN_DETAIL,
          facts,
          // The marker is the only record that this run still needs
          // reporting: it goes once the backend took the report, so a start
          // while offline leaves it for the next one.
          mode
        );
        // The booking above is synchronous and the report has not had a turn
        // to settle yet, so the stamp cannot revive a marker the delivery
        // already cleared; a run with no report to deliver had its marker
        // cleared in the same turn, and gets no stamp.
        if (
          mode === RunFailureReportMode.Recovered &&
          this.pendingOutcomeReports.has(sessionId)
        ) {
          try {
            markRunSessionInterrupted(
              this.homeDir,
              marker,
              new Date().toISOString()
            );
          } catch (error) {
            logWarn(
              '[Automation] Failed to stamp a run marker as interrupted',
              {
                automationId: marker.automationId,
                sessionId,
                cause: error,
              }
            );
          }
        }
        await this.pendingOutcomeReports.get(sessionId);
      } catch (error) {
        logWarn('[Automation] Failed to report interrupted run', {
          automationId: marker.automationId,
          sessionId,
          cause: error,
        });
      } finally {
        // The report has settled either way: delivered (marker cleared) or
        // left for the next start, which may be another core's.
        await releaseRunSessionMarker(this.homeDir, sessionId);
        // No session will close to drop these.
        this.runFailedSessions.delete(sessionId);
        this.pendingOutcomeReports.delete(sessionId);
      }
    }
  }

  /**
   * On session close, publish any final visual change (the run may have
   * updated VISUAL.html after the last idle) and emit the run/create outcome
   * exactly once. Publishing is change-gated, so this is a no-op upload when
   * the visual already matches what was last published during the session.
   */
  private async finalizeClosedSession(
    sessionId: string,
    info: TrackedSessionInfo,
    createOutcomeAlreadyEvaluated: boolean,
    runOutcomeAlreadyEmitted: boolean
  ): Promise<void> {
    try {
      // The idle boundary is the primary completion signal
      // (evaluateRunOutcome). A close without a prior idle-boundary
      // emission means the run never completed a turn (crash, kill, closed
      // mid-run), so the backstop records a terminal failure rather than
      // treating "session closed" as success. Skipped when an in-session
      // failure already emitted (runFailedSessions) so one run cannot
      // produce two RUN_FAILED counts. The failure is attributed at stamp
      // time (AUT-2068): user close, daemon shutdown, or suspend/resume
      // each get their own sub-reason; the residual stays
      // closed_before_completion. Stamped before the visual publication so
      // a graceful daemon shutdown persists the attribution even if the
      // process exits before the upload finishes.
      if (
        info.outcome.kind === 'run' &&
        !runOutcomeAlreadyEmitted &&
        !this.runFailedSessions.has(sessionId)
      ) {
        const reason = this.classifyClosedSessionFailure(
          sessionId,
          info.outcome.executionLocation,
          info.startedAt
        );
        this.emitRunFailure(
          sessionId,
          info,
          reason,
          buildClosedSessionDetail(reason, info.startedAt)
        );
      }
      await this.publishVisualAfterOutcomeReport(sessionId, info);
      if (info.outcome.kind === 'run') {
        await this.enqueueTrackedAutomationSync(sessionId, info, true);
      } else if (
        info.outcome.kind === 'create' &&
        !createOutcomeAlreadyEvaluated
      ) {
        await this.emitCreateOutcome(info);
      }
    } finally {
      this.lastPublishedHtmlFingerprint.delete(sessionId);
      this.runFailedSessions.delete(sessionId);
      this.runOutcomeEmitted.delete(sessionId);
      this.pendingOutcomeReports.delete(sessionId);
      this.completedRunSyncs.delete(sessionId);
      this.userClosedSessions.delete(sessionId);
      this.lastAssistantResponseAt.delete(sessionId);
    }
  }

  private enqueueTrackedAutomationSync(
    sessionId: string,
    info: TrackedSessionInfo,
    terminalRunFlush: boolean
  ): Promise<void> {
    const key = this.getTrackedSyncKey(info);
    const previous = this.trackedSyncQueues.get(key) ?? Promise.resolve();
    const next = previous
      .catch((error) => {
        logWarn('[Automation] Previous tracked automation sync failed', {
          cause: error,
        });
      })
      .then(() =>
        this.syncTrackedAutomationIfReady(sessionId, info, terminalRunFlush)
      );

    this.trackedSyncQueues.set(key, next);
    const cleanup = () => {
      if (this.trackedSyncQueues.get(key) === next) {
        this.trackedSyncQueues.delete(key);
      }
    };
    void next.then(cleanup, cleanup);
    return next;
  }

  private getTrackedSyncKey(info: TrackedSessionInfo): string {
    return info.automationUuid ?? info.automationId ?? info.automationPath;
  }

  private enqueueVisualPublish(
    sessionId: string,
    info: TrackedSessionInfo
  ): Promise<void> {
    if (info.editSession) {
      return Promise.resolve();
    }
    const previous =
      this.visualPublishQueues.get(sessionId) ?? Promise.resolve();
    const next = previous
      .catch((error) => {
        logWarn('[Automation] Previous visual publish failed', {
          cause: error,
        });
      })
      .then(() => this.publishVisualIfChanged(sessionId, info));

    this.visualPublishQueues.set(sessionId, next);
    const cleanup = () => {
      if (this.visualPublishQueues.get(sessionId) === next) {
        this.visualPublishQueues.delete(sessionId);
      }
    };
    void next.then(cleanup, cleanup);
    return next;
  }

  private async syncTrackedAutomationIfReady(
    sessionId: string,
    info: TrackedSessionInfo,
    terminalRunFlush: boolean
  ): Promise<void> {
    try {
      if (
        terminalRunFlush &&
        info.outcome.kind === 'run' &&
        this.completedRunSyncs.has(sessionId)
      ) {
        return;
      }
      if (
        info.outcome.kind === 'run' &&
        readAutomationState(info.automationPath)?.lastRunSessionId !== sessionId
      ) {
        logInfo('[Automation] Skipping sync superseded by another run', {
          sessionId,
          automationId: info.automationId,
        });
        return;
      }

      // This discovery is handed to syncNow, whose own stamp-before-discovery
      // ordering therefore cannot protect it: a setup session that reaches
      // idle before any marker evaluation stamped its identity would have
      // discovery mint a fresh id here and sync it as a duplicate.
      this.evaluatePendingSetups();
      const { discoverAllAutomations } =
        await import('@factory/droid-core/automations');
      const discovery = await discoverAllAutomations(this.homeDir);
      const descriptor = discovery.automations.find((automation) =>
        this.matchesTrackedAutomation(automation, info)
      );

      if (
        !descriptor ||
        !descriptor.isValid ||
        !this.hasCompleteAutomationStructure(descriptor)
      ) {
        logInfo(
          '[Automation] Skipping tracked automation sync until scaffold is complete',
          {
            sessionId,
            automationId: info.automationId,
          }
        );
        return;
      }

      logInfo('[Automation] Syncing tracked automation', {
        sessionId,
        automationId: info.automationId,
      });

      const synced = await this.syncNow({
        ignoreCooldown: true,
        discovery: {
          ...discovery,
          automations: [descriptor],
          validCount: 1,
          invalidCount: 0,
        },
        ...(info.outcome.kind === 'run' && {
          expectedRun: {
            automationPath: info.automationPath,
            sessionId,
          },
        }),
      });
      if (synced && terminalRunFlush && info.outcome.kind === 'run') {
        this.completedRunSyncs.add(sessionId);
      }
    } catch (error) {
      logWarn('[Automation] Failed to sync tracked automation', {
        cause: error,
      });
    }
  }

  private matchesTrackedAutomation(
    descriptor: AutomationDescriptor,
    info: TrackedSessionInfo
  ): boolean {
    return (
      descriptor.path === info.automationPath ||
      descriptor.id === info.automationId ||
      descriptor.config?.id === info.automationUuid ||
      descriptor.config?.id === info.automationId
    );
  }

  private hasCompleteAutomationStructure(
    descriptor: ValidAutomationDescriptor
  ): boolean {
    return (
      descriptor.structure.hasHeartbeat &&
      descriptor.structure.hasVisual &&
      descriptor.structure.hasMemoryDir &&
      descriptor.structure.hasReportsDir
    );
  }

  /**
   * Publish the automation's VISUAL.html (snapshot to `visuals/<sessionId>.html`
   * and upload to the backend) when it differs from what was last published for
   * this session. Safe to call on every idle: it no-ops when the on-disk visual
   * is unchanged or missing, so later-turn edits within a single run reliably
   * reach the dashboard without redundant uploads. Outcome metrics are emitted
   * by the caller, not here.
   */
  private async publishVisualIfChanged(
    sessionId: string,
    info: TrackedSessionInfo
  ): Promise<void> {
    const visualSrc = path.join(info.automationPath, AUTOMATION_VISUAL_FILE);

    let content: string;
    try {
      content = await fs.promises.readFile(visualSrc, 'utf-8');
    } catch (readError) {
      logWarn('[Automation] No VISUAL.html found', {
        cause: readError,
      });
      return;
    }

    const fingerprint = `${sha256Hex(content)}:${Buffer.byteLength(content, 'utf-8')}`;
    if (this.lastPublishedHtmlFingerprint.get(sessionId) === fingerprint) {
      return;
    }

    // Defensive: constrain sessionId to a safe filename component before
    // composing the snapshot path so a malformed/adversarial id can't
    // traverse outside the visuals directory (e.g. `../../etc/passwd`).
    const safeSessionId = sanitizeSessionIdForFilename(sessionId);
    if (!safeSessionId) {
      logWarn(
        '[Automation] Skipping visual snapshot: session id has no safe filename component',
        { sessionId }
      );
      this.emitRunFailure(sessionId, info, 'invalid_session_id');
      return;
    }

    try {
      // Evaluate the policy for observability but never block publishing:
      // the next scheduled run re-checks VISUAL.html before dispatch and
      // can rebuild, so an imperfect visual is better than a stale one.
      const decision = decideVisualPolicy({
        existingHtml: content,
        isFirstRun: false,
      });
      if (decision.branch === VisualPolicyBranch.Rebuild) {
        // Log-only for local-generation visibility. The visual-compliance
        // counters are emitted solely by the backend publish gate (the single
        // chokepoint for published visuals); emitting here too would
        // double-count the same visual across the daemon and backend sinks.
        logWarn(
          '[Automation] Publishing non-compliant visual; next run will rebuild',
          {
            automationId: info.automationId,
            sessionId,
            // eslint-disable-next-line factory/no-nested-log-metadata -- policy decision branch + issue ids consumed as a unit
            value: {
              branch: decision.branch,
              issues: decision.issues.map((issue) => issue.id),
            },
          }
        );
      }
      const visualsDir = path.resolve(info.automationPath, 'visuals');
      const visualDst = path.resolve(visualsDir, `${safeSessionId}.html`);
      // Belt-and-braces: even after sanitization, ensure the resolved path
      // is contained within visualsDir before any write.
      if (!visualDst.startsWith(`${visualsDir}${path.sep}`)) {
        logWarn(
          '[Automation] Refusing to snapshot visual outside visuals dir',
          { sessionId, path: visualDst, directory: visualsDir }
        );
        return;
      }

      await fs.promises.mkdir(visualsDir, { recursive: true });
      await fs.promises.writeFile(visualDst, content, 'utf-8');
      await this.pruneVisuals(visualsDir, VISUAL_RETENTION_COUNT);

      logInfo('[Automation] Visual snapshot saved', {
        sessionId,
        automationId: info.automationId,
      });

      // Upload to S3 if authenticated (auth + URL resolved inside helper). A
      // customer deployment has no visual store: the on-disk snapshot is the
      // publish there, and the fingerprint below is recorded so an unchanged
      // visual is not rewritten on every idle. Airgap has no store either.
      if (
        info.automationUuid &&
        !this.runtimeAuthConfig.airgapEnabled &&
        !getCustomerPremOrigin(this.runtimeAuthConfig)
      ) {
        try {
          const uploaded = await uploadVisualToBackend(
            info.automationUuid,
            sessionId,
            content,
            this.apiBaseUrl,
            this.runtimeAuthConfig
          );
          if (uploaded === false) {
            return;
          }
        } catch (error) {
          // Network errors to S3/backend are transient and should not page
          // Sentry; they're expected during network blips.
          logWarn('[Automation] Failed to upload visual to S3', {
            cause: error,
          });
          return;
        }
      }

      this.lastPublishedHtmlFingerprint.set(sessionId, fingerprint);
    } catch (writeError) {
      logWarn('[Automation] Failed to publish visual snapshot', {
        cause: writeError,
      });
    }
  }

  private async emitRunOutcomeIfTracked(
    sessionId: string,
    info: TrackedSessionInfo
  ): Promise<void> {
    if (info.outcome.kind !== 'run') {
      return;
    }
    const runLabels = buildAutomationRunLabels({
      executionLocation: info.outcome.executionLocation,
      triggerSource: info.outcome.triggerSource,
    });

    // Persist the terminal outcome deterministically so customer-facing health
    // no longer depends on the agent writing state.json. Only write success
    // when no failure was emitted earlier in the session; otherwise this close
    // event would clobber a real `failure` with a false `success`.
    if (!this.runFailedSessions.has(sessionId)) {
      if (!this.lastAssistantResponseAt.has(sessionId)) {
        // Backstop for "no turn outcome at all": the session settled with no
        // recorded turn failure but the agent never said anything, so a
        // success record would be a lie (green run history row, reset
        // failure streaks, no owner alert). Recorded turn failures never
        // reach this branch — the runFailedSessions guard above outranks it.
        this.emitRunFailure(
          sessionId,
          info,
          'no_assistant_response',
          'The run finished without producing any assistant output.'
        );
      } else {
        this.persistRunStatus(sessionId, info, AutomationRunStatus.Success);
        clearRunSessionMarker(this.homeDir, sessionId);
        this.persistRunOutcomeRecord(info, {
          sessionId,
          status: 'success',
          completedAt: new Date().toISOString(),
          hadAssistantResponse: true,
        });
        // Successes have no outcome POST of their own (failures ride
        // runs/failure), so the verdict is merged onto the backend run
        // record here; it is what lets the warehouse stop re-deriving
        // no_assistant_response from persisted chat messages, which falsely
        // fails runs whose messages never land (AUT-2072). It joins the
        // shutdown drain like the failure report: for routed orgs it is the
        // write that settles the backend run record, so a daemon exiting
        // right behind a finished run must not drop it. Airgap has no run
        // record to settle.
        if (info.automationUuid && !this.runtimeAuthConfig.airgapEnabled) {
          const { automationUuid, outcome } = info;
          const {
            executionLocation,
            triggerSource,
            chainSource,
            reservationId,
          } = outcome;
          const sendVerdict = (read: RunTranscriptRead | undefined) =>
            recordRunVerdictToBackend(
              automationUuid,
              {
                sessionId,
                hadAssistantResponse: true,
                ...(chainSource ? { chainSource } : {}),
                ...(reservationId !== undefined ? { reservationId } : {}),
                ...runOutputFields(read),
              },
              this.apiBaseUrl,
              this.runtimeAuthConfig
            );
          // The output rides the verdict only when the backend asked for
          // it; the word that it stays on this machine rides regardless,
          // since the chain-source set is as old as the last sync and the
          // backend may already hold an edge this daemon has not heard of.
          const report = this.readRunTranscript(
            sessionId,
            info,
            this.chainSourceAutomationIds.has(automationUuid)
              ? RunTranscriptReadMode.Output
              : RunTranscriptReadMode.Decision
          )
            .then(sendVerdict)
            .catch((error) => {
              logWarn('[Automation] Failed to record run verdict', {
                automationId: info.automationId,
                cause: error,
              });
              // The failure counter's twin: the run succeeded here, but the
              // org's run record never heard so. For a prem-routed org that
              // record is never created, and for a chain source the runs
              // after it never start. Expected zero; alertable.
              Metrics.addToCounter(
                Metric.AUTOMATION_RUN_VERDICT_REPORT_REJECTED,
                1,
                {
                  ...buildAutomationRunFailureLabels({
                    executionLocation,
                    triggerSource,
                    error,
                  }),
                  sessionId,
                }
              );
            });
          this.trackTerminalWrite(report);
          this.pendingOutcomeReports.set(sessionId, report);
        }
        // Execution signal. Kept inside the not-failed guard: a run whose
        // final agent turn errored (recordAgentTurnFailure) already counted
        // toward AUTOMATION_RUN_FAILED, and counting it here too would
        // double-book the run across both outcome counters.
        Metrics.addToCounter(Metric.AUTOMATION_RUN_SUCCEEDED, 1, runLabels);
      }
    }

    // Artifact signal: did this run produce or refresh a visual?
    await this.emitVisualArtifact(
      Metric.AUTOMATION_RUN_VISUAL_ARTIFACT,
      info,
      runLabels
    );
  }

  private async emitCreateOutcome(info: TrackedSessionInfo): Promise<void> {
    if (info.outcome.kind !== 'create') {
      return;
    }
    const baseLabels = buildAutomationRunLabels({
      executionLocation: info.outcome.executionLocation,
    });

    // Execution signal: reaching the create-outcome path means the create
    // session completed. Execution success is intentionally independent of
    // the visual; artifact presence (below) and brand compliance (emitted by
    // the backend publish gate) are layered quality signals, not gates.
    Metrics.addToCounter(Metric.AUTOMATION_CREATE_SUCCEEDED, 1, baseLabels);

    // Artifact signal: did this create produce or refresh a visual?
    await this.emitVisualArtifact(
      Metric.AUTOMATION_CREATE_VISUAL_ARTIFACT,
      info,
      baseLabels
    );
  }

  /**
   * Emit the artifact signal for a completed run/create: did the session
   * produce or refresh a visual? Compares the visual baseline captured at
   * session start against the current on-disk visuals and buckets the result
   * as `visual_present` / `visual_missing` / `visual_unchanged`. Shared by
   * both outcome emitters so the bucketing stays in one place.
   */
  private async emitVisualArtifact(
    metric: Metric,
    info: TrackedSessionInfo,
    baseLabels: Record<string, string>
  ): Promise<void> {
    if (info.outcome.kind === 'none') {
      return;
    }
    const current = await AutomationSyncService.captureVisualBaseline(
      info.automationPath
    );
    const changedVisualFile = getChangedVisualFile(
      info.outcome.visualBaseline,
      current
    );
    const artifact = changedVisualFile
      ? 'visual_present'
      : Object.keys(current).length === 0
        ? 'visual_missing'
        : 'visual_unchanged';
    Metrics.addToCounter(metric, 1, {
      ...baseLabels,
      artifact,
      ...(changedVisualFile ? { visualFile: changedVisualFile } : {}),
    });
  }

  /**
   * Persist the terminal `lastRunStatus` to the automation's state.json.
   * Daemon-owned and deterministic (replaces the agent writing this field).
   * Best-effort: a state-write failure must never block outcome metrics or
   * session teardown.
   */
  private persistRunStatus(
    sessionId: string,
    info: TrackedSessionInfo,
    status: AutomationRunStatus
  ): void {
    try {
      if (
        readAutomationState(info.automationPath)?.lastRunSessionId !== sessionId
      ) {
        return;
      }
      writeAutomationState(info.automationPath, { lastRunStatus: status });
    } catch (error) {
      logWarn('[Automation] Failed to persist lastRunStatus', {
        automationId: info.automationId,
        ...describeRunRecordFailure(error),
      });
    }
  }

  /**
   * Record that the session's final agent turn ended in a terminal error
   * (LLM transport failure, model auth failure, usage exhaustion, …) instead
   * of completing. Called by the outcome tracker at the idle boundary, before
   * evaluateRunOutcome, so the terminal status resolves to `failure` rather
   * than the legacy settled-implies-success default. Once-per-session and
   * ignored after the outcome already emitted. The reason carries the
   * per-class failure the client classified; `agent_error` is the residual.
   */
  /**
   * Record that the session just produced a live assistant message, reported
   * by the outcome tracker's CREATE_MESSAGE watcher for every one, so the
   * latest is what is kept. Deliberately keyed off the in-session
   * notification stream and never persisted chat messages: some real,
   * working runs never persist their assistant output (AUT-2072), and a
   * persistence-derived check would falsely fail them.
   */
  recordAssistantResponse(sessionId: string): void {
    const info = this.trackedSessions.get(sessionId);
    if (!info || info.outcome.kind !== 'run') {
      return;
    }
    this.lastAssistantResponseAt.set(sessionId, Date.now());
  }

  /**
   * Persist the backend's target-session verdicts into each automation's
   * state, where shared-session delivery reads them. Only called for a sync
   * the backend answered. An automation answered without a verdict keeps its
   * cached one: the backend omits the entry when it could not re-check the
   * session, and reports a cleared or refused target explicitly. The one
   * exception is a file that names no target any more, whose stale verdict
   * must not re-arm delivery if the same session is named again before the
   * next sync answers.
   */
  private static applyTargetSessionVerdicts(
    verdicts: Record<string, AutomationSyncTargetSession>,
    descriptors: ValidAutomationDescriptor[]
  ): void {
    for (const descriptor of descriptors) {
      const verdict = verdicts[descriptor.config.id ?? descriptor.id];
      try {
        if (!verdict) {
          if (
            !descriptor.config.targetSessionId &&
            readAutomationState(descriptor.path)?.targetSession
          ) {
            writeAutomationState(descriptor.path, { targetSession: undefined });
          }
          continue;
        }
        writeAutomationState(descriptor.path, {
          targetSession: {
            targetSessionId: verdict.targetSessionId,
            status: verdict.status,
          },
        });
      } catch (error) {
        logWarn('[Automation] Failed to persist target verdict', {
          automationId: descriptor.config.id ?? descriptor.id,
          cause: error,
        });
      }
    }
  }

  /**
   * Remember which of the automations this sync reported the backend named
   * as chain sources. Scoped to the reported ids, like the other per-sync
   * bookkeeping: an id this sync did not carry keeps its flag.
   */
  private applyChainSources(
    chainSources: string[],
    reportedIds: string[]
  ): void {
    const named = new Set(chainSources);
    for (const id of reportedIds) {
      if (named.has(id)) {
        this.chainSourceAutomationIds.add(id);
      } else {
        this.chainSourceAutomationIds.delete(id);
      }
    }
  }

  /**
   * A delivered report the backend refuses as not found or forbidden means
   * the cloud record no longer accepts this target session, so its cached
   * confirmation is dropped: later runs are skipped until a sync confirms a
   * target again.
   */
  private static dropTargetSessionConfirmation(
    automationPath: string,
    targetSessionId: string
  ): void {
    try {
      const cached = readAutomationState(automationPath)?.targetSession;
      if (cached?.targetSessionId === targetSessionId) {
        writeAutomationState(automationPath, { targetSession: undefined });
      }
    } catch (error) {
      logWarn('[Automation] Failed to drop target confirmation', {
        cause: error,
      });
    }
  }

  /**
   * Settle one shared-session run (an automation with `targetSessionId`):
   * write its local run record, keyed by run id because every run shares the
   * target session, and report it to the backend. Such a run is never a
   * tracked session here: its outcome is the delivery itself, not the turn
   * the target session goes on to run.
   */
  recordSharedSessionRun({
    automationPath,
    automationUuid,
    report,
    skippedDetail,
  }: {
    automationPath: string;
    automationUuid: string | undefined;
    report: RecordRunDeliveryRequest;
    /**
     * Set for a run skipped before delivery: it is settled locally with this
     * detail like any other run, and never reported to the backend.
     */
    skippedDetail?: string;
  }): Promise<void> {
    try {
      recordRunOutcome(automationPath, {
        sessionId: report.sessionId,
        runId: report.runId,
        startedAt: new Date(report.startedAt).toISOString(),
        status: report.status === 'delivered' ? 'success' : 'failure',
        completedAt: new Date(report.completedAt).toISOString(),
        ...(skippedDetail !== undefined && { errorMessage: skippedDetail }),
        ...(report.reason ? { failureReason: report.reason } : {}),
      });
    } catch (error) {
      logWarn('[Automation] Failed to record shared-session run', {
        runId: report.runId,
        ...describeRunRecordFailure(error),
      });
    }
    AutomationSyncService.persistSharedSessionRunState(automationPath, report);
    if (!automationUuid || skippedDetail !== undefined) {
      return Promise.resolve();
    }
    const write = this.resolveHostId().then((hostId) => {
      // Names the machine that ran the run, whichever machine ends up
      // sending the queued report: the backend refuses a run report from a
      // machine that does not own the automation.
      const stamped = hostId === undefined ? report : { ...report, hostId };
      // Queued before the first attempt so a report lost to a crash, an
      // outage or a missing token is replayed until the backend answers it.
      AutomationSyncService.updatePendingRunReports(
        automationPath,
        (reports) => [
          ...reports.filter((pending) => pending.runId !== report.runId),
          stamped,
        ]
      );
      return this.sendDueRunReports({
        automationPath,
        automationUuid,
        newReport: stamped,
      });
    });
    this.trackTerminalWrite(write);
    return write;
  }

  /**
   * The run-state fields registerAutomationRun and persistRunStatus write for
   * a run session, for a shared-session run that never registers one. A
   * manual delivery would otherwise leave the scheduler's lastRunAt anchor
   * behind, and the poller would dispatch a duplicate catch-up run for a slot
   * this one already covered.
   */
  private static persistSharedSessionRunState(
    automationPath: string,
    report: RecordRunDeliveryRequest
  ): void {
    try {
      const state = readAutomationState(automationPath);
      const lastRunAt = new Date(report.startedAt).toISOString();
      const previousLastRunAt = state?.lastRunAt
        ? Date.parse(state.lastRunAt)
        : Number.NaN;
      writeAutomationState(automationPath, {
        runCount: (state?.runCount ?? 0) + 1,
        // A slower delivery settling after a newer dispatch must not move
        // the schedule anchor back.
        ...(!(previousLastRunAt > report.startedAt) && { lastRunAt }),
        lastRunId: report.runId,
        lastRunSessionId: report.sessionId,
        lastRunStatus:
          report.status === 'delivered'
            ? AutomationRunStatus.Success
            : AutomationRunStatus.Failure,
      });
    } catch (error) {
      logWarn('[Automation] Failed to persist shared-session run state', {
        runId: report.runId,
        ...describeRunRecordFailure(error),
      });
    }
  }

  /**
   * Rewrite the automation's queue of shared-session run reports the backend
   * has not answered yet, within PENDING_RUN_REPORTS_LIMIT.
   */
  private static updatePendingRunReports(
    automationPath: string,
    update: (reports: PendingRunReport[]) => PendingRunReport[]
  ): void {
    try {
      const { reports, unreadable } =
        AutomationSyncService.readPendingRunReports(automationPath);
      const { kept, dropped } = capPendingRunReports(update(reports));
      writeAutomationState(automationPath, {
        pendingRunReports: [...kept, ...unreadable],
      });
      if (dropped.length > 0) {
        logWarn(
          '[Automation] Dropped unsent run reports over the queue limit',
          { deletedCount: dropped.length, pendingCount: kept.length }
        );
        noteRunRecords(
          automationPath,
          new Set(dropped.map((report) => report.runId)),
          DROPPED_RUN_REPORT_NOTE
        );
      }
    } catch (error) {
      logWarn(
        '[Automation] Failed to update pending run reports',
        describeRunRecordFailure(error)
      );
    }
  }

  /**
   * The queued reports, and the entries this version cannot read at all,
   * which are kept as they are rather than dropped on the next rewrite.
   */
  private static readPendingRunReports(automationPath: string): {
    reports: PendingRunReport[];
    unreadable: unknown[];
  } {
    const stored = readAutomationState(automationPath)?.pendingRunReports ?? [];
    const reports: PendingRunReport[] = [];
    const unreadable: unknown[] = [];
    for (const entry of stored) {
      const parsed = PendingRunReportSchema.safeParse(entry);
      if (parsed.success) {
        reports.push(parsed.data);
      } else {
        unreadable.push(entry);
      }
    }
    return { reports, unreadable };
  }

  /**
   * Send one queued run report. It leaves the queue once the backend
   * acknowledges it, or refuses it for good (TERMINAL_RUN_REPORT_STATUSES);
   * any other failure keeps it queued and backs off its next replay.
   * Resolves to whether the report left the queue.
   */
  private async sendRunReport({
    automationPath,
    automationUuid,
    report,
  }: {
    automationPath: string;
    automationUuid: string;
    report: RecordRunDeliveryRequest;
  }): Promise<boolean> {
    if (this.runReportsInFlight.has(report.runId)) {
      return false;
    }
    // No backend can take the report in airgap, so replaying it is pointless.
    if (this.runtimeAuthConfig.airgapEnabled) {
      this.settleRunReport(automationPath, report.runId);
      return true;
    }
    this.runReportsInFlight.add(report.runId);
    try {
      await recordRunDeliveryToBackend(
        automationUuid,
        report,
        this.apiBaseUrl,
        this.runtimeAuthConfig
      );
      this.settleRunReport(automationPath, report.runId);
    } catch (error) {
      const statusCode = getResponseStatus(error);
      if (!isTerminalRunReportStatus(statusCode)) {
        const attempts =
          (this.runReportBackoff.get(report.runId)?.attempts ?? 0) + 1;
        this.runReportBackoff.set(report.runId, {
          attempts,
          nextAttemptAt:
            Date.now() +
            Math.min(
              RUN_REPORT_REPLAY_BASE_MS * 2 ** (attempts - 1),
              RUN_REPORT_REPLAY_MAX_MS
            ),
        });
        logWarn(
          '[Automation] Run delivery report not acknowledged; will replay',
          {
            runId: report.runId,
            attempt: attempts,
            cause: error,
          }
        );
        return false;
      }
      this.settleRunReport(automationPath, report.runId);
      if (
        report.status === 'delivered' &&
        (statusCode === 403 || statusCode === 404)
      ) {
        AutomationSyncService.dropTargetSessionConfirmation(
          automationPath,
          report.sessionId
        );
      }
      logWarn('[Automation] Backend refused a run delivery report', {
        runId: report.runId,
        statusCode,
        cause: error,
      });
    } finally {
      this.runReportsInFlight.delete(report.runId);
    }
    return true;
  }

  private settleRunReport(automationPath: string, runId: string): void {
    this.runReportBackoff.delete(runId);
    AutomationSyncService.updatePendingRunReports(automationPath, (reports) =>
      reports.filter((pending) => pending.runId !== runId)
    );
  }

  /**
   * Replay the queued run reports whose backoff has elapsed. Runs after a
   * sync the backend answered, so a queue left by an outage or a restart
   * drains once the backend is reachable again. Only for the automations
   * that sync carried: one it left out got no ownership answer.
   */
  private replayPendingRunReports(
    descriptors: ValidAutomationDescriptor[]
  ): void {
    for (const descriptor of descriptors) {
      const automationUuid = descriptor.config.id;
      // The owner sends the reports queued for an automation another machine
      // owns; replaying them here would also rewrite the queue in a folder
      // the owner may share.
      if (
        !automationUuid ||
        this.automationIdsOwnedElsewhere.has(automationUuid)
      ) {
        continue;
      }
      this.trackTerminalWrite(
        this.sendDueRunReports({
          automationPath: descriptor.path,
          automationUuid,
        })
      );
    }
  }

  /**
   * Send an automation's queued reports one at a time and oldest first, after
   * any send already running for it, stopping at the first one still waiting
   * for the backend. A newer report never lands before an older one, which
   * would leave the backend's failure streak wrong: failures sent past an
   * unacknowledged success count toward auto-pause as if it never happened.
   * A report this version cannot send is skipped, not waited on. Different
   * automations still send in parallel.
   */
  private sendDueRunReports({
    automationPath,
    automationUuid,
    newReport,
  }: {
    automationPath: string;
    automationUuid: string;
    newReport?: RecordRunDeliveryRequest;
  }): Promise<void> {
    const previous =
      this.runReportSendChains.get(automationPath) ?? Promise.resolve();
    const next = previous
      .then(async () => {
        const { reports, unreadable } =
          AutomationSyncService.readPendingRunReports(automationPath);
        const byRunId = new Map<string, PendingRunReport>(
          reports.map((report) => [report.runId, report])
        );
        // Sent even if queueing it failed, so a broken state file cannot
        // swallow a fresh report.
        if (newReport) {
          byRunId.set(newReport.runId, newReport);
        }
        let unsendableCount = unreadable.length;
        for (const pending of sortRunReportsOldestFirst([
          ...byRunId.values(),
        ])) {
          const request = RecordRunDeliveryRequestSchema.safeParse(pending);
          if (!request.success) {
            unsendableCount++;
            continue;
          }
          if (
            (this.runReportBackoff.get(pending.runId)?.nextAttemptAt ?? 0) >
            Date.now()
          ) {
            break;
          }
          const settled = await this.sendRunReport({
            automationPath,
            automationUuid,
            report: request.data,
          });
          if (!settled) {
            break;
          }
        }
        if (unsendableCount > 0) {
          logWarn(
            '[Automation] Kept queued run reports this version cannot send',
            { automationId: automationUuid, pendingCount: unsendableCount }
          );
        }
      })
      .catch((error: unknown) => {
        logWarn('[Automation] Failed to send pending run reports', {
          automationId: automationUuid,
          cause: error,
        });
      });
    this.runReportSendChains.set(automationPath, next);
    void next.then(() => {
      if (this.runReportSendChains.get(automationPath) === next) {
        this.runReportSendChains.delete(automationPath);
      }
    });
    return next;
  }

  recordAgentTurnFailure(
    sessionId: string,
    errorMessage?: string,
    reason: AgentTurnRunFailureReason = AgentTurnRunFailureReason.AgentError
  ): void {
    const info = this.trackedSessions.get(sessionId);
    if (!info || info.outcome.kind !== 'run') {
      return;
    }
    // A run that spanned a host sleep / computer pause surfaces on wake as a
    // transport error: the in-flight LLM socket is dead and the retries
    // fire while the network is still reconnecting, so the client reports a
    // timeout or connection failure and the turn ends here, before the
    // close-time backstop that knows about the suspend ever runs. Stamp the
    // suspend cause instead, so the run is not read as a model failure.
    // Only the transport-shaped classes qualify; a definitive provider
    // answer or a user action keeps its own reason.
    const suspendReason = SUSPEND_ATTRIBUTABLE_TURN_REASONS.has(reason)
      ? this.classifySuspendedRunFailure(
          sessionId,
          info.outcome.executionLocation,
          info.startedAt
        )
      : undefined;
    if (suspendReason) {
      this.recordRunFailure(
        sessionId,
        suspendReason,
        buildSuspendedTurnDetail(suspendReason, info.startedAt, errorMessage)
      );
      return;
    }
    this.recordRunFailure(sessionId, reason, errorMessage);
  }

  recordMcpRunFailure(
    sessionId: string,
    reason: McpRunFailureReason,
    detail: string
  ): void {
    this.recordRunFailure(sessionId, reason, detail);
  }

  /**
   * Record that a scheduled run's dispatch failed after its session was
   * registered (visual policy, outcome-tracker setup, prompt delivery). The
   * dispatcher closes the session right after; stamping first keeps the
   * dispatch error as the reason instead of the close-time residual, and
   * the run stays session-backed, so the poller's session-less dispatch
   * failure record is not written for it as well.
   */
  recordDispatchFailureAfterRegistration(
    sessionId: string,
    reason: Exclude<
      AutomationDispatchFailureReason,
      'dispatch_skipped' | 'dispatch_failed'
    >,
    errorMessage?: string
  ): void {
    this.recordRunFailure(sessionId, reason, errorMessage);
  }

  /**
   * Record that a headless run session hit the daemon's run-duration cap
   * without ever settling idle. Headless runs opt out of the registry's
   * inactivity reaper, so this cap is the one close the daemon still
   * initiates on its own; the detail names it so the owner's alert says why
   * the run was cut off instead of the generic "interrupted" line.
   * Once-per-session and ignored after the outcome already emitted, like
   * every other run failure.
   */
  recordRunMaxDurationExceeded(sessionId: string, maxDurationMs: number): void {
    const hours = Math.round(maxDurationMs / 3_600_000);
    this.recordRunFailure(
      sessionId,
      'closed_before_completion',
      `The run was still going after ${hours} hour${hours === 1 ? '' : 's'}, the maximum for a single automation run, and was closed by the daemon.`
    );
  }

  private recordRunFailure(
    sessionId: string,
    reason: FailureReason,
    detail?: string
  ): void {
    const info = this.trackedSessions.get(sessionId);
    if (!info || info.outcome.kind !== 'run') {
      return;
    }
    if (
      this.runOutcomeEmitted.has(sessionId) ||
      this.runFailedSessions.has(sessionId)
    ) {
      return;
    }
    this.emitRunFailure(sessionId, info, reason, detail);
  }

  /**
   * `facts` is what the stamp knows of the transcript. The live default is
   * the CREATE_MESSAGE verdict; the restart path passes what it read off the
   * transcript instead, and nothing when it could not read it, so a dead
   * session is never reported as silent just because nobody watched it.
   * `mode` is how the daemon came to report: the restart sweep's report
   * says the run was found ended (`recovered`) and keeps the run's session
   * marker until the backend took it (see `RunFailureReportMode`); the live
   * path, the shutdown backstop's `daemon_restarted` included, never says
   * so and clears the marker at once.
   */
  private emitRunFailure(
    sessionId: string,
    info: TrackedSessionInfo,
    reason: FailureReason,
    errorMessage?: string,
    facts: RunTranscriptFacts = {
      hadAssistantResponse: this.lastAssistantResponseAt.has(sessionId),
    },
    mode: RunFailureReportMode = RunFailureReportMode.Live
  ): void {
    if (info.outcome.kind !== 'run') {
      return;
    }
    const { hadAssistantResponse } = facts;
    const recovered = isRecoveredRunReport(mode);
    const books = booksRunLocally(mode);
    this.runFailedSessions.add(sessionId);
    const clearMarker = () => clearRunSessionMarker(this.homeDir, sessionId);
    if (!recovered) {
      clearMarker();
    }
    if (books) {
      this.persistRunStatus(sessionId, info, AutomationRunStatus.Failure);
      this.persistRunOutcomeRecord(info, {
        sessionId,
        status: 'failure',
        completedAt: new Date().toISOString(),
        failureReason: reason,
        ...(errorMessage ? { errorMessage: truncateDetail(errorMessage) } : {}),
        ...(hadAssistantResponse !== undefined ? { hadAssistantResponse } : {}),
      });
    }
    // Session-backed failures also land in the org's run records so remote
    // surfaces (web run history, BigQuery) stop rendering them as settled
    // successes. Reasons outside the shared enum (e.g. invalid_session_id)
    // stay metrics-only, matching the backend's failureReason validation.
    if (info.automationUuid && isAutomationRunFailureReason(reason)) {
      const { automationUuid } = info;
      const { executionLocation, triggerSource, chainSource, reservationId } =
        info.outcome;
      const sendReport = (read: RunTranscriptRead | undefined) =>
        recordRunFailureToBackend(
          automationUuid,
          {
            failureReason: reason,
            triggerSource,
            sessionId,
            executionLocation,
            ...(chainSource ? { chainSource } : {}),
            ...(reservationId !== undefined ? { reservationId } : {}),
            ...(errorMessage
              ? { errorMessage: truncateDetail(errorMessage) }
              : {}),
            ...(hadAssistantResponse !== undefined
              ? { hadAssistantResponse }
              : {}),
            ...(recovered ? { recovered } : {}),
            ...runOutputFields(read),
          },
          this.apiBaseUrl,
          this.runtimeAuthConfig
        );
      // The output rides the report only when the backend asked for it,
      // read here unless the caller already went to the transcript; a run
      // that ended without a word still reports (an empty output says so).
      // The word that it stays here rides regardless: the chain-source set
      // is as old as the last sync, and the backend may already hold an
      // edge this daemon has not heard of.
      const sendsOutput = this.chainSourceAutomationIds.has(automationUuid);
      const report = (
        facts.transcriptRead
          ? sendReport(
              sendsOutput
                ? facts
                : { finalOutputWithheld: facts.finalOutputWithheld }
            )
          : this.readRunTranscript(
              sessionId,
              info,
              sendsOutput
                ? RunTranscriptReadMode.Output
                : RunTranscriptReadMode.Decision
            ).then(sendReport)
      )
        .then((delivery) => {
          if (recovered && isRunReportSettled(delivery)) {
            clearMarker();
          }
        })
        .catch((error) => {
          logWarn('[Automation] Failed to record run failure', {
            automationId: info.automationId,
            cause: error,
          });
          // A dropped report is the exact gap this counter watches: the run
          // is already failed locally, but the org's run record keeps
          // rendering it as a success with no reason. Expected zero;
          // alertable (AUT-1987). `reason` is set from the local report
          // rather than the error metadata so network-level drops (no
          // MetaError) keep the report's own class instead of degrading to
          // `workflow_failed`.
          Metrics.addToCounter(
            Metric.AUTOMATION_RUN_FAILURE_REPORT_REJECTED,
            1,
            {
              ...buildAutomationRunFailureLabels({
                executionLocation,
                triggerSource,
                error,
              }),
              reason,
              sessionId,
            }
          );
          // A refusal the backend would repeat is final; a dropped
          // connection, a throttle or a 5xx is retried at the next start.
          if (recovered && isFinalRunReportRefusal(error)) {
            clearMarker();
          }
        });
      this.trackTerminalWrite(report);
      this.pendingOutcomeReports.set(sessionId, report);
    } else if (recovered) {
      // Nothing to deliver, so nothing a later start could do with it.
      clearMarker();
    }
    if (books) {
      Metrics.addToCounter(Metric.AUTOMATION_RUN_FAILED, 1, {
        ...buildAutomationRunLabels({
          executionLocation: info.outcome.executionLocation,
          triggerSource: info.outcome.triggerSource,
        }),
        reason,
        sessionId,
      });
    }
  }

  /**
   * Read a run's final assistant message off its transcript, the way
   * `daemon.get_session_messages` serves it (the newest page of assistant
   * messages, harvested for the last real message), so a run on a machine
   * the backend cannot reach passes the same thing to the runs chained
   * after it as a run the backend reads itself. The message is cut at the
   * trigger-context cap on the wire; the dispatcher's formatter does the
   * visible truncation, so for a message past the cap its "truncated N
   * characters" note counts from the cut text, not the full message.
   * Undefined when the transcript cannot be read; the report then goes out
   * without the output rather than not at all.
   *
   * The message is session content, so it leaves this machine only where
   * the session's own contents would (`mayRunOutputLeaveMachine`), and a
   * read that keeps it says so (`finalOutputWithheld`), since the backend
   * would otherwise read the same transcript through the daemon's session
   * reader, which applies no such gate. The verdict (whether the run
   * answered at all) is not content and is read whenever the transcript is
   * opened; `mode` says whether it is (`RunTranscriptReadMode`).
   */
  private async readRunTranscript(
    sessionId: string,
    info: TrackedSessionInfo,
    mode: RunTranscriptReadMode = RunTranscriptReadMode.VerdictAndOutput
  ): Promise<RunTranscriptRead | undefined> {
    // Decided before the transcript is opened and kept past a read that
    // fails after it: the report must still say the output stays, or the
    // backend reads the same transcript through the session reader.
    let outputMayLeave: boolean | undefined;
    try {
      const sessionPath = findSessionFilePath({
        factoryHome: getFactoryHome(),
        factoryDirName: getFactoryDirName(),
        sessionId,
      });
      if (!sessionPath) {
        throw new MetaError('Session file not found', { sessionId });
      }
      outputMayLeave = await this.mayRunOutputLeaveMachine(
        sessionPath,
        sessionId,
        info
      );
      if (!opensTranscript(mode, outputMayLeave)) {
        return outputMayLeave ? {} : { finalOutputWithheld: true };
      }
      const { messages } = await readSessionMessagesPage({
        sessionId,
        sessionPath,
        limit: DAEMON_SESSION_MESSAGES_MAX_PAGE_SIZE,
        role: MessageRole.Assistant,
      });
      const failedTurnReason =
        mode === RunTranscriptReadMode.VerdictAndOutput
          ? await this.readFailedTurnReason(sessionPath, sessionId, info)
          : undefined;
      return {
        hadAssistantResponse: messages.length > 0,
        ...(failedTurnReason !== undefined ? { failedTurnReason } : {}),
        ...(outputMayLeave
          ? {
              // The page is newest first; the harvester walks back from the
              // end.
              finalOutput: getLatestSessionAssistantText(
                [...messages].reverse()
              ).slice(0, RUN_TRIGGER_CONTEXT_MAX_CHARS),
            }
          : { finalOutputWithheld: true }),
      };
    } catch (error) {
      // The failure only, never the transcript: it is the owner's content.
      logWarn('[Automation] Failed to read run transcript', {
        automationId: info.automationId,
        sessionId,
        cause: error,
      });
      return outputMayLeave === false
        ? { finalOutputWithheld: true }
        : undefined;
    }
  }

  /**
   * The reason the run's latest turn ended with, by the receipt the session
   * wrote to its transcript, when that reason is not a completion. The live
   * path records a failed final turn only at the idle grace, so a daemon
   * that dies inside it leaves a transcript that answered and a turn that
   * failed; the receipt tells the two apart. Undefined when the turn has no
   * receipt (the daemon died mid-turn), completed, or cannot be read: the
   * run is then reported as interrupted, as before.
   */
  private async readFailedTurnReason(
    sessionPath: string,
    sessionId: string,
    info: TrackedSessionInfo
  ): Promise<string | undefined> {
    try {
      const [anchor] = await readTurnMessageRecordsFromTail({
        sessionPath,
        isTurnAnchor: isTranscriptTurnAnchor,
      });
      if (!anchor || !isTranscriptTurnAnchor(anchor)) {
        return undefined;
      }
      const { outcome } = await readSessionTurnFromTail({
        sessionPath,
        turnMessageId: anchor.id,
      });
      if (
        !outcome ||
        outcome.reason === AgentTurnCompletionReason.Completed ||
        outcome.reason === AgentTurnCompletionReason.SpecHandoff
      ) {
        return undefined;
      }
      return outcome.reason;
    } catch (error) {
      logWarn('[Automation] Failed to read the run turn receipt', {
        automationId: info.automationId,
        sessionId,
        cause: error,
      });
      return undefined;
    }
  }

  /**
   * Whether a run's final message may ride a report off this machine: the
   * same rule the daemon's session cloud sync applies to a session's
   * contents (`resolveCloudSessionSyncIneligibility`). Before the output rode
   * the report, nothing of a transcript left a machine under either gate; a
   * hosted source under the same setting passes no output either, the
   * backend having no synced transcript to read, so the runs chained after
   * it see "output not available" both ways.
   */
  private async mayRunOutputLeaveMachine(
    sessionPath: string,
    sessionId: string,
    info: TrackedSessionInfo
  ): Promise<boolean> {
    // The settings file sits beside the transcript (the session index reads
    // it the same way); missing or unreadable settings read as no tags, as
    // the request handler's cloud-sync check treats them.
    const reason = await resolveCloudSessionSyncIneligibility(
      readSessionSettings(sessionPath.replace(/\.jsonl$/, '.settings.json'))
        ?.tags,
      // The output is about to leave the machine: read what the transcript
      // sync would read, not a remembered answer.
      { fresh: true }
    );
    if (reason === undefined) {
      return true;
    }
    logInfo('[Automation] Keeping a run output on this machine', {
      automationId: info.automationId,
      sessionId,
      reason,
    });
    return false;
  }

  /**
   * Best-effort write of the durable per-run outcome record; failures must
   * never block outcome metrics or session teardown (same contract as
   * persistRunStatus).
   */
  private persistRunOutcomeRecord(
    info: TrackedSessionInfo,
    record: Parameters<typeof recordRunOutcome>[1]
  ): void {
    try {
      recordRunOutcome(info.automationPath, record);
    } catch (error) {
      logWarn('[Automation] Failed to persist run outcome record', {
        automationId: info.automationId,
        ...describeRunRecordFailure(error),
      });
    }
  }

  private async pruneVisuals(visualsDir: string, keep: number): Promise<void> {
    try {
      const files = await fs.promises.readdir(visualsDir);
      if (files.length <= keep) return;

      const stats = await Promise.all(
        files.map(async (name) => {
          try {
            const { mtimeMs } = await fs.promises.stat(
              path.join(visualsDir, name)
            );
            return { name, mtime: mtimeMs };
          } catch (statError) {
            if (!isMissingFileError(statError)) {
              logWarn('[Automation] Failed to stat visual', {
                cause: statError,
                name,
              });
            }
            return null;
          }
        })
      );

      const entries = stats.filter(
        (entry): entry is { name: string; mtime: number } => entry !== null
      );
      entries.sort((a, b) => b.mtime - a.mtime);

      const toDelete = entries.slice(keep);
      await Promise.all(
        toDelete.map(async (entry) => {
          try {
            await fs.promises.unlink(path.join(visualsDir, entry.name));
          } catch (unlinkError) {
            if (!isMissingFileError(unlinkError)) {
              logWarn('[Automation] Failed to unlink visual', {
                cause: unlinkError,
                name: entry.name,
              });
            }
          }
        })
      );
    } catch (pruneError) {
      logWarn('[Automation] Failed to prune visuals', {
        cause: pruneError,
      });
    }
  }

  /**
   * Serialize every sync so no two run concurrently. Load-bearing for the
   * snapshot marker's correctness, not just tidiness: an in-flight full
   * sync's marker reflects a discovery taken before it awaited content
   * collection and the network. If a concurrent (e.g. tracked) sync could
   * create and hostId-stamp a brand-new doc in that window, the older
   * marker would land afterwards without that id and the backend would
   * tombstone the just-created automation — whose files the next sync's
   * `deleted` reply would then wipe. With the queue, any doc stamped with
   * this host's id was stamped by a sync that completed before the next
   * marker's discovery began, so a marker can never be missing a live id.
   */
  private syncNow(options?: {
    ignoreCooldown?: boolean;
    discovery?: AutomationDiscoveryResult;
    expectedRun?: { automationPath: string; sessionId: string };
  }): Promise<boolean> {
    const run = this.syncQueue.then(() => this.runSyncNow(options));
    this.syncQueue = run.catch(() => undefined);
    return run;
  }

  private async runSyncNow(options?: {
    ignoreCooldown?: boolean;
    discovery?: AutomationDiscoveryResult;
    expectedRun?: { automationPath: string; sessionId: string };
  }): Promise<boolean> {
    const now = Date.now();
    if (!options?.ignoreCooldown && now - this.lastSyncAt < SYNC_COOLDOWN_MS) {
      logInfo('[Automation] Skipping sync, within cooldown');
      return false;
    }
    if (this.deferWhileAutomationsDisabled(now)) {
      return false;
    }
    if (!options?.ignoreCooldown) {
      this.lastSyncAt = now;
    }

    try {
      const token = await getAuthToken(this.runtimeAuthConfig);
      if (!token) {
        logWarn('[Automation] No auth token available, skipping sync');
        return false;
      }

      // Evaluate pending setups before discovery: evaluation stamps the
      // backend UUID into state.json as soon as the scaffold directory
      // exists, so discovery below reads the authoritative identity instead
      // of minting one mid-scaffold.
      const pendingSetups = this.evaluatePendingSetups();
      // Airgap keeps the local half (setup identity above); the backend
      // mirror below has no reachable backend.
      if (this.runtimeAuthConfig.airgapEnabled) {
        return false;
      }

      // Caller-supplied discovery is a *partial* report (the tracked-run path
      // filters to a single automation), so it must never produce a snapshot
      // marker: the backend reads the marker as this machine's complete
      // inventory and would tombstone everything the filter excluded.
      const isFullDiscovery = options?.discovery === undefined;
      let discovery = options?.discovery;
      if (!discovery) {
        const { discoverAllAutomations } =
          await import('@factory/droid-core/automations');
        discovery = await discoverAllAutomations(this.homeDir);
      }
      const validAutomations = discovery.automations.filter(
        (a): a is ValidAutomationDescriptor => a.isValid
      );

      // A directory deleted locally between syncs must not keep its identity
      // baseline: a folder later recreated at the same path is a genuinely
      // new automation, and warning on it would inflate the mint-after-loss
      // counter. Only a full, non-degraded discovery proves absence.
      if (isFullDiscovery && discovery.degraded !== true) {
        const presentPaths = new Set(
          discovery.automations.map((descriptor) => descriptor.path)
        );
        for (const knownPath of [...this.lastSyncedIdsByPath.keys()]) {
          if (!presentPaths.has(knownPath)) {
            this.lastSyncedIdsByPath.delete(knownPath);
          }
        }
      }

      let snapshotAutomationIds = isFullDiscovery
        ? this.buildSnapshotAutomationIds(now, discovery, pendingSetups)
        : undefined;

      // An empty inventory is only attestable while this machine's Factory
      // state directory itself still exists. A home directory that vanished
      // wholesale (unmounted network volume, half-restored backup) also
      // reads as "no automations", but it says nothing about what the user
      // deleted — sending [] there would tombstone every record this host
      // ever stamped. A user who really deleted their automations still has
      // the Factory dir (sessions, settings, host.json), so the legitimate
      // empty marker still flows.
      if (
        snapshotAutomationIds !== undefined &&
        snapshotAutomationIds.length === 0 &&
        !(await this.factoryStateDirExists())
      ) {
        snapshotAutomationIds = undefined;
      }

      // A machine whose last automation was just deleted has nothing to
      // report but must still post its (empty) snapshot, otherwise the cloud
      // record it should retire is never reconsidered.
      if (
        validAutomations.length === 0 &&
        pendingSetups.length === 0 &&
        snapshotAutomationIds === undefined
      ) {
        return false;
      }

      // When that empty marker is the sync's *only* payload, it can only do
      // its job if host identity resolves (the backend keys the sweep on
      // `snapshot.hostId`, so a marker without it is dropped below). Check
      // before the request, not after: `lastSnapshotMarkerAt` records only
      // marker-attached successes, so an unresolvable hostId would otherwise
      // turn every periodic sync into a useless empty POST until identity
      // recovers. Resolution is cached, so this costs nothing on the path
      // that proceeds.
      if (
        validAutomations.length === 0 &&
        pendingSetups.length === 0 &&
        (await this.resolveHostId()) === undefined
      ) {
        return false;
      }

      if (
        options?.expectedRun &&
        readAutomationState(options.expectedRun.automationPath)
          ?.lastRunSessionId !== options.expectedRun.sessionId
      ) {
        return false;
      }

      const { entries: automations, includedDescriptors } =
        await this.mapToV0Automations(validAutomations);
      this.reportIdentityChanges(includedDescriptors);
      // Read together, after discovery, so the request pairs a bearer with
      // that account's organization (`resolveRequestAuth`); the token read
      // above only gates the work.
      const auth = await resolveRequestAuth(this.runtimeAuthConfig);
      if (!auth.Authorization) {
        logWarn('[Automation] Signed out during discovery, skipping sync');
        return false;
      }
      this.lastResolvedOrganizationId = auth[ACTIVE_ORGANIZATION_HEADER];

      const content = await this.collectSyncContent(validAutomations);
      const hostId = await this.resolveHostId();

      if (
        options?.expectedRun &&
        readAutomationState(options.expectedRun.automationPath)
          ?.lastRunSessionId !== options.expectedRun.sessionId
      ) {
        return false;
      }

      // The backend scopes its tombstone sweep to `snapshot.hostId`, so an
      // unresolvable host identity degrades to a snapshot-less sync rather
      // than one the backend cannot safely act on.
      const snapshot =
        snapshotAutomationIds !== undefined && hostId !== undefined
          ? { hostId, automationIds: snapshotAutomationIds }
          : undefined;

      const result = await syncAutomationsToBackend(
        automations,
        this.apiBaseUrl,
        auth,
        {
          content,
          hostId,
          ...(this.daemonVersion !== undefined && {
            daemonVersion: this.daemonVersion,
          }),
          ...(snapshot && { snapshot }),
          ...(pendingSetups.length > 0 && {
            pendingSetups: pendingSetups.map((pending) => ({
              automationId: pending.automationUuid,
              setupState: pending.state,
              sessionId: pending.sessionId,
              startedAt: pending.startedAt,
            })),
          }),
        },
        this.runtimeAuthConfig
      );

      logInfo('[Automation] Sync cycle completed', {
        count: result.synced,
        errorCount: result.errors.length,
      });

      // Recorded only once the backend actually saw the marker, so a failed
      // sync does not burn the window and delay a deletion for another
      // interval.
      if (snapshot && result.errors.length === 0) {
        this.lastSnapshotMarkerAt = now;
        this.lastSnapshotAutomationIds = snapshot.automationIds.join('\u0000');
      }

      if (result.deleted.length > 0) {
        await this.wipeTombstonedAutomations(result.deleted, discovery);
      }

      if (result.adopted.length > 0) {
        this.applyAdoptions(result.adopted, validAutomations);
      }

      await this.applyPlatformPauses({
        pausedIds: result.paused,
        descriptors: validAutomations,
        organizationPauseEpochs: result.organizationPauseEpochs ?? {},
      });

      await this.applyPlatformResumes({
        resumedIds: result.resumed ?? [],
        pausedIds: result.paused,
        descriptors: validAutomations,
        organizationPauseEpochs: result.organizationPauseEpochs ?? {},
      });

      // Gated like the bookkeeping below: a failed sync carries an empty
      // list, which would otherwise read as "the prompt was trimmed" and
      // re-arm the warning after every backend blip. Scoped to the ids this
      // sync actually reported so a tracked-run partial sync cannot clear
      // the warnings of automations it did not carry.
      if (result.errors.length === 0) {
        const reportedIds = includedDescriptors.map(
          (descriptor) => descriptor.config.id ?? descriptor.id
        );
        this.reportOversizedPrompts(result.oversized, reportedIds);
        this.applyBackendWithholds(result.skipped, reportedIds, now);
        this.applyOwnershipAnswers(result.ownedByAnotherHost, reportedIds);
        if (hostId !== undefined) {
          this.keepOwnershipAnswers(hostId, result, reportedIds);
        }
        AutomationSyncService.applyTargetSessionVerdicts(
          result.targetSessions,
          includedDescriptors
        );
        this.applyChainSources(result.chainSources, reportedIds);
        this.replayPendingRunReports(includedDescriptors);
      }

      // Only record identities the backend actually saw, so a failed sync
      // cannot suppress the next attempt's change detection. Two exclusions:
      // tombstoned descriptors (their folders were just wiped above, and
      // re-recording them would flag a later folder reusing the path as an
      // identity change), and adopted folders (recorded under their
      // canonical id in applyAdoptions above — re-recording the reported id
      // here would undo that).
      if (result.errors.length === 0) {
        const excludedIds = new Set([
          ...result.deleted,
          ...result.adopted.map((adoption) => adoption.reportedId),
        ]);
        for (const descriptor of includedDescriptors) {
          const syncedId = descriptor.config.id ?? descriptor.id;
          if (!excludedIds.has(syncedId)) {
            this.lastSyncedIdsByPath.set(descriptor.path, syncedId);
          }
        }
      }
      return true;
    } catch (error) {
      // Network errors against the backend are expected during outages or
      // when the user is offline; route to logWarn (console-only) instead
      // of logException (Sentry) to avoid pager noise.
      logWarn('[Automation] Sync cycle failed', { cause: error });
      return false;
    } finally {
      // Once an attempt has finished the poller no longer has to hold
      // dispatch as "unknown": either the backend answered, or the sync
      // failed and the org counts as enabled until a sync answers otherwise.
      this.initialSyncSettled = true;
    }
  }

  /**
   * The full-discovery snapshot id list to attach to this sync, or
   * `undefined` to send none. Only called when `discovery` is a whole-home
   * sweep (never the tracked-run partial path), so the list is authoritative:
   * every id that exists on this machine, which is what lets the backend
   * tombstone the cloud records of the ones that no longer do (and stop
   * their alert emails).
   *
   * The remaining conditions each protect against a wrong deletion or
   * needless traffic:
   *
   * - Only local-class daemons, because they are the only ones whose host
   *   identity resolves, and the backend keys the sweep on that identity.
   * - Every discovered directory must have a durable id, valid or not. A
   *   descriptor whose identity is unresolvable (unreadable state.json — see
   *   `ensureAutomationId` in droid-core) carries no `config.id`, and listing
   *   the rest without it would leave its real doc unreported and get a live
   *   automation deleted. Rather than risk that, no marker is sent at all
   *   until the identity resolves again — the sweep is allowed to be late,
   *   never wrong.
   * - Pending setups are listed: their files are still being scaffolded.
   * - Rate-limited, and skipped while the (sorted) id set is unchanged since
   *   the last acknowledged marker, because a busy machine syncs every 30
   *   seconds and re-sending an identical set cannot change the backend's
   *   answer. An hourly heartbeat backstops the one staleness case an
   *   unchanged set has (files moved here, another machine restamped).
   */
  private buildSnapshotAutomationIds(
    nowMs: number,
    discovery: AutomationDiscoveryResult,
    pendingSetups: PendingSetupEvaluation[]
  ): string[] | undefined {
    if (this.machineId !== LOCAL_MACHINE_ID) {
      return undefined;
    }
    // A degraded discovery could not read some directory (EIO, EACCES, ...),
    // so its absence of an automation proves nothing — reporting it as this
    // machine's complete inventory would get live records tombstoned.
    if (discovery.degraded === true) {
      return undefined;
    }
    if (nowMs - this.lastSnapshotMarkerAt < SNAPSHOT_MARKER_INTERVAL_MS) {
      return undefined;
    }
    const discoveredIds: string[] = [];
    for (const descriptor of discovery.automations) {
      const id = descriptor.config?.id;
      if (id === undefined) {
        return undefined;
      }
      discoveredIds.push(id);
    }

    const automationIds = Array.from(
      new Set([
        ...discoveredIds,
        ...pendingSetups.map((pending) => pending.automationUuid),
      ])
    ).sort();
    const isUnchanged =
      this.lastSnapshotAutomationIds === automationIds.join('\u0000');
    if (
      isUnchanged &&
      nowMs - this.lastSnapshotMarkerAt < SNAPSHOT_HEARTBEAT_INTERVAL_MS
    ) {
      return undefined;
    }
    return automationIds;
  }

  /**
   * Whether this machine's Factory state directory (~/.factory[-dev]) still
   * exists. Used as the attestation precondition for an *empty* snapshot
   * marker; see the caller in `runSyncNow`.
   */
  private async factoryStateDirExists(): Promise<boolean> {
    try {
      const stats = await fs.promises.stat(
        path.join(this.homeDir, getFactoryDirName())
      );
      return stats.isDirectory();
    } catch (error) {
      // ENOENT and any other failure (EACCES, unmounted volume) both mean
      // the directory is not provably present, which is all the empty-marker
      // guard needs to withhold attestation.
      logWarn('[Automation] Factory state dir probe failed', {
        cause: error,
      });
      return false;
    }
  }

  /**
   * Stable host identity attached to sync requests so the backend can stamp
   * local-class docs with their owning machine. Only local-class daemons
   * send it (a computer-registered daemon's automations carry an unambiguous
   * identity via computerId instead). Resolved once per process via the
   * runtime host singleton (the same identity source the CLI uses for
   * sessions) and best-effort: an unresolvable identity degrades to an
   * unstamped sync, never a failed one.
   */
  private resolveHostId(): Promise<string | undefined> {
    if (this.machineId !== LOCAL_MACHINE_ID) {
      return Promise.resolve(undefined);
    }
    this.hostIdPromise ??= (async () => {
      try {
        const { getHostIdentityService } =
          await import('@factory/runtime/host');
        const identity = await getHostIdentityService().getHostIdentity();
        this.resolvedHostId = identity.hostId;
        return identity.hostId;
      } catch (error) {
        logWarn('[Automation] Failed to resolve host identity', {
          cause: error,
        });
        // Reset so a transient failure (e.g. host config lock contention)
        // retries on the next sync instead of pinning undefined forever.
        this.hostIdPromise = undefined;
        return undefined;
      }
    })();
    return this.hostIdPromise;
  }

  /**
   * Remove the on-disk directories for automations the backend reported as
   * tombstoned. Ids are matched against the just-synced discovery (the same
   * descriptors we reported), and each resolved path is confirmed to live
   * under `homeDir` before removal so a malformed id can never escape the
   * automations tree. Best-effort: a failed removal is logged and retried on
   * the next sync.
   */
  private async wipeTombstonedAutomations(
    deletedIds: string[],
    discovery: AutomationDiscoveryResult
  ): Promise<void> {
    const deletedSet = new Set(deletedIds);
    const resolvedHome = path.resolve(this.homeDir);

    for (const descriptor of discovery.automations) {
      const reportedId = descriptor.config?.id ?? descriptor.id;
      if (!deletedSet.has(reportedId)) {
        continue;
      }

      const resolvedPath = path.resolve(descriptor.path);
      if (
        resolvedPath !== resolvedHome &&
        !resolvedPath.startsWith(resolvedHome + path.sep)
      ) {
        logWarn('[Automation] Refusing to wipe automation outside home dir', {
          automationId: reportedId,
        });
        continue;
      }

      try {
        await fs.promises.rm(resolvedPath, { recursive: true, force: true });
        // Drop the identity baseline with the files: a folder later recreated
        // at this path is a genuinely new automation, not a mint-after-loss.
        this.lastSyncedIdsByPath.delete(descriptor.path);
        logInfo('[Automation] Wiped tombstoned automation files', {
          automationId: reportedId,
        });
      } catch (err) {
        logWarn('[Automation] Failed to wipe tombstoned automation', {
          automationId: reportedId,
          cause: err,
        });
      }
    }
  }

  /**
   * Collect skills/memory content for the automations being synced, keyed by
   * the id each automation is reported under; an entry's `skillsUploadMode`
   * says when its skills were withheld as the cloud's. Best-effort: a
   * collection failure degrades to a config-only sync rather than blocking
   * it.
   */
  private async collectSyncContent(
    descriptors: ValidAutomationDescriptor[]
  ): Promise<Record<string, AutomationSyncContent> | undefined> {
    const content: Record<string, AutomationSyncContent> = {};
    for (const descriptor of descriptors) {
      try {
        const collected = await collectAutomationSyncContent(
          descriptor.path,
          resolveSyncModes(descriptor.path)
        );
        if (collected) {
          // The snapshot version fences the manifest convergence, and orders
          // the state.json copies one run uploads: a daemon-owned upload is
          // merged, not converged, but the backend keeps the later snapshot
          // of the run by it.
          const memorySnapshotVersion =
            collected.memoryFiles !== undefined ||
            collected.daemonOwnedMemoryFiles !== undefined
              ? Math.max(Date.now(), this.lastMemorySnapshotVersion + 1)
              : undefined;
          if (memorySnapshotVersion !== undefined) {
            this.lastMemorySnapshotVersion = memorySnapshotVersion;
          }
          content[descriptor.config.id ?? descriptor.id] = {
            ...collected,
            ...(memorySnapshotVersion !== undefined && {
              memorySnapshotVersion,
            }),
          };
        }
      } catch (error) {
        logWarn('[Automation] Failed to collect automation content', {
          automationId: descriptor.id,
          cause: error,
        });
      }
    }
    return Object.keys(content).length > 0 ? content : undefined;
  }

  /**
   * Apply the backend's identity corrections: for each adopted folder, write
   * the canonical id back into its state.json so the next discovery pass
   * reports the existing record instead of the re-minted duplicate. The merge
   * writer preserves the agent's fields; only `id` changes. Best-effort per
   * folder — a failed write retries naturally, because the daemon keeps
   * reporting the duplicate id and the backend keeps answering with the same
   * adoption.
   */
  private applyAdoptions(
    adoptions: AutomationAdoption[],
    descriptors: ValidAutomationDescriptor[]
  ): void {
    for (const adoption of adoptions) {
      const descriptor = descriptors.find(
        (candidate) =>
          (candidate.config.id ?? candidate.id) === adoption.reportedId
      );
      if (!descriptor) {
        continue;
      }
      try {
        writeAutomationState(descriptor.path, { id: adoption.canonicalId });
        this.lastSyncedIdsByPath.set(descriptor.path, adoption.canonicalId);
        logInfo('[Automation] Adopted canonical automation identity', {
          automationId: adoption.canonicalId,
          oldId: adoption.reportedId,
        });
      } catch (error) {
        logWarn('[Automation] Failed to write adopted automation identity', {
          automationId: adoption.canonicalId,
          cause: error,
        });
      }
    }
  }

  /**
   * Warn once per automation (per daemon lifetime) when the backend withheld
   * its prompt for exceeding the size bound. The daemon cannot repair this:
   * the HEARTBEAT.md body is the user's file and only its owner can trim it.
   * Once rather than every sync because a busy host syncs every 30-60s and
   * the condition only clears when the file changes. An id leaves the set
   * only when this sync reported it and the backend did not flag it, so a
   * later regression warns again while a partial sync that never carried
   * the automation says nothing about it.
   */
  private reportOversizedPrompts(
    oversizedIds: string[],
    reportedIds: string[]
  ): void {
    const current = new Set(oversizedIds);
    for (const automationId of current) {
      if (this.reportedOversizedPromptIds.has(automationId)) {
        continue;
      }
      this.reportedOversizedPromptIds.add(automationId);
      logWarn(
        '[Automation] Backend withheld an oversized automation prompt; trim its HEARTBEAT.md body',
        { automationId }
      );
    }
    for (const automationId of reportedIds) {
      if (!current.has(automationId)) {
        this.reportedOversizedPromptIds.delete(automationId);
      }
    }
  }

  /**
   * Record which of the automations this sync reported another machine owns
   * (`ownedByAnotherHost`). Same scoping as `applyBackendWithholds`: an id
   * leaves the set only when a sync that carried it came back without it.
   * Nothing is written to the automation's folder, which the owner may
   * share: this machine stops on its own state alone.
   */
  private applyOwnershipAnswers(
    ownedElsewhereIds: string[],
    reportedIds: string[]
  ): void {
    const current = new Set(ownedElsewhereIds);
    for (const automationId of reportedIds) {
      this.automationIdsWithOwnershipAnswer.add(automationId);
      this.ownershipAnswerRequested.delete(automationId);
      if (!current.has(automationId)) {
        if (this.automationIdsOwnedElsewhere.delete(automationId)) {
          logInfo(
            '[Automation] Another machine no longer owns this automation',
            {
              automationId,
            }
          );
        }
      } else if (!this.automationIdsOwnedElsewhere.has(automationId)) {
        this.automationIdsOwnedElsewhere.add(automationId);
        logInfo(
          '[Automation] Another machine owns this automation; this machine will not run it',
          { automationId }
        );
      }
    }
  }

  /**
   * Keep this sync's ownership answers across restarts (see `wasToldItOwns`):
   * an automation it carried that the backend kept for this host is this
   * host's, and one another machine owns, or that the backend deleted, merged
   * into another id or found under another account, is not. Only a sync that
   * named this host decides. Best-effort like the marker store: a lost write
   * only means the next start waits for a sync.
   */
  private keepOwnershipAnswers(
    hostId: string,
    result: Pick<
      SyncResult,
      'ownedByAnotherHost' | 'deleted' | 'collisions' | 'adopted' | 'skipped'
    >,
    reportedIds: string[]
  ): void {
    const notOwnedHere = new Set([
      ...result.ownedByAnotherHost,
      ...result.deleted,
      ...result.collisions,
      ...result.adopted.map((adoption) => adoption.reportedId),
    ]);
    const withheld = new Set(result.skipped);
    for (const automationId of reportedIds) {
      if (!UUID_RE.test(automationId) || withheld.has(automationId)) continue;
      const ownedHere = !notOwnedHere.has(automationId);
      if (this.keptOwnedHereAnswers.get(automationId) === ownedHere) continue;
      if (ownedHere) {
        writeOwnedHereAnswer(this.homeDir, automationId, hostId);
      } else {
        clearOwnedHereAnswer(this.homeDir, automationId);
      }
      this.keptOwnedHereAnswers.set(automationId, ownedHere);
    }
  }

  /**
   * Record which of the automations this sync reported the backend withheld
   * a cloud record for (`skipped`: the org does not have the Automations
   * product), and whether that was all of them. Same scoping as
   * `reportOversizedPrompts`: an id leaves the set only when a sync that
   * carried it came back without it, so a tracked-run partial sync says
   * nothing about the automations it did not carry. Only reached for a
   * successful sync; a failed one carries an empty list and must not read as
   * "the org was whitelisted".
   */
  private applyBackendWithholds(
    skippedIds: string[],
    reportedIds: string[],
    nowMs: number
  ): void {
    const current = new Set(skippedIds);
    for (const automationId of reportedIds) {
      if (current.has(automationId)) {
        this.backendWithheldAutomationIds.add(automationId);
      } else {
        this.backendWithheldAutomationIds.delete(automationId);
      }
    }
    if (reportedIds.length > 0) {
      this.backendAutomationsEnabled = !reportedIds.every((automationId) =>
        current.has(automationId)
      );
      // The sync that learned this is the hourly one; the next is deferred.
      if (!this.backendAutomationsEnabled) {
        this.lastDisabledOrgSyncAt = nowMs;
      }
    }
  }

  /**
   * Slow every sync to DISABLED_ORG_SYNC_INTERVAL_MS once the backend has
   * said the org does not have the Automations product (it withheld every
   * automation the last sync carried). The hourly sync is what keeps asking,
   * so a whitelisted org resumes within the hour without a daemon restart.
   * Post-run and cooldown-bypassing syncs are deferred the same way: nothing
   * they carry can be materialized. Whichever sync opens the window consumes
   * it; since nothing dispatches while disabled, that is a full-discovery
   * sync in practice, and even a partial one hears the org-level answer for
   * the ids it carries. Not a cadence for the periodic timer itself, so the
   * suspend/resume probe that rides on it keeps running every interval.
   */
  private deferWhileAutomationsDisabled(nowMs: number): boolean {
    if (this.backendAutomationsEnabled !== false) {
      this.disabledOrgBackoffLogged = false;
      return false;
    }
    if (nowMs - this.lastDisabledOrgSyncAt >= DISABLED_ORG_SYNC_INTERVAL_MS) {
      this.lastDisabledOrgSyncAt = nowMs;
      return false;
    }
    if (!this.disabledOrgBackoffLogged) {
      this.disabledOrgBackoffLogged = true;
      logInfo(
        '[Automation] Automations are not enabled for this organization; syncing hourly',
        { durationMs: DISABLED_ORG_SYNC_INTERVAL_MS }
      );
    }
    return true;
  }

  /**
   * Persist the platform's pauses (AUT-2203): the backend auto-paused these
   * automations (repeated run failures) but their HEARTBEAT.md still says
   * Active, and the poller schedules from that file. Writing `paused: true`
   * into the frontmatter is what actually stops the dispatching; the next
   * sync then reports Paused, which is the backend's confirmation. Best-effort
   * per folder: a failed write is retried naturally, because the backend
   * keeps echoing the id until the daemon reports the pause. Every folder
   * carrying the id is paused, not just the first: discovery dedupes on
   * directory slug, so a copied folder that kept its state.json identity
   * syncs under the same id and would otherwise keep dispatching.
   */
  private async applyPlatformPauses({
    pausedIds,
    descriptors,
    organizationPauseEpochs,
  }: {
    pausedIds: string[];
    descriptors: ValidAutomationDescriptor[];
    organizationPauseEpochs: Record<string, string>;
  }): Promise<void> {
    const pausedIdSet = new Set([
      ...pausedIds,
      ...Object.keys(organizationPauseEpochs),
    ]);
    for (const descriptor of descriptors) {
      const automationId = descriptor.config.id ?? descriptor.id;
      if (!pausedIdSet.has(automationId)) {
        continue;
      }
      const applied = await setDiscoveredAutomationPaused(descriptor, true);
      if (applied) {
        const organizationPauseEpoch = organizationPauseEpochs[automationId];
        if (organizationPauseEpoch !== undefined) {
          writeAutomationState(descriptor.path, { organizationPauseEpoch });
        }
        logInfo('[Automation] Applied platform pause from sync', {
          automationId,
        });
      }
    }
  }

  /**
   * Persist the platform's resumes, the counterpart of applyPlatformPauses:
   * the server resumed these automations (e.g. their workstream was
   * unarchived) but their HEARTBEAT.md still says paused, so the poller would
   * never dispatch them. Only folders whose discovered config is paused are
   * written, and an id the same answer also pauses stays paused. Best-effort
   * per folder; the server keeps echoing the id until a sync reports Active.
   */
  private async applyPlatformResumes({
    resumedIds,
    pausedIds,
    descriptors,
    organizationPauseEpochs,
  }: {
    resumedIds: string[];
    pausedIds: string[];
    descriptors: ValidAutomationDescriptor[];
    organizationPauseEpochs: Record<string, string>;
  }): Promise<void> {
    if (resumedIds.length === 0) {
      return;
    }
    const pausedIdSet = new Set([
      ...pausedIds,
      ...Object.keys(organizationPauseEpochs),
    ]);
    const resumedIdSet = new Set(resumedIds);
    for (const descriptor of descriptors) {
      const automationId = descriptor.config.id ?? descriptor.id;
      if (
        !resumedIdSet.has(automationId) ||
        pausedIdSet.has(automationId) ||
        descriptor.config.paused !== true
      ) {
        continue;
      }
      const applied = await setDiscoveredAutomationPaused(descriptor, false);
      if (applied) {
        logInfo('[Automation] Applied platform resume from sync', {
          automationId,
        });
      }
    }
  }

  /**
   * Warn (queryably, for Axiom) when a directory is about to sync under a
   * different id than this daemon last successfully reported for it. This is
   * the mint-after-loss signal: state.json lost its id (clobbered, corrupted,
   * or rewritten) and discovery minted a fresh one, which the backend would
   * register as a duplicate automation. Detection only — the sync proceeds —
   * so the counter measures the residual rate the (owner, hostId, directory)
   * dedupe is expected to eliminate.
   */
  private reportIdentityChanges(
    descriptors: ValidAutomationDescriptor[]
  ): void {
    for (const descriptor of descriptors) {
      const currentId = descriptor.config.id ?? descriptor.id;
      const previousId = this.lastSyncedIdsByPath.get(descriptor.path);
      if (previousId !== undefined && previousId !== currentId) {
        logWarn(
          '[Automation] Automation directory changed identity since last sync',
          { automationId: currentId, oldId: previousId }
        );
      }
    }
  }

  private async mapToV0Automations(
    descriptors: ValidAutomationDescriptor[]
  ): Promise<{
    entries: AutomationSyncEntry[];
    /**
     * The descriptors the entries were actually built from (an unreadable
     * HEARTBEAT.md skips one). Identity-change detection and the
     * `lastSyncedIdsByPath` baseline must operate on this subset only:
     * a directory omitted from the request was never seen by the backend.
     */
    includedDescriptors: ValidAutomationDescriptor[];
  }> {
    const results: AutomationSyncEntry[] = [];
    const includedDescriptors: ValidAutomationDescriptor[] = [];
    const computerId = this.getComputerId?.();

    for (const descriptor of descriptors) {
      try {
        // Local state.json owns daemon-written run outcomes. Forwarding it on
        // each sync backfills the Software Factory health fields.
        // Read evidence before the file: a concurrent pause must not attach
        // a newly written receipt to contents read before that pause.
        const state = readAutomationState(descriptor.path);
        const heartbeatPath = path.join(
          descriptor.path,
          AUTOMATION_HEARTBEAT_FILE
        );
        const content = await fs.promises.readFile(heartbeatPath, 'utf-8');

        const { body, metadata } = parseFrontmatter(content);
        const prompt = body.trim();

        results.push({
          id: descriptor.config.id ?? descriptor.id,
          // The folder's durable on-disk name: the backend derives the
          // host-scoped directory key from it (see AutomationSyncEntry).
          directoryName: path.basename(descriptor.path),
          ownerId: '',
          name: descriptor.config.name,
          description: descriptor.config.description ?? '',
          prompt,
          schedule: descriptor.config.schedule?.cadence ?? '',
          // Omitted when the frontmatter carries no tags, so the sync route can
          // tell "this file does not express tags" from "these are the file's
          // tags". Substituting `?? []` made those indistinguishable, and the
          // route's unconditional write then blanked tags the API had stored on
          // create for every scaffold that predates tag-carrying frontmatter
          // (AUT-2041). A file can therefore add or replace a non-empty list
          // but never send an empty one -- the frontmatter parser turns an
          // empty list into no value -- so clearing tags is an API operation.
          // Mirrors `sessionPrivacy` below.
          ...(descriptor.config.tags != null && {
            tags: descriptor.config.tags,
          }),
          // The file is the source of truth for a local automation's target
          // session: an explicit null tells the route the file names none, so
          // the stored value is cleared. Senders that predate the field omit
          // it, which the route reads as "leave the stored value alone".
          targetSessionId: descriptor.config.targetSessionId ?? null,
          model: descriptor.config.model,
          reasoningEffort: descriptor.config.reasoningEffort,
          templateId: descriptor.config.templateId,
          // Fresh evidence must never be paired with a pre-pause discovery
          // snapshot's Active. Only a subsequent file edit can resume it.
          status: (
            state?.organizationPauseEpoch !== undefined
              ? AutomationsHeartbeatSchema.shape.paused.parse(metadata.paused)
              : descriptor.config.paused
          )
            ? AutomationStatus.Paused
            : AutomationStatus.Active,
          ...(state?.organizationPauseEpoch !== undefined && {
            organizationPauseEpoch: state.organizationPauseEpoch,
          }),
          privacyLevel: descriptor.config.privacyLevel,
          // Absent when the frontmatter has no sessionPrivacy key; the sync
          // route mirrors that as a delete of triggerConfig.sessionPrivacy
          // (file is source of truth, absence = private).
          ...(descriptor.config.sessionPrivacy != null && {
            triggerConfig: {
              sessionPrivacy: descriptor.config.sessionPrivacy,
            },
          }),
          createdBy: descriptor.config.createdBy,
          machineId: this.machineId,
          ...(computerId != null && { computerId }),
          triggerType: AutomationTriggerType.Schedule,
          forkedFrom: descriptor.config.forkedFrom,
          workstreamId: descriptor.config.workstreamId,
          creationSource: descriptor.config.creationSource,
          creationSessionId: descriptor.config.creationSessionId,
          ...(state?.lastRunAt != null && { lastRunAt: state.lastRunAt }),
          ...(state?.lastRunSessionId != null && {
            lastRunSessionId: state.lastRunSessionId,
          }),
          ...(state?.lastRunStatus != null && {
            lastRunStatus: state.lastRunStatus,
          }),
          ...(state?.runCount != null && { runCount: state.runCount }),
          // Appearing in a sync payload means the files exist and validate
          // on this machine, so the daemon reports setup as complete
          // explicitly rather than leaving the backend to infer it.
          setupState: AutomationSetupState.Complete,
          createdAt: 0,
          updatedAt: 0,
        });
        includedDescriptors.push(descriptor);
      } catch (err) {
        // Skip automations with unreadable HEARTBEAT.md
        logWarn(
          '[Automation] Failed to read HEARTBEAT.md for automation, skipping',
          { automationId: descriptor.id, cause: err }
        );
      }
    }

    return { entries: results, includedDescriptors };
  }
}
