/**
 * Public runtime-shell tag accepted by `getExecuteCliDescription`.
 *
 * The CLI computes its richer `RuntimeShell` discriminated union from
 * `process.platform` + WSL detection and maps it to one of these strings
 * before calling into droid-core. Keeping the surface small means
 * droid-core stays free of platform detection logic.
 *
 * - `PowerShell5`: legacy Windows PowerShell 5.1 (no `&&` / `||`).
 * - `PowerShell7`: PowerShell 7+ / pwsh (modern; supports `&&` / `||`).
 * - `WslBash`: bash inside WSL1/WSL2 — real Linux with Windows-host caveats.
 * - `Posix`: macOS or native Linux — bash/zsh defaults.
 * - `Unknown`: detection failed; fall back to platform-agnostic guidance.
 */
export enum ExecuteCliRuntimeShell {
  PowerShell5 = 'powershell-5',
  PowerShell7 = 'powershell-7',
  WslBash = 'wsl-bash',
  Posix = 'posix',
  Unknown = 'unknown',
}

/** Who applies the Execute risk criteria. */
export enum ExecuteRiskAudience {
  /** The acting model, through the Execute tool's `riskLevel` description. */
  Agent = 'agent',
  /** An independent classifier that reads the session transcript. */
  Classifier = 'classifier',
}

/** Why `droid analytics readiness store` kept a report off Factory. */
export enum ReadinessReportNotUploadedReason {
  DisabledBySetting = 'disabled_by_setting',
  Declined = 'declined',
  ConsentUnavailable = 'consent_unavailable',
  Airgap = 'airgap',
  UploadFailed = 'upload_failed',
}

/** Session kinds accepted by the SearchSessions tool. */
export enum SearchSessionsScope {
  Root = 'root',
  All = 'all',
  Subagent = 'subagent',
}

/** The admission outcome of a `droid session compress` request. */
export enum SessionCompressStatus {
  /** The request is pending; it can go unserved. */
  Scheduled = 'scheduled',
  /** Nothing was scheduled; `reason` says why. */
  Rejected = 'rejected',
}

/** Why a `droid session compress` request was not scheduled. */
export enum SessionCompressRejectionReason {
  /** The recorded usage is under the guard floor of the limit. */
  BelowFloor = 'below_floor',
  /** The accrual guard refused the request. */
  RecentlyCompressed = 'recently_compressed',
  /** A compaction of this session is already running. */
  Compressing = 'compressing',
  /** No usage is recorded for this session. */
  UsageUnknown = 'usage_unknown',
}
