import { Box } from 'ink';

import { PENDING_USER_INPUT_INDENT } from '@/components/askUser/constants';
import type {
  AskUserFormState,
  AskUserTypingGuard,
} from '@/components/askUser/types';
import { AskUserConfirmation } from '@/components/AskUserConfirmation';
import { OptionsPicker } from '@/components/OptionsPicker';
import { InputAfterDraw, usePromptAnswered } from '@/contexts/KeypressProvider';
import type { PendingUserInputPrompt as PendingPrompt } from '@/hooks/types';
import type { useOptionsPickerFormState } from '@/hooks/useOptionsPickerFormState';
import {
  rejectAskUserAnswers,
  resolveAskUserAnswers,
  resolvePickerSelection,
} from '@/services/AskUserAnswerStore';

import type { ReactNode } from 'react';

/**
 * The AskUser questionnaire or picker a tool call waits on, in the input
 * area. Each request mounts its own form, so a mouse press on one request's
 * option can't answer the request that replaced it, whose options may share
 * its IDs, and it takes no input read before it was drawn.
 */
export function PendingUserInputPrompt({
  prompt,
  place,
  width,
  pickerForm,
  askUserState,
  onAskUserStateChange,
  isFocused,
  typingGuard,
  reservedRows,
  onReadInFull,
  hint,
}: {
  prompt: PendingPrompt;
  /** The session on screen, where the prompt is answered. */
  place: string | undefined;
  /** The input area's width; the prompt draws within its indent. */
  width: number;
  pickerForm: ReturnType<typeof useOptionsPickerFormState>;
  askUserState: AskUserFormState;
  onAskUserStateChange: (state: AskUserFormState) => void;
  /** Without it, the prompt takes no keys. */
  isFocused: boolean;
  /** As on {@link AskUserConfirmation}: Droid asked it, so always set. */
  typingGuard: AskUserTypingGuard;
  /**
   * Rows the input area draws beside a questionnaire, which it leaves room
   * for.
   */
  reservedRows?: number;
  /** As on {@link AskUserConfirmation}. */
  onReadInFull?: () => void;
  hint?: ReactNode;
}) {
  const formWidth = Math.max(1, width - PENDING_USER_INPUT_INDENT);
  const promptAnswered = usePromptAnswered();
  const cancel = () => {
    rejectAskUserAnswers(prompt.toolCallId);
    promptAnswered(place);
  };
  return (
    <Box marginLeft={PENDING_USER_INPUT_INDENT} flexDirection="column">
      <InputAfterDraw
        place={place}
        prompt={prompt.requestId ?? prompt.toolCallId}
      >
        {'picker' in prompt ? (
          pickerForm && (
            <OptionsPicker
              key={prompt.toolCallId}
              request={prompt.picker}
              onComplete={(result) => {
                resolvePickerSelection(prompt.toolCallId, result);
                promptAnswered(place);
              }}
              onCancel={cancel}
              isFocused={isFocused}
              width={formWidth}
              state={pickerForm.state}
              onStateChange={pickerForm.onStateChange}
            />
          )
        ) : (
          <AskUserConfirmation
            key={prompt.toolCallId}
            questions={prompt.questions}
            onComplete={(answers) => {
              resolveAskUserAnswers(prompt.toolCallId, answers);
              promptAnswered(place);
            }}
            onCancel={cancel}
            isFocused={isFocused}
            typingGuard={typingGuard}
            width={formWidth}
            reservedRows={reservedRows}
            onReadInFull={onReadInFull}
            state={askUserState}
            onStateChange={onAskUserStateChange}
          />
        )}
      </InputAfterDraw>
      {hint}
    </Box>
  );
}
