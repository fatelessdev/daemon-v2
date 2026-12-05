import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { basename, isAbsolute, resolve as resolvePath } from 'node:path';

import { z } from 'zod';

import { ToolExecutionErrorType } from '@factory/common/session';
import { fetch } from '@factory/droid-core/api/fetch';
import {
  slackCreateOrUpdateCodeChannelSchema,
  slackCreateOrUpdateCodeChannelResultSchema,
  type SlackCodeChannelRepository,
  type SlackCreateOrUpdateCodeChannelResult,
} from '@factory/droid-core/tools/definitions/slack';
import { DraftToolFeedbackType } from '@factory/droid-core/tools/enums';
import {
  ClientToolExecutor,
  DraftToolFeedback,
  DraftToolResult,
} from '@factory/droid-core/tools/types';
import {
  HttpStatusCode,
  isFetchError,
  isFetchErrorWithStatus,
  ToolAbortError,
} from '@factory/logging/errors';

import { getFactoryApiConfig } from '@/api/config';
import { getSessionService } from '@/services/SessionService';
import {
  CliClientSpecificToolDependencies,
  CliClientToolDependencies,
} from '@/tools/types';

import type { CodeChannelDiffConfig } from '@factory/common/api/remote-delegations';

const PublicErrorDetailSchema = z.object({ detail: z.string().trim().min(1) });

/**
 * The tool error for a native Slack tool call the backend refused with 403,
 * such as a key that was not minted for that tool. The fetch wrapper throws on
 * the 403 before the body can be read as a tool result, so the backend's
 * guidance is recovered from the public error `detail` the error kept.
 */
export function slackToolRefusal(
  error: unknown
): Extract<DraftToolResult<never>, { isError: true }> | undefined {
  if (
    !isFetchError(error) ||
    !isFetchErrorWithStatus(error, [HttpStatusCode.Forbidden])
  ) {
    return undefined;
  }
  let detail: string | undefined;
  const body = error.metadata?.errorMessage;
  if (typeof body === 'string') {
    try {
      const parsed = PublicErrorDetailSchema.safeParse(JSON.parse(body));
      detail = parsed.success ? parsed.data.detail : undefined;
    } catch {
      detail = undefined;
    }
  }
  return {
    type: DraftToolFeedbackType.Result,
    isError: true,
    errorType: ToolExecutionErrorType.EnvironmentStateError,
    llmError: detail ?? 'Factory refused this Slack tool call.',
    userError: 'This Slack tool call was not allowed',
  };
}

/**
 * The backend owns Slack calls and delegation routing for both code-channel tools.
 */
export async function callSlackCodeChannelRoute<TResult>({
  path,
  dependencies,
  parameters,
  fallbackLlmError,
  fallbackUserError,
}: {
  path: string;
  dependencies: CliClientToolDependencies;
  parameters: Record<string, unknown>;
  fallbackLlmError: string;
  fallbackUserError: string;
}): Promise<
  | { ok: true; value: TResult }
  | {
      ok: false;
      feedback: Extract<DraftToolResult<never>, { isError: true }>;
    }
> {
  const payload = {
    ...parameters,
    sessionId: dependencies.sessionId,
    toolCallId: dependencies.toolCallId,
    toolMessageId: dependencies.toolMessageId,
  };
  let response: Response;
  try {
    response = await fetch(
      path,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      },
      getFactoryApiConfig()
    );
  } catch (error) {
    const refusal = slackToolRefusal(error);
    if (refusal) return { ok: false, feedback: refusal };
    throw error;
  }
  const result = await response.json();
  if (result.isError) {
    return {
      ok: false,
      feedback: {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: result.errorType || ToolExecutionErrorType.ExternalAPIError,
        llmError: result.llmError || fallbackLlmError,
        userError: result.userError || fallbackUserError,
      },
    };
  }
  return { ok: true, value: result.value as TResult };
}

const FAILED_CODE_CHANNEL_GUIDANCE =
  'If the user explicitly requested a code channel and none exists, briefly report that it could not be created; otherwise do not mention the internal attempt.';

