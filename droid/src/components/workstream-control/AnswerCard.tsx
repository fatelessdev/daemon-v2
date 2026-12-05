import { Box, type DOMElement, Text } from 'ink';
import { memo, useCallback, useLayoutEffect, useMemo, useRef } from 'react';

import { logException } from '@factory/logging';

import { QueuedAskUserForm } from '@/components/askUser/QueuedAskUserForm';
import { AskUserConfirmation } from '@/components/AskUserConfirmation';
import { BatchToolConfirmationMessage } from '@/components/BatchToolConfirmationMessage';
import { COLORS } from '@/components/chat/themedColors';
import { ReportRows } from '@/components/common/ReportRows';
import { MouseTargetsContext } from '@/components/common/useMouseTarget';
import { OptionsPicker } from '@/components/OptionsPicker';
import { PromptHostContext } from '@/components/PromptHostContext';
import {
  AnswerCardHostedKind,
  AnswerCardKind,
} from '@/components/workstream-control/enums';
import type {
  AnswerCardController,
  AnswerCardHosted,
  AnswerCardTitlePart,
} from '@/components/workstream-control/types';
import { KEYPRESS_LAYER_ORDER } from '@/contexts/constants';
import { KeypressLayer } from '@/contexts/enums';
import {
  InputAfterDraw,
  isKeypressHandled,
  KeypressContext,
  useKeypressProvider,
} from '@/contexts/KeypressProvider';
import type { KeypressContextValue, KeypressHandler } from '@/contexts/types';
import { TerminalDimensionsOverrideContext } from '@/hooks/useTerminalDimensions';
import { getI18n } from '@/i18n';
import type { KeyEvent } from '@/keyboard/types';
import {
  renderTwoSidedTerminalRow,
  segmentsWidth,
  textSegment,
  truncateSegments,
} from '@/utils/terminalSegments';

/** A styled line cut to `width`, with `status` at its end. */
function TitleLine({
  parts,
  status,
  width,
  focused,
}: {
  parts: readonly AnswerCardTitlePart[];
  status?: AnswerCardTitlePart;
  width: number;
  focused: boolean;
}) {
  return (
    <Box width={width} height={1} overflow="hidden">
      <Text>
        {renderTwoSidedTerminalRow({
          left: parts.map((part) =>
            textSegment(part.text, {
              color: part.color,
              bold: focused && part.bold,
              // Faint marks an unfocused card, except on the muted tone,
              // which faint makes unreadable.
              dim: !focused && part.color !== COLORS.text.muted,
            })
          ),
          right: status
            ? truncateSegments(
                [textSegment(status.text, { color: status.color })],
                Math.floor(width / 2)
              )
            : [],
          width,
        })}
      </Text>
    </Box>
  );
}

/**
 * How the line over the composer says to answer its sets: Enter, and Ctrl+X
 * while it skips one and the whole status fits beside the title.
 */
function queuedLineStatus(
  title: readonly AnswerCardTitlePart[],
  width: number,
  skips: boolean
): string {
  const answer = getI18n().t('common:workstreamControl.answerCard.answerHere');
  if (!skips) return answer;
  const full = [answer, getI18n().t('common:askUser.hint.skip')].join(' · ');
  const fullWidth = segmentsWidth([textSegment(full)]);
  const titleWidth = segmentsWidth(title.map(({ text }) => textSegment(text)));
  // TitleLine gives a status at most half the line.
  return fullWidth <= Math.floor(width / 2) &&
    titleWidth + 1 + fullWidth <= width
    ? full
    : answer;
}

/**
 * A keypress context for a hosted prompt that records the handlers it
 * subscribes, so a key the pane took before the prompt had the keys can be
 * handed to them once it does.
 */
