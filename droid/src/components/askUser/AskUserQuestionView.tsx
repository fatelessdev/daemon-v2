import { Box, Text } from 'ink';

import { getAskUserContextLead } from '@factory/utils/askUser';

import {
  ASK_USER_MARKDOWN_CONFIG,
  ASK_USER_REVIEW_MARKDOWN_CONFIG,
} from '@/components/askUser/constants';
import {
  getAskUserAnswer,
  getAskUserSelectedOptionIndices,
  hasAskUserAnswer,
  isAskUserCustomAnswerSelected,
  isAskUserReview,
} from '@/components/askUser/state';
import type {
  AskUserAnswerState,
  AskUserFocus,
  AskUserFormState,
} from '@/components/askUser/types';
import { COLORS } from '@/components/chat/themedColors';
import { wrapTextToPhysicalRows } from '@/components/chat/wrapText';
import { MouseTargetBox } from '@/components/common/MouseTargetBox';
import { MarkdownText } from '@/components/MarkdownText';
import { measureMarkdownRows } from '@/components/renderMarkdown';
import type { AskUserParsedQuestion } from '@/utils/askUser/types';
import { displayWidth, truncateEndByDisplayWidth } from '@/utils/displayWidth';
import { parseMarkdown } from '@/utils/markdown/parser';
import { getThemedMarkdownConfig } from '@/utils/markdown/themedConfig';
import { sanitizeTerminalDisplayText } from '@/utils/sanitizeTerminalDisplayText';

import type React from 'react';

/** Question text comes from the model, so control sequences are stripped. */
export function toAskUserDisplayText(text: string): string {
  return sanitizeTerminalDisplayText(text, { stripSgr: true });
}

interface AskUserTopicNavBarProps {
  questions: AskUserParsedQuestion[];
  state: AskUserFormState;
  /** Names a last entry for the review, which follows the last question. */
  reviewLabel?: string;
  width: number;
}

type AskUserTopicNavTone = 'current' | 'answered' | 'unanswered' | 'muted';

interface AskUserTopicNavSegment {
  text: string;
  tone: AskUserTopicNavTone;
}

/** Read at render time: COLORS follows the active theme. */
function getTopicNavColor(tone: AskUserTopicNavTone): string {
  switch (tone) {
    case 'current':
      return COLORS.primary;
    case 'answered':
      return COLORS.success;
    case 'unanswered':
    case 'muted':
      return COLORS.text.muted;
    default: {
      const exhaustiveCheck: never = tone;
      return exhaustiveCheck;
    }
  }
}

/**
 * The rows a terminal draws `text` in at `width`: each of its lines
 * word-wrapped, up to `maxRows` rows. A cluster wider than the whole row is
 * elided rather than overflowing it.
 */
function wrapAskUserText(
  text: string,
  width: number,
  maxRows = Infinity
): string[] {
  const rows: string[] = [];
  for (const line of text.split('\n')) {
    rows.push(
      ...wrapTextToPhysicalRows(line, width, maxRows - rows.length).map((row) =>
        truncateEndByDisplayWidth(row, width)
      )
    );
    if (rows.length >= maxRows) break;
  }
  return rows;
}

/**
 * `text` word-wrapped to `width` and cut to `rows` rows, the last ending in
 * `…` when the text goes on past them.
 */
export function clampAskUserText(
  text: string,
  width: number,
  rows: number
): string[] {
  if (rows <= 0 || width < 1) return [];
  const wrapped = wrapAskUserText(text, width, rows + 1).map((row) =>
    row.trim()
  );
  if (wrapped.length <= rows) return wrapped;
  let last = wrapped[rows - 1]!;
  while (last && displayWidth(`${last} …`) > width) {
    const space = last.lastIndexOf(' ');
    if (space === -1) {
      return [
        ...wrapped.slice(0, rows - 1),
        truncateEndByDisplayWidth(`${last}…`, width),
      ];
    }
    last = last.slice(0, space).trimEnd();
  }
  return [...wrapped.slice(0, rows - 1), last ? `${last} …` : '…'];
}

