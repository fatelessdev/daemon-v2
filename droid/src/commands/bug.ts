import fs from 'fs';
import path from 'path';
import readline from 'readline';

import { MissionV2SessionKind } from '@factory/common/session';
import { MessageVisibility } from '@factory/droid-sdk-core/protocol/sessionV2';
import { logException, logInfo, logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { getFactoryHome } from '@factory/runtime/cli';
import { getFactoryHomeOperationalPath } from '@factory/runtime/cli/home';
import { openTranscriptForReadSync } from '@factory/runtime/session-paths';
import { readSessionStartedAt } from '@factory/runtime/session-paths/summary';
import { buildBugReportZip } from '@factory/utils/bugReport';
import { getFactoryDirName } from '@factory/utils/environment';
import { assertNever } from '@factory/utils/errors';
import { withTimeout } from '@factory/utils/function';
import { deriveMissionWorkerSessionReferences } from '@factory/utils/mission';
import { scrubSecrets } from '@factory/utils/secretScrubber';
import {
  getMissionV2SessionTagMetadata,
  getMissionV2SpaceId,
} from '@factory/utils/session';

import { getCommandSession } from '@/commands/_helpers/commandSession';
import type {
  WorkstreamBugReport,
  WorkstreamBugReportAgent,
} from '@/commands/bug/types';
import {
  SlashCommand,
  CommandContext,
  CommandResult,
  BugReportFile,
} from '@/commands/types';
import { getLogFileOverride, isAirgapEnabled } from '@/environment';
import { MessageType } from '@/hooks/enums';
import { getI18n } from '@/i18n';
import { PaneKind } from '@/panes/enums';
import { getAgentProcessHost } from '@/runtime/agent/AgentRuntimeScope';
import { getMissionFileService } from '@/services/mission/MissionFileService';
import { listMissionAgentTargets } from '@/services/mission-v2/agents';
import type { MissionAgentRosterEntry } from '@/services/mission-v2/types';
import { getSessionService } from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';
import { findPublishedTranscriptCopy } from '@/services/space-sync/layout';
import { CliTelemetryClient } from '@/utils/cliTelemetryClient';

import type { MissionV2SessionTagMetadata } from '@factory/common/session';
import type { CustomModel } from '@factory/common/settings';

const MAX_ZIP_SIZE_BYTES = 4 * 1024 * 1024; // 4 MB (leaving buffer for base64 + JSON overhead)
const COMPRESSION_RATIO_ESTIMATE = 5;
const RAW_SIZE_BUDGET = MAX_ZIP_SIZE_BYTES * COMPRESSION_RATIO_ESTIMATE;
const FALLBACK_LOG_LINES = 100;
const LOG_WINDOW_PREROLL_MS = 5 * 60 * 1000;
const LOG_SIGNAL_CONTEXT_LINES = 8;
const LOG_SESSION_COVERAGE_CONTEXT_LINES = 4;
const LOG_SCORE_THRESHOLD = 45;
const BUG_REPORT_USER_MESSAGE_FALLBACK_MAX_BYTES = 64 * 1024;
const TUI_LOG_SECTION_MAX_BYTES = 2 * 1024 * 1024;
const TUI_CLIENT_LOG_FILE_NAME = 'tui-client.log';
const NO_LOGS_IN_WINDOW_PREFIX = '[No logs found in selected time window';
const TIMESTAMP_REGEX = /\[(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)\]/;
const HIGH_SIGNAL_KEYWORDS = [
  'error',
  'exception',
  'fatal',
  'failed',
  'timeout',
  'timed out',
  'disconnect',
  'invalid',
];
const WARNING_KEYWORDS = ['warn', 'warning'];
const CONFIG_SIGNAL_KEYWORDS = [
  'byok',
  'provider',
  'model',
  'reasoning',
  'api key',
  'auth',
  'credential',
  'session settings',
  'inherit',
  'override',
  'setting',
];
const MISSION_SIGNAL_KEYWORDS = [
  'mission',
  'worker',
  'validator',
  'validation',
  'orchestrator',
  'handoff',
  'retry',
  'spawn',
];
const MISSION_ARTIFACT_FILES = [
  { name: 'state.json', trimmable: false },
  { name: 'features.json', trimmable: false },
  { name: 'model-settings.json', trimmable: false },
  { name: 'AGENTS.md', trimmable: false },
  { name: 'validation-contract.md', trimmable: false },
  { name: 'validation-state.json', trimmable: false },
  { name: 'services.yaml', trimmable: false },
  { name: 'init.sh', trimmable: false },
  { name: 'canonical-artifact-layout.json', trimmable: false },
  { name: 'progress_log.jsonl', trimmable: true },
] as const;
const WORKSTREAM_AGENTS_MANIFEST_FILE_NAME = 'workstream-agents.json';
const OPTIONAL_FILE_DROP_PRIORITIES: Record<string, number> = {
  'init.sh': 11,
  'services.yaml': 12,
  'AGENTS.md': 13,
  'validation-contract.md': 14,
  'validation-state.json': 15,
  'canonical-artifact-layout.json': 16,
  'model-settings.json': 30,
  'features.json': 40,
  'state.json': 50,
  'byok-config.json': 55,
  [WORKSTREAM_AGENTS_MANIFEST_FILE_NAME]: 58,
};

const BYOK_CONFIG_FILE_NAME = 'byok-config.json';
const REDACTED_API_KEY_PLACEHOLDER = '[REDACTED]';
const WORKSTREAM_BUG_REPORT_AGENT_LIMIT = 8;
// The agent list only widens the report, so a slow one must not hold it up.
const WORKSTREAM_ROSTER_TIMEOUT_MS = 10_000;

type BugReportSessionContext = {
  sessionId: string;
  sessionFilePath: string;
  sessionSettingsPath: string | null;
  startTime: Date;
  endTime: Date;
};

type BugReportLogSelectionContext = {
  missionId?: string;
  relatedSessionIds: string[];
};

type BugReportTimeWindow = {
  startTime: Date;
  endTime: Date;
};

type CollapsibleLogEntry = {
  line: string;
  timestamp?: string;
};

type BugReportFileDescriptor = {
  name: string;
  filePath: string;
  trimmable: boolean;
};

function parseLogTimestamp(line: string): Date | null {
  const timestampMatch = line.match(TIMESTAMP_REGEX);
  if (!timestampMatch) {
    return null;
  }

  const parsed = new Date(timestampMatch[1]);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

export function getBugReportLogPaths(): {
  droidLogPath: string;
  consoleLogPath: string;
  factorydLogPath: string;
} {
  return {
    droidLogPath: getFactoryHomeOperationalPath('logs', 'droid-log-single.log'),
    consoleLogPath: getFactoryHomeOperationalPath('logs', 'console.log'),
    factorydLogPath: getFactoryHomeOperationalPath('logs', 'factoryd.log'),
  };
}

function getMissionArtifactFileMetadata(
  missionId: string
): BugReportFileDescriptor[] {
  const missionDir = path.join(
    getFactoryHome(),
    getFactoryDirName(),
    'missions',
    missionId
  );

  return MISSION_ARTIFACT_FILES.map((file) => ({
    ...file,
    filePath: path.join(missionDir, file.name),
  }));
}

function isLowSignalHeartbeatLine(line: string): boolean {
  if (!line.includes('heartbeat')) {
    return false;
  }

  if (
    HIGH_SIGNAL_KEYWORDS.some((keyword) => line.includes(keyword)) ||
    WARNING_KEYWORDS.some((keyword) => line.includes(keyword))
  ) {
    return false;
  }

  return true;
}

function buildCollapsedRange(
  count: number,
  label: string,
  firstTimestamp?: string,
  lastTimestamp?: string
): string {
  if (firstTimestamp && lastTimestamp && firstTimestamp !== lastTimestamp) {
    return `[collapsed ${count} ${label} lines from ${firstTimestamp} to ${lastTimestamp}]`;
  }

  if (firstTimestamp) {
    return `[collapsed ${count} ${label} lines at ${firstTimestamp}]`;
  }

  return `[collapsed ${count} ${label} lines]`;
}

export function getOptionalFileDropPriority(
  fileName: string,
  sessionId: string
): number {
  if (fileName.endsWith('.settings.json')) {
    return fileName === `${sessionId}.settings.json` ? 60 : 20;
  }
  if (fileName === 'user-message.txt') return Number.MAX_SAFE_INTEGER;
  return OPTIONAL_FILE_DROP_PRIORITIES[fileName] ?? 70;
}

export function collapseLowSignalLogNoise(lines: string[]): string[] {
  const collapsed: string[] = [];
  let heartbeatGroup: CollapsibleLogEntry[] = [];
  let repeatedEntry: CollapsibleLogEntry | null = null;
  let repeatedKey: string | null = null;
  let repeatedCount = 0;
  let repeatedLastTimestamp: string | undefined;

  const flushHeartbeatGroup = () => {
    if (heartbeatGroup.length === 0) {
      return;
    }

    if (heartbeatGroup.length === 1) {
      collapsed.push(heartbeatGroup[0].line);
    } else {
      collapsed.push(
        buildCollapsedRange(
          heartbeatGroup.length,
          'heartbeat',
          heartbeatGroup[0].timestamp,
          heartbeatGroup.at(-1)?.timestamp
        )
      );
    }

    heartbeatGroup = [];
  };

  const flushRepeatedEntry = () => {
    if (!repeatedEntry) {
      return;
    }

    if (repeatedCount === 1) {
      collapsed.push(repeatedEntry.line);
    } else {
      collapsed.push(
        `${buildCollapsedRange(
          repeatedCount,
          'repeated log',
          repeatedEntry.timestamp,
          repeatedLastTimestamp ?? repeatedEntry.timestamp
        )} ${repeatedEntry.line}`
      );
    }

    repeatedEntry = null;
    repeatedKey = null;
    repeatedCount = 0;
    repeatedLastTimestamp = undefined;
  };

  for (const line of lines) {
    const timestamp = line.match(TIMESTAMP_REGEX)?.[1];
    const lineLower = line.toLowerCase();
    const currentRepeatedKey = line.replace(TIMESTAMP_REGEX, '').trim();

    if (isLowSignalHeartbeatLine(lineLower)) {
      flushRepeatedEntry();
      heartbeatGroup.push({ line, timestamp });
      continue;
    }

    flushHeartbeatGroup();

    if (repeatedEntry !== null && repeatedKey === currentRepeatedKey) {
      repeatedCount += 1;
      repeatedLastTimestamp = timestamp;
      continue;
    }

    flushRepeatedEntry();
    repeatedEntry = { line, timestamp };
    repeatedKey = currentRepeatedKey;
    repeatedCount = 1;
    repeatedLastTimestamp = timestamp;
  }

  flushHeartbeatGroup();
  flushRepeatedEntry();

  return collapsed;
}

function scoreBugReportLogLine(
  line: string,
  selectionContext: BugReportLogSelectionContext
): number {
  const lineLower = line.toLowerCase();
  let score = 0;

  if (HIGH_SIGNAL_KEYWORDS.some((keyword) => lineLower.includes(keyword))) {
    score += 100;
  }
  if (WARNING_KEYWORDS.some((keyword) => lineLower.includes(keyword))) {
    score += 40;
  }
  if (CONFIG_SIGNAL_KEYWORDS.some((keyword) => lineLower.includes(keyword))) {
    score += 55;
  }
  if (MISSION_SIGNAL_KEYWORDS.some((keyword) => lineLower.includes(keyword))) {
    score += 25;
  }
  if (selectionContext.missionId && line.includes(selectionContext.missionId)) {
    score += 70;
  }
  if (
    selectionContext.relatedSessionIds.some((sessionId) =>
      line.includes(sessionId)
    )
  ) {
    score += 65;
  }
  if (isLowSignalHeartbeatLine(lineLower)) {
    score -= 80;
  }

  return score;
}

function addRangeToSelection(
  selectedIndexes: Set<number>,
  index: number,
  radius: number,
  totalLines: number
): void {
  const start = Math.max(0, index - radius);
  const end = Math.min(totalLines - 1, index + radius);
  for (let current = start; current <= end; current += 1) {
    selectedIndexes.add(current);
  }
}

export function selectRelevantLogLines(
  lines: string[],
  selectionContext: BugReportLogSelectionContext
): string[] {
  if (lines.length === 0) {
    return [];
  }

  const normalizedLines = collapseLowSignalLogNoise(lines);
  const selectedIndexes = new Set<number>();
  const lineMatchesBySessionId = new Map<string, number[]>();

  normalizedLines.forEach((line, index) => {
    const score = scoreBugReportLogLine(line, selectionContext);
    if (score >= LOG_SCORE_THRESHOLD) {
      addRangeToSelection(
        selectedIndexes,
        index,
        LOG_SIGNAL_CONTEXT_LINES,
        normalizedLines.length
      );
    }

    for (const sessionId of selectionContext.relatedSessionIds) {
      if (!line.includes(sessionId)) {
        continue;
      }

      const existing = lineMatchesBySessionId.get(sessionId) ?? [];
      existing.push(index);
      lineMatchesBySessionId.set(sessionId, existing);
    }
  });

  for (const sessionId of selectionContext.relatedSessionIds) {
    const indexes = lineMatchesBySessionId.get(sessionId);
    if (!indexes || indexes.length === 0) {
      continue;
    }

    const hasCoverage = indexes.some((index) => selectedIndexes.has(index));
    if (hasCoverage) {
      continue;
    }

    addRangeToSelection(
      selectedIndexes,
      indexes[0],
      LOG_SESSION_COVERAGE_CONTEXT_LINES,
      normalizedLines.length
    );

    const lastIndex = indexes.at(-1);
    if (lastIndex !== undefined && lastIndex !== indexes[0]) {
      addRangeToSelection(
        selectedIndexes,
        lastIndex,
        LOG_SESSION_COVERAGE_CONTEXT_LINES,
        normalizedLines.length
      );
    }
  }

  const tailStart = Math.max(0, normalizedLines.length - FALLBACK_LOG_LINES);
  for (let index = tailStart; index < normalizedLines.length; index += 1) {
    selectedIndexes.add(index);
  }

  if (selectedIndexes.size === 0) {
    return normalizedLines.slice(-FALLBACK_LOG_LINES);
  }

  return normalizedLines.filter((_, index) => selectedIndexes.has(index));
}

async function getSessionStartTime(sessionFilePath: string): Promise<Date> {
  try {
    if (!fs.existsSync(sessionFilePath)) {
      return new Date();
    }
    return await readSessionStartedAt(sessionFilePath);
  } catch (_error) {
    // Ultimate fallback
    return new Date();
  }
}

function getSessionEndTime(sessionFilePath: string): Date {
  try {
    if (!fs.existsSync(sessionFilePath)) {
      return new Date();
    }

    const stats = fs.statSync(sessionFilePath);
    return stats.mtime || stats.ctime || new Date();
  } catch {
    return new Date();
  }
}

/**
 * The mission's orchestrator and every worker its own files name. The session
 * listing cannot answer this: it hides worker sessions.
 */
async function readMissionSessionIds(missionId: string): Promise<string[]> {
  const missionFileService = getMissionFileService(missionId);
  const [featuresFile, progressLog] = await Promise.all([
    missionFileService.readFeatures(),
    missionFileService.readProgressLog(),
  ]);
  const workers = deriveMissionWorkerSessionReferences({
    features: featuresFile?.features ?? [],
    progressLog,
    rootSessionId: missionId,
    includeFailedProgressLogWorkerSessionIds: true,
  });
  return [missionId, ...workers.map((worker) => worker.sessionId)];
}

function appendBugReportFileIfExists(
  files: BugReportFile[],
  descriptor: BugReportFileDescriptor
): void {
  if (!fs.existsSync(descriptor.filePath)) {
    return;
  }

  files.push({
    name: descriptor.name,
    content: fs.readFileSync(descriptor.filePath, 'utf-8'),
    trimmable: descriptor.trimmable,
  });
}

/**
 * Where this machine has an agent's transcript: its own session files, else
 * the copy in the workstream's Shared File Space.
 */
async function findWorkstreamAgentTranscript(
  sessionId: string,
  spaceId: string | undefined
): Promise<WorkstreamBugReportAgent['transcript']> {
  try {
    const sessionService = getSessionService();
    const local = await sessionService.getVisibleSessionFiles(sessionId);
    if (local) {
      return {
        source: 'local',
        filePath: local.sessionFilePath,
        settingsPath: local.sessionSettingsPath,
      };
    }
    // A local transcript the active organization may not see stays out, even
    // when the space holds a copy of it.
    if (sessionService.getSessionTranscriptPath(sessionId)) {
      return {
        source: null,
        unavailableReason: 'local_transcript_not_visible',
      };
    }
    const copy = findPublishedTranscriptCopy(spaceId, sessionId);
    if (!copy)
      return { source: null, unavailableReason: 'not_on_this_machine' };
    // The space lists a session with Cloud Sync off with no records.
    if (fs.statSync(copy).size === 0) {
      return { source: null, unavailableReason: 'shared_copy_empty' };
    }
    return { source: 'shared_file_space', filePath: copy, settingsPath: null };
  } catch (error) {
    logWarn('[bug] Failed to find a workstream agent transcript', {
      cause: error,
    });
    return { source: null, unavailableReason: 'unreadable' };
  }
}

/**
 * The workstream's most recently active agents, newest first, each with where
 * this machine has its transcript: its own session files, else the copy in
 * the workstream's Shared File Space. Agents on other machines with neither
 * are kept with the reason, so the report says whom it leaves out.
 */
async function readWorkstreamBugReport(
  identity: MissionV2SessionTagMetadata,
  spaceId: string | undefined
): Promise<WorkstreamBugReport> {
  let roster: MissionAgentRosterEntry[];
  try {
    // A partial list would pass for the most recent agents, so a listing
    // that fails is reported as unread instead.
    roster = await withTimeout(
      listMissionAgentTargets(identity, { requireCompleteRoster: true }),
      WORKSTREAM_ROSTER_TIMEOUT_MS
    );
  } catch (error) {
    logWarn('[bug] Failed to list workstream agents', { cause: error });
    return {
      orchestratorSessionId: identity.missionId,
      totalAgents: null,
      agents: [],
    };
  }
  const lastActivityAt = (agent: MissionAgentRosterEntry) =>
    agent.updatedAt ?? agent.createdAt;
  const members = [
    ...new Map(
      roster
        .filter((agent) => agent.sessionId !== identity.missionId)
        .map((agent) => [agent.sessionId, agent])
    ).values(),
  ];
  const recent = members
    .sort(
      (left, right) =>
        (lastActivityAt(right) ?? 0) - (lastActivityAt(left) ?? 0)
    )
    .slice(0, WORKSTREAM_BUG_REPORT_AGENT_LIMIT);
  const agents = await Promise.all(
    recent.map(async (agent): Promise<WorkstreamBugReportAgent> => ({
      sessionId: agent.sessionId,
      lastActivityAt: lastActivityAt(agent),
      archived: agent.archived !== undefined,
      transcript: await findWorkstreamAgentTranscript(agent.sessionId, spaceId),
    }))
  );
  return {
    orchestratorSessionId: identity.missionId,
    totalAgents: members.length,
    agents,
  };
}

/**
 * The last `maxBytes` of a transcript, from its first whole line. Several
 * agents' transcripts are read for one report, so none is read whole.
 */
function readTranscriptTail(filePath: string, maxBytes: number): string {
  const fd = openTranscriptForReadSync(filePath);
  try {
    const { size } = fs.fstatSync(fd);
    const start = Math.max(0, size - maxBytes);
    const buffer = Buffer.alloc(size - start);
    const read = fs.readSync(fd, buffer, 0, buffer.length, start);
    const text = buffer.subarray(0, read).toString('utf-8');
    if (start === 0) return text;
    const firstLineEnd = text.indexOf('\n');
    return firstLineEnd === -1 ? '' : text.slice(firstLineEnd + 1);
  } finally {
    fs.closeSync(fd);
  }
}

export async function getBugReportRelatedSessions(
  sessionId: string,
  sessionFilePath: string,
  sessionSettingsPath: string | null,
  missionId: string | undefined
): Promise<{
  missionId?: string;
  relatedSessions: BugReportSessionContext[];
  workstream?: WorkstreamBugReport;
}> {
  const sessionService = getSessionService();
  const relatedSessionPaths = new Map<
    string,
    { sessionFilePath: string; sessionSettingsPath: string | null }
  >([[sessionId, { sessionFilePath, sessionSettingsPath }]]);

  // Related sessions only widen the report; failing to find them must not
  // stop it.
  if (missionId) {
    try {
      for (const relatedSessionId of await readMissionSessionIds(missionId)) {
        if (relatedSessionPaths.has(relatedSessionId)) {
          continue;
        }
        const files =
          await sessionService.getVisibleSessionFiles(relatedSessionId);
        if (files) {
          relatedSessionPaths.set(relatedSessionId, files);
        }
      }
    } catch (error) {
      logWarn('[bug] Failed to resolve related mission sessions', {
        cause: error,
      });
    }
  }

  let workstream: WorkstreamBugReport | undefined;
  try {
    const tags = sessionService.getSessionTags(sessionId);
    const identity = getMissionV2SessionTagMetadata(tags);
    // An agent's report stays its own: its orchestrator may run elsewhere,
    // and the orchestrator's report is the one that covers the workstream.
    if (identity?.kind === MissionV2SessionKind.Orchestrator) {
      workstream = await readWorkstreamBugReport(
        identity,
        getMissionV2SpaceId(tags)
      );
    }
  } catch (error) {
    logWarn('[bug] Failed to resolve workstream agent sessions', {
      cause: error,
    });
  }

  const relatedSessions = await Promise.all(
    Array.from(relatedSessionPaths.entries()).map(
      async ([relatedSessionId, paths]) => ({
        sessionId: relatedSessionId,
        sessionFilePath: paths.sessionFilePath,
        sessionSettingsPath: paths.sessionSettingsPath,
        startTime: await getSessionStartTime(paths.sessionFilePath),
        endTime: getSessionEndTime(paths.sessionFilePath),
      })
    )
  );

  return { missionId, relatedSessions, workstream };
}

function getBugReportTimeWindow(
  relatedSessions: BugReportSessionContext[]
): BugReportTimeWindow {
  const startTimeMs = Math.min(
    ...relatedSessions.map((session) => session.startTime.getTime())
  );
  const endTimeMs = Math.max(
    ...relatedSessions.map((session) => session.endTime.getTime())
  );

  return {
    startTime: new Date(startTimeMs - LOG_WINDOW_PREROLL_MS),
    endTime: new Date(endTimeMs),
  };
}

/**
 * Filter log file by a mission/session time window and keep the highest-signal
 * slices, plus a compact recent tail.
 * Only reads the tail of the file (up to RAW_SIZE_BUDGET bytes) to bound
 * memory usage regardless of total file size.
 */
async function filterLogsByTimeWindow(
  logFilePath: string,
  timeWindow: BugReportTimeWindow,
  selectionContext: BugReportLogSelectionContext
): Promise<string | null> {
  try {
    if (!fs.existsSync(logFilePath)) {
      return null;
    }

    const filteredLines: string[] = [];
    let shouldIncludeUntimestampedLine = false;

    // Only read the tail of large files to cap memory usage
    const fileSize = fs.statSync(logFilePath).size;
    const start = Math.max(0, fileSize - RAW_SIZE_BUDGET);
    const fileStream = fs.createReadStream(logFilePath, {
      encoding: 'utf-8',
      start,
      end: fileSize - 1,
    });
    const rl = readline.createInterface({
      input: fileStream,
      crlfDelay: Infinity,
    });

    let isFirstLine = start > 0;
    try {
      for await (const line of rl) {
        // Skip the first line when reading from an offset -- it's likely a partial line
        if (isFirstLine) {
          isFirstLine = false;
          continue;
        }

        if (!line.trim()) {
          continue;
        }

        const logTime = parseLogTimestamp(line);
        if (logTime) {
          shouldIncludeUntimestampedLine =
            logTime >= timeWindow.startTime && logTime <= timeWindow.endTime;

          if (shouldIncludeUntimestampedLine) {
            filteredLines.push(line);
          }
        } else if (shouldIncludeUntimestampedLine) {
          filteredLines.push(line);
        }
      }
    } finally {
      rl.close();
      fileStream.destroy();
    }

    if (filteredLines.length === 0) {
      return `${NO_LOGS_IN_WINDOW_PREFIX} (${timeWindow.startTime.toISOString()} to ${timeWindow.endTime.toISOString()})]`;
    }

    const selectedLines = selectRelevantLogLines(
      filteredLines,
      selectionContext
    );

    if (selectedLines.length === 0) {
      return null;
    }

    return selectedLines.join('\n');
  } catch (_error) {
    return null;
  }
}

/**
 * Trim content to fit within maxBytes by keeping the tail (most recent lines).
 */
export function trimToTail(content: string, maxBytes: number): string {
  const contentBytes = Buffer.byteLength(content, 'utf-8');
  if (contentBytes <= maxBytes) return content;

  const lines = content.split('\n');
  const keptLines: string[] = [];
  let currentBytes = 0;
  // Reserve space for the marker line
  const markerReserve = 80;
  const availableBytes = Math.max(0, maxBytes - markerReserve);

  for (let i = lines.length - 1; i >= 0; i--) {
    const lineBytes = Buffer.byteLength(`${lines[i]}\n`, 'utf-8');
    if (currentBytes + lineBytes > availableBytes) break;
    keptLines.unshift(lines[i]);
    currentBytes += lineBytes;
  }

  const trimmedLineCount = lines.length - keptLines.length;
  if (trimmedLineCount === 0) return content;

  return `[TRIMMED: removed ${trimmedLineCount} lines to fit size limit]\n${keptLines.join('\n')}`;
}

export function getBudgetRatio(
  fileName: string,
  includesSessionFile: boolean
): number {
  if (includesSessionFile) {
    if (fileName === 'droid-log.log' || fileName === 'factoryd.log') {
      return 0.5;
    }
    if (fileName === 'console.log') return 0.2;
    return 0.3; // session jsonl
  }
  if (fileName === 'droid-log.log' || fileName === 'factoryd.log') {
    return 0.8;
  }
  return 0.2; // console.log
}

function isSessionTranscriptFile(fileName: string): boolean {
  return fileName.endsWith('.jsonl') && fileName !== 'progress_log.jsonl';
}

function trimFilesToShares(files: BugReportFile[], budgetBytes: number): void {
  let reservedBytes = 0;
  for (const file of files) {
    if (!file.trimmable) {
      reservedBytes += Buffer.byteLength(file.content, 'utf-8');
    }
  }

  const trimmableBudget = Math.max(0, budgetBytes - reservedBytes);
  const trimmableFiles = files.filter((f) => f.trimmable);
  if (trimmableFiles.length === 0) return;

  const includesSessionFile = trimmableFiles.some((f) =>
    isSessionTranscriptFile(f.name)
  );
  const ratioOf = (name: string) => getBudgetRatio(name, includesSessionFile);
  const totalWeight = trimmableFiles.reduce(
    (sum, file) => sum + ratioOf(file.name),
    0
  );

  // First pass: calculate initial allocations and reclaim unused budget
  const allocations = new Map<string, number>();
  let totalUnusedBudget = 0;
  let totalRatioOfOversize = 0;

  for (const file of trimmableFiles) {
    const ratio = ratioOf(file.name);
    const allocation =
      totalWeight > 0 ? (trimmableBudget * ratio) / totalWeight : 0;
    const fileSize = Buffer.byteLength(file.content, 'utf-8');

    if (fileSize <= allocation) {
      allocations.set(file.name, fileSize);
      totalUnusedBudget += allocation - fileSize;
    } else {
      allocations.set(file.name, allocation);
      totalRatioOfOversize += ratio;
    }
  }

  // Second pass: redistribute unused budget proportionally to oversize files
  if (totalUnusedBudget > 0 && totalRatioOfOversize > 0) {
    for (const file of trimmableFiles) {
      const fileSize = Buffer.byteLength(file.content, 'utf-8');
      const currentAllocation = allocations.get(file.name) ?? 0;
      if (fileSize > currentAllocation) {
        const ratio = ratioOf(file.name);
        const extraBudget = totalUnusedBudget * (ratio / totalRatioOfOversize);
        allocations.set(file.name, currentAllocation + extraBudget);
      }
    }
  }

  // Apply trimming
  for (const file of trimmableFiles) {
    const maxBytes = allocations.get(file.name) ?? 0;
    const originalSize = Buffer.byteLength(file.content, 'utf-8');
    if (originalSize > maxBytes) {
      file.content = trimToTail(file.content, maxBytes);
      logInfo('[bug] Trimmed file to fit budget', {
        name: file.name,
        limit: maxBytes,
        originalSize,
        finalSize: Buffer.byteLength(file.content, 'utf-8'),
      });
    }
  }
}

/**
 * Trim trimmable files to fit within the given raw byte budget.
 * Budget weights are normalized across the trimmable files present.
 * Unused budget from small files redistributes proportionally.
 * Other sessions' transcripts (a workstream's agents) share only what the
 * reported session's files leave, so those keep the shares of a report
 * without them.
 */
export function trimFilesToBudget(
  files: BugReportFile[],
  budgetBytes: number,
  sessionId: string
): void {
  const others = files.filter(
    (file) =>
      file.trimmable &&
      isSessionTranscriptFile(file.name) &&
      file.name !== `${sessionId}.jsonl`
  );
  if (others.length === 0) {
    trimFilesToShares(files, budgetBytes);
    return;
  }
  const own = files.filter((file) => !others.includes(file));
  trimFilesToShares(own, budgetBytes);
  const usedBytes = own.reduce(
    (sum, file) => sum + Buffer.byteLength(file.content, 'utf-8'),
    0
  );
  trimFilesToShares(others, Math.max(0, budgetBytes - usedBytes));
}

/**
 * Scrub secrets from all bug report files except user-message.txt.
 * Settings files are always small so scrubbing is safe; trimmable files
 * should be trimmed first to avoid running expensive regex on huge content.
 */
export function scrubFilesContent(files: BugReportFile[]): void {
  for (const file of files) {
    if (file.name !== 'user-message.txt') {
      file.content = scrubSecrets(file.content);
    }
  }
}

/**
 * Build the JSON content for the BYOK config file included in bug reports.
 * Uses the fully resolved custom models from the settings hierarchy (org,
 * runtime, folder, project, user) so the config reflects exactly what the
 * CLI uses at runtime, even when multiple levels contribute entries.
 *
 * `apiKey` and every `extraHeaders` value are redacted; header names and every
 * other BYOK field are preserved because they're useful for debugging
 * configuration issues. Header values are redacted structurally because
 * resolved models carry expanded `${VAR}` credentials (gateway bearer
 * tokens, cookies) that scrubSecrets() does not recognize. `extraArgs` may
 * still contain user-provided secrets; those are cleaned up by the downstream
 * scrubSecrets() pass on all bug report files.
 */
export function buildRedactedByokConfigContent(
  customModels: CustomModel[] | undefined
): string | null {
  if (!customModels || customModels.length === 0) {
    return null;
  }

  const redactedModels = customModels.map((model) => ({
    ...model,
    apiKey: REDACTED_API_KEY_PLACEHOLDER,
    ...(model.extraHeaders && {
      extraHeaders: Object.fromEntries(
        Object.keys(model.extraHeaders).map((name) => [
          name,
          REDACTED_API_KEY_PLACEHOLDER,
        ])
      ),
    }),
  }));

  return JSON.stringify({ customModels: redactedModels }, null, 2);
}

/**
 * The agents of a workstream orchestrator's report, newest first: where each
 * one's transcript was found, or why it was not. Which files made it into the
 * report is its file list, since size limits can drop them after this is
 * written. Session ids only; titles are user content.
 */
function buildWorkstreamAgentsManifest(
  workstream: WorkstreamBugReport,
  includesTranscripts: boolean,
  unreadable: ReadonlySet<string>
): string {
  return JSON.stringify(
    {
      orchestratorSessionId: workstream.orchestratorSessionId,
      agentLimit: WORKSTREAM_BUG_REPORT_AGENT_LIMIT,
      totalAgents: workstream.totalAgents,
      includesTranscripts,
      ...(workstream.totalAgents === null && {
        note: 'The agent list could not be read, so no agent is included.',
      }),
      agents: workstream.agents.map(
        ({ sessionId, lastActivityAt, archived, transcript }) => ({
          sessionId,
          lastActivityAt:
            lastActivityAt === null
              ? null
              : new Date(lastActivityAt).toISOString(),
          archived,
          ...(unreadable.has(sessionId)
            ? { transcriptSource: null, unavailableReason: 'unreadable' }
            : {
                transcriptSource: transcript.source,
                ...(transcript.source === null && {
                  unavailableReason: transcript.unavailableReason,
                }),
              }),
        })
      ),
    },
    null,
    2
  );
}

/**
 * Collect all bug report file contents into a structured list.
 * Returns raw (unscrubbed) content for trimmable files -- callers must
 * trim first, then call scrubFilesContent() before zipping.
 */
function collectBugReportFiles(
  sessionId: string,
  sessionFilePath: string,
  sessionSettingsPath: string | null,
  filteredDroidLogs: string | null,
  filteredFactorydLogs: string | null,
  filteredConsoleLogs: string | null,
  userComment: string | undefined,
  isInternalOrg: boolean | undefined,
  clientLogs?: string,
  relatedSessions?: BugReportSessionContext[],
  missionId?: string,
  customModels?: CustomModel[],
  tuiLogs?: string,
  workstream?: WorkstreamBugReport
): BugReportFile[] {
  const files: BugReportFile[] = [];

  if (userComment?.trim()) {
    files.push({
      name: 'user-message.txt',
      content: userComment,
      trimmable: false,
    });
  }

  const sessionSettingsFiles = new Map<string, string>();
  if (sessionSettingsPath) {
    sessionSettingsFiles.set(sessionId, sessionSettingsPath);
  }
  for (const relatedSession of relatedSessions ?? []) {
    if (relatedSession.sessionSettingsPath) {
      sessionSettingsFiles.set(
        relatedSession.sessionId,
        relatedSession.sessionSettingsPath
      );
    }
  }

  for (const [settingsSessionId, settingsPath] of sessionSettingsFiles) {
    appendBugReportFileIfExists(files, {
      name: `${settingsSessionId}.settings.json`,
      filePath: settingsPath,
      trimmable: false,
    });
  }
  // Another session's files are optional: one that can't be read is left out.
  for (const { sessionId: agentId, transcript } of workstream?.agents ?? []) {
    if (transcript.source === null || !transcript.settingsPath) continue;
    if (sessionSettingsFiles.has(agentId)) continue;
    try {
      appendBugReportFileIfExists(files, {
        name: `${agentId}.settings.json`,
        filePath: transcript.settingsPath,
        trimmable: false,
      });
    } catch (error) {
      logWarn('[bug] Failed to read a workstream agent settings file', {
        cause: error,
      });
    }
  }

  const byokConfigContent = buildRedactedByokConfigContent(customModels);
  if (byokConfigContent) {
    files.push({
      name: BYOK_CONFIG_FILE_NAME,
      content: byokConfigContent,
      trimmable: false,
    });
  }

  const includeSessionFile =
    process.env.FACTORY_ENV === 'development' || isInternalOrg === true;

  if (includeSessionFile && fs.existsSync(sessionFilePath)) {
    appendBugReportFileIfExists(files, {
      name: `${sessionId}.jsonl`,
      filePath: sessionFilePath,
      trimmable: true,
    });
  }

  if (workstream) {
    const readable = workstream.agents.filter(
      (agent) => agent.transcript.source !== null
    );
    // The agents' transcripts share at most the whole budget, so reading more
    // than their split of it only to trim it away is wasted memory.
    const tailBytes = Math.ceil(RAW_SIZE_BUDGET / readable.length);
    const unreadable = new Set<string>();
    for (const { sessionId: agentId, transcript } of readable) {
      if (!includeSessionFile || transcript.source === null) continue;
      try {
        files.push({
          name: `${agentId}.jsonl`,
          content: readTranscriptTail(transcript.filePath, tailBytes),
          trimmable: true,
        });
      } catch (error) {
        unreadable.add(agentId);
        logWarn('[bug] Failed to read a workstream agent transcript', {
          cause: error,
        });
      }
    }
    files.push({
      name: WORKSTREAM_AGENTS_MANIFEST_FILE_NAME,
      content: buildWorkstreamAgentsManifest(
        workstream,
        includeSessionFile,
        unreadable
      ),
      trimmable: false,
    });
  }

  if (missionId) {
    for (const missionFile of getMissionArtifactFileMetadata(missionId)) {
      appendBugReportFileIfExists(files, missionFile);
    }
  }

  if (filteredDroidLogs) {
    files.push({
      name: 'droid-log.log',
      content: filteredDroidLogs,
      trimmable: true,
    });
  }

  if (filteredFactorydLogs) {
    files.push({
      name: 'factoryd.log',
      content: filteredFactorydLogs,
      trimmable: true,
    });
  }

  if (filteredConsoleLogs) {
    files.push({
      name: 'console.log',
      content: filteredConsoleLogs,
      trimmable: true,
    });
  }

  if (clientLogs?.trim()) {
    files.push({
      name: 'browser-console.log',
      content: clientLogs,
      trimmable: true,
    });
  }

  if (tuiLogs?.trim()) {
    files.push({
      name: TUI_CLIENT_LOG_FILE_NAME,
      content: tuiLogs,
      trimmable: true,
    });
  }

  // Best-effort: include desktop startup logs if readable (small file, max 20 entries)
  try {
    const factoryHome = getFactoryHome();
    const desktopStartupsPath = path.join(
      factoryHome,
      getFactoryDirName(),
      'logs',
      'desktop-startups.log'
    );
    if (fs.existsSync(desktopStartupsPath)) {
      const startupContent = fs.readFileSync(desktopStartupsPath, 'utf-8');
      if (startupContent.trim()) {
        files.push({
          name: 'desktop-startups.log',
          content: startupContent,
          trimmable: false,
        });
      }
    }
  } catch {
    // Non-fatal: skip desktop startup logs if unreadable
  }

  return files;
}

/**
 * Build a zip buffer from a list of files.
 */
async function buildZipFromFiles(files: BugReportFile[]): Promise<Buffer> {
  // The compiled binary bundles only its entrypoint, so there is no zip
  // worker module for it to load.
  const zipData = await buildBugReportZip(files, { onCallingThread: true });
  return Buffer.from(zipData.buffer, zipData.byteOffset, zipData.byteLength);
}

async function ensureZipWithinLimit(
  files: BugReportFile[],
  sessionId: string
): Promise<Buffer> {
  let candidateFiles = [...files];
  let zipBuffer = await buildZipFromFiles(candidateFiles);

  if (zipBuffer.length <= MAX_ZIP_SIZE_BYTES) {
    return zipBuffer;
  }

  const droppableFiles = [...candidateFiles]
    .filter((file) => file.name !== 'user-message.txt')
    .sort(
      (left, right) =>
        getOptionalFileDropPriority(left.name, sessionId) -
        getOptionalFileDropPriority(right.name, sessionId)
    );

  for (const fileToDrop of droppableFiles) {
    candidateFiles = candidateFiles.filter((file) => file !== fileToDrop);
    logWarn('[bug] Zip still exceeds limit, dropping optional file', {
      name: fileToDrop.name,
      size: zipBuffer.length,
    });

    zipBuffer = await buildZipFromFiles(candidateFiles);
    if (zipBuffer.length <= MAX_ZIP_SIZE_BYTES) {
      return zipBuffer;
    }
  }

  const userMessageFile = files.find(
    (file) => file.name === 'user-message.txt'
  );
  if (userMessageFile) {
    zipBuffer = await buildZipFromFiles([
      {
        ...userMessageFile,
        content: trimToTail(
          userMessageFile.content,
          BUG_REPORT_USER_MESSAGE_FALLBACK_MAX_BYTES
        ),
      },
    ]);
  }

  return zipBuffer;
}

/**
 * Create a zip buffer from bug report files, trimming content if needed to stay within size limits.
 * Order: collect raw -> trim to budget -> scrub secrets -> zip.
 * This ensures scrubSecrets() never processes more than ~20MB of content.
 */
export async function createZipBuffer(
  sessionId: string,
  sessionFilePath: string,
  sessionSettingsPath: string | null,
  droidLogPath: string,
  consoleLogPath: string,
  factorydLogPath?: string,
  userComment?: string,
  isInternalOrg?: boolean,
  clientLogs?: string,
  relatedSessions?: BugReportSessionContext[],
  missionId?: string,
  tuiLogs?: string,
  workstream?: WorkstreamBugReport
): Promise<Buffer> {
  const effectiveRelatedSessions =
    relatedSessions && relatedSessions.length > 0
      ? relatedSessions
      : [
          {
            sessionId,
            sessionFilePath,
            sessionSettingsPath,
            startTime: await getSessionStartTime(sessionFilePath),
            endTime: getSessionEndTime(sessionFilePath),
          },
        ];
  const timeWindow = getBugReportTimeWindow(effectiveRelatedSessions);
  // Workstream agents are left out of log selection: their lines would
  // crowd the reported session's diagnostics out of the logs' budget.
  const selectionContext: BugReportLogSelectionContext = {
    missionId,
    relatedSessionIds: effectiveRelatedSessions.map(
      (relatedSession) => relatedSession.sessionId
    ),
  };

  const [filteredDroidLogs, filteredConsoleLogs, filteredFactorydLogs] =
    await Promise.all([
      filterLogsByTimeWindow(droidLogPath, timeWindow, selectionContext),
      filterLogsByTimeWindow(consoleLogPath, timeWindow, selectionContext),
      factorydLogPath
        ? filterLogsByTimeWindow(factorydLogPath, timeWindow, selectionContext)
        : Promise.resolve(null),
    ]);

  // Capture the fully-resolved BYOK config (after merging across org,
  // runtime, folder, project, and user hierarchy levels) so the bug report
  // reflects the models Droid actually loaded. Failures here are non-fatal.
  let customModels: CustomModel[] | undefined;
  try {
    customModels = getSettingsService().getCustomModels();
  } catch (error) {
    logWarn('[bug] Failed to resolve BYOK custom models for bug report', {
      cause: error,
    });
  }

  const files = collectBugReportFiles(
    sessionId,
    sessionFilePath,
    sessionSettingsPath,
    filteredDroidLogs,
    filteredFactorydLogs,
    filteredConsoleLogs,
    userComment,
    isInternalOrg,
    clientLogs,
    effectiveRelatedSessions,
    missionId,
    customModels,
    tuiLogs,
    workstream
  );

  // Trim first (cheap) so scrubSecrets never processes huge content
  trimFilesToBudget(files, RAW_SIZE_BUDGET, sessionId);

  // Scrub secrets only on already-trimmed content
  scrubFilesContent(files);

  let zipBuffer = await buildZipFromFiles(files);

  // Safety net: if zip still exceeds limit, trim more aggressively
  if (zipBuffer.length > MAX_ZIP_SIZE_BYTES) {
    logWarn(
      '[bug] Zip exceeds limit after initial trim, retrying with halved budget',
      { size: zipBuffer.length }
    );
    trimFilesToBudget(files, RAW_SIZE_BUDGET / 2, sessionId);
    zipBuffer = await buildZipFromFiles(files);
  }

  // Last resort: drop all trimmable files, send only essential metadata
  if (zipBuffer.length > MAX_ZIP_SIZE_BYTES) {
    logWarn('[bug] Zip still exceeds limit, dropping trimmable files', {
      size: zipBuffer.length,
    });
    const essentialFiles = files.filter((f) => !f.trimmable);
    zipBuffer = await ensureZipWithinLimit(essentialFiles, sessionId);
  }

  if (zipBuffer.length > MAX_ZIP_SIZE_BYTES) {
    throw new MetaError('Bug report data is too large after reduction', {
      value: {
        sizeBytes: zipBuffer.length,
        maxSizeBytes: MAX_ZIP_SIZE_BYTES,
      },
    });
  }

  return zipBuffer;
}

/**
 * Collect this TUI's own logs for a report on a session that runs on another
 * machine, whose daemon only reads that machine's logs. Keeps the
 * high-signal slices since this process started, capped and scrubbed before
 * they leave the machine. Never throws: a report without them still helps.
 */
export async function collectTuiClientLogs(
  sessionId: string
): Promise<string | undefined> {
  try {
    const { droidLogPath: defaultDroidLogPath, consoleLogPath } =
      getBugReportLogPaths();
    const logFileOverride = getLogFileOverride();
    const droidLogPath = logFileOverride
      ? path.resolve(logFileOverride)
      : defaultDroidLogPath;
    const now = Date.now();
    const timeWindow: BugReportTimeWindow = {
      startTime: new Date(
        now - getAgentProcessHost().uptimeMs() - LOG_WINDOW_PREROLL_MS
      ),
      endTime: new Date(now),
    };
    const selectionContext: BugReportLogSelectionContext = {
      relatedSessionIds: [sessionId],
    };
    const sections = await Promise.all(
      [droidLogPath, consoleLogPath].map(async (logPath) => {
        const content = await filterLogsByTimeWindow(
          logPath,
          timeWindow,
          selectionContext
        );
        return content && !content.startsWith(NO_LOGS_IN_WINDOW_PREFIX)
          ? `=== ${path.basename(logPath)} ===\n${trimToTail(content, TUI_LOG_SECTION_MAX_BYTES)}`
          : null;
      })
    );
    const present = sections.filter((section) => section !== null);
    return present.length > 0 ? scrubSecrets(present.join('\n\n')) : undefined;
  } catch (error) {
    logWarn('[bug] Failed to collect TUI logs for remote bug report', {
      cause: error,
    });
    return undefined;
  }
}

/** The receipt states the BugPane renders, one InfoPane row per line. */
type BugPaneState =
  | { status: 'pending' }
  | { status: 'success'; bugReportId: string }
  | { status: 'failure' }
  | { status: 'airgapBlocked' }
  | { status: 'noActiveSession' }
  | { status: 'sessionFileNotFound' };

/**
 * Pure builder for the BugPane body. The comment path opens the pane on
 * `pending`, then re-opens the same kind with the terminal state, which updates
 * the pane's payload in place (a same-kind reopen swaps the body, not the pane).
 */
export function buildBugLines(state: BugPaneState): string[] {
  const t = getI18n().t;
  switch (state.status) {
    case 'pending':
      return [t('commands:slashMessages.creatingBugReport')];
    case 'success':
      // The success string is multi-line (id + guidance); split so each line
      // renders as its own InfoPane row.
      return t('commands:slashMessages.bugReportSuccess', {
        id: state.bugReportId,
      }).split('\n');
    case 'failure':
      return [t('commands:slashMessages.bugReportFailed')];
    case 'airgapBlocked':
      return [t('commands:slashMessages.bugReportAirgapBlocked')];
    case 'noActiveSession':
      return [t('commands:slashMessages.noActiveSession')];
    case 'sessionFileNotFound':
      return [t('commands:slashMessages.sessionFileNotFound')];
    default:
      return assertNever(state);
  }
}

// eslint-disable-next-line factory/constants-file-organization
export const bugCommand: SlashCommand = {
  name: 'bug',
  description:
    'Create a bug report by uploading session data and logs to Factory',

  execute: async (
    args: string[],
    context: CommandContext,
    rawArgs?: string
  ): Promise<CommandResult> => {
    const { addEphemeralSystemMessage, openPane, submitBugReport } = context;

    // Swap the pending Bug pane's body in place for a terminal outcome, but only
    // while our pane is still the one on screen. These outcomes land after an
    // await, by which point the user may have dismissed the pane (Esc) or a
    // reserved surface may have preempted it; without this guard the late
    // completion would resurrect a pane the user already moved on from. When the
    // host cannot report pane identity, preserve the prior always-reopen path.
    const swapBugPaneIfActive = (state: BugPaneState): void => {
      if (context.isPaneActive && !context.isPaneActive(PaneKind.Bug)) {
        return;
      }
      openPane?.(PaneKind.Bug, { lines: buildBugLines(state) });
    };

    // Record a successful submit in both success paths (daemon + local): swap
    // the pane body and also emit the ID as a persistent transcript line so the
    // user can still grab it after the pane is dismissed or preempted.
    const emitBugReportSuccess = (bugReportId: string): void => {
      swapBugPaneIfActive({ status: 'success', bugReportId });
      addEphemeralSystemMessage(
        getI18n().t('commands:slashMessages.bugReportSubmitted', {
          id: bugReportId,
        }),
        {
          messageType: MessageType.SystemNotification,
          visibility: MessageVisibility.UserOnly,
        }
      );
    };

    // Prefer rawArgs to avoid shell-quote operator stringification
    const comment = (rawArgs ?? args.join(' ')).trim();
    if (!comment) {
      return {
        handled: true,
        shouldRunAgent: false,
        insertText: '/bug ',
      };
    }

    // Airgap Mode: bug reports upload session data to the Factory backend,
    // which is unreachable by policy. Refuse by name up front instead of
    // collecting logs for an upload the airgap fetch gate must reject.
    if (isAirgapEnabled()) {
      openPane?.(PaneKind.Bug, {
        lines: buildBugLines({ status: 'airgapBlocked' }),
      });
      return { handled: true, shouldRunAgent: false };
    }

    try {
      // Check for active session first (needed by both daemon and local paths)
      const session = getCommandSession(context);
      const currentSessionId = session.sessionId;

      if (!currentSessionId) {
        openPane?.(PaneKind.Bug, {
          lines: buildBugLines({ status: 'noActiveSession' }),
        });
        return { handled: true, shouldRunAgent: false };
      }

      // Open the receipt pane immediately with the pending state; each terminal
      // outcome below re-opens the same kind to swap in the result body.
      openPane?.(PaneKind.Bug, {
        lines: buildBugLines({ status: 'pending' }),
      });

      // In daemon mode, delegate to the daemon via stream-jsonrpc.
      // If the daemon call fails (disconnected, IPC unavailable, request
      // errors) fall back to running the local bug-report submit path so the
      // user still gets a report instead of a generic failure.
      let daemonFailed = false;
      if (submitBugReport) {
        try {
          await CliTelemetryClient.getInstance().forceFlush();
        } catch (flushError) {
          logException(
            flushError,
            '[bug] Failed to flush logs before JSONRPC request'
          );
        }

        try {
          // A remote droid's daemon only reads that machine's logs, so this
          // TUI sends its own. A local daemon already reads the same files.
          const tuiLogs = context.remoteDroid
            ? await collectTuiClientLogs(currentSessionId)
            : undefined;
          const result = await submitBugReport(comment, tuiLogs);

          emitBugReportSuccess(result.bugReportId);

          return { handled: true, shouldRunAgent: false };
        } catch (daemonError) {
          daemonFailed = true;
          logException(
            daemonError,
            '[bug] Daemon submit failed, falling back to local submit'
          );
        }
      }

      // Local submit path -- either no daemon adapter is wired, or the
      // daemon path failed above. The shared submitBugReport helper handles
      // log flushing, zipping, and uploading. It reads only a transcript this
      // client keeps; reporting the main chat's in place of another session's
      // would report the wrong session.
      const sessionFilePath = session.getTranscriptPath();
      if (sessionFilePath === undefined) {
        openPane?.(PaneKind.Bug, {
          lines: buildBugLines({ status: 'failure' }),
        });
        return { handled: true, shouldRunAgent: false };
      }
      if (!sessionFilePath) {
        openPane?.(PaneKind.Bug, {
          lines: buildBugLines({ status: 'sessionFileNotFound' }),
        });
        return { handled: true, shouldRunAgent: false };
      }

      // Dynamic import avoids a module-load-time circular dependency with
      // submitBugReport.ts (which imports helpers from this file).
      const { submitBugReport: localSubmitBugReport } =
        await import('@/commands/bug/submitBugReport');
      const result = await localSubmitBugReport(comment);

      if (daemonFailed) {
        logInfo('[bug] Local fallback succeeded', {
          bugReportId: result.bugReportId,
        });
      }

      emitBugReportSuccess(result.bugReportId);

      return { handled: true, shouldRunAgent: false };
    } catch (error) {
      logException(error, '[bug] Failed to create bug report');

      swapBugPaneIfActive({ status: 'failure' });

      return { handled: true, shouldRunAgent: false };
    }
  },
};
