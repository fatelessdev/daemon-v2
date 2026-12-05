import { recordTranscriptReplay } from '@/telemetry/tuiDisplayMetrics';
import { IncrementalRenderingReason } from '@/utils/enums';
import type {
  IncrementalRenderingDecision,
  TranscriptReplayReason,
} from '@/utils/types';

interface IncrementalRenderingOptions {
  /** Runtime emergency switch (`FACTORY_DISABLE_INCREMENTAL_RENDERING`). */
  disabled?: boolean;
  featureFlagEnabled: boolean;
  platform?: NodeJS.Platform;
}

interface ClearInkOutputOptions {
  clearTerminalSequence: string;
  writeToStdout: (data: string) => void;
  invalidateOutput?: (resetStaticOutput?: boolean) => void;
  /**
   * Also reset Ink's accumulated Static bookkeeping. Set this when a
   * different Static surface takes ownership of the screen after the clear
   * (for example entering the detailed-transcript view); otherwise Ink keeps
   * the previous surface's Static output and replays it on tall-frame
   * redraws, duplicating content.
   */
  resetStaticOutput?: boolean;
}

interface RefreshInkStaticOutputOptions extends ClearInkOutputOptions {
  resetStaticHeader?: () => void;
  bumpStaticKey: () => void;
  /** Why the printed transcript is cleared and printed again, for its counter. */
  replayReason: TranscriptReplayReason;
}

/**
 * Decide whether Ink incremental rendering should be enabled for this run.
 *
 * The environment override wins over the flag so an operator can force the
 * renderer off in a shipped build without Statsig. Windows keeps Ink's full
 * renderer for steady-state frames; the patched
 * resize repaint is shared by every platform and both gate sides (see
 * docs/ink-patch.md). Every supported non-Windows runtime follows the live
 * rollout gate; install and build guards (`apply-patches.mjs`, run at setup
 * and at bundle/SEA build entry) fail before an artifact can ship when the
 * required patched Ink revision is missing.
 */
export function resolveIncrementalRendering({
  disabled = false,
  featureFlagEnabled,
  platform = process.platform,
}: IncrementalRenderingOptions): IncrementalRenderingDecision {
  if (disabled) {
    return {
      enabled: false,
      reason: IncrementalRenderingReason.DisabledOverride,
    };
  }

  if (platform === 'win32') {
    return { enabled: false, reason: IncrementalRenderingReason.Windows };
  }

  return featureFlagEnabled
    ? { enabled: true, reason: IncrementalRenderingReason.FeatureFlagOn }
    : { enabled: false, reason: IncrementalRenderingReason.FeatureFlagOff };
}

/**
 * Clear the terminal while an Ink app is mounted.
 *
 * Invalidates Ink's incremental-rendering (log-update) cache before writing
 * the clear sequence so the next render repaints every row instead of
 * assuming previously rendered lines are still on screen. Use this for
 * Factory-owned clears that do not replay Static output (overlay open/close,
 * post-auth cleanup). For clears that must also re-render Static content, use
 * {@link refreshInkStaticOutput}.
 */
export function clearInkOutput({
  clearTerminalSequence,
  writeToStdout,
  invalidateOutput,
  resetStaticOutput = false,
}: ClearInkOutputOptions): void {
  invalidateOutput?.(resetStaticOutput);
  writeToStdout(clearTerminalSequence);
}

/**
 * Clear the terminal and force a full Static output replay.
 *
 * Invalidates Ink's incremental cache (including its Static bookkeeping),
 * writes the clear sequence, then resets Factory's Static header state and
 * bumps the Static key so the transcript is re-emitted from scratch. Use this
 * for paths that intentionally rebuild the transcript (`/clear`, `/new`,
 * settled width rebuilds, surface restores); for plain clears use
 * {@link clearInkOutput}.
 *
 * `clearTerminalSequence` must remove the whole previous transcript, not just
 * the viewport: the replay writes every committed row again, so a
 * viewport-only clear leaves the earlier copy in scrollback above the new one.
 */
export function refreshInkStaticOutput({
  clearTerminalSequence,
  writeToStdout,
  invalidateOutput,
  resetStaticHeader,
  bumpStaticKey,
  replayReason,
}: RefreshInkStaticOutputOptions): void {
  recordTranscriptReplay(replayReason);
  invalidateOutput?.(true);
  writeToStdout(clearTerminalSequence);
  resetStaticHeader?.();
  bumpStaticKey();
}
