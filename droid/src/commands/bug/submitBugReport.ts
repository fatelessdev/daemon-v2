import * as os from 'os';

import { BugReportUploadResponse } from '@factory/common/backend';
import { logInfo, logException, logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { getAuthedUser } from '@factory/runtime/auth';

import { getAuthHeadersOrThrow } from '@/api/config';
import { fetchBackend } from '@/api/fetchBackend';
import {
  createZipBuffer,
  getBugReportLogPaths,
  getBugReportRelatedSessions,
} from '@/commands/bug';
import type { SubmitBugReportResult } from '@/commands/bug/types';
import type { BugReportFile } from '@/commands/types';
import { getRuntimeAuthConfig } from '@/environment';
import { isMissionOrchestratorSession } from '@/services/mission/sessionTags';
import { getSessionService } from '@/services/SessionService';
import { CliTelemetryClient } from '@/utils/cliTelemetryClient';

import type { BugReportSource } from '@factory/droid-sdk-core/protocol/shared';

const MAX_ZIP_SIZE_BYTES = 4 * 1024 * 1024; // 4 MB
const FACTORY_INTERNAL_ORG_IDS = new Set([
  '8Gwsui069uJX17GEIpGM', // prod
  'Mh4w1YIyEvZ3FHQ5WeKn', // dev
]);

export function resolveBugReportSource(
  source?: BugReportSource,
  cliVersion = process.env.CLI_VERSION
): BugReportSource {
  if (!source) {
    return {
      surface: 'cli',
      runtime: 'local',
      ...(cliVersion && { version: cliVersion }),
      platform: process.platform,
      arch: process.arch,
      osVersion: os.release(),
    };
  }

  return {
    surface: source.surface,
    ...(source.runtime && { runtime: source.runtime }),
    ...(source.version && { version: source.version }),
    ...(cliVersion && { cliVersion }),
    ...(source.platform && { platform: source.platform }),
    ...(source.arch && { arch: source.arch }),
    ...(source.osVersion && { osVersion: source.osVersion }),
  };
}

export async function submitBugReport(
  userComment: string,
  {
    clientLogs,
    source,
    attachments,
    tuiLogs,
  }: {
    /** Web/desktop console logs, written as browser-console.log. */
    clientLogs?: string;
    source?: BugReportSource;
    attachments?: BugReportFile[];
    /** Logs from a TUI on another machine, written as tui-client.log. */
    tuiLogs?: string;
  } = {}
): Promise<SubmitBugReportResult> {
  const sessionService = getSessionService();
  const currentSessionId = sessionService.getCurrentSessionId();

  if (!currentSessionId) {
    throw new MetaError('No active session found');
  }

  const sessionFilePath = sessionService.getSessionTranscriptPath();
  const sessionSettingsPath = sessionService.getCurrentSessionSettingsPath();

  if (!sessionFilePath) {
    throw new MetaError('Session file not found');
  }

  const { missionId, relatedSessions } = await getBugReportRelatedSessions(
    currentSessionId,
    sessionFilePath,
    sessionSettingsPath
  );

  const {
    droidLogPath,
    consoleLogPath,
    factorydLogPath: missionFactorydLogPath,
  } = getBugReportLogPaths();
  const factorydLogPath =
    missionId ||
    isMissionOrchestratorSession(sessionService.getCurrentSessionTags())
      ? missionFactorydLogPath
      : undefined;

  const user = await getAuthedUser(getRuntimeAuthConfig());
  const isInternalOrg = FACTORY_INTERNAL_ORG_IDS.has(user?.orgId ?? '');

  // Flush buffered logs to disk so the bug report captures everything
  try {
    await CliTelemetryClient.getInstance().forceFlush();
  } catch (error) {
    logException(error, '[bug] Failed to flush logs before bug report');
  }

  const zipBuffer = await createZipBuffer(
    currentSessionId,
    sessionFilePath,
    sessionSettingsPath,
    droidLogPath,
    consoleLogPath,
    factorydLogPath,
    userComment,
    isInternalOrg,
    clientLogs,
    relatedSessions,
    missionId,
    attachments,
    tuiLogs
  );

  logInfo('[bug] Created zip buffer (standalone submit)', {
    size: zipBuffer.length,
  });

  if (zipBuffer.length > MAX_ZIP_SIZE_BYTES) {
    logWarn('[bug] Bug report exceeds size limit', {
      size: zipBuffer.length,
      limit: MAX_ZIP_SIZE_BYTES,
    });
    throw new MetaError('Bug report data is too large');
  }

  const base64Zip = zipBuffer.toString('base64');
  const bugReportSource = resolveBugReportSource(source);

  const requestBody = {
    zipData: base64Zip,
    metadata: {
      sessionId: currentSessionId,
      userComment,
      source: bugReportSource,
    },
  };

  const authHeaders = await getAuthHeadersOrThrow();

  const response = await fetchBackend('/api/bug-reports', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...authHeaders,
    },
    body: JSON.stringify(requestBody),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new MetaError('Bug report upload failed', {
      value: {
        status: response.status,
        errorText,
      },
    });
  }

  const result: BugReportUploadResponse = await response.json();

  logInfo('[bug] Bug report uploaded successfully (standalone submit)', {
    bugReportId: result.bugReportId,
    sessionId: currentSessionId,
    size: zipBuffer.length,
  });

  return { bugReportId: result.bugReportId };
}
