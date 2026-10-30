import { YOU_ARE_DROID_SYSTEM_PROMPT } from '@factory/common/cli';
import { LLMMessageCallType } from '@factory/common/llm';
import { sendCompletion } from '@factory/droid-core/llms/client/sendMessage';
import { logException, logWarn } from '@factory/logging';
import { isAbortError } from '@factory/utils/function';
import {
  isRouterModel,
  SESSION_TITLE_MODEL_PREFERENCE,
} from '@factory/utils/llm';
import { cleanMessage, stripSlackMentions } from '@factory/utils/messages';
import { truncateString } from '@factory/utils/text';

import { getDefaultModelId, isModelAllowed } from '@/models/availability';
import { getDroidRuntimeService } from '@/services/DroidRuntimeService';
import { createOneShotSendMessageClient } from '@/services/oneShotSendMessageClient';
import { getSessionService } from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';
import { resolveModelWithByokFallback } from '@/utils/modelResolution';

import type { SessionTitleAutoStage } from '@factory/common/session/summary';

const MAX_OUTPUT_TOKENS = 32;
// One failover keeps a provider-side failure on one preferred model from
// leaving the fallback title, without fanning a broken request out to every
// managed model.
const MAX_TITLE_MODEL_ATTEMPTS = 2;
const MAX_INPUT_CHARACTERS = 4000;
const MAX_TITLE_LENGTH = 80;
const MAX_TITLE_WORDS = 12;
const INVALID_EXACT_TITLES = new Set([
  'new session',
  'untitled',
  'untitled session',
  'hi',
  'hello',
  'hey',
]);

const SESSION_TITLE_SYSTEM_PROMPT = `${YOU_ARE_DROID_SYSTEM_PROMPT}
You are a helper that generates concise session titles for a session picker.

Input: one user message from the start of a session. It may be a request, command, pasted context, transcript, or a very short greeting.

Goal: name the user's actual task so they can recognize this session later.

Output contract:
- Output exactly one plain-text title.
- Use sentence case.
- Prefer 3-7 words and stay under 60 characters.
- Use concrete nouns and verbs from the user's goal.
- Do not output markdown, quotes, labels, explanations, or trailing punctuation.
- Do not output New Session, Untitled, or a generic greeting.
- Do not introduce yourself or mention assistant identity.
- Do not mention Claude, Anthropic, Droid, or Factory unless the user's task is explicitly about that entity.

Quality check before answering:
- Would this title fit naturally in a session list row?
- Is it about the user's task, not your response?
- Could it stay useful after a fork or resume?

Examples:
User: "fix the flaky cli e2e around title generation" -> Fix CLI title e2e
User: "summarize this meeting transcript about sandbox costs" -> Summarize sandbox cost meeting
User: "how do I set up MCP auth?" -> Set up MCP auth
User: "hi" -> Start new chat`;

