import { Text, Box } from 'ink';

import {
  isQueuedAskUserResult,
  parseQueuedAskUserAlreadyPending,
  parseQueuedAskUserSupersedes,
} from '@factory/droid-sdk-core/protocol/tools';
import {
  parseAskUserResult,
  readSavedAskUserQuestions,
} from '@factory/utils/askUser';
import { toolResultDisplayText, toolResultText } from '@factory/utils/messages';

import { AskUserQuestionText } from '@/components/askUser/AskUserQuestionView';
import { ABORT_NOTICE_DISPLAY_TEXT } from '@/components/chat/constants';
import { COLORS } from '@/components/chat/themedColors';
import { CallStopKind } from '@/components/enums';
import { getHookStopText } from '@/components/toolHeaderState';
import type { ToolHeaderRenderMode } from '@/components/tools/registry/enums';
import {
  ToolComponent,
  ToolComponentProps,
} from '@/components/tools/registry/types';
import type { ToolResultContent } from '@/hooks/types';
import { getI18n } from '@/i18n';
import { isUserCancellationMessage } from '@/utils/error-messages';
import { wordWrapTerminalText } from '@/utils/terminalSegments';
import { truncateLongLine } from '@/utils/truncate';
import type { HeaderLabelPart } from '@/utils/types';

const SINGLE_ANSWER_INDENT = '  ';
const MULTI_ANSWER_INDENT = '   ';

/**
 * A queued call returned at once with a model-facing note; the user sees its
 * questions as waiting for an answer instead.
 */
function isQueuedResult(
  result: ToolResultContent | undefined,
  isError?: boolean
): boolean {
  return (
    result !== undefined &&
    !isError &&
    isQueuedAskUserResult(toolResultText(result))
  );
}

/**
 * What a queued call left behind, e.g. "2 questions · Droid kept working",
 * "2 questions · already asked" for one that repeated a pending set, or
 * "2 questions · replaces the earlier set" for one that replaced it; none for
 * any other call, whose form or answers sit right under its row. The replaced
 * call's own row stays as it was drawn, as an answered call's does.
 */
function getQueuedCallSummary(
  input: Record<string, unknown>,
  result: ToolResultContent | undefined,
  isError: boolean | undefined
): string | undefined {
  if (!isQueuedResult(result, isError)) return undefined;
  const count = readSavedAskUserQuestions(input).length;
  if (count === 0) return undefined;
  const t = getI18n().t;
  const text = toolResultText(result);
  const outcome =
    parseQueuedAskUserAlreadyPending(text) !== undefined
      ? t('common:toolDisplay.askUser.alreadyAsked')
      : parseQueuedAskUserSupersedes(text) !== undefined
        ? t('common:toolDisplay.askUser.replacesEarlier')
        : t('common:toolDisplay.askUser.keptWorking');
  return `${t('common:toolDisplay.askUser.questionCount', { count })} · ${outcome}`;
}

/**
 * Each question, with what came back under it once answered, whole: once the
 * form closes, this is the only copy of the question. A question draws as the
 * review lists it. The prefixes sit in a column of their own, so a wrapped or
 * multi-line question or answer keeps its indent.
 */
function AskUserQuestionList({
  entries,
  contentWidth,
}: {
  entries: { question: string; answer?: string }[];
  contentWidth: number;
}) {
  const showQuestionNumbers = entries.length > 1;

  return (
    <Box flexDirection="column">
      {entries.map((entry, idx) => {
        const questionPrefix = showQuestionNumbers ? `${idx + 1}. ` : '';
        const answerIndent = showQuestionNumbers
          ? MULTI_ANSWER_INDENT
          : SINGLE_ANSWER_INDENT;

        return (
          <Box
            key={idx}
            flexDirection="column"
            // A question with its answer reads as one block; bare questions
            // read as one list.
            marginBottom={
              entry.answer !== undefined && idx < entries.length - 1 ? 1 : 0
            }
          >
            <Box flexDirection="row">
              {showQuestionNumbers && (
                <Box flexShrink={0}>
                  <Text color={COLORS.text.muted}>{questionPrefix}</Text>
                </Box>
              )}
              <AskUserQuestionText
                question={entry.question}
                width={contentWidth - questionPrefix.length}
                muted
              />
            </Box>
            {entry.answer !== undefined && (
              <Box flexDirection="row">
                <Box flexShrink={0}>
                  <Text color={COLORS.text.muted}>{answerIndent}</Text>
                </Box>
                <Text color={COLORS.success}>
                  {wordWrapTerminalText(
                    entry.answer,
                    contentWidth - answerIndent.length
                  )}
                </Text>
              </Box>
            )}
          </Box>
        );
      })}
    </Box>
  );
}

