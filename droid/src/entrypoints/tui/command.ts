import { setTimeout as delay } from 'node:timers/promises';

import { Command } from 'commander';

import {
  SpanAttribute,
  SpanName,
  StartupOperationOutcome,
  StartupPhase,
  getStartupTraceRecorder,
} from '@factory/logging/tracing/startup';

import {
  observeRejection,
  startTuiBootstrap,
} from '@/entrypoints/tui/bootstrap';
import { makeTuiOptions } from '@/entrypoints/tui/options';
import type { TuiOptions } from '@/entrypoints/tui/types';
import { inheritedSettingsPath } from '@/utils/commanderParsers';
import { drainStdio } from '@/utils/stdioDrain';

const TRUECOLOR_PROBE_TIMEOUT_MS = 250;

/**
 * Refuses a launch that carries a prompt when stdin is not a terminal
 * (`ssh host droid <prompt>` without `-t`, a script, an agent's shell tool):
 * the TUI would start a session on a prompt nobody can watch or steer, and
 * a mistyped command word lands here as a prompt. A launch without a prompt
 * sends nothing until someone types, so it starts as it always has. Nothing
 * has started for the shutdown coordinator to wind down, so this exits the
 * way the router's own pre-entry refusals do, with the language read from
 * the user's settings files alone.
 */
async function exitWithoutTerminal(
  promptWord: string | undefined
): Promise<never> {
  const { initI18nFromLocalSettings } = await import('@/i18n/localeDetection');
  const { t } = await initI18nFromLocalSettings();
  const lines = [t('commands:tui.requiresTerminal')];
  if (process.env.TERM_PROGRAM === 'mintty') {
    lines.push(t('commands:tui.mintty'));
  }
  if (promptWord !== undefined) {
    lines.push(t('commands:tui.notACommand', { word: promptWord }));
  }
  process.stderr.write(`${lines.join('\n')}\n`);
  await drainStdio();
  return process.exit(1);
}

async function runTui(
  promptParts: string[] | undefined,
  options: TuiOptions
): Promise<void> {
  const recorder = getStartupTraceRecorder();
  let restoreForceColor = () => {};
  const truecolorReady = Promise.withResolvers<void>();
  const bootstrap = startTuiBootstrap({
    tuiOptions: options,
    hasPrompt: promptParts !== undefined && promptParts.length > 0,
    truecolorReady: truecolorReady.promise,
    startup: {
      phases: StartupPhase,
      beginStartupOperation: (phase) =>
        recorder.openOperation({
          name: SpanName.CLI_STARTUP_PHASE,
          phase,
        }),
      runStartupPhase: (phase, operation, phaseOptions) =>
        recorder.runOperation(
          {
            name: SpanName.CLI_STARTUP_PHASE,
            phase,
            ...phaseOptions,
          },
          operation
        ),
    },
  });
  try {
    // Do not evaluate the cold run/main graphs in the same turn as deferred
    // bootstrap imports. Timer turns let the raw shell service pending stdin.
    const runImportPromise = bootstrap.deferredModulesReady.then(async () => {
      await Promise.all([bootstrap.localReady, bootstrap.toolsModuleReady]);
      await delay(0);
      const runImportId = recorder.beginOperation({
        name: SpanName.CLI_STARTUP_PHASE,
        phase: StartupPhase.RunModuleImport,
      });
      try {
        const runModule = await import('./run.js');
        await delay(0);
        const mainModule = await import('@/main');
        recorder.endOperation(runImportId, {
          outcome: StartupOperationOutcome.Success,
        });
        return { run: runModule.run, runInteractive: mainModule.main };
      } catch (error) {
        recorder.endOperation(runImportId, {
          outcome: StartupOperationOutcome.Error,
        });
        throw error;
      }
    });
    // The import is awaited below, but only after the truecolor probe; a
    // rejection that lands before that await must not surface as unhandled.
    observeRejection(runImportPromise);
    // The truecolor probe starts once tier 0 has settled stdin ownership: a
    // probe that took raw mode first would receive the typed-ahead the tap is
    // there to keep. When forcing color, the detector loads and updates both
    // Chalk owners. Its FORCE_COLOR override stays live until the run/main
    // import settles, then restores before the orchestrator runs, so
    // no child this process spawns (the daemon connects at mount) can inherit
    // it.
    let probeId: ReturnType<typeof recorder.beginOperation> | undefined;
    try {
      const [{ applyTrueColorForce }] = await Promise.all([
        import('@/utils/trueColorDetector'),
        bootstrap.bootInputReady,
      ]);
      probeId = recorder.beginOperation({
        name: SpanName.CLI_STARTUP_PHASE,
        phase: StartupPhase.TruecolorProbe,
      });
      const { forced, restore } = await applyTrueColorForce({
        timeoutMs: TRUECOLOR_PROBE_TIMEOUT_MS,
        onForceApplied: (restoreAppliedForce) => {
          void runImportPromise.then(restoreAppliedForce, restoreAppliedForce);
        },
      });
      restoreForceColor = restore;
      recorder.endOperation(probeId, {
        outcome: StartupOperationOutcome.Success,
        // Bounded probe outcome: distinguishes an intended 16-color
        // fallback from a capability regression in quantized-color reports.
        attributes: {
          [SpanAttribute.FACTORY_STARTUP_TRUECOLOR]: forced
            ? 'forced'
            : 'not-forced',
        },
      });
      truecolorReady.resolve();
    } catch (error) {
      if (probeId !== undefined) {
        recorder.endOperation(probeId, {
          outcome: StartupOperationOutcome.Error,
        });
      }
      truecolorReady.reject(error);
      throw error;
    }
    const runModule = await runImportPromise.finally(restoreForceColor);
    await runModule.run(
      promptParts,
      options,
      bootstrap,
      runModule.runInteractive
    );
  } catch (error) {
    const { handleStartupFailure } = await import('./criticalError.js');
    // A start that failed gives back what it took of the terminal before its
    // line is written: once the probes have settled, an input tap that was
    // let go turns bracketed paste off, and a start-up shell that mounted is
    // disposed.
    await handleStartupFailure(error, async () => {
      await bootstrap.terminalAppearanceReady.catch(() => undefined);
      const shell = await bootstrap.earlyShellReady;
      await shell?.dispose();
    });
  }
}