const joinTopicNavSegments = (segments: readonly AskUserTopicNavSegment[]) =>
  segments.map((segment) => segment.text).join('');

/**
 * The topic bar's text, in order: each topic with its answered marker, the
 * arrows between them and the review entry. A bar that would take a second
 * row, by wrapping or by a line break in a topic, is one row instead: every
 * marker, the position, and the current topic cut to the row, or the review
 * entry cut to the row once it is shown.
 */
function getAskUserTopicNavSegments(
  questions: AskUserParsedQuestion[],
  state: AskUserFormState,
  reviewLabel: string | undefined,
  width: number
): AskUserTopicNavSegment[] {
  const markers = questions.map((q, idx): AskUserTopicNavSegment => {
    const isAnswered = hasAskUserAnswer(q, state.answers[idx]);
    return {
      text: isAnswered ? '●' : '○',
      tone:
        idx === state.questionIndex
          ? 'current'
          : isAnswered
            ? 'answered'
            : 'unanswered',
    };
  });
  const review: AskUserTopicNavSegment[] = reviewLabel
    ? [
        {
          text: reviewLabel,
          tone: isAskUserReview(questions, state) ? 'current' : 'unanswered',
        },
      ]
    : [];
  const bar = questions.flatMap((q, idx): AskUserTopicNavSegment[] => [
    {
      text: `${markers[idx]!.text} ${toAskUserDisplayText(q.topic)}`,
      tone: markers[idx]!.tone,
    },
    ...(idx < questions.length - 1 || reviewLabel
      ? [{ text: ' → ', tone: 'muted' as const }]
      : []),
    ...(idx === questions.length - 1 ? review : []),
  ]);
  const barText = joinTopicNavSegments(bar);
  if (!barText.includes('\n') && displayWidth(barText) <= width) {
    return bar;
  }

  const current = questions[state.questionIndex];
  const head: AskUserTopicNavSegment[] = [
    ...markers,
    {
      text: current ? ` ${state.questionIndex + 1}/${questions.length} ` : ' ',
      tone: 'muted',
    },
  ];
  const [shown] = clampAskUserText(
    current ? toAskUserDisplayText(current.topic) : (reviewLabel ?? ''),
    width - displayWidth(joinTopicNavSegments(head)),
    1
  );
  return shown ? [...head, { text: shown, tone: 'current' }] : head;
}

export function AskUserTopicNavBar({
  questions,
  state,
  reviewLabel,
  width,
}: AskUserTopicNavBarProps) {
  if (questions.length <= 1) {
    return null;
  }

  // One row, whatever the width: the form's budget counts it as one.
  return (
    <Text wrap="truncate-end">
      {getAskUserTopicNavSegments(questions, state, reviewLabel, width).map(
        (segment, idx) => (
          <Text
            key={idx}
            color={getTopicNavColor(segment.tone)}
            bold={segment.tone === 'current'}
          >
            {segment.text}
          </Text>
        )
      )}
    </Text>
  );
}

interface AskUserOptionsListProps {
  options: string[];
  /** Index-aligned with `options`; each shows under its label. */
  descriptions?: string[];
  width: number;
  /**
   * Set for a list whose descriptions do not all fit: only the focused option
   * keeps its description, cut to this many rows, so the question and every
   * label stay on screen as focus moves.
   */
  focusedDescriptionRows?: number;
  /** The rows each label keeps, the last ending in `…` when it goes on. */
  labelRows?: number;
  /** The blank row above the list, which a form short of rows gives back. */
  marginTop?: 0 | 1;
  /**
   * The form's answer, which focuses and checks options. Without one the
   * list reads as text: every label alike, in the text color.
   */
  answer?: AskUserAnswerState;
  multiSelect?: boolean;
  /** Acts on a clicked option, by its index; without it, a click does nothing. */
  onOptionPress?: (index: number) => void;
  /** Acts as a hovering pointer moves onto a clickable option, by its index. */
  onOptionHover?: (index: number) => void;
  children?: React.ReactNode;
}

