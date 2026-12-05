import { isRecord } from '@factory/utils/json';
import { isStrongerSessionArtifactAction } from '@factory/utils/sessionArtifacts';

import type {
  OutputCandidate,
  RecordLink,
} from '@/services/session-artifacts/types';

import type { SessionArtifact } from '@factory/droid-sdk-core/protocol/session';

const ERROR_TEXT_PATTERN = /^\s*(?:error|failed)\b/i;
const FAILURE_STATUS_PATTERN = /^(?:error|failed|failure)$/i;

// Fields that only ever hold a page lead: an app's `url` can be its API
// endpoint (GitHub's) or a bare host (a Vercel deployment's). Google Drive,
// Calendar, and Sheets and Microsoft Outlook each name the page their own way.
const URL_FIELD_NAMES = [
  'html_url',
  'htmlUrl',
  'web_url',
  'webUrl',
  'webViewLink',
  'htmlLink',
  'spreadsheetUrl',
  'webLink',
  'permalink',
  'permalink_url',
  'permalinkUrl',
  'inspectorUrl',
  'url',
  'link',
] as const;

const TITLE_FIELD_NAMES = ['title', 'name', 'summary'] as const;

// GitHub closes through `update_*` with `state: "closed"`; GitLab through
// `state_event: "close"`. Both are closes, not edits.
const INPUT_STATE_FIELD_NAMES = ['state', 'state_event', 'stateEvent'] as const;
const CLOSING_STATE_PATTERN = /^close[d]?$/i;

const JSON_WALK_MAX_DEPTH = 4;

export function parseJson(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
}

export function firstString(
  record: Record<string, unknown>,
  keys: readonly string[]
): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) return value;
  }
  return undefined;
}

/**
 * The first of a record's link fields holding a URL that `accepts` takes.
 * GitHub's REST payloads put the API endpoint in `url` and the page in
 * `html_url`, so every field is tried rather than just the first one present.
 */
export function firstUrlField(
  record: Record<string, unknown>,
  accepts: (url: string) => boolean
): string | undefined {
  for (const key of URL_FIELD_NAMES) {
    const value = record[key];
    if (typeof value === 'string' && accepts(value)) return value;
  }
  return undefined;
}

/** How {@link collectJsonCandidates} walks a JSON result. */
interface JsonCandidateWalk {
  /** The page, title, and id of a record that has a page. */
  readonly linkOf: (record: Record<string, unknown>) => RecordLink | undefined;
  /** Whether to enter lists. */
  readonly includeLists: boolean;
  /** Whether to enter an object's field; every field when absent. */
  readonly entersField?: (field: string) => boolean;
}

/**
 * Walks a parsed JSON result and pairs each artifact URL with the title of
 * the object it lives on, so a PR's `html_url` gets that PR's `title` rather
 * than an unrelated string elsewhere in the payload.
 */
export function* collectJsonCandidates(
  value: unknown,
  depth: number,
  walk: JsonCandidateWalk
): Generator<OutputCandidate> {
  if (depth > JSON_WALK_MAX_DEPTH) return;
  if (Array.isArray(value)) {
    if (!walk.includeLists) return;
    for (const item of value) {
      yield* collectJsonCandidates(item, depth + 1, walk);
    }
    return;
  }
  if (!isRecord(value)) return;
  const link = walk.linkOf(value);
  if (link) {
    yield {
      url: link.url,
      title: firstString(value, TITLE_FIELD_NAMES) ?? link.title,
      externalId: link.externalId,
      depth,
    };
  }
  for (const [field, nested] of Object.entries(value)) {
    if (
      typeof nested === 'object' &&
      nested !== null &&
      (walk.entersField?.(field) ?? true)
    ) {
      yield* collectJsonCandidates(nested, depth + 1, walk);
    }
  }
}

/**
 * Splits the result into its JSON and the rest: the whole result as one JSON
 * document, or failing that, each JSON line within it, with every other line
 * left as plain text. `gh pr create ... && gh pr view --json` prints the PR
 * URL and then a JSON object carrying its title.
 */
export function splitJsonOutput(text: string): {
  documents: unknown[];
  plainText: string;
} {
  const whole = parseJson(text);
  if (whole !== undefined) return { documents: [whole], plainText: '' };
  const documents: unknown[] = [];
  const plainLines: string[] = [];
  for (const line of text.split('\n')) {
    const parsed = parseJson(line);
    if (parsed === undefined) plainLines.push(line);
    else documents.push(parsed);
  }
  return { documents, plainText: plainLines.join('\n') };
}

/** The JSON documents of a result; see {@link splitJsonOutput}. */
export function parseJsonDocuments(text: string): unknown[] {
  return splitJsonOutput(text).documents;
}

/**
 * The candidates at the shallowest depth within a JSON result: a response
 * nests related records (parent issue, linked PR, project) deeper than the
 * record it is about, and those were not touched by this call.
 */
export function shallowestCandidates(
  candidates: readonly OutputCandidate[]
): OutputCandidate[] {
  let shallowest = Number.POSITIVE_INFINITY;
  for (const candidate of candidates) {
    shallowest = Math.min(shallowest, candidate.depth ?? 0);
  }
  return candidates.filter(
    (candidate) => (candidate.depth ?? 0) === shallowest
  );
}

/** One artifact per id, in first-seen order, with the strongest action any of them took. */
export function strongestPerId(
  artifacts: readonly SessionArtifact[]
): SessionArtifact[] {
  const byId = new Map<string, SessionArtifact>();
  for (const artifact of artifacts) {
    const existing = byId.get(artifact.id);
    if (
      !existing ||
      isStrongerSessionArtifactAction(artifact.action, existing.action)
    ) {
      byId.set(artifact.id, artifact);
    }
  }
  return [...byId.values()];
}

export function closesTarget(input: Record<string, unknown>): boolean {
  const state = firstString(input, INPUT_STATE_FIELD_NAMES);
  return state !== undefined && CLOSING_STATE_PATTERN.test(state);
}

// `"error": null` and `"errors": []` are how some APIs say nothing failed.
function reportsError(value: unknown): boolean {
  return Array.isArray(value) ? value.length > 0 : Boolean(value);
}

/** Whether a connector or MCP result reports failure rather than a record. */
export function isErrorResult(
  text: string,
  documents: readonly unknown[] = parseJsonDocuments(text)
): boolean {
  if (ERROR_TEXT_PATTERN.test(text)) return true;
  return documents.some(
    (document) =>
      isRecord(document) &&
      (reportsError(document.error) ||
        reportsError(document.errors) ||
        document.isError === true)
  );
}

/**
 * Whether a result that carries no record says its call failed, so the
 * target its input named was not acted on: an error (see
 * {@link isErrorResult}), a failure `status` (HubSpot's `{status: "error"}`),
 * or `success: false`. These only rule out the input's target, since a
 * failed deployment's or job's own record carries the same status.
 */
export function reportsFailure(
  text: string,
  documents: readonly unknown[] = parseJsonDocuments(text)
): boolean {
  return (
    isErrorResult(text, documents) ||
    documents.some(
      (document) =>
        isRecord(document) &&
        (document.success === false ||
          (typeof document.status === 'string' &&
            FAILURE_STATUS_PATTERN.test(document.status.trim())))
    )
  );
}
