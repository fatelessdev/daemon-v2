import { MISSION_SESSION_TAG } from '@factory/common/session';
import { DecompSessionType } from '@factory/droid-sdk-core/protocol/droid';
import { SessionTagSchema } from '@factory/droid-sdk-core/protocol/session';
import { MetaError } from '@factory/logging/errors';
import {
  getMissionSessionTagMetadata,
  isMissionSessionTag,
} from '@factory/utils/session';

import {
  DERIVED_TAG_KEY_SEPARATOR,
  MISSION_ROLE_TAG_KEY,
  MISSION_ROLE_UNKNOWN,
} from './constants';
import { readText } from './row';

import type { DecodedSessionTags, MissionRoleTag, SqlRow } from './types';
import type { SessionTag } from '@factory/droid-sdk-core/protocol/session';

/**
 * A session's kinds, as one JSON object keyed by tag name, so that a new kind is a
 * new key rather than a column and a migration.
 * `packages/common/src/session/tags/constants.ts` holds the canonical names.
 *
 * **An object, deliberately not the document's array.** Upstream stores
 * `[{ name, metadata? }]` and matches it with jsonb containment
 * (`apps/prem/src/db/session-utils.ts:330`). That shape cannot be indexed here:
 * membership through `json_each` plans as `SCAN`, while
 * `json_extract(tags, '$.<name>')` is an expression an index can hold.
 * Generated columns cannot bridge the gap, because SQLite rejects subqueries in
 * them, so `EXISTS(SELECT ... FROM json_each(...))` is unavailable. Prem can afford
 * the unindexed scan because every query there is org-scoped; this index has no
 * tenancy predicate to narrow a large local corpus with.
 *
 * **Metadata is the tag's value.** A tag without any is stored as
 * {@link TAG_PRESENT}. A tag with metadata is stored as its records in file
 * order, `{}` standing for a copy that carried none: a session can hold a bare
 * `mission-v2` tag beside the identity its daemon filled in, and a reader picks
 * the identity by order (`parseMissionV2SessionTag`). So a tag is present when
 * its key is, whatever the value: test `json_extract(...) IS NOT NULL`, or
 * `IS NULL` to exclude it, which the `subagent` expression index serves; never
 * `= 1`, because the Task tool tags its subagents with the caller's ids. An
 * older build reads the keys alone and never the values. When it rewrites the
 * settings columns it drops the metadata, and the triggers of migrations 003
 * and 004 then have the next refresh re-read the settings.
 *
 * **One derived key.** Upstream's `MissionSessionTagMetadata` carries `role`
 * and `missionId`. The mission id has its own column. The role is
 * written as the value of {@link MISSION_ROLE_TAG_KEY}, present only on rows
 * that carry a mission tag, and resolved the way the picker resolves it from
 * settings — structured metadata only, so a legacy-form tag named
 * `mission-orchestrator` yields `unknown` rather than a role, exactly as
 * `getDecompSessionTypeFromTags` answers for the JSON listing. A derived key
 * rather than a column so a further derived value is a key too.
 *
 * **A derived key is `<structured tag>:<name>`**, and only a namespace this
 * package knows to be a structured tag (`mission-session`) marks a key as
 * derived. A user may tag a session `team:infra` (`droid exec --tag` accepts
 * any non-empty name), and that is a tag name, stored and read back as one.
 * Within a known namespace every name is derived, so a newer build can add
 * `mission-session:<other>` without an older build surfacing it as a tag; a
 * writer drops such a key from the tag names, so a settings file cannot plant
 * one.
 *
 * **Which upstream location wins.** The session document carries tags at both
 * `data.tags` and `data.sessionSettings.tags`, and every prem query has to `or`
 * across the two because `session-utils.ts:221` reads
 * `data.sessionSettings?.tags ?? data.tags`. Normalising on write means deciding
 * once, here: `sessionSettings.tags` wins. Locally that is the whole answer,
 * because the only source is `<sessionId>.settings.json`, which *is* that location
 * — a producer holding a document must resolve it the same way before calling
 * {@link encodeSessionTags}.
 */

/**
 * The stored value for a tag that is present without metadata. A number
 * rather than `true` so the expression index holds a scalar, as older builds
 * wrote it.
 */
const TAG_PRESENT = 1;

/** A tag's metadata with its keys sorted, `{}` for none; see {@link encodeSessionTags}. */
function canonicalMetadata(
  metadata: Readonly<Record<string, string>> | undefined
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(metadata ?? {}).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0
    )
  );
}

/** The structured tags whose namespace carries derived keys; see the module comment. */
const DERIVED_KEY_NAMESPACES: readonly string[] = [MISSION_SESSION_TAG];

