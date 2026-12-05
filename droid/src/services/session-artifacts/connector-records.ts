import {
  SessionArtifactAction,
  SessionArtifactProvider,
  SessionArtifactSource,
} from '@factory/droid-sdk-core/protocol/session';
import {
  connectorResultNeedsConnection,
  getConnectorRecordLink,
  isConnectorRecordApp,
  isConnectorRecordHost,
} from '@factory/utils/connectors';
import { isRecord } from '@factory/utils/json';
import {
  createSessionArtifact,
  parseSessionArtifactUrl,
} from '@factory/utils/sessionArtifacts';

import {
  INPUT_URL_FIELD_NAMES,
  TOOL_VERB_ACTIONS,
  TOOL_VERB_PATTERN,
} from '@/services/session-artifacts/constants';
import type {
  OutputCandidate,
  RecordLink,
} from '@/services/session-artifacts/types';
import {
  closesTarget,
  collectJsonCandidates,
  firstString,
  firstUrlField,
  isErrorResult,
  parseJsonDocuments,
  reportsFailure,
  shallowestCandidates,
} from '@/services/session-artifacts/utils';

import type { SessionArtifact } from '@factory/droid-sdk-core/protocol/session';

// A connected app's own id for a record, which a later call may name it by.
// Asana calls its ids `gid`.
const RECORD_ID_FIELD_NAMES = ['id', 'gid', 'uid', 'key'] as const;

// An input field naming a record by id: `id`, `channel_id`, `channelId`,
// `task_gid`.
const INPUT_ID_FIELD_PATTERN = /^(?:id|gid|uid|key)$|_g?id$|[a-z](?:Id|Gid)$/;
// What follows the kind of record in such a field: `_id` in `issue_id`.
const INPUT_ID_SUFFIX_PATTERN = /_g?id$|(?:Id|Gid)$/;

// A normalized path segment that can name a kind of record, unlike an id.
const RESOURCE_WORD_PATTERN = /^[a-z]+$/;

// Fields an app's answer wraps the record it is about in, beside the one
// named for the record (`ticket` for `get_ticket`).
const RECORD_ENVELOPE_FIELD_NAMES = [
  'data',
  'result',
  'record',
  'item',
] as const;

/** How a connected-app call's answer and input name the record it acted on. */
interface ConnectorRecordTarget {
  /** The app's connector slug. */
  connector: string;
  /**
   * The kind of record the call's name says it acts on, normalized: `user`
   * for `delete_user`. Empty when the name gives none.
   */
  resource: string;
  /**
   * Whether a URL is the page of one of the app's own records, rather than a
   * supported integration's artifact, which the typed classifier owns, or a
   * page the call was handed as content.
   */
  isRecordPage: (url: string) => boolean;
  /** The input fields that name the target by its id, normalized (see {@link getTargetIdFields}). */
  idFields: ReadonlySet<string>;
  /**
   * The fields of an answer that hold the record it is about, normalized:
   * {@link RECORD_ENVELOPE_FIELD_NAMES} and the `resource` itself.
   */
  envelopeFields: ReadonlySet<string>;
  /** The call's input, which fills the fields a URL template needs and an answer leaves out. */
  input: Record<string, unknown>;
}

/** A connected app's own id for `record`, when it has a plain one. */
function recordExternalId(record: Record<string, unknown>): string | undefined {
  for (const key of RECORD_ID_FIELD_NAMES) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) return value;
    if (typeof value === 'number' && Number.isFinite(value)) {
      return String(value);
    }
  }
  return undefined;
}

/**
 * A connected app's record page: the first link field that holds one, else
 * the page the app's URL template builds from the record's fields. A
 * template can link a record other than the answer (a Sentry event links its
 * issue), so a templated page does not take the answer's id.
 */
function connectorRecordLink(
  record: Record<string, unknown>,
  target: ConnectorRecordTarget
): RecordLink | undefined {
  const url = firstUrlField(record, target.isRecordPage);
  if (url) return { url, externalId: recordExternalId(record) };
  const templated = getConnectorRecordLink(
    target.connector,
    record,
    target.input
  );
  return templated && target.isRecordPage(templated.url)
    ? templated
    : undefined;
}

