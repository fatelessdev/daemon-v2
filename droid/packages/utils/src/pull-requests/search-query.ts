import {
  PULL_REQUEST_SEARCH_MAX_VALUES,
  PULL_REQUEST_SEARCH_TEXT_MAX_LENGTH,
  PULL_REQUEST_SEARCH_VIEWER_LOGIN,
  PullRequestListSort,
  PullRequestRepositoryScopeSchema,
  PullRequestSearchBranchSchema,
  PullRequestSearchChecksState,
  PullRequestSearchDateSchema,
  PullRequestSearchLabelSchema,
  PullRequestSearchLoginSchema,
  PullRequestSearchMissingField,
  PullRequestSearchQualifier,
  PullRequestSearchReviewState,
  PullRequestSearchState,
  PullRequestSearchStatus,
  PullRequestSearchTeamSchema,
  PullRequestState,
} from '@factory/common/api/pull-requests';

import { assertNever } from '../errors';
import {
  PULL_REQUEST_SEARCH_CHECKS_STATUSES,
  PULL_REQUEST_SEARCH_IS_STATES,
  PULL_REQUEST_SEARCH_KEY_QUALIFIERS,
  PULL_REQUEST_SEARCH_LEGACY_STATUSES,
  PULL_REQUEST_SEARCH_LOGIN_KEYS,
  PULL_REQUEST_SEARCH_NEGATED_KEY_QUALIFIERS,
  PULL_REQUEST_SEARCH_OPPOSITE_STATES,
  PULL_REQUEST_SEARCH_REPEATED_KEY_QUALIFIERS,
  PULL_REQUEST_SEARCH_SORT_NAMES,
  PULL_REQUEST_SEARCH_STATE_STATES,
} from './constants';
import {
  PullRequestSearchKey,
  PullRequestSearchQueryIssueCode,
  PullRequestSearchQueryNoteCode,
  PullRequestSearchQuerySegmentKind,
} from './enums';

import type {
  PullRequestParsedSearchQuery,
  PullRequestSearchQueryIssue,
  PullRequestSearchQueryNote,
  PullRequestSearchQuerySegment,
  PullRequestSearchQueryToken,
} from './types';
import type { PullRequestListFilter } from '@factory/common/api/pull-requests';
import type { ZodType } from 'zod';