export function makeCommand(): Command {
  return new Command('tui')
    .description('Start interactive mode (default)')
    .argument('[prompt...]', 'Inline prompt to start the session with')
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .action(async (promptParts: string[], _options, command) => {
      // Dispatch routes any word that names no command here as a prompt.
      const [promptWord] = promptParts;
      if (promptWord !== undefined && !process.stdin.isTTY) {
        return exitWithoutTerminal(promptWord);
      }
      await runTui(promptParts, {
        ...command.parent?.opts(),
        settings: inheritedSettingsPath(command),
      });
    });
}

/**
 * `droid resume [sessionId]`: resume the given session directly, or open the
 * interactive session picker (the same surface as `/sessions`) when no id is
 * given. `--last` skips the picker and resumes the most recent session in the
 * current folder; `--fork` forks the selected session and resumes the fork.
 * Equivalent to `droid --resume [sessionId]` / `droid --resume --last`.
 * A prompt after the session id is submitted to the resumed session, unless
 * the session resumes on another machine.
 */
export function makeResumeCommand(): Command {
  const command = new Command('resume')
    .description('Resume a session (shows a session picker without an id)')
    .argument('[sessionId]', 'Session id or session link to resume directly')
    .argument('[prompt...]', 'Prompt to send to the resumed session')
    .option('--fork', 'Fork the selected session and resume the fork')
    .option(
      '--last',
      'Skip the picker and resume the most recent session in the current folder'
    );
  // Accept the same startup flags as the default TUI command, except the
  // session-startup flags this command subsumes or conflicts with (`--fork`
  // and `--last` are redefined above with help text contextual to this
  // command).
  for (const option of makeTuiOptions()) {
    if (
      option.long === '--resume' ||
      option.long === '--fork' ||
      option.long === '--last'
    ) {
      continue;
    }
    command.addOption(option);
  }
  return command.action(
    async (
      sessionId: string | undefined,
      promptParts: string[],
      options: TuiOptions,
      resume: Command
    ) => {
      if (promptParts.length > 0 && !process.stdin.isTTY) {
        return exitWithoutTerminal(undefined);
      }
      // Root --settings, --cwd and --tui apply to the run when resume was
      // given none of its own; dispatch has already entered the root --cwd
      // and made it absolute.
      options.settings = inheritedSettingsPath(resume);
      for (const name of ['cwd', 'tui'] as const) {
        if (!options[name]) {
          const root = resume.parent?.opts()?.[name];
          if (root) options[name] = root;
        }
      }
      // An explicit session id with --fork is exactly `droid --fork <id>`.
      if (sessionId !== undefined && options.fork === true) {
        await runTui(promptParts, { ...options, fork: sessionId });
        return;
      }
      await runTui(promptParts, {
        ...options,
        resume: sessionId ?? true,
      });
    }
  );
}
