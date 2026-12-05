import { spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';

import { z } from 'zod';

import {
  getFactoryDisplayable402Body,
  isNoActiveSubscription402Body,
} from '@factory/droid-core/llms/errors';
import { EnvironmentVariable, FactoryEnv } from '@factory/environment';
import { DEFAULT_LOCALE } from '@factory/i18n';
import { resolveDroidCommand } from '@factory/runtime/cli';
import { launchSettingsOff } from '@factory/runtime/settings/startup-telemetry';
import { escapeSkillTokens, unescapeSkillTokens } from '@factory/utils/skills';

import { MODEL_CALL_TIMEOUT_MS } from '@/entrypoints/pull-request/generate/constants';
import {
  AnswerParseError,
  ModelCallError,
  ModelUnavailableError,
} from '@/entrypoints/pull-request/generate/errors';
import type {
  ModelCallRecord,
  ModelSession,
  ModelUsage,
} from '@/entrypoints/pull-request/generate/types';
import { getEnv } from '@/environment';
import { ExecErrorCode, ExecSummaryType } from '@/exec/enums';
import { getI18n } from '@/i18n';
import { stripWholeProcessSandboxBridgeEnv } from '@/sandbox/env';

import type { ReasoningEffort } from '@factory/droid-sdk-core/protocol/llm';

/** How long a killed call gets to exit before it is force-killed. */
const KILL_GRACE_MS = 10_000;
const MAX_STDERR_CHARS = 20_000;

interface DroidExecOptions {
  /** The organization's default model when absent. */
  model?: string;
  reasoning: ReasoningEffort;
  directory: string;
  remainingMs: () => number;
}

interface ExecOutput {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
}

interface RunDroidOptions {
  cwd: string;
  timeoutMs: number;
  /**
   * Where the run's `droid pull-request` commands record their outcomes.
   * Without one they record nothing, so a nested run never records a
   * submission for the session that started it.
   */
  resultFile?: string;
  /**
   * Also copy the run's stdout and stderr to this process's stderr as they
   * arrive, keeping this process's stdout for its own result.
   */
  forwardOutput?: boolean;
  /**
   * The run's own `--settings` file. It takes the run's settings slot, so
   * a telemetry opt-out in the settings this process was handed is handed
   * on as the launch's answer.
   */
  settingsPath?: string;
}

export function runDroid(
  args: readonly string[],
  { cwd, timeoutMs, resultFile, forwardOutput, settingsPath }: RunDroidOptions
): Promise<ExecOutput> {
  const { execPath, prefixArgs } = resolveDroidCommand(
    getEnv().env === FactoryEnv.Development
  );
  const env = stripWholeProcessSandboxBridgeEnv({ ...process.env });
  if (resultFile) {
    env[EnvironmentVariable.FACTORY_PULL_REQUEST_MANIFEST_RESULT_FILE] =
      resultFile;
  } else {
    delete env[EnvironmentVariable.FACTORY_PULL_REQUEST_MANIFEST_RESULT_FILE];
  }
  if (settingsPath && launchSettingsOff()) {
    env[EnvironmentVariable.FACTORY_LAUNCH_TELEMETRY_OFF] = '1';
  }
  const settingsArgs = settingsPath ? ['--settings', settingsPath] : [];
  return new Promise((resolve, reject) => {
    const child = spawn(execPath, [...prefixArgs, ...args, ...settingsArgs], {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let forceKill: NodeJS.Timeout | undefined;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      forceKill = setTimeout(() => child.kill('SIGKILL'), KILL_GRACE_MS);
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
      if (forwardOutput) process.stderr.write(chunk);
    });
    child.stderr.on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-MAX_STDERR_CHARS);
      if (forwardOutput) process.stderr.write(chunk);
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      clearTimeout(forceKill);
      reject(
        new ModelCallError('Failed to start droid exec', { cause: error })
      );
    });
    child.on('close', (exitCode) => {
      clearTimeout(timer);
      clearTimeout(forceKill);
      resolve({ stdout, stderr, exitCode, timedOut });
    });
  });
}

/**
 * Whether an error `droid exec` reported is the 402 Factory returns when the
 * organization has no plan for Factory models. The provider SDK reports the
 * proxy's response as its status followed by its JSON body.
 */
function isNoPlanError(error: string): boolean {
  const body = getFactoryDisplayable402Body(new Error(error.trim()));
  return body !== null && isNoActiveSubscription402Body(body);
}

