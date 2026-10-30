import chalk from 'chalk';
import { z } from 'zod';

import { ReasoningEffort } from '@factory/droid-sdk-core/protocol/llm';
import { AutonomyLevel } from '@factory/droid-sdk-core/protocol/shared';
import { MetaError } from '@factory/logging/errors';
import { getProcessEnvironment } from '@factory/runtime/environment';
import { findCustomModel } from '@factory/utils/models';

import { InputFormat, OutputFormat } from '@/commands/enums';
import { ExecCommandOptions } from '@/commands/types';
import { getI18n } from '@/i18n';
import { getSettingsService } from '@/services/SettingsService';
import {
  resolveModelId,
  getInvalidModelErrorMessage,
} from '@/utils/modelResolution';
import { validateModelAccess } from '@/utils/modelValidation';

function writeStderr(message: string): void {
  process.stderr.write(`${message}\n`);
}

const execModeSchema = z.object({
  outputFormat: z
    .enum([
      'text',
      'json',
      'stream-json',
      'stream-jsonrpc',
      'acp',
      'acp-daemon',
      'debug',
    ]) // 'debug' is deprecated alias for 'stream-json'
    .optional()
    .default('text'),
  auto: z.nativeEnum(AutonomyLevel).optional(),
  skipPermissionsUnsafe: z.boolean().optional(),
  disableBuiltinSkills: z.boolean().optional(),
  model: z.string().trim().optional(),
  reasoningEffort: z.nativeEnum(ReasoningEffort).optional(),
  workerModel: z.string().trim().optional(),
  workerReasoningEffort: z.nativeEnum(ReasoningEffort).optional(),
  validatorModel: z.string().trim().optional(),
  validatorReasoningEffort: z.nativeEnum(ReasoningEffort).optional(),
  cwd: z.string().optional(),
  sessionId: z.string().optional(),
  fork: z.string().optional(),
  file: z.string().optional(),
  onlyTools: z.array(z.string()).optional().default([]),
  addTools: z.array(z.string()).optional().default([]),
  removeTools: z.array(z.string()).optional().default([]),
  enabledTools: z.array(z.string()).optional().default([]),
  additionalTools: z.array(z.string()).optional().default([]),
  disabledTools: z.array(z.string()).optional().default([]),
  restrictTools: z.array(z.string()).optional().default([]),
  listTools: z.boolean().optional().default(false),
  // Request ID temporarily used by web app, will be managed by factoryd in the future
  requestId: z.string().optional(),
});

// Each model flag with the policy message its refusal carries.
const MODEL_FLAGS = [
  ['model', 'commands:assertValidOptions.modelBlockedByPolicy'],
  ['specModel', 'commands:assertValidOptions.specModelBlockedByPolicy'],
  ['workerModel', 'commands:assertValidOptions.modelBlockedByPolicy'],
  ['validatorModel', 'commands:assertValidOptions.modelBlockedByPolicy'],
] as const;

// Flags whose blank value means "not given": trimmed to undefined before any
// check reads them, so a quoted empty argument neither conflicts with another
// flag nor reaches model resolution.
const BLANK_IS_ABSENT_FLAGS = [
  'fork',
  ...MODEL_FLAGS.map(([field]) => field),
] as const;

