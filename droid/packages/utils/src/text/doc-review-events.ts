import { DocReviewState } from './enums';

import type { DocReviewPerson } from './types';
import type {
  DocComment,
  DocThread,
} from '@factory/droid-sdk-core/protocol/context';

/** The order people show in: by state, then by `nameKey`. */
const STATE_ORDER: Record<DocReviewState, number> = {
  [DocReviewState.Approved]: 0,
  [DocReviewState.Open]: 1,
  [DocReviewState.Resolved]: 2,
  [DocReviewState.Asked]: 3,
};

/** A commenter seen so far: their earliest comment and the open threads they wrote in. */
interface Commenter {
  firstComment: DocComment;
  openThreadIds: Set<string>;
}

/**
 * One key per person. A local shared folder records no writer, so there a
 * person is told apart by the email their events carry.
 */
function personKey({
  userId,
  email,
}: DocComment['author']): string | undefined {
  if (userId !== '') return `user:${userId}`;
  if (email !== null) return `email:${email}`;
  return undefined;
}

/** Whether a person wrote `comment` and it still stands; agents and service accounts don't count. */
function isPersonComment({ author, deletedAt }: DocComment): boolean {
  return (
    deletedAt === null &&
    author.principalKind === 'human' &&
    author.sessionId === null
  );
}

/** Whether `a` was written before `b`, by time and then id, whatever order they are read in. */
function isEarlier(a: DocComment, b: DocComment): boolean {
  const byTime = Date.parse(a.createdAt) - Date.parse(b.createdAt);

  return byTime < 0 || (byTime === 0 && a.id < b.id);
}

/** Everyone who commented on `threads` as a person, by `personKey`. */
function collectCommenters(
  threads: readonly DocThread[]
): Map<string, Commenter> {
  const commenters = new Map<string, Commenter>();

  for (const thread of threads) {
    for (const comment of thread.comments.filter(isPersonComment)) {
      const key = personKey(comment.author);

      if (key === undefined) continue;

      const commenter = commenters.get(key) ?? {
        firstComment: comment,
        openThreadIds: new Set<string>(),
      };

      if (isEarlier(comment, commenter.firstComment)) {
        commenter.firstComment = comment;
      }
      if (thread.resolvedAt === null) commenter.openThreadIds.add(thread.id);

      commenters.set(key, commenter);
    }
  }

  return commenters;
}

/** A commenter as the review shows them: Open while any thread they wrote in is open, else Resolved. */
function toPerson(
  { firstComment, openThreadIds }: Commenter,
  names: ReadonlyMap<string, string>
): DocReviewPerson {
  const { userId, email } = firstComment.author;

  return {
    userId,
    name: userId === '' ? undefined : names.get(userId),
    email,
    state:
      openThreadIds.size > 0 ? DocReviewState.Open : DocReviewState.Resolved,
    openCount: openThreadIds.size,
  };
}

function nameKey({ name, email, userId }: DocReviewPerson): string {
  return name ?? email ?? userId;
}

/** Code-unit order, so every client and the CLI sort alike. */
function compareCodeUnits(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/** By state, then name, else email, else user id. */
function comparePeople(a: DocReviewPerson, b: DocReviewPerson): number {
  return (
    STATE_ORDER[a.state] - STATE_ORDER[b.state] ||
    compareCodeUnits(nameKey(a), nameKey(b)) ||
    compareCodeUnits(a.userId, b.userId)
  );
}

/**
 * The people on one doc's review and where each stands, from the doc's
 * threads. A person is anyone who wrote a comment that is not deleted, as a
 * person rather than an agent session or a service account. They are Open
 * while any thread they wrote in is open, else Resolved. People sort by state
 * (approved, open, resolved, asked), then by name, else email, else user id,
 * comparing code units so every client and the CLI agree.
 *
 * `names` holds display names by user id, where the caller knows them.
 */
export function reduceDocReview({
  threads,
  names = new Map(),
}: {
  threads: readonly DocThread[];
  names?: ReadonlyMap<string, string>;
}): { people: DocReviewPerson[] } {
  const people = [...collectCommenters(threads).values()].map((commenter) =>
    toPerson(commenter, names)
  );

  return { people: people.sort(comparePeople) };
}
