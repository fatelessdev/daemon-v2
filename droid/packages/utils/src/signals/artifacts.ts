import {
  LOCAL_SIGNALS_ADDITIONAL_ARTIFACTS_MAX_ITEMS,
  LOCAL_SIGNALS_IDENTIFIER_MAX_CHARS,
  LocalSignalsIssueTrackerSchema,
} from '@factory/common/api/v0/local-signals';
import { IntegrationType } from '@factory/common/integrations';

import type {
  AdditionalArtifacts,
  LocalSignalsRubricPassOptions,
} from './types';
import type {
  LocalSignalsPrRef,
  LocalSignalsTicketRef,
} from '@factory/common/api/v0/local-signals';

function isRecord(raw: unknown): raw is Record<string, unknown> {
  return typeof raw === 'object' && raw !== null && !Array.isArray(raw);
}

/**
 * A trimmed identifier (PR URL, owner/repo, ticket key or URL), or null for
 * non-strings and whitespace-only strings: a padded or blank identifier from
 * the model is noise, not evidence, and the warehouse joins on these values
 * verbatim. Clamped to the schema's identifier bound so the output always
 * validates.
 */
function asIdentifierOrNull(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  return trimmed.length > LOCAL_SIGNALS_IDENTIFIER_MAX_CHARS
    ? trimmed.slice(0, LOCAL_SIGNALS_IDENTIFIER_MAX_CHARS)
    : trimmed;
}

/** A positive integer from a number or an all-digit string, else null. */
export function asPositiveIntegerOrNull(raw: unknown): number | null {
  const value =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && /^\d+$/.test(raw.trim())
        ? Number(raw)
        : null;
  return value != null && Number.isInteger(value) && value > 0 ? value : null;
}

/**
 * Case-insensitive equality for identifiers the model echoes verbatim (PR
 * URLs, owner/repo, ticket keys); null never equals anything.
 */
function sameIdentifier(a: string | null, b: string | null): boolean {
  return a !== null && b !== null && a.toLowerCase() === b.toLowerCase();
}

/**
 * Whether two PR references name the same pull request: the same URL, or the
 * same number in the same repository, where a reference with no repository is
 * taken to be in the other's. The classifier returns transcript identifiers
 * verbatim, so an exact comparison is enough to catch a restated primary.
 */
function samePr(a: LocalSignalsPrRef, b: LocalSignalsPrRef): boolean {
  if (sameIdentifier(a.url, b.url)) return true;
  if (a.number === null || a.number !== b.number) return false;
  return (
    a.repository === null ||
    b.repository === null ||
    sameIdentifier(a.repository, b.repository)
  );
}

/**
 * Coerce the model's `additionalPrs` array: every further PR beyond the
 * primary `prUrl`/`prRepository`/`prNumber` slot, each field coerced like its
 * primary counterpart. An entry with neither a URL nor a number carries no
 * identity the warehouse could key on and is dropped, as is one that restates
 * the primary PR or an earlier entry. Empty or non-array input coerces to null
 * ("worked on at most one PR") rather than failing the classification.
 */
function coerceAdditionalPrs(
  raw: unknown,
  primary: LocalSignalsPrRef
): LocalSignalsPrRef[] | null {
  if (!Array.isArray(raw)) return null;
  const prs: LocalSignalsPrRef[] = [];
  for (const entry of raw) {
    if (prs.length >= LOCAL_SIGNALS_ADDITIONAL_ARTIFACTS_MAX_ITEMS) break;
    if (!isRecord(entry)) continue;
    const pr: LocalSignalsPrRef = {
      url: asIdentifierOrNull(entry.url),
      repository: asIdentifierOrNull(entry.repository),
      number: asPositiveIntegerOrNull(entry.number),
    };
    if (pr.url === null && pr.number === null) continue;
    if (samePr(pr, primary) || prs.some((seen) => samePr(pr, seen))) continue;
    prs.push(pr);
  }
  return prs.length > 0 ? prs : null;
}

/**
 * Coerce the model's `additionalTickets` array: every further ticket beyond
 * the `linearTicket` / `jiraTicket` slots. An entry needs a known tracker and
 * a non-empty key (the rubric's disambiguation rule: a key whose tracker is
 * unknown is never attributed); one that restates its tracker's primary ticket
 * or an earlier entry is dropped. Empty or non-array input coerces to null.
 */
function coerceAdditionalTickets(
  raw: unknown,
  primary: { linear: string | null; jira: string | null }
): LocalSignalsTicketRef[] | null {
  if (!Array.isArray(raw)) return null;
  const tickets: LocalSignalsTicketRef[] = [];
  for (const entry of raw) {
    if (tickets.length >= LOCAL_SIGNALS_ADDITIONAL_ARTIFACTS_MAX_ITEMS) break;
    if (!isRecord(entry)) continue;
    const tracker = LocalSignalsIssueTrackerSchema.safeParse(
      typeof entry.tracker === 'string'
        ? entry.tracker.trim().toLowerCase()
        : entry.tracker
    );
    const key = asIdentifierOrNull(entry.key);
    if (!tracker.success || key === null) continue;
    const ticket: LocalSignalsTicketRef = {
      tracker: tracker.data,
      key,
      url: asIdentifierOrNull(entry.url),
    };
    const primaryKey =
      ticket.tracker === IntegrationType.LINEAR ? primary.linear : primary.jira;
    if (
      sameIdentifier(ticket.key, primaryKey) ||
      tickets.some(
        (seen) =>
          seen.tracker === ticket.tracker &&
          sameIdentifier(seen.key, ticket.key)
      )
    ) {
      continue;
    }
    tickets.push(ticket);
  }
  return tickets.length > 0 ? tickets : null;
}

/**
 * The multi-artifact arrays of a raw intent classification object, under the
 * rules both the CLI live parser and the signals-async result normalizer
 * apply: entries are coerced like the primary slots, identity-less entries
 * and restatements of the primary slot (read off the same raw object) are
 * dropped, and each array is capped. With `multipleArtifacts` off both are
 * null: the prompt never asked for them, so a stray array is not trusted.
 */
export function coerceAdditionalArtifacts(
  raw: Record<string, unknown>,
  options: LocalSignalsRubricPassOptions
): AdditionalArtifacts {
  if (!options.multipleArtifacts) {
    return { additionalPrs: null, additionalTickets: null };
  }
  return {
    additionalPrs: coerceAdditionalPrs(raw.additionalPrs, {
      url: asIdentifierOrNull(raw.prUrl),
      repository: asIdentifierOrNull(raw.prRepository),
      number: asPositiveIntegerOrNull(raw.prNumber),
    }),
    additionalTickets: coerceAdditionalTickets(raw.additionalTickets, {
      linear: asIdentifierOrNull(raw.linearTicket),
      jira: asIdentifierOrNull(raw.jiraTicket),
    }),
  };
}