function isDerivedKey(key: string): boolean {
  return DERIVED_KEY_NAMESPACES.some((namespace) =>
    key.startsWith(`${namespace}${DERIVED_TAG_KEY_SEPARATOR}`)
  );
}

/** The values a stored role may take; anything else reads as unknown. */
const MISSION_ROLE_TAG_VALUES: readonly MissionRoleTag[] = [
  ...Object.values(DecompSessionType),
  MISSION_ROLE_UNKNOWN,
];

function toMissionRoleTag(role: DecompSessionType | undefined): MissionRoleTag {
  return role ?? MISSION_ROLE_UNKNOWN;
}

/** The `DecompSessionType` a stored role value stands for, or none for `unknown`. */
export function missionRoleOf(
  tag: MissionRoleTag | undefined
): DecompSessionType | undefined {
  return tag === undefined || tag === MISSION_ROLE_UNKNOWN ? undefined : tag;
}

/**
 * The JSON text for the `tags` column, to be wrapped in `jsonb()` by the caller's
 * SQL so SQLite stores the binary form rather than re-parsing text on every read.
 *
 * Keys are deduplicated and sorted, and each record's keys sorted, so one tag
 * set always produces one byte sequence: two producers that saw the same tags
 * in a different order must not write a different row. Records keep their file
 * order within a name, since readers choose among them by it. An empty or
 * absent name is dropped rather than stored as a key nothing can match.
 */
export function encodeSessionTags(
  tags: readonly SessionTag[] | undefined,
  options: { missionRole?: DecompSessionType } = {}
): string {
  const recordsByName = new Map<string, Record<string, string>[]>();
  for (const tag of tags ?? []) {
    if (tag.name === '' || isDerivedKey(tag.name)) continue;
    const records = recordsByName.get(tag.name) ?? [];
    records.push(canonicalMetadata(tag.metadata));
    recordsByName.set(tag.name, records);
  }
  const entries: [string, unknown][] = [...recordsByName]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, records]) => [
      name,
      records.some((record) => Object.keys(record).length > 0)
        ? records
        : TAG_PRESENT,
    ]);
  // The caller's role wins when it has one — a transcript summary's role for a
  // session with no settings file — otherwise the tags' structured metadata,
  // which is the resolution the picker uses. Either way the key appears only
  // for a mission session, and a mission session always gets it, so a reader
  // can tell "mission session, role unresolved" from "not a mission session".
  const role =
    options.missionRole ??
    getMissionSessionTagMetadata(tags === undefined ? undefined : [...tags])
      ?.role;
  const isMission =
    role !== undefined || (tags ?? []).some((tag) => isMissionSessionTag(tag));
  if (isMission) {
    entries.push([MISSION_ROLE_TAG_KEY, toMissionRoleTag(role)]);
    entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  }
  return JSON.stringify(Object.fromEntries(entries));
}

/**
 * One stored tag as the settings file held it: a record that is not valid
 * metadata, and `{}`, read as a copy without any.
 */
function toSessionTags(name: string, value: unknown): SessionTag[] {
  if (!Array.isArray(value)) return [{ name }];
  return value.map((record: unknown) => {
    const parsed = SessionTagSchema.safeParse({ name, metadata: record });
    return parsed.success &&
      parsed.data.metadata !== undefined &&
      Object.keys(parsed.data.metadata).length > 0
      ? { name, metadata: parsed.data.metadata }
      : { name };
  });
}

/**
 * The tags in a row, from a column the query selected as `json(tags)`.
 *
 * A JSONB blob is SQLite's binary encoding and `JSON.parse` cannot read it, so a
 * query that selects the column raw would hand this a `Uint8Array`. That is a bug
 * in the query worth naming, which is what {@link readText} does.
 */
export function decodeSessionTags(
  row: SqlRow,
  column: string
): DecodedSessionTags {
  const parsed: unknown = JSON.parse(readText(row, column));
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new MetaError('Expected a session tag object', {
      key: column,
      type: Array.isArray(parsed) ? 'array' : typeof parsed,
    });
  }
  const names = Object.keys(parsed)
    .filter((name) => !isDerivedKey(name))
    .sort();
  const entries = names.flatMap((name) =>
    toSessionTags(name, Reflect.get(parsed, name))
  );
  if (!(MISSION_ROLE_TAG_KEY in parsed)) return { names, entries };
  const value: unknown = Reflect.get(parsed, MISSION_ROLE_TAG_KEY);
  // A value this build does not know is still a mission session; it is read as
  // an unresolved role rather than rejected, so a newer build's addition does
  // not make an older one throw on every row.
  const missionRole =
    MISSION_ROLE_TAG_VALUES.find((known) => known === value) ??
    MISSION_ROLE_UNKNOWN;
  return { names, entries, missionRole };
}
