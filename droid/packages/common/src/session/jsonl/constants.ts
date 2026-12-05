import type { FactoryDroidMessage } from '@factory/droid-sdk-core/protocol/sessionV2';

/**
 * FactoryDroidMessage fields persisted verbatim in session JSONL files.
 * Single source of truth for both the LocallyPersistedDroidMessage type and
 * the write-path copy (convertFactoryDroidMessageToLocallyPersistedMessage):
 * adding a key here extends both, so a new field cannot be silently dropped
 * by a hand-maintained allowlist. `id`/`createdAt`/`parentId` live on the
 * event envelope, and `role`/`content` are transformed rather than copied.
 * The notice marker is written separately before `content` so the index's scan sees it.
 */
export const LOCALLY_PERSISTED_MESSAGE_FIELDS = [
  'userMessageSource',
  'literalText',
  'sender',
  'author',
  'mentions',
  'docCommentThread',
  'replyTo',
  'sessionRename',
  'visibility',
  'hookRowId',
  'noticeKind',
  'reasoningEffortStepDown',
  'endedEarly',
  'interactionMode',
  'hookEventName',
  'hookMatcher',
  'hookCommands',
  'hookStatus',
  'hiddenFromUserViews',
  'hookResults',
  'hookToolCallId',
  'hookParentId',
  'hookOrder',
  'hookPreventedAction',
  'hookStartTime',
  'hookEndTime',
  'isParallelExecution',
  'parallelGroupId',
  'openaiMessageId',
  'openaiPhase',
  'openaiEncryptedContent',
  'openaiReasoningId',
  'openaiReasoningSummary',
  'chatCompletionReasoningField',
  'chatCompletionReasoningContent',
  'geminiNativeContent',
  'isUserVisible',
  'modelId',
  'apiProvider',
  'routerId',
  'reasoningEffort',
] as const satisfies readonly (keyof FactoryDroidMessage)[];