/** A call to a connected app outside the supported integrations. */
interface ConnectorRecordCall {
  /** The app's connector slug. */
  connector: string;
  capability: string;
  readOnly: boolean | undefined;
}

/**
 * The verb a capability acts by and what follows it: `cancel` and
 * `_deployment` for `cancel_deployment`. A name can hold a read verb and a
 * write verb (`get_or_create_issue`), so the first verb a noun follows that
 * agrees with the catalog's `readOnly` wins, else the first verb. A verb
 * that ends the name is its noun (`comment` in `get_comment`). Without a
 * known verb, the whole name is the noun.
 */
function splitCapability(
  capability: string,
  readOnly: boolean | undefined
): { verb?: string; noun: string } {
  const verbs = [...capability.matchAll(TOOL_VERB_PATTERN)].map((match) => ({
    verb: match[1].toLowerCase(),
    noun: capability.slice((match.index ?? 0) + match[0].length),
  }));
  const agreeing = verbs.find(
    ({ verb, noun }) =>
      noun !== '' &&
      (readOnly === undefined ||
        (TOOL_VERB_ACTIONS[verb] === SessionArtifactAction.View) === readOnly)
  );
  return agreeing ?? verbs[0] ?? { noun: capability };
}

function normalizeFieldName(name: string): string {
  return name.replace(/[^A-Za-z0-9]/g, '').toLowerCase();
}

/**
 * The input fields a call names its target by: the target's own `id`, or a
 * field named for the noun after the verb (`deployment_id` or `deploymentId`
 * for `cancel_deployment`, `task_gid` for `delete_task`). A parent's id
 * (`project_id` for `delete_env_var`) names a record the call did not act on.
 */
function getTargetIdFields(noun: string): ReadonlySet<string> {
  return new Set(
    [...RECORD_ID_FIELD_NAMES, `${noun}_id`, `${noun}_gid`].map(
      normalizeFieldName
    )
  );
}

/**
 * What a connected app's tool did to the record it answers with, from the
 * verb in its name (see {@link splitCapability}). The catalog's `readOnly`
 * settles what the name cannot: a read-only tool only counts as a read of one
 * named record, so listings, searches, and queries record nothing, and a tool
 * the catalog says writes counts as an update when its name has no known
 * verb or names only a read.
 */
function classifyConnectorCapability(
  verb: string | undefined,
  input: Record<string, unknown>,
  readOnly: boolean | undefined
): SessionArtifactAction | null {
  const named: SessionArtifactAction | undefined =
    verb === undefined ? undefined : TOOL_VERB_ACTIONS[verb];
  if (readOnly === true) {
    return named === SessionArtifactAction.View ? named : null;
  }
  const action =
    readOnly === false && (!named || named === SessionArtifactAction.View)
      ? SessionArtifactAction.Update
      : named;
  if (!action) return null;
  return action === SessionArtifactAction.Update && closesTarget(input)
    ? SessionArtifactAction.Close
    : action;
}

/**
 * Whether a call's input names a record by id: its target's, or the one it
 * acts within, such as `channel_id` for `add_bookmark`. Such a call's pages
 * are content, not its target.
 */
function namesRecordById(input: Record<string, unknown>): boolean {
  return Object.entries(input).some(
    ([field, value]) =>
      INPUT_ID_FIELD_PATTERN.test(field) &&
      (typeof value === 'string' || typeof value === 'number')
  );
}

/**
 * Whether `url` is on one of the hosts `connector`'s record pages live on
 * (see `CONNECTOR_RECORD_HOSTS`).
 */
function isOnAppHost(connector: string, url: string): boolean {
  return isConnectorRecordHost(connector, new URL(url).hostname);
}

/**
 * The ids of the pages a call was handed as content, which its answer may
 * echo beside the record it acted on: a write's bookmark link or webhook
 * endpoint, and any page off the app's own hosts, such as one a browsing
 * tool fetched. A page the session already has as a record is content too,
 * since bookmarking a record does not change it. Only the page the call acts
 * on is not content: the page a read names, or `targetUrl` for a write.
 */
