import { EXIT, SKIP, visit } from 'unist-util-visit';

import {
  AttentionRequestKind,
  INBOX_ID_MAX_LENGTH,
  INBOX_LISTED_QUEUES,
  INBOX_SESSION_MENTION_KEY_PREFIX,
  INBOX_SESSION_REACTION_KEY_PREFIX,
  INBOX_SUMMARY_LINE_MAX_LENGTH,
  INBOX_TITLE_MAX_LENGTH,
  INBOX_TITLE_SEPARATOR,
  InboxAttentionClass,
  InboxBucket,
  InboxItemQueue,
  InboxItemState,
  InboxItemType,
  InboxPrimaryActionLabel,
  InboxPriority,
  InboxQueryMode,
  InboxScopeType,
  InboxSourceDomain,
  InboxTitleLabel,
  MissionGeneration,
} from '@factory/common/api/inbox';
import { NotificationCategory } from '@factory/common/api/notifications';

import { formatPullRequestReference, parseSupportedPullRequest } from '../git';
import {
  decodeHtmlTextEntities,
  parseMarkdownPrefixes,
  stripHtmlComments,
} from '../text/markdown';
import { truncateString } from '../text/unicode';

import type { parseMarkdown } from '../text/markdown';
import type {
  InboxGroupKeyResult,
  InboxItemSelection,
  InboxLabelledItemType,
} from './types';
import type {
  AttentionMissionRef,
  InboxItem,
  InboxPullRequest,
  InboxRouteDescriptor,
} from '@factory/common/api/inbox';

export type { InboxLabelledItemType } from './types';

// ---------------------------------------------------------------------------
// API paths
// ---------------------------------------------------------------------------

export function buildAttentionEventsPath(sessionId: string): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}/attention-events`;
}

export function buildAttentionSnapshotPath(sessionId: string): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}/attention-snapshot`;
}

/** Where a session's agent posts a message it composed for inboxes. */
export function buildInboxMessagesPath(sessionId: string): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}/inbox-messages`;
}

/** Where a session's agent asks to notify the members its reply mentions. */
export function buildAgentMentionsPath(sessionId: string): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}/agent-mentions`;
}

// ---------------------------------------------------------------------------
// Deterministic identities
// ---------------------------------------------------------------------------

/**
 * Firestore-safe id derived from a human-readable key. Replaces path
 * separators so the value can be used directly as a document id.
 */
