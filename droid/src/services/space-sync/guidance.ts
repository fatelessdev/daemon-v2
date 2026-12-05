import * as path from 'path';

import { SETUP_NOTES_DIRECTORY } from '@factory/common/session';
import {
  MAX_IMAGE_SIZE_BYTES,
  MAX_PDF_SIZE_BYTES,
} from '@factory/droid-core/tools/definitions/cli/constants';
import { CONTEXT_FILE_MAX_BYTES } from '@factory/droid-sdk-core/protocol/context';
import { assertNever } from '@factory/utils/errors';
import { SYSTEM_REMINDER_MESSAGE_ID_PREFIX } from '@factory/utils/session';

import {
  FolderTranscript,
  SharedFolderOffReason,
  SharedFolderStateKind,
} from '@/services/space-sync/enums';
import { getSpaceLayout } from '@/services/space-sync/layout';
import type {
  ReadableSharedFolder,
  SharedFolderNotice,
  SharedFolderState,
} from '@/services/space-sync/types';
import {
  findLatestNotice,
  wrapInSystemReminder,
} from '@/utils/systemReminderUtils';
import { generateUUID } from '@/utils/uuid';

const SPACE_DETACHED_MARKER = 'Shared File Space detached:';

/** Marks a shared folder notice's message id; the state's key follows it. */
const SHARED_FOLDER_NOTICE_ID_PREFIX = `${SYSTEM_REMINDER_MESSAGE_ID_PREFIX}shared-folder:`;

const FOLDER_OFF_TAIL =
  "Don't look for one or run droid space commands. Share findings and hand-offs with SendMessage.";

const FOLDER_OFF_MANAGER_LINE =
  "An organization manager can turn Store Shared Folders on in Enterprise Controls; you'll be told if that happens.";

/** Factory's storage policy refuses the folder; no organization setting can lift it. */
const COMPLIANCE_FOLDER_OFF =
  "Factory's storage policy for your organization doesn't allow a Shared File Space";

interface NoticeContext {
  root: string | undefined;
  promptDescribesFolders: boolean;
}

/** Ends the key of a local folder's notice that names no `droid space` command. */
const LOCAL_FILES_ONLY_KEY_SUFFIX = 'files';

function formatMiB(bytes: number): string {
  return `${bytes / (1024 * 1024)} MiB`;
}

/**
 * Announces, once, that a space the model was told about is gone. The
 * model's own earlier turns still name the space's paths and commands, so
 * without this it could keep publishing to a space the user detached.
 */
export function formatSpaceDetachedNotice(spaceId: string): string {
  return wrapInSystemReminder(
    `${SPACE_DETACHED_MARKER} ${spaceId}. It is no longer attached to this session: its local copy is no longer refreshed, do not publish to it, and this session's transcript is no longer published to it.`
  );
}

/**
 * Identifies the state a notice announced. A transcript keeps the key in the
 * notice's message id, so the next request compares against what the model
 * was last told without any state of its own.
 */
function sharedFolderStateKey(state: SharedFolderState): string {
  switch (state.kind) {
    case SharedFolderStateKind.Available:
      return `${state.kind}:${state.spaceId}:${state.transcript}`;
    case SharedFolderStateKind.Off:
      return state.spaceId
        ? `${state.kind}:${state.reason}:${state.spaceId}`
        : `${state.kind}:${state.reason}`;
    case SharedFolderStateKind.Local:
      // The orchestrator id names the folder and, unlike its path, fits the
      // message id's length limit. The notice names droid space only where it
      // is registered, so a session resumed where that differs is told again;
      // the key released CLIs saved names the notice that does.
      return state.droidSpace
        ? `${state.kind}:${state.orchestratorSessionId}`
        : `${state.kind}:${state.orchestratorSessionId}:${LOCAL_FILES_ONLY_KEY_SUFFIX}`;
    case SharedFolderStateKind.Detached:
      return `${state.kind}:${state.spaceId}`;
    default:
      return assertNever(state);
  }
}

/** The state a notice's key names; a local folder's key names none. */
function parseSharedFolderStateKey(
  key: string | undefined
): SharedFolderState | undefined {
  const [kind, first, second] = key?.split(':') ?? [];
  if (kind === SharedFolderStateKind.Available && first) {
    const transcript = Object.values(FolderTranscript).find(
      (value) => value === second
    );
    return transcript
      ? { kind: SharedFolderStateKind.Available, spaceId: first, transcript }
      : undefined;
  }
  if (kind === SharedFolderStateKind.Off) {
    const reason = Object.values(SharedFolderOffReason).find(
      (value) => value === first
    );
    return reason
      ? {
          kind: SharedFolderStateKind.Off,
          reason,
          ...(second && { spaceId: second }),
        }
      : undefined;
  }
  if (kind === SharedFolderStateKind.Detached && first) {
    return { kind: SharedFolderStateKind.Detached, spaceId: first };
  }
  return undefined;
}