const MODEL_UNAVAILABLE_ERROR_CODES = new Set<string>([
  ExecErrorCode.InvalidModel,
  ExecErrorCode.ModelPolicyBlocked,
]);

/**
 * Fallback text matcher for older `droid exec` binaries or text-mode runs that
 * do not emit a structured JSON `error_code` on model refusal. It initializes
 * i18n without the saved or environment language, so it prints in the default
 * locale even when this process does not.
 */
function refusedModelFromText(
  { stdout, stderr }: Pick<ExecOutput, 'stdout' | 'stderr'>,
  model: string
): boolean {
  const t = getI18n().getFixedT(DEFAULT_LOCALE);
  const printed = stripVTControlCharacters(`${stderr}\n${stdout}`);
  const refusedBeforeSession = [
    t('commands:assertValidOptions.modelBlockedByPolicy'),
    t('errors:agent.invalidModelNoCustom', { input: model, builtIn: '' }),
  ].some((message) => {
    const firstLine = message.split('\n')[0]?.trim();
    return Boolean(firstLine) && printed.includes(firstLine);
  });
  if (refusedBeforeSession) return true;
  const errorPrefix = t('commands:exec.errorDuringExecution', { message: '' });
  return stripVTControlCharacters(stderr)
    .split('\n')
    .some(
      (line) =>
        line.startsWith(errorPrefix) &&
        isNoPlanError(line.slice(errorPrefix.length))
    );
}

/** The fields a call reads from the `ExecSummary` that `droid exec -o json` prints. */
const ExecResultSchema = z.object({
  type: z.literal(ExecSummaryType.Result),
  is_error: z.boolean(),
  error_code: z.string().optional(),
  result: z.string(),
  session_id: z.string(),
  usage: z
    .object({
      input_tokens: z.number().optional(),
      output_tokens: z.number().optional(),
      cache_read_input_tokens: z.number().optional(),
      cache_creation_input_tokens: z.number().optional(),
    })
    .optional()
    // Usage only feeds call stats, so a malformed one still answers.
    .catch(undefined),
});

type ExecResult = z.infer<typeof ExecResultSchema>;

/** The final `-o json` result line of a `droid exec` run. */
function parseExecResult(stdout: string): ExecResult | undefined {
  const lines = stdout.trim().split('\n').reverse();
  for (const line of lines) {
    const text = line.trim();
    if (!text.startsWith('{') || !text.includes('"type"')) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      // A partial line; keep looking for the result.
      continue;
    }
    const result = ExecResultSchema.safeParse(parsed);
    if (result.success) return result.data;
  }
  return undefined;
}

/**
 * Whether a structured `droid exec -o json` error summary indicates `model`
 * itself is unavailable (unknown, policy-blocked, or no active Factory plan).
 * Restricts `invalid_model` / `model_policy_blocked` to pre-session failures
 * (`!result.session_id`) so an in-session refusal of a different model (such as
 * a context-limit compaction fallback) does not trigger a walkthrough retry on
 * the organization default.
 */
function isModelUnavailableExecResult(
  result: ExecResult,
  output: Pick<ExecOutput, 'stdout' | 'stderr'>,
  model: string
): boolean {
  if (
    !result.session_id &&
    result.error_code !== undefined &&
    MODEL_UNAVAILABLE_ERROR_CODES.has(result.error_code)
  ) {
    return true;
  }
  if (isNoPlanError(result.result)) {
    return true;
  }
  return (
    !result.session_id &&
    result.error_code === undefined &&
    refusedModelFromText(output, model)
  );
}

/**
 * Whether `droid exec` refused `model`, checking structured JSON `error_code`
 * when present and falling back to the messages printed to stderr/stdout for
 * text-mode runs or older CLI binaries.
 */
export function refusedModel(
  output: Pick<ExecOutput, 'stdout' | 'stderr'>,
  model: string
): boolean {
  const result = parseExecResult(output.stdout);
  if (result?.is_error) {
    return isModelUnavailableExecResult(result, output, model);
  }
  return refusedModelFromText(output, model);
}

function usageOf(usage: ExecResult['usage']): ModelUsage {
  return {
    inputTokens: usage?.input_tokens ?? 0,
    outputTokens: usage?.output_tokens ?? 0,
    cacheReadTokens: usage?.cache_read_input_tokens ?? 0,
    cacheWriteTokens: usage?.cache_creation_input_tokens ?? 0,
  };
}

