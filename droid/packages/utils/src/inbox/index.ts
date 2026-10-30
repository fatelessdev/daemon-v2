import { EXIT, SKIP, visit } from 'unist-util-visit';

import {
  AttentionRequestKind,
  INBOX_LISTED_QUEUES,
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
} from '@factory/common/api/inbox';
import { NotificationCategory } from '@factory/common/api/notifications';

import { formatPullRequestReference, parseSupportedPullRequest } from '../git';
import {
  decodeHtmlTextEntities,
  parseMarkdown,
  stripHtmlComments,
} from '../text/markdown';
import { truncateString } from '../text/unicode';

import type { InboxGroupKeyResult, InboxItemSelection } from './types';
import type {
  AttentionMissionRef,
  InboxItem,
  InboxPullRequest,
  InboxRouteDescriptor,
} from '@factory/common/api/inbox';

export type { InboxGroupKeyResult, InboxItemSelection } from './types';

// ---------------------------------------------------------------------------
// API paths
// ---------------------------------------------------------------------------

export function buildAttentionEventsPath(sessionId: string): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}/attention-events`;
}

export function buildAttentionSnapshotPath(sessionId: string): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}/attention-snapshot`;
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
 * Stable child identity for one underlying request. Retries and replays of
 * the same request upsert this key instead of creating a duplicate.
 */
export function buildInboxDedupeKey({
  sessionId,
  requestKind,
  requestId,
}: {
  sessionId: string;
  requestKind: AttentionRequestKind;
  requestId: string;
}): string {
  return `${requestKind}:${sessionId}:${requestId}`;
}

/**
 * Workstream-owned work groups under the workstream, the highest stable
 * user-facing scope for Software Factory items.
 */
export function buildInboxWorkstreamGroupKey(
  workstreamId: string
): InboxGroupKeyResult {
  return {
    groupKey: `workstream:${workstreamId}`,
    scopeType: InboxScopeType.Workstream,
    scopeEntityId: workstreamId,
  };
}

/**
 * Stable identity for one Software Factory decision or failure: the review
 * gate (or failure) family plus the activity or change it is about. A
 * re-review of the same change is a new activity, so it is a new item; the
 * earlier one resolves.
 */
export function buildInboxWorkstreamDedupeKey({
  type,
  workstreamId,
  sourceEntityId,
}: {
  type: InboxItemType;
  workstreamId: string;
  sourceEntityId: string;
}): string {
  return `${type}:${workstreamId}:${sourceEntityId}`;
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
): InboxItemType {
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
 * happened and waits to be read.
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
      return InboxAttentionClass.ActionRequired;
    case InboxItemType.SessionCompleted:
    case InboxItemType.MissionCompleted:
    case InboxItemType.WorkstreamError:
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
      return InboxPriority.Normal;
    default:
      return type satisfies never;
  }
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
    default:
      return type satisfies never;
  }
}

export function inboxSourceDomainForScopeType(
  scopeType: InboxScopeType
): InboxSourceDomain {
  switch (scopeType) {
    case InboxScopeType.Session:
      return InboxSourceDomain.Session;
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
 * every Software Factory review gate reads "Review needed".
 */
export function inboxTitleLabelForItemType(
  type: InboxItemType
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
    default:
      return type satisfies never;
  }
}

/**
 * Primary action label derived from where the item resolves to. Anything
 * under a Mission (including a worker's AskUser or permission request) opens
 * the Mission, or its results once complete; a workstream item opens the
 * Software Factory change, as a review or as the failed change, or the
 * workstream itself when no change is behind it; everything else opens a
 * session. Never a label that implies a mutation.
 */
export function inboxPrimaryActionLabelFor({
  type,
  route,
}: {
  type: InboxItemType;
  route: Pick<InboxRouteDescriptor, 'scopeType'>;
}): InboxPrimaryActionLabel {
  switch (route.scopeType) {
    case InboxScopeType.Mission:
      return type === InboxItemType.MissionCompleted
        ? InboxPrimaryActionLabel.ViewResults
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
  let line: string | undefined;
  visit(parseMarkdown(value), ['paragraph', 'html'], (block) => {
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
    line = candidate;
    return EXIT;
  });
  return line === undefined
    ? undefined
    : truncateInboxText(line, INBOX_SUMMARY_LINE_MAX_LENGTH);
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
