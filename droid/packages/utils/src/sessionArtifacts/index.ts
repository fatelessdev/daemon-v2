import { visit } from 'unist-util-visit';

import { PullRequestState } from '@factory/common/api/pull-requests';
import {
  SESSION_ARTIFACT_LINKS_MAX,
  SESSION_ARTIFACT_TITLE_MAX_LENGTH,
  SESSION_ARTIFACT_URL_MAX_LENGTH,
  SESSION_ARTIFACTS_MAX,
  SessionArtifactAction,
  SessionArtifactKind,
  SessionArtifactProvider,
  SessionArtifactSource,
} from '@factory/droid-sdk-core/protocol/session';

import {
  formatPullRequestReference,
  GitProvider,
  parseSupportedPullRequest,
} from '../git';
import { tryScrubSecrets } from '../secretScrubber';
import { parseMarkdown } from '../text/markdown';
import { parseWorkItemUrl } from '../workItem';

import type {
  ActedOnPullRequest,
  CreateSessionArtifactParams,
  ParsedSessionArtifactUrl,
  ParseSessionArtifactUrlOptions,
} from './types';
import type { SessionArtifact } from '@factory/droid-sdk-core/protocol/session';

export type {
  ActedOnPullRequest,
  CreateSessionArtifactParams,
  ParsedSessionArtifactUrl,
} from './types';

/**
 * Strength of each action, weakest first. Having created an artifact is the
 * strongest claim a session can make on it; merging or closing outranks
 * routine edits, and merely viewing ranks below everything.
 */
const ACTION_RANK: Readonly<Record<SessionArtifactAction, number>> = {
  [SessionArtifactAction.View]: 0,
  [SessionArtifactAction.Update]: 1,
  [SessionArtifactAction.Delete]: 2,
  [SessionArtifactAction.Close]: 3,
  [SessionArtifactAction.Merge]: 4,
  [SessionArtifactAction.Create]: 5,
};

