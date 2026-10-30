/**
 * Default size cap (bytes) for a single log fragment. When the active
 * log file crosses this threshold within a day it is rotated to a new
 * within-day fragment so a single chatty session cannot starve out the
 * rest of the day's history.
 */
export const DEFAULT_MAX_LOG_FRAGMENT_BYTES = 100 * 1024 * 1024;
/**
 * Default number of distinct days of logs to retain. Set high enough
 * that a developer can grep last month's history when debugging a
 * regression that took a while to surface. Count-based rather than
 * calendar-age-based: see `LogRotationOptions.maxDays`.
 */
export const DEFAULT_MAX_LOG_DAYS = 30;
/**
 * Default cap on the total bytes of log files retained on disk
 * (active + all archives). When exceeded, cleanup drops the oldest
 * day's archives in full so the on-disk history never has gaps within
 * a day.
 */
export const DEFAULT_MAX_TOTAL_LOG_BYTES = 1024 * 1024 * 1024;

/**
 * Datapoint attribute allowlist for the aggregated product stream.
 *
 * Every distinct attribute set becomes a separate time series per metric, so
 * only low-cardinality, enum-ish or bucketed labels are allowed. Free-text
 * labels (errorMessage, reason, ...), per-event join keys (sessionId,
 * messageId, requestId, ...), identity (userId/orgId live on the resource),
 * and numeric measurements (latencyMs, counts, sizes) are stripped.
 *
 * This list is kept in sync with the ingest-side allowlist
 * (`OtlpMetricAttributesSchema` in apps/functions/src/otlpMetricsExport.ts) so
 * the aggregated and per-event cohorts carry the same dimensions and stay
 * comparable during a flag ramp. The two lists differ only where the
 * difference is deliberate, documented below. Matching keys is necessary but
 * not sufficient: `ProductOtelClient.toAttributes` also preserves scalar
 * value types, because the parser writes the decoded OTLP value into the
 * BigQuery `attributes` JSON column and a stringified boolean would land as
 * `"true"` against the per-event cohort's `true`.
 *
 * Cardinality is per client process, not fleet-wide: an attribute that is
 * constant for the life of a process costs no additional series no matter how
 * many distinct values exist across the fleet. Measured against production
 * traffic, the entries here average <=1.1 distinct values per session, except
 * `action` (2.85, but only 4 values exist) and `toolName` (2.64, kept because
 * a tool metric that cannot be sliced by tool has little value).
 *
 * Deliberately NOT allowlisted, though the ingest schema accepts them:
 * - Join keys / identity: sessionId, messageId, assistantMessageId,
 *   parentMessageId, requestId, traceId, spanId, hostId, machineId,
 *   computerId, sandboxId, toolId, workspaceId, missionId,
 *   missionWorkerSessionId, droidInstallationId, logGroupId, sessionTags,
 *   userId, orgId, turnId. Unbounded, and userId/orgId ride on the OTel
 *   resource.
 * - Numeric measurements: toolCallCount, directToolCallCount,
 *   scriptToolCallCount, elicitationDurationMs, totalDurationMs, count,
 *   inProcessSessionCount, subprocessSessionCount. These stay Axiom-only (the ingest schema excludes numeric measurements
 *   by policy too); a bucketed companion (toolCallCountBucket) or a
 *   dedicated metric (daemon_agent_*_session_count) carries the aggregated
 *   dimension instead.
 * - `endpoint`: 8.2 distinct values per session (123 fleet-wide) - the
 *   highest per-process fan-out measured, so it would multiply series on
 *   every metric that carries it.
 * - `serverName` / `skillName`: user-defined names with unbounded tails
 *   (3.4 and 1.6 per session; 721 and 417 fleet-wide).
 * - `sdkVersion`: exact package versions can vary between requests handled by
 *   a reused worker and have an unbounded tail. Exact versions stay available
 *   on the per-event path for analytics.
 * - `reason` / `failureReason` / `skippedReason` / `refusalCategory`:
 *   free-text by policy, even though today's values happen to be bounded.
 *   (`skipReason` and `holdReason` are the exceptions: the plugin sync
 *   stamp's outcome and the readiness gate's cause, each bounded to a
 *   literal union at the type level, so they are allowlisted.)
 *
 * Extend deliberately; every addition multiplies series cardinality.
 */