/** What the mouse does on a row; without `onPress`, it does nothing. */
interface AskUserRowMouse {
  onPress?: () => void;
  onHover?: () => void;
}

interface AskUserCustomAnswerRowProps extends Pick<AskUserRowMouse, 'onPress'> {
  isMultiSelect: boolean;
  answer: AskUserAnswerState;
  children: React.ReactNode;
}

interface AskUserActionButtonProps extends AskUserRowMouse {
  label: string;
  isFocused: boolean;
  width: number;
  /** In a form cut to fit: no margin above it, and one row. */
  cut?: boolean;
}

export function AskUserActionButton({
  label,
  isFocused,
  width,
  cut = false,
  onPress,
  onHover,
}: AskUserActionButtonProps) {
  return (
    <Box marginTop={cut ? 0 : 1}>
      <MouseTargetBox onPress={onPress} onHover={onHover}>
        <Text
          color={isFocused ? COLORS.primary : COLORS.text.muted}
          bold={isFocused}
        >
          {(cut
            ? clampAskUserText(label, width, 1)
            : wrapAskUserText(label, width)
          ).join('\n')}
        </Text>
      </MouseTargetBox>
    </Box>
  );
}

/** The opening words of a question's context as the form draws them. */
export function getAskUserLeadText(context: string | undefined): string {
  return context ? toAskUserDisplayText(getAskUserContextLead(context)) : '';
}

/** The opening words of the question's context, muted, under the question. */
export function AskUserLead({
  text,
  width,
  rows,
}: {
  text: string;
  width: number;
  rows: number;
}) {
  const lines = clampAskUserText(text, width, rows);
  return lines.length > 0 ? (
    <Text color={COLORS.text.muted}>{lines.join('\n')}</Text>
  ) : null;
}

/** The rows {@link AskUserQuestionText} draws `question` in at `width`. */
function measureAskUserQuestionRows(question: string, width: number): number {
  return measureMarkdownRows(parseMarkdown(toAskUserDisplayText(question)), {
    ...getThemedMarkdownConfig(),
    ...ASK_USER_MARKDOWN_CONFIG,
    maxWidth: width,
  });
}

/** What ends the last row of a question cut to fit. */
const CUT_MARK = ' …';

/**
 * The form's title: the question to answer, as its Markdown draws. Cut to
 * `rows`, the rows it draws are cut, the last ending in `…`. `muted`, as
 * the review lists it.
 */
export function AskUserQuestionText({
  question,
  width,
  rows,
  muted = false,
}: {
  question: string;
  width: number;
  rows?: number;
  muted?: boolean;
}) {
  const text = toAskUserDisplayText(question);
  const config = muted
    ? ASK_USER_REVIEW_MARKDOWN_CONFIG
    : ASK_USER_MARKDOWN_CONFIG;
  const color = muted ? COLORS.text.muted : undefined;
  if (
    rows !== undefined &&
    rows < measureAskUserQuestionRows(question, width)
  ) {
    const mark = width > CUT_MARK.length ? CUT_MARK : CUT_MARK.trim();
    const textWidth = width - mark.length;
    return (
      <Box width={width} height={rows}>
        {textWidth > 0 && (
          <Box width={textWidth} height={rows} overflowY="hidden">
            <MarkdownText config={config} color={color} maxWidth={textWidth}>
              {text}
            </MarkdownText>
          </Box>
        )}
        <Box height={rows} alignItems="flex-end">
          <Text bold={!muted} color={color}>
            {mark}
          </Text>
        </Box>
      </Box>
    );
  }
  return (
    <Box width={width} overflowX="hidden">
      <MarkdownText config={config} color={color} maxWidth={width}>
        {text}
      </MarkdownText>
    </Box>
  );
}