export async function assertValidOptions(
  options: ExecCommandOptions
): Promise<void> {
  for (const field of BLANK_IS_ABSENT_FLAGS) {
    const raw = options[field];
    if (typeof raw === 'string') options[field] = raw.trim() || undefined;
  }

  // Custom mutual-exclusivity and friendly validations first
  const allowedOutputFormats = new Set<OutputFormat>([
    OutputFormat.Text,
    OutputFormat.Json,
    OutputFormat.StreamJson,
    OutputFormat.StreamJsonrpc,
    OutputFormat.Acp,
    OutputFormat.AcpDaemon,
    OutputFormat.Debug, // deprecated alias for 'stream-json'
  ]);
  const allowedAuto = new Set(['low', 'medium', 'high']);
  const allowedInputFormats: readonly string[] = Object.values(InputFormat);

  if (
    options.inputFormat !== undefined &&
    !allowedInputFormats.includes(options.inputFormat)
  ) {
    throw new MetaError(
      getI18n().t('commands:assertValidOptions.invalidInputFormat', {
        value: options.inputFormat,
        values: allowedInputFormats.join(', '),
      })
    );
  }

  // Structural flag conflicts are cheap and invalid regardless of model state,
  // so they terminate before any settings or API work below.
  if (options.worktree !== undefined && options.cwd !== undefined) {
    throw new MetaError(
      getI18n().t('commands:assertValidOptions.worktreeWithCwd', {
        defaultValue:
          'Invalid flags: --worktree and --cwd cannot be used together.',
      })
    );
  }

  // `--output-format stream-jsonrpc` on its own is the one-shot variant: the
  // prompt comes from argv and the run ends with its first turn. It creates its
  // session through a synthesized `initialize_session`, so flags that attach a
  // run to an existing session, that need the orchestrator bootstrap only the
  // renderless path performs, or that have no representation in
  // `initialize_session`, are rejected rather than silently ignored.
  if (
    options.outputFormat === OutputFormat.StreamJsonrpc &&
    options.inputFormat !== InputFormat.StreamJsonrpc
  ) {
    const unsupported = (
      [
        ['--mission', options.mission],
        ['--session-id', options.sessionId],
        ['--fork', options.fork],
        ['--calling-session-id', options.callingSessionId],
        ['--calling-tool-use-id', options.callingToolUseId],
      ] as const
    ).find(([, value]) => Boolean(value))?.[0];
    if (unsupported) {
      throw new MetaError(
        getI18n().t(
          'commands:assertValidOptions.oneShotStreamJsonRpcUnsupportedFlag',
          {
            flag: unsupported,
            defaultValue: `${unsupported} is not supported with --output-format stream-jsonrpc unless --input-format stream-jsonrpc is also set.`,
          }
        )
      );
    }
  }

  const t = getI18n().t;

  // Streaming input mode validation
  if (options.inputFormat === 'stream-json') {
    const outputFormat = options.outputFormat;
    if (
      outputFormat !== OutputFormat.StreamJson &&
      outputFormat !== OutputFormat.Debug
    ) {
      throw new MetaError(
        t('commands:assertValidOptions.streamJsonRequiresStreamJson')
      );
    }
    // Emit deprecation warning
    writeStderr(
      chalk.yellow(t('commands:assertValidOptions.streamJsonDeprecated'))
    );
  }

  if (options.inputFormat === 'stream-jsonrpc') {
    const outputFormat = options.outputFormat;
    if (outputFormat !== OutputFormat.StreamJsonrpc) {
      throw new MetaError(
        t('commands:assertValidOptions.streamJsonRpcRequiresStreamJsonRpc')
      );
    }
  }

  if (
    options.disableBuiltinSkills &&
    (options.outputFormat === OutputFormat.Acp ||
      options.outputFormat === OutputFormat.AcpDaemon)
  ) {
    throw new MetaError(
      'Invalid flags: --disable-builtin-skills is not supported in ACP modes.'
    );
  }

  if (options.auto && options.skipPermissionsUnsafe) {
    throw new MetaError(t('commands:assertValidOptions.autoAndSkipConflict'));
  }

  if (options.sessionId && options.fork) {
    throw new MetaError(
      t('commands:assertValidOptions.sessionIdAndForkConflict')
    );
  }

  // Mission mode validation
  if (options.mission) {
    if (!options.skipPermissionsUnsafe && options.auto !== AutonomyLevel.High) {
      throw new MetaError(
        'Invalid flags: --mission requires --auto high or --skip-permissions-unsafe. The orchestrator needs high autonomy to manage workers.'
      );
    }
    if (options.useSpec || options.specModel) {
      throw new MetaError(
        'Invalid flags: --mission cannot be used with --use-spec or --spec-model.'
      );
    }
    if (options.sessionId) {
      throw new MetaError(
        'Invalid flags: --mission cannot be used with --session-id. Mission mode starts a fresh orchestrator session.'
      );
    }
    if (options.fork) {
      throw new MetaError(t('commands:assertValidOptions.forkWithMission'));
    }
    if (
      options.inputFormat === InputFormat.StreamJson ||
      options.inputFormat === InputFormat.StreamJsonrpc
    ) {
      throw new MetaError(
        'Invalid flags: --mission cannot be used with streaming input formats.'
      );
    }
  } else {
    if (options.workerModel !== undefined) {
      throw new MetaError(
        'Invalid flags: --worker-model can only be used with --mission.'
      );
    }
    if (options.workerReasoningEffort !== undefined) {
      throw new MetaError(
        'Invalid flags: --worker-reasoning-effort can only be used with --mission.'
      );
    }
    if (options.validatorModel !== undefined) {
      throw new MetaError(
        'Invalid flags: --validator-model can only be used with --mission.'
      );
    }
    if (options.validatorReasoningEffort !== undefined) {
      throw new MetaError(
        'Invalid flags: --validator-reasoning-effort can only be used with --mission.'
      );
    }
  }

  if (options.sessionId && (options.useSpec || options.specModel)) {
    throw new MetaError(t('commands:assertValidOptions.sessionIdWithSpec'));
  }

  if (options.fork && (options.useSpec || options.specModel)) {
    throw new MetaError(t('commands:assertValidOptions.forkWithSpec'));
  }

  if (options.fork && options.worktree !== undefined) {
    throw new MetaError(t('commands:assertValidOptions.forkWithWorktree'));
  }

  if (
    options.fork &&
    (options.inputFormat === InputFormat.StreamJsonrpc ||
      options.outputFormat === OutputFormat.Acp ||
      options.outputFormat === OutputFormat.AcpDaemon)
  ) {
    throw new MetaError(
      t('commands:assertValidOptions.forkUnsupportedProtocolMode')
    );
  }

  if (
    (options.enabledTools?.length ?? 0) > 0 &&
    (options.disabledTools?.length ?? 0) > 0
  ) {
    throw new MetaError(t('commands:assertValidOptions.toolSelectionConflict'));
  }

  // The legacy `--enabled-tools` ⊆ `--restrict-tools` subset check lives in
  // resolveToolSelection, which canonicalizes identifiers (e.g. `Execute` ==
  // `execute-cli`) and runs after MCP tools register. A raw-string pre-check
  // here would raise false positives on equivalent-but-differently-spelled
  // identifiers, so it is intentionally omitted.

  if (options.outputFormat && !allowedOutputFormats.has(options.outputFormat)) {
    throw new MetaError(t('commands:assertValidOptions.invalidOutputFormat'), {
      value: {
        allowed: [...allowedOutputFormats],
        provided: options.outputFormat,
      },
    });
  }

  if (
    typeof options.auto === 'string' &&
    options.auto.length > 0 &&
    !allowedAuto.has(options.auto)
  ) {
    throw new MetaError(t('commands:assertValidOptions.invalidAutoValue'));
  }

  const parsed = execModeSchema.safeParse(options);
  if (!parsed.success) {
    // Provide clearer, user-friendly errors for common enum mismatches
    if (
      options.reasoningEffort &&
      !Object.values(ReasoningEffort).includes(
        options.reasoningEffort as ReasoningEffort
      )
    ) {
      writeStderr(
        chalk.red(t('commands:assertValidOptions.unsupportedReasoningEffort'))
      );
      writeStderr(
        t('commands:assertValidOptions.allowedValues', {
          values: Object.values(ReasoningEffort).join(', '),
        })
      );
    }

    const first = parsed.error.issues[0];
    const message =
      first?.message ?? t('commands:assertValidOptions.invalidOptions');
    throw new MetaError(message);
  }
}