/** Words, quoted phrases, and words with quoted parts, as in `fix"ed"`. */
const SEARCH_TOKEN_PATTERN = /(?:[^\s"]+|"[^"]*(?:"|$))+/g;

/**
 * A token's leading `-`, key, and colon. A token that opens with a quote is
 * text, and so is a link, whose scheme is not a key.
 */
const QUALIFIER_PATTERN = /^(-?)([A-Za-z][A-Za-z-]*):(?!\/\/)/;

/** What `is:pr` names, which every pull request already is. */
const IS_PULL_REQUEST = 'pr';

const SEARCH_KEYS = Object.values(PullRequestSearchKey);

/** One value an alias takes, as the qualifier it stands for reads it. */
interface PullRequestSearchAliasValue {
  value: string;
  /** The alias names the qualifier's exclusion of `value`. */
  negated?: boolean;
}

/** Another name GitHub reads for a qualifier. */
interface PullRequestSearchKeyAlias {
  key: PullRequestSearchKey;
  /** The values the name takes, each as the qualifier reads it. */
  values: ReadonlyMap<string, PullRequestSearchAliasValue>;
}

/**
 * The names GitHub also reads for some qualifiers: `state:` for `is:open`
 * and `is:closed`, `draft:` for `is:draft` and `-is:draft`, and `status:`
 * for `checks:`. Suggestions offer only the qualifiers' own names.
 */
const KEY_ALIASES: ReadonlyMap<string, PullRequestSearchKeyAlias> = new Map([
  [
    'state',
    {
      key: PullRequestSearchKey.Is,
      values: new Map([
        ['open', { value: PullRequestSearchState.Open }],
        ['closed', { value: PullRequestSearchState.Closed }],
      ]),
    },
  ],
  [
    'draft',
    {
      key: PullRequestSearchKey.Is,
      values: new Map([
        ['true', { value: PullRequestSearchState.Draft }],
        ['false', { value: PullRequestSearchState.Draft, negated: true }],
      ]),
    },
  ],
  [
    'status',
    {
      key: PullRequestSearchKey.Checks,
      values: new Map(
        Object.values(PullRequestSearchChecksState).map(
          (checks): [string, PullRequestSearchAliasValue] => [
            PULL_REQUEST_SEARCH_CHECKS_STATUSES[checks],
            { value: checks },
          ]
        )
      ),
    },
  ],
]);

/**
 * Qualifiers GitHub reads that every Code Review search already applies,
 * each with the one value that says so: every result is a pull request,
 * and archived repositories are never searched. A query pasted from GitHub
 * keeps them, and they narrow nothing.
 */
const IMPLIED_QUALIFIERS: ReadonlyMap<string, string> = new Map([
  ['type', IS_PULL_REQUEST],
  ['archived', 'false'],
]);

/** The order each of GitHub's `sort:` names names. */
const SORTS_BY_NAME: ReadonlyMap<string, PullRequestListSort> = new Map(
  Object.values(PullRequestListSort).flatMap((sort) =>
    sort === PullRequestListSort.Relevance
      ? []
      : [[PULL_REQUEST_SEARCH_SORT_NAMES[sort], sort] as const]
  )
);

/**
 * How firmly a state holds against the other state of its kind, as GitHub
 * weighs them whatever their order: `-is:` over `is:`, and either over
 * `state:` or `draft:`.
 */
const STATE_WEIGHTS = { alias: 0, named: 1, excluded: 2 } as const;

/** Where a token sits in a query, by character offsets. */
type TokenStretch = PullRequestSearchQueryNote['other'];

/** The filter fields that list strings, such as logins, labels, and dates. */
type PullRequestSearchListField = Exclude<
  keyof PullRequestListFilter,
  'checks' | 'missing' | 'review' | 'sort' | 'state' | 'text'
>;

/**
 * Where a qualifier that lists strings of one shape reads them: a filter
 * field, or `repositories`, the repositories `repo:` scopes a search to.
 */
interface PullRequestSearchListKey {
  field: PullRequestSearchListField | 'repositories';
  /** Where its exclusion reads, for a qualifier that can be excluded. */
  excluded?: PullRequestSearchListField;
  schema: ZodType<string>;
}

const LIST_KEYS = {
  [PullRequestSearchKey.Author]: {
    field: 'author',
    excluded: 'excludedAuthors',
    schema: PullRequestSearchLoginSchema,
  },
  [PullRequestSearchKey.Reviewer]: {
    field: 'reviewer',
    schema: PullRequestSearchLoginSchema,
  },
  [PullRequestSearchKey.DirectReviewer]: {
    field: 'directReviewer',
    excluded: 'excludedDirectReviewers',
    schema: PullRequestSearchLoginSchema,
  },
  [PullRequestSearchKey.TeamReviewer]: {
    field: 'teamReviewer',
    excluded: 'excludedTeamReviewers',
    schema: PullRequestSearchTeamSchema,
  },
  [PullRequestSearchKey.ReviewedBy]: {
    field: 'reviewedBy',
    excluded: 'excludedReviewedBy',
    schema: PullRequestSearchLoginSchema,
  },
  [PullRequestSearchKey.Assignee]: {
    field: 'assignee',
    excluded: 'excludedAssignees',
    schema: PullRequestSearchLoginSchema,
  },
  [PullRequestSearchKey.Involves]: {
    field: 'involves',
    excluded: 'excludedInvolves',
    schema: PullRequestSearchLoginSchema,
  },
  [PullRequestSearchKey.Mentions]: {
    field: 'mentions',
    excluded: 'excludedMentions',
    schema: PullRequestSearchLoginSchema,
  },
  [PullRequestSearchKey.Commenter]: {
    field: 'commenter',
    excluded: 'excludedCommenters',
    schema: PullRequestSearchLoginSchema,
  },
  [PullRequestSearchKey.Label]: {
    field: 'label',
    excluded: 'excludedLabels',
    schema: PullRequestSearchLabelSchema,
  },
  [PullRequestSearchKey.Milestone]: {
    field: 'milestone',
    excluded: 'excludedMilestones',
    schema: PullRequestSearchLabelSchema,
  },
  [PullRequestSearchKey.Repo]: {
    field: 'repositories',
    excluded: 'excludedRepositories',
    schema: PullRequestRepositoryScopeSchema,
  },
  [PullRequestSearchKey.Base]: {
    field: 'base',
    schema: PullRequestSearchBranchSchema,
  },
  [PullRequestSearchKey.Head]: {
    field: 'head',
    schema: PullRequestSearchBranchSchema,
  },
  [PullRequestSearchKey.Updated]: {
    field: 'updated',
    schema: PullRequestSearchDateSchema,
  },
  [PullRequestSearchKey.Created]: {
    field: 'created',
    schema: PullRequestSearchDateSchema,
  },
  [PullRequestSearchKey.Closed]: {
    field: 'closed',
    schema: PullRequestSearchDateSchema,
  },
  [PullRequestSearchKey.Merged]: {
    field: 'merged',
    schema: PullRequestSearchDateSchema,
  },
} satisfies Partial<Record<PullRequestSearchKey, PullRequestSearchListKey>>;

/**
 * The words and quoted phrases of Code Review search text, all of which
 * must match. Text is only ever matched as text: something shaped like a
 * filter, such as `author:ada`, is one more word. Filters are separate
 * fields of the search.
 */
export function getPullRequestSearchTerms(text: string | undefined): string[] {
  return [...(text ?? '').matchAll(SEARCH_TOKEN_PATTERN)].flatMap(([token]) => {
    const term = token.replaceAll('"', '').trim();
    return term ? [term] : [];
  });
}

function readSchemaValue(
  schema: ZodType<string>,
  value: string
): string | undefined {
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

function findIgnoringCase<T extends string>(
  values: readonly T[],
  value: string
): T | undefined {
  const lowered = value.toLowerCase();
  return values.find((candidate) => candidate === lowered);
}

/** The order a `sort:` value names, reading a field alone as `-desc`. */
function readPullRequestSearchSort(
  value: string
): PullRequestListSort | undefined {
  const lowered = value.toLowerCase();
  return SORTS_BY_NAME.get(lowered) ?? SORTS_BY_NAME.get(`${lowered}-desc`);
}

/**
 * Whether a code host listing `supportedQualifiers` reads `key`, or its
 * exclusion when `negated`. A key that cannot be negated is never read
 * negated.
 */
export function isPullRequestSearchKeySupported(
  key: PullRequestSearchKey,
  {
    negated,
    supportedQualifiers,
  }: { negated: boolean; supportedQualifiers: ReadonlySet<string> }
): boolean {
  if (negated && PULL_REQUEST_SEARCH_NEGATED_KEY_QUALIFIERS[key] === undefined)
    return false;
  const qualifier = negated
    ? PULL_REQUEST_SEARCH_NEGATED_KEY_QUALIFIERS[key]
    : PULL_REQUEST_SEARCH_KEY_QUALIFIERS[key];
  return qualifier === undefined || supportedQualifiers.has(qualifier);
}

/**
 * Whether a code host listing `supportedQualifiers` reads `key` naming
 * `value`, or its exclusion when `negated`: any value of a key it reads,
 * and `sort:updated-desc` on every host, since every server lists most
 * recently updated first, the one order a search leaves out.
 */
function isPullRequestSearchValueSupported({
  key,
  negated,
  supportedQualifiers,
  value,
}: {
  key: PullRequestSearchKey;
  negated: boolean;
  supportedQualifiers: ReadonlySet<string>;
  value: string;
}): boolean {
  return (
    isPullRequestSearchKeySupported(key, { negated, supportedQualifiers }) ||
    (key === PullRequestSearchKey.Sort &&
      !negated &&
      readPullRequestSearchSort(value) === PullRequestListSort.Updated)
  );
}

/**
 * Whether a code host listing `supportedQualifiers` reads `is:` naming
 * `state`: one that does not list `PullRequestSearchQualifier.States` reads
 * only the states a `status` names alike, and `ready` needs its own.
 */
function isPullRequestSearchStateSupported(
  state: PullRequestSearchState,
  supportedQualifiers: ReadonlySet<string>
): boolean {
  if (state === PullRequestSearchState.Ready) {
    return (
      supportedQualifiers.has(PullRequestSearchQualifier.States) &&
      supportedQualifiers.has(PullRequestSearchQualifier.Ready)
    );
  }
  return (
    supportedQualifiers.has(PullRequestSearchQualifier.States) ||
    PULL_REQUEST_SEARCH_LEGACY_STATUSES[state] !== undefined
  );
}

/**
 * Every value `key` takes from a fixed set, excluded when `negated`, of
 * `is:` only the states a code host listing `supportedQualifiers` reads,
 * or undefined for a key that takes other values.
 */
function listPullRequestSearchKeyValues(
  key: PullRequestSearchKey,
  {
    negated,
    supportedQualifiers,
  }: { negated: boolean; supportedQualifiers: ReadonlySet<string> }
): readonly string[] | undefined {
  switch (key) {
    case PullRequestSearchKey.Is:
      return PULL_REQUEST_SEARCH_IS_STATES.filter((state) =>
        isPullRequestSearchStateSupported(
          negated ? PULL_REQUEST_SEARCH_OPPOSITE_STATES[state] : state,
          supportedQualifiers
        )
      );
    case PullRequestSearchKey.Review:
      return Object.values(PullRequestSearchReviewState);
    case PullRequestSearchKey.Checks:
      return Object.values(PullRequestSearchChecksState);
    case PullRequestSearchKey.No:
      return Object.values(PullRequestSearchMissingField);
    case PullRequestSearchKey.Sort:
      return Object.values(PULL_REQUEST_SEARCH_SORT_NAMES);
    default:
      return undefined;
  }
}

/**
 * The values `key` takes from a fixed set that a code host listing
 * `supportedQualifiers` reads, excluded when `negated`, in the order
 * suggestions list them, or undefined for a key that takes other values.
 */
export function getPullRequestSearchKeyValues(
  key: PullRequestSearchKey,
  {
    negated,
    supportedQualifiers,
  }: { negated: boolean; supportedQualifiers: ReadonlySet<string> }
): readonly string[] | undefined {
  return listPullRequestSearchKeyValues(key, {
    negated,
    supportedQualifiers,
  })?.filter((value) =>
    isPullRequestSearchValueSupported({
      key,
      negated,
      supportedQualifiers,
      value,
    })
  );
}

/**
 * The values a qualifier typed as `typedKey`, by its own name or another
 * GitHub reads, takes from a fixed set that a code host listing
 * `supportedQualifiers` reads, excluded when `negated`, in the order
 * suggestions list them, or undefined for one that takes other values.
 */
function getTypedKeyValues(
  typedKey: string,
  options: { negated: boolean; supportedQualifiers: ReadonlySet<string> }
): readonly string[] | undefined {
  const lowered = typedKey.toLowerCase();
  const implied = IMPLIED_QUALIFIERS.get(lowered);
  if (implied !== undefined) return options.negated ? [] : [implied];
  const key = findIgnoringCase(SEARCH_KEYS, lowered);
  if (key !== undefined) return getPullRequestSearchKeyValues(key, options);
  const alias = KEY_ALIASES.get(lowered);
  if (alias === undefined) return undefined;
  return [...alias.values].flatMap(([name, named]) =>
    getPullRequestSearchKeyValues(alias.key, {
      ...options,
      negated: options.negated !== (named.negated ?? false),
    })?.includes(named.value)
      ? [name]
      : []
  );
}

/** Whether `later` replaces `named`: it names the same state or its opposite. */
function replacesState(
  later: PullRequestSearchState,
  named: PullRequestSearchState
): boolean {
  return (
    later === named || later === PULL_REQUEST_SEARCH_OPPOSITE_STATES[named]
  );
}

/**
 * The states of `state`, named in order, that apply: the last one of each
 * kind, which replaces any earlier one.
 */
export function getPullRequestSearchAppliedStates(
  state: readonly PullRequestSearchState[]
): PullRequestSearchState[] {
  return state.filter(
    (named, index) =>
      !state.slice(index + 1).some((later) => replacesState(later, named))
  );
}

/** The pull request states every one of a search's `is:` states lists. */
export function getPullRequestSearchStates(
  state: readonly PullRequestSearchState[]
): PullRequestState[] {
  return Object.values(PullRequestState).filter((pullRequestState) =>
    state.every((searched) =>
      PULL_REQUEST_SEARCH_STATE_STATES[searched].includes(pullRequestState)
    )
  );
}

/**
 * The `status` listing what `state` lists, for a server that predates
 * `state`: every state without one, or what a lone state reads as.
 * Undefined when no status lists the same pull requests.
 */
export function getPullRequestSearchLegacyStatus(
  state: readonly PullRequestSearchState[]
): PullRequestSearchStatus | undefined {
  if (state.length === 0) return PullRequestSearchStatus.All;
  const [only] = state;
  return state.length === 1 && only !== undefined
    ? PULL_REQUEST_SEARCH_LEGACY_STATUSES[only]
    : undefined;
}

/**
 * Reads a Code Review search query: qualifiers such as `author:ada` and
 * `-label:wip` become the filter, and every other token is text. A
 * qualifier may be named more than once, and its values combine as
 * GitHub's search combines them. `state` keeps one state of each kind, all
 * of which must match: `-is:` names the opposite state and outweighs
 * `is:`, either outweighs GitHub's other names for them, `state:` and
 * `draft:`, and the last of equal weight wins, except that `state:` or
 * `draft:` naming both states of a kind drops the kind. `review` and `sort`
 * keep only the last one named, and `sort:updated-desc`, the order a
 * search lists in anyway, leaves `sort` out. Without `is:`, the filter
 * lists every state. `type:pr` and `archived:false`, which every search
 * already applies, narrow nothing. A token that cannot be searched is
 * reported in `issues`, so a caller searches only while `issues` is empty.
 * A state token that another one outweighs, typed before or after it, is
 * reported in `notes` unless a later token applies the state it names, and
 * one that cancels an earlier `state:` or `draft:` unless a later state of
 * its kind applies; notes never stop a search.
 * Qualifiers newer than the original filters, a second value of one the
 * original filters read once, `@me` in place of a login, and dates beyond
 * whole days can be searched only when `supportedQualifiers`, the host's
 * `searchQualifiers`, holds what they need.
 */
export function parsePullRequestSearchQuery(
  query: string,
  { supportedQualifiers }: { supportedQualifiers: ReadonlySet<string> }
): PullRequestParsedSearchQuery {
  const state: PullRequestSearchState[] = [];
  /** The weight of each kind's state so far, by both states of the kind. */
  const stateWeights = new Map<PullRequestSearchState, number>();
  /** The token that set each kind's weight, by both states of the kind. */
  const stateHolders = new Map<PullRequestSearchState, TokenStretch>();
  /**
   * The tokens naming each state that set its kind's weight, in order,
   * since the state last applied anew.
   */
  const stateNamers = new Map<PullRequestSearchState, TokenStretch[]>();
  /** Each state token read, in order, with a note when it did not apply. */
  const stateReads: {
    named: PullRequestSearchState;
    note?: PullRequestSearchQueryNote;
  }[] = [];
  const lists: Partial<
    Record<PullRequestSearchListField | 'repositories', string[]>
  > = {};
  const missing: PullRequestSearchMissingField[] = [];
  const review: PullRequestSearchReviewState[] = [];
  const checks: PullRequestSearchChecksState[] = [];
  let sort: PullRequestListSort | undefined;
  const textTokens: string[] = [];
  let textLength = 0;
  const segments: PullRequestSearchQuerySegment[] = [];
  const issues: PullRequestSearchQueryIssue[] = [];

  const addValue = <Value extends string>({
    repeatedQualifier,
    value,
    values,
  }: {
    /** What the host must read for a second value to be added. */
    repeatedQualifier?: PullRequestSearchQualifier;
    value: Value | undefined;
    values: Value[];
  }) => {
    if (value === undefined)
      return PullRequestSearchQueryIssueCode.InvalidValue;
    // Providers match logins, labels, and repositories ignoring case.
    const lowered = value.toLowerCase();
    if (values.some((existing) => existing.toLowerCase() === lowered)) {
      return undefined;
    }
    if (
      values.length > 0 &&
      repeatedQualifier !== undefined &&
      !supportedQualifiers.has(repeatedQualifier)
    ) {
      return PullRequestSearchQueryIssueCode.Repeated;
    }
    if (values.length >= PULL_REQUEST_SEARCH_MAX_VALUES) {
      return PullRequestSearchQueryIssueCode.TooManyValues;
    }
    values.push(value);
    return undefined;
  };
  /** Adds a value to what `key` lists, or to what its exclusion does. */
  const addListValue = ({
    key,
    negated,
    repeatedQualifier,
    value,
  }: {
    key: keyof typeof LIST_KEYS;
    negated: boolean;
    repeatedQualifier: PullRequestSearchQualifier | undefined;
    value: string;
  }) => {
    const { excluded, field, schema }: PullRequestSearchListKey =
      LIST_KEYS[key];
    const target = negated ? excluded : field;
    if (target === undefined) {
      return PullRequestSearchQueryIssueCode.NotNegatable;
    }
    const values = lists[target] ?? [];
    const code = addValue({
      repeatedQualifier,
      value: readSchemaValue(schema, value),
      values,
    });
    if (values.length > 0) lists[target] = values;
    return code;
  };
  const readQualifier = ({
    aliased = false,
    at,
    key,
    negated,
    value,
  }: {
    /** The query named the qualifier by one of `KEY_ALIASES`. */
    aliased?: boolean;
    /** Where the qualifier's token sits in the query. */
    at: TokenStretch;
    key: PullRequestSearchKey;
    negated: boolean;
    value: string;
  }): PullRequestSearchQueryIssueCode | undefined => {
    if (!value) return PullRequestSearchQueryIssueCode.MissingValue;
    if (
      negated &&
      PULL_REQUEST_SEARCH_NEGATED_KEY_QUALIFIERS[key] === undefined
    ) {
      return PullRequestSearchQueryIssueCode.NotNegatable;
    }
    if (
      !isPullRequestSearchValueSupported({
        key,
        negated,
        supportedQualifiers,
        value,
      })
    ) {
      return PullRequestSearchQueryIssueCode.Unsupported;
    }
    // A server that predates `@me` refuses it, failing the whole search.
    if (
      PULL_REQUEST_SEARCH_LOGIN_KEYS.has(key) &&
      value === PULL_REQUEST_SEARCH_VIEWER_LOGIN &&
      !supportedQualifiers.has(PullRequestSearchQualifier.ViewerLogin)
    ) {
      return PullRequestSearchQueryIssueCode.Unsupported;
    }
    // Excluding values never needs more than the exclusion itself.
    const repeatedQualifier = negated
      ? undefined
      : PULL_REQUEST_SEARCH_REPEATED_KEY_QUALIFIERS[key];
    switch (key) {
      case PullRequestSearchKey.Is: {
        if (value.toLowerCase() === IS_PULL_REQUEST) {
          // Every result is a pull request, so excluding them finds nothing.
          return negated
            ? PullRequestSearchQueryIssueCode.InvalidValue
            : undefined;
        }
        const typed = findIgnoringCase(PULL_REQUEST_SEARCH_IS_STATES, value);
        if (typed === undefined) {
          return PullRequestSearchQueryIssueCode.InvalidValue;
        }
        // GitHub's search ignores `-is:open` and `-is:closed`; they read
        // here as GitHub reads `-state:open` and `-state:closed`.
        const named = negated
          ? PULL_REQUEST_SEARCH_OPPOSITE_STATES[typed]
          : typed;
        if (!isPullRequestSearchStateSupported(named, supportedQualifiers)) {
          return PullRequestSearchQueryIssueCode.Unsupported;
        }
        let weight: number = STATE_WEIGHTS.named;
        if (aliased) weight = STATE_WEIGHTS.alias;
        else if (negated) weight = STATE_WEIGHTS.excluded;
        const earlierWeight = stateWeights.get(named);
        const holder = stateHolders.get(named);
        if (earlierWeight !== undefined && earlierWeight > weight) {
          // A token naming the state that holds again changes nothing.
          if (holder !== undefined && !state.includes(named)) {
            stateReads.push({
              named,
              note: {
                code: PullRequestSearchQueryNoteCode.IgnoredState,
                ...at,
                other: holder,
              },
            });
          }
          return undefined;
        }
        const dropped =
          weight === STATE_WEIGHTS.alias &&
          earlierWeight === STATE_WEIGHTS.alias &&
          !state.includes(named);
        const opposite = PULL_REQUEST_SEARCH_OPPOSITE_STATES[named];
        // An earlier token naming the other state that this one outweighs
        // is ignored too, as GitHub weighs them whatever their order.
        const outweighed =
          earlierWeight !== undefined &&
          earlierWeight < weight &&
          state.includes(opposite)
            ? (stateNamers.get(opposite) ?? [])
            : [];
        stateWeights.set(named, weight).set(opposite, weight);
        // A token that cancels is paired with the last token naming the
        // opposite state, never with one naming its own.
        const canceled = stateNamers.get(opposite)?.at(-1);
        stateHolders.set(named, at).set(opposite, at);
        const namers = state.includes(named)
          ? stateNamers.get(named)
          : undefined;
        if (namers === undefined) stateNamers.set(named, [at]);
        else namers.push(at);
        const kept = state.filter(
          (earlier) => earlier !== named && earlier !== opposite
        );
        state.splice(0, state.length, ...kept);
        if (dropped) {
          if (canceled !== undefined) {
            stateReads.push({
              named,
              note: {
                code: PullRequestSearchQueryNoteCode.CanceledState,
                ...at,
                other: canceled,
              },
            });
          }
          return undefined;
        }
        const code = addValue({
          repeatedQualifier: PULL_REQUEST_SEARCH_REPEATED_KEY_QUALIFIERS[key],
          value: named,
          values: state,
        });
        if (code === undefined) {
          stateReads.push({ named });
          // Read after this token, so only a state named later replaces them.
          for (const loser of outweighed) {
            stateReads.push({
              named: opposite,
              note: {
                code: PullRequestSearchQueryNoteCode.IgnoredState,
                ...loser,
                other: at,
              },
            });
          }
        }
        return code;
      }
      case PullRequestSearchKey.Review: {
        const named = findIgnoringCase(
          Object.values(PullRequestSearchReviewState),
          value
        );
        if (named === undefined) {
          return PullRequestSearchQueryIssueCode.InvalidValue;
        }
        // GitHub reads only the last review state a search names.
        review.splice(0, review.length, named);
        return undefined;
      }
      case PullRequestSearchKey.Checks:
        return addValue({
          value: findIgnoringCase(
            Object.values(PullRequestSearchChecksState),
            value
          ),
          values: checks,
        });
      case PullRequestSearchKey.No:
        return addValue({
          value: findIgnoringCase(
            Object.values(PullRequestSearchMissingField),
            value
          ),
          values: missing,
        });
      case PullRequestSearchKey.Sort: {
        const named = readPullRequestSearchSort(value);
        if (named === undefined) {
          return PullRequestSearchQueryIssueCode.InvalidValue;
        }
        // GitHub reads only the last order a search names.
        sort = named;
        return undefined;
      }
      case PullRequestSearchKey.Updated:
      case PullRequestSearchKey.Created:
      case PullRequestSearchKey.Closed:
      case PullRequestSearchKey.Merged:
        // A time of day or an open end goes beyond whole days.
        if (
          /[T*]/.test(value) &&
          !supportedQualifiers.has(PullRequestSearchQualifier.ExtendedDates) &&
          PullRequestSearchDateSchema.safeParse(value).success
        ) {
          return PullRequestSearchQueryIssueCode.Unsupported;
        }
        return addListValue({ key, negated, repeatedQualifier, value });
      case PullRequestSearchKey.Author:
      case PullRequestSearchKey.Reviewer:
      case PullRequestSearchKey.DirectReviewer:
      case PullRequestSearchKey.TeamReviewer:
      case PullRequestSearchKey.ReviewedBy:
      case PullRequestSearchKey.Assignee:
      case PullRequestSearchKey.Involves:
      case PullRequestSearchKey.Mentions:
      case PullRequestSearchKey.Commenter:
      case PullRequestSearchKey.Label:
      case PullRequestSearchKey.Milestone:
      case PullRequestSearchKey.Repo:
      case PullRequestSearchKey.Base:
      case PullRequestSearchKey.Head:
        return addListValue({ key, negated, repeatedQualifier, value });
      default:
        return assertNever(key);
    }
  };
  /** Why a qualifier token cannot be searched, or undefined when it can. */
  const readQualifierToken = ({
    at,
    negated,
    typedKey,
    value,
  }: {
    at: TokenStretch;
    negated: boolean;
    typedKey: string;
    value: string;
  }): PullRequestSearchQueryIssueCode | undefined => {
    const lowered = typedKey.toLowerCase();
    const implied = IMPLIED_QUALIFIERS.get(lowered);
    if (implied !== undefined) {
      if (!value) return PullRequestSearchQueryIssueCode.MissingValue;
      if (negated) return PullRequestSearchQueryIssueCode.NotNegatable;
      return value.toLowerCase() === implied
        ? undefined
        : PullRequestSearchQueryIssueCode.InvalidValue;
    }
    const key = findIgnoringCase(SEARCH_KEYS, lowered);
    if (key !== undefined) return readQualifier({ at, key, negated, value });
    const alias = KEY_ALIASES.get(lowered);
    if (alias === undefined) {
      return PullRequestSearchQueryIssueCode.UnknownQualifier;
    }
    if (!value) return PullRequestSearchQueryIssueCode.MissingValue;
    const named = alias.values.get(value.toLowerCase());
    if (named === undefined)
      return PullRequestSearchQueryIssueCode.InvalidValue;
    return readQualifier({
      aliased: true,
      at,
      key: alias.key,
      // `-draft:false` names drafts, as `is:draft` does.
      negated: negated !== (named.negated ?? false),
      value: named.value,
    });
  };

  for (const match of query.matchAll(SEARCH_TOKEN_PATTERN)) {
    const [token] = match;
    const start = match.index;
    const end = start + token.length;
    const qualifier = QUALIFIER_PATTERN.exec(token);
    if (!qualifier) {
      textLength += (textTokens.length > 0 ? 1 : 0) + token.length;
      textTokens.push(token);
      const tooLong = textLength > PULL_REQUEST_SEARCH_TEXT_MAX_LENGTH;
      if (tooLong) {
        issues.push({
          code: PullRequestSearchQueryIssueCode.TextTooLong,
          start,
          end,
        });
      }
      segments.push({
        start,
        end,
        kind: PullRequestSearchQuerySegmentKind.Text,
        invalid: tooLong,
      });
      continue;
    }
    const [prefix, sign = '', typedKey = ''] = qualifier;
    const negated = sign === '-';
    const code = readQualifierToken({
      at: { start, end },
      negated,
      typedKey,
      value: token.slice(prefix.length).replaceAll('"', '').trim(),
    });
    const invalid = code !== undefined;
    if (invalid) {
      const values =
        code === PullRequestSearchQueryIssueCode.MissingValue
          ? getTypedKeyValues(typedKey, { negated, supportedQualifiers })
          : undefined;
      issues.push({
        code,
        start,
        end,
        key: typedKey,
        ...(values === undefined || values.length === 0 ? {} : { values }),
      });
    }
    const keyStart = start + sign.length;
    const valueStart = start + prefix.length;
    if (sign) {
      segments.push({
        start,
        end: keyStart,
        kind: PullRequestSearchQuerySegmentKind.Negation,
        invalid,
      });
    }
    segments.push({
      start: keyStart,
      end: valueStart,
      kind: PullRequestSearchQuerySegmentKind.Key,
      invalid,
    });
    if (valueStart < end) {
      segments.push({
        start: valueStart,
        end,
        kind: PullRequestSearchQuerySegmentKind.Value,
        invalid,
      });
    }
  }

  // A later state that applies replaces an earlier one of its kind, as the
  // last state named does: a cancel it replaces is not noted, nor is an
  // outweighed token naming the state it applies. One naming the other state
  // stays outweighed. One pass from the end keeps a long pasted query linear.
  const appliedStates = new Set<PullRequestSearchState>();
  const appliedKinds = new Set<PullRequestSearchState>();
  const notes: PullRequestSearchQueryNote[] = [];
  for (const { named, note } of [...stateReads].reverse()) {
    if (note === undefined) {
      appliedStates.add(named);
      appliedKinds.add(named).add(PULL_REQUEST_SEARCH_OPPOSITE_STATES[named]);
    } else if (
      !(
        note.code === PullRequestSearchQueryNoteCode.CanceledState
          ? appliedKinds
          : appliedStates
      ).has(named)
    ) {
      notes.push(note);
    }
  }
  // A token a later one outweighs is noted when that one is read.
  notes.sort((first, second) => first.start - second.start);
  const { repositories, ...listFilters } = lists;
  return {
    filter: {
      state,
      ...(textTokens.length > 0 ? { text: textTokens.join(' ') } : {}),
      ...listFilters,
      ...(missing.length > 0 ? { missing } : {}),
      ...(review.length > 0 ? { review } : {}),
      ...(checks.length > 0 ? { checks } : {}),
      // A list reads most recently updated first without an order, so a
      // search naming that order equals one naming none.
      ...(sort === undefined || sort === PullRequestListSort.Updated
        ? {}
        : { sort }),
    },
    ...(repositories === undefined ? {} : { repositories }),
    segments,
    issues,
    notes,
  };
}

/**
 * The token of a Code Review search query that a caret at `caret` is in or
 * just after, or an empty token at the caret between tokens, for suggesting
 * what completes it.
 */
export function getPullRequestSearchQueryTokenAt(
  query: string,
  caret: number
): PullRequestSearchQueryToken {
  for (const match of query.matchAll(SEARCH_TOKEN_PATTERN)) {
    const [token] = match;
    const start = match.index;
    const end = start + token.length;
    if (caret < start) break;
    if (caret > end) continue;
    const qualifier = QUALIFIER_PATTERN.exec(token);
    const typedKey = qualifier?.[2];
    const key =
      typedKey === undefined
        ? undefined
        : findIgnoringCase(SEARCH_KEYS, typedKey);
    if (qualifier && key) {
      return {
        start,
        end,
        negated: qualifier[1] === '-',
        key,
        valueStart: start + qualifier[0].length,
        value: token.slice(qualifier[0].length).replaceAll('"', ''),
      };
    }
    const negated = token.startsWith('-');
    return {
      start,
      end,
      negated,
      valueStart: start + (negated ? 1 : 0),
      value: token.slice(negated ? 1 : 0).replaceAll('"', ''),
    };
  }
  return {
    start: caret,
    end: caret,
    negated: false,
    valueStart: caret,
    value: '',
  };
}

/** A qualifier value as a query writes it: quoted when it holds whitespace. */
export function formatPullRequestSearchValue(value: string): string {
  return /\s/.test(value) ? `"${value}"` : value;
}