function useRecordingKeypress() {
  const keypress = useKeypressProvider();
  const handlersRef = useRef(new Map<KeypressHandler, KeypressLayer>());
  const context = useMemo(
    (): KeypressContextValue => ({
      ...keypress,
      subscribe: (handler, options) => {
        handlersRef.current.set(
          handler,
          options?.layer ?? KeypressLayer.Overlay
        );
        keypress.subscribe(handler, options);
      },
      unsubscribe: (handler) => {
        handlersRef.current.delete(handler);
        keypress.unsubscribe(handler);
      },
    }),
    [keypress]
  );
  // As the provider offers a key: none read before the prompt was shown,
  // then layer by layer, each in the order its handlers subscribed.
  const replay = useCallback(
    (event: KeyEvent) => {
      if (keypress.fresh?.() === false) return;
      for (const layer of KEYPRESS_LAYER_ORDER) {
        for (const [handler, handlerLayer] of handlersRef.current) {
          if (handlerLayer !== layer) continue;
          try {
            const result = handler(event);
            if (isKeypressHandled(result)) return;
          } catch (error) {
            logException(error, 'Hosted prompt keypress replay error');
          }
        }
      }
    },
    [keypress]
  );
  return { context, replay };
}

/**
 * The main chat's own component for the prompt, sized to the rows it may
 * take as it would be to the terminal, reporting the rows it lays out to.
 * Hidden, it stays mounted without the keys.
 */
const HostedPrompt = memo(function HostedPrompt({
  requestId,
  hosted,
  failedSends,
  hidden,
  focused,
  width,
  maxRows,
  onRows,
  takeHeldPaste,
}: {
  requestId: string;
  hosted: AnswerCardHosted;
  failedSends: number;
  hidden: boolean;
  focused: boolean;
  width: number;
  maxRows: number;
  /** Unset while hidden. */
  onRows: ((rows: number) => void) | undefined;
  takeHeldPaste: AnswerCardController['takeHeldPaste'];
}) {
  const ref = useRef<DOMElement>(null);
  const keypress = useRecordingKeypress();
  const { replay } = keypress;
  // Its handlers subscribe as it takes the keys, before this runs. A paste
  // held for a prompt since resolved is dropped.
  useLayoutEffect(() => {
    if (!focused) return;
    const paste = takeHeldPaste(requestId);
    if (paste) replay(paste);
  }, [focused, replay, requestId, takeHeldPaste]);
  const bounds = useMemo(() => ({ width, height: maxRows }), [width, maxRows]);
  return (
    <Box
      ref={ref}
      width={width}
      flexDirection="column"
      flexShrink={0}
      display={hidden ? 'none' : 'flex'}
    >
      {onRows ? <ReportRows target={ref} onRows={onRows} /> : null}
      <TerminalDimensionsOverrideContext.Provider value={bounds}>
        <KeypressContext.Provider value={keypress.context}>
          <PromptHostContext.Provider value>
            {hosted.kind === AnswerCardHostedKind.Confirmation ? (
              <BatchToolConfirmationMessage
                // It drops its pending choice as it answers, so a failed
                // send draws it anew; the shared draft brings back what was
                // chosen, as the main chat's form does.
                key={failedSends}
                confirmationDetails={hosted.details}
                draft={hosted.draft}
                isFocused={focused}
                width={width}
                defaultAutonomyLevel={hosted.defaultAutonomyLevel}
                pendingPermissionCount={1}
              />
            ) : hosted.kind === AnswerCardHostedKind.Picker ? (
              <OptionsPicker
                key={requestId}
                request={hosted.request}
                onComplete={hosted.onComplete}
                onCancel={hosted.onCancel}
                // A reload comes back as a new request, with a form of its own.
                reloadResets
                isFocused={focused}
                width={width}
                maxRows={maxRows}
                state={hosted.state}
                onStateChange={hosted.onStateChange}
              />
            ) : hosted.kind === AnswerCardHostedKind.AskUser ? (
              <AskUserConfirmation
                key={requestId}
                questions={hosted.request.questions}
                onComplete={hosted.onComplete}
                onCancel={hosted.onCancel}
                typingGuard={hosted.typingGuard}
                isFocused={focused}
                width={width}
                state={hosted.state}
                onStateChange={hosted.onStateChange}
              />
            ) : hosted.kind === AnswerCardHostedKind.QueuedSets ? (
              <QueuedAskUserForm
                prompt={hosted.set}
                formState={hosted.state}
                round={hosted.position}
                rounds={hosted.count}
                onFormStateChange={hosted.onStateChange}
                onComplete={hosted.onComplete}
                onNavigatePastEdge={hosted.onNavigatePastEdge}
                onClose={hosted.onClose}
                onDismiss={hosted.onDismiss}
                typingGuard={hosted.typingGuard}
                isFocused={focused}
                width={width}
              />
            ) : (
              hosted.render({ width, isFocused: focused })
            )}
          </PromptHostContext.Provider>
        </KeypressContext.Provider>
      </TerminalDimensionsOverrideContext.Provider>
    </Box>
  );
});

