import { exec } from 'node:child_process';
import { promisify } from 'node:util';

import { useCallback, useState } from 'react';

import { logError } from '@factory/logging';

import { ReviewStep } from '@/components/review/enums';
import type {
  CommitInfo,
  ReviewPreset,
  ReviewRemoteTarget,
  ReviewResults,
} from '@/components/review/types';
import type { UseReviewManager } from '@/hooks/types';

import type { QueuePlacement } from '@factory/droid-sdk-core/protocol/droid';

const execAsync = promisify(exec);

const INITIAL_STEP = ReviewStep.Preset;

export function useReviewManager(): UseReviewManager {
  const [show, setShow] = useState(false);
  const [step, setStep] = useState<ReviewStep>(INITIAL_STEP);
  const [preset, setPreset] = useState<ReviewPreset | null>(null);
  const [baseBranch, setBaseBranch] = useState<string | null>(null);
  const [currentBranch, setCurrentBranch] = useState<string | null>(null);
  const [remoteTarget, setRemoteTarget] = useState<ReviewRemoteTarget | null>(
    null
  );
  const [skipRootReviewMd, setSkipRootReviewMd] = useState(false);
  const [targetCommit, setTargetCommit] = useState<CommitInfo | null>(null);
  const [customInstructions, setCustomInstructions] = useState<string | null>(
    null
  );
  const [reviewResults, setReviewResults] = useState<ReviewResults | null>(
    null
  );
  const [error, setError] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [onReviewStart, setOnReviewStart] = useState<
    | ((
        openingLine: string,
        fullMessage: string,
        queuePlacement?: QueuePlacement
      ) => void)
    | null
  >(null);

  const open = useCallback(
    async (
      onStart?: (
        openingLine: string,
        fullMessage: string,
        queuePlacement?: QueuePlacement
      ) => void,
      target?: ReviewRemoteTarget,
      options?: { skipRootReviewMd?: boolean }
    ) => {
      // Fetch current branch fresh each time the overlay is opened. A remote
      // droid's branch arrives with the branch list the base-branch screen
      // loads, so the overlay opens without a round trip to its machine.
      if (target) {
        setCurrentBranch(null);
      } else {
        try {
          const { stdout } = await execAsync('git rev-parse --abbrev-ref HEAD');
          setCurrentBranch(stdout.trim());
        } catch (err) {
          logError('Failed to get current branch (review manager)', {
            error: err instanceof Error ? err.message : String(err),
          });
          setCurrentBranch(null);
        }
      }

      setRemoteTarget(target ?? null);
      setSkipRootReviewMd(Boolean(options?.skipRootReviewMd));
      setShow(true);
      setStep(INITIAL_STEP);
      setPreset(null);
      setBaseBranch(null);
      setTargetCommit(null);
      setCustomInstructions(null);
      setReviewResults(null);
      setError(null);
      setIsLoading(false);
      setOnReviewStart(() => onStart || null);
    },
    []
  );

  const close = useCallback(() => {
    setShow(false);
    // Reset state after a delay to avoid UI flash
    setTimeout(() => {
      setStep(INITIAL_STEP);
      setPreset(null);
      setBaseBranch(null);
      setTargetCommit(null);
      setCustomInstructions(null);
      setReviewResults(null);
      setError(null);
      setIsLoading(false);
      setOnReviewStart(null);
      setSkipRootReviewMd(false);
    }, 200);
  }, []);

  const startReview = useCallback(
    (
      openingLine: string,
      fullMessage: string,
      queuePlacement?: QueuePlacement
    ) => {
      if (onReviewStart) {
        onReviewStart(openingLine, fullMessage, queuePlacement);
        close();
      }
    },
    [onReviewStart, close]
  );

  return {
    show,
    open,
    close,
    remoteTarget,
    skipRootReviewMd,
    step,
    setStep,
    preset,
    setPreset,
    baseBranch,
    setBaseBranch,
    currentBranch,
    targetCommit,
    setTargetCommit,
    customInstructions,
    setCustomInstructions,
    reviewResults,
    setReviewResults,
    error,
    setError,
    isLoading,
    setIsLoading,
    startReview,
  };
}
