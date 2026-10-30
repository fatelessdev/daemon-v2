import { Box, Text } from 'ink';

import {
  getAskUserSelectedOptionIndices,
  hasAskUserAnswer,
  isAskUserCustomAnswerSelected,
} from '@/components/askUser/state';
import type {
  AskUserAnswerState,
  AskUserFormState,
} from '@/components/askUser/types';
import { COLORS } from '@/components/chat/themedColors';
import type { AskUserParsedQuestion } from '@/utils/askUser/types';

import type React from 'react';

interface AskUserTopicNavBarProps {
  questions: AskUserParsedQuestion[];
  state: AskUserFormState;
}

export function AskUserTopicNavBar({
  questions,
  state,
}: AskUserTopicNavBarProps) {
  if (questions.length <= 1) {
    return null;
  }

  return (
    <Box flexDirection="row">
      {questions.map((q, idx) => {
        const isAnswered = hasAskUserAnswer(q, state.answers[idx]);
        const isCurrent = idx === state.questionIndex;
        const marker = isAnswered ? '● ' : '○ ';
        let color = COLORS.text.muted;
        if (isCurrent) {
          color = COLORS.primary;
        } else if (isAnswered) {
          color = COLORS.success;
        }
        const separator = idx < questions.length - 1 ? ' → ' : '';
        return (
          <Text key={idx}>
            <Text color={color} bold={isCurrent}>
              {marker}
              {q.topic}
            </Text>
            <Text color={COLORS.text.muted}>{separator}</Text>
          </Text>
        );
      })}
    </Box>
  );
}

interface AskUserOptionsListProps {
  options: string[];
  answer?: AskUserAnswerState;
  multiSelect?: boolean;
  children?: React.ReactNode;
}

interface AskUserCustomAnswerRowProps {
  isMultiSelect: boolean;
  answer: AskUserAnswerState;
  children: React.ReactNode;
}

interface AskUserActionButtonProps {
  label: string;
  isFocused: boolean;
}

export function AskUserActionButton({
  label,
  isFocused,
}: AskUserActionButtonProps) {
  return (
    <Box marginTop={1}>
      <Text
        color={isFocused ? COLORS.primary : COLORS.text.muted}
        bold={isFocused}
      >
        {label}
      </Text>
    </Box>
  );
}

export function AskUserOptionsList({
  options,
  answer,
  multiSelect = false,
  children,
}: AskUserOptionsListProps) {
  const selectedOptionIndices = answer
    ? getAskUserSelectedOptionIndices(answer)
    : [];
  return (
    <Box marginTop={1} flexDirection="column">
      {options.map((opt, idx) => {
        const isFocused =
          answer?.focus.kind === 'option' && idx === answer.focus.index;
        const isSelected = selectedOptionIndices.includes(idx);
        const shortcutPrefix = idx < 9 ? `${idx + 1}. ` : '';
        const label = multiSelect
          ? `${shortcutPrefix}[${isSelected ? 'x' : ' '}] ${opt}`
          : `${shortcutPrefix}${opt}`;
        return (
          <Box key={`${idx}-${opt}`}>
            <Text
              wrap="wrap"
              color={
                isFocused || isSelected
                  ? COLORS.text.primary
                  : COLORS.text.muted
              }
              bold={isFocused}
            >
              {label}
            </Text>
          </Box>
        );
      })}
      {children}
    </Box>
  );
}

const MULTI_SELECT_MARKER_WIDTH = '[ ] '.length;

export function getAskUserCustomAnswerWidth(
  width: number,
  isMultiSelect: boolean
): number {
  return Math.max(1, width - (isMultiSelect ? MULTI_SELECT_MARKER_WIDTH : 0));
}

export function AskUserCustomAnswerRow({
  isMultiSelect,
  answer,
  children,
}: AskUserCustomAnswerRowProps) {
  const isSelected = isAskUserCustomAnswerSelected(answer);
  return (
    <Box>
      {isMultiSelect && (
        <Text color={isSelected ? COLORS.text.primary : COLORS.text.muted}>
          {`[${isSelected ? 'x' : ' '}] `}
        </Text>
      )}
      {children}
    </Box>
  );
}