function stripTitleDecorators(text: string): string {
  let title = text.trim();
  for (;;) {
    const stripped = title
      .replace(/^[-*•]\s+/, '')
      .replace(/^(?:title|session title)\s*[:=-]\s*/i, '')
      .replace(/^["'`“”‘’]+|["'`“”‘’]+$/g, '')
      .replace(/^\*\*|\*\*$/g, '')
      .trim();
    if (stripped === title) {
      return stripped;
    }
    title = stripped;
  }
}

function hasAssistantIntro(text: string): boolean {
  return (
    /^(?:hi|hello|hey)[,\s!.-]+(?:i\s*(?:am|'m)|this is)\b/i.test(text) ||
    /\bi\s*(?:am|'m)\s+(?:claude|droid|an?\s+ai|an?\s+assistant)\b/i.test(
      text
    ) ||
    /\bhappy to (?:help|assist)\b/i.test(text) ||
    /\bhow can i (?:help|assist)\b/i.test(text) ||
    /\bhere(?:'s| is)\b/i.test(text)
  );
}

function hasValidTitleShape(title: string): boolean {
  if (!title || title.length > MAX_TITLE_LENGTH) {
    return false;
  }
  if (INVALID_EXACT_TITLES.has(title.toLowerCase())) {
    return false;
  }
  if (hasAssistantIntro(title)) {
    return false;
  }
  const words = title.split(/\s+/).filter(Boolean);
  return words.length > 0 && words.length <= MAX_TITLE_WORDS;
}

function normalizeTitle(text: string): string | null {
  const line = text
    .split(/\r?\n/)
    .map((part) => part.trim())
    .find((part) => part.length > 0);
  if (!line) {
    return null;
  }

  const title = stripTitleDecorators(line)
    .replace(/\s+/g, ' ')
    .replace(/[.!?:;]+$/g, '')
    .trim();

  return hasValidTitleShape(title) ? title : null;
}

/**
 * Request the title from each candidate model in order, moving on only after
 * a failed request. Aborts propagate immediately, and the last failure is
 * rethrown once every candidate has failed.
 */
async function requestTitle({
  modelIds,
  sessionId,
  userContent,
}: {
  modelIds: readonly string[];
  sessionId: string;
  userContent: string;
}): Promise<string> {
  let lastError: unknown;
  for (const [index, modelId] of modelIds.entries()) {
    try {
      return (
        await sendCompletion(
          createOneShotSendMessageClient({
            messageCallType: LLMMessageCallType.SessionTitleGeneration,
          }),
          {
            modelId,
            systemPrompt: SESSION_TITLE_SYSTEM_PROMPT,
            userContent,
            maxTokensOverride: MAX_OUTPUT_TOKENS,
            sessionId,
          }
        )
      ).content;
    } catch (error) {
      if (isAbortError(error)) throw error;
      lastError = error;
      const fallbackModelId = modelIds[index + 1];
      if (fallbackModelId !== undefined) {
        logWarn(
          '[SessionTitle] Title model failed, trying next preferred model',
          {
            sessionId,
            modelId,
            fallbackModelId,
            errorName: error instanceof Error ? error.name : typeof error,
          }
        );
      }
    }
  }
  throw lastError;
}

/**
 * Generates and updates the session title.
 *
 * For BYOK users, the user's custom model is used. Otherwise the
 * policy-allowed models from SESSION_TITLE_MODEL_PREFERENCE (or, failing
 * that, the org's default model) go through the Factory proxy; a failed
 * request moves on to the next allowed preferred model. BYOK and default-model
 * requests never fail over, so a BYOK session never moves to a managed model.
 *
 * Called in parallel with the chat flow:
 * 1. After the first user message is submitted (stage: 'first_message')
 * 2. After the first file edit (stage: 'first_file_edit')
 */
export async function generateAndUpdateSessionTitle(params: {
  sessionId: string;
  stage: SessionTitleAutoStage;
  firstUserText?: string;
  editedFilePath?: string;
  formatTitle?: (title: string) => string;
}): Promise<string | null> {
  const { sessionId, stage, firstUserText, formatTitle } = params;
  const droidRuntimeService = getDroidRuntimeService();

  if (droidRuntimeService.isNonInteractiveCLIMode()) {
    return null;
  }

  const sessionService = getSessionService();

  try {
    if (sessionService.isSessionTitleManuallySet(sessionId)) {
      return null;
    }

    const existingStage = sessionService.getSessionTitleAutoStage(sessionId);

    if (stage === 'first_message') {
      if (existingStage === 'first_file_edit') {
        return null;
      }
      if (
        existingStage === 'first_message' &&
        sessionService.getSessionTitle(sessionId)
      ) {
        return null;
      }
    }

    if (stage === 'first_file_edit' && existingStage === 'first_file_edit') {
      return null;
    }

    // Cheapest managed model the org policy allows; otherwise the same
    // policy-aware default the rest of the CLI lands on when a pinned model
    // is blocked, so a governed org never gets a request its policy is
    // guaranteed to 403. That default is a frontier model, so the fallback
    // is logged: title spend on it is a policy problem worth surfacing.
    const preferredModelIds =
      SESSION_TITLE_MODEL_PREFERENCE.filter(isModelAllowed);
    const { modelId, customModel } = resolveModelWithByokFallback({
      fallback: () => {
        const [preferred] = preferredModelIds;
        if (preferred) {
          return preferred;
        }
        const defaultModelId =
          getSettingsService().getFirstAllowedModel(
            (candidateId) => !isRouterModel(candidateId)
          ) ?? getDefaultModelId();
        logWarn(
          '[SessionTitle] Org policy blocks every preferred title model, using default model',
          { sessionId, modelId: defaultModelId }
        );
        return defaultModelId;
      },
    });

    // Titles are one-shot calls with no reusable conversation prefix. Keep
    // pasted context from turning a short title into a full-context request.
    // Hidden blocks are stripped first: a delegated session's first message
    // opens with a procedure reminder long enough to fill the whole budget.
    const userContent =
      truncateString(
        cleanMessage(stripSlackMentions(firstUserText), {
          collapseWhitespace: false,
        }),
        MAX_INPUT_CHARACTERS
      ) || 'Generate a title for this session';

    // Only the managed preferred path fails over: a BYOK model or the
    // org-default fallback is the single candidate.
    const candidateModelIds =
      customModel || preferredModelIds.length === 0
        ? [modelId]
        : preferredModelIds.slice(0, MAX_TITLE_MODEL_ATTEMPTS);
    const rawTitle = await requestTitle({
      modelIds: candidateModelIds,
      sessionId,
      userContent,
    });

    const normalizedTitle = normalizeTitle(rawTitle);

    if (!normalizedTitle) {
      return null;
    }
    const title = formatTitle
      ? normalizeTitle(formatTitle(normalizedTitle))
      : normalizedTitle;

    if (!title) {
      return null;
    }

    const updated = await sessionService.updateSessionTitle(sessionId, title, {
      manual: false,
      stage,
    });

    return updated ? title : null;
  } catch (error) {
    logException(error, '[SessionTitle] Failed to generate/update');
    return null;
  }
}