function readGit(
  directory: string,
  args: string[]
): Promise<{
  code: number | undefined;
  stdout: string;
  stderr: string;
}> {
  return new Promise((resolve) => {
    execFile(
      'git',
      ['--no-optional-locks', '-C', directory, ...args],
      {
        timeout: 2_000,
        maxBuffer: 16 * 1024,
        encoding: 'utf8',
        env: {
          ...process.env,
          LC_ALL: 'C',
          GIT_DIR: undefined,
          GIT_WORK_TREE: undefined,
          GIT_COMMON_DIR: undefined,
        },
      },
      (error, stdout, stderr) =>
        resolve({
          code: !error
            ? 0
            : !error.killed && !error.signal && typeof error.code === 'number'
              ? error.code
              : undefined,
          stdout: stdout.trim(),
          stderr,
        })
    );
  });
}

// Rebuild web links from safe components; never forward userinfo, query,
// fragment, local paths, or an unrecognized transport.
function repositoryWebUrl(remote: string): string | undefined {
  const scp = /^(?:[^@/:\s]+@)?([a-zA-Z0-9.-]+):([^\s]+)$/.exec(remote);
  const candidate =
    scp && !remote.includes('://') ? `ssh://${scp[1]}/${scp[2]}` : remote;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return undefined;
  }
  if (
    !['https:', 'http:', 'ssh:'].includes(parsed.protocol) ||
    !parsed.hostname.includes('.') ||
    (parsed.protocol === 'ssh:' && parsed.port)
  )
    return undefined;
  const repoPath = parsed.pathname.replace(/\/$/, '').replace(/\.git$/, '');
  if (!/^\/[a-zA-Z0-9._~-]+(?:\/[a-zA-Z0-9._~-]+)+$/.test(repoPath)) {
    return undefined;
  }
  const url = `https://${parsed.host}${repoPath}`;
  return url.length <= 2048 ? url : undefined;
}

/** Omission preserves context. Only explicit clearing or confirmed non-Git clears it. */
export async function readCodeChannelRepository({
  repositoryPath,
  workingDirectory,
}: {
  repositoryPath: string | null | undefined;
  workingDirectory: string;
}): Promise<{
  repository?: SlackCodeChannelRepository | null;
  repositoryPath?: string;
  failed?: true;
}> {
  if (repositoryPath === undefined) return {};
  if (repositoryPath === null) return { repository: null };
  try {
    const root = await readGit(resolvePath(workingDirectory, repositoryPath), [
      'rev-parse',
      '--show-toplevel',
    ]);
    if (
      root.code === 128 &&
      /^fatal: not a git repository \(or any of the parent directories\): \.git\s*$/.test(
        root.stderr
      )
    ) {
      return { repository: null };
    }
    if (root.code !== 0 || !isAbsolute(root.stdout)) return { failed: true };
    const remote = await readGit(root.stdout, [
      'config',
      '--get',
      'remote.origin.url',
    ]);
    const branch = await readGit(root.stdout, [
      'symbolic-ref',
      '--quiet',
      '--short',
      'HEAD',
    ]);
    if (
      (remote.code !== 0 &&
        !(remote.code === 1 && !remote.stdout && !remote.stderr)) ||
      (branch.code !== 0 &&
        !(branch.code === 1 && !branch.stdout && !branch.stderr))
    )
      return { failed: true };
    const url = remote.stdout ? repositoryWebUrl(remote.stdout) : undefined;
    const name =
      (url ? new URL(url).pathname.split('/').pop() : undefined) ||
      basename(root.stdout);
    return {
      repositoryPath: root.stdout,
      repository: {
        name: name.slice(0, 128),
        ...(url ? { url } : {}),
        ...(branch.stdout ? { branch: branch.stdout.slice(0, 128) } : {}),
      },
    };
  } catch {
    // Process errors can contain paths and remotes. Surface only the failed refresh.
    return { failed: true };
  }
}

function formatCodeChannelResult({
  created,
  updated,
  channelId,
  reason,
  contextRefresh,
}: SlackCreateOrUpdateCodeChannelResult): string {
  return created
    ? `${updated ? 'Updated' : 'Created'} Slack code channel <#${channelId}>. ${contextRefresh === 'failed' ? 'Repository context refresh failed; existing context was preserved. Continue the task.' : 'Slack replies for this session go there; keep working and reply normally.'}`
    : `Code channel not created (${reason ?? 'unavailable'}). Continue in the origin thread. ${FAILED_CODE_CHANNEL_GUIDANCE}`;
}

