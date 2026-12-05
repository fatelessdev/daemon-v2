import { tryParseJson } from '../json';
import { isRecord } from '../json/records';
import { toolResultText } from '../messages/contentBlocks';
import { isOneEditApart } from '../text/glob';

/**
 * The ids among `candidates` that `requested` may name: the id itself, else
 * those it begins, else those one edit away, since models often shorten or
 * slightly mistype an opaque id. One match names a session; several are
 * ambiguous.
 */
export function matchMissionSessionIds(
  requested: string,
  candidates: Iterable<string>
): string[] {
  const ids = [...new Set(candidates)];
  if (!requested || ids.includes(requested)) {
    return ids.filter((id) => id === requested);
  }
  const prefixed = ids.filter((id) => id.startsWith(requested));
  return prefixed.length > 0
    ? prefixed
    : ids.filter((id) => isOneEditApart(requested, id));
}

/** The session a result records, as InterruptAgent's `{ sessionId }` does. */
function readResultSessionId(result: unknown): string | undefined {
  if (result === undefined || result === null) return undefined;
  // A failed call's error text, or a result from before the CLI recorded
  // the session, is not a record.
  const parsed = tryParseJson(toolResultText(result));
  if (!isRecord(parsed)) return undefined;
  const { sessionId } = parsed;
  return typeof sessionId === 'string' && sessionId ? sessionId : undefined;
}

/**
 * The session a Missions tool call reached: the `sessionId` its result
 * records, which the CLI resolved from the requested id when it ran the call,
 * else the `sessionId` the call asked for. Readers look the id up exactly;
 * re-matching it against a later roster could name a session the call never
 * reached.
 */
export function getMissionToolReachedSessionId(
  input: Record<string, unknown>,
  result: unknown
): string | undefined {
  const recorded = readResultSessionId(result);
  if (recorded) return recorded;
  const requested = input.sessionId;
  return typeof requested === 'string' && requested ? requested : undefined;
}