function getOptionPrefixes(
  idx: number,
  multiSelect: boolean,
  isSelected: boolean
) {
  return {
    shortcutPrefix: idx < 9 ? `${idx + 1}. ` : '',
    markerPrefix: multiSelect ? `[${isSelected ? 'x' : ' '}] ` : '',
  };
}

/**
 * An option's label after its number and checkbox, measured and drawn: its
 * wrapped rows continue under its first word, not under its number, cut to
 * `rows`.
 */
function wrapOptionLabel(
  prefix: string,
  label: string,
  width: number,
  rows = Infinity
): string[] {
  const indent = displayWidth(prefix);
  if (width <= indent) {
    return clampAskUserText(`${prefix}${label}`, width, rows);
  }
  return clampAskUserText(label, width - indent, rows).map(
    (row, index) => `${index === 0 ? prefix : ' '.repeat(indent)}${row}`
  );
}

/**
 * The rows an option's description takes under its label, measured and
 * drawn.
 */
function wrapOptionDescription(
  description: string | undefined,
  width: number,
  rows: number
): string[] {
  const text = description?.trim();
  return text ? clampAskUserText(text, width, rows) : [];
}

/** Rows each option's label and description fill at `width`. */
function measureAskUserOptionRows({
  options,
  descriptions,
  width,
  multiSelect = false,
}: {
  options: string[];
  descriptions?: string[];
  width: number;
  multiSelect?: boolean;
}): { labels: number[]; descriptions: number[] } {
  const labelRows: number[] = [];
  const descriptionRows = options.map((opt, idx) => {
    const { shortcutPrefix, markerPrefix } = getOptionPrefixes(
      idx,
      multiSelect,
      false
    );
    labelRows.push(
      wrapOptionLabel(`${shortcutPrefix}${markerPrefix}`, opt, width).length
    );
    return wrapOptionDescription(
      descriptions?.[idx],
      width - shortcutPrefix.length - markerPrefix.length,
      Infinity
    ).length;
  });
  return { labels: labelRows, descriptions: descriptionRows };
}

/** The most rows a question's lead takes, when the terminal has them. */
const ASK_USER_LEAD_ROWS = 3;

/**
 * The rows a question takes in `budget`, given in this order: its text, its
 * labels and a multi-select's action button; one row of its lead; every
 * description when all fit (`fitsAll`), else the focused one cut to the
 * `room` left; then up to two more lead rows from what the tallest focus
 * leaves. `rows` is with the tallest description focused, so the question
 * keeps its height as focus moves; `drawnRows` is with `focus`.
 *
 * A text and labels taller than `budget` are cut (`cut`), each ending in
 * `…`: every label keeps its first row and the question at least its first,
 * the question takes what the labels' first rows leave (`questionRows`),
 * then every label as many rows as what the question leaves allows
 * (`labelRows`), and the button one row with no margin. `essentialRows` is
 * the text, labels and button uncut; `smallestRows` the fewest they take.
 */