const SESSION_ARTIFACT_MENTIONS_PER_MESSAGE_MAX = 10;
const HTTP_URL_PATTERN = /https?:\/\/[^\s<>"'`)\]]+/g;
// Trailing punctuation belongs to the surrounding prose, not to the URL.
const TRAILING_DELIMITER_PATTERN = /[.,;:!?]+$/;
const ISSUE_KEY_PATTERN = /^[A-Za-z][A-Za-z0-9]*-\d+$/;
const NOTION_PAGE_ID_PATTERN = /([0-9a-f]{32})$/i;
// The Notion API returns `app.notion.com/p/<slug>-<id>` page URLs.
const NOTION_HOSTS = new Set([
  'notion.so',
  'www.notion.so',
  'notion.com',
  'www.notion.com',
  'app.notion.com',
]);
const IPV4_HOST_PATTERN = /^\d+\.\d+\.\d+\.\d+$/;
// Name suffixes reserved for a machine or a private network, including the
// private top-level names RFC 6762 Appendix G lists as in common use.
const PRIVATE_HOST_SUFFIXES = [
  '.localhost',
  '.local',
  '.internal',
  '.lan',
  '.home.arpa',
  '.corp',
  '.home',
  '.intranet',
  '.private',
];
// Bot and webhook URLs whose path holds a bare token, which no secret pattern
// can tell apart from an ordinary path segment.
const PATH_TOKEN_URL_PATTERNS = [
  /^https:\/\/api\.telegram\.org\/(?:file\/)?bot/i,
  /^https:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\//i,
];
const GIT_PROVIDER_TO_OUTPUT_PROVIDER = {
  [GitProvider.GitHub]: SessionArtifactProvider.GitHub,
  [GitProvider.GitLab]: SessionArtifactProvider.GitLab,
} as const satisfies Record<GitProvider, SessionArtifactProvider>;
/**
 * FetchUrl titles an integration page with the backend's context display
 * name, which labels the title with the artifact it belongs to:
 * `GitHub PR #12: Fix login (Public)`, `Jira Ticket PROJ-9: Crash on save`,
 * `Notion Document: Launch plan`. A label that names its artifact captures
 * that reference before the title.
 */
const TITLE_LABEL_PATTERNS: Readonly<
  Partial<Record<SessionArtifactProvider, RegExp>>
> = {
  [SessionArtifactProvider.GitHub]:
    /^GitHub (?:PR|Issue) #(\d+): (.+?)(?: \(Public\))?$/,
  [SessionArtifactProvider.GitLab]: /^GitLab MR #(\d+): (.+)$/,
  [SessionArtifactProvider.Linear]: /^Linear Issue (\S+): (.+)$/,
  [SessionArtifactProvider.Jira]: /^Jira Ticket (\S+): (.+)$/,
  [SessionArtifactProvider.Notion]: /^Notion (?:Document|Database): (.+)$/,
};
const EXTERNAL_ID_NUMBER_PATTERN = /[#!](\d+)$/;

function toHttpsUrl(raw: string): URL | null {
  const trimmed = raw.trim();
  if (!trimmed || !URL.canParse(trimmed)) return null;
  const url = new URL(trimmed);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (url.username || url.password) return null;
  return url;
}

function parsePullRequest(raw: string): ParsedSessionArtifactUrl | null {
  const pullRequest = parseSupportedPullRequest(raw);
  if (!pullRequest) return null;
  const provider = GIT_PROVIDER_TO_OUTPUT_PROVIDER[pullRequest.provider];
  const externalId = `${pullRequest.repositoryPath}${formatPullRequestReference(pullRequest)}`;
  return {
    id: `${provider}:${pullRequest.host}/${externalId}`,
    url: pullRequest.url,
    provider,
    kind: SessionArtifactKind.PullRequest,
    externalId,
  };
}

function parseGitIssue(url: URL): ParsedSessionArtifactUrl | null {
  const host = url.hostname.toLowerCase();
  const segments = url.pathname.split('/').filter(Boolean);
  let provider: SessionArtifactProvider;
  let repositorySegments: string[];
  let number: number;
  if (host === 'github.com') {
    if (segments.length < 4 || segments[2] !== 'issues') return null;
    provider = SessionArtifactProvider.GitHub;
    repositorySegments = segments.slice(0, 2);
    number = Number(segments[3]);
  } else if (host === 'gitlab.com') {
    const issuesIndex = segments.lastIndexOf('issues');
    if (issuesIndex < 2 || segments[issuesIndex - 1] !== '-') return null;
    provider = SessionArtifactProvider.GitLab;
    repositorySegments = segments.slice(0, issuesIndex - 1);
    number = Number(segments[issuesIndex + 1]);
  } else {
    return null;
  }
  if (!Number.isSafeInteger(number) || number <= 0) return null;
  const repositoryPath = repositorySegments.join('/');
  const externalId = `${repositoryPath}#${number}`;
  const issuePath =
    provider === SessionArtifactProvider.GitHub
      ? `issues/${number}`
      : `-/issues/${number}`;
  return {
    id: `${provider}:${host}/${externalId}`,
    url: `https://${host}/${repositoryPath}/${issuePath}`,
    provider,
    kind: SessionArtifactKind.Issue,
    externalId,
  };
}

function parseLinearIssue(raw: string): ParsedSessionArtifactUrl | null {
  const workItem = parseWorkItemUrl(raw);
  // A Linear URL without an issue key (project, view, team) is not an artifact.
  if (!workItem?.ticketId) return null;
  return {
    id: `${SessionArtifactProvider.Linear}:${workItem.ticketId}`,
    url: workItem.url,
    provider: SessionArtifactProvider.Linear,
    kind: SessionArtifactKind.Issue,
    externalId: workItem.ticketId,
  };
}

function parseJiraIssue(url: URL): ParsedSessionArtifactUrl | null {
  const host = url.hostname.toLowerCase();
  if (!host.endsWith('.atlassian.net')) return null;
  const segments = url.pathname.split('/').filter(Boolean);
  if (segments.length !== 2 || segments[0] !== 'browse') return null;
  const key = segments[1];
  if (key === undefined || !ISSUE_KEY_PATTERN.test(key)) return null;
  const externalId = key.toUpperCase();
  return {
    id: `${SessionArtifactProvider.Jira}:${host}/${externalId}`,
    url: `https://${host}/browse/${externalId}`,
    provider: SessionArtifactProvider.Jira,
    kind: SessionArtifactKind.Issue,
    externalId,
  };
}

function parseNotionPage(url: URL): ParsedSessionArtifactUrl | null {
  const host = url.hostname.toLowerCase();
  if (!NOTION_HOSTS.has(host) && !host.endsWith('.notion.site')) return null;
  const segments = url.pathname.split('/').filter(Boolean);
  const last = segments.at(-1);
  if (!last) return null;
  const match = NOTION_PAGE_ID_PATTERN.exec(last.replaceAll('-', ''));
  if (match?.[1] === undefined) return null;
  const pageId = match[1].toLowerCase();
  return {
    id: `${SessionArtifactProvider.Notion}:${pageId}`,
    url: `https://www.notion.so/${pageId}`,
    provider: SessionArtifactProvider.Notion,
    kind: SessionArtifactKind.Document,
    externalId: pageId,
  };
}

/**
 * Whether `hostname` names a public site. IP literals, single-label names
 * (`localhost`, an intranet host), and private suffixes address a machine or
 * a private network, which the synced session record must not reveal.
 */
function isPublicHostname(hostname: string): boolean {
  if (!hostname.includes('.') || hostname.startsWith('[')) return false;
  if (IPV4_HOST_PATTERN.test(hostname)) return false;
  return !PRIVATE_HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix));
}