export const PRODUCT_METRIC_ALLOWED_ATTRIBUTES: ReadonlySet<string> = new Set([
  'aborted',
  'action',
  'activationSource',
  'agentHostCountBucket',
  'agentHostMode',
  'aggregation',
  'algorithm',
  'apiProvider',
  'arch',
  'attempted',
  'attemptTrigger',
  'audience',
  'autoAcceptRiskLevel',
  'autonomyLevel',
  'binaryKind',
  'cached',
  'cacheStatus',
  'cancelled',
  'ciStatus',
  'classification',
  'clientMode',
  'clientPlatform',
  'clientSurface',
  'clientType',
  'clientVersion',
  'cohort',
  'complexityTier',
  'contentSource',
  'context',
  'diffViewMode',
  'direction',
  'droidExecRunType',
  'droidMode',
  'droidRuntime',
  'droidSubMode',
  'environment',
  'errorCode',
  'errorType',
  'executionLocation',
  'exitMethod',
  'factoryTier',
  'forced',
  'gpuBackend',
  'hasError',
  'hasPR',
  'hiddenRowsBucket',
  'holdReason',
  'incrementalRendering',
  'incrementalRenderingReason',
  'infraError',
  'inputKind',
  'installType',
  'integrationType',
  'isAutoRun',
  'isByok',
  'isDroidExec',
  'isError',
  'isInteractiveTty',
  'isRefresh',
  'isSpecMode',
  'isTimeout',
  'itemType',
  'kind',
  'layoutRowsBucket',
  'location',
  'machineConnectionType',
  'machineType',
  'method',
  'milestone',
  'missionRole',
  'missionState',
  'model',
  'modelId',
  'modelProvider',
  'operation',
  'orgRegion',
  'os',
  'outcome',
  'phase',
  'platform',
  'principalKind',
  'processCountBucket',
  'processSource',
  'providerRotated',
  'providerType',
  'queryLengthBucket',
  'reasoningEffort',
  'renderedRowsBucket',
  'requestMode',
  'restart',
  'resume',
  'resumeIdleBucket',
  'resultCountBucket',
  'retried',
  'riskLevel',
  'runtime',
  'route',
  'searchType',
  'sdkLanguage',
  'settingsScope',
  'severity',
  'shell',
  'sigkillEscalated',
  'skipReason',
  'snapshotKind',
  'source',
  'startType',
  'startupAgeBucket',
  'status',
  'statusCode',
  'streaming',
  'subcommand',
  'subscriptionTier',
  'suggestionState',
  'surface',
  'terminal',
  'timedOut',
  'tokenKind',
  'toolCallCountBucket',
  'toolName',
  'transport',
  'triggerSource',
  'tryNumber',
  'type',
  'usedFallback',
  'version',
  'viewported',
  'workRole',
  'worktree',
]);

/**
 * Labels that ride the per-event leg (Axiom logs + OTLP per-event export)
 * but are deliberately excluded from the aggregated datapoint attributes:
 * the documented exclusions from the allowlist comment above.
 * `ProductOtelClient` strips these silently; the stripped-key warning still
 * fires for any label absent from both sets, so an undocumented new label
 * gets triaged deliberately instead of leaking series cardinality.
 */
export const PRODUCT_METRIC_PER_EVENT_ONLY_ATTRIBUTES: ReadonlySet<string> =
  new Set([
    // Join keys / identity
    'sessionId',
    'messageId',
    'assistantMessageId',
    'parentMessageId',
    'requestId',
    'traceId',
    'spanId',
    'hostId',
    'machineId',
    'computerId',
    'sandboxId',
    'toolId',
    'workspaceId',
    'missionId',
    'missionWorkerSessionId',
    'droidInstallationId',
    'logGroupId',
    'sessionTags',
    'userId',
    'orgId',
    'turnId',
    // High-fan-out enums
    'endpoint',
    'serverName',
    'skillName',
    // Unbounded request metadata
    'sdkVersion',
    // Axiom-only LLM failure diagnostic
    'upstreamErrorHeader',
    // Free-text by policy
    'reason',
    'failureReason',
    'skippedReason',
    'refusalCategory',
    // Per-event measurements
    'toolCallCount',
    'directToolCallCount',
    'scriptToolCallCount',
    'failedToolCallCount',
    'elicitationDurationMs',
    'totalDurationMs',
    'timeout',
    'count',
    'activeSessions',
    'inProcessSessionCount',
    'subprocessSessionCount',
    'processTreeProcessCount',
    'footprintProcessCount',
    'memorySampleSequence',
    'previousMemorySampleSequence',
    'memorySampleIntervalMs',
    'sinceLastSessionCloseMs',
    'daemonLifetimeMs',
    'previousDaemonLifetimeMs',
    'previousInProcessSessionCount',
    'previousSubprocessSessionCount',
    'intervalActivityCount',
    'intervalCloseCount',
    'intervalFailedCloseCount',
  ]);