export function layoutAskUserQuestion({
  question,
  lead,
  width,
  budget,
  actionLabel,
}: {
  question: AskUserParsedQuestion;
  lead: string;
  width: number;
  budget: number;
  actionLabel: string;
}) {
  const { labels, descriptions } = measureAskUserOptionRows({
    options: question.options,
    descriptions: question.optionDescriptions,
    width,
    multiSelect: !!question.multiSelect,
  });
  const wholeQuestionRows = measureAskUserQuestionRows(
    question.question,
    width
  );
  // The action button and its margin; cut, the button keeps one row.
  const wholeActionRows = question.multiSelect
    ? wrapAskUserText(actionLabel, width).length + 1
    : 0;
  const sumLabelRows = (cap: number) =>
    labels.reduce((sum, rows) => sum + Math.min(rows, cap), 0);
  const essentialRows =
    wholeQuestionRows + sumLabelRows(Infinity) + wholeActionRows;
  const cut = essentialRows > budget;
  const actionRows = cut && question.multiSelect ? 1 : wholeActionRows;
  const questionRows = cut
    ? Math.max(
        1,
        Math.min(wholeQuestionRows, budget - actionRows - labels.length)
      )
    : wholeQuestionRows;
  let labelRows = Infinity;
  if (cut) {
    labelRows = Math.max(1, ...labels);
    while (
      labelRows > 1 &&
      questionRows + sumLabelRows(labelRows) + actionRows > budget
    ) {
      labelRows--;
    }
  }
  const shownRows = questionRows + sumLabelRows(labelRows) + actionRows;
  const firstLeadRow = lead && shownRows + 1 <= budget ? 1 : 0;
  const fixedRows = shownRows + firstLeadRow;
  const allDescriptionRows = descriptions.reduce((sum, rows) => sum + rows, 0);
  const allRows = fixedRows + allDescriptionRows;
  const fitsAll = allRows <= budget;
  const room = Math.max(0, budget - fixedRows);
  const tallestRows = fitsAll
    ? allRows
    : fixedRows + Math.min(Math.max(0, ...descriptions), room);
  const leadRows =
    firstLeadRow +
    (firstLeadRow
      ? Math.min(
          ASK_USER_LEAD_ROWS - 1,
          budget - tallestRows,
          clampAskUserText(lead, width, ASK_USER_LEAD_ROWS).length - 1
        )
      : 0);
  const moreLeadRows = leadRows - firstLeadRow;
  return {
    essentialRows,
    smallestRows: 1 + labels.length + (question.multiSelect ? 1 : 0),
    cut,
    questionRows: questionRows < wholeQuestionRows ? questionRows : undefined,
    labelRows: cut ? labelRows : undefined,
    leadRows,
    fitsAll,
    room,
    rows: tallestRows + moreLeadRows,
    drawnRows: (focus: AskUserFocus) =>
      fixedRows +
      moreLeadRows +
      (fitsAll
        ? allDescriptionRows
        : focus.kind === 'option'
          ? Math.min(descriptions[focus.index] ?? 0, room)
          : 0),
  };
}
export function AskUserOptionsList({
  options,
  descriptions,
  width,
  focusedDescriptionRows,
  labelRows,
  marginTop = 1,
  answer,
  multiSelect = false,
  onOptionPress,
  onOptionHover,
  children,
}: AskUserOptionsListProps) {
  const selectedOptionIndices = answer
    ? getAskUserSelectedOptionIndices(answer)
    : [];
  return (
    <Box marginTop={marginTop} flexDirection="column">
      {options.map((opt, idx) => {
        const isFocused =
          answer?.focus.kind === 'option' && idx === answer.focus.index;
        const isSelected = selectedOptionIndices.includes(idx);
        const { shortcutPrefix, markerPrefix } = getOptionPrefixes(
          idx,
          multiSelect,
          isSelected
        );
        const label = wrapOptionLabel(
          `${shortcutPrefix}${markerPrefix}`,
          opt,
          width,
          labelRows
        );
        const indent = shortcutPrefix.length + markerPrefix.length;
        const description = wrapOptionDescription(
          descriptions?.[idx],
          width - indent,
          focusedDescriptionRows === undefined
            ? Infinity
            : isFocused
              ? focusedDescriptionRows
              : 0
        );
        const isActive = isFocused || isSelected;
        return (
          <MouseTargetBox
            key={`${idx}-${opt}`}
            onPress={
              onOptionPress &&
              (() => {
                onOptionPress(idx);
              })
            }
            onHover={onOptionHover && (() => onOptionHover(idx))}
          >
            <Text
              color={
                isFocused
                  ? COLORS.primary
                  : isSelected || !answer
                    ? COLORS.text.primary
                    : COLORS.text.secondary
              }
              bold={isFocused}
            >
              {label.join('\n')}
            </Text>
            {description.length > 0 ? (
              <Box paddingLeft={indent}>
                {/* One tone below its label, without dimColor: faint on the
                    muted tone falls below 2:1 contrast on dark backgrounds. */}
                <Text
                  color={isActive ? COLORS.text.secondary : COLORS.text.muted}
                >
                  {description.join('\n')}
                </Text>
              </Box>
            ) : null}
          </MouseTargetBox>
        );
      })}
      {children}
    </Box>
  );
}