function getGivenPageIds(
  input: Record<string, unknown>,
  connector: string,
  action: SessionArtifactAction,
  targetUrl: string | undefined
): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const value of Object.values(input)) {
    if (typeof value !== 'string') continue;
    const page = parseSessionArtifactUrl(value, { connector });
    if (!page) continue;
    const isTarget =
      action === SessionArtifactAction.View || value === targetUrl;
    if (isTarget && isOnAppHost(connector, page.url)) continue;
    ids.add(page.id);
  }
  return ids;
}

/**
 * The records in a connected app's JSON answer that carry their page: the
 * answer itself, or one it wraps (see {@link ConnectorRecordTarget.envelopeFields}).
 * Any other nested object is the record's content, such as the request a
 * Sentry event captured, and a list says nothing about which of its records
 * the call acted on, so the walk enters neither.
 */
function collectConnectorRecords(
  documents: readonly unknown[],
  target: ConnectorRecordTarget
): OutputCandidate[] {
  const walk = {
    includeLists: false,
    entersField: (field: string) =>
      target.envelopeFields.has(normalizeFieldName(field)),
    linkOf: (record: Record<string, unknown>) =>
      connectorRecordLink(record, target),
  };
  return documents.flatMap((document) => [
    ...collectJsonCandidates(document, 0, walk),
  ]);
}

/**
 * The record an answer is about: the shallowest one. Two records side by
 * side say nothing about which one the call acted on.
 */
function soleRecord(
  candidates: readonly OutputCandidate[]
): OutputCandidate | undefined {
  const [record, ...others] = shallowestCandidates(candidates);
  return others.length === 0 ? record : undefined;
}

/**
 * Whether a record's page files it under a resource other than `resource`:
 * `/agent/tickets/42` is a ticket, not the user a `delete_user` call names
 * by id `42`. Only a word before the id names a resource, and a short form
 * of `resource` (`t` for a ClickUp task) or its plural is that resource. A
 * page whose path does not hold the id, or holds a parent's id before it
 * (`/0/1200/1300` for an Asana task), says nothing.
 */
function pageNamesOtherResource(
  record: SessionArtifact,
  resource: string
): boolean {
  if (!resource || !record.externalId || !URL.canParse(record.url)) {
    return false;
  }
  const segments = new URL(record.url).pathname.split('/').filter(Boolean);
  const index = segments.indexOf(record.externalId);
  if (index <= 0) return false;
  const segment = normalizeFieldName(segments[index - 1]);
  return (
    RESOURCE_WORD_PATTERN.test(segment) &&
    !segment.startsWith(resource) &&
    !resource.startsWith(segment)
  );
}

/** An id a call's input names a record by, and the kind of record its field names. */
interface NamedId {
  id: string;
  resource: string;
}

/**
 * The ids a call's input names records by: its target's (see
 * {@link ConnectorRecordTarget.idFields}), else, for a read, those of the
 * records it reads within, such as the issue whose latest event
 * `get_latest_event` reads by `issue_id`. A change within a record
 * (`delete_env_var` by `project_id` and `id`) did not act on that record.
 */
function getNamedIds(
  input: Record<string, unknown>,
  target: ConnectorRecordTarget,
  action: SessionArtifactAction
): NamedId[] {
  const own: NamedId[] = [];
  const within: NamedId[] = [];
  for (const [field, value] of Object.entries(input)) {
    if (typeof value !== 'string' && typeof value !== 'number') continue;
    const id = String(value);
    if (target.idFields.has(normalizeFieldName(field))) {
      own.push({ id, resource: target.resource });
    } else if (INPUT_ID_FIELD_PATTERN.test(field)) {
      within.push({
        id,
        resource: normalizeFieldName(
          field.replace(INPUT_ID_SUFFIX_PATTERN, '')
        ),
      });
    }
  }
  return own.length > 0 || action !== SessionArtifactAction.View ? own : within;
}

/**
 * The record a connected-app call named in its input, for a change or read
 * whose answer does not echo it: a page URL, the page the app's URL template
 * builds from the input's fields (a Slack thread read names its message by
 * `channel` and `ts`, and answers with the replies in a list), or the app's
 * own id for a record the session already has (see {@link getNamedIds}). An
 * app's ids are unique only within one kind of record, so an id names a
 * known record only when no other known record of the kind its field names
 * carries it.
 */