/**
 * One model session run through nested `droid exec` calls, each resuming
 * the session the first one started. Calls run without compaction in an
 * empty directory, with only the read tool, which the prompts forbid using.
 */
export class DroidExecSession implements ModelSession {
  readonly calls: ModelCallRecord[] = [];

  private sessionId: string | undefined;

  private readonly options: DroidExecOptions;

  private constructor(options: DroidExecOptions) {
    this.options = options;
  }

  static async open({
    model,
    reasoning,
    systemPrompt,
    directory,
    remainingMs,
  }: {
    model?: string;
    reasoning: ReasoningEffort;
    systemPrompt: string;
    directory: string;
    remainingMs: () => number;
  }): Promise<DroidExecSession> {
    await mkdir(path.join(directory, 'cwd'), { recursive: true });
    await writeFile(path.join(directory, 'system-prompt.md'), systemPrompt);
    // Compaction after a large answer would re-send the whole pack.
    await writeFile(
      path.join(directory, 'settings.json'),
      JSON.stringify({ compactionThresholdCheckEnabled: false })
    );
    return new DroidExecSession({
      ...(model ? { model } : {}),
      reasoning,
      directory,
      remainingMs,
    });
  }

  async ask(prompt: string, label: string): Promise<string> {
    const { model, reasoning, directory, remainingMs } = this.options;
    const timeoutMs = Math.min(MODEL_CALL_TIMEOUT_MS, remainingMs());
    if (timeoutMs <= 0) {
      throw new ModelCallError('The generation time budget is spent');
    }
    const name = `call${this.calls.length + 1}-${label}`;
    const promptFile = path.join(directory, `${name}.prompt.txt`);
    const settingsPath = path.join(directory, 'settings.json');
    // `droid exec` runs a skill for each whitespace-bounded `/name` in its
    // prompt, and patches quote such text.
    await writeFile(promptFile, escapeSkillTokens(prompt));
    const started = Date.now();
    const output = await runDroid(
      [
        'exec',
        ...(model ? ['-m', model] : []),
        '-r',
        reasoning,
        '-o',
        'json',
        '--only-tools',
        'read-cli',
        '--append-system-prompt-file',
        path.join(directory, 'system-prompt.md'),
        '-f',
        promptFile,
        ...(this.sessionId ? ['-s', this.sessionId] : []),
      ],
      { cwd: path.join(directory, 'cwd'), timeoutMs, settingsPath }
    );
    await writeFile(path.join(directory, `${name}.out.json`), output.stdout);
    if (output.stderr.trim()) {
      await writeFile(
        path.join(directory, `${name}.stderr.txt`),
        output.stderr
      );
    }
    const result = parseExecResult(output.stdout);
    if (output.timedOut) {
      throw new ModelCallError('droid exec timed out', { timeout: timeoutMs });
    }
    if (!result) {
      if (model && refusedModel(output, model)) {
        throw new ModelUnavailableError({ exitCode: output.exitCode });
      }
      throw new ModelCallError('droid exec returned no result', {
        exitCode: output.exitCode,
      });
    }
    if (result.session_id) {
      this.sessionId = result.session_id;
    }
    this.calls.push({
      label,
      durationMs: Date.now() - started,
      usage: usageOf(result.usage),
    });
    if (result.is_error) {
      if (model && isModelUnavailableExecResult(result, output, model)) {
        throw new ModelUnavailableError({ exitCode: output.exitCode });
      }
      throw new ModelCallError('droid exec reported an error result');
    }
    return unescapeSkillTokens(result.result);
  }
}

/**
 * The JSON object in a model answer: the whole answer, its fenced body, or
 * the outermost braces, tolerating trailing commas.
 */
export function extractJson(answer: string): unknown {
  let text = answer.trim();
  if (text.startsWith('```')) {
    const newline = text.indexOf('\n');
    if (newline !== -1) text = text.slice(newline + 1);
    if (text.trimEnd().endsWith('```')) text = text.trimEnd().slice(0, -3);
  }
  try {
    return JSON.parse(text);
  } catch {
    // Fall through to the outermost braces.
  }
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) {
    throw new AnswerParseError('no JSON object in model output');
  }
  const body = text.slice(start, end + 1);
  try {
    return JSON.parse(body);
  } catch {
    try {
      return JSON.parse(body.replace(/,\s*([}\]])/g, '$1'));
    } catch (error) {
      throw new AnswerParseError('model output is not valid JSON', {
        cause: error,
      });
    }
  }
}