const REVIEW_ANSWER_MARK = '→ ';

/**
 * Each question of a review and its answer at `width`: the rows the
 * question's Markdown draws and the answer's rows, whole or cut to one row
 * each, ending in `…`.
 */
function getAskUserReviewRows(
  questions: readonly AskUserParsedQuestion[],
  answers: AskUserFormState['answers'],
  width: number,
  cut: boolean
): { questionRows: number; answer: string[] }[] {
  const answerWidth = Math.max(1, width - REVIEW_ANSWER_MARK.length);
  return questions.map((question, index) => {
    const answer = getAskUserAnswer(question, answers[index]) ?? '';
    return {
      questionRows: cut
        ? 1
        : measureAskUserQuestionRows(question.question, width),
      answer: cut
        ? clampAskUserText(answer, answerWidth, 1)
        : wrapAskUserText(answer, answerWidth),
    };
  });
}

/**
 * How the review fits `rows`: whole with its margins, whole without them,
 * or each question and answer cut to a row; undefined when not even that
 * fits. Around them it draws the topic bar, its title, the submit button and
 * the help row.
 */
export function layoutAskUserReview({
  questions,
  answers,
  width,
  rows,
  submitLabel,
}: {
  questions: readonly AskUserParsedQuestion[];
  answers: AskUserFormState['answers'];
  width: number;
  rows: number;
  submitLabel: string;
}): { margins: boolean; cut: boolean } | undefined {
  const pairRows = (cut: boolean) =>
    getAskUserReviewRows(questions, answers, width, cut).reduce(
      (sum, pair) =>
        sum + Math.max(1, pair.questionRows) + Math.max(1, pair.answer.length),
      0
    );
  const submitRows = wrapAskUserText(submitLabel, width).length;
  // The topic bar, the title, cut to a row, the submit button and the help
  // row.
  const whole = 3 + pairRows(false) + submitRows;
  // Above the title, the answers, the button and the help row.
  if (whole + 4 <= rows) return { margins: true, cut: false };
  if (whole <= rows) return { margins: false, cut: false };
  if (4 + pairRows(true) <= rows) return { margins: false, cut: true };
  return undefined;
}

interface AskUserReviewAnswersProps {
  questions: AskUserParsedQuestion[];
  answers: AskUserFormState['answers'];
  width: number;
  marginTop: number;
  /** Each question and answer cut to one row. */
  cut: boolean;
}

export function AskUserReviewAnswers({
  questions,
  answers,
  width,
  marginTop,
  cut,
}: AskUserReviewAnswersProps) {
  return (
    <Box marginTop={marginTop} flexDirection="column">
      {getAskUserReviewRows(questions, answers, width, cut).map(
        (pair, index) => (
          <Box key={index} flexDirection="column">
            <AskUserQuestionText
              question={questions[index]?.question ?? ''}
              width={width}
              rows={cut ? 1 : undefined}
              muted
            />
            <Box flexDirection="row">
              <Box flexShrink={0}>
                <Text>{REVIEW_ANSWER_MARK}</Text>
              </Box>
              <Text>{pair.answer.join('\n') || ' '}</Text>
            </Box>
          </Box>
        )
      )}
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
  onPress,
}: AskUserCustomAnswerRowProps) {
  const isSelected = isAskUserCustomAnswerSelected(answer);
  const isFocused = answer.focus.kind === 'custom';
  return (
    <MouseTargetBox onPress={onPress}>
      <Box>
        {isMultiSelect && (
          <Text
            color={
              isFocused
                ? COLORS.primary
                : isSelected
                  ? COLORS.text.primary
                  : COLORS.text.secondary
            }
            bold={isFocused}
          >
            {`[${isSelected ? 'x' : ' '}] `}
          </Text>
        )}
        {children}
      </Box>
    </MouseTargetBox>
  );
}