/**
 * Whether a page's address carries a credential: a secret the scrubber
 * recognizes, or a bot or webhook token in the path. A scrubber failure counts
 * as one.
 */
function carriesCredential(canonicalUrl: string): boolean {
  if (PATH_TOKEN_URL_PATTERNS.some((pattern) => pattern.test(canonicalUrl))) {
    return true;
  }
  const scrubbed = tryScrubSecrets(canonicalUrl);
  return !scrubbed.success || scrubbed.value !== canonicalUrl;
}

/**
 * Any other public HTTPS page, reduced to its host and path. The query string
 * and fragment are dropped because they can carry tokens, even though a page
 * addressed by its query then dedupes with its siblings. A page whose path
 * still carries a credential is not a link at all.
 */
function parseWebLink(url: URL): ParsedSessionArtifactUrl | null {
  if (url.protocol !== 'https:') return null;
  const hostname = url.hostname.replace(/\.$/, '');
  if (!isPublicHostname(hostname)) return null;
  const host = url.port ? `${hostname}:${url.port}` : hostname;
  const address = `${host}${url.pathname.replace(/\/+$/, '')}`;
  const canonicalUrl = `https://${address}`;
  if (canonicalUrl.length > SESSION_ARTIFACT_URL_MAX_LENGTH) return null;
  if (carriesCredential(canonicalUrl)) return null;
  return {
    id: `${SessionArtifactProvider.Web}:${address}`,
    url: canonicalUrl,
    provider: SessionArtifactProvider.Web,
    kind: SessionArtifactKind.Link,
  };
}

/**
 * Recognizes a URL that addresses an artifact in a supported integration and
 * reduces it to a canonical identity. Query strings, fragments, slugs, and
 * credentials never survive, so the persisted URL carries identity only.
 * With `includeWebLinks`, any other public HTTPS page is recognized as a
 * `link`. Returns null for anything else.
 */
export function parseSessionArtifactUrl(
  raw: string,
  { includeWebLinks = false }: ParseSessionArtifactUrlOptions = {}
): ParsedSessionArtifactUrl | null {
  const pullRequest = parsePullRequest(raw);
  if (pullRequest) return pullRequest;
  const linear = parseLinearIssue(raw);
  if (linear) return linear;
  const url = toHttpsUrl(raw);
  if (!url) return null;
  return (
    parseGitIssue(url) ??
    parseJiraIssue(url) ??
    parseNotionPage(url) ??
    (includeWebLinks ? parseWebLink(url) : null)
  );
}