/**
 * Resolves the model flags in place to the concrete ids the run will use and
 * checks each against the organization's model policy. Runs after
 * `assertValidOptions`, once the run is in the directory it settles in: custom
 * models and the model policy are project-scoped settings, so a `--cwd` or
 * `--worktree` run resolves them after the move rather than against the
 * launch directory.
 */
export async function resolveModelOptions(
  options: ExecCommandOptions
): Promise<void> {
  for (const [field, blockedByPolicyKey] of MODEL_FLAGS) {
    const requested = options[field];
    if (requested === undefined) continue;
    const resolved = await resolveModelId(requested);
    if (!resolved.exists) {
      throw new MetaError(await getInvalidModelErrorMessage(requested));
    }
    // Org policy judges the concrete model, never the alias or wildcard text.
    const settingsService = getSettingsService();
    const validation = validateModelAccess(
      resolved.modelId,
      settingsService.getModelPolicy(),
      resolved.modelId.startsWith('custom:')
        ? findCustomModel(resolved.modelId, settingsService.getCustomModels())
        : null,
      getProcessEnvironment()
    );
    if (!validation.allowed) {
      throw new MetaError(getI18n().t(blockedByPolicyKey));
    }
    options[field] = resolved.modelId;
  }
}

// Streaming input modes read every message from stdin and never consult the
// prompt argument or --file, so either one would otherwise be silently dropped.
export function assertNoPromptInStreamingInput(
  promptArg: string | undefined,
  options: ExecCommandOptions
): void {
  if (
    (options.inputFormat === InputFormat.StreamJson ||
      options.inputFormat === InputFormat.StreamJsonrpc) &&
    (promptArg || options.file)
  ) {
    throw new MetaError(
      getI18n().t('commands:exec.cannotUsePromptInStreaming')
    );
  }
}