function connectorRecordFromInput(
  input: Record<string, unknown>,
  target: ConnectorRecordTarget,
  action: SessionArtifactAction,
  known: readonly SessionArtifact[]
): OutputCandidate | undefined {
  const url = firstString(input, INPUT_URL_FIELD_NAMES);
  if (url && target.isRecordPage(url)) return { url };
  const templated = getConnectorRecordLink(target.connector, input);
  if (templated && target.isRecordPage(templated.url)) return templated;
  const ids = getNamedIds(input, target, action);
  const matches = known.filter(
    (artifact) =>
      artifact.provider === SessionArtifactProvider.Connector &&
      artifact.connector === target.connector &&
      ids.some(
        ({ id, resource }) =>
          artifact.externalId === id &&
          !pageNamesOtherResource(artifact, resource)
      )
  );
  return matches.length === 1 ? { url: matches[0].url } : undefined;
}

/**
 * Whether a connected app's answer asks for the app to be connected. A JSON
 * answer says so in its top-level error fields, so a record whose content
 * mentions `reauth_required` still counts as a record.
 */
function needsConnection(text: string, documents: readonly unknown[]): boolean {
  if (documents.length === 0) return connectorResultNeedsConnection(text);
  return documents.some(
    (document) =>
      isRecord(document) &&
      Object.entries(document).some(
        ([field, value]) =>
          typeof value === 'string' &&
          normalizeFieldName(field).startsWith('error') &&
          connectorResultNeedsConnection(value)
      )
  );
}

/**
 * The record a call to a connected app outside the supported integrations
 * acted on: the one its answer carries, else the one its input named. Only
 * the apps `CONNECTOR_RECORD_HOSTS` lists count, and only pages on their
 * hosts. Adding an app needs no code here: its records only need a page in
 * the answer, or a URL template (see `CONNECTOR_RECORD_URL_TEMPLATES`) when
 * the answer or the input gives the parts alone.
 */
export function detectConnectorRecordArtifacts(
  call: ConnectorRecordCall,
  input: Record<string, unknown>,
  text: string,
  toolCallId: string | undefined,
  known: readonly SessionArtifact[]
): SessionArtifact[] {
  if (!isConnectorRecordApp(call.connector)) return [];
  const { verb, noun } = splitCapability(call.capability, call.readOnly);
  const action = classifyConnectorCapability(verb, input, call.readOnly);
  if (!action) return [];
  const documents = parseJsonDocuments(text);
  // Connectors report API errors and missing connections as ordinary results.
  if (isErrorResult(text, documents) || needsConnection(text, documents)) {
    return [];
  }
  // A change that names no record by id names its target by its page, if
  // any; a creation's pages are all content.
  const targetUrl =
    action === SessionArtifactAction.Create || namesRecordById(input)
      ? undefined
      : firstString(input, INPUT_URL_FIELD_NAMES);
  const givenPageIds = getGivenPageIds(
    input,
    call.connector,
    action,
    targetUrl
  );
  const resource = normalizeFieldName(noun);
  const target: ConnectorRecordTarget = {
    connector: call.connector,
    resource,
    idFields: getTargetIdFields(noun),
    envelopeFields: new Set(
      [...RECORD_ENVELOPE_FIELD_NAMES, resource].filter(Boolean)
    ),
    input,
    isRecordPage: (url) => {
      const parsed = parseSessionArtifactUrl(url, {
        connector: call.connector,
      });
      return (
        parsed?.provider === SessionArtifactProvider.Connector &&
        !givenPageIds.has(parsed.id) &&
        isOnAppHost(call.connector, parsed.url)
      );
    },
  };
  const candidates = collectConnectorRecords(documents, target);
  // Only an answer that carries no record outside a list, and does not say
  // the call failed, falls back to the input.
  const candidate =
    candidates.length > 0
      ? soleRecord(candidates)
      : action === SessionArtifactAction.Create ||
          reportsFailure(text, documents)
        ? undefined
        : connectorRecordFromInput(input, target, action, known);
  if (!candidate) return [];
  const artifact = createSessionArtifact({
    url: candidate.url,
    title: candidate.title,
    externalId: candidate.externalId,
    connector: call.connector,
    action,
    source: SessionArtifactSource.Tool,
    toolCallId,
  });
  return artifact ? [artifact] : [];
}