function askedQuestions(input: Record<string, unknown>) {
  return readSavedAskUserQuestions(input).map(({ question }) => ({
    question,
  }));
}

/**
 * What the call asked and what came back: each question with its answer, or,
 * for a call that ended with none, its questions above how it ended. A call
 * whose questions still wait, on its form right under its row or queued for
 * the person, shows nothing here unless `listWaiting` asks for its questions.
 */
function renderAnswers(
  { input, result, isError, contentWidth, callStop }: ToolComponentProps,
  listWaiting: boolean
) {
  if (
    callStop?.kind === CallStopKind.HookStop ||
    callStop?.kind === CallStopKind.Interrupted
  ) {
    const asked = askedQuestions(input);
    return (
      <Box flexDirection="column">
        {asked.length > 0 && (
          <AskUserQuestionList entries={asked} contentWidth={contentWidth} />
        )}
        <Text color={COLORS.text.muted}>
          {callStop.kind === CallStopKind.HookStop
            ? `⎿ ${getHookStopText(callStop.reason, 'notice')}`
            : ABORT_NOTICE_DISPLAY_TEXT}
        </Text>
      </Box>
    );
  }
  const resultText = toolResultDisplayText(result);
  if (
    isQueuedResult(result, isError) ||
    (!isError && resultText.trim() === '')
  ) {
    const asked = listWaiting ? askedQuestions(input) : [];
    return asked.length > 0 ? (
      <AskUserQuestionList entries={asked} contentWidth={contentWidth} />
    ) : null;
  }

  const qaList = isError ? [] : parseAskUserResult(resultText);
  if (qaList.length > 0) {
    return <AskUserQuestionList entries={qaList} contentWidth={contentWidth} />;
  }

  const asked = askedQuestions(input);
  return (
    <Box flexDirection="column">
      {asked.length > 0 && (
        <AskUserQuestionList entries={asked} contentWidth={contentWidth} />
      )}
      {!isError ? (
        <Text color={COLORS.text.muted}>↳ {resultText}</Text>
      ) : isUserCancellationMessage(resultText) ? (
        <Text color={COLORS.text.muted}>{ABORT_NOTICE_DISPLAY_TEXT}</Text>
      ) : (
        <Text color={COLORS.error}>{resultText}</Text>
      )}
    </Box>
  );
}

export const AskUserTool: ToolComponent = {
  getHeaderLabel(_input: Record<string, unknown>): string {
    return '';
  },

  getHeaderParts(
    input: Record<string, unknown>,
    partsWidth: number,
    _renderMode?: ToolHeaderRenderMode,
    result?: ToolResultContent,
    isError?: boolean
  ): HeaderLabelPart[] {
    const summary = getQueuedCallSummary(input, result, isError);
    if (summary === undefined) {
      return [];
    }
    // Cut to the columns left, with no floor, so the row never wraps.
    return [
      { text: truncateLongLine(`· ${summary}`, partsWidth), muted: true },
    ];
  },

  renderDetailedView(props: ToolComponentProps) {
    return renderAnswers(props, true);
  },

  renderResult(props: ToolComponentProps) {
    return renderAnswers(props, false);
  },

  getSummaryLine(
    input: Record<string, unknown>,
    result: string,
    isError: boolean
  ): string {
    if (isError) {
      return result;
    }

    const summary = getQueuedCallSummary(input, result, isError);
    if (summary !== undefined) {
      return summary;
    }

    const qaList = parseAskUserResult(result);
    if (qaList.length === 0) {
      return getI18n().t('common:toolDisplay.askUser.noAnswers');
    }

    return getI18n().t('common:toolDisplay.askUser.summaryCollected', {
      count: qaList.length,
    });
  },
};
