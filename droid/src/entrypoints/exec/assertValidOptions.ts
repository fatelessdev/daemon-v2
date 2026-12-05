import chalk from 'chalk';
import { z } from 'zod';

import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import { ReasoningEffort } from '@factory/droid-sdk-core/protocol/llm';
import {
  AutonomyLevel,
  ExecInputFormat as InputFormat,
  ExecOutputFormat as OutputFormat,
  ExecOutputFormatSchema,
} from '@factory/droid-sdk-core/protocol/shared';
import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import {
  fetchFeatureFlags,
  getFlag,
  waitForFeatureFlagsRefresh,
} from '@factory/runtime/feature-flags';

import { ExecCommandOptions } from '@/commands/types';
import { ExecErrorCode } from '@/exec/enums';
import { withExecErrorCode } from '@/exec/streamJsonEventHelpers';
import { getI18n } from '@/i18n';
import {
  assertFusionContextEligible,
  assertFusionLeadModel,
} from '@/models/fusion';
import {
  getInvalidModelErrorMessage,
  resolveExplicitModelSlots,
} from '@/utils/modelResolution';

function writeStderr(message: string): void {
  process.stderr.write(`${message}\n`);
}

/**
 * Fusion starts a fresh top-level session on the preset lead, so every flag
 * that would attach the run to another session, change its mode, or pick a
 * different model is rejected with a message naming it.
 */
async function assertValidFusionOptions(
  options: ExecCommandOptions
): Promise<void> {
  if (
    options.outputFormat === OutputFormat.Acp ||
    options.outputFormat === OutputFormat.AcpDaemon ||
    options.inputFormat === InputFormat.StreamJson
  ) {
    throw new MetaError(
      'Invalid flags: --fusion is not supported with --output-format acp, --output-format acp-daemon, or --input-format stream-json.'
    );
  }
  if (options.mission) {
    throw new MetaError(
      'Invalid flags: --fusion cannot be used with --mission. Fusion is not available in mission sessions.'
    );
  }
  if (options.useSpec || options.specModel || options.specReasoningEffort) {
    throw new MetaError(
      'Invalid flags: --fusion cannot be used with --use-spec, --spec-model, or --spec-reasoning-effort. Fusion does not run in spec mode.'
    );
  }
  if (options.sessionId) {
    throw new MetaError(
      'Invalid flags: --fusion cannot be used with --session-id. Fusion is selected when a session is created.'
    );
  }
  if (options.fork) {
    throw new MetaError(
      'Invalid flags: --fusion cannot be used with --fork. A forked session never starts in Fusion.'
    );
  }
  try {
    // Exec warms flags in the background; judging eligibility before they
    // arrive would reject on the default value, and a disk snapshot still
    // being refreshed would miss a gate that was just enabled.
    await fetchFeatureFlags();
    await waitForFeatureFlagsRefresh();
  } catch (error) {
    logWarn('[exec] Feature flag fetch failed before the Fusion check', {
      cause: error,
    });
  }
  assertFusionContextEligible({
    callingSessionId: options.callingSessionId,
    tags: options.tag,
  });
}

const execModeSchema = z.object({
  outputFormat: ExecOutputFormatSchema.optional().default(OutputFormat.Text),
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
  // Ahead of every check that names it, so an organization outside the gate
  // sees nothing Commander would not show for an unknown option.
  if (options.workstream && !getFlag(FactoryFeatureFlags.ExecWorkstream)) {
    throw new MetaError("Error: unknown option '--workstream'");
  }

  for (const field of BLANK_IS_ABSENT_FLAGS) {
    const raw = options[field];
    if (typeof raw === 'string') options[field] = raw.trim() || undefined;
  }

  // Custom mutual-exclusivity and friendly validations first
  const allowedOutputFormats = new Set(Object.values(OutputFormat));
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
        ['--workstream', options.workstream],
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

  // Before the other flag checks so a --fusion conflict gets its own message;
  // resolveModelOptions compares the model once it is resolved.
  if (options.fusion) {
    await assertValidFusionOptions(options);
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

  if (options.workstream) {
    if (!options.skipPermissionsUnsafe && options.auto !== AutonomyLevel.High) {
      throw new MetaError(
        t('commands:assertValidOptions.workstreamRequiresHighAutonomy')
      );
    }
    // The orchestrator is a daemon session of its own, which these flags
    // would not reach.
    const conflict = (
      [
        ['--mission', options.mission],
        ['--session-id', options.sessionId],
        ['--fork', options.fork],
        ['--use-spec', options.useSpec],
        ['--spec-model', options.specModel],
        ['--input-format', options.inputFormat],
        ['--tool-execution-mode', options.toolExecutionMode],
        [
          '--only-tools/--add-tools/--remove-tools',
          [
            options.onlyTools,
            options.addTools,
            options.removeTools,
            options.enabledTools,
            options.additionalTools,
            options.disabledTools,
            options.restrictTools,
          ].some((ids) => (ids?.length ?? 0) > 0),
        ],
        ['--append-system-prompt', options.appendSystemPrompt],
        ['--append-system-prompt-file', options.appendSystemPromptFile],
        [
          `--output-format ${options.outputFormat}`,
          options.outputFormat === OutputFormat.Acp ||
            options.outputFormat === OutputFormat.AcpDaemon,
        ],
      ] as const
    ).find(([, value]) => Boolean(value))?.[0];
    if (conflict) {
      throw new MetaError(
        t('commands:assertValidOptions.workstreamUnsupportedFlag', {
          flag: conflict,
          defaultValue: `Invalid flags: --workstream cannot be used with ${conflict}.`,
        })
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
  const requests = MODEL_FLAGS.flatMap(([field]) => {
    const requested = options[field];
    return requested !== undefined
      ? [{ slot: field, requested, surface: 'exec' }]
      : [];
  });
  if (requests.length === 0) return;

  const result = await resolveExplicitModelSlots(requests);
  if (result.kind === 'unknown') {
    throw withExecErrorCode(
      new MetaError(await getInvalidModelErrorMessage(result.requested)),
      ExecErrorCode.InvalidModel
    );
  }
  if (result.kind === 'policy_blocked') {
    const blockedByPolicyKey = MODEL_FLAGS.find(
      ([field]) => field === result.slot
    )![1];
    throw withExecErrorCode(
      new MetaError(getI18n().t(blockedByPolicyKey)),
      ExecErrorCode.ModelPolicyBlocked
    );
  }

  for (const [field] of MODEL_FLAGS) {
    const fallback = result.fallbacks?.[field];
    if (fallback) {
      writeStderr(fallback.message);
    }
    const modelId = result.models[field];
    if (modelId !== undefined) {
      options[field] = modelId;
    }
  }
  // Compared once resolved, so a model alias counts as the model it names.
  if (options.fusion) assertFusionLeadModel(options.model, '--model');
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
