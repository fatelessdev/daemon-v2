export function getStatusBannerHint(params: {
  isRewindProcessing: boolean;
  isInterruptPending: boolean;
  isStartingNewSession: boolean;
}): string {
  // Non-cancellable phases: ESC does nothing while a rewind, an
  // already-requested interrupt, or session teardown/creation runs to
  // completion, so the hint must not promise a stop.
  return params.isRewindProcessing ||
    params.isInterruptPending ||
    params.isStartingNewSession
    ? '(Please wait)'
    : '(Press ESC to stop)';
}
