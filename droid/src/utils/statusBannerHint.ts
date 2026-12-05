export function getStatusBannerHint(params: {
  isRewindProcessing: boolean;
  isInterruptPending: boolean;
  isStartingNewSession: boolean;
  /** True while another surface takes Esc before it can stop the run. */
  isEscClaimed?: boolean;
}): string {
  // Non-cancellable phases: ESC does nothing while a rewind, an
  // already-requested interrupt, or session teardown/creation runs to
  // completion, so the hint must not promise a stop.
  if (
    params.isRewindProcessing ||
    params.isInterruptPending ||
    params.isStartingNewSession
  ) {
    return '(Please wait)';
  }
  return params.isEscClaimed ? '' : '(Press ESC to stop)';
}
