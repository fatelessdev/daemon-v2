/**
 * Privacy-safe Runtime-overlay provenance emitted by CLI startup telemetry.
 *
 * `generated` and `inherited` are the daemon-minted classifications the
 * settings loader also enforces (see `TrustedRuntimeSettingsSource`); `none`
 * (no overlay) and `direct` (user-provided path, no daemon authority) exist
 * only so the startup trace records every state. Carries the classification
 * alone, never the overlay path or content.
 */
export enum RuntimeSettingsOrigin {
  None = 'none',
  Direct = 'direct',
  /**
   * Minted by the daemon for a mission worker, derived from the orchestrator
   * session's already-approved settings.
   */
  Generated = 'generated',
  /** Passed through by the daemon from a parent session's trusted overlay. */
  Inherited = 'inherited',
}
