import { Box, Text } from 'ink';

import { hasJsonRenderTags } from '@factory/utils/jsonRender';

import {
  AskUserOptionsList,
  AskUserQuestionText,
  toAskUserDisplayText,
} from '@/components/askUser/AskUserQuestionView';
import { AssistantMessageBody } from '@/components/chat/AssistantMessageBody';
import { ASSISTANT_MESSAGE_MARKER } from '@/components/chat/constants';
import { COLORS } from '@/components/chat/themedColors';
import {
  claimMentionedImageKeys,
  mentionedImageKeys,
} from '@/utils/mentionedImages';
import type { ImageScope, MentionClaims } from '@/utils/types';

import type { AskUserQuestion } from '@factory/droid-sdk-core/protocol/droid';
import type { ReactNode } from 'react';

/** Owns the asked question's claims: no other row of its message is drawn. */
const ASKED_QUESTION_OWNER = 'asked-question';

/**
 * The image files a question's context names, read from `scope`, that no
 * earlier question of its call named (`claimed`, which takes them), as
 * `owner`'s claims; none when images cannot draw. A `<json-render>` context
 * draws its chart instead, so its images stay text.
 */
export function claimAskUserContextImages(
  { context }: AskUserQuestion,
  scope: ImageScope | undefined,
  claimed: Set<string>,
  owner: string
): MentionClaims | undefined {
  const text = context ? toAskUserDisplayText(context) : '';
  if (!scope || !text || hasJsonRenderTags(text)) return undefined;
  return claimMentionedImageKeys(
    mentionedImageKeys(text, false, scope),
    claimed,
    scope,
    owner
  );
}

/**
 * Every image the asked question's context names in `images`, even one an
 * earlier question of its call named first: it is the only question of its
 * call the reader draws.
 */
export function claimAskedQuestionImages(
  question: AskUserQuestion,
  images: ImageScope | undefined
): MentionClaims | undefined {
  return claimAskUserContextImages(
    question,
    images,
    new Set(),
    ASKED_QUESTION_OWNER
  );
}

/**
 * One question of an AskUser call as part of Droid's message: its topic, its
 * context drawn as an assistant reply draws its text, then the question and
 * `children` under it. Only the first question of a message carries its
 * marker.
 */
export function AskUserContextMessage({
  question: { topic, context, question },
  opensMessage,
  contentWidth,
  claims,
  children,
}: {
  question: AskUserQuestion;
  opensMessage: boolean;
  contentWidth: number;
  claims?: MentionClaims;
  children?: ReactNode;
}) {
  const text = context ? toAskUserDisplayText(context) : '';
  return (
    <Box flexDirection="row" width="100%">
      <Box marginRight={1.5}>
        <Text color={COLORS.primary} bold>
          {opensMessage ? ASSISTANT_MESSAGE_MARKER : ' '}
        </Text>
      </Box>
      <Box flexDirection="column" width={contentWidth}>
        <Text color={COLORS.primary} bold wrap="wrap">
          {toAskUserDisplayText(topic)}
        </Text>
        {text && (
          <AssistantMessageBody
            jsonRender={hasJsonRenderTags(text)}
            width={contentWidth}
            claims={claims}
          >
            {text}
          </AssistantMessageBody>
        )}
        <Box marginTop={text ? 1 : 0}>
          <AskUserQuestionText question={question} width={contentWidth} />
        </Box>
        {children}
      </Box>
    </Box>
  );
}

/**
 * The question an open AskUser form shows, whole, as the detailed transcript
 * ends on it: its context with the images `claims` holds, then every option
 * with its description uncut, numbered as the form numbers them. The form
 * cuts descriptions to the terminal's rows; here they read as text, with no
 * focus or checkboxes.
 */
export function AskedQuestionMessage({
  question,
  claims,
  contentWidth,
}: {
  question: AskUserQuestion;
  claims?: MentionClaims;
  contentWidth: number;
}) {
  return (
    <AskUserContextMessage
      question={question}
      opensMessage
      contentWidth={contentWidth}
      claims={claims}
    >
      <AskUserOptionsList
        options={question.options}
        descriptions={question.optionDescriptions}
        width={contentWidth}
      />
    </AskUserContextMessage>
  );
}