/**
 * Whether the session has a shared folder to keep docs in. A session that
 * is prepared but has lost its attachment is described as no folder, not as
 * detached.
 */
export function isReadableSharedFolder(
  folder: SharedFolderState | undefined
): folder is ReadableSharedFolder {
  return (
    folder?.kind === SharedFolderStateKind.Available ||
    folder?.kind === SharedFolderStateKind.Local
  );
}

/** The key of the last shared folder notice among `history`'s messages. */
export function findLatestSharedFolderNoticeKey(
  history: readonly { id: string }[]
): string | undefined {
  return findLatestNotice(history, SHARED_FOLDER_NOTICE_ID_PREFIX)?.key;
}

/**
 * Whether a row is a shared folder notice whose state
 * {@link planSharedFolderNotice} states again in a transcript that lacks it:
 * every state {@link sharedFolderStateKey} writes a key for but a
 * detachment, which is said once. A key no state writes names no notice.
 */
export function isRestatedSharedFolderNotice(row: { id: string }): boolean {
  const key = findLatestSharedFolderNoticeKey([row]);
  const state = parseSharedFolderStateKey(key);
  if (state) return state.kind !== SharedFolderStateKind.Detached;
  // The parser names no state for a local folder's key: the kind, an id and
  // the suffix of a notice without droid space.
  const [kind, id, ...rest] = key?.split(':') ?? [];
  return (
    kind === SharedFolderStateKind.Local &&
    Boolean(id) &&
    (rest.length === 0 ||
      (rest.length === 1 && rest[0] === LOCAL_FILES_ONLY_KEY_SUFFIX))
  );
}

function transcriptLine(
  transcript: FolderTranscript,
  sessionsDir: string
): string | undefined {
  switch (transcript) {
    case FolderTranscript.Published:
    case FolderTranscript.None:
      return undefined;
    case FolderTranscript.OrgOff:
      return `- Session contents sync is off for your organization, so no session transcripts are published to the space, yours included; copies already under ${sessionsDir} stopped updating when it was turned off, with no paused line. Share findings as documents or with SendMessage.`;
    case FolderTranscript.UserOff:
      return '- Cloud Sync is off for your session, so your transcript is not published to the space; a copy published earlier ends with a paused line. Share findings as documents or with SendMessage.';
    case FolderTranscript.OrchestratorOff:
      return "- Cloud Sync is off for this workstream's orchestrator, and its agents follow it, so your transcript is not published to the space; a copy published earlier ends with a paused line. Share findings as documents or with SendMessage.";
    default:
      return assertNever(transcript);
  }
}

/**
 * Where a Mission's shared folder is and how it works; it never prescribes
 * what to use it for, beyond reading its setup notes. What a shared folder
 * is comes from the system prompt of a Missions 2.0 session, so only a
 * session without that (a Task subagent of one) is told here.
 */
function describeAvailableFolder(
  spaceId: string,
  transcript: FolderTranscript,
  { root, promptDescribesFolders }: NoticeContext
): string[] {
  const { docsDir, sessionsDir } = getSpaceLayout(spaceId, root);
  const intro = `Shared File Space: this workstream's space id is ${spaceId}, written <space> in the commands below.`;
  const lines = [
    promptDescribesFolders
      ? intro
      : `${intro} Every agent in this workstream, including the orchestrator, can read and change the same documents, on every machine those agents run on; a document one agent publishes is visible to all of them.`,
    `- Documents: ${docsDir} is a read-only copy of the space's documents, shared by every session on this machine. A file's path under it is the document's path in the space. It is refreshed from the server before each of your requests and before file tools read it, so it shows other agents' latest changes.`,
    `- Setup notes: ${path.join(docsDir, SETUP_NOTES_DIRECTORY)} holds setup notes for this workstream's agents, one per file. List it before you start and read the notes that apply to your work; the directory is missing while there are none.`,
    `- To change a document, run \`droid space doc edit <space> <path> --old <text> --new <text>\`. To create one, write the content to a file outside the copy and run \`droid space doc write <space> <path> --file <file>\`. To replace a whole body, first read the document with \`droid space doc get <space> --path <path>\`, prepare the replacement from that body, and run \`droid space doc write <space> <path> --document-id <read-id> --expected-version <read-version> --file <file>\` with the id and version of that read. Never use a version from a later sync. Both edit and write update the copy after publishing. Only text edits can be automatically re-applied; conflicting whole-body writes are rejected and saved aside. Images, PDFs and ZIP archives are documents too: doc write publishes a PNG, JPEG, GIF, WEBP, PDF or ZIP (up to ${formatMiB(CONTEXT_FILE_MAX_BYTES['application/zip'])}) file to a path with the matching extension, its copy is that file, doc edit cannot change it, and the Read tool views PNG and JPEG copies up to ${formatMiB(MAX_IMAGE_SIZE_BYTES)} and PDFs up to ${formatMiB(MAX_PDF_SIZE_BYTES)}, and returns the extracted text of a larger PDF. Zip any other file, or several files, and publish the .zip instead of leaving it on your machine. To use a ZIP's files, extract it to a directory outside the copy, for example \`unzip <copy> -d <temp dir>\`.`,
    `- Transcripts: ${sessionsDir} holds read-only JSONL copies of the sessions published to the space. A session with Cloud Sync off is listed with no records, which doesn't mean it is idle or done. A copy that ends with a paused or stopped line (type \`transcript_sync\`) stopped on purpose, and that line says why. One that just stops may be on a machine that's offline or asleep; ask that agent with SendMessage.`,
    '- Never write under these directories with file tools or shell commands; local changes are not published and are overwritten by the next sync.',
  ];
  const line = transcriptLine(transcript, sessionsDir);
  return line ? [...lines, line] : lines;
}