/** Every http(s) URL in `text`, in order of appearance, deduplicated. */
export function findUrlsInText(text: string): string[] {
  const urls = new Set<string>();
  for (const [match] of text.matchAll(HTTP_URL_PATTERN)) {
    urls.add(match.replace(TRAILING_DELIMITER_PATTERN, ''));
  }
  return [...urls];
}

/** Whether a title label's reference (`12` in `GitHub PR #12`) names this artifact. */
function isTitleLabelFor(
  artifact: ParsedSessionArtifactUrl,
  reference: string | undefined
): boolean {
  if (reference === undefined) return true;
  const externalId = artifact.externalId ?? '';
  const number = EXTERNAL_ID_NUMBER_PATTERN.exec(externalId)?.[1];
  return number === undefined
    ? externalId.toUpperCase() === reference.toUpperCase()
    : number === reference;
}

/**
 * Caps a title at the record schema's limit. Readers drop a record that fails
 * the schema, so an over-long title would hide the artifact, not shorten it.
 */
function capSessionArtifactTitle(title: string): string | undefined {
  return (
    title.slice(0, SESSION_ARTIFACT_TITLE_MAX_LENGTH).trimEnd() || undefined
  );
}

/**
 * The artifact's own title from a reported one: on one line, without the
 * label FetchUrl puts before it when that label names this artifact, and
 * capped at the record's limit. Undefined when nothing is left.
 */
export function getSessionArtifactTitle(
  artifact: ParsedSessionArtifactUrl,
  title: string | undefined
): string | undefined {
  const singleLine = title?.replace(/\s+/g, ' ').trim();
  if (!singleLine) return undefined;
  const match = TITLE_LABEL_PATTERNS[artifact.provider]?.exec(singleLine);
  if (!match) return capSessionArtifactTitle(singleLine);
  const [, first, second] = match;
  const [reference, unlabeled] =
    second === undefined ? [undefined, first] : [first, second];
  if (unlabeled === undefined || !isTitleLabelFor(artifact, reference)) {
    return capSessionArtifactTitle(singleLine);
  }
  return capSessionArtifactTitle(unlabeled.trim());
}

/** Builds an artifact for `url`, or null when the URL is not a recognized artifact. */
export function createSessionArtifact(
  params: CreateSessionArtifactParams
): SessionArtifact | null {
  const parsed = parseSessionArtifactUrl(params.url, {
    includeWebLinks: params.includeWebLinks,
  });
  if (!parsed) return null;
  const title = getSessionArtifactTitle(parsed, params.title);
  return {
    id: parsed.id,
    url: parsed.url,
    ...(title ? { title } : {}),
    ...(parsed.externalId !== undefined
      ? { externalId: parsed.externalId }
      : {}),
    provider: parsed.provider,
    kind: parsed.kind,
    action: params.action ?? SessionArtifactAction.Create,
    source: params.source,
    createdAt: params.createdAt ?? new Date().toISOString(),
    ...(params.toolCallId !== undefined
      ? { toolCallId: params.toolCallId }
      : {}),
  };
}

/** Every http(s) URL in `text` outside fenced, indented, and inline code. */
function findUrlsOutsideCode(text: string): Set<string> {
  let prose = '';
  let cursor = 0;
  visit(parseMarkdown(text), (node) => {
    if (node.type !== 'code' && node.type !== 'inlineCode') return;
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start === undefined || end === undefined) return;
    prose += `${text.slice(cursor, start)} `;
    cursor = end;
  });
  return new Set(findUrlsInText(prose + text.slice(cursor)));
}

/**
 * Artifacts linked in a message the user typed, including any other public
 * web page, recorded as views with the `user_message` source, in message
 * order. Capped at {@link SESSION_ARTIFACT_MENTIONS_PER_MESSAGE_MAX} so a
 * pasted list of links cannot fill the session's artifacts on its own. Pull
 * requests, issues, and pages claim the cap before web links, so a message
 * that opens with a list of web pages still records the PR it ends with.
 * A web page quoted in code, such as a log or a stack trace, is not one the
 * user linked, so only integration URLs count there.
 */
