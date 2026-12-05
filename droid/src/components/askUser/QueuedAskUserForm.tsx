import { useTranslation } from 'react-i18next';

import type {
  AskUserFormState,
  AskUserTypingGuard,
} from '@/components/askUser/types';
import { AskUserConfirmation } from '@/components/AskUserConfirmation';
import { InputAfterDraw } from '@/contexts/KeypressProvider';
import type {
  AskUserCollectedAnswer,
  QueuedAskUserPrompt,
} from '@/services/askUser/types';

interface QueuedAskUserFormProps {
  prompt: QueuedAskUserPrompt;
  /**
   * The session it is answered in and the request of every round it holds,
   * for `InputAfterDraw`.
   */
  place?: string;
  requests?: readonly string[];
  formState: AskUserFormState;
  /** 1-based place of the shown set among the sets pending. */
  round: number;
  /** Queued sets not yet submitted or skipped. */
  rounds: number;
  onFormStateChange: (state: AskUserFormState) => void;
  onComplete: (answers: AskUserCollectedAnswer[]) => void;
  onNavigatePastEdge: (direction: -1 | 1) => void;
  /** Esc: hides the form, the sets still pending. */
  onClose: () => void;
  /** Ctrl+X: skips the set shown. */
  onDismiss: () => void;
  width: number;
  /** Passed to the form as its `reservedRows`. */
  reservedRows?: number;
  /** As on {@link AskUserConfirmation}. */
  typingGuard: AskUserTypingGuard | undefined;
  /** Without the focus, the form takes no keys. */
  isFocused?: boolean;
  /** Passed to the form as its `onReadInFull`. */
  onReadInFull?: () => void;
}

/**
 * One queued set in the AskUser form, with its place among the sets pending.
 * Esc hides the form and Ctrl+X skips the set shown; neither stops Droid.
 */
export function QueuedAskUserForm({
  prompt,
  place,
  requests,
  formState,
  round,
  rounds,
  onFormStateChange,
  onComplete,
  onNavigatePastEdge,
  onClose,
  onDismiss,
  width,
  reservedRows,
  typingGuard,
  isFocused = true,
  onReadInFull,
}: QueuedAskUserFormProps) {
  const { t } = useTranslation();
  return (
    <InputAfterDraw
      place={place}
      prompt={prompt.requestId}
      alongside={requests}
    >
      <AskUserConfirmation
        key={prompt.requestId}
        questions={prompt.questions}
        onComplete={onComplete}
        onCancel={onClose}
        onDismiss={onDismiss}
        roundHint={
          rounds > 1
            ? t('common:askUser.queued.round', {
                current: round,
                total: rounds,
              })
            : undefined
        }
        onNavigatePastEdge={onNavigatePastEdge}
        typingGuard={typingGuard}
        onReadInFull={onReadInFull}
        isFocused={isFocused}
        width={width}
        reservedRows={reservedRows}
        state={formState}
        onStateChange={onFormStateChange}
      />
    </InputAfterDraw>
  );
}
