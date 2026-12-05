import { isAbsolute } from 'node:path';

import {
  SESSION_TAG_EXTERNAL_IMPORT,
  SESSION_TAG_LOCAL_ONLY,
} from '@factory/common/session';
import { ExternalImportSessionFlag } from '@factory/droid-sdk-core/protocol/daemon';
import { escapeJsonLineSeparators } from '@factory/droid-sdk-core/protocol/shared';

import { sanitizePathToDirectoryName } from '../../../session-paths/src';
import { normalizeSessionSteps } from '../normalize/normalize';
import { importNoticeRow, importNoticeText } from '../normalize/notice';
import { importRecordEvent, renderImportRecordSteps } from '../record/render';
import {
  IMPORTER_VERSION,
  MAX_HEADER_BYTES,
  NAME_MAX_BYTES,
  SESSION_FORMAT_VERSION,
} from './constants';

import type { WorkSteps } from '../normalize/types';
import type { ImporterIdentity, NormalizedSession, SessionKey } from '../types';
import type { ImportedSessionHeader, PreparedPair } from './types';
import type { ExternalImportTagMetadata } from '@factory/common/session';

function jsonLine(value: unknown): string {
  return escapeJsonLineSeparators(JSON.stringify(value));
}

function sessionHeader(
  input: { factorySessionId: string; identity: ImporterIdentity },
  title: string,
  cwd: string
): ImportedSessionHeader {
  return {
    type: 'session_start',
    id: input.factorySessionId,
    title,
    owner: input.identity.ownerName,
    version: SESSION_FORMAT_VERSION,
    cwd,
    ...(input.identity.organizationId
      ? { organizationId: input.identity.organizationId }
      : {}),
    hostId: input.identity.hostId,
    isSessionTitleManuallySet: true,
  };
}

interface PairInput {
  session: NormalizedSession;
  sessionKey: SessionKey;
  identity: ImporterIdentity;
  factorySessionId: string;
  /** Where a session without a usable folder is filed. */
  homeDir: string;
  importedAtMs: number;
  /** On a rebuild: the folder the pair being replaced is filed under, which it keeps. */
  filedUnder?: string;
}

/**
 * One imported session, in memory and in steps: the header, the normalized
 * rows, the import notice, the serialization record anchored on the notice,
 * and a sidecar with exactly the `external-import` and `local-only` tags.
 * Nothing is written, and only the session's folder is looked up, to name
 * its project folder; {@link transcriptLines} serializes the transcript one
 * line at a time.
 */
export function* prepareImportedPair(
  input: PairInput
): WorkSteps<PreparedPair> {
  const { session, sessionKey } = input;
  const normalized = yield* normalizeSessionSteps(session, sessionKey);
  const flags = [...normalized.flags];
  const usableCwd =
    session.cwd !== undefined && isAbsolute(session.cwd)
      ? session.cwd
      : undefined;
  let header = sessionHeader(
    input,
    normalized.title,
    usableCwd ?? input.homeDir
  );
  // A long folder path is the only field that can push the header past the
  // limit one header reader has, so such a session is filed under home; so
  // is one whose project folder name would be longer than a file name may be.
  const filedUnderHome =
    usableCwd === undefined ||
    Buffer.byteLength(jsonLine(header), 'utf8') > MAX_HEADER_BYTES ||
    Buffer.byteLength(sanitizePathToDirectoryName(usableCwd), 'utf8') >
      NAME_MAX_BYTES;
  if (filedUnderHome) {
    header = sessionHeader(input, normalized.title, input.homeDir);
    if (!flags.includes(ExternalImportSessionFlag.FolderMissing)) {
      flags.push(ExternalImportSessionFlag.FolderMissing);
    }
  }
  // A rebuild stays in the project folder its pair is in, so its header goes
  // on naming the folder that project's search finds the session under.
  if (input.filedUnder !== undefined && input.filedUnder !== header.cwd) {
    header = sessionHeader(input, normalized.title, input.filedUnder);
    const missing = flags.indexOf(ExternalImportSessionFlag.FolderMissing);
    if (input.filedUnder === input.homeDir) {
      if (missing < 0) flags.push(ExternalImportSessionFlag.FolderMissing);
    } else if (
      missing >= 0 &&
      !normalized.flags.includes(ExternalImportSessionFlag.FolderMissing)
    ) {
      flags.splice(missing, 1);
    }
  }
  // The record names no folder the session is not filed under, so a folder
  // too long for the header cannot crowd the conversation out of the record.
  const rendering = yield* renderImportRecordSteps({
    source: session.source,
    rows: normalized.rows,
    cwd: !filedUnderHome && header.cwd === usableCwd ? usableCwd : undefined,
    flags: normalized.flags,
    fidelity: session.fidelity,
    createdAtMs: session.createdAtMs,
    lastActivityAtMs: session.lastActivityAtMs,
    sourceSummaries: normalized.sourceSummaries,
  });
  const notice = importNoticeRow(
    normalized.rows,
    sessionKey,
    importNoticeText({
      source: session.source,
      importedAtMs: input.importedAtMs,
      stats: normalized.stats,
      loss: normalized.loss,
      sourceModel: session.sourceModel,
      ...(rendering.keptTurns < rendering.totalTurns
        ? {
            coverage: {
              keptTurns: rendering.keptTurns,
              totalTurns: rendering.totalTurns,
            },
          }
        : {}),
    })
  );
  const rows = [...normalized.rows, notice];
  const record = importRecordEvent({
    sessionKey,
    text: rendering.text,
    rows,
    notice,
  });

  const metadata: ExternalImportTagMetadata = {
    source: session.source,
    sourceSessionId: session.sourceSessionId,
    importedAt: new Date(input.importedAtMs).toISOString(),
    importerVersion: IMPORTER_VERSION,
    fidelity: session.fidelity,
  };
  const sidecar = JSON.stringify(
    {
      tags: [
        { name: SESSION_TAG_EXTERNAL_IMPORT, metadata },
        { name: SESSION_TAG_LOCAL_ONLY },
      ],
    },
    null,
    2
  );
  const lastRowMs = Date.parse(
    (normalized.rows.at(-1) ?? notice).event.timestamp
  );

  return {
    sidecar,
    header,
    rows,
    record,
    filedUnder: header.cwd,
    title: normalized.title,
    loss: normalized.loss,
    flags,
    lastActivityMs: Number.isFinite(session.lastActivityAtMs)
      ? Math.max(session.lastActivityAtMs, lastRowMs)
      : lastRowMs,
  };
}

/**
 * The transcript of a prepared pair, one line at a time and without its
 * line break: the header, every row and the record.
 */
export function* transcriptLines(pair: PreparedPair): Generator<string> {
  yield jsonLine(pair.header);
  for (const row of pair.rows) yield jsonLine(row.event);
  yield jsonLine(pair.record);
}