function toInboxDocumentId(key: string): string {
  return key.replace(/\//g, '__');
}

/**
 * Highest stable user-facing scope for an attention request: Mission for
 * Mission-owned work, otherwise the standalone (top-level) session.
 */
export function buildInboxGroupKey({
  sessionId,
  parentSessionId,
  mission,
}: {
  sessionId: string;
  parentSessionId?: string;
  mission?: AttentionMissionRef;
}): InboxGroupKeyResult {
  if (mission) {
    return {
      groupKey: `mission:${mission.missionId}`,
      scopeType: InboxScopeType.Mission,
      scopeEntityId: mission.missionId,
    };
  }
  const rootSessionId = parentSessionId ?? sessionId;
  return {
    groupKey: `session:${rootSessionId}`,
    scopeType: InboxScopeType.Session,
    scopeEntityId: rootSessionId,
  };
}

/**
 * Request kinds the recipient answers per tool call. One question or approval
 * can be filed under several request ids (a prompt relayed between agents, a
 * question raised again when its session reopens), always with the same tool
 * call id.
 */
const TOOL_CALL_KEYED_REQUEST_KINDS: ReadonlySet<AttentionRequestKind> =
  new Set([AttentionRequestKind.AskUser, AttentionRequestKind.Permission]);

/**
 * Stable child identity for one underlying request. Retries and replays of
 * the same request upsert this key instead of creating a duplicate. With its
 * tool call id, an ask or permission is keyed by the tool call instead, so
 * every filing of one question or approval on a session shares a key; the
 * daemon leaves it out to keep a revision sequence per request. A tool call
 * id too long for that key, or the item id derived from it, to fit
 * `INBOX_ID_MAX_LENGTH` keeps the request key, so its filings do not merge.
 */
export function buildInboxDedupeKey({
  sessionId,
  requestKind,
  requestId,
  toolCallId,
}: {
  sessionId: string;
  requestKind: AttentionRequestKind;
  requestId: string;
  toolCallId?: string;
}): string {
  if (toolCallId && TOOL_CALL_KEYED_REQUEST_KINDS.has(requestKind)) {
    const toolCallKey = `${requestKind}:${sessionId}:tool:${toolCallId}`;
    if (toInboxDocumentId(toolCallKey).length <= INBOX_ID_MAX_LENGTH) {
      return toolCallKey;
    }
  }
  return `${requestKind}:${sessionId}:${requestId}`;
}

/**
 * One invite per workstream and recipient: a member removed and added again
 * reopens the same item rather than stacking a second one.
 */
export function buildInboxWorkstreamInviteDedupeKey(
  orchestratorSessionId: string
): string {
  return `${InboxItemType.WorkstreamInvite}:${orchestratorSessionId}`;
}

export function buildInboxScopeId(groupKey: string): string {
  return toInboxDocumentId(groupKey);
}

export function buildInboxItemId(dedupeKey: string): string {
  return toInboxDocumentId(dedupeKey);
}

// ---------------------------------------------------------------------------
// Classification
// ---------------------------------------------------------------------------

export function inboxItemTypeForRequestKind(
  requestKind: AttentionRequestKind
): InboxLabelledItemType {
  switch (requestKind) {
    case AttentionRequestKind.AskUser:
      return InboxItemType.AskUser;
    case AttentionRequestKind.Permission:
      return InboxItemType.Permission;
    case AttentionRequestKind.SessionCompletion:
      return InboxItemType.SessionCompleted;
    case AttentionRequestKind.MissionAttention:
      return InboxItemType.MissionAttention;
    case AttentionRequestKind.MissionCompletion:
      return InboxItemType.MissionCompleted;
    default:
      return requestKind satisfies never;
  }
}

/**
 * Software Factory families: a review gate holds the change until a human
 * decides, and a failed change waits for a retry or takeover, so those need
 * action. A workstream error names no change to retry, so it reports what
 * happened and waits to be read, as do a mention and a shared-session invite.
 * A message an agent composed shares their type but is written as needing
 * action (`buildInboxMessageItem`). An invite to a workstream asks
 * the member to go and look, and holds the badge until they do or set it
 * aside.
 */
export function inboxAttentionClassForItemType(
  type: InboxItemType
): InboxAttentionClass {
  switch (type) {
    case InboxItemType.AskUser:
    case InboxItemType.Permission:
    case InboxItemType.MissionAttention:
    case InboxItemType.ChangeReview:
    case InboxItemType.SpecificationReview:
    case InboxItemType.PullRequestReview:
    case InboxItemType.ChangeFailed:
    case InboxItemType.WorkstreamInvite:
      return InboxAttentionClass.ActionRequired;
    case InboxItemType.SessionCompleted:
    case InboxItemType.MissionCompleted:
    case InboxItemType.WorkstreamError:
    case InboxItemType.Message:
    case InboxItemType.Reaction:
      return InboxAttentionClass.Informational;
    default:
      return type satisfies never;
  }
}

/**
 * A blocked session outranks everything; a review gate blocks a workstream's
 * change but not a live conversation; a failed change can be retried later.
 */
export function inboxPriorityForItemType(type: InboxItemType): InboxPriority {
  switch (type) {
    case InboxItemType.AskUser:
    case InboxItemType.Permission:
      return InboxPriority.Urgent;
    case InboxItemType.MissionAttention:
    case InboxItemType.ChangeReview:
    case InboxItemType.SpecificationReview:
    case InboxItemType.PullRequestReview:
      return InboxPriority.High;
    case InboxItemType.SessionCompleted:
    case InboxItemType.MissionCompleted:
    case InboxItemType.ChangeFailed:
    case InboxItemType.WorkstreamError:
    case InboxItemType.Message:
    case InboxItemType.WorkstreamInvite:
      return InboxPriority.Normal;
    case InboxItemType.Reaction:
      return InboxPriority.Low;
    default:
      return type satisfies never;
  }
}

const INBOX_ITEM_TYPES: ReadonlySet<string> = new Set(
  Object.values(InboxItemType)
);

/**
 * Item kinds written for one named person rather than projected from a
 * source every member follows: a message is addressed to its recipients, an
 * invite to the member who was added, a reaction to the message's author.
 * Such an item is the recipient's
 * alone; a member who joins the session behind it later was not addressed,
 * so it is never copied to them.
 */
const ADDRESSED_INBOX_ITEM_TYPES: ReadonlySet<InboxItemType> = new Set([
  InboxItemType.Message,
  InboxItemType.WorkstreamInvite,
  InboxItemType.Reaction,
]);

export function isAddressedInboxItemType(type: InboxItemType): boolean {
  return ADDRESSED_INBOX_ITEM_TYPES.has(type);
}

/**
 * Whether this build knows `type`. Prem and Global deploy apart, so one may
 * hand the other an item kind it has not learned yet.
 */
export function isInboxItemType(type: string): type is InboxItemType {
  return INBOX_ITEM_TYPES.has(type);
}

/**
 * The notification category a user toggles for this item type. The three
 * review gates share one category because a user who wants to hear about
 * reviews wants all of them.
 */
export function inboxNotificationCategoryForItemType(
  type: InboxItemType
): NotificationCategory {
  switch (type) {
    case InboxItemType.AskUser:
    case InboxItemType.Permission:
      return NotificationCategory.QuestionsAndApprovals;
    case InboxItemType.SessionCompleted:
      return NotificationCategory.AgentTurnComplete;
    case InboxItemType.MissionAttention:
      return NotificationCategory.MissionNeedsInput;
    case InboxItemType.MissionCompleted:
      return NotificationCategory.MissionComplete;
    case InboxItemType.ChangeReview:
    case InboxItemType.SpecificationReview:
    case InboxItemType.PullRequestReview:
      return NotificationCategory.WorkstreamReviews;
    case InboxItemType.ChangeFailed:
      return NotificationCategory.WorkstreamChangeFailed;
    case InboxItemType.WorkstreamError:
      return NotificationCategory.WorkstreamErrors;
    case InboxItemType.Message:
      return NotificationCategory.AgentMessages;
    case InboxItemType.WorkstreamInvite:
      return NotificationCategory.WorkstreamMembership;
    case InboxItemType.Reaction:
      return NotificationCategory.Reactions;
    default:
      return type satisfies never;
  }
}

/**
 * The domain an item reads as, from the scope it is filed under. A
 * session-scoped item from an automation run's session reads as the
 * automation's rather than a session's; a Mission's items keep their
 * Mission whoever started it.
 */
export function inboxSourceDomainForScopeType(
  scopeType: InboxScopeType,
  { automationRun = false }: { automationRun?: boolean } = {}
): InboxSourceDomain {
  switch (scopeType) {
    case InboxScopeType.Session:
      return automationRun
        ? InboxSourceDomain.Automation
        : InboxSourceDomain.Session;
    case InboxScopeType.Mission:
      return InboxSourceDomain.Mission;
    case InboxScopeType.Workstream:
      return InboxSourceDomain.SoftwareFactory;
    case InboxScopeType.RemoteDelegation:
      return InboxSourceDomain.RemoteDelegation;
    default:
      return scopeType satisfies never;
  }
}

/**
 * Flat-queue placement of an item. Only unresolved actionable items count
 * toward the badge; resolved items surface as updates so the outcome is
 * visible without re-inflating the urgent count; snoozed and archived items
 * leave every list until they are woken or restored.
 */
export function inboxItemQueueFor({
  state,
  attentionClass,
}: {
  state: InboxItemState;
  attentionClass: InboxAttentionClass;
}): InboxItemQueue {
  switch (state) {
    case InboxItemState.Active:
      return attentionClass === InboxAttentionClass.ActionRequired
        ? InboxItemQueue.NeedsAction
        : InboxItemQueue.Updates;
    case InboxItemState.Resolved:
      return InboxItemQueue.Updates;
    case InboxItemState.Snoozed:
    case InboxItemState.Archived:
      return InboxItemQueue.Hidden;
    default:
      return state satisfies never;
  }
}

/**
 * What a list `mode` selects. Stores translate `queues` into their `queue`
 * filter (`==` for one queue, `IN` for several) and add an `isUnread`
 * predicate when `unreadOnly` is set; hidden items are never selected by
 * any mode.
 */
export function inboxItemSelectionForMode(
  mode: InboxQueryMode
): InboxItemSelection {
  switch (mode) {
    case InboxQueryMode.NeedsAction:
      return { queues: [InboxItemQueue.NeedsAction], unreadOnly: false };
    case InboxQueryMode.Unread:
      return { queues: INBOX_LISTED_QUEUES, unreadOnly: true };
    case InboxQueryMode.All:
      return { queues: INBOX_LISTED_QUEUES, unreadOnly: false };
    default:
      return mode satisfies never;
  }
}

/**
 * Whether the list `mode` (narrowed to `source` when given) shows `item`;
 * the in-process form of the store filters `inboxItemSelectionForMode`
 * drives, so a client can tell which cached lists a changed item still
 * belongs to without refetching them.
 */
export function isInboxItemListedBy(
  { mode, source }: { mode: InboxQueryMode; source?: InboxSourceDomain },
  item: Pick<InboxItem, 'queue' | 'isUnread' | 'sourceDomain'>
): boolean {
  const selection = inboxItemSelectionForMode(mode);
  return (
    selection.queues.includes(item.queue) &&
    (!selection.unreadOnly || item.isUnread) &&
    (source === undefined || item.sourceDomain === source)
  );
}

/**
 * Typed title prefix for an item. Mission attention (awaiting input or
 * paused) asks the user to step in, so it reads "Input needed"; a worker's
 * permission request stays "Approval needed" through its `Permission` type;
 * every Software Factory review gate reads "Review needed". A message an
 * agent composed has no prefix, its title is the one the sender wrote, and
 * neither does a reaction, whose title names its emoji, so their types are
 * not accepted here.
 */
export function inboxTitleLabelForItemType(
  type: InboxLabelledItemType
): InboxTitleLabel {
  switch (type) {
    case InboxItemType.AskUser:
      return InboxTitleLabel.ResponseNeeded;
    case InboxItemType.Permission:
      return InboxTitleLabel.ApprovalNeeded;
    case InboxItemType.MissionAttention:
      return InboxTitleLabel.InputNeeded;
    case InboxItemType.SessionCompleted:
      return InboxTitleLabel.AgentTurnComplete;
    case InboxItemType.MissionCompleted:
      return InboxTitleLabel.MissionComplete;
    case InboxItemType.ChangeReview:
    case InboxItemType.SpecificationReview:
    case InboxItemType.PullRequestReview:
      return InboxTitleLabel.ReviewNeeded;
    case InboxItemType.ChangeFailed:
      return InboxTitleLabel.ChangeFailed;
    case InboxItemType.WorkstreamError:
      return InboxTitleLabel.WorkstreamError;
    case InboxItemType.WorkstreamInvite:
      return InboxTitleLabel.WorkstreamInvite;
    default:
      return type satisfies never;
  }
}

/**
 * Which Mission product a Mission item belongs to, so a label and the route
 * that opens it agree. The route names it, else the scope, else V1: the rule
 * `resolveInboxRoute` has always applied.
 */
export function inboxMissionGenerationFor(
  item: Pick<InboxItem, 'route' | 'scopeRefs'>
): MissionGeneration {
  return (
    item.route.missionGeneration ??
    item.scopeRefs.missionGeneration ??
    MissionGeneration.V1
  );
}

/**
 * Primary action label derived from where the item resolves to. Anything
 * under a Mission (including a worker's AskUser or permission request) opens
 * the Mission, or its results once complete; a V2 Mission is a Workstream
 * to the user, so its items open the workstream. A Software Factory item
 * opens the change, as a review or as the failed change, or the workstream
 * itself when no change is behind it; everything else opens a session.
 * Never a label that implies a mutation.
 */
export function inboxPrimaryActionLabelFor(
  item: Pick<InboxItem, 'type' | 'route' | 'scopeRefs'>
): InboxPrimaryActionLabel {
  const { type, route } = item;
  switch (route.scopeType) {
    case InboxScopeType.Mission:
      return type === InboxItemType.MissionCompleted
        ? InboxPrimaryActionLabel.ViewResults
        : inboxMissionGenerationFor(item) === MissionGeneration.V2
          ? InboxPrimaryActionLabel.OpenWorkstream
          : InboxPrimaryActionLabel.OpenMission;
    case InboxScopeType.Workstream:
      return type === InboxItemType.ChangeFailed
        ? InboxPrimaryActionLabel.OpenChange
        : type === InboxItemType.WorkstreamError
          ? InboxPrimaryActionLabel.OpenWorkstream
          : type === InboxItemType.PullRequestReview
            ? InboxPrimaryActionLabel.OpenPullRequest
            : InboxPrimaryActionLabel.OpenReview;
    case InboxScopeType.Session:
    case InboxScopeType.RemoteDelegation:
      return InboxPrimaryActionLabel.OpenSession;
    default:
      return route.scopeType satisfies never;
  }
}

/**
 * What the server calls a Mission's product in the English it writes into
 * an item when the daemon sent no name for the source: a V2 Mission is a
 * Workstream to the user. No generation reads as V1, as in
 * `inboxMissionGenerationFor`.
 */
export function inboxMissionProductName(
  generation: MissionGeneration | undefined
): 'Mission' | 'Workstream' {
  return generation === MissionGeneration.V2 ? 'Workstream' : 'Mission';
}

/** A scope needs action while any unresolved actionable child remains. */
export function inboxBucketForCounts(
  actionableChildCount: number
): InboxBucket {
  return actionableChildCount > 0
    ? InboxBucket.NeedsAction
    : InboxBucket.Updates;
}

const PRIORITY_RANK: Record<InboxPriority, number> = {
  [InboxPriority.Urgent]: 0,
  [InboxPriority.High]: 1,
  [InboxPriority.Normal]: 2,
  [InboxPriority.Low]: 3,
};

export function compareInboxPriority(
  a: InboxPriority,
  b: InboxPriority
): number {
  return PRIORITY_RANK[a] - PRIORITY_RANK[b];
}

export function highestInboxPriority(
  priorities: readonly InboxPriority[]
): InboxPriority {
  let highest = InboxPriority.Low;
  for (const priority of priorities) {
    if (compareInboxPriority(priority, highest) < 0) {
      highest = priority;
    }
  }
  return highest;
}

/** Badge text with the display cap applied; the exact count stays in the API. */
export function formatInboxBadgeCount(count: number, cap: number): string {
  return count > cap ? `${cap}+` : String(count);
}

// ---------------------------------------------------------------------------
// Display text
// ---------------------------------------------------------------------------

/**
 * Fits free-form display text (session titles and the like) under an inbox
 * schema `max()` bound, which counts UTF-16 units like `String#length`. Text
 * over the bound is cut and suffixed with a single ellipsis so the result
 * still reads as truncated; a grapheme is never split at the cut.
 */
export function truncateInboxText(value: string, maxLength: number): string {
  if (value.length <= maxLength) {
    return value;
  }
  if (maxLength < 1) {
    return '';
  }
  return `${truncateString(value, maxLength - 1)}\u2026`;
}

/** Whether a line says anything: a letter or digit in any script. */
const READABLE_TEXT = /[\p{L}\p{N}]/u;

/** The non-blank lines of `value`, each with its whitespace runs collapsed. */
function collapsedInboxLines(value: string): string[] {
  return value
    .split('\n')
    .map((part) => part.replace(/\s+/g, ' ').trim())
    .filter((part) => part.length > 0);
}

type MarkdownBlock = ReturnType<typeof parseMarkdown>['children'][number];

/**
 * A block's text as a reader sees it, line breaks as newlines. Inline HTML
 * stays as written: `<Button>` in a chat message names a component, and
 * dropping it would leave "use  or ". An HTML block is reduced to its text.
 * Comments are dropped whole either way; a reader never sees them.
 */
function inboxBlockText(block: MarkdownBlock): string {
  if (block.type === 'html') {
    return decodeHtmlTextEntities(
      stripHtmlComments(block.value).replace(/<[^>]*>/g, ' ')
    );
  }
  const fragments: string[] = [];
  visit(block, (child) => {
    if (child.type === 'text' || child.type === 'inlineCode') {
      fragments.push(child.value);
    } else if (child.type === 'html') {
      fragments.push(stripHtmlComments(child.value));
    } else if (child.type === 'break') {
      fragments.push('\n');
    }
  });
  return fragments.join('');
}

/** The first paragraph or HTML block with a readable line, and that line. */
function firstReadableBlock(
  root: ReturnType<typeof parseMarkdown>
): { line: string; block: MarkdownBlock } | undefined {
  let found: { line: string; block: MarkdownBlock } | undefined;
  visit(root, ['paragraph', 'html'], (block) => {
    if (block.type !== 'paragraph' && block.type !== 'html') {
      return undefined;
    }
    const candidate = collapsedInboxLines(inboxBlockText(block)).find((part) =>
      READABLE_TEXT.test(part)
    );
    if (candidate === undefined) {
      // A paragraph's inline HTML was already read with it.
      return SKIP;
    }
    found = { line: candidate, block };
    return EXIT;
  });
  return found;
}

/**
 * One queue line from raw producer text that may span paragraphs: the
 * first line of the first paragraph (inside a list item or quote included)
 * or HTML block, with Markdown syntax removed and whitespace runs collapsed,
 * clamped to the line bound. Headings, code blocks, tables, rules, and images
 * are not prose and are passed over, as is a block with no letter or digit
 * in it. Undefined when nothing readable is left, so callers fall through to
 * their next source.
 *
 * Runs once, where the raw text is read. The result is display text, not
 * Markdown: reading it again would take an unescaped `*literal*` or the
 * unwrapped `__init__` of inline code for emphasis and drop the markers,
 * so every later hop fits it with `clampInboxLine` instead, as does text
 * that was never Markdown (a tool name, a file name, an error message).
 */
export function formatInboxSummaryLine(
  value: string | undefined
): string | undefined {
  if (value === undefined || value.trim().length === 0) {
    return undefined;
  }
  for (const { root, settledBefore } of parseMarkdownPrefixes(value)) {
    const found = firstReadableBlock(root);
    // Every cut lands just past a blank line, which closes every paragraph, so
    // a paragraph is never cut short, and an HTML block cut short ends exactly
    // at the prefix's end. Both of the block types read here therefore settle
    // once one ends inside the prefix.
    const settled =
      settledBefore === Infinity ||
      (found !== undefined &&
        (found.block.position?.end.offset ?? Infinity) < settledBefore);
    if (settled) {
      return found === undefined
        ? undefined
        : truncateInboxText(found.line, INBOX_SUMMARY_LINE_MAX_LENGTH);
    }
  }
  return undefined;
}

/**
 * Plain text fitted to one inbox line: the first non-blank line with its
 * whitespace runs collapsed, clamped to `maxLength`, or undefined when the
 * text is blank so callers fall through to their next source. No Markdown
 * is read; the text shows as it arrives. For a summary another producer
 * already formatted, a title or folder name becoming a lead name, a tool
 * or file name, an error message.
 */
export function clampInboxLine(
  value: string | undefined,
  maxLength: number
): string | undefined {
  const line = value === undefined ? undefined : collapsedInboxLines(value)[0];
  return line === undefined ? undefined : truncateInboxText(line, maxLength);
}

/**
 * The provider's own marker for an item's pull request: `#12` on GitHub,
 * `!12` on GitLab, and `#12` when the URL names no provider the product
 * recognises. What the queue pill shows.
 */
export function formatInboxPullRequestMarker(
  pullRequest: InboxPullRequest
): string {
  const reference = parseSupportedPullRequest(pullRequest.url);
  return reference
    ? formatPullRequestReference(reference)
    : `#${pullRequest.number}`;
}

/**
 * Provider-native reference for an item's pull request: `octo/api #12` on
 * GitHub, `group/api !12` on GitLab, or `#12` when the URL names no
 * repository the product recognises.
 */
export function formatInboxPullRequestLabel(
  pullRequest: InboxPullRequest
): string {
  const reference = parseSupportedPullRequest(pullRequest.url);
  if (!reference) {
    return formatInboxPullRequestMarker(pullRequest);
  }
  return `${reference.repositoryPath} ${formatPullRequestReference(reference)}`;
}

/** The shape `formatInboxPullRequestLabel` writes: `octo/api #12`, `!12`. */
const PULL_REQUEST_LABEL_PATTERN = /^(?:[\w.-]+(?:\/[\w.-]+)+ )?[#!]\d+$/;

/**
 * Whether a summary is a pull request label rather than prose. Items written
 * before the request fields existed carry the label as their summary; the
 * clients still show those.
 */
export function isInboxPullRequestLabel(value: string): boolean {
  return PULL_REQUEST_LABEL_PATTERN.test(value);
}

/**
 * `<label>: <subject>` clamped to the title bound. The label is never cut;
 * the subject absorbs the truncation so the type stays readable.
 */
export function formatInboxItemTitle({
  label,
  subject,
}: {
  label: InboxTitleLabel;
  subject: string;
}): string {
  const prefix = `${label}${INBOX_TITLE_SEPARATOR}`;
  const trimmed = subject.trim();
  if (trimmed.length === 0) {
    return label;
  }
  return `${prefix}${truncateInboxText(
    trimmed,
    Math.max(0, INBOX_TITLE_MAX_LENGTH - prefix.length)
  )}`;
}

const INBOX_TITLE_LABELS: readonly string[] = Object.values(InboxTitleLabel);

/**
 * The subject of a `<label>: <subject>` title (the session, Mission, or
 * change it names), or undefined for a bare label, which a producer writes
 * when it had no subject, and for a title that follows no known label.
 */
export function inboxItemTitleSubject(title: string): string | undefined {
  for (const label of INBOX_TITLE_LABELS) {
    const prefix = `${label}${INBOX_TITLE_SEPARATOR}`;
    if (title.startsWith(prefix)) {
      const subject = title.slice(prefix.length).trim();
      return subject.length > 0 ? subject : undefined;
    }
  }
  return undefined;
}

interface InboxSessionMessageRef {
  sessionId: string;
  messageId: string;
}

/**
 * The `originId` of a mention item, `mention:<sessionId>:<messageId>`: the
 * route descriptor has no message field, so the message rides here.
 */
export function buildInboxSessionMentionOriginId({
  sessionId,
  messageId,
}: InboxSessionMessageRef): string {
  return `${INBOX_SESSION_MENTION_KEY_PREFIX}${sessionId}:${messageId}`;
}

/**
 * The `originId` of a reaction item, `reaction:<sessionId>:<messageId>`, or
 * `reaction:<sessionId>` when that is too long for an `originId`, so clients
 * just open the session.
 */
export function buildInboxSessionReactionOriginId({
  sessionId,
  messageId,
}: InboxSessionMessageRef): string {
  const session = `${INBOX_SESSION_REACTION_KEY_PREFIX}${sessionId}`;
  const message = `${session}:${messageId}`;
  return message.length <= INBOX_ID_MAX_LENGTH ? message : session;
}

/**
 * The message id a mention (`originType` message) or reaction item's
 * `originId` names for `sessionId`, or `undefined` when it names none.
 */
export function parseInboxSessionMessageOriginId({
  originType,
  originId,
  sessionId,
}: Pick<InboxRouteDescriptor, 'originType' | 'originId'> & {
  sessionId: string;
}): string | undefined {
  let prefix: string;
  if (originType === InboxItemType.Message) {
    prefix = `${INBOX_SESSION_MENTION_KEY_PREFIX}${sessionId}:`;
  } else if (originType === InboxItemType.Reaction) {
    prefix = `${INBOX_SESSION_REACTION_KEY_PREFIX}${sessionId}:`;
  } else {
    return undefined;
  }
  if (!originId?.startsWith(prefix)) return undefined;
  const messageId = originId.slice(prefix.length);
  return messageId.length > 0 ? messageId : undefined;
}

/**
 * Control and format characters (bidi overrides, zero-width marks) a sender
 * name is stripped of; the rest shows as sent. The zero-width joiner and
 * non-joiner stay: they hold emoji sequences and Persian and Indic words
 * together, and the address test reads through them.
 */
const CONTROL_CHARACTERS = /(?![\u200C\u200D])[\p{Cc}\p{Cf}\u2028\u2029]/gu;

/**
 * A name that carries an at sign, or the brackets a mail header wraps an
 * address in; tested on the name's compatibility form, so a fullwidth at
 * sign or bracket counts as the ASCII one. Any at sign, not only one inside
 * a well-formed address: `ricky@factory`, `ricky @factory.ai`, or a dot
 * drawn with another character read as addresses too.
 */
const POSES_AS_ADDRESS = /[@<>]/u;

/**
 * A requested actor name as an item may carry it: stripped of control
 * characters, or none when nothing is left or it poses as an address.
 */
export function cleanInboxActorName(
  requested: string | undefined
): string | undefined {
  const name = requested?.replace(CONTROL_CHARACTERS, '').trim();
  return name && !POSES_AS_ADDRESS.test(name.normalize('NFKC'))
    ? name
    : undefined;
}