/**
 * What the left pane answers its tab's prompt with, in the composer's
 * place: the main chat's own component for it, under a line saying who
 * asks, its place among those waiting and how sending went. Cut short, it
 * keeps its options and help line. Queued questions whose form is hidden
 * take a line over the composer, ending with how to answer them while
 * Enter would, and so does a prompt still loading.
 * Confirmations and pickers kept from before stay mounted under it, hidden,
 * and so does the one shown while the card is hidden.
 */
export function AnswerCard({
  card,
  width,
  shown,
  focused,
  enterAnswers,
  lineSkips,
}: {
  card: AnswerCardController;
  width: number;
  /** The pane shows the card. */
  shown: boolean;
  focused: boolean;
  /** Enter shows the queued form the line counts. */
  enterAnswers: boolean;
  /** Ctrl+X skips the set Enter would show first. */
  lineSkips: boolean;
}) {
  const {
    view,
    kept,
    hostedMaxRows,
    setHostedRows,
    takeHeldPaste,
    mouseTargets,
  } = card;
  const viewPrompt = view?.kind === AnswerCardKind.Prompt ? view : undefined;
  const prompt = shown ? viewPrompt : undefined;
  const rows = prompt?.rows ?? 0;
  const headerRows = prompt && prompt.header.length > 0 ? 1 : 0;
  // One keyed list, so a prompt keeps its state as it hides and shows.
  const hosted = [
    ...(viewPrompt
      ? [
          {
            requestId: viewPrompt.requestId,
            hosted: viewPrompt.hosted,
            failedSends: viewPrompt.failedSends,
          },
        ]
      : []),
    ...kept.filter((entry) => entry.requestId !== viewPrompt?.requestId),
  ];
  return (
    // Nothing while the card is hidden: what it holds is not on screen.
    <InputAfterDraw
      place={card.place}
      prompt={prompt?.round ?? prompt?.requestId}
      alongside={prompt?.rounds}
    >
      {shown && view && view.kind !== AnswerCardKind.Prompt ? (
        <TitleLine
          parts={view.title}
          status={
            enterAnswers
              ? {
                  text: queuedLineStatus(view.title, width, lineSkips),
                  color: COLORS.text.muted,
                }
              : undefined
          }
          width={width}
          focused
        />
      ) : null}
      <Box
        width={width}
        height={rows}
        flexDirection="column"
        display={prompt ? 'flex' : 'none'}
      >
        {prompt && headerRows > 0 ? (
          <TitleLine parts={prompt.header} width={width} focused={focused} />
        ) : null}
        <Box
          width={width}
          height={Math.max(0, rows - headerRows)}
          flexDirection="column"
          justifyContent="flex-end"
          overflow="hidden"
        >
          <MouseTargetsContext.Provider value={mouseTargets}>
            {hosted.map((entry) => {
              const isShown = entry.requestId === prompt?.requestId;
              return (
                <HostedPrompt
                  key={entry.requestId}
                  requestId={entry.requestId}
                  hosted={entry.hosted}
                  failedSends={entry.failedSends}
                  hidden={!isShown}
                  focused={isShown && focused}
                  width={width}
                  maxRows={hostedMaxRows}
                  onRows={isShown ? setHostedRows : undefined}
                  takeHeldPaste={takeHeldPaste}
                />
              );
            })}
          </MouseTargetsContext.Provider>
        </Box>
      </Box>
    </InputAfterDraw>
  );
}