export function findSessionArtifactMentions(text: string): SessionArtifact[] {
  const createdAt = new Date().toISOString();
  const byId = new Map<string, SessionArtifact>();
  let integrationCount = 0;
  let urlsOutsideCode: Set<string> | undefined;
  for (const url of findUrlsInText(text)) {
    const artifact = createSessionArtifact({
      url,
      action: SessionArtifactAction.View,
      source: SessionArtifactSource.UserMessage,
      createdAt,
      includeWebLinks: true,
    });
    if (!artifact || byId.has(artifact.id)) continue;
    if (artifact.kind === SessionArtifactKind.Link) {
      urlsOutsideCode ??= findUrlsOutsideCode(text);
      if (!urlsOutsideCode.has(url)) continue;
    }
    byId.set(artifact.id, artifact);
    if (artifact.kind !== SessionArtifactKind.Link) integrationCount += 1;
    if (integrationCount >= SESSION_ARTIFACT_MENTIONS_PER_MESSAGE_MAX) break;
  }
  let linkSlots = SESSION_ARTIFACT_MENTIONS_PER_MESSAGE_MAX - integrationCount;
  return [...byId.values()].filter((artifact) => {
    if (artifact.kind !== SessionArtifactKind.Link) return true;
    linkSlots -= 1;
    return linkSlots >= 0;
  });
}

/** Whether `candidate` outranks `current` (see {@link ACTION_RANK}). */
export function isStrongerSessionArtifactAction(
  candidate: SessionArtifactAction,
  current: SessionArtifactAction
): boolean {
  return ACTION_RANK[candidate] > ACTION_RANK[current];
}

/**
 * Unions two artifact lists by `id`, keeping first-seen order and the earliest
 * record for each id. A later record only contributes a title the earlier one
 * lacked, or a stronger action (with the provenance of the call that took
 * it); a weaker action never demotes the record. A tool call that views an
 * artifact the user linked takes over its provenance, since the session has
 * now read it. Capped at
 * {@link SESSION_ARTIFACTS_MAX}, of which at most
 * {@link SESSION_ARTIFACT_LINKS_MAX} may be links; entries past either cap are
 * dropped rather than evicting older ones.
 */
export function mergeSessionArtifacts(
  existing: readonly SessionArtifact[] | undefined,
  incoming: readonly SessionArtifact[]
): { artifacts: SessionArtifact[]; changed: boolean } {
  const byId = new Map<string, SessionArtifact>();
  let linkCount = 0;
  let changed = false;
  const hasRoomFor = (artifact: SessionArtifact): boolean =>
    byId.size < SESSION_ARTIFACTS_MAX &&
    (artifact.kind !== SessionArtifactKind.Link ||
      linkCount < SESSION_ARTIFACT_LINKS_MAX);
  const add = (artifact: SessionArtifact): void => {
    byId.set(artifact.id, artifact);
    if (artifact.kind === SessionArtifactKind.Link) linkCount += 1;
  };
  for (const artifact of existing ?? []) {
    if (!byId.has(artifact.id) && hasRoomFor(artifact)) {
      add(artifact);
    } else {
      changed = true;
    }
  }
  for (const artifact of incoming) {
    const current = byId.get(artifact.id);
    if (!current) {
      if (!hasRoomFor(artifact)) continue;
      add(artifact);
      changed = true;
      continue;
    }
    let merged = current;
    if (current.title === undefined && artifact.title !== undefined) {
      merged = { ...merged, title: artifact.title };
    }
    const viewsLinkedArtifact =
      current.source === SessionArtifactSource.UserMessage &&
      artifact.source === SessionArtifactSource.Tool &&
      artifact.action === current.action;
    if (
      viewsLinkedArtifact ||
      isStrongerSessionArtifactAction(artifact.action, current.action)
    ) {
      const { toolCallId: _dropped, ...withoutToolCall } = merged;
      merged = {
        ...withoutToolCall,
        action: artifact.action,
        source: artifact.source,
        ...(artifact.toolCallId !== undefined
          ? { toolCallId: artifact.toolCallId }
          : {}),
      };
    }
    if (merged !== current) {
      byId.set(artifact.id, merged);
      changed = true;
    }
  }
  return { artifacts: [...byId.values()], changed };
}