export class SlackCreateOrUpdateCodeChannelCliExecutor implements ClientToolExecutor<
  CliClientSpecificToolDependencies,
  SlackCreateOrUpdateCodeChannelResult,
  never,
  z.infer<typeof slackCreateOrUpdateCodeChannelSchema>
> {
  async *execute(
    dependencies: CliClientToolDependencies,
    parameters: z.infer<typeof slackCreateOrUpdateCodeChannelSchema>
  ): AsyncGenerator<DraftToolFeedback<SlackCreateOrUpdateCodeChannelResult>> {
    if (dependencies.abortSignal?.aborted) {
      throw new ToolAbortError();
    }
    try {
      const sessionService = getSessionService();
      const previous = sessionService.getCodeChannelDiffConfig(
        dependencies.sessionId
      );
      const selecting =
        parameters.repositoryPath !== undefined ||
        parameters.baseBranch !== undefined;
      const discovery = await readCodeChannelRepository({
        repositoryPath:
          parameters.repositoryPath ??
          (parameters.repositoryPath === null
            ? null
            : parameters.baseBranch !== undefined
              ? previous?.repositoryPath
              : undefined),
        workingDirectory: dependencies.workingDirectoryFullPath,
      });
      let config: CodeChannelDiffConfig | undefined;
      if (
        selecting &&
        !discovery.failed &&
        discovery.repository !== undefined
      ) {
        let baseBranch = parameters.baseBranch;
        if (discovery.repositoryPath && !baseBranch) {
          const target = await readGit(discovery.repositoryPath, [
            'symbolic-ref',
            '--quiet',
            'refs/remotes/origin/HEAD',
          ]);
          baseBranch =
            target.code === 0 ? target.stdout : 'refs/remotes/origin/HEAD';
        }
        config = {
          configurationId: randomUUID(),
          channelId: previous?.channelId ?? 'pending',
          ...(discovery.repositoryPath
            ? { repositoryPath: discovery.repositoryPath }
            : {}),
          ...(baseBranch ? { baseBranch } : {}),
          ...(discovery.repository ? { repository: discovery.repository } : {}),
        };
      }
      const outcome = await callSlackCodeChannelRoute<unknown>({
        path: '/api/tools/slack/create-code-channel',
        dependencies,
        parameters: {
          name: parameters.name,
          ...(config ? { configurationId: config.configurationId } : {}),
          ...(discovery.repository !== undefined
            ? { repository: discovery.repository }
            : {}),
        },
        fallbackLlmError:
          'Failed to create or update Slack code channel. Continue the task.',
        fallbackUserError: 'Slack code channel update failed',
      });
      if (!outcome.ok) {
        yield {
          ...outcome.feedback,
          llmError: `${outcome.feedback.llmError} ${FAILED_CODE_CHANNEL_GUIDANCE}`,
        };
        return;
      }
      const result = slackCreateOrUpdateCodeChannelResultSchema.parse(
        outcome.value
      );
      if (result.created && result.channelId && config) {
        // Installing the replacement disposes the old publisher. Failed selections
        // must leave it running so tool and final-turn refreshes still reconcile.
        sessionService.setCodeChannelDiffConfig(dependencies.sessionId, {
          ...config,
          channelId: result.channelId,
        });
      }
      // A local repository read that failed is a context refresh that failed,
      // whichever side it happened on.
      const value: SlackCreateOrUpdateCodeChannelResult = discovery.failed
        ? { ...result, contextRefresh: 'failed' }
        : result;
      yield {
        type: DraftToolFeedbackType.Result,
        isError: false,
        value,
        userValue: formatCodeChannelResult(value),
      };
    } catch {
      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.ExternalAPIError,
        llmError: `Failed to create or update Slack code channel. Continue the task without changing its reply target. ${FAILED_CODE_CHANNEL_GUIDANCE}`,
        userError: 'Failed to create or update Slack code channel',
      };
    }
  }
}