/**
 * A local folder is a plain directory every agent of the workstream reaches
 * on the one machine they all run on, so agents use their file tools on it.
 */
function describeLocalFolder(
  {
    orchestratorSessionId,
    path: folderPath,
    droidSpace,
  }: Extract<SharedFolderState, { kind: SharedFolderStateKind.Local }>,
  { promptDescribesFolders }: NoticeContext
): string[] {
  const intro = `Shared File Space: ${folderPath}, a directory on this machine.`;
  return [
    promptDescribesFolders
      ? intro
      : `${intro} Every agent in this workstream, including the orchestrator, runs on this machine and can read and change the same files.`,
    '- Read and write it with your normal file tools and the shell; other agents see a change as soon as it is written. To change a file another agent may also be changing, use Edit, which fails instead of overwriting their change; Create replaces the whole file.',
    `- Any file type and size can go there.${droidSpace ? ` Change it directly, not through droid space, which changes spaces kept on the server. For comment threads on its documents, use droid space comment with this workstream's id, ${orchestratorSessionId}.` : ''}`,
    "- Transcripts aren't copied into it. An orchestrator's ListAgents gives each of its agents' transcript files on this machine; an agent with SendMessage can ask its orchestrator, or the session that started it, for a path. Use Grep, or Read with an offset and limit, on a large one.",
  ];
}

function describeFolderOff(
  state: Extract<SharedFolderState, { kind: SharedFolderStateKind.Off }>
): string {
  if (state.reason === SharedFolderOffReason.Refused) {
    return `Shared File Space: this workstream has none: ${state.detail ?? 'the server refused it.'} ${FOLDER_OFF_TAIL}`;
  }
  const missing = state.spaceId
    ? `so this workstream's Shared File Space (space ${state.spaceId}) is unavailable; its documents are kept on the server.`
    : 'so this workstream has none.';
  if (state.reason === SharedFolderOffReason.Compliance) {
    return `Shared File Space: ${COMPLIANCE_FOLDER_OFF}, ${missing} ${FOLDER_OFF_TAIL} You'll be told if that changes.`;
  }
  return `Shared File Space: your organization has turned off Store Shared Folders, ${missing} ${FOLDER_OFF_TAIL} ${FOLDER_OFF_MANAGER_LINE}`;
}

/** A state a notice describes itself, rather than as a detachment. */
type DescribedFolderState = Exclude<
  SharedFolderState,
  { kind: SharedFolderStateKind.Detached }
>;

/** The current state in full, for a transcript holding no earlier notice. */
function describeSharedFolderState(
  state: DescribedFolderState,
  context: NoticeContext
): string {
  switch (state.kind) {
    case SharedFolderStateKind.Available:
      return describeAvailableFolder(
        state.spaceId,
        state.transcript,
        context
      ).join('\n');
    case SharedFolderStateKind.Off:
      return describeFolderOff(state);
    case SharedFolderStateKind.Local:
      return describeLocalFolder(state, context).join('\n');
    default:
      return assertNever(state);
  }
}

function transcriptPausedReason(transcript: FolderTranscript): string {
  switch (transcript) {
    case FolderTranscript.OrgOff:
      return 'session contents sync was turned off for your organization';
    case FolderTranscript.OrchestratorOff:
      return "Cloud Sync was turned off for this workstream's orchestrator, and its agents follow it";
    default:
      return 'Cloud Sync was turned off for your session';
  }
}

/**
 * What changed since `previous`, when that reads better than the state in
 * full: the transcript starting or stopping, the folder arriving, or the
 * folder going away.
 */