/**
 * Reduces a supported provider URL to the stable PR/MR root used by API and
 * walkthrough lookups. Provider tabs, query parameters, and fragments identify
 * views of the same request and must not become part of its cache key.
 */
export function normalizePullRequestUrl(pullRequestUrl: string): string {
  const trimmedUrl = pullRequestUrl.trim();
  const pullRequest = parseSupportedPullRequest(trimmedUrl);
  return pullRequest?.url ?? trimmedUrl;
}

/**
 * Actions that make a request a session's. A `view` only read it, and a
 * `delete` removed it.
 */
const ACTED_ON_PULL_REQUEST_ACTIONS: ReadonlySet<SessionArtifactAction> =
  new Set([
    SessionArtifactAction.Create,
    SessionArtifactAction.Update,
    SessionArtifactAction.Close,
    SessionArtifactAction.Merge,
  ]);

/**
 * Which lifecycle action places a request, unlike {@link ACTION_RANK}, which
 * ranks a session's claim on an artifact and puts `create` first.
 */
const TERMINAL_ACTION_RANK: Partial<Record<SessionArtifactAction, number>> = {
  [SessionArtifactAction.Merge]: 2,
  [SessionArtifactAction.Close]: 1,
};

function parseActedOnPullRequest(
  artifact: SessionArtifact
): ActedOnPullRequest | undefined {
  if (
    artifact.kind !== SessionArtifactKind.PullRequest ||
    !ACTED_ON_PULL_REQUEST_ACTIONS.has(artifact.action)
  ) {
    return undefined;
  }
  const reference = parseSupportedPullRequest(artifact.url);
  if (!reference) return undefined;
  return {
    url: reference.url,
    number: reference.number,
    ...(artifact.title ? { title: artifact.title } : {}),
    lastAction: artifact.action,
    recordedAtMs: Date.parse(artifact.createdAt),
  };
}

/**
 * Folds the artifact records of every source into one request per canonical
 * URL. The newest record supplies the title; a terminal action anywhere wins
 * over the rest, since a merge or close is the fact that places the request.
 */
export function getActedOnPullRequests(
  artifactLists: readonly (readonly SessionArtifact[] | undefined)[]
): ActedOnPullRequest[] {
  const byUrl = new Map<string, ActedOnPullRequest>();
  for (const artifacts of artifactLists) {
    for (const artifact of artifacts ?? []) {
      const pullRequest = parseActedOnPullRequest(artifact);
      if (!pullRequest) continue;
      const existing = byUrl.get(pullRequest.url);
      if (!existing) {
        byUrl.set(pullRequest.url, pullRequest);
        continue;
      }
      const isNewer = pullRequest.recordedAtMs >= existing.recordedAtMs;
      const title = isNewer
        ? (pullRequest.title ?? existing.title)
        : (existing.title ?? pullRequest.title);
      byUrl.set(pullRequest.url, {
        ...existing,
        ...(title ? { title } : {}),
        lastAction:
          (TERMINAL_ACTION_RANK[pullRequest.lastAction] ?? 0) >
          (TERMINAL_ACTION_RANK[existing.lastAction] ?? 0)
            ? pullRequest.lastAction
            : existing.lastAction,
        recordedAtMs: Math.max(existing.recordedAtMs, pullRequest.recordedAtMs),
      });
    }
  }
  return [...byUrl.values()];
}

/**
 * Where a request sits: the provider's state when read, otherwise the
 * strongest action a session recorded. Anything short of a merge or close
 * reads as open.
 */
export function getActedOnPullRequestState({
  lastAction,
  state,
}: {
  lastAction: SessionArtifactAction;
  state: PullRequestState | undefined;
}): PullRequestState {
  if (state) return state;
  if (lastAction === SessionArtifactAction.Merge)
    return PullRequestState.Merged;
  if (lastAction === SessionArtifactAction.Close)
    return PullRequestState.Closed;
  return PullRequestState.Open;
}