function describeSharedFolderChange(
  previous: SharedFolderState,
  current: DescribedFolderState,
  context: NoticeContext
): string | undefined {
  if (current.kind === SharedFolderStateKind.Available) {
    if (
      previous.kind === SharedFolderStateKind.Available &&
      previous.spaceId === current.spaceId
    ) {
      if (current.transcript === FolderTranscript.Published) {
        return 'Transcript publishing resumed: sync is on again. Your full transcript, including what was written while sync was off, is being published to the Shared File Space.';
      }
      if (current.transcript === FolderTranscript.None) return undefined;
      // Only a published transcript can pause. One that stays unpublished
      // for another reason gets the folder in full, whose line says why.
      if (previous.transcript !== FolderTranscript.Published) return undefined;
      const copy =
        current.transcript === FolderTranscript.OrgOff
          ? "the copy there stops where sync was turned off, with no paused line, because the server takes no transcripts while your organization's sync is off"
          : 'the copy there ends with a paused line, so its readers know it stopped on purpose';
      return `Transcript publishing paused: ${transcriptPausedReason(current.transcript)}. Your transcript is no longer published to the Shared File Space; ${copy}. The space's documents still work.`;
    }
    if (previous.kind === SharedFolderStateKind.Off) {
      const byFactory = previous.reason === SharedFolderOffReason.Compliance;
      const backOn = byFactory
        ? "Factory's storage policy for your organization allows a Shared File Space again"
        : 'Your organization turned Store Shared Folders back on';
      const nowAllows = byFactory
        ? "Factory's storage policy for your organization now allows a Shared File Space"
        : 'Your organization now allows a Shared File Space';
      const leadIn =
        previous.spaceId === current.spaceId
          ? `${backOn}. Space ${current.spaceId} is available again and its local copy has been downloaded again.`
          : `${nowAllows}, so this workstream has one from now on.`;
      return [
        leadIn,
        ...describeAvailableFolder(
          current.spaceId,
          current.transcript,
          context
        ),
      ].join('\n');
    }
    return undefined;
  }
  if (
    current.kind === SharedFolderStateKind.Off &&
    (current.reason === SharedFolderOffReason.OrgSetting ||
      current.reason === SharedFolderOffReason.Compliance) &&
    current.spaceId &&
    previous.kind === SharedFolderStateKind.Available &&
    previous.spaceId === current.spaceId
  ) {
    const { spaceDir } = getSpaceLayout(current.spaceId, context.root);
    const cause =
      current.reason === SharedFolderOffReason.Compliance
        ? "Factory's storage policy for your organization no longer allows a Shared File Space"
        : 'your organization turned off Store Shared Folders';
    // Only a transcript that was being published stops; one Cloud Sync kept
    // off, or a subagent's, never was.
    const transcript =
      previous.transcript === FolderTranscript.Published
        ? ' Your transcript is no longer published.'
        : '';
    return `Shared File Space turned off: ${cause}. Space ${current.spaceId} can no longer be read or written, and its local copy under ${spaceDir} has been deleted; the documents are kept on the server.${transcript} Don't run droid space commands against it. Share findings with SendMessage until you're told the space is back.`;
  }
  return undefined;
}

/**
 * The notice to append so the model knows the shared folder's current state,
 * or undefined when the last notice in the active transcript (`previousKey`)
 * already says it. A transcript without one (a new session, or one whose
 * notices were compacted away) gets the current state in full. A folder that
 * disappears is announced once as detached.
 */
export function planSharedFolderNotice({
  current,
  previousKey,
  root,
  promptDescribesFolders,
}: {
  current: SharedFolderState | undefined;
  previousKey: string | undefined;
  root?: string;
  /** The session's system prompt says what a shared folder is. */
  promptDescribesFolders: boolean;
}): SharedFolderNotice | undefined {
  const context = { root, promptDescribesFolders };
  const previous = parseSharedFolderStateKey(previousKey);
  const next =
    current ??
    (previous?.kind === SharedFolderStateKind.Available
      ? { kind: SharedFolderStateKind.Detached, spaceId: previous.spaceId }
      : undefined);
  if (!next) return undefined;
  const key = sharedFolderStateKey(next);
  if (key === previousKey) return undefined;
  const text =
    next.kind === SharedFolderStateKind.Detached
      ? formatSpaceDetachedNotice(next.spaceId)
      : wrapInSystemReminder(
          (previous && describeSharedFolderChange(previous, next, context)) ??
            describeSharedFolderState(next, context)
        );
  return {
    key,
    // Servers refuse a message id over MESSAGE_ID_WRITE_MAX_LENGTH (128), and
    // then the reply chained to it, so the suffix leaves room for the longest key.
    messageId: `${SHARED_FOLDER_NOTICE_ID_PREFIX}${key}:${generateUUID().replace(/-/g, '').slice(0, 16)}`,
    text,
  };
}
